// ocpp: zc8's CSMS for OCPP 1.6J chargers (DECISIONS.md D57/D60; package internal has the protocol).
//
// Env: DATABASE_URL (apps/api's database), NATS_URL/NATS_CREDS (the "adapters" user: publish
// ingest.>, subscribe ocpp.cmd.> and answer), OCPP_ADDR (:8180), OCPP_INSTANCE, OCPP_HEARTBEAT_SEC
// (300), OCPP_METER_INTERVAL_SEC (60), OCPP_MEASURANDS, METRICS_ADDR (:9464).
package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go/jetstream"

	natsinfra "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"github.com/zc8-io/zc8/services/input/ocpp/internal"
)

var version = "dev"

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func envInt(k string, d int) int {
	if n, err := strconv.Atoi(os.Getenv(k)); err == nil && n >= 0 {
		return n
	}
	return d
}

func main() {
	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		log.Fatal("DATABASE_URL is required")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		log.Fatalf("postgres: %v", err)
	}
	defer pool.Close()
	obs.Serve("ocpp", version)
	obs.Ready("postgres", func() error { return pool.Ping(context.Background()) })

	csms := &internal.CSMS{
		Store:         internal.Store{Pool: pool},
		Heartbeat:     envInt("OCPP_HEARTBEAT_SEC", 300),
		MeterInterval: envInt("OCPP_METER_INTERVAL_SEC", 60),
		Measurands:    envOr("OCPP_MEASURANDS", "Energy.Active.Import.Register,Power.Active.Import,Current.Import,Voltage"),
	}
	if os.Getenv("NATS_URL") != "" {
		nc, err := natsinfra.Connect(natsinfra.ConfigFromEnv(), "ocpp", envOr("OCPP_INSTANCE", "0"))
		if err != nil {
			log.Fatalf("nats: %v", err)
		}
		defer nc.Drain()
		obs.WatchNATS(nc)
		js, err := jetstream.New(nc)
		if err != nil {
			log.Fatalf("jetstream: %v", err)
		}
		csms.NC, csms.JS = nc, js
	} else {
		log.Printf("[ocpp] NATS_URL not set: readings are not forwarded and no commands can reach chargers")
	}

	srv := &http.Server{Addr: envOr("OCPP_ADDR", ":8180"), Handler: csms, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		log.Printf("[ocpp] CSMS on %s (wss://{host}/ocpp/{chargePointId}, OCPP 1.6J)", srv.Addr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http: %v", err)
		}
	}()
	<-ctx.Done()
	shut, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shut)
}
