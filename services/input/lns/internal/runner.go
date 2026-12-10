package internal

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"log"
	"strings"
	"sync/atomic"
	"time"

	MQTT "github.com/eclipse/paho.mqtt.golang"

	"github.com/zc8-io/zc8/packages/go-parse/devices/registry"
)

// Forwarder hands a registered device's uplink to the decode pipeline: JetStream ingest.{org}.{device}
// for services/parser (ingest.go) -- main.go picks it with LNS_FORWARD.
type Forwarder interface {
	Forward(server Server, d Device, ev *Event)
}

type Stats struct{ Up, Unknown, Unregistered, Forwarded, Acks, TxAcks, Status, Errors atomic.Int64 }

// Runner: one MQTT connection to one ChirpStack server's broker.
type Runner struct {
	Server   Server
	Password string
	Store    Store
	Forward  Forwarder
	Group    string // optional MQTT shared-subscription group (several replicas)
	// Persistent: keep a broker-side session so QoS 1 events queue while this service restarts.
	// Only for the one production instance -- a stopped persistent client leaves a queue behind.
	Persistent bool
	Stats      *Stats
	// Certificate mode (D53): one Runner per application -- AppID = the ChirpStack application id
	// (topic application/{AppID}/device/+/event/+), TLS = its client certificate, CertFP changes
	// when the certificate is renewed (reconnect).
	AppID  string
	TLS    *tls.Config
	CertFP string
	client MQTT.Client
}

// TLSFor builds the client TLS config for one application's certificate. The broker's own
// certificate is checked against the public roots (e.g. a DigiCert certificate for the broker's
// name) plus ChirpStack's client CA (brokers that use that CA for their own certificate too).
func TLSFor(certPEM, keyPEM, caPEM string) (*tls.Config, error) {
	pair, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil {
		return nil, err
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if caPEM != "" && !pool.AppendCertsFromPEM([]byte(caPEM)) {
		return nil, errors.New("bad CA certificate")
	}
	return &tls.Config{Certificates: []tls.Certificate{pair}, RootCAs: pool, MinVersion: tls.VersionTLS12}, nil
}

func (r *Runner) status(errText string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if r.AppID == "" {
		if err := r.Store.ServerConnStatus(ctx, r.Server.ID, errText); err != nil {
			log.Printf("[lns] %s: status: %v", r.Server.Name, err)
		}
		return
	}
	if err := r.Store.AppConnStatus(ctx, r.Server.ID, r.AppID, errText); err != nil {
		log.Printf("[lns] %s/%s: status: %v", r.Server.Name, r.AppID, err)
	}
}

// Fingerprint changes whenever the connection settings do (main reconnects on change).
func (r *Runner) Fingerprint() string {
	s := r.Server
	return strings.Join([]string{s.MQTTURL, s.MQTTUsername, s.MQTTPassword, s.MQTTTopic, fmt.Sprint(s.ForwardUplinks), s.Provider, r.AppID, r.CertFP}, "|")
}

func (r *Runner) Start(instance string) error {
	topic := r.Server.MQTTTopic
	clientID := fmt.Sprintf("zc8-lns-%s-%s", r.Server.ID[:8], instance)
	if r.AppID != "" {
		// ChirpStack's broker ACL lets this certificate read application/{AppID}/# only.
		topic = "application/" + r.AppID + "/device/+/event/+"
		clientID = fmt.Sprintf("zc8-lns-%s-%s-%s", r.Server.ID[:8], r.AppID[:8], instance)
	}
	if r.Group != "" {
		topic = "$share/" + r.Group + "/" + topic
	}
	opts := MQTT.NewClientOptions().
		AddBroker(r.Server.MQTTURL).
		SetClientID(clientID).
		SetUsername(r.Server.MQTTUsername).
		SetPassword(r.Password).
		SetCleanSession(!r.Persistent || r.Group != "").
		SetAutoReconnect(true).
		SetConnectRetry(true).
		SetConnectRetryInterval(10 * time.Second).
		SetOrderMatters(false)
	if r.TLS != nil {
		opts.SetTLSConfig(r.TLS)
	}
	opts.SetOnConnectHandler(func(c MQTT.Client) {
		mConnected.Add(1)
		if t := c.Subscribe(topic, 1, r.handle); t.Wait() && t.Error() != nil {
			log.Printf("[lns] %s: subscribe %s: %v", r.Server.Name, topic, t.Error())
			r.status("subscribe: " + t.Error().Error())
			return
		}
		r.status("")
		log.Printf("[lns] %s: subscribed %s", r.Server.Name, topic)
	})
	opts.SetConnectionLostHandler(func(_ MQTT.Client, err error) {
		mConnected.Add(-1)
		log.Printf("[lns] %s: connection lost: %v", r.Server.Name, err)
		r.status("connection lost: " + err.Error())
	})
	r.client = MQTT.NewClient(opts)
	t := r.client.Connect()
	if !t.WaitTimeout(15*time.Second) || t.Error() != nil {
		// SetConnectRetry keeps trying in the background.
		log.Printf("[lns] %s: first connect to %s not up yet (%v); retrying", r.Server.Name, r.Server.MQTTURL, t.Error())
		if t.Error() != nil {
			r.status("connect: " + t.Error().Error())
		}
	}
	return nil
}

// Metrics (DECISIONS.md D52), summed over every network server (no per-server label: server
// names are tenant configuration).
var (
	mConnected = obs.NewGauge("zc8_lns_mqtt_connected", "Network-server MQTT connections currently up.")
	mEvents    = obs.NewCounter("zc8_lns_events_total", "ChirpStack integration events received, by kind (up, txack, ack, status, ...).", "kind")
)

func (r *Runner) Stop() {
	if r.client != nil && r.client.IsConnected() {
		mConnected.Add(-1)
	}
	if r.client != nil {
		r.client.Disconnect(500)
	}
}

func (r *Runner) handle(_ MQTT.Client, msg MQTT.Message) { r.Process(msg.Topic(), msg.Payload()) }

// Process handles one network-server message, whichever way it arrived (the server's own MQTT
// broker, or NATS's MQTT listener through the LNS stream -- natsin.go).
func (r *Runner) Process(topic string, payload []byte) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var ev *Event
	var err error
	if r.Server.Provider == "thingpark" {
		ev, err = ParseThingPark(payload)
	} else {
		ev, err = ParseEvent(topic, payload)
	}
	if err != nil {
		r.Stats.Errors.Add(1)
		mEvents.Inc("unparsable")
		return
	}
	mEvents.Inc(ev.Kind)
	_ = r.Store.SeenEvents(ctx, r.Server)
	switch ev.Kind {
	case "up":
		r.uplink(ctx, ev)
	case "txack":
		r.Stats.TxAcks.Add(1)
		if ev.QueueItemID != "" {
			if _, err := r.Store.DownlinkSent(ctx, r.Server, ev.QueueItemID, ev.Time); err != nil {
				r.fail("txack", err)
			}
		}
	case "ack":
		r.Stats.Acks.Add(1)
		if ev.QueueItemID != "" && ev.Acknowledged != nil {
			if _, err := r.Store.DownlinkAck(ctx, r.Server, ev.QueueItemID, *ev.Acknowledged, ev.Time); err != nil {
				r.fail("ack", err)
			}
		}
	case "status":
		r.Stats.Status.Add(1)
		var battery *float64
		if !ev.BatteryLevelUnavailable && !ev.ExternalPowerSource {
			battery = ev.BatteryLevel
		}
		if err := r.Store.DeviceStatus(ctx, r.Server, ev.DeviceInfo.DevEUI, ev.Margin, battery); err != nil {
			r.fail("status", err)
		}
	}
}

func (r *Runner) uplink(ctx context.Context, ev *Event) {
	r.Stats.Up.Add(1)
	d, ok, err := r.Store.Device(ctx, r.Server.ID, ev.DeviceInfo.DevEUI)
	if err != nil {
		r.fail("device lookup", err)
		return
	}
	if !ok {
		// Not mirrored yet (created in ChirpStack since the last sync): next sync picks it up.
		r.Stats.Unknown.Add(1)
		return
	}
	var types []string
	if d.Model != "" && len(ev.Data) > 0 && ev.FPort != nil {
		recs, _ := registry.DecodeLNS(d.Model, "", ev.Data, d.DeviceID, providerOf(r.Server), uint64(*ev.FPort), ev.Time)
		seen := map[string]bool{}
		for _, rec := range recs {
			if !seen[rec.SensorType] {
				seen[rec.SensorType] = true
				types = append(types, rec.SensorType)
			}
		}
	}
	if err := r.Store.RecordUplink(ctx, r.Server, d, ev, types); err != nil {
		r.fail("record uplink", err)
	}
	if d.Model == "" {
		r.Stats.Unregistered.Add(1)
		return
	}
	if r.Server.ForwardUplinks && r.Forward != nil {
		r.Forward.Forward(r.Server, d, ev)
		r.Stats.Forwarded.Add(1)
	}
}

// providerOf: the `provider` tag a server's frames carry ("chirpstackv4" unless set).
func providerOf(s Server) string {
	if s.Provider == "" {
		return "chirpstackv4"
	}
	return s.Provider
}

func (r *Runner) fail(what string, err error) {
	r.Stats.Errors.Add(1)
	log.Printf("[lns] %s: %s: %v", r.Server.Name, what, err)
}
