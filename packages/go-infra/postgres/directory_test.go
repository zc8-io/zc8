package postgres

import (
	"context"
	"os"
	"testing"
)

// Integration test against a real apps/api database (seeded: scripts/seed-auth.ts +
// seed-devices.ts). Skipped without DATABASE_URL.
func TestDirectory(t *testing.T) {
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		t.Skip("DATABASE_URL not set")
	}
	dir, err := Connect(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()

	var device, org, user string
	ctx := context.Background()
	if err := dir.pool.QueryRow(ctx, `select replace(d.id::text,'-',''), replace(d.organization_id::text,'-','') from public.devices d join public.device_credentials c on c.device_id = d.id limit 1`).Scan(&device, &org); err != nil {
		t.Skipf("no device with credentials seeded: %v", err)
	}
	if err := dir.pool.QueryRow(ctx, `select replace(user_id::text,'-','') from auth.member where organization_id = $1::uuid and role = 'owner' limit 1`, org).Scan(&user); err != nil {
		t.Fatal(err)
	}

	p, ok, err := dir.DeviceProfile(device)
	if err != nil || !ok || p.Org != org || len(p.Team) != 32 || p.Model == "" {
		t.Fatalf("DeviceProfile = %+v %v %v", p, ok, err)
	}
	s, ok, err := dir.DeviceSecret(device)
	if err != nil || !ok || !s.Active || len(s.SecretSHA256) != 64 || s.Org != org {
		t.Fatalf("DeviceSecret = %+v %v %v", s, ok, err)
	}
	m, ok, err := dir.Membership(user, org)
	if err != nil || !ok || m.Role != "owner" || len(m.Teams) == 0 {
		t.Fatalf("Membership = %+v %v %v", m, ok, err)
	}
	// Unknown / malformed ids are "not found", never errors.
	for _, bad := range []string{"ffffffffffffffffffffffffffffffff", "not-a-token", "'; drop table x; --"} {
		if _, ok, err := dir.DeviceSecret(bad); ok || err != nil {
			t.Fatalf("DeviceSecret(%q) = %v %v", bad, ok, err)
		}
	}
	if _, ok, err := dir.Membership(user, "ffffffffffffffffffffffffffffffff"); ok || err != nil {
		t.Fatalf("Membership(other org) = %v %v", ok, err)
	}
}

// Optional: SHARE_TOKEN=<48-hex share token> SHARE_DASHBOARD=<dashboard uuid> resolves it the way
// services/nats-auth does for zp1_ logins; SHARE_REVOKED=1 expects it to be denied.
func TestShareToken(t *testing.T) {
	url, tok, dash := os.Getenv("DATABASE_URL"), os.Getenv("SHARE_TOKEN"), os.Getenv("SHARE_DASHBOARD")
	if url == "" || tok == "" {
		t.Skip("DATABASE_URL/SHARE_TOKEN not set")
	}
	dir, err := Connect(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	got, ok, err := dir.Share(tok)
	if os.Getenv("SHARE_REVOKED") == "1" {
		if ok || err != nil {
			t.Fatalf("revoked share resolved: %v %v %v", got, ok, err)
		}
		return
	}
	if err != nil || !ok || got != Token(dash) {
		t.Fatalf("Share = %q %v %v, want %s", got, ok, err, Token(dash))
	}
	if _, ok, _ := dir.Share("f" + tok[1:]); ok {
		t.Fatal("altered token resolved")
	}
}

// D97: a paired player's dashboards (its screens' own + their playlists'), and the parser's fan-out index
// includes their series widgets. Read-only; skipped without a paired player that shows a dashboard.
func TestPlayerDashboards(t *testing.T) {
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		t.Skip("DATABASE_URL not set")
	}
	dir, err := Connect(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	ctx := context.Background()
	if got, err := dir.PlayerDashboards("'; drop table x; --"); got != nil || err != nil {
		t.Fatalf("malformed id = %v %v", got, err)
	}
	if got, err := dir.PlayerDashboards("ffffffffffffffffffffffffffffffff"); len(got) != 0 || err != nil {
		t.Fatalf("unknown player = %v %v", got, err)
	}
	var anyDevice string
	if dir.pool.QueryRow(ctx, `select replace(id::text,'-','') from public.devices limit 1`).Scan(&anyDevice) == nil {
		if _, err := dir.PublicBindings(anyDevice); err != nil {
			t.Fatalf("PublicBindings: %v", err)
		}
	}
	var player string
	if err := dir.pool.QueryRow(ctx, `select replace(p.id::text,'-','') from kiosk.players p join kiosk.screens s on s.player_id = p.id
		left join kiosk.playlist_items i on i.playlist_id = s.playlist_id
		where p.token_sha256 is not null and coalesce(s.dashboard_id, i.dashboard_id) is not null limit 1`).Scan(&player); err != nil {
		t.Skipf("no paired player showing a dashboard: %v", err)
	}
	dash, err := dir.PlayerDashboards(player)
	if err != nil || len(dash) == 0 {
		t.Fatalf("PlayerDashboards = %v %v", dash, err)
	}
	for _, d := range dash {
		if len(d) != 32 {
			t.Fatalf("not a subject token: %q", d)
		}
	}
	// a device on one of its series widgets is in the fan-out index under that dashboard
	var device string
	err = dir.pool.QueryRow(ctx, `select replace(s.device_id::text,'-','') from kiosk.dashboards db
		cross join lateral jsonb_array_elements(db.spec -> 'widgets') w(widget)
		cross join lateral jsonb_array_elements_text(w.widget -> 'sensorIds') sid(id)
		join public.sensors s on s.id = sid.id::uuid
		where replace(db.id::text,'-','') = any($1) and w.widget ->> 'type' = 'series' limit 1`, dash).Scan(&device)
	if err != nil {
		t.Logf("its dashboards have no series widget with sensors (%v): fan-out not checked", err)
		return
	}
	b, err := dir.PublicBindings(device)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, x := range b {
		for _, d := range dash {
			found = found || x.Dashboard == d
		}
	}
	if !found {
		t.Fatalf("PublicBindings(%s) = %+v: none of the player's dashboards %v", device, b, dash)
	}
}
