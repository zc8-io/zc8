package internal

// Context tables (D89): what a reading's ids mean, exported from Postgres every hour (whole-table overwrite, skipped
// when nothing changed) so a lake query can join readings with their device, model, sensor type (SI unit), asset
// and installation history. Every row carries `org` (null = the global catalog); the lake's query layer filters by
// it exactly as it filters readings. Only descriptive columns: no metadata, credentials or tokens.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"time"

	"github.com/apache/arrow-go/v18/arrow"
	"github.com/apache/arrow-go/v18/arrow/array"
	"github.com/apache/arrow-go/v18/arrow/memory"
	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/catalog/rest"
	"github.com/apache/iceberg-go/table"
	"github.com/jackc/pgx/v5/pgxpool"
)

type colKind byte

const (
	cStr colKind = iota
	cTime
	cBool
)

type ctxCol struct {
	name string
	kind colKind
}

type ctxTable struct {
	name  string
	query string
	cols  []ctxCol
}

func s(n string) ctxCol  { return ctxCol{n, cStr} }
func ts(n string) ctxCol { return ctxCol{n, cTime} }
func bl(n string) ctxCol { return ctxCol{n, cBool} }

// ContextTables: lake table name, the query (columns in the listed order, ids as text).
var ContextTables = []ctxTable{
	{"organizations", `select id::text, id::text, slug, name from auth.organization order by id`,
		[]ctxCol{s("org"), s("id"), s("slug"), s("name")}},
	{"teams", `select organization_id::text, id::text, name from auth.team order by id`,
		[]ctxCol{s("org"), s("id"), s("name")}},
	{"devices", `select d.organization_id::text, d.id::text, d.team_id::text, d.device_model, d.device_type, d.kind,
			coalesce(d.data_class, m.data_class, 'iot'), d.serial_number, d.dev_eui, d.gateway_id, d.asset_id::text,
			d.visibility, d.parent_device_id::text, d.allow, d.created_at
		from public.devices d left join public.device_models m on m.code = d.device_model order by d.id`,
		[]ctxCol{s("org"), s("id"), s("team"), s("device_model"), s("device_type"), s("kind"), s("data_class"), s("serial_number"),
			s("dev_eui"), s("gateway_id"), s("asset_id"), s("visibility"), s("parent_device_id"), bl("enabled"), ts("created_at")}},
	{"device_models", `select null::text, m.code, m.name, v.name, m.device_type, m.kind, coalesce(m.data_class, 'iot'), m.description
		from public.device_models m join public.device_vendors v on v.id = m.vendor_id order by m.code`,
		[]ctxCol{s("org"), s("code"), s("name"), s("vendor"), s("device_type"), s("kind"), s("data_class"), s("description")}},
	{"sensor_types", `select null::text, code, unit, kind, value_type, personal, unit_verified, unit_note, description
		from public.sensor_types order by code`,
		[]ctxCol{s("org"), s("code"), s("unit"), s("kind"), s("value_type"), bl("personal"), bl("unit_verified"), s("unit_note"), s("description")}},
	// D93: category place | equipment (null = to classify); ancestors = the path from the root, comma-separated ids
	{"assets", `select organization_id::text, id::text, asset_name, asset_slug, asset_type, category, mobile, parent_asset_id::text,
			array_to_string(ancestors, ','), team_id::text, asset_coords::text
		from public.assets order by id`,
		[]ctxCol{s("org"), s("id"), s("name"), s("slug"), s("type"), s("category"), bl("mobile"), s("parent_asset_id"), s("ancestors"), s("team"), s("coords")}},
	{"placements", `select organization_id::text, id::text, asset_id::text, place_id::text, place_name, placed_at, removed_at, note
		from public.asset_placements order by id`,
		[]ctxCol{s("org"), s("id"), s("asset_id"), s("place_id"), s("place_name"), ts("placed_at"), ts("removed_at"), s("note")}},
	{"installations", `select organization_id::text, id::text, device_id::text, asset_id::text, asset_name, installed_at, removed_at, note
		from public.device_installations order by id`,
		[]ctxCol{s("org"), s("id"), s("device_id"), s("asset_id"), s("asset_name"), ts("installed_at"), ts("removed_at"), s("note")}},
}

func (c ctxTable) schema() *iceberg.Schema {
	f := make([]iceberg.NestedField, len(c.cols))
	for i, col := range c.cols {
		var typ iceberg.Type = iceberg.PrimitiveTypes.String
		switch col.kind {
		case cTime:
			typ = iceberg.PrimitiveTypes.TimestampTz
		case cBool:
			typ = iceberg.PrimitiveTypes.Bool
		}
		f[i] = iceberg.NestedField{ID: i + 1, Name: col.name, Type: typ}
	}
	return iceberg.NewSchema(0, f...)
}

const propHash = "zc8.content-sha256"

// ExportContext: every context table, overwritten when its contents changed.
func ExportContext(ctx context.Context, cat *rest.Catalog, pool *pgxpool.Pool, log *slog.Logger) error {
	for _, ct := range ContextTables {
		if err := exportOne(ctx, cat, pool, ct, log); err != nil {
			return fmt.Errorf("%s: %w", ct.name, err)
		}
	}
	return nil
}

func exportOne(ctx context.Context, cat *rest.Catalog, pool *pgxpool.Pool, ct ctxTable, log *slog.Logger) error {
	t, err := EnsureTable(ctx, cat, ct.name, ct.schema(), nil)
	if err != nil {
		return err
	}
	// The definition changed (a column added or retyped): a context table is a copy of Postgres, so it is simply
	// dropped and made again with the new columns.
	if !sameColumns(t.Schema(), ct.schema()) {
		log.Info("lake context table changed shape: recreating", "table", ct.name)
		if err := cat.DropTable(ctx, t.Identifier()); err != nil {
			return fmt.Errorf("drop for new columns: %w", err)
		}
		if t, err = EnsureTable(ctx, cat, ct.name, ct.schema(), nil); err != nil {
			return err
		}
	}
	sc, err := ArrowSchema(t)
	if err != nil {
		return err
	}
	rows, err := pool.Query(ctx, ct.query)
	if err != nil {
		return err
	}
	defer rows.Close()
	b := array.NewRecordBuilder(memory.DefaultAllocator, sc)
	defer b.Release()
	h := sha256.New()
	n := 0
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return err
		}
		for i, col := range ct.cols {
			v := vals[i]
			fmt.Fprintf(h, "%v\x1f", v)
			if v == nil {
				b.Field(i).AppendNull()
				continue
			}
			switch col.kind {
			case cStr:
				b.Field(i).(*array.StringBuilder).Append(fmt.Sprint(v))
			case cTime:
				b.Field(i).(*array.TimestampBuilder).Append(arrow.Timestamp(v.(time.Time).UnixMicro()))
			case cBool:
				b.Field(i).(*array.BooleanBuilder).Append(v.(bool))
			}
		}
		h.Write([]byte{'\n'})
		n++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	sum := hex.EncodeToString(h.Sum(nil))
	if t.Properties()[propHash] == sum {
		return nil
	}
	rec := b.NewRecordBatch()
	defer rec.Release()
	at := array.NewTableFromRecords(sc, []arrow.RecordBatch{rec})
	defer at.Release()
	tx := t.NewTransaction()
	if err := tx.SetProperties(iceberg.Properties{propHash: sum}); err != nil {
		return err
	}
	if t.CurrentSnapshot() == nil {
		err = tx.AppendTable(ctx, at, int64(max(n, 1)), nil)
	} else {
		err = tx.OverwriteTable(ctx, at, int64(max(n, 1)), nil)
	}
	if err != nil {
		return err
	}
	if t, err = tx.Commit(ctx); err != nil {
		return err
	}
	// keep only a day of context history
	tx = t.NewTransaction()
	if tx.ExpireSnapshots(contextExpiry()...) == nil {
		_, _ = tx.Commit(ctx)
	}
	log.Info("lake context table exported", "table", ct.name, "rows", n)
	return nil
}

func contextExpiry() []table.ExpireSnapshotsOpt {
	return []table.ExpireSnapshotsOpt{table.WithOlderThan(24 * time.Hour), table.WithRetainLast(2)}
}

// sameColumns: the same column names and types, in order.
func sameColumns(a, b *iceberg.Schema) bool {
	fa, fb := a.Fields(), b.Fields()
	if len(fa) != len(fb) {
		return false
	}
	for i := range fa {
		if fa[i].Name != fb[i].Name || !fa[i].Type.Equals(fb[i].Type) {
			return false
		}
	}
	return true
}
