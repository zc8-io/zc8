// Package internal: zc8's data lake (D89) -- every reading kept long-term in an Apache Iceberg table, written
// through the Lakekeeper REST catalog. Files are Parquet (zstd) split by org, retention class and day, so any
// engine that speaks Iceberg (DuckDB, Spark, Trino, Snowflake, BigQuery) reads them, and retention deletes whole
// partitions. Ids are written as canonical UUIDs (with dashes) so they join with Postgres and the context tables.
package internal

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/apache/arrow-go/v18/arrow"
	"github.com/apache/arrow-go/v18/arrow/array"
	"github.com/apache/arrow-go/v18/arrow/memory"
	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/catalog"
	"github.com/apache/iceberg-go/catalog/rest"
	_ "github.com/apache/iceberg-go/io/gocloud" // s3:// file IO
	"github.com/apache/iceberg-go/table"

	"github.com/zc8-io/zc8/packages/go-parse/record"
)

// Namespace holds every zc8 table: readings plus the context tables (context.go).
const Namespace = "zc8"

// Readings is the readings table's name.
const Readings = "readings"

// Row is one reading as the lake keeps it.
type Row struct {
	Org, Team, Device, SensorType, DataClass string
	DeviceModel, Provider, DevEUI, AssetID   string
	SensorID, EventID                        string
	Time                                     time.Time
	Float                                    *float64
	Int                                      *int64
	Bool                                     *bool
}

// RetentionClass: "personal" when the sensor type describes people (record.IsPersonal), else the data class
// (D79; "iot" when unset). Retention periods are per retention class (maint.go).
// D93: a vehicle's own position (a tracker on a mobile asset whose device has data class "vehicle") follows the
// vehicle class (2 years), not "personal" -- a tracker carried by a person keeps class iot and stays personal.
func RetentionClass(sensorType, dataClass string) string {
	if record.IsPersonal(sensorType) {
		if dataClass == "vehicle" && (sensorType == "latitude" || sensorType == "longitude" || sensorType == "geofence_status") {
			return "vehicle"
		}
		return "personal"
	}
	if dataClass == "" {
		return "iot"
	}
	return dataClass
}

var readingCols = []struct {
	name     string
	typ      iceberg.Type
	required bool
}{
	{"org", iceberg.PrimitiveTypes.String, true},
	{"team", iceberg.PrimitiveTypes.String, false},
	{"device_id", iceberg.PrimitiveTypes.String, true},
	{"sensor_type", iceberg.PrimitiveTypes.String, true},
	{"retention_class", iceberg.PrimitiveTypes.String, true},
	{"data_class", iceberg.PrimitiveTypes.String, false},
	{"device_model", iceberg.PrimitiveTypes.String, false},
	{"provider", iceberg.PrimitiveTypes.String, false},
	{"dev_eui", iceberg.PrimitiveTypes.String, false},
	{"asset_id", iceberg.PrimitiveTypes.String, false},
	{"sensor_id", iceberg.PrimitiveTypes.String, false},
	{"time", iceberg.PrimitiveTypes.TimestampTz, true},
	{"value_float", iceberg.PrimitiveTypes.Float64, false},
	{"value_int", iceberg.PrimitiveTypes.Int64, false},
	{"value_bool", iceberg.PrimitiveTypes.Bool, false},
	{"event_id", iceberg.PrimitiveTypes.String, false},
}

// ReadingsSchema: field ids 1.. in readingCols order.
func ReadingsSchema() *iceberg.Schema {
	f := make([]iceberg.NestedField, len(readingCols))
	for i, c := range readingCols {
		f[i] = iceberg.NestedField{ID: i + 1, Name: c.name, Type: c.typ, Required: c.required}
	}
	return iceberg.NewSchema(0, f...)
}

func fieldID(name string) int {
	for i, c := range readingCols {
		if c.name == name {
			return i + 1
		}
	}
	panic("no column " + name)
}

// ReadingsSpec: org, retention class, day.
func ReadingsSpec() iceberg.PartitionSpec {
	return iceberg.NewPartitionSpec(
		iceberg.PartitionField{SourceIDs: []int{fieldID("org")}, FieldID: 1000, Name: "org", Transform: iceberg.IdentityTransform{}},
		iceberg.PartitionField{SourceIDs: []int{fieldID("retention_class")}, FieldID: 1001, Name: "retention_class", Transform: iceberg.IdentityTransform{}},
		iceberg.PartitionField{SourceIDs: []int{fieldID("time")}, FieldID: 1002, Name: "day", Transform: iceberg.DayTransform{}},
	)
}

var tableProps = iceberg.Properties{
	"write.parquet.compression-codec": "zstd",
	"write.target-file-size-bytes":    "134217728", // 128 MiB
}

// Catalog opens the REST catalog (Lakekeeper). token: a bearer for a catalog with auth, empty for none.
func Catalog(ctx context.Context, uri, warehouse, token string) (*rest.Catalog, error) {
	opts := []rest.Option{rest.WithWarehouseLocation(warehouse)}
	if token != "" {
		opts = append(opts, rest.WithOAuthToken(token))
	}
	return rest.NewCatalog(ctx, "zc8", strings.TrimRight(uri, "/"), opts...)
}

// EnsureTable loads a table, creating the namespace and the table when missing.
func EnsureTable(ctx context.Context, cat *rest.Catalog, name string, sc *iceberg.Schema, spec *iceberg.PartitionSpec) (*table.Table, error) {
	ns := table.Identifier{Namespace}
	if ok, err := cat.CheckNamespaceExists(ctx, ns); err != nil {
		return nil, fmt.Errorf("namespace: %w", err)
	} else if !ok {
		if err := cat.CreateNamespace(ctx, ns, iceberg.Properties{"comment": "zc8 data lake (D89)"}); err != nil && !errors.Is(err, catalog.ErrNamespaceAlreadyExists) {
			return nil, fmt.Errorf("create namespace: %w", err)
		}
	}
	id := table.Identifier{Namespace, name}
	t, err := cat.LoadTable(ctx, id)
	if err == nil {
		return t, nil
	}
	if !errors.Is(err, catalog.ErrNoSuchTable) {
		return nil, fmt.Errorf("load %s: %w", name, err)
	}
	opts := []catalog.CreateTableOpt{catalog.WithProperties(tableProps)}
	if spec != nil {
		opts = append(opts, catalog.WithPartitionSpec(spec))
	}
	t, err = cat.CreateTable(ctx, id, sc, opts...)
	if err != nil {
		return nil, fmt.Errorf("create %s: %w", name, err)
	}
	return t, nil
}

// UUID: a 32-hex subject token as a canonical UUID; anything else unchanged ("none" -> "").
func UUID(s string) string {
	if s == "none" {
		return ""
	}
	if len(s) != 32 {
		return s
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return s
		}
	}
	return s[0:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}

// Arrow: rows as one Arrow table in the readings schema.
func Arrow(sc *arrow.Schema, rows []Row) arrow.Table {
	b := array.NewRecordBuilder(memory.DefaultAllocator, sc)
	defer b.Release()
	str := func(i int, v string) {
		sb := b.Field(i).(*array.StringBuilder)
		if v == "" && !readingCols[i].required {
			sb.AppendNull()
		} else {
			sb.Append(v)
		}
	}
	for _, r := range rows {
		str(0, r.Org)
		str(1, r.Team)
		str(2, r.Device)
		str(3, r.SensorType)
		str(4, RetentionClass(r.SensorType, r.DataClass))
		str(5, r.DataClass)
		str(6, r.DeviceModel)
		str(7, r.Provider)
		str(8, r.DevEUI)
		str(9, r.AssetID)
		str(10, r.SensorID)
		b.Field(11).(*array.TimestampBuilder).Append(arrow.Timestamp(r.Time.UnixMicro()))
		if r.Float != nil {
			b.Field(12).(*array.Float64Builder).Append(*r.Float)
		} else {
			b.Field(12).AppendNull()
		}
		if r.Int != nil {
			b.Field(13).(*array.Int64Builder).Append(*r.Int)
		} else {
			b.Field(13).AppendNull()
		}
		if r.Bool != nil {
			b.Field(14).(*array.BooleanBuilder).Append(*r.Bool)
		} else {
			b.Field(14).AppendNull()
		}
		str(15, r.EventID)
	}
	rec := b.NewRecordBatch()
	defer rec.Release()
	return array.NewTableFromRecords(sc, []arrow.RecordBatch{rec})
}

// ArrowSchema of a table's current schema.
func ArrowSchema(t *table.Table) (*arrow.Schema, error) {
	return table.SchemaToArrowSchema(t.Schema(), nil, true, false)
}

// Append commits rows as one snapshot, with props set on the table in the same commit (the writer's progress).
// A commit that loses a race with another writer is retried on the reloaded table.
func Append(ctx context.Context, cat *rest.Catalog, t *table.Table, rows []Row, tableProps, snapProps iceberg.Properties) (*table.Table, error) {
	var err error
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * time.Second)
			if t, err = cat.LoadTable(ctx, t.Identifier()); err != nil {
				return nil, err
			}
		}
		sc, e := ArrowSchema(t)
		if e != nil {
			return nil, e
		}
		at := Arrow(sc, rows)
		tx := t.NewTransaction()
		if len(tableProps) > 0 {
			if err = tx.SetProperties(tableProps); err != nil {
				at.Release()
				return nil, err
			}
		}
		err = tx.AppendTable(ctx, at, int64(len(rows)), snapProps)
		at.Release()
		if err != nil {
			return nil, err
		}
		var nt *table.Table
		if nt, err = tx.Commit(ctx); err == nil {
			return nt, nil
		}
		if !errors.Is(err, rest.ErrCommitFailed) {
			return nil, err
		}
	}
	return nil, err
}
