package app

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
)

func TestRegisterExternalChannelsTunnelOptionalLifecycle(t *testing.T) {
	t.Parallel()
	t.Run("unset config is clean no-op", func(t *testing.T) {
		a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
		if err := a.registerExternalChannels(config.Default()); err != nil {
			t.Fatalf("registerExternalChannels: %v", err)
		}
		if a.externalChannels == nil {
			t.Fatal("expected externalChannels service to be registered")
		}
		if a.externalChannelTunnel != nil {
			t.Fatal("expected externalChannelTunnel to stay nil when Relay config is unset")
		}
	})

	t.Run("configured tunnel wires deterministic host id and shuts down cleanly", func(t *testing.T) {
		workerCtx, stopWorkers := context.WithCancel(context.Background())
		a := &App{
			logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
			signingKey:    bytes.Repeat([]byte{0x21}, 32),
			stopStreams:   func() {},
			workerContext: workerCtx,
			stopWorkers:   stopWorkers,
		}
		cfg := config.Default()
		cfg.ExternalChannels = config.ExternalChannelsConfig{
			RelayURL:    "http://127.0.0.1:1",
			RelaySecret: bytes.Repeat([]byte{0x33}, 32),
		}
		if err := a.registerExternalChannels(cfg); err != nil {
			t.Fatalf("registerExternalChannels: %v", err)
		}
		if a.externalChannelTunnel == nil {
			t.Fatal("expected externalChannelTunnel to be created")
		}
		hostA := a.externalChannelTunnel.HostID()
		if hostA == "" {
			t.Fatal("expected deterministic HostID")
		}

		// Start only the ExternalChannelTunnel worker and confirm CloseContext stops it cleanly.
		a.workerWG.Add(1)
		go func() {
			defer a.workerWG.Done()
			a.externalChannelTunnel.Run(a.workerContext)
		}()
		closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := a.CloseContext(closeCtx); err != nil {
			t.Fatalf("CloseContext with external channel tunnel: %v", err)
		}
	})

	t.Run("explicit relay host id is honored", func(t *testing.T) {
		a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
		cfg := config.Default()
		cfg.ExternalChannels = config.ExternalChannelsConfig{
			RelayURL:    "https://relay.example.com",
			RelaySecret: bytes.Repeat([]byte{0x44}, 32),
			RelayHostID: "custom_host_42",
		}
		if err := a.registerExternalChannels(cfg); err != nil {
			t.Fatalf("registerExternalChannels: %v", err)
		}
		if a.externalChannelTunnel == nil || a.externalChannelTunnel.HostID() != "custom_host_42" {
			t.Fatalf("unexpected tunnel host ID: %+v", a.externalChannelTunnel)
		}
	})
}

func TestInboundWebhookAndExternalChannelEnforceMaxBytesReader413(t *testing.T) {
	t.Parallel()
	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}

	t.Run("inbound webhook rejects body over 1 MiB with 413", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_test_webhook_413")
		oversized := bytes.Repeat([]byte("A"), webhook.MaxInboundBodyBytes+1)
		c.Request = httptest.NewRequest(http.MethodPost, "/hooks/v1/wh_0123456789abcdef0123456789abcdef", bytes.NewReader(oversized))
		c.Params = gin.Params{{Key: "hookId", Value: "wh_0123456789abcdef0123456789abcdef"}}
		a.receiveInboundWebhook(c)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("status=%d body=%s, want 413", rec.Code, rec.Body.String())
		}
	})

	t.Run("external channel callback rejects body over 1 MiB with 413", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_test_external_413")
		oversized := bytes.Repeat([]byte("B"), externalchannel.MaxInboundBodyBytes+1)
		c.Request = httptest.NewRequest(http.MethodPost, "/hooks/external/slack/ecrt_1", bytes.NewReader(oversized))
		c.Params = gin.Params{{Key: "provider", Value: "slack"}, {Key: "relayRouteId", Value: "ecrt_1"}}
		a.receiveExternalChannelCallback(c)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("status=%d body=%s, want 413", rec.Code, rec.Body.String())
		}
	})
}
