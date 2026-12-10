// JWT signing/decoding matching infra/nats/reference/auth_callout.py's hand-rolled format
// exactly (header is always the fixed {"typ":"JWT","alg":"ed25519-nkey"}; the NATS server
// verifies the signature cryptographically against the issuer nkey, not by re-deriving this
// JSON, so key ordering never matters -- only the exact bytes signed need to round-trip, which
// they do since Go's json.Marshal is already compact with no extra whitespace). xkey open/seal
// is nkeys' own Seal/Open (already produces/consumes the exact "xkv1" wire format the Python
// reference implements by hand with nacl.public.Box) -- no need to re-implement that here.
package internal

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"strings"

	"github.com/nats-io/nkeys"
)

func b64url(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

// SignJWT marshals claims to compact JSON and signs "header.payload" with kp, matching the
// reference's sign_jwt(). claims should be a map or struct that marshals to a JSON object.
func SignJWT(claims any, kp nkeys.KeyPair) (string, error) {
	header := b64url([]byte(`{"typ":"JWT","alg":"ed25519-nkey"}`))
	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("marshal claims: %w", err)
	}
	payload := b64url(payloadBytes)
	signingInput := header + "." + payload
	sig, err := kp.Sign([]byte(signingInput))
	if err != nil {
		return "", fmt.Errorf("sign: %w", err)
	}
	return signingInput + "." + b64url(sig), nil
}

// ClaimsOf decodes a JWT's payload (middle segment) into dst, without verifying the signature
// -- matching the reference's claims_of(), used only to read our own just-decrypted request,
// never to trust an unverified external token.
func ClaimsOf(token string, dst any) error {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return fmt.Errorf("not a JWT (expected 3 segments, got %d)", len(parts))
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return fmt.Errorf("decode payload: %w", err)
	}
	return json.Unmarshal(raw, dst)
}

func parseEd25519PublicKeyPEM(pemBytes []byte) (ed25519.PublicKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, fmt.Errorf("no PEM block found")
	}
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	edPub, ok := pub.(ed25519.PublicKey)
	if !ok {
		return nil, fmt.Errorf("not an Ed25519 public key")
	}
	return edPub, nil
}
