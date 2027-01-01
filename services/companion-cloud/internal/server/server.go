package server

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/billing"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/entitlement"
	"github.com/oldwinter/lingerx-companion-cloud/internal/gardenhost"
	"github.com/oldwinter/lingerx-companion-cloud/internal/httpx"
	"github.com/oldwinter/lingerx-companion-cloud/internal/peerrelay"
	"github.com/oldwinter/lingerx-companion-cloud/internal/relay"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
	"github.com/oldwinter/lingerx-companion-cloud/internal/syncstore"
)

// App bundles all companion-cloud subsystems and exposes one unified http.Handler.
type App struct {
	Config       config.Config
	DB           *storage.DB
	Blobs        storage.BlobStore
	Auth         *auth.Service
	KeyRing      *entitlement.KeyRing
	Entitlements *entitlement.Service
	Billing      *billing.Service
	Sync         *syncstore.Service
	Relay        *relay.Relay
	PeerRelay    *peerrelay.Service
	Gardens      *gardenhost.Service
	handler      http.Handler
}

// New initializes storage, keys, and all companion-cloud services from cfg.
func New(ctx context.Context, cfg config.Config) (*App, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}

	db, err := storage.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, fmt.Errorf("open database: %w", err)
	}
	if err := db.Migrate(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate database: %w", err)
	}

	var blobs storage.BlobStore
	switch cfg.BlobBackend {
	case config.BlobBackendLocal:
		blobs, err = storage.NewLocalBlobStore(filepath.Join(cfg.DataDir, "blobs"))
	case config.BlobBackendS3:
		s3Cfg := cfg.S3
		if s3Cfg.MaxBlobBytes <= 0 {
			s3Cfg.MaxBlobBytes = cfg.MaxBlobBytes
		}
		blobs, err = storage.NewS3BlobStore(s3Cfg, nil)
	default:
		err = fmt.Errorf("unsupported blob backend %q", cfg.BlobBackend)
	}
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init blob store: %w", err)
	}

	keyRing, err := entitlement.LoadOrGenerate(cfg.SigningKeyFile, cfg.SigningKeysEnv)
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init entitlement signing keys: %w", err)
	}

	relayID, err := relay.LoadOrGenerateIdentity(cfg.RelayKeyFile, cfg.RelayKeyEnv)
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init relay identity: %w", err)
	}

	authSvc := auth.NewService(db, cfg)
	entSvc := entitlement.NewService(db, cfg, keyRing)
	billSvc := billing.NewService(db, cfg)
	billSvc.SetEntitlementIssuer(func(issueCtx context.Context, userID string) (string, error) {
		issued, err := entSvc.IssueForUser(issueCtx, userID)
		if err != nil {
			return "", err
		}
		return issued.Token, nil
	})
	syncSvc := syncstore.NewService(db, blobs, cfg)
	var txtResolver gardenhost.TXTResolver
	if cfg.DNSResolverAddr != "" {
		txtResolver = gardenhost.NewUDPResolver(cfg.DNSResolverAddr)
	}
	gardenSvc := gardenhost.NewService(db, blobs, cfg, txtResolver)
	peerRelaySvc := peerrelay.NewService(db, cfg)

	relaySvc, err := relay.New(relay.Options{
		Identity:             relayID,
		DB:                   db,
		Auth:                 authSvc,
		PeerBlockChecker:     peerRelaySvc.IsPeerBlocked,
		PeerHostOwnerChecker: peerRelaySvc.IsHostOwnedBy,
		PeerUserHostsLookup:  peerRelaySvc.BoundHostIDsForUser,
		PublicURL:            cfg.RelayPublicURL,
		PublicHost:           cfg.RelayPublicHost,
		SPKIPins:             cfg.RelaySPKIPins,
		TrustProxyHeaders:    cfg.TrustProxyHeaders,
		RequireEntitlement:   cfg.RelayRequireToken,
		Entitlements:         entSvc,
	})
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init relay: %w", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"status": "ok",
			"mode":   cfg.Mode,
		})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if err := db.SQL().PingContext(r.Context()); err != nil {
			httpx.WriteError(w, http.StatusServiceUnavailable, "DB_UNAVAILABLE", "database ping failed")
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"status":   "ready",
			"mode":     cfg.Mode,
			"driver":   db.Driver(),
			"relay_pk": relaySvc.Identity().PublicKeyBase64(),
		})
	})

	authSvc.RegisterRoutes(mux)
	entSvc.RegisterRoutes(mux, authSvc)
	billSvc.RegisterRoutes(mux, authSvc)
	syncSvc.RegisterRoutes(mux, authSvc)
	relaySvc.RegisterRoutes(mux, authSvc)
	peerRelaySvc.RegisterRoutes(mux, authSvc)
	gardenSvc.RegisterRoutes(mux, authSvc)

	return &App{
		Config:       cfg,
		DB:           db,
		Blobs:        blobs,
		Auth:         authSvc,
		KeyRing:      keyRing,
		Entitlements: entSvc,
		Billing:      billSvc,
		Sync:         syncSvc,
		Relay:        relaySvc,
		PeerRelay:    peerRelaySvc,
		Gardens:      gardenSvc,
		handler:      gardenSvc.WrapCustomDomain(mux),
	}, nil
}

// Handler returns the root HTTP handler (including verified custom-domain routing).
func (a *App) Handler() http.Handler {
	return a.handler
}

// Close releases relay sockets and database connections.
func (a *App) Close() error {
	if a.Relay != nil {
		a.Relay.Close()
	}
	if a.DB != nil {
		return a.DB.Close()
	}
	return nil
}

// NewHTTPServer builds a hardened net/http.Server wrapping a.Handler().
func (a *App) NewHTTPServer() *http.Server {
	return &http.Server{
		Addr:              a.Config.ListenAddr,
		Handler:           a.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
}
