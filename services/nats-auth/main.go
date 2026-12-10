// nats-auth: the production auth callout -- must behave exactly like
// infra/nats/reference/auth_callout.py (tested by grants_test.go, the Go port of
// infra/nats/reference/test_grants.py). See internal/identity.go for the one deliberate gap:
// identity data is still a stub file, not Postgres/JWKS.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nkeys"

	pgdir "github.com/zc8-io/zc8/packages/go-infra/postgres"
	"github.com/zc8-io/zc8/services/nats-auth/internal"
)

type roleKeys map[internal.Role]nkeys.KeyPair

type authRequest struct {
	UserNkey string `json:"user_nkey"`
	ServerID struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"server_id"`
	ConnectOpts struct {
		AuthToken string `json:"auth_token"`
		// MQTT clients (and user/password NATS clients) present credentials here instead: an MQTT
		// network-server connection's password is its zl1_ token (D53).
		User string `json:"user"`
		Pass string `json:"pass"`
	} `json:"connect_opts"`
	// The nonce this connection signed: a site's zst1_ token carries the site key's signature of it (D84).
	ClientInfo struct {
		Nonce string `json:"nonce"`
	} `json:"client_info"`
}

type requestEnvelope struct {
	Nats authRequest `json:"nats"`
}

// version: set at build time (-ldflags "-X main.version=..."); "dev" otherwise.
var version = "dev"

func main() {
	authSigningSeed := mustReadFile(mustEnv("AUTH_SIGNING_SEED"))
	authKP, err := nkeys.FromSeed(authSigningSeed)
	must(err, "auth signing key")
	authPub, err := authKP.PublicKey()
	must(err, "auth signing pubkey")

	xkeySeed := mustReadFile(mustEnv("AUTH_XKEY_SEED"))
	xkeyKP, err := nkeys.FromCurveSeed(xkeySeed)
	must(err, "auth xkey")

	roles := roleKeys{}
	for role, envVar := range map[internal.Role]string{
		internal.RoleDevice:   "SK_DEVICE",
		internal.RoleMember:   "SK_MEMBER",
		internal.RoleOrgAdmin: "SK_ORGADMIN",
		internal.RolePublic:   "SK_PUBLIC",
	} {
		kp, err := nkeys.FromSeed(mustReadFile(mustEnv(envVar)))
		must(err, "role key "+string(role))
		roles[role] = kp
	}

	// SK_SERVICE: the APP account's *plain* signing key (exported by infra/docker/nats-bootstrap's
	// wrapper), needed only to mint RoleService JWTs with explicit per-service permissions.
	// Optional: without it every zs1_ login is denied, nothing else changes.
	if path := os.Getenv("SK_SERVICE"); path != "" {
		kp, err := nkeys.FromSeed(mustReadFile(path))
		must(err, "service signing key")
		roles[internal.RoleService] = kp
		roles[internal.RoleKiosk] = kp // display agents: explicit permissions too (D34)
		roles[internal.RoleLNS] = kp   // network-server MQTT connections (D53)
		roles[internal.RoleDJI] = kp   // DJI Pilot 2 controllers (D54)
		roles[internal.RoleZctv] = kp  // video gateway agents (D74)
		roles[internal.RoleSite] = kp  // managed sites' zc-agent (D84)
	}

	appAccount := string(bytesTrimSpace(mustReadFile(mustEnv("APP_ACCOUNT"))))
	authAccount := string(bytesTrimSpace(mustReadFile(mustEnv("AUTH_ACCOUNT"))))
	evilOvergrant := os.Getenv("EVIL_OVERGRANT") == "1"

	// Identities from Postgres when DATABASE_URL is set (production; apps/api's schema), else the
	// STUB_IDENTITIES JSON file (grants_test.go spawns this binary with its own fixtures).
	var dir internal.Directory
	if dbURL := os.Getenv("DATABASE_URL"); dbURL != "" {
		pg, err := pgdir.Connect(context.Background(), dbURL)
		must(err, "postgres")
		defer pg.Close()
		dir = internal.PostgresDirectory{Dir: pg}
		log.Println("identities: postgres")
	} else {
		dir, err = internal.NewJSONDirectory(mustEnv("STUB_IDENTITIES"))
		must(err, "identities")
		log.Println("identities: STUB_IDENTITIES file")
	}
	// Member-JWT verification key: apps/api's JWKS when BETTER_AUTH_JWKS_URL is set (kid-selected,
	// rotation-safe -- DECISIONS.md D12), else the BETTER_AUTH_PUBKEY PEM file (grants_test.go).
	var chain internal.FirstOf
	if url := os.Getenv("BETTER_AUTH_JWKS_URL"); url != "" {
		chain = append(chain, internal.NewJWKS(url))
		log.Printf("member JWT keys: JWKS %s", url)
	}
	if path := os.Getenv("BETTER_AUTH_PUBKEY"); path != "" {
		pem, err := internal.NewPEMKey(path)
		must(err, "Better Auth pubkey")
		chain = append(chain, pem)
		log.Println("member JWT keys: BETTER_AUTH_PUBKEY file" + map[bool]string{true: " (fallback)", false: ""}[len(chain) > 1])
	}
	if len(chain) == 0 {
		log.Fatal("set BETTER_AUTH_JWKS_URL and/or BETTER_AUTH_PUBKEY")
	}
	var keys internal.KeySource = chain
	issuer := os.Getenv("BETTER_AUTH_ISSUER")
	if issuer == "" {
		issuer = "https://app.zc8.test" // the historical stub issuer; set it explicitly in production
	}
	resolver := internal.NewTokenResolver(dir, keys, issuer)

	opts := []nats.Option{
		nats.UserCredentials(mustEnv("AUTH_SERVICE_CREDS")),
		nats.MaxReconnects(-1),
		nats.ReconnectWait(2 * time.Second),
		nats.Name("nats-auth"),
	}
	if ca := os.Getenv("NATS_CA"); ca != "" {
		opts = append(opts, nats.RootCAs(ca))
	}
	if os.Getenv("NATS_TLS_FIRST") == "true" {
		opts = append(opts, nats.TLSHandshakeFirst())
	}

	nc, err := nats.Connect(mustEnv("NATS_URL"), opts...)
	must(err, "connect")
	defer nc.Close()
	obs.Serve("nats-auth", version)
	obs.WatchNATS(nc)

	handler := func(msg *nats.Msg) {
		handle(msg, xkeyKP, authKP, authPub, authAccount, appAccount, roles, resolver, evilOvergrant)
	}
	sub, err := nc.QueueSubscribe("$SYS.REQ.USER.AUTH", "auth-callout", handler)
	must(err, "subscribe")
	defer sub.Unsubscribe()

	log.Println("nats-auth ready")

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	<-stop
	log.Println("draining...")
	_ = nc.Drain()
	time.Sleep(200 * time.Millisecond) // let in-flight handle() calls finish responding
}

// Metrics (DECISIONS.md D52): sign-ins by result and role (a handful of roles; never the identity).
var (
	mAuth    = obs.NewCounter("zc8_auth_requests_total", "Auth-callout sign-ins, by result and role.", "result", "role")
	mLatency = obs.NewHistogram("zc8_auth_seconds", "Time to answer one auth-callout request.", nil)
)

func handle(
	msg *nats.Msg,
	xkeyKP nkeys.KeyPair,
	authKP nkeys.KeyPair,
	authPub string,
	authAccount string,
	appAccount string,
	roles roleKeys,
	resolver internal.Resolver,
	evilOvergrant bool,
) {
	t0 := time.Now()
	defer mLatency.Since(t0)
	serverXkey := msg.Header.Get("Nats-Server-Xkey")
	decrypted, err := xkeyKP.Open(msg.Data, serverXkey)
	if err != nil {
		log.Printf("deny  (could not decrypt request: %v)", err)
		return // no server xkey to encrypt a reply with -- nothing useful to send back
	}

	var env requestEnvelope
	if err := internal.ClaimsOf(string(decrypted), &env); err != nil {
		log.Printf("deny  (could not parse request: %v)", err)
		return
	}
	req := env.Nats

	now := time.Now().Unix()
	resp := map[string]any{
		"jti": newJTI(), "iat": now, "iss": authPub, "aud": req.ServerID.ID, "sub": req.UserNkey,
		"nats": map[string]any{"type": "authorization_response", "version": 2, "issuer_account": authAccount},
	}

	token := req.ConnectOpts.AuthToken
	if token == "" {
		token = req.ConnectOpts.Pass
	}
	var identity internal.Identity
	var rerr error
	if strings.HasPrefix(token, "zst1_") {
		// a site's zc-agent (D84): zst1_{its public NKey}_{its signature of this connection's nonce}
		parts := strings.SplitN(token, "_", 3)
		if len(parts) == 3 {
			identity, rerr = resolver.ResolveSite(parts[1], parts[2], req.ClientInfo.Nonce)
		} else {
			rerr = fmt.Errorf("malformed site token")
		}
	} else {
		identity, rerr = resolver.Resolve(token)
	}
	if rerr == nil {
		if _, haveKey := roles[identity.Role]; !haveKey {
			// e.g. a valid zs1_ token while SK_SERVICE isn't configured: deny, never fall back.
			rerr = fmt.Errorf("no signing key for role %s", identity.Role)
		}
	}
	var outcome string
	if rerr != nil {
		resp["nats"].(map[string]any)["error"] = "unauthorized"
		outcome = "deny  (" + rerr.Error() + ")"
		mAuth.Inc("denied", "none")
	} else {
		roleKP := roles[identity.Role]
		userClaims := map[string]any{
			"jti": newJTI(), "iat": now, "exp": now + int64(identity.TTL.Seconds()),
			"iss": mustPub(roleKP), "sub": req.UserNkey, "aud": appAccount, "name": identity.Name,
			"nats": map[string]any{"type": "user", "version": 2, "issuer_account": appAccount, "tags": identity.Tags},
		}
		if identity.Role == internal.RoleService || identity.Role == internal.RoleKiosk || identity.Role == internal.RoleLNS || identity.Role == internal.RoleDJI || identity.Role == internal.RoleZctv || identity.Role == internal.RoleSite {
			natsClaims := userClaims["nats"].(map[string]any)
			natsClaims["pub"] = map[string]any{"allow": identity.Pub}
			natsClaims["sub"] = map[string]any{"allow": identity.Sub}
			natsClaims["subs"] = 100
			if identity.Responses {
				natsClaims["resp"] = map[string]any{"max": 1, "ttl": 0}
			}
			if identity.Role == internal.RoleKiosk {
				natsClaims["subs"] = 10
				natsClaims["payload"] = 1 << 20 // screenshots
			}
			if identity.Role == internal.RoleZctv || identity.Role == internal.RoleSite {
				natsClaims["subs"] = 10
			}
		}
		if evilOvergrant {
			natsClaims := userClaims["nats"].(map[string]any)
			natsClaims["pub"] = map[string]any{"allow": []string{">"}}
			natsClaims["sub"] = map[string]any{"allow": []string{">"}}
		}
		userJWT, serr := internal.SignJWT(userClaims, roleKP)
		if serr != nil {
			resp["nats"].(map[string]any)["error"] = "unauthorized"
			outcome = "deny  (sign failed: " + serr.Error() + ")"
		} else {
			resp["nats"].(map[string]any)["jwt"] = userJWT
			outcome = "grant " + string(identity.Role) + " " + identity.Name
			mAuth.Inc("granted", string(identity.Role))
		}
	}

	respJWT, err := internal.SignJWT(resp, authKP)
	if err != nil {
		log.Printf("deny  (could not sign response: %v)", err)
		return
	}
	sealed, err := xkeyKP.Seal([]byte(respJWT), serverXkey)
	if err != nil {
		log.Printf("deny  (could not seal response: %v)", err)
		return
	}
	if err := msg.Respond(sealed); err != nil {
		log.Printf("respond failed: %v", err)
		return
	}
	log.Printf("%s  via %s", outcome, req.ServerID.Name)
}

func newJTI() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func mustPub(kp nkeys.KeyPair) string {
	p, err := kp.PublicKey()
	must(err, "public key")
	return p
}

func mustEnv(name string) string {
	v := os.Getenv(name)
	if v == "" {
		log.Fatalf("%s is required", name)
	}
	return v
}

func mustReadFile(path string) []byte {
	b, err := os.ReadFile(path)
	must(err, "read "+path)
	return bytesTrimSpace(b)
}

func bytesTrimSpace(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\n' || b[len(b)-1] == '\r' || b[len(b)-1] == ' ') {
		b = b[:len(b)-1]
	}
	return b
}

func must(err error, what string) {
	if err != nil {
		log.Fatalf("%s: %v", what, err)
	}
}
