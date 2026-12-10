package internal

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/apache/arrow-go/v18/arrow"
	"github.com/apache/arrow-go/v18/arrow/array"
	"github.com/apache/arrow-go/v18/arrow/memory"
	"github.com/apache/arrow-go/v18/parquet/pqarrow"
	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/table"
)

// D96: a site's catch-up file whose readings the lake already has adds nothing. Read-only (dry run) against a real
// lake: LAKE_IT_CATALOG=http://lakekeeper:8181/catalog (run where the catalog's storage address resolves),
// LAKE_IT_DAY=2026-12-06 (a day with data). The file is built the way InfluxDB exports sensor_data (32-hex ids,
// nanosecond times), from that day's readings of one org, plus readings the lake doesn't have.
func TestSiteImportSkipsWhatTheLakeHas(t *testing.T) {
	uri, dayS := os.Getenv("LAKE_IT_CATALOG"), os.Getenv("LAKE_IT_DAY")
	if uri == "" || dayS == "" {
		t.Skip("LAKE_IT_CATALOG / LAKE_IT_DAY not set")
	}
	ctx := context.Background()
	day, _ := time.Parse("2006-01-02", dayS)
	cat, err := Catalog(ctx, uri, "zc8", "")
	if err != nil {
		t.Fatal(err)
	}
	tbl, err := cat.LoadTable(ctx, table.Identifier{Namespace, Readings})
	if err != nil {
		t.Fatal(err)
	}
	filter := iceberg.NewAnd(
		iceberg.GreaterThanEqual(iceberg.Reference("time"), iceberg.Timestamp(day.UnixMicro())),
		iceberg.LessThan(iceberg.Reference("time"), iceberg.Timestamp(day.AddDate(0, 0, 1).UnixMicro())),
		iceberg.NotNull(iceberg.Reference("value_float")),
	)
	at, err := tbl.Scan(table.WithRowFilter(filter), table.WithSelectedFields("org", "device_id", "sensor_type", "time", "value_float"), table.WithLimit(2000)).ToArrowTable(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer at.Release()
	tr := array.NewTableReader(at, 4096)
	defer tr.Release()

	hex := func(u string) string { return string(bytes.ReplaceAll([]byte(u), []byte("-"), nil)) }
	b := array.NewRecordBuilder(memory.DefaultAllocator, arrow.NewSchema([]arrow.Field{
		{Name: "org", Type: arrow.BinaryTypes.String}, {Name: "device_id", Type: arrow.BinaryTypes.String},
		{Name: "sensor_type", Type: arrow.BinaryTypes.String}, {Name: "time", Type: &arrow.TimestampType{Unit: arrow.Nanosecond, TimeZone: "UTC"}},
		{Name: "value_float", Type: arrow.PrimitiveTypes.Float64},
	}, nil))
	defer b.Release()
	org, existing := "", 0
	for tr.Next() {
		rec := tr.RecordBatch()
		col := func(n string) arrow.Array { return rec.Column(rec.Schema().FieldIndices(n)[0]) }
		ts := col("time").(*array.Timestamp)
		unit := ts.DataType().(*arrow.TimestampType).Unit
		for i := 0; i < int(rec.NumRows()); i++ {
			o := col("org").ValueStr(i)
			if org == "" {
				org = o
			}
			if o != org {
				continue
			}
			b.Field(0).(*array.StringBuilder).Append("ffffffffffffffffffffffffffffffff") // the site's own org id: replaced
			b.Field(1).(*array.StringBuilder).Append(hex(col("device_id").ValueStr(i)))
			b.Field(2).(*array.StringBuilder).Append(col("sensor_type").ValueStr(i))
			b.Field(3).(*array.TimestampBuilder).Append(arrow.Timestamp(ts.Value(i).ToTime(unit).UnixNano()))
			b.Field(4).(*array.Float64Builder).Append(col("value_float").(*array.Float64).Value(i))
			existing++
		}
	}
	if existing == 0 {
		t.Skip("no readings that day")
	}
	// two readings the lake doesn't have (a minute after midnight, a sensor type nobody uses)
	for i := 0; i < 2; i++ {
		b.Field(0).(*array.StringBuilder).Append("ffffffffffffffffffffffffffffffff")
		b.Field(1).(*array.StringBuilder).Append("0000000000007000800000000000000" + string(rune('1'+i)))
		b.Field(2).(*array.StringBuilder).Append("zz_catchup_test")
		b.Field(3).(*array.TimestampBuilder).Append(arrow.Timestamp(day.Add(time.Minute).UnixNano()))
		b.Field(4).(*array.Float64Builder).Append(1)
	}
	rec := b.NewRecordBatch()
	defer rec.Release()
	var buf bytes.Buffer
	if err := pqarrow.WriteTable(array.NewTableFromRecords(rec.Schema(), []arrow.RecordBatch{rec}), &buf, 4096, nil, pqarrow.DefaultWriterProps()); err != nil {
		t.Fatal(err)
	}
	si := &SiteImports{Cat: cat, Lock: &sync.Mutex{}, Log: slog.New(slog.NewTextHandler(io.Discard, nil)), DryRun: true}
	added, skipped, err := si.one(ctx, siteFile{id: "test", org: org, from: day, to: day.AddDate(0, 0, 1), data: buf.Bytes()})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("org %s: %d readings already in the lake, %d new", org, skipped, added)
	if skipped != existing || added != 2 {
		t.Fatalf("skipped %d (want %d), added %d (want 2)", skipped, existing, added)
	}
}
