package internal

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/zc8-io/zc8/packages/go-infra/secrets"
	integration "github.com/zc8-io/zc8/packages/go-integration"
)

// Webhook (output.http-push): every batch is one request -- {"service","events":[Event...]} --
// to base_url with the configured method and headers. auth_type:
//
//	none
//	bearer  Authorization: Bearer <auth_credentials>
//	basic   Authorization: Basic base64(<auth_credentials> = "user:password")
//	hmac    X-Zc8-Signature: sha256=<hex HMAC-SHA256(timestamp + "." + body, auth_credentials)>
//	        X-Zc8-Timestamp: <unix seconds>   (receivers verify both and reject old timestamps)
//
// Any 2xx = delivered; anything else (or a timeout) = retried later with backoff.
type HTTPSink struct {
	service, url, method, contentType, authType, cred string
	headers                                           map[string]string
	client                                            *http.Client
}

func NewHTTPSink(e integration.Entry, box *secrets.Box) (Sink, error) {
	cred := ""
	if enc := integration.String(e.Config, "auth_credentials", ""); enc != "" {
		var err error
		if cred, err = box.Open(enc); err != nil {
			return nil, fmt.Errorf("auth_credentials: %w", err)
		}
	}
	headers := map[string]string{}
	if h, ok := e.Config["headers"].(map[string]any); ok {
		for k, v := range h {
			if s, ok := v.(string); ok {
				headers[k] = s
			}
		}
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if integration.Bool(e.Config, "tls_skip_verify", false) {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} //nolint:gosec // the operator's explicit choice per service
	}
	return &HTTPSink{
		service:     e.Token(),
		url:         integration.String(e.Config, "base_url", ""),
		method:      strings.ToUpper(integration.String(e.Config, "method", "POST")),
		contentType: integration.String(e.Config, "content_type", "application/json"),
		authType:    integration.String(e.Config, "auth_type", "none"),
		cred:        cred,
		headers:     headers,
		client:      &http.Client{Timeout: time.Duration(max(1, integration.Int(e.Config, "timeout_sec", 30))) * time.Second, Transport: tr},
	}, nil
}

func (s *HTTPSink) Open(context.Context) error {
	if !strings.HasPrefix(s.url, "http://") && !strings.HasPrefix(s.url, "https://") {
		return fmt.Errorf("base_url must be http(s)://...")
	}
	return nil
}
func (s *HTTPSink) Close()           {}
func (s *HTTPSink) Describe() string { return s.method + " " + s.url }

// Sign is the hmac auth header value (exported for receivers' tests and docs).
func Sign(secret string, ts int64, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(strconv.FormatInt(ts, 10) + "."))
	m.Write(body)
	return "sha256=" + hex.EncodeToString(m.Sum(nil))
}

func (s *HTTPSink) Deliver(ctx context.Context, events []Event) error {
	body, err := json.Marshal(map[string]any{"service": s.service, "events": events})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, s.method, s.url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", s.contentType)
	req.Header.Set("User-Agent", "zc8-webhook/1")
	for k, v := range s.headers {
		req.Header.Set(k, v)
	}
	switch s.authType {
	case "bearer":
		req.Header.Set("Authorization", "Bearer "+s.cred)
	case "basic":
		req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(s.cred)))
	case "hmac":
		ts := time.Now().Unix()
		req.Header.Set("X-Zc8-Timestamp", strconv.FormatInt(ts, 10))
		req.Header.Set("X-Zc8-Signature", Sign(s.cred, ts, body))
	}
	res, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("receiver answered %s", res.Status)
	}
	return nil
}
