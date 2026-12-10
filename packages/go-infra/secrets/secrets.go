// Package secrets decrypts values apps/api stored with src/lib/secrets.ts (apps/docs/src/content/docs/engineering/
// DECISIONS.md D4): "v1:<iv base64>:<ciphertext||tag base64>", AES-256-GCM, key = SECRETS_KEY
// (32 bytes, base64). Standard library only.
package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"strings"
)

type Box struct{ aead cipher.AEAD }

// FromEnv builds a Box from SECRETS_KEY. Fails closed when it is missing or malformed.
func FromEnv() (*Box, error) {
	raw := os.Getenv("SECRETS_KEY")
	if raw == "" {
		return nil, errors.New("SECRETS_KEY is not set")
	}
	key, err := base64.StdEncoding.DecodeString(raw)
	if err != nil || len(key) != 32 {
		return nil, errors.New("SECRETS_KEY must be 32 bytes, base64-encoded")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Box{aead: aead}, nil
}

// Open decrypts one stored value. An empty string stays empty (secret not set).
func (b *Box) Open(stored string) (string, error) {
	if stored == "" {
		return "", nil
	}
	parts := strings.Split(stored, ":")
	if len(parts) != 3 || parts[0] != "v1" {
		return "", errors.New("unrecognized secret format")
	}
	iv, err := base64.StdEncoding.DecodeString(parts[1])
	if err != nil {
		return "", fmt.Errorf("secret iv: %w", err)
	}
	ct, err := base64.StdEncoding.DecodeString(parts[2])
	if err != nil {
		return "", fmt.Errorf("secret ciphertext: %w", err)
	}
	// cipher.AEAD panics on a wrong nonce size -- a corrupt stored value must be an error.
	if len(iv) != b.aead.NonceSize() || len(ct) < b.aead.Overhead() {
		return "", errors.New("malformed secret")
	}
	// Node's GCM output is ciphertext||tag, which is exactly what Go's Open expects.
	pt, err := b.aead.Open(nil, iv, ct, nil)
	if err != nil {
		return "", errors.New("secret decryption failed (wrong SECRETS_KEY?)")
	}
	return string(pt), nil
}
