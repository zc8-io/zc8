package internal

// Backfill (D89): copies an InfluxDB 3 database's sensor_data into the lake once, one day per query (InfluxDB 3
// Core refuses queries that touch too many Parquet files) and read-only on the source. Days are committed in
// groups; the last day done is kept on the table (zc8.backfill.{org}) so a run resumes where it stopped. Rows from
// before the NATS pipeline have no org tag: --org names the org they belong to.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/apache/arrow-go/v18/arrow"
	"github.com/apache/arrow-go/v18/arrow/array"
	"github.com/apache/arrow-go/v18/arrow/memory"
	"github.com/apache/arrow-go/v18/parquet/file"
	"github.com/apache/arrow-go/v18/parquet/pqarrow"
	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/catalog/rest"
)

type Backfill struct {
	Cat           *rest.Catalog
	InfluxURL     string
	Token         string
	Database      string
	Org           string // canonical UUID
	DataClass     string // for rows without one ("" = iot)
	From, To      time.Time
	DaysPerCommit int
	Lock          interface {
		Lock()
		Unlock()
	}
	Log  *slog.Logger
	HTTP *http.Client
}

func (b *Backfill) Run(ctx context.Context) error {
	t, err := EnsureTable(ctx, b.Cat, Readings, ReadingsSchema(), ptr(ReadingsSpec()))
	if err != nil {
		return err
	}
	key := "zc8.backfill." + b.Org
	start := b.From.UTC().Truncate(24 * time.Hour)
	if done, ok := t.Properties()[key]; ok {
		if d, err := time.Parse("2006-01-02", done); err == nil && !d.Before(start) {
			start = d.AddDate(0, 0, 1)
			b.Log.Info("backfill resumes", "after", done)
		}
	}
	end := b.To.UTC().Truncate(24 * time.Hour)
	var rows []Row
	total, days := 0, 0
	for d := start; d.Before(end); d = d.AddDate(0, 0, 1) {
		dayRows, err := b.day(ctx, d)
		if err != nil {
			return fmt.Errorf("%s: %w", d.Format("2006-01-02"), err)
		}
		rows = append(rows, dayRows...)
		days++
		last := !d.AddDate(0, 0, 1).Before(end)
		if days%b.DaysPerCommit == 0 || last {
			props := iceberg.Properties{key: d.Format("2006-01-02")}
			b.Lock.Lock()
			if len(rows) > 0 {
				t, err = Append(ctx, b.Cat, t, rows, props, iceberg.Properties{"zc8.source": "influxdb-backfill", "zc8.backfill-database": b.Database})
			} else {
				tx := t.NewTransaction()
				if err = tx.SetProperties(props); err == nil {
					t, err = tx.Commit(ctx)
				}
			}
			b.Lock.Unlock()
			if err != nil {
				return fmt.Errorf("commit through %s: %w", d.Format("2006-01-02"), err)
			}
			total += len(rows)
			b.Log.Info("backfill committed", "through", d.Format("2006-01-02"), "rows", len(rows), "total", total)
			rows = rows[:0]
		}
	}
	b.Log.Info("backfill done", "from", start.Format("2006-01-02"), "to", end.Format("2006-01-02"), "days", days, "rows", total)
	return nil
}

func (b *Backfill) day(ctx context.Context, d time.Time) ([]Row, error) {
	return b.window(ctx, d, d.AddDate(0, 0, 1))
}

// window: [from, to); a window InfluxDB refuses for touching too many files is read in halves (down to 15 min).
func (b *Backfill) window(ctx context.Context, from, to time.Time) ([]Row, error) {
	rows, err := b.query(ctx, from, to)
	if err != nil && strings.Contains(err.Error(), "Parquet files") && to.Sub(from) > 15*time.Minute {
		mid := from.Add(to.Sub(from) / 2)
		b.Log.Info("backfill: window over InfluxDB's file limit, splitting", "from", from.Format(time.RFC3339), "to", to.Format(time.RFC3339))
		a, err := b.window(ctx, from, mid)
		if err != nil {
			return nil, err
		}
		c, err := b.window(ctx, mid, to)
		if err != nil {
			return nil, err
		}
		return append(a, c...), nil
	}
	return rows, err
}

func (b *Backfill) query(ctx context.Context, from, to time.Time) ([]Row, error) {
	q := fmt.Sprintf("SELECT * FROM sensor_data WHERE time >= TIMESTAMP '%s' AND time < TIMESTAMP '%s'",
		from.Format(time.RFC3339), to.Format(time.RFC3339))
	body, _ := json.Marshal(map[string]string{"db": b.Database, "q": q, "format": "parquet"})
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(b.InfluxURL, "/")+"/api/v3/query_sql", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if b.Token != "" {
		req.Header.Set("Authorization", "Bearer "+b.Token)
	}
	var data []byte
	for attempt := 0; ; attempt++ {
		res, err := b.HTTP.Do(req)
		if err == nil {
			data, err = io.ReadAll(res.Body)
			res.Body.Close()
			if err == nil && res.StatusCode != http.StatusOK {
				err = fmt.Errorf("influxdb %d: %s", res.StatusCode, strings.TrimSpace(string(data[:min(len(data), 300)])))
			}
		}
		if err == nil {
			break
		}
		if attempt == 3 || strings.Contains(err.Error(), "Parquet files") {
			return nil, err
		}
		time.Sleep(time.Duration(attempt+1) * 2 * time.Second)
		req.Body = io.NopCloser(bytes.NewReader(body))
	}
	if len(data) < 4 || string(data[:4]) != "PAR1" {
		return nil, nil // no rows that day (InfluxDB answers an empty body)
	}
	return ParquetRows(ctx, data, b.Org, b.DataClass)
}

// ParquetRows: an InfluxDB sensor_data Parquet result as lake rows.
func ParquetRows(ctx context.Context, data []byte, org, dataClass string) ([]Row, error) {
	rf, err := file.NewParquetReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	fr, err := pqarrow.NewFileReader(rf, pqarrow.ArrowReadProperties{BatchSize: 64 << 10}, memory.DefaultAllocator)
	if err != nil {
		return nil, err
	}
	tbl, err := fr.ReadTable(ctx)
	if err != nil {
		return nil, err
	}
	defer tbl.Release()
	tr := array.NewTableReader(tbl, 64<<10)
	defer tr.Release()
	var out []Row
	for tr.Next() {
		rec := tr.RecordBatch()
		col := func(n string) arrow.Array {
			if idx := rec.Schema().FieldIndices(n); len(idx) > 0 {
				return rec.Column(idx[0])
			}
			return nil
		}
		get := func(a arrow.Array, i int) string {
			if a == nil || a.IsNull(i) {
				return ""
			}
			switch v := a.(type) {
			case *array.Dictionary:
				switch dv := v.Dictionary().(type) {
				case *array.String:
					return dv.Value(v.GetValueIndex(i))
				case *array.LargeString:
					return dv.Value(v.GetValueIndex(i))
				}
			case *array.String:
				return v.Value(i)
			case *array.LargeString:
				return v.Value(i)
			}
			return a.ValueStr(i)
		}
		cOrg, cTeam, cDev, cST := col("org"), col("team"), col("device_id"), col("sensor_type")
		cModel, cProv, cEUI, cAsset, cSensor := col("device_model"), col("provider"), col("dev_eui"), col("asset_id"), col("sensor_id")
		cTime, cF, cI, cB := col("time"), col("value_float"), col("value_int"), col("value_bool")
		cClass := col("data_class") // D79: stamped by the parser on newer data; dataClass is for rows without one
		tsArr, ok := cTime.(*array.Timestamp)
		if !ok {
			return nil, fmt.Errorf("time column is %T", cTime)
		}
		unit := tsArr.DataType().(*arrow.TimestampType).Unit
		for i := 0; i < int(rec.NumRows()); i++ {
			r := Row{
				Org: UUID(get(cOrg, i)), Team: UUID(get(cTeam, i)), Device: UUID(get(cDev, i)), SensorType: get(cST, i),
				DataClass: dataClass, DeviceModel: get(cModel, i), Provider: get(cProv, i), DevEUI: get(cEUI, i),
				AssetID: UUID(get(cAsset, i)), SensorID: UUID(get(cSensor, i)),
				Time: tsArr.Value(i).ToTime(unit),
			}
			if r.Org == "" {
				r.Org = org
			}
			if c := get(cClass, i); c != "" {
				r.DataClass = c
			}
			if r.Device == "" || r.SensorType == "" {
				continue
			}
			if cF != nil && !cF.IsNull(i) {
				v := cF.(*array.Float64).Value(i)
				r.Float = &v
			}
			if cI != nil && !cI.IsNull(i) {
				v := cI.(*array.Int64).Value(i)
				r.Int = &v
			}
			if cB != nil && !cB.IsNull(i) {
				v := cB.(*array.Boolean).Value(i)
				r.Bool = &v
			}
			if r.Float == nil && r.Int == nil && r.Bool == nil {
				continue
			}
			out = append(out, r)
		}
	}
	return out, tr.Err()
}
