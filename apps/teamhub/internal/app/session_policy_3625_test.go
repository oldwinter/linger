package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type failingSessionTTLRepo struct {
	*ent.MemoryRepository
	failErr error
}

func (r *failingSessionTTLRepo) ListMembershipsByAccount(context.Context, string) ([]ent.Member, error) {
	return nil, r.failErr
}

func TestSecurity3625SessionChecksFailClosedOnEnterprisePolicyError(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	dbErr := errors.New("simulated policy repository outage")
	repo := &failingSessionTTLRepo{
		MemoryRepository: ent.NewMemoryRepository(),
		failErr:          dbErr,
	}
	cfg := config.Default()
	cfg.Enterprise.Mode = true
	cfg.CookieName = "teamhub_session"

	svc := ent.New(repo, ent.Config{
		Enterprise:         cfg.Enterprise,
		PublicWebURL:       "http://teamhub.local:8080",
		SessionTTL:         24 * time.Hour,
		SessionMaxLifetime: 7 * 24 * time.Hour,
	}, ent.Options{
		Logger: slog.New(slog.DiscardHandler),
		Clock:  func() time.Time { return now },
	})
	t.Cleanup(svc.Close)

	rawToken := make([]byte, 32)
	for i := range rawToken {
		rawToken[i] = byte(i + 11)
	}
	digest := sha256.Sum256(rawToken)
	activeRow := store.GetActiveSessionRow{
		ID:               "sess_3625_failclosed",
		AccountID:        "acct_3625",
		HumanActorID:     "actor_3625",
		HumanTenantID:    "tenant_3625",
		Email:            "alice@example.com",
		HumanDisplayName: "Alice",
		CreatedAt:        pgtype.Timestamptz{Time: now.Add(-10 * time.Minute), Valid: true},
		ExpiresAt:        pgtype.Timestamptz{Time: now.Add(24 * time.Hour), Valid: true},
	}

	signingKey := make([]byte, 32)
	for i := range signingKey {
		signingKey[i] = byte(i + 23)
	}
	application := &App{
		cfg:        cfg,
		logger:     slog.New(slog.DiscardHandler),
		enterprise: svc,
		signingKey: signingKey,
		sessionLoaderOverride: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
			return activeRow, nil
		},
		streamSessionChecker: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
			return activeRow, nil
		},
	}

	engine := gin.New()
	engine.GET("/v0/session", application.requireSession(), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})
	engine.GET("/v0/document-previews/:token/*previewPath", application.serveDocumentPreview)
	engine.HEAD("/v0/document-previews/:token/*previewPath", application.headDocumentPreview)
	req := httptest.NewRequest(http.MethodGet, "/v0/session", nil)
	req.AddCookie(&http.Cookie{Name: cfg.CookieName, Value: hex.EncodeToString(rawToken)})
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("requireSession under enterprise policy DB outage status=%d body=%s, want 500 fail-closed", rec.Code, rec.Body.String())
	}

	code, err := application.streamSessionInvalidationCode(context.Background(), digest[:])
	if !errors.Is(err, dbErr) || code != "" {
		t.Fatalf("streamSessionInvalidationCode under outage = (%q, %v), want (\"\", %v)", code, err, dbErr)
	}

	previewToken, err := secretbox.Sign(signingKey, documentPreviewTokenDomain, documentPreviewTokenClaims{
		AccountID: activeRow.AccountID,
		SessionID: activeRow.ID,
		VersionID: "docver_3625",
		ExpiresAt: now.Add(time.Hour).Unix(),
	})
	if err != nil {
		t.Fatalf("sign preview token: %v", err)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		pReq := httptest.NewRequest(method, "/v0/document-previews/"+previewToken+"/note.txt", nil)
		pRec := httptest.NewRecorder()
		engine.ServeHTTP(pRec, pReq)
		if pRec.Code != http.StatusInternalServerError {
			t.Fatalf("%s document preview under enterprise policy DB outage status=%d body=%s, want 500 fail-closed", method, pRec.Code, pRec.Body.String())
		}
	}
}
