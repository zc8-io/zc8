package integration

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/zc8-io/zc8/packages/go-infra/secrets"
)

// ServiceToken returns the service's own NATS token, zs1_{service}_{secret} (decrypted from
// transport.service_credentials.secret_enc). services/nats-auth turns it into a JWT allowing only
// this service's consumers (apps/docs/src/content/docs/engineering/decisions.md D1).
func ServiceToken(ctx context.Context, pool *pgxpool.Pool, box *secrets.Box, serviceID string) (string, error) {
	var enc string
	var active bool
	err := pool.QueryRow(ctx, `select secret_enc, active from transport.service_credentials where service_id = $1::uuid`, serviceID).Scan(&enc, &active)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("service has no NATS identity (run apps/api scripts/seed-transport.ts or rotate it in the admin console)")
	}
	if err != nil {
		return "", err
	}
	if !active {
		return "", fmt.Errorf("service NATS identity is revoked")
	}
	secret, err := box.Open(enc)
	if err != nil {
		return "", err
	}
	return "zs1_" + token(serviceID) + "_" + secret, nil
}
