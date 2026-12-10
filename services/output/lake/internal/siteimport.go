package internal

// Site catch-up files (D96): what a site's relay could no longer send (a gap older than the site's DATA stream)
// arrives as Parquet exported from the site's InfluxDB, uploaded by its zc-agent through apps/api into
// sites.backfill_files. Each file is imported under the site's org on this platform (whatever org id the site
// uses for itself), skipping readings the lake already has -- same device, sensor type and time -- so a file sent
// twice, or overlapping what the relay did deliver, adds nothing. Then its bytes are dropped (the row stays as
// the record). Runs next to the writer; commits take the same lock.

import (
	"context"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/catalog/rest"
	"github.com/apache/iceberg-go/table"
	"github.com/apache/arrow-go/v18/arrow"
	"github.com/apache/arrow-go/v18/arrow/array"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
)

var (
	mSiteFiles = obs.NewCounter("zc8_lake_site_files_total", "Site catch-up files processed (D96).")
	mSiteRows  = obs.NewCounter("zc8_lake_site_rows_total", "Readings added to the lake from site catch-up files.")
	mSiteDup   = obs.NewCounter("zc8_lake_site_rows_skipped_total", "Readings in site catch-up files already in the lake.")
)

type SiteImports struct {
	Cat    *rest.Catalog
	Pool   *pgxpool.Pool
	Lock   *sync.Mutex
	Log    *slog.Logger
	Writer *Writer // refreshed after each commit (nil when running alone)
	DryRun bool    // count what would be added, commit nothing
}

type siteFile struct {
	id, org  string
	from, to time.Time
	data     []byte
}

func (s *SiteImports) Run(ctx context.Context) error {
	rows, err := s.Pool.Query(ctx, `
		select id::text, organization_id::text, range_from, range_to, data from sites.backfill_files
		where status = 'pending' and data is not null order by created_at limit 10`)
	if err != nil {
		return err
	}
	var files []siteFile
	for rows.Next() {
		var f siteFile
		if err := rows.Scan(&f.id, &f.org, &f.from, &f.to, &f.data); err != nil {
			rows.Close()
			return err
		}
		files = append(files, f)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, f := range files {
		added, skipped, err := s.one(ctx, f)
		mSiteFiles.Inc()
		if err != nil {
			s.Log.Error("site catch-up file failed", "file", f.id, "err", err)
			_, _ = s.Pool.Exec(ctx, `update sites.backfill_files set status = 'failed', error = $2 where id = $1::uuid`, f.id, err.Error())
			continue
		}
		mSiteRows.Add(float64(added))
		mSiteDup.Add(float64(skipped))
		s.Log.Info("site catch-up file imported", "file", f.id, "from", f.from.Format(time.RFC3339), "to", f.to.Format(time.RFC3339), "added", added, "already_there", skipped)
		if _, err := s.Pool.Exec(ctx, `update sites.backfill_files set status = 'imported', rows = $2, data = null, error = null, imported_at = now() where id = $1::uuid`, f.id, added); err != nil {
			return err
		}
	}
	return nil
}

func (s *SiteImports) one(ctx context.Context, f siteFile) (added, skipped int, err error) {
	all, err := ParquetRows(ctx, f.data, f.org, "")
	if err != nil {
		return 0, 0, fmt.Errorf("parquet: %w", err)
	}
	var rows []Row
	var lo, hi time.Time
	for _, r := range all {
		if r.Time.Before(f.from) || !r.Time.Before(f.to) {
			continue // only the range the site said it sends
		}
		r.Org = f.org // the site's org here, not the id the site uses for its own org
		if lo.IsZero() || r.Time.Before(lo) {
			lo = r.Time
		}
		if r.Time.After(hi) {
			hi = r.Time
		}
		rows = append(rows, r)
	}
	if len(rows) == 0 {
		return 0, 0, nil
	}
	s.Lock.Lock()
	defer s.Lock.Unlock()
	t, err := EnsureTable(ctx, s.Cat, Readings, ReadingsSchema(), ptr(ReadingsSpec()))
	if err != nil {
		return 0, 0, err
	}
	have, err := lakeKeys(ctx, t, f.org, lo, hi.Add(time.Microsecond))
	if err != nil {
		return 0, 0, fmt.Errorf("read the lake: %w", err)
	}
	fresh := rows[:0]
	for _, r := range rows {
		if have[readingKey(r.Device, r.SensorType, r.Time)] {
			skipped++
			continue
		}
		have[readingKey(r.Device, r.SensorType, r.Time)] = true // a file with the same reading twice keeps one
		fresh = append(fresh, r)
	}
	if len(fresh) == 0 || s.DryRun {
		return len(fresh), skipped, nil
	}
	t, err = Append(ctx, s.Cat, t, fresh, nil, iceberg.Properties{"zc8.source": "site-backfill", "zc8.site-file": f.id})
	if err != nil {
		return 0, 0, err
	}
	if s.Writer != nil {
		s.Writer.Refresh(t)
	}
	return len(fresh), skipped, nil
}

func readingKey(device, sensorType string, t time.Time) string {
	return device + "|" + sensorType + "|" + strconv.FormatInt(t.UnixMicro(), 10)
}

// lakeKeys: device|sensor_type|time of every reading of org in [from, to).
func lakeKeys(ctx context.Context, t *table.Table, org string, from, to time.Time) (map[string]bool, error) {
	filter := iceberg.NewAnd(
		iceberg.EqualTo(iceberg.Reference("org"), org),
		iceberg.GreaterThanEqual(iceberg.Reference("time"), iceberg.Timestamp(from.UnixMicro())),
		iceberg.LessThan(iceberg.Reference("time"), iceberg.Timestamp(to.UnixMicro())),
	)
	at, err := t.Scan(table.WithRowFilter(filter), table.WithSelectedFields("device_id", "sensor_type", "time")).ToArrowTable(ctx)
	if err != nil {
		return nil, err
	}
	defer at.Release()
	out := map[string]bool{}
	tr := array.NewTableReader(at, 64<<10)
	defer tr.Release()
	for tr.Next() {
		rec := tr.RecordBatch()
		idx := func(n string) arrow.Array { return rec.Column(rec.Schema().FieldIndices(n)[0]) }
		dev, st, ts := idx("device_id"), idx("sensor_type"), idx("time")
		tsArr, ok := ts.(*array.Timestamp)
		if !ok {
			return nil, fmt.Errorf("time column is %T", ts)
		}
		unit := tsArr.DataType().(*arrow.TimestampType).Unit
		for i := 0; i < int(rec.NumRows()); i++ {
			out[readingKey(dev.ValueStr(i), st.ValueStr(i), tsArr.Value(i).ToTime(unit))] = true
		}
	}
	return out, tr.Err()
}
