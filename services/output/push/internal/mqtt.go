package internal

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	MQTT "github.com/eclipse/paho.mqtt.golang"

	"github.com/zc8-io/zc8/packages/go-infra/secrets"
	integration "github.com/zc8-io/zc8/packages/go-integration"
)

// MQTT (output.mqtt): every Event is one message on publish_topic_template, where {device_key}
// (and {device}) = the device id, {org}, {team} are filled in -- e.g. "zc8/{org}/{device_key}/data".
// QoS from the config (1 = the broker confirms each message before the batch counts as delivered).
type MQTTSink struct {
	service, broker, template string
	qos                       byte
	opts                      *MQTT.ClientOptions
	client                    MQTT.Client
}

func NewMQTTSink(e integration.Entry, box *secrets.Box) (Sink, error) {
	pw := ""
	if enc := integration.String(e.Config, "password", ""); enc != "" {
		var err error
		if pw, err = box.Open(enc); err != nil {
			return nil, fmt.Errorf("password: %w", err)
		}
	}
	scheme := "tcp"
	if integration.Bool(e.Config, "use_tls", false) {
		scheme = "ssl"
	}
	broker := fmt.Sprintf("%s://%s:%d", scheme, integration.String(e.Config, "host", ""), integration.Int(e.Config, "port", 1883))
	opts := MQTT.NewClientOptions().AddBroker(broker).
		SetClientID("zc8-out-" + e.Token()).
		SetUsername(integration.String(e.Config, "username", "")).SetPassword(pw).
		SetCleanSession(integration.Bool(e.Config, "clean_session", false)).
		SetKeepAlive(time.Duration(max(5, integration.Int(e.Config, "keep_alive_sec", 60))) * time.Second).
		SetConnectTimeout(time.Duration(max(1, integration.Int(e.Config, "connection_timeout_sec", 10))) * time.Second).
		SetMaxReconnectInterval(time.Duration(max(1, integration.Int(e.Config, "max_reconnect_interval_sec", 10))) * time.Second).
		SetAutoReconnect(true).SetConnectRetry(true)
	if scheme == "ssl" && integration.Bool(e.Config, "tls_skip_verify", false) {
		opts.SetTLSConfig(&tls.Config{InsecureSkipVerify: true}) //nolint:gosec // the operator's explicit choice per service
	}
	return &MQTTSink{
		service:  e.Token(),
		broker:   broker,
		template: integration.String(e.Config, "publish_topic_template", "devices/{device_key}/data"),
		qos:      byte(min(2, max(0, integration.Int(e.Config, "qos", 1)))),
		opts:     opts,
	}, nil
}

func (s *MQTTSink) Open(ctx context.Context) error {
	s.client = MQTT.NewClient(s.opts)
	t := s.client.Connect()
	if !t.WaitTimeout(15*time.Second) || t.Error() != nil {
		// Keeps retrying in the background (ConnectRetry); deliveries fail -> nak -> retried.
		return nil
	}
	return nil
}

func (s *MQTTSink) Close() {
	if s.client != nil {
		s.client.Disconnect(500)
	}
}

func (s *MQTTSink) Describe() string { return s.broker + " " + s.template }

// Topic fills the template for one event (exported for tests).
func Topic(template string, e Event) string {
	return strings.NewReplacer("{device_key}", e.Device, "{device}", e.Device, "{org}", e.Org, "{team}", e.Team).Replace(template)
}

func (s *MQTTSink) Deliver(ctx context.Context, events []Event) error {
	if !s.client.IsConnectionOpen() {
		return fmt.Errorf("not connected to %s", s.broker)
	}
	tokens := make([]MQTT.Token, 0, len(events))
	for _, e := range events {
		body, err := json.Marshal(e)
		if err != nil {
			return err
		}
		tokens = append(tokens, s.client.Publish(Topic(s.template, e), s.qos, false, body))
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(30 * time.Second)
	}
	for _, t := range tokens {
		if !t.WaitTimeout(time.Until(deadline)) {
			return fmt.Errorf("publish timed out")
		}
		if t.Error() != nil {
			return t.Error()
		}
	}
	return nil
}
