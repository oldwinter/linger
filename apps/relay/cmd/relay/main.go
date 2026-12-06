// Command relay runs the Linger Relay: it splices phone WebSockets to data
// WebSockets the computer dials out, forwarding opaque frames both ways.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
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
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, logger); err != nil {
		logger.Error("relay.exited", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, logger *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	return runWithConfig(ctx, cfg, logger)
}

func runWithConfig(ctx context.Context, cfg config.Config, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}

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
	ln, err := net.Listen("tcp", cfg.HTTPAddress)
	if err != nil {
		return err
	}
	httpServer := buildHTTPServer(cfg, handler)
	serveErr := make(chan error, 1)
	go func() {
		defer ln.Close()
		if cfg.TLSEnabled() {
			serveErr <- httpServer.ServeTLS(ln, cfg.TLSCertFile, cfg.TLSKeyFile)
			return
		}
		serveErr <- httpServer.Serve(ln)
	}()
	logger.Info("relay.listening",
		"address", ln.Addr().String(),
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
	err = shutdownRelay(httpServer, server, connectorService, shutdownTimeout)
	if srvErr := <-serveErr; err == nil && srvErr != nil && !errors.Is(srvErr, http.ErrServerClosed) {
		return srvErr
	}
	return err
}

func shutdownRelay(
	httpServer *http.Server,
	server *relay.Server,
	connectorService *connectoringress.Service,
	timeout time.Duration,
) error {
	// Signal connector ingress before http.Server.Shutdown so active HTTP
	// long-polls (up to 25s) return immediately instead of blocking HTTP
	// shutdown until timeout.
	if connectorService != nil {
		connectorService.BeginShutdown()
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	// Drain HTTP requests and hijacked WebSocket tunnels concurrently so a
	// slow in-flight HTTP handler cannot exhaust shutdownTimeout and starve
	// WebSocket CloseGoingAway delivery.
	var (
		wg      sync.WaitGroup
		httpErr error
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		httpErr = httpServer.Shutdown(shutdownCtx)
	}()
	if server != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = server.Shutdown(shutdownCtx)
		}()
	}
	if connectorService != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = connectorService.Shutdown(shutdownCtx)
		}()
	}
	wg.Wait()
	if errors.Is(httpErr, context.DeadlineExceeded) {
		_ = httpServer.Close()
		return nil
	}
	return httpErr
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
