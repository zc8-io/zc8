// lake: zc8's data lake writer (D89). Every reading on DATA is kept in an Apache Iceberg table (zc8.readings,
// Parquet split by org / retention class / day) through an Iceberg REST catalog (Lakekeeper), plus context tables
// exported from Postgres; daily maintenance applies retention, compacts and expires snapshots.
//
//	lake [serve]                 follow DATA (durable consumer out-lake, NATS user "outputs"); ONE replica
//	lake backfill --org UUID --from 2026-01-22 [--to YYYY-MM-DD] [--influx-url URL] [--database iot_sensors]
//	                             copy an InfluxDB 3 database once, one day per query (token: INFLUX_TOKEN)
//	lake maintain [--dry-run]    one maintenance pass
//	lake context                 one context-table export
//	lake export                  one pass of the orgs' data exports (transport.lake_exports, D91)
//
// Env: LAKE_CATALOG_URL / LAKE_WAREHOUSE (else platform settings lake.catalogUrl / lake.warehouse, default
// warehouse "zc8"), LAKE_CATALOG_TOKEN (a catalog with auth), DATABASE_URL (apps/api's database: context tables,
// retention settings, orgs), NATS_* (packages/go-infra/nats), OUTPUT_INSTANCE, LAKE_FLUSH_EVERY (10m),
// LAKE_FLUSH_ROWS (200000), LAKE_MAINT_EVERY (24h), LAKE_CONTEXT_EVERY (1h), LAKE_EXPORTS_EVERY (1h; needs SECRETS_KEY),
// LAKE_SITE_FILES_EVERY (1m: sites' catch-up files, D96).
package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/apache/iceberg-go/catalog/rest"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go/jetstream"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"github.com/zc8-io/zc8/packages/go-infra/secrets"
	"github.com/zc8-io/zc8/services/output/lake/internal"
)

var version = "dev"

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	cmd := "serve"
	args := os.Args[1:]
	if len(args) > 0 && args[0] != "" && args[0][0] != '-' {
		cmd, args = args[0], args[1:]
	}
	var err error
	switch cmd {
	case "serve":
		err = serve(ctx, log)
	case "backfill":
		err = backfill(ctx, log, args)
	case "maintain":
		fs := flag.NewFlagSet("maintain", flag.ExitOnError)
		dry := fs.Bool("dry-run", false, "only report what would change")
		_ = fs.Parse(args)
		pool := optionalPool(ctx, log)
		cat := mustCatalog(ctx, pool)
		err = (&internal.Maint{Cat: cat, Pool: pool, Lock: &sync.Mutex{}, Log: log, DryRun: *dry}).Run(ctx)
	case "export":
		pool := optionalPool(ctx, log)
		box, berr := secrets.FromEnv()
		if pool == nil || berr != nil {
			err = fmt.Errorf("DATABASE_URL and SECRETS_KEY are required")
			break
		}
		err = (&internal.Exports{Cat: mustCatalog(ctx, pool), Pool: pool, Box: box, Log: log}).Run(ctx)
	case "context":
		pool := optionalPool(ctx, log)
		if pool == nil {
			err = fmt.Errorf("DATABASE_URL is required")
			break
		}
		err = internal.ExportContext(ctx, mustCatalog(ctx, pool), pool, log)
	default:
		err = fmt.Errorf("unknown command %q (serve, backfill, maintain, context)", cmd)
	}
	if err != nil {
		log.Error("lake", "cmd", cmd, "err", err)
		os.Exit(1)
	}
}

func serve(ctx context.Context, log *slog.Logger) error {
	pool := optionalPool(ctx, log)
	cat := mustCatalog(ctx, pool)
	nc, err := infranats.Connect(infranats.ConfigFromEnv(), "outputs", getenv("OUTPUT_INSTANCE", "lake-0"))
	if err != nil {
		return fmt.Errorf("nats: %w", err)
	}
	defer nc.Close()
	obs.Serve("lake", version)
	obs.WatchNATS(nc)
	js, err := jetstream.New(nc)
	if err != nil {
		return err
	}
	lock := &sync.Mutex{}
	w := &internal.Writer{Cat: cat, JS: js, Lock: lock, Log: log,
		FlushEvery: dur("LAKE_FLUSH_EVERY", 10*time.Minute), FlushRows: num("LAKE_FLUSH_ROWS", 200000)}
	m := &internal.Maint{Cat: cat, Pool: pool, Lock: lock, Log: log, Writer: w}
	go every(ctx, 2*time.Minute, dur("LAKE_MAINT_EVERY", 24*time.Hour), func() {
		if err := m.Run(ctx); err != nil {
			log.Error("lake maintenance", "err", err)
		}
	})
	if box, berr := secrets.FromEnv(); pool != nil && berr == nil {
		ex := &internal.Exports{Cat: cat, Pool: pool, Box: box, Log: log}
		go every(ctx, 5*time.Minute, dur("LAKE_EXPORTS_EVERY", time.Hour), func() {
			if err := ex.Run(ctx); err != nil {
				log.Error("lake exports", "err", err)
			}
		})
	} else if pool != nil {
		log.Warn("no SECRETS_KEY: the orgs' data exports don't run")
	}
	if pool != nil {
		si := &internal.SiteImports{Cat: cat, Pool: pool, Lock: lock, Log: log, Writer: w}
		go every(ctx, time.Minute, dur("LAKE_SITE_FILES_EVERY", time.Minute), func() {
			if err := si.Run(ctx); err != nil {
				log.Error("lake site catch-up files", "err", err)
			}
		})
		go every(ctx, 30*time.Second, dur("LAKE_CONTEXT_EVERY", time.Hour), func() {
			if err := internal.ExportContext(ctx, cat, pool, log); err != nil {
				log.Error("lake context export", "err", err)
			}
		})
	}
	// ONE writer: hold a Postgres advisory lock for the life of the process (a second copy waits here instead of
	// sharing the consumer -- two writers would each skip what the other fetched but hadn't committed).
	if pool != nil {
		conn, err := pool.Acquire(ctx)
		if err != nil {
			return fmt.Errorf("writer lock: %w", err)
		}
		defer conn.Release()
		log.Info("lake writer: waiting for the writer lock (another writer running holds it)")
		if _, err := conn.Exec(ctx, "select pg_advisory_lock($1)", writerLock); err != nil {
			return fmt.Errorf("writer lock: %w", err)
		}
		log.Info("lake writer: holding the writer lock")
	} else {
		log.Warn("no DATABASE_URL: nothing stops a second writer -- run exactly one")
	}
	err = w.Run(ctx)
	_ = nc.Drain()
	return err
}

// writerLock: Postgres advisory lock key of the one lake writer ("zc8_lake").
const writerLock int64 = 0x7a63385f6c616b65

func backfill(ctx context.Context, log *slog.Logger, args []string) error {
	fs := flag.NewFlagSet("backfill", flag.ExitOnError)
	influx := fs.String("influx-url", getenv("INFLUX_URL", "http://influxdb3-core:8181"), "InfluxDB 3 address")
	db := fs.String("database", "iot_sensors", "InfluxDB database")
	org := fs.String("org", "", "org UUID for rows without an org tag (required)")
	from := fs.String("from", "", "first day, YYYY-MM-DD (required)")
	to := fs.String("to", time.Now().UTC().Format("2006-01-02"), "day to stop before, YYYY-MM-DD (default today: the live writer covers it)")
	class := fs.String("data-class", "", "data class for rows without one (default iot)")
	per := fs.Int("days-per-commit", 7, "days per lake commit")
	_ = fs.Parse(args)
	if *org == "" || *from == "" {
		return fmt.Errorf("--org and --from are required")
	}
	f, err := time.Parse("2006-01-02", *from)
	if err != nil {
		return err
	}
	t, err := time.Parse("2006-01-02", *to)
	if err != nil {
		return err
	}
	pool := optionalPool(ctx, log)
	b := &internal.Backfill{Cat: mustCatalog(ctx, pool), InfluxURL: *influx, Token: os.Getenv("INFLUX_TOKEN"), Database: *db,
		Org: internal.UUID(*org), DataClass: *class, From: f, To: t, DaysPerCommit: max(1, *per), Lock: &sync.Mutex{}, Log: log,
		HTTP: &http.Client{Timeout: 5 * time.Minute}}
	return b.Run(ctx)
}

func optionalPool(ctx context.Context, log *slog.Logger) *pgxpool.Pool {
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		log.Warn("no DATABASE_URL: no context tables, default retention, departed orgs not detected")
		return nil
	}
	pool, err := pgxpool.New(ctx, url)
	if err == nil {
		err = pool.Ping(ctx)
	}
	if err != nil {
		log.Error("postgres", "err", err)
		os.Exit(1)
	}
	return pool
}

// mustCatalog: the env, else the platform settings (D61), else fail.
func mustCatalog(ctx context.Context, pool *pgxpool.Pool) *rest.Catalog {
	uri, wh := os.Getenv("LAKE_CATALOG_URL"), os.Getenv("LAKE_WAREHOUSE")
	if pool != nil {
		if uri == "" {
			uri = platformText(ctx, pool, "lake.catalogUrl")
		}
		if wh == "" {
			wh = platformText(ctx, pool, "lake.warehouse")
		}
	}
	if wh == "" {
		wh = "zc8"
	}
	if uri == "" {
		fmt.Fprintln(os.Stderr, "LAKE_CATALOG_URL (or the platform setting lake.catalogUrl) is required")
		os.Exit(1)
	}
	cat, err := internal.Catalog(ctx, uri, wh, os.Getenv("LAKE_CATALOG_TOKEN"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "catalog:", err)
		os.Exit(1)
	}
	return cat
}

func platformText(ctx context.Context, pool *pgxpool.Pool, key string) string {
	var v *string
	_ = pool.QueryRow(ctx, `select value #>> '{}' from settings.platform where key = $1`, key).Scan(&v)
	if v == nil {
		return ""
	}
	return *v
}

func every(ctx context.Context, first, period time.Duration, f func()) {
	t := time.NewTimer(first)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			f()
			t.Reset(period)
		}
	}
}

func getenv(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func dur(k string, d time.Duration) time.Duration {
	if v, err := time.ParseDuration(os.Getenv(k)); err == nil && v > 0 {
		return v
	}
	return d
}

func num(k string, d int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil && v > 0 {
		return v
	}
	return d
}
