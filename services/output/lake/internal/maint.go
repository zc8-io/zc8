package internal

// Maintenance (D89), daily, holding the writer's lock:
//   0. invalid rows -- readings with an empty sensor_type are deleted.
//   1. retention -- raw readings older than their retention class allows are deleted (whole day partitions).
//      Periods: platform setting lake.retentionDays over the defaults below; an org's own lake.retentionDays
//      counts only where it is shorter. Legal holds (platform setting lake.legalHolds) stop any deletion they cover.
//   2. departed orgs -- an org that no longer exists keeps its data for 30 days (zc8.gone.{org} on the table
//      marks the day it was first missed), then everything of it is deleted.
//   3. compaction -- small files (one per commit) rewritten into ~128 MiB files.
//   4. expiry -- snapshots older than 7 days (keeping the last 10) and their unreferenced files removed.

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/catalog/rest"
	"github.com/apache/iceberg-go/table"
	"github.com/apache/iceberg-go/table/compaction"
	"github.com/jackc/pgx/v5/pgxpool"
)

// DefaultRetentionDays: raw readings per retention class (D89). Unknown classes get DefaultRetentionOther.
var DefaultRetentionDays = map[string]int{
	"iot": 1825, "ev": 1825, "manufacturing": 1825, // environment, energy, water, production: 5 years
	"vehicle": 730, "testbench": 730, "weblab": 730, // test benches and vehicles: 2 years
	"personal": 365, // readings that describe people: 1 year
}

const (
	DefaultRetentionOther = 1825
	DepartedGraceDays     = 30
	propGone              = "zc8.gone."
)

type Hold struct {
	Org   string `json:"org"`
	Class string `json:"class"`
	Note  string `json:"note"`
}

func (h Hold) covers(org, class string) bool {
	return (h.Org == "" || h.Org == org) && (h.Class == "" || h.Class == class)
}

type Maint struct {
	Cat    *rest.Catalog
	Pool   *pgxpool.Pool // nil: defaults only, departed orgs not detected
	Lock   *sync.Mutex
	Log    *slog.Logger
	Writer *Writer // refreshed after each commit (nil when running alone)
	Now    func() time.Time
	DryRun bool
}

type orgPolicy struct {
	days  map[string]int
	holds []Hold
}

func (m *Maint) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

// Run: one maintenance pass.
func (m *Maint) Run(ctx context.Context) error {
	m.Lock.Lock()
	defer m.Lock.Unlock()
	t, err := m.Cat.LoadTable(ctx, table.Identifier{Namespace, Readings})
	if err != nil {
		return err
	}
	if t, err = m.retention(ctx, t); err != nil {
		return fmt.Errorf("retention: %w", err)
	}
	if t, err = m.compact(ctx, t); err != nil {
		return fmt.Errorf("compaction: %w", err)
	}
	if !m.DryRun {
		tx := t.NewTransaction()
		if err := tx.ExpireSnapshots(table.WithOlderThan(7*24*time.Hour), table.WithRetainLast(10)); err != nil {
			return fmt.Errorf("expire: %w", err)
		}
		if t, err = tx.Commit(ctx); err != nil {
			return fmt.Errorf("expire commit: %w", err)
		}
	}
	if m.Writer != nil {
		m.Writer.Refresh(t)
	}
	return nil
}

// orgsInLake: org -> retention classes with data, from the current snapshot's files.
func orgsInLake(ctx context.Context, t *table.Table) (map[string]map[string]bool, error) {
	out := map[string]map[string]bool{}
	if t.CurrentSnapshot() == nil {
		return out, nil
	}
	tasks, err := t.Scan().PlanFiles(ctx)
	if err != nil {
		return nil, err
	}
	for _, task := range tasks {
		p := task.File.Partition()
		org, _ := p[1000].(string)
		class, _ := p[1001].(string)
		if out[org] == nil {
			out[org] = map[string]bool{}
		}
		out[org][class] = true
	}
	return out, nil
}

func (m *Maint) policy(ctx context.Context) (platform map[string]int, perOrg map[string]map[string]int, holds []Hold, orgs map[string]bool, err error) {
	platform = map[string]int{}
	for k, v := range DefaultRetentionDays {
		platform[k] = v
	}
	perOrg = map[string]map[string]int{}
	if m.Pool == nil {
		return
	}
	var raw []byte
	if e := m.Pool.QueryRow(ctx, `select value from settings.platform where key = 'lake.retentionDays'`).Scan(&raw); e == nil {
		_ = decodeSetting(raw, &platform)
	}
	if e := m.Pool.QueryRow(ctx, `select value from settings.platform where key = 'lake.legalHolds'`).Scan(&raw); e == nil {
		_ = decodeSetting(raw, &holds)
	}
	rows, e := m.Pool.Query(ctx, `select organization_id::text, value from settings.org where key = 'lake.retentionDays'`)
	if e == nil {
		for rows.Next() {
			var org string
			var v []byte
			if rows.Scan(&org, &v) == nil {
				d := map[string]int{}
				if decodeSetting(v, &d) == nil {
					perOrg[org] = d
				}
			}
		}
		rows.Close()
	}
	orgs = map[string]bool{}
	rows, err = m.Pool.Query(ctx, `select id::text from auth.organization`)
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			return
		}
		orgs[id] = true
	}
	err = rows.Err()
	return
}

// decodeSetting: a setting's jsonb -- the JSON itself, or a string holding JSON (a multiline form field).
func decodeSetting(raw []byte, into any) error {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if strings.TrimSpace(s) == "" {
			return fmt.Errorf("empty")
		}
		return json.Unmarshal([]byte(s), into)
	}
	return json.Unmarshal(raw, into)
}

func (m *Maint) retention(ctx context.Context, t *table.Table) (*table.Table, error) {
	inLake, err := orgsInLake(ctx, t)
	if err != nil {
		return t, err
	}
	platform, perOrg, holds, orgs, err := m.policy(ctx)
	if err != nil {
		return t, err
	}
	today := m.now().UTC().Truncate(24 * time.Hour)
	// readings without a sensor type are never valid (Modbus channels the parser couldn't name before it resolved
	// them from the registry): always removed
	filters := []iceberg.BooleanExpression{iceberg.EqualTo(iceberg.Reference("sensor_type"), "")}
	what := []string{"readings without a sensor type"}
	props := iceberg.Properties{}
	var unset []string
	orgIDs := make([]string, 0, len(inLake))
	for o := range inLake {
		orgIDs = append(orgIDs, o)
	}
	sort.Strings(orgIDs)
	for _, org := range orgIDs {
		held := func(class string) bool {
			for _, h := range holds {
				if h.covers(org, class) {
					return true
				}
			}
			return false
		}
		// departed: deleted from zc8 -> 30 days' grace, then all of it
		if orgs != nil && !orgs[org] {
			since, ok := t.Properties()[propGone+org]
			if !ok {
				props[propGone+org] = today.Format("2006-01-02")
				m.Log.Warn("lake: org no longer exists; its data is deleted after the grace period", "org", org, "grace_days", DepartedGraceDays)
				continue
			}
			first, _ := time.Parse("2006-01-02", since)
			if today.Sub(first) >= DepartedGraceDays*24*time.Hour && !held("") {
				filters = append(filters, iceberg.EqualTo(iceberg.Reference("org"), org))
				what = append(what, "org "+org+" (departed "+since+")")
				unset = append(unset, propGone+org)
			}
			continue
		}
		if _, ok := t.Properties()[propGone+org]; ok { // came back
			unset = append(unset, propGone+org)
		}
		for class := range inLake[org] {
			if held(class) {
				continue
			}
			days, ok := platform[class]
			if !ok {
				days = DefaultRetentionOther
			}
			if d, ok := perOrg[org][class]; ok && d > 0 && d < days {
				days = d
			}
			cutoff := today.AddDate(0, 0, -days)
			filters = append(filters, iceberg.NewAnd(
				iceberg.EqualTo(iceberg.Reference("org"), org),
				iceberg.EqualTo(iceberg.Reference("retention_class"), class),
				iceberg.LessThan(iceberg.Reference("time"), iceberg.Timestamp(cutoff.UnixMicro())),
			))
			what = append(what, fmt.Sprintf("%s/%s before %s", org, class, cutoff.Format("2006-01-02")))
		}
	}
	if m.DryRun {
		m.Log.Info("lake retention (dry run)", "would_delete", what, "mark_gone", props, "unmark", unset)
		return t, nil
	}
	tx := t.NewTransaction()
	changed := false
	if len(props) > 0 {
		if err := tx.SetProperties(props); err != nil {
			return t, err
		}
		changed = true
	}
	if len(unset) > 0 {
		if err := tx.RemoveProperties(unset); err != nil {
			return t, err
		}
		changed = true
	}
	if len(filters) > 0 {
		f := filters[0]
		if len(filters) > 1 {
			f = iceberg.NewOr(filters[0], filters[1], filters[2:]...)
		}
		if err := tx.Delete(ctx, f, iceberg.Properties{"zc8.source": "retention"}); err != nil {
			return t, err
		}
		changed = true
	}
	if !changed {
		return t, nil
	}
	nt, err := tx.Commit(ctx)
	if err != nil {
		return t, err
	}
	m.Log.Info("lake retention applied", "checked", len(what), "marked_gone", len(props), "unmarked", len(unset))
	return nt, nil
}

func (m *Maint) compact(ctx context.Context, t *table.Table) (*table.Table, error) {
	if t.CurrentSnapshot() == nil {
		return t, nil
	}
	cfg := compaction.DefaultConfig()
	cfg.TargetFileSizeBytes = 128 << 20
	cfg.MinFileSizeBytes = 96 << 20
	cfg.MaxFileSizeBytes = 230 << 20
	cfg.MinInputFiles = 2
	plan, err := compaction.Analyze(ctx, t, cfg)
	if err != nil {
		return t, err
	}
	if len(plan.Groups) == 0 {
		return t, nil
	}
	if m.DryRun {
		m.Log.Info("lake compaction (dry run)", "groups", len(plan.Groups), "files", plan.TotalInputFiles, "bytes", plan.TotalInputBytes)
		return t, nil
	}
	groups := make([]table.CompactionTaskGroup, len(plan.Groups))
	for i, g := range plan.Groups {
		groups[i] = table.CompactionTaskGroup{PartitionKey: g.PartitionKey, Tasks: g.Tasks, TotalSizeBytes: g.TotalSizeBytes}
	}
	tx := t.NewTransaction()
	res, err := tx.RewriteDataFiles(ctx, groups, table.RewriteDataFilesOptions{SnapshotProps: iceberg.Properties{"zc8.source": "compaction"}})
	if err != nil {
		return t, err
	}
	nt, err := tx.Commit(ctx)
	if err != nil {
		return t, err
	}
	m.Log.Info("lake compaction", "groups", res.RewrittenGroups, "files_before", res.RemovedDataFiles, "files_after", res.AddedDataFiles, "bytes_before", res.BytesBefore, "bytes_after", res.BytesAfter)
	return nt, nil
}
