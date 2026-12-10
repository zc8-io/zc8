package internal

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"slices"
	"strings"
	"testing"

	"github.com/nats-io/nkeys"
)

func TestServicePermissions(t *testing.T) {
	pub, sub := ServicePermissions("s1", []ServiceGrant{{Org: "own"}, {Org: "other", PublicOnly: true}})
	want := []string{
		"$JS.API.CONSUMER.CREATE.DATA.out-s1-own.data.own.>",
		"$JS.API.CONSUMER.INFO.DATA.out-s1-own",
		"$JS.API.CONSUMER.MSG.NEXT.DATA.out-s1-own",
		"$JS.ACK.DATA.out-s1-own.>",
		"$JS.API.CONSUMER.CREATE.DATA.out-s1-other.data.other.*.p.>",
		"$JS.API.CONSUMER.INFO.DATA.out-s1-other",
		"$JS.API.CONSUMER.MSG.NEXT.DATA.out-s1-other",
		"$JS.ACK.DATA.out-s1-other.>",
	}
	if !slices.Equal(pub, want) {
		t.Fatalf("pub = %v", pub)
	}
	if !slices.Equal(sub, []string{"_INBOX_s1.>"}) {
		t.Fatalf("sub = %v", sub)
	}
	// No grants (no profile routes data here): nothing to consume at all.
	if pub, _ := ServicePermissions("s2", nil); len(pub) != 0 {
		t.Fatalf("ungranted service got %v", pub)
	}
}

func TestResolveDisplay(t *testing.T) {
	org, display := "0198aaaabbbbccccddddeeeeffff0000", "0198111122223333444455556666aaaa"
	digest := sha256.Sum256([]byte("s3cret"))
	dir := jsonDirectory{data: stubData{Players: map[string]stubPlayer{display: {Org: org, SecretSHA256: hex.EncodeToString(digest[:])}}}}
	r := NewTokenResolver(dir, nil, "")
	id, err := r.Resolve("zk1_" + display + "_s3cret")
	if err != nil {
		t.Fatal(err)
	}
	if id.Role != RoleKiosk || !id.Responses {
		t.Fatalf("identity %+v", id)
	}
	want := "dcmd." + org + "." + display
	if id.Sub[0] != want || id.Pub[0] != "dsp."+org+"."+display+".hb" {
		t.Fatalf("permissions pub=%v sub=%v", id.Pub, id.Sub)
	}
	for _, p := range append(id.Pub, id.Sub...) {
		if p == ">" || p == "dsp.>" || p == "dcmd.>" {
			t.Fatalf("over-broad permission %q", p)
		}
	}
	if _, err := r.Resolve("zk1_" + display + "_wrong"); err == nil {
		t.Fatal("wrong secret accepted")
	}
	if _, err := r.Resolve("zk1_0198111122223333444455556666bbbb_s3cret"); err == nil {
		t.Fatal("unknown display accepted")
	}
}

func TestResolveLNS(t *testing.T) {
	org, server := "0198aaaabbbbccccddddeeeeffff0000", "01a20a67a3897ff3962659f644d3856c"
	digest := sha256.Sum256([]byte("t0ken"))
	dir := jsonDirectory{data: stubData{LNS: map[string]stubPlayer{server: {Org: org, SecretSHA256: hex.EncodeToString(digest[:])}}}}
	r := NewTokenResolver(dir, nil, "")
	id, err := r.Resolve("zl1_" + server + "_t0ken")
	if err != nil {
		t.Fatal(err)
	}
	base := "lns." + org + "." + server
	if id.Role != RoleLNS || !slices.Equal(id.Pub, []string{base + ".up.*"}) || !slices.Equal(id.Sub, []string{base + ".down.*"}) {
		t.Fatalf("identity %+v", id)
	}
	if _, err := r.Resolve("zl1_" + server + "_wrong"); err == nil {
		t.Fatal("wrong secret accepted")
	}
	if _, err := r.Resolve("zl1_0198111122223333444455556666bbbb_t0ken"); err == nil {
		t.Fatal("unknown connection accepted")
	}
}

func TestResolveDJI(t *testing.T) {
	org, aircraft := "0198aaaabbbbccccddddeeeeffff0000", "01a20c00000070008000000000000001"
	digest := sha256.Sum256([]byte("pil0t"))
	dir := jsonDirectory{data: stubData{Aircraft: map[string]stubAircraft{aircraft: {Org: org, RCSN: "5YSZK1A00B00", AircraftSN: "1581F6Q8D24AB00", SecretSHA256: hex.EncodeToString(digest[:])}}}}
	r := NewTokenResolver(dir, nil, "")
	id, err := r.Resolve("zdj1_" + aircraft + "_pil0t")
	if err != nil {
		t.Fatal(err)
	}
	if id.Role != RoleDJI || !slices.Contains(id.Pub, "thing.product.1581F6Q8D24AB00.>") || !slices.Contains(id.Sub, "thing.product.5YSZK1A00B00.>") {
		t.Fatalf("identity %+v", id)
	}
	for _, p := range append(id.Pub, id.Sub...) {
		if p == ">" || p == "thing.>" || p == "thing.product.>" {
			t.Fatalf("over-broad permission %q", p)
		}
	}
	if _, err := r.Resolve("zdj1_" + aircraft + "_wrong"); err == nil {
		t.Fatal("wrong secret accepted")
	}
}

func TestResolveZctv(t *testing.T) {
	gw := "0198111122223333444455556666cccc"
	digest := sha256.Sum256([]byte("s3cr_et-x"))
	sha := hex.EncodeToString(digest[:])
	dir := jsonDirectory{data: stubData{TvAgents: map[string]stubDevice{
		gw:                                 {Org: "platform", Active: true, SecretSHA256: sha},
		"0198111122223333444455556666dddd": {Org: "platform", Active: false, SecretSHA256: sha},
	}}}
	r := NewTokenResolver(dir, nil, "")
	id, err := r.Resolve("ztv1_" + gw + "_s3cr_et-x") // the secret may contain "_"
	if err != nil {
		t.Fatal(err)
	}
	if id.Role != RoleZctv || !id.Responses {
		t.Fatalf("identity %+v", id)
	}
	wantPub := []string{"zctv." + gw + ".hb", "zctv." + gw + ".rd", "zctvapi." + gw + ".>"}
	wantSub := []string{"zcmd." + gw, "zctv." + gw + ".config", "_INBOX_zctv" + gw + ".>"}
	if !slices.Equal(id.Pub, wantPub) || !slices.Equal(id.Sub, wantSub) {
		t.Fatalf("permissions pub=%v sub=%v", id.Pub, id.Sub)
	}
	if _, err := r.Resolve("ztv1_" + gw + "_wrong"); err == nil {
		t.Fatal("wrong secret accepted")
	}
	if _, err := r.Resolve("ztv1_0198111122223333444455556666dddd_s3cr_et-x"); err == nil {
		t.Fatal("disabled gateway accepted")
	}
}

// D75: the new prefixes resolve like the old ones.
func TestNewTokenPrefixes(t *testing.T) {
	org, display, gw := "0198aaaabbbbccccddddeeeeffff0000", "0198111122223333444455556666aaaa", "0198111122223333444455556666cccc"
	digest := sha256.Sum256([]byte("s3cret"))
	sha := hex.EncodeToString(digest[:])
	dir := jsonDirectory{data: stubData{
		Players:  map[string]stubPlayer{display: {Org: org, SecretSHA256: sha}},
		TvAgents: map[string]stubDevice{gw: {Org: org, Active: true, SecretSHA256: sha}},
	}}
	r := NewTokenResolver(dir, nil, "")
	if id, err := r.Resolve("zk1_" + display + "_s3cret"); err != nil || id.Role != RoleKiosk {
		t.Fatalf("zk1_: %+v %v", id, err)
	}
	if id, err := r.Resolve("ztv1_" + gw + "_s3cret"); err != nil || id.Role != RoleZctv {
		t.Fatalf("ztv1_: %+v %v", id, err)
	}
	// the pre-D75 prefixes are gone (D82)
	for _, old := range []string{"zdp1_" + display + "_s3cret", "zmg1_" + gw + "_s3cret"} {
		if _, err := r.Resolve(old); err == nil {
			t.Fatalf("%s accepted", old[:5])
		}
	}
}

// A site's zc-agent signs in with its NKey (D84): a good signature of the nonce by an enrolled, enabled
// key gets exactly the site's subjects; a wrong signature, an unknown key or a disabled site is denied.
func TestResolveSite(t *testing.T) {
	kp, _ := nkeys.CreateUser()
	pub, _ := kp.PublicKey()
	other, _ := nkeys.CreateUser()
	otherPub, _ := other.PublicKey()
	site, org := strings.Repeat("a", 32), strings.Repeat("b", 32)
	dir := jsonDirectory{data: stubData{Sites: map[string]stubSite{
		pub:      {ID: site, Org: org, Active: true},
		otherPub: {ID: strings.Repeat("c", 32), Org: org, Active: false},
	}}}
	r := NewTokenResolver(dir, nil, "")
	nonce := "Zm9vYmFybm9uY2U"
	sign := func(k nkeys.KeyPair, n string) string {
		s, _ := k.Sign([]byte(n))
		return base64.RawURLEncoding.EncodeToString(s)
	}
	id, err := r.ResolveSite(pub, sign(kp, nonce), nonce)
	if err != nil {
		t.Fatalf("good login denied: %v", err)
	}
	if id.Role != RoleSite || id.Name != "site:"+site || !id.Responses {
		t.Fatalf("identity %+v", id)
	}
	wantPub, wantSub := SitePermissions(org, site)
	if strings.Join(id.Pub, ",") != strings.Join(wantPub, ",") || strings.Join(id.Sub, ",") != strings.Join(wantSub, ",") {
		t.Fatalf("permissions %v %v", id.Pub, id.Sub)
	}
	if !strings.Contains(strings.Join(id.Pub, ","), "data."+org+".>") {
		t.Fatal("site can't relay its org's data")
	}
	for name, try := range map[string][3]string{
		"other nonce":    {pub, sign(kp, "other"), nonce},
		"other key sig":  {pub, sign(other, nonce), nonce},
		"disabled":       {otherPub, sign(other, nonce), nonce},
		"no nonce":       {pub, sign(kp, nonce), ""},
		"not a user key": {strings.Repeat("A", 56), sign(kp, nonce), nonce},
	} {
		if _, err := r.ResolveSite(try[0], try[1], try[2]); err == nil {
			t.Errorf("%s: granted", name)
		}
	}
	unknown, _ := nkeys.CreateUser()
	unknownPub, _ := unknown.PublicKey()
	if _, err := r.ResolveSite(unknownPub, sign(unknown, nonce), nonce); err == nil {
		t.Error("unknown key granted")
	}
}

// D97: a player's pages may subscribe to its screens' dashboards' live points, and nothing else under pub.
func TestKioskPermissionsDashboards(t *testing.T) {
	d1, bad := strings.Repeat("d", 32), "x.>"
	_, sub := KioskPermissions(strings.Repeat("a", 32), strings.Repeat("b", 32), d1, bad, "")
	var pubs []string
	for _, s := range sub {
		if strings.HasPrefix(s, "pub.") {
			pubs = append(pubs, s)
		}
	}
	if len(pubs) != 1 || pubs[0] != "pub."+d1+".>" {
		t.Fatalf("pub grants = %v", pubs)
	}
}
