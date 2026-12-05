// Command relay runs the Linger Relay: it splices phone WebSockets to data
// WebSockets the computer dials out, forwarding opaque frames both ways.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/relay/internal/config"
	"github.com/simplexai-labs/linger/apps/relay/internal/connectoringress"
	"github.com/simplexai-labs/linger/apps/relay/internal/push"
	"github.com/simplexai-labs/linger/apps/relay/internal/relay"
)

const shutdownTimeout = 10 * time.Second

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(logger); err != nil {
		logger.Error("relay.exited", "error", err)
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	server := relay.New(relay.Options{
		Logger:         logger,
		TrustedProxies: cfg.TrustedProxies,
		IdentityKey:    cfg.IdentityPrivateKey,
	})
	handler := server.Handler()
	var connectorService *connectoringress.Service
	if cfg.PushSealKey != nil || cfg.ConnectorIngressKey != nil {
		mux := http.NewServeMux()
		if cfg.PushSealKey != nil {
			pushOpts := push.Options{
				SealKey:       cfg.PushSealKey,
				Logger:        logger,
				ClientAddress: server.ClientAddress,
			}
			if cfg.PushExpoAccessToken != "" {
				pushOpts.ExpoAccessToken = cfg.PushExpoAccessToken
				pushOpts.ExpoURL = cfg.PushExpoURL
			}
			if cfg.PushAPNs != nil {
				pushOpts.APNs = &push.APNsConfig{
					KeyID:         cfg.PushAPNs.KeyID,
					TeamID:        cfg.PushAPNs.TeamID,
					BundleID:      cfg.PushAPNs.BundleID,
					PrivateKeyPEM: cfg.PushAPNs.PrivateKeyPEM,
					Sandbox:       cfg.PushAPNs.Sandbox,
				}
			}
			if cfg.PushFCM != nil {
				pushOpts.FCM = &push.FCMConfig{
					ProjectID:     cfg.PushFCM.ProjectID,
					ClientEmail:   cfg.PushFCM.ClientEmail,
					PrivateKeyPEM: cfg.PushFCM.PrivateKeyPEM,
				}
			}
			pushService, err := push.New(pushOpts)
			if err != nil {
				return err
			}
			pushService.Register(mux)
			logger.Info("relay.push_enabled",
				"expo", pushService.HasBackend(push.ProviderExpo),
				"apns", pushService.HasBackend(push.ProviderAPNs),
				"apns_sandbox", cfg.PushAPNs != nil && cfg.PushAPNs.Sandbox,
				"fcm", pushService.HasBackend(push.ProviderFCM),
			)
		}
		if cfg.ConnectorIngressKey != nil {
			svc, err := connectoringress.New(connectoringress.Options{
				HostAuthKey:   cfg.ConnectorIngressKey,
				Logger:        logger,
				ClientAddress: server.ClientAddress,
			})
			if err != nil {
				return err
			}
			svc.Register(mux)
			connectorService = svc
			logger.Info("relay.connector_ingress_enabled")
		}
		mux.Handle("/", handler)
		handler = mux
	}
	httpServer := buildHTTPServer(cfg, handler)
	serveErr := make(chan error, 1)
	go func() {
		if cfg.TLSEnabled() {
			serveErr <- httpServer.ListenAndServeTLS(cfg.TLSCertFile, cfg.TLSKeyFile)
			return
		}
		serveErr <- httpServer.ListenAndServe()
	}()
	logger.Info("relay.listening",
		"address", cfg.HTTPAddress,
		"tls", cfg.TLSEnabled(),
		"identity_key", len(cfg.IdentityPrivateKey) > 0,
		"trusted_proxies", len(cfg.TrustedProxies),
	)

	select {
	case err := <-serveErr:
		return err
	case <-ctx.Done():
	}
	logger.Info("relay.shutting_down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := httpServer.Shutdown(shutdownCtx); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	// Upgraded sockets are outside http.Server's tracking; close them with
	// going away so phones and hosts reconnect promptly.
	_ = server.Shutdown(shutdownCtx)
	if connectorService != nil {
		_ = connectorService.Shutdown(shutdownCtx)
	}
	return nil
}

func buildHTTPServer(cfg config.Config, handler http.Handler) *http.Server {
	srv := &http.Server{
		Addr:              cfg.HTTPAddress,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}
	if cfg.TLSEnabled() {
		srv.TLSConfig = &tls.Config{
			MinVersion: tls.VersionTLS12,
		}
	}
	return srv
}
