// Identity resolution — port of infra/nats/reference/auth_callout.py's resolve(). Token parsing,
// secret comparison and JWT verification live here once; *where identities come from* is the
// Directory: Postgres in production (packages/go-infra/postgres -- apps/api's devices,
// device_credentials, auth.member/team_member, cached 60s) or the STUB_IDENTITIES JSON file
// (grants_test.go's fixtures, and setups without a database). Remaining gap: the Better Auth
// public key is still a PEM file, not fetched from apps/api's JWKS endpoint.
package internal

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"

	pgdir "github.com/zc8-io/zc8/packages/go-infra/postgres"
	"github.com/golang-jwt/jwt/v5"
	"github.com/nats-io/nkeys"
)

type Role string

const (
	RoleDevice   Role = "device"
	RolePublic   Role = "public"
	RoleMember   Role = "member"
	RoleOrgAdmin Role = "orgadmin"
	// RoleService: a transport service's own identity (token zs1_{service}_{secret}). Unlike the
	// other roles its permissions are not a scoped-signing-key template: they are computed per
	// service from its grants (ServicePermissions) and carried in the user JWT, which is
	// therefore signed with the APP account's plain signing key (SK_SERVICE).
	RoleService Role = "service"
	// RoleKiosk: the agent next to a TV/videowall (token zk1_{player}_{secret}, the same one
	// the /d player holds -- DECISIONS.md D34). Explicit permissions like RoleService, signed with
	// the same plain APP key: heartbeats/events out, its own commands and desired state in.
	RoleKiosk Role = "kiosk"
	// RoleLNS: a network-server connection publishing over NATS's MQTT listener (token
	// zl1_{server}_{secret} as the MQTT password, DECISIONS.md D53) -- a ThingPark MQTT connection.
	// Explicit permissions: its own uplink topics out, its own downlink topics in. Nothing else.
	RoleLNS Role = "lns"
	// RoleDJI: DJI Pilot 2 on an aircraft's remote controller, connected to NATS's MQTT listener as a
	// DJI Cloud API "third-party cloud" (token zdj1_{aircraft}_{secret} as the MQTT password, D54).
	RoleDJI Role = "dji"
	// RoleZctv: a video gateway's agent (services/zctv-agent; token ztv1_{gateway}_{secret}, the same one
	// it uses for apps/api's HTTPS endpoints -- DECISIONS.md D74). Explicit permissions: heartbeats and
	// camera readings out, config requests to apps/api; its own config and commands in.
	RoleZctv Role = "zctv"
	// RoleSite: a managed zc8 install's zc-agent (DECISIONS.md D84). No stored secret: its token is
	// zst1_{public NKey}_{signature of this connection's nonce} made with the NKey it enrolled with (the
	// private key never leaves the site, and a captured token can't be replayed on another connection).
	// Found by that public key in sites.sites. Explicit permissions: its heartbeat, events and API requests out,
	// its org's data (the store-and-forward relay of the site's DATA stream); its config and commands in.
	RoleSite Role = "site"
)

// SitePermissions: exactly one site's subjects. Data goes to its org's DATA subjects (JetStream publish,
// acked on its private inbox); everything else is site.{id}.* / siteapi.{id}.* / scmd.{id}.
func SitePermissions(org, site string) (pub, sub []string) {
	// + direct get of its org's DATA subjects: the relay asks for a device's last relayed message before a resend (D95)
	pub = []string{"site." + site + ".hb", "site." + site + ".evt", "siteapi." + site + ".>", "data." + org + ".>", "$JS.API.DIRECT.GET.DATA.data." + org + ".>"}
	sub = []string{"scmd." + site, "site." + site + ".cfg", SiteInbox(site) + ".>"}
	return
}

func SiteInbox(site string) string { return "_INBOX_site" + site }

// ResolveSite: an NKey login (D84). nkey = the client's public user key, sig = its signature of the
// server's nonce (base64url, what nats.go sends), nonce = from the auth request's client_info.
func (s *TokenResolver) ResolveSite(nkey, sig, nonce string) (Identity, error) {
	if nonce == "" || sig == "" {
		return Identity{}, fmt.Errorf("site login without a signed nonce")
	}
	kp, err := nkeys.FromPublicKey(nkey)
	if err != nil || !nkeys.IsValidPublicUserKey(nkey) {
		return Identity{}, fmt.Errorf("malformed site key")
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(sig, "="))
	if err != nil {
		if raw, err = base64.StdEncoding.DecodeString(sig); err != nil {
			return Identity{}, fmt.Errorf("malformed site signature")
		}
	}
	if err := kp.Verify([]byte(nonce), raw); err != nil {
		return Identity{}, fmt.Errorf("bad site signature")
	}
	site, org, active, ok, err := s.dir.SiteByKey(nkey)
	if err != nil {
		return Identity{}, fmt.Errorf("site lookup: %w", err)
	}
	if !ok || !active {
		return Identity{}, fmt.Errorf("unknown or disabled site")
	}
	pub, sub := SitePermissions(org, site)
	return Identity{
		Role:      RoleSite,
		Name:      "site:" + site,
		Tags:      []string{"org:" + org, "site:" + site},
		TTL:       10 * time.Minute, // disabling a site ends an open session within 10 minutes; new logins at once
		Pub:       pub,
		Sub:       sub,
		Responses: true,
	}, nil
}

// ZctvPermissions: exactly one gateway agent's subjects. It requests its config on zctvapi.{gw}.config
// (apps/api answers by publishing zctv.{gw}.config, also on every change), beats on zctv.{gw}.hb, sends
// readings on zctv.{gw}.rd and answers commands (probe, discover, resync, restart) on zcmd.{gw}.
func ZctvPermissions(gateway string) (pub, sub []string) {
	pub = []string{"zctv." + gateway + ".hb", "zctv." + gateway + ".rd", "zctvapi." + gateway + ".>"}
	sub = []string{"zcmd." + gateway, "zctv." + gateway + ".config", ZctvInbox(gateway) + ".>"}
	return
}

func ZctvInbox(gateway string) string { return "_INBOX_zctv" + gateway }

// DJIPermissions: exactly one controller's and its aircraft's DJI Cloud API topics (MQTT "/" =
// NATS "."): it publishes thing/product/{sn}/... and sys/product/{rc}/status, and reads what the
// cloud sends back to its controller (services, *_reply, property/set, drc/down). SNs are DJI
// serial numbers (uppercase letters and digits).
func DJIPermissions(rcSN, aircraftSN string) (pub, sub []string) {
	pub = []string{"thing.product." + rcSN + ".>", "thing.product." + aircraftSN + ".>", "sys.product." + rcSN + ".>"}
	sub = []string{"thing.product." + rcSN + ".>", "sys.product." + rcSN + ".>"}
	return
}

var djiSN = regexp.MustCompile(`^[0-9A-Z]{6,32}$`)

// LNSPermissions: one connection's MQTT topics, as NATS subjects (MQTT "/" = NATS "."):
// publish lns/{org}/{server}/up/{DevEUI}, subscribe lns/{org}/{server}/down/{DevEUI}.
func LNSPermissions(org, server string) (pub, sub []string) {
	base := "lns." + org + "." + server
	return []string{base + ".up.*"}, []string{base + ".down.*"}
}

// KioskPermissions: exactly one display's subjects. Requests it makes (dspapi.*) get their
// replies on a private inbox prefix; replies to the API's commands use the response permission.
// dashboards: what its screens show -- its pages subscribe to their live points (pub.{dashboard}.>,
// D97); a playlist change takes effect at the page's next login (it reconnects when its set changes).
func KioskPermissions(org, display string, dashboards ...string) (pub, sub []string) {
	base := org + "." + display
	pub = []string{"dsp." + base + ".hb", "dsp." + base + ".evt", "dspapi." + base + ".>"}
	sub = []string{"dcmd." + base, "dsp." + base + ".state", KioskInbox(display) + ".>"}
	for _, d := range dashboards {
		if validHex32(d) {
			sub = append(sub, "pub."+d+".>")
		}
	}
	return
}

func validHex32(s string) bool {
	if len(s) != 32 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func KioskInbox(display string) string { return "_INBOX_dsp" + display }

type Identity struct {
	Role Role
	Name string
	Tags []string
	TTL  time.Duration
	// Explicit permissions (RoleService/RoleKiosk; the scoped roles get theirs from the key template).
	Pub, Sub []string
	// Allow publishing one reply to each request received (RoleKiosk: command replies).
	Responses bool
}

// ServiceGrant: data one service may consume -- an org's subjects, public-only when that org is
// not the service's own (apps/docs/src/content/docs/engineering/decisions.md D1).
type ServiceGrant struct {
	Org        string `json:"org"`
	PublicOnly bool   `json:"public_only"`
}

// ServicePermissions computes a service's exact NATS permissions: per granted org, one durable
// consumer on DATA named out-{service}-{org}, creatable only with that org's filter (own org:
// data.{org}.>, other org: data.{org}.*.p.>), plus fetch/ack/info on that
// consumer alone, and a private inbox prefix. NATS puts a single-filter consumer's filter in the
// CREATE API subject, so the server itself refuses any consumer on data the service isn't routed.
func ServicePermissions(service string, grants []ServiceGrant) (pub, sub []string) {
	for _, g := range grants {
		consumer := "out-" + service + "-" + g.Org
		filter := "data." + g.Org + ".>"
		if g.PublicOnly {
			filter = "data." + g.Org + ".*.p.>"
		}
		pub = append(pub,
			"$JS.API.CONSUMER.CREATE.DATA."+consumer+"."+filter,
			"$JS.API.CONSUMER.INFO.DATA."+consumer,
			"$JS.API.CONSUMER.MSG.NEXT.DATA."+consumer,
			"$JS.ACK.DATA."+consumer+".>",
		)
	}
	return pub, []string{ServiceInbox(service) + ".>"}
}

// ServiceInbox is the custom inbox prefix a service connection must use (nats.CustomInboxPrefix):
// its replies can't be read by anyone else, and it can't read anyone else's.
func ServiceInbox(service string) string { return "_INBOX_" + service }

// Resolver turns a connect token into an Identity, or an error if it should be denied. Any
// error at all means deny -- same "fail closed" rule as the Python reference.
type Resolver interface {
	Resolve(token string) (Identity, error)
	ResolveSite(nkey, sig, nonce string) (Identity, error)
}

// Directory is the identity data source. found=false means "no such identity" (deny); a non-nil
// error means the lookup itself failed (also deny -- fail closed).
type Directory interface {
	DeviceSecret(device string) (org string, active bool, secretSHA256 string, found bool, err error)
	Share(token string) (dashboard string, found bool, err error)
	Membership(user, org string) (role string, teams []string, found bool, err error)
	Service(service string) (org string, active bool, secretSHA256 string, grants []ServiceGrant, found bool, err error)
	PlayerSecret(display string) (org string, secretSHA256 string, found bool, err error)
	PlayerDashboards(display string) ([]string, error)
	LNSConnectionSecret(server string) (org string, secretSHA256 string, found bool, err error)
	AircraftLogin(aircraft string) (org, rcSN, aircraftSN, secretSHA256 string, found bool, err error)
	TvAgentSecret(gateway string) (org string, active bool, secretSHA256 string, found bool, err error)
	SiteByKey(publicKey string) (site, org string, active, found bool, err error)
}

// ===== JSON directory (STUB_IDENTITIES, same shape as test_grants.py writes) =====

type stubDevice struct {
	Org          string `json:"org"`
	Active       bool   `json:"active"`
	SecretSHA256 string `json:"secret_sha256"`
}

type stubMembership struct {
	Role  string   `json:"role"`
	Teams []string `json:"teams"`
}

type stubService struct {
	Org          string         `json:"org"`
	Active       bool           `json:"active"`
	SecretSHA256 string         `json:"secret_sha256"`
	Grants       []ServiceGrant `json:"grants"`
}

type stubAircraft struct {
	Org          string `json:"org"`
	RCSN         string `json:"rc_sn"`
	AircraftSN   string `json:"aircraft_sn"`
	SecretSHA256 string `json:"secret_sha256"`
}

type stubSite struct {
	ID     string `json:"id"`
	Org    string `json:"org"`
	Active bool   `json:"active"`
}

type stubPlayer struct {
	Org          string   `json:"org"`
	SecretSHA256 string   `json:"secret_sha256"`
	Dashboards   []string `json:"dashboards,omitempty"`
}

type stubData struct {
	Players     map[string]stubPlayer                `json:"players"`
	TvAgents    map[string]stubDevice                `json:"tv_agents"`
	Sites       map[string]stubSite                  `json:"sites"` // by public NKey
	LNS         map[string]stubPlayer                `json:"lns"`
	Aircraft    map[string]stubAircraft              `json:"aircraft"`
	Services    map[string]stubService               `json:"services"`
	Devices     map[string]stubDevice                `json:"devices"`
	Shares      map[string]string                    `json:"shares"`
	Memberships map[string]map[string]stubMembership `json:"memberships"`
}

type jsonDirectory struct{ data stubData }

func (j jsonDirectory) DeviceSecret(device string) (string, bool, string, bool, error) {
	d, ok := j.data.Devices[device]
	return d.Org, d.Active, d.SecretSHA256, ok, nil
}

func (j jsonDirectory) PlayerSecret(display string) (string, string, bool, error) {
	d, ok := j.data.Players[display]
	return d.Org, d.SecretSHA256, ok, nil
}

func (j jsonDirectory) PlayerDashboards(display string) ([]string, error) {
	return j.data.Players[display].Dashboards, nil
}

func (j jsonDirectory) TvAgentSecret(gateway string) (string, bool, string, bool, error) {
	d, ok := j.data.TvAgents[gateway]
	return d.Org, d.Active, d.SecretSHA256, ok, nil
}

func (j jsonDirectory) SiteByKey(publicKey string) (string, string, bool, bool, error) {
	d, ok := j.data.Sites[publicKey]
	return d.ID, d.Org, d.Active, ok, nil
}

func (j jsonDirectory) LNSConnectionSecret(server string) (string, string, bool, error) {
	d, ok := j.data.LNS[server]
	return d.Org, d.SecretSHA256, ok, nil
}

func (j jsonDirectory) AircraftLogin(aircraft string) (string, string, string, string, bool, error) {
	a, ok := j.data.Aircraft[aircraft]
	return a.Org, a.RCSN, a.AircraftSN, a.SecretSHA256, ok, nil
}

func (j jsonDirectory) Share(token string) (string, bool, error) {
	dash, ok := j.data.Shares[token]
	return dash, ok, nil
}

func (j jsonDirectory) Membership(user, org string) (string, []string, bool, error) {
	m, ok := j.data.Memberships[user][org]
	return m.Role, m.Teams, ok, nil
}

func (j jsonDirectory) Service(service string) (string, bool, string, []ServiceGrant, bool, error) {
	s, ok := j.data.Services[service]
	return s.Org, s.Active, s.SecretSHA256, s.Grants, ok, nil
}

func NewJSONDirectory(identitiesPath string) (Directory, error) {
	raw, err := os.ReadFile(identitiesPath)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", identitiesPath, err)
	}
	var data stubData
	if err := json.Unmarshal(raw, &data); err != nil {
		return nil, fmt.Errorf("parse %s: %w", identitiesPath, err)
	}
	return jsonDirectory{data}, nil
}

// ===== Token resolver =====

type TokenResolver struct {
	dir        Directory
	baKeys     KeySource
	baIssuer   string
	baAudience string
}

// NewTokenResolver: keys verifies member JWTs (JWKS from apps/api, or a PEM file), issuer is the
// iss claim they must carry (apps/api NATS_JWT_ISSUER).
func NewTokenResolver(dir Directory, keys KeySource, issuer string) *TokenResolver {
	return &TokenResolver{dir: dir, baKeys: keys, baIssuer: issuer, baAudience: "nats"}
}

func (s *TokenResolver) Resolve(token string) (Identity, error) {
	switch {
	case strings.HasPrefix(token, "zd1_"):
		return s.resolveDevice(token)
	case strings.HasPrefix(token, "zp1_"):
		return s.resolvePublic(token)
	case strings.HasPrefix(token, "zs1_"):
		return s.resolveService(token)
	case strings.HasPrefix(token, "zk1_"): // kiosk player (D75)
		return s.resolvePlayer(token)
	case strings.HasPrefix(token, "ztv1_"): // zctv-agent (D75)
		return s.resolveZctv(token)
	case strings.HasPrefix(token, "zl1_"):
		return s.resolveLNS(token)
	case strings.HasPrefix(token, "zdj1_"):
		return s.resolveDJI(token)
	default:
		return s.resolveMember(token)
	}
}

func (s *TokenResolver) resolveDevice(token string) (Identity, error) {
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 {
		return Identity{}, fmt.Errorf("malformed device token")
	}
	devID, secret := parts[1], parts[2]
	org, active, wantSHA, ok, err := s.dir.DeviceSecret(devID)
	if err != nil {
		return Identity{}, fmt.Errorf("device lookup: %w", err)
	}
	if !ok || !active {
		return Identity{}, fmt.Errorf("bad device credentials")
	}
	digest := sha256.Sum256([]byte(secret))
	digestHex := hex.EncodeToString(digest[:])
	if !hmac.Equal([]byte(digestHex), []byte(wantSHA)) {
		return Identity{}, fmt.Errorf("bad device credentials")
	}
	return Identity{
		Role: RoleDevice,
		Name: "dev:" + devID,
		Tags: []string{"org:" + org, "device:" + devID},
		TTL:  24 * time.Hour,
	}, nil
}

func (s *TokenResolver) resolveService(token string) (Identity, error) {
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 {
		return Identity{}, fmt.Errorf("malformed service token")
	}
	svc, secret := parts[1], parts[2]
	org, active, wantSHA, grants, ok, err := s.dir.Service(svc)
	if err != nil {
		return Identity{}, fmt.Errorf("service lookup: %w", err)
	}
	if !ok || !active {
		return Identity{}, fmt.Errorf("bad service credentials")
	}
	digest := sha256.Sum256([]byte(secret))
	if !hmac.Equal([]byte(hex.EncodeToString(digest[:])), []byte(wantSHA)) {
		return Identity{}, fmt.Errorf("bad service credentials")
	}
	pub, sub := ServicePermissions(svc, grants)
	return Identity{
		Role: RoleService,
		Name: "svc:" + svc,
		Tags: []string{"org:" + org, "service:" + svc},
		TTL:  24 * time.Hour,
		Pub:  pub,
		Sub:  sub,
	}, nil
}

func (s *TokenResolver) resolvePlayer(token string) (Identity, error) {
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 {
		return Identity{}, fmt.Errorf("malformed display token")
	}
	display, secret := parts[1], parts[2]
	org, wantSHA, ok, err := s.dir.PlayerSecret(display)
	if err != nil {
		return Identity{}, fmt.Errorf("display lookup: %w", err)
	}
	if !ok {
		return Identity{}, fmt.Errorf("bad display credentials")
	}
	digest := sha256.Sum256([]byte(secret))
	if !hmac.Equal([]byte(hex.EncodeToString(digest[:])), []byte(wantSHA)) {
		return Identity{}, fmt.Errorf("bad display credentials")
	}
	// its screens' dashboards (live points for its pages); a failed lookup grants none -- the agent still works
	dashboards, _ := s.dir.PlayerDashboards(display)
	pub, sub := KioskPermissions(org, display, dashboards...)
	return Identity{
		Role:      RoleKiosk,
		Name:      "dsp:" + display,
		Tags:      []string{"org:" + org, "display:" + display},
		TTL:       24 * time.Hour,
		Pub:       pub,
		Sub:       sub,
		Responses: true,
	}, nil
}

func (s *TokenResolver) resolveZctv(token string) (Identity, error) {
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 {
		return Identity{}, fmt.Errorf("malformed gateway token")
	}
	gateway, secret := parts[1], parts[2]
	org, active, wantSHA, ok, err := s.dir.TvAgentSecret(gateway)
	if err != nil {
		return Identity{}, fmt.Errorf("gateway lookup: %w", err)
	}
	if !ok || !active {
		return Identity{}, fmt.Errorf("bad gateway credentials")
	}
	digest := sha256.Sum256([]byte(secret))
	if !hmac.Equal([]byte(hex.EncodeToString(digest[:])), []byte(wantSHA)) {
		return Identity{}, fmt.Errorf("bad gateway credentials")
	}
	pub, sub := ZctvPermissions(gateway)
	return Identity{
		Role:      RoleZctv,
		Name:      "zctv:" + gateway,
		Tags:      []string{"org:" + org, "gateway:" + gateway},
		TTL:       time.Hour, // a rotated/disabled token's session ends within the hour
		Pub:       pub,
		Sub:       sub,
		Responses: true,
	}, nil
}

func (s *TokenResolver) resolveLNS(token string) (Identity, error) {
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 {
		return Identity{}, fmt.Errorf("malformed network-server token")
	}
	server, secret := parts[1], parts[2]
	org, wantSHA, ok, err := s.dir.LNSConnectionSecret(server)
	if err != nil {
		return Identity{}, fmt.Errorf("network-server lookup: %w", err)
	}
	if !ok {
		return Identity{}, fmt.Errorf("bad network-server credentials")
	}
	digest := sha256.Sum256([]byte(secret))
	if !hmac.Equal([]byte(hex.EncodeToString(digest[:])), []byte(wantSHA)) {
		return Identity{}, fmt.Errorf("bad network-server credentials")
	}
	pub, sub := LNSPermissions(org, server)
	return Identity{
		Role: RoleLNS,
		Name: "lns:" + server,
		Tags: []string{"org:" + org, "lns:" + server},
		// Short: a rotated token's live session ends within the hour (the client reconnects and
		// signs in again, which a revoked token can't).
		TTL: time.Hour,
		Pub: pub,
		Sub: sub,
	}, nil
}

func (s *TokenResolver) resolveDJI(token string) (Identity, error) {
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 {
		return Identity{}, fmt.Errorf("malformed aircraft token")
	}
	aircraft, secret := parts[1], parts[2]
	org, rcSN, aircraftSN, wantSHA, ok, err := s.dir.AircraftLogin(aircraft)
	if err != nil {
		return Identity{}, fmt.Errorf("aircraft lookup: %w", err)
	}
	if !ok || !djiSN.MatchString(rcSN) || !djiSN.MatchString(aircraftSN) {
		return Identity{}, fmt.Errorf("bad aircraft credentials")
	}
	digest := sha256.Sum256([]byte(secret))
	if !hmac.Equal([]byte(hex.EncodeToString(digest[:])), []byte(wantSHA)) {
		return Identity{}, fmt.Errorf("bad aircraft credentials")
	}
	pub, sub := DJIPermissions(rcSN, aircraftSN)
	return Identity{
		Role: RoleDJI,
		Name: "dji:" + aircraft,
		Tags: []string{"org:" + org, "aircraft:" + aircraft},
		TTL:  12 * time.Hour,
		Pub:  pub,
		Sub:  sub,
	}, nil
}

func (s *TokenResolver) resolvePublic(token string) (Identity, error) {
	shareToken := strings.TrimPrefix(token, "zp1_")
	dash, ok, err := s.dir.Share(shareToken)
	if err != nil {
		return Identity{}, fmt.Errorf("share lookup: %w", err)
	}
	if !ok {
		return Identity{}, fmt.Errorf("unknown or revoked share token")
	}
	return Identity{
		Role: RolePublic,
		Name: "public:" + dash,
		Tags: []string{"dash:" + dash},
		TTL:  time.Hour,
	}, nil
}

func (s *TokenResolver) resolveMember(token string) (Identity, error) {
	claims := jwt.MapClaims{}
	parsed, err := jwt.ParseWithClaims(token, &claims, func(t *jwt.Token) (interface{}, error) {
		if t.Method.Alg() != "EdDSA" {
			return nil, fmt.Errorf("unexpected alg %s", t.Method.Alg())
		}
		kid, _ := t.Header["kid"].(string)
		return s.baKeys.Key(kid)
	}, jwt.WithIssuer(s.baIssuer), jwt.WithAudience(s.baAudience), jwt.WithValidMethods([]string{"EdDSA"}))
	if err != nil || !parsed.Valid {
		return Identity{}, fmt.Errorf("invalid Better Auth JWT: %w", err)
	}
	user, _ := claims["sub"].(string)
	org, _ := claims["activeOrganizationId"].(string)
	expF, _ := claims["exp"].(float64)

	role, memberTeams, ok, err := s.dir.Membership(user, org)
	if err != nil {
		return Identity{}, fmt.Errorf("membership lookup: %w", err)
	}
	if !ok {
		return Identity{}, fmt.Errorf("not a member of the active organization")
	}

	ttlSec := int64(expF) - time.Now().Unix()
	if ttlSec > 900 {
		ttlSec = 900
	}
	if ttlSec < 1 {
		ttlSec = 1
	}
	ttl := time.Duration(ttlSec) * time.Second

	if role == "owner" || role == "admin" {
		return Identity{Role: RoleOrgAdmin, Name: "user:" + user, Tags: []string{"org:" + org}, TTL: ttl}, nil
	}
	teams := memberTeams
	if len(teams) == 0 {
		teams = []string{"none"}
	}
	tags := append([]string{"org:" + org}, teamTags(teams)...)
	return Identity{Role: RoleMember, Name: "user:" + user, Tags: tags, TTL: ttl}, nil
}

func teamTags(teams []string) []string {
	out := make([]string, len(teams))
	for i, t := range teams {
		out[i] = "team:" + t
	}
	return out
}

// ===== Postgres directory =====

// PostgresDirectory adapts packages/go-infra/postgres to Directory.
type PostgresDirectory struct{ Dir *pgdir.Directory }

func (p PostgresDirectory) DeviceSecret(device string) (string, bool, string, bool, error) {
	s, ok, err := p.Dir.DeviceSecret(device)
	return s.Org, s.Active, s.SecretSHA256, ok, err
}

// Share: a zp1_ token -> its dashboard (kiosk.dashboard_shares, DECISIONS.md D10).
func (p PostgresDirectory) Share(token string) (string, bool, error) { return p.Dir.Share(token) }

func (p PostgresDirectory) Membership(user, org string) (string, []string, bool, error) {
	m, ok, err := p.Dir.Membership(user, org)
	return m.Role, m.Teams, ok, err
}

func (p PostgresDirectory) PlayerSecret(display string) (string, string, bool, error) {
	d, ok, err := p.Dir.PlayerSecret(display)
	return d.Org, d.SecretSHA256, ok, err
}

func (p PostgresDirectory) PlayerDashboards(display string) ([]string, error) {
	return p.Dir.PlayerDashboards(display)
}

func (p PostgresDirectory) TvAgentSecret(gateway string) (string, bool, string, bool, error) {
	d, ok, err := p.Dir.TvAgentSecret(gateway)
	return d.Org, d.Active, d.SecretSHA256, ok, err
}

func (p PostgresDirectory) SiteByKey(publicKey string) (string, string, bool, bool, error) {
	d, ok, err := p.Dir.SiteByKey(publicKey)
	return d.ID, d.Org, d.Active, ok, err
}

func (p PostgresDirectory) LNSConnectionSecret(server string) (string, string, bool, error) {
	d, ok, err := p.Dir.LNSConnectionSecret(server)
	return d.Org, d.SecretSHA256, ok, err
}

func (p PostgresDirectory) AircraftLogin(aircraft string) (string, string, string, string, bool, error) {
	a, ok, err := p.Dir.AircraftLogin(aircraft)
	return a.Org, a.RCSN, a.AircraftSN, a.SecretSHA256, ok, err
}

func (p PostgresDirectory) Service(service string) (string, bool, string, []ServiceGrant, bool, error) {
	si, ok, err := p.Dir.ServiceIdentity(service)
	grants := make([]ServiceGrant, len(si.Grants))
	for i, g := range si.Grants {
		grants[i] = ServiceGrant{Org: g.Org, PublicOnly: g.PublicOnly}
	}
	return si.Org, si.Active, si.SecretSHA256, grants, ok, err
}
