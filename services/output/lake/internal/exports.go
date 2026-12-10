package internal

// Data exports (D91, the first connector): for every enabled transport.lake_exports row, each finished UTC day since
// the last one sent becomes one Parquet file of the org's readings in its own S3-compatible bucket:
// s3://{bucket}/{prefix}/date=YYYY-MM-DD/readings.parquet (same columns as the lake, without org). Days already sent
// are skipped (last_day); a failed day is retried next run. Bytes sent are metered (billing.usage lake.download_bytes,
// connector.calls counted). Up to 31 days per export per run, so a new export catches up gradually.

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/apache/arrow-go/v18/arrow/memory"
	"github.com/apache/arrow-go/v18/parquet"
	"github.com/apache/arrow-go/v18/parquet/compress"
	"github.com/apache/arrow-go/v18/parquet/pqarrow"
	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/catalog/rest"
	"github.com/apache/iceberg-go/table"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"github.com/zc8-io/zc8/packages/go-infra/secrets"
)

var (
	mExports      = obs.NewCounter("zc8_lake_exports_total", "Daily export files sent to customers' buckets.", "outcome")
	mExportsBytes = obs.NewCounter("zc8_lake_export_bytes_total", "Bytes sent to customers' buckets.")
)

type Exports struct {
	Cat  *rest.Catalog
	Pool *pgxpool.Pool
	Box  *secrets.Box
	Log  *slog.Logger
	Now  func() time.Time
}

type export struct {
	id, org, name, endpoint, region, bucket, prefix, keyID, secretEnc string
	pathStyle                                                         bool
	next                                                              time.Time
}

func (e *Exports) Run(ctx context.Context) error {
	rows, err := e.Pool.Query(ctx, `
		select id::text, organization_id::text, name, coalesce(endpoint, ''), region, bucket, prefix, path_style, access_key_id, secret_enc,
		       coalesce(last_day + 1, start_day)
		from transport.lake_exports where enabled`)
	if err != nil {
		return err
	}
	var list []export
	for rows.Next() {
		var x export
		if err := rows.Scan(&x.id, &x.org, &x.name, &x.endpoint, &x.region, &x.bucket, &x.prefix, &x.pathStyle, &x.keyID, &x.secretEnc, &x.next); err != nil {
			rows.Close()
			return err
		}
		list = append(list, x)
	}
	rows.Close()
	if len(list) == 0 {
		return nil
	}
	t, err := e.Cat.LoadTable(ctx, table.Identifier{Namespace, Readings})
	if err != nil {
		return err
	}
	now := time.Now
	if e.Now != nil {
		now = e.Now
	}
	today := now().UTC().Truncate(24 * time.Hour)
	for _, x := range list {
		secret, err := e.Box.Open(x.secretEnc)
		if err != nil {
			e.status(ctx, x.id, nil, "the secret key can't be read: save it again")
			continue
		}
		client := s3.New(s3.Options{
			Region:       x.region,
			Credentials:  credentials.NewStaticCredentialsProvider(x.keyID, secret, ""),
			UsePathStyle: x.pathStyle,
			BaseEndpoint: nonEmpty(x.endpoint),
		})
		for d, n := x.next.UTC(), 0; d.Before(today) && n < 31 && ctx.Err() == nil; d, n = d.AddDate(0, 0, 1), n+1 {
			size, err := e.day(ctx, t, client, x, d)
			if err != nil {
				mExports.Inc("error")
				e.status(ctx, x.id, nil, fmt.Sprintf("%s: %v", d.Format("2006-01-02"), err))
				e.Log.Warn("lake export failed", "export", x.id, "day", d.Format("2006-01-02"), "err", err)
				break
			}
			mExports.Inc("ok")
			mExportsBytes.Add(float64(size))
			day := d
			e.status(ctx, x.id, &day, fmt.Sprintf("sent %s (%d bytes)", d.Format("2006-01-02"), size))
			e.meter(ctx, x.org, size)
		}
	}
	return nil
}

func (e *Exports) day(ctx context.Context, t *table.Table, client *s3.Client, x export, d time.Time) (int, error) {
	filter := iceberg.NewAnd(
		iceberg.EqualTo(iceberg.Reference("org"), x.org),
		iceberg.GreaterThanEqual(iceberg.Reference("time"), iceberg.Timestamp(d.UnixMicro())),
		iceberg.LessThan(iceberg.Reference("time"), iceberg.Timestamp(d.AddDate(0, 0, 1).UnixMicro())),
	)
	cols := make([]string, 0, len(readingCols)-1)
	for _, c := range readingCols {
		if c.name != "org" {
			cols = append(cols, c.name)
		}
	}
	at, err := t.Scan(table.WithRowFilter(filter), table.WithSelectedFields(cols...)).ToArrowTable(ctx)
	if err != nil {
		return 0, fmt.Errorf("read: %w", err)
	}
	defer at.Release()
	var buf bytes.Buffer
	props := parquet.NewWriterProperties(parquet.WithCompression(compress.Codecs.Zstd))
	if err := pqarrow.WriteTable(at, &buf, max(1, at.NumRows()), props, pqarrow.NewArrowWriterProperties(pqarrow.WithAllocator(memory.DefaultAllocator))); err != nil {
		return 0, fmt.Errorf("parquet: %w", err)
	}
	key := strings.TrimLeft(fmt.Sprintf("%s/date=%s/readings.parquet", strings.Trim(x.prefix, "/"), d.Format("2006-01-02")), "/")
	pctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	if _, err := client.PutObject(pctx, &s3.PutObjectInput{Bucket: aws.String(x.bucket), Key: aws.String(key), Body: bytes.NewReader(buf.Bytes()), ContentType: aws.String("application/vnd.apache.parquet")}); err != nil {
		return 0, fmt.Errorf("upload to %s/%s: %w", x.bucket, key, err)
	}
	return buf.Len(), nil
}

func (e *Exports) status(ctx context.Context, id string, day *time.Time, msg string) {
	if day != nil {
		_, _ = e.Pool.Exec(ctx, `update transport.lake_exports set last_day = $2, last_status = $3, last_at = now() where id = $1::uuid`, id, *day, msg)
		return
	}
	_, _ = e.Pool.Exec(ctx, `update transport.lake_exports set last_status = $2, last_at = now() where id = $1::uuid`, id, msg)
}

// meter: the same monthly counters apps/api keeps (src/billing/usage.ts); alerts are sent by the API's next record.
func (e *Exports) meter(ctx context.Context, org string, size int) {
	month := time.Now().UTC().Format("2006-01") + "-01"
	for _, m := range []struct {
		metric string
		q      int
	}{{"lake.download_bytes", size}, {"connector.calls", 1}} {
		_, _ = e.Pool.Exec(ctx, `insert into billing.usage (organization_id, month, metric, quantity) values ($1::uuid, $2::date, $3, $4)
			on conflict (organization_id, month, metric) do update set quantity = billing.usage.quantity + excluded.quantity, updated_at = now()`, org, month, m.metric, m.q)
	}
}

func nonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
