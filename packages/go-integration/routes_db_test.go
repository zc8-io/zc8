package integration

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Against a seeded apps/api database (scripts/seed-transport.ts): the IMT InfluxDB output gets
// the whole-org source, filtered to IMT's own subjects. Skipped without DATABASE_URL.
func TestLoadRoutesSeeded(t *testing.T) {
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		t.Skip("DATABASE_URL not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	var svc, org string
	if err := pool.QueryRow(ctx, `select id::text, organization_id::text from transport.services where service_type = 'output.influxdb3' limit 1`).Scan(&svc, &org); err != nil {
		t.Skipf("no seeded output.influxdb3 service: %v", err)
	}
	r, err := LoadRoutes(ctx, pool, svc, org)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Filters) != 1 || r.Filters[0] != "data."+token(org)+".>" {
		t.Fatalf("filters = %v", r.Filters)
	}
	if !r.Match(token(org), "none", "anydevice", "o", "air_temp") {
		t.Fatal("whole-org source should match every own device")
	}
}
