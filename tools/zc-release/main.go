// zc-release: sign zc8 releases for sites and agents (DECISIONS.md D84; packages/go-update).
//
//	zc-release keygen  -out release.key                 new Ed25519 release key; prints its public key
//	zc-release pubkey  -key release.key                 print the public key of a key file
//	zc-release sign    -key release.key -in m.json -out release.json
//	zc-release verify  -keys "<pub>,<pub>" -in release.json
//	zc-release rotate  -key release.key -new "<pub>,<pub>" -out keys.json   signed key list (kind "keys")
//
// Keep release.key offline (a hardware token or an air-gapped machine): whoever holds it can update every
// site. The public key goes into the platform setting sites.releaseKeys and into each agent's ZC_RELEASE_KEYS.
// m.json is a Manifest (schema 1): version, channel, protocol {min,max}, migrations, images pinned by digest
// (docker buildx imagetools inspect <image> --format '{{json .Manifest.Digest}}'), binaries with SHA-256.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	update "github.com/zc8-io/zc8/packages/go-update"
)

func main() {
	if len(os.Args) < 2 {
		usage()
	}
	fs := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
	keyFile := fs.String("key", "", "release private key file")
	out := fs.String("out", "", "output file")
	in := fs.String("in", "", "input file")
	keys := fs.String("keys", "", "trusted public keys (base64, comma-separated)")
	newKeys := fs.String("new", "", "the new trusted public keys (rotate)")
	_ = fs.Parse(os.Args[2:])

	switch os.Args[1] {
	case "keygen":
		need(*out, "-out")
		if _, err := os.Stat(*out); err == nil {
			die("%s exists: refusing to overwrite a release key", *out)
		}
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		check(err)
		check(os.WriteFile(*out, []byte(base64.StdEncoding.EncodeToString(priv.Seed())+"\n"), 0o600))
		fmt.Println(update.KeyString(pub))
	case "pubkey":
		fmt.Println(update.KeyString(load(*keyFile).Public().(ed25519.PublicKey)))
	case "sign":
		need(*in, "-in")
		need(*out, "-out")
		var m update.Manifest
		b, err := os.ReadFile(*in)
		check(err)
		check(json.Unmarshal(b, &m))
		if m.PublishedAt.IsZero() {
			m.PublishedAt = time.Now().UTC().Truncate(time.Second)
		}
		env, err := update.Sign(m, load(*keyFile))
		check(err)
		write(*out, env)
		fmt.Printf("signed %s (%s)\n", m.Version, m.Channel)
	case "verify":
		need(*in, "-in")
		trusted, err := update.ParseKeys(*keys)
		check(err)
		var env update.Envelope
		b, err := os.ReadFile(*in)
		check(err)
		check(json.Unmarshal(b, &env))
		m, err := update.Open(env, trusted)
		check(err)
		fmt.Printf("ok: %s %s, protocol %d-%d, %d images, migrations=%v\n", m.Version, m.Channel, m.Protocol.Min, m.Protocol.Max, len(m.Images), m.Migrations)
	case "rotate":
		need(*out, "-out")
		next, err := update.ParseKeys(*newKeys)
		check(err)
		if len(next) == 0 {
			die("-new: at least one key")
		}
		var list []string
		for _, k := range next {
			list = append(list, update.KeyString(k))
		}
		env, err := update.Sign(update.Manifest{Schema: 1, Kind: "keys", Keys: list, PublishedAt: time.Now().UTC().Truncate(time.Second)}, load(*keyFile))
		check(err)
		write(*out, env)
		fmt.Printf("signed key list: %s\n", strings.Join(list, ", "))
	default:
		usage()
	}
}

func load(path string) ed25519.PrivateKey {
	need(path, "-key")
	b, err := os.ReadFile(path)
	check(err)
	seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b)))
	if err != nil || len(seed) != ed25519.SeedSize {
		die("%s isn't a release key", path)
	}
	return ed25519.NewKeyFromSeed(seed)
}

func write(path string, v any) {
	b, err := json.MarshalIndent(v, "", "  ")
	check(err)
	check(os.WriteFile(path, append(b, '\n'), 0o644))
}

func need(v, flag string) {
	if v == "" {
		die("%s is required", flag)
	}
}

func check(err error) {
	if err != nil {
		die("%v", err)
	}
}

func die(f string, a ...any) {
	fmt.Fprintf(os.Stderr, "zc-release: "+f+"\n", a...)
	os.Exit(1)
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: zc-release keygen|pubkey|sign|verify|rotate [flags]")
	os.Exit(2)
}
