package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/billing"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/entitlement"
	"github.com/oldwinter/lingerx-companion-cloud/internal/relay"
	"github.com/oldwinter/lingerx-companion-cloud/internal/server"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		printUsage(stderr)
		return errors.New("subcommand is required: serve, keygen, or redeem-create")
	}
	switch args[0] {
	case "serve":
		return runServe(args[1:], stderr)
	case "keygen":
		return runKeygen(args[1:], stdout)
	case "redeem-create":
		return runRedeemCreate(args[1:], stdout)
	case "-h", "--help", "help":
		printUsage(stdout)
		return nil
	default:
		printUsage(stderr)
		return fmt.Errorf("unknown subcommand %q", args[0])
	}
}

func printUsage(w io.Writer) {
	_, _ = fmt.Fprintln(w, "Usage: companion-cloud <serve|keygen|redeem-create> [flags]")
	_, _ = fmt.Fprintln(w, "")
	_, _ = fmt.Fprintln(w, "Subcommands:")
	_, _ = fmt.Fprintln(w, "  serve          Run the companion-cloud HTTP and blind WebSocket Relay server")
	_, _ = fmt.Fprintln(w, "  keygen         Generate Ed25519 keys for entitlement signing and/or relay identity")
	_, _ = fmt.Fprintln(w, "  redeem-create  Batch-generate redemption codes and store their SHA-256 hashes")
}

func runServe(args []string, logOut io.Writer) error {
	cfg := config.LoadFromEnv()
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(logOut)
	fs.StringVar(&cfg.Mode, "mode", cfg.Mode, "Deployment mode: self-hosted or cloud")
	fs.StringVar(&cfg.ListenAddr, "listen", cfg.ListenAddr, "HTTP listen address")
	fs.StringVar(&cfg.PublicURL, "public-url", cfg.PublicURL, "External public HTTP base URL")
	fs.StringVar(&cfg.DataDir, "data-dir", cfg.DataDir, "Data directory for SQLite, keys, and local blobs")
	fs.StringVar(&cfg.DatabaseURL, "database-url", cfg.DatabaseURL, "Database URL (sqlite://... or postgres://...)")
	fs.StringVar(&cfg.BlobBackend, "blob-backend", cfg.BlobBackend, "Blob backend: local or s3")
	fs.StringVar(&cfg.SigningKeyFile, "signing-key-file", cfg.SigningKeyFile, "Path to Ed25519 entitlement signing key file")
	fs.StringVar(&cfg.RelayKeyFile, "relay-key-file", cfg.RelayKeyFile, "Path to Ed25519 relay static identity key file")
	fs.StringVar(&cfg.RelayPublicURL, "relay-public-url", cfg.RelayPublicURL, "Advertised public ws/wss URL for /v1/relay/info")
	fs.StringVar(&cfg.RelayPublicHost, "relay-public-host", cfg.RelayPublicHost, "Override host[:port] bound into relay challenge signatures")
	fs.BoolVar(&cfg.RelayRequireToken, "relay-require-entitlement", cfg.RelayRequireToken, "Require X-Companion-Entitlement header on relay sockets")
	fs.BoolVar(&cfg.TrustProxyHeaders, "trust-proxy-headers", cfg.TrustProxyHeaders, "Trust X-Forwarded-Proto headers from reverse proxies")
	fs.StringVar(&cfg.DNSResolverAddr, "dns-resolver", cfg.DNSResolverAddr, "Optional host:port UDP DNS server for custom-domain TXT verification")
	if err := fs.Parse(args); err != nil {
		return err
	}

	logger := slog.New(slog.NewJSONHandler(logOut, &slog.HandlerOptions{Level: slog.LevelInfo}))
	shutdownSignals := []os.Signal{syscall.SIGINT, syscall.SIGTERM}
	ctx, stop := signal.NotifyContext(context.Background(), shutdownSignals...)
	defer stop()

	app, err := server.New(ctx, cfg)
	if err != nil {
		return err
	}
	defer func() { _ = app.Close() }()

	httpServer := app.NewHTTPServer()
	errCh := make(chan error, 1)
	go func() {
		logger.Info("companion_cloud.listening",
			"addr", cfg.ListenAddr,
			"mode", cfg.Mode,
			"driver", app.DB.Driver(),
			"entitlement_kid", app.KeyRing.ActiveKid(),
			"relay_static_public_key", app.Relay.Identity().PublicKeyBase64(),
		)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
			return
		}
		errCh <- nil
	}()

	select {
	case <-ctx.Done():
		logger.Info("companion_cloud.shutting_down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutdownCtx)
		return <-errCh
	case err := <-errCh:
		return err
	}
}

func runKeygen(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("keygen", flag.ContinueOnError)
	purpose := fs.String("purpose", "all", "Key purpose: entitlement, relay, or all")
	kid := fs.String("kid", "", "Optional explicit key ID for entitlement signing key")
	outFile := fs.String("out", "", "Optional output path to persist key file (0600)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	result := map[string]any{}
	switch strings.ToLower(strings.TrimSpace(*purpose)) {
	case "entitlement", "all":
		keyID, pub, priv, err := entitlement.GenerateKeyPair(*kid)
		if err != nil {
			return err
		}
		ring := entitlement.NewKeyRing()
		if err := ring.AddKeyPair(keyID, priv, true); err != nil {
			return err
		}
		if *outFile != "" && *purpose == "entitlement" {
			if err := ring.SaveToFile(*outFile); err != nil {
				return err
			}
		}
		result["entitlement"] = map[string]string{
			"kid":              keyID,
			"public_key":       base64.RawURLEncoding.EncodeToString(pub),
			"private_key":      base64.RawURLEncoding.EncodeToString(priv),
			"env_signing_keys": keyID + ":" + base64.RawURLEncoding.EncodeToString(priv),
		}
	}

	switch strings.ToLower(strings.TrimSpace(*purpose)) {
	case "relay", "all":
		id, err := relay.GenerateIdentity()
		if err != nil {
			return err
		}
		if *outFile != "" && *purpose == "relay" {
			if err := os.WriteFile(*outFile, []byte(id.PrivateKeyBase64()+"\n"), 0o600); err != nil {
				return err
			}
		}
		result["relay"] = map[string]string{
			"static_public_key":      id.PublicKeyBase64(),
			"private_seed":           id.PrivateKeyBase64(),
			"env_relay_identity_key": id.PrivateKeyBase64(),
		}
	}

	if len(result) == 0 {
		return fmt.Errorf("invalid --purpose %q: must be entitlement, relay, or all", *purpose)
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(result)
}

func runRedeemCreate(args []string, stdout io.Writer) error {
	cfg := config.LoadFromEnv()
	fs := flag.NewFlagSet("redeem-create", flag.ContinueOnError)
	fs.StringVar(&cfg.Mode, "mode", cfg.Mode, "Deployment mode: self-hosted or cloud")
	fs.StringVar(&cfg.DataDir, "data-dir", cfg.DataDir, "Data directory for default SQLite DB")
	fs.StringVar(&cfg.DatabaseURL, "database-url", cfg.DatabaseURL, "Database URL (sqlite://... or postgres://...)")
	plan := fs.String("plan", config.PlanCompanionSync, "Target plan: companion_sync or companion_pro")
	days := fs.Int("days", 30, "Subscription duration in days")
	count := fs.Int("count", 1, "Number of redemption codes to generate")
	maxUses := fs.Int("max-uses", 1, "Maximum redemptions per code")
	prefix := fs.String("prefix", "LGRX", "Code prefix")
	expiresDays := fs.Int("expires-days", 0, "Optional code expiration in days (0 = never expires)")
	format := fs.String("format", "json", "Output format: json or text")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := cfg.Validate(); err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	db, err := storage.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()
	if err := db.Migrate(ctx); err != nil {
		return err
	}

	var expiresAt *time.Time
	if *expiresDays > 0 {
		t := time.Now().UTC().Add(time.Duration(*expiresDays) * 24 * time.Hour)
		expiresAt = &t
	}
	provider := billing.NewRedeemCodeProvider(db, cfg.GracePeriod)
	codes, err := provider.CreateBatch(ctx, billing.BatchCreateRequest{
		Plan:         *plan,
		DurationDays: *days,
		Count:        *count,
		MaxUses:      *maxUses,
		Prefix:       *prefix,
		ExpiresAt:    expiresAt,
		CreatedBy:    "cli",
	})
	if err != nil {
		return err
	}

	if strings.EqualFold(*format, "text") {
		for _, c := range codes {
			if _, err := fmt.Fprintln(stdout, c); err != nil {
				return err
			}
		}
		return nil
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(map[string]any{
		"plan":          *plan,
		"duration_days": *days,
		"max_uses":      *maxUses,
		"count":         len(codes),
		"codes":         codes,
	})
}
