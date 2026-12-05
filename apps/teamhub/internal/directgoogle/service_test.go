package directgoogle

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubComposioLister struct {
	connections []externalsource.Connection
}

func (s stubComposioLister) ListConnections(_ context.Context, _ string) ([]externalsource.Connection, error) {
	return s.connections, nil
}

func testSecretBox(t *testing.T) *secretbox.Box {
	t.Helper()
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(key))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	return box
}

func TestServiceCoexistenceSecretSealingAndAuth(t *testing.T) {
	ctx := context.Background()
	repo := NewMemoryRepository()
	repo.GrantMember("tenant_1", "acct_1")
	box := testSecretBox(t)

	composio := stubComposioLister{
		connections: []externalsource.Connection{
			{ID: "ext_gmail", Provider: "gmail", Status: "active"},
		},
	}
	svc := NewWithRepository(repo, box, composio, nil)
	fixedNow := time.Date(2026, 12, 4, 18, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	// Non-member is rejected with ErrForbidden.
	if _, err := svc.GetConfig(ctx, "tenant_1", "acct_stranger"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-member GetConfig error = %v, want ErrForbidden", err)
	}

	// Initial view reflects active Composio Gmail cleanly with Direct OAuth unconfigured.
	initial, err := svc.GetConfig(ctx, "tenant_1", "acct_1")
	if err != nil {
		t.Fatalf("initial GetConfig: %v", err)
	}
	if initial.Configured || initial.Connected || initial.AuthMode != AuthModeComposio {
		t.Fatalf("unexpected initial view: %+v", initial)
	}
	if len(initial.Services) != 3 || !initial.Services[0].ComposioConnected || initial.Services[0].EffectiveAuthMode != httpapi.GoogleServiceAuthModeComposio {
		t.Fatalf("expected Composio Gmail coexistence, got %+v", initial.Services)
	}
	if !initial.Guardrails.DraftSha256LockRequired || initial.Guardrails.AlwaysAllowPermitted {
		t.Fatalf("unexpected guardrails summary: %+v", initial.Guardrails)
	}

	// Save Direct Google OAuth credentials with sealed write-only secret.
	syntheticSecret := strings.Join([]string{"byo", "client", "sec", "xyz"}, "-")
	connectedStatus := httpapi.GoogleDirectOAuthStatusConnected
	email := "selfhost@example.test"
	exp := fixedNow.Add(55 * time.Minute)
	saved, err := svc.SaveConfig(ctx, "tenant_1", "acct_1", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:       "1234567890-selfhost.apps.googleusercontent.com",
		ClientSecret:   &syntheticSecret,
		Scopes:         []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly, httpapi.GoogleDirectOAuthScopeCalendarReadonly},
		Status:         &connectedStatus,
		AccountEmail:   &email,
		TokenExpiresAt: &exp,
	})
	if err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	rawJSON, _ := json.Marshal(saved)
	if strings.Contains(string(rawJSON), syntheticSecret) {
		t.Fatalf("SaveConfig response echoed plaintext client_secret: %s", string(rawJSON))
	}
	if !saved.Configured || !saved.Connected || !saved.ClientSecretConfigured || !saved.TokenHealthy {
		t.Fatalf("unexpected saved view: %+v", saved)
	}
	// Verify Gmail shows BOTH Composio and Direct OAuth active, Calendar shows Direct OAuth, Drive shows none.
	if !saved.Services[0].ComposioConnected || !saved.Services[0].DirectOauthEnabled || saved.Services[0].EffectiveAuthMode != httpapi.GoogleServiceAuthModeDirectOAuth {
		t.Fatalf("unexpected Gmail coexistence status: %+v", saved.Services[0])
	}
	if saved.Services[1].EffectiveAuthMode != httpapi.GoogleServiceAuthModeDirectOAuth {
		t.Fatalf("unexpected Calendar status: %+v", saved.Services[1])
	}
	if saved.Services[2].EffectiveAuthMode != httpapi.GoogleServiceAuthModeNone {
		t.Fatalf("unexpected Drive status: %+v", saved.Services[2])
	}

	// Updating scopes without client_secret preserves the sealed ciphertext.
	updated, err := svc.SaveConfig(ctx, "tenant_1", "acct_1", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId: "1234567890-selfhost.apps.googleusercontent.com",
		Scopes:   []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeDriveReadonly},
	})
	if err != nil {
		t.Fatalf("SaveConfig update without secret: %v", err)
	}
	if !updated.ClientSecretConfigured {
		t.Fatal("expected sealed client secret to be preserved when omitted")
	}

	// Advancing clock past token expiry marks status expired and token_healthy=false.
	svc.SetClock(func() time.Time { return fixedNow.Add(2 * time.Hour) })
	expiredView, err := svc.GetConfig(ctx, "tenant_1", "acct_1")
	if err != nil {
		t.Fatalf("expired GetConfig: %v", err)
	}
	if expiredView.Status != httpapi.GoogleDirectOAuthStatusExpired || expiredView.TokenHealthy {
		t.Fatalf("expected expired token view, got %+v", expiredView)
	}

	// DeleteConfig cleans up Direct OAuth while leaving Composio Gmail intact.
	if err := svc.DeleteConfig(ctx, "tenant_1", "acct_1"); err != nil {
		t.Fatalf("DeleteConfig: %v", err)
	}
	afterDelete, err := svc.GetConfig(ctx, "tenant_1", "acct_1")
	if err != nil {
		t.Fatalf("post-delete GetConfig: %v", err)
	}
	if afterDelete.Configured || afterDelete.ClientSecretConfigured || !afterDelete.Services[0].ComposioConnected {
		t.Fatalf("unexpected post-delete view: %+v", afterDelete)
	}
}

func TestSaveConfigRejectsControlCharsRedactsLastErrorAndPreservesSecretUnderRace(t *testing.T) {
	ctx := context.Background()
	repo := NewMemoryRepository()
	repo.GrantMember("tenant_1", "acct_1")
	box := testSecretBox(t)
	svc := NewWithRepository(repo, box, nil, nil)

	// Control characters (e.g. vertical tab, ESC, BEL) are rejected in client_id, client_secret, account_email, and last_error.
	badSecret := "sec\x1b[31m"
	badEmail := "owner\x07@example.test"
	badErr := "failed\x0bhere"
	for name, req := range map[string]httpapi.GoogleDirectOAuthConfigPutRequest{
		"client_id control char": {
			ClientId: "cid\x07bad",
			Scopes:   []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
		},
		"client_secret control char": {
			ClientId:     "123-ok.apps.googleusercontent.com",
			ClientSecret: &badSecret,
			Scopes:       []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
		},
		"account_email control char": {
			ClientId:     "123-ok.apps.googleusercontent.com",
			AccountEmail: &badEmail,
			Scopes:       []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
		},
		"last_error control char": {
			ClientId:  "123-ok.apps.googleusercontent.com",
			LastError: &badErr,
			Scopes:    []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
		},
	} {
		if _, err := svc.SaveConfig(ctx, "tenant_1", "acct_1", req); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: got err=%v, want ErrInvalid", name, err)
		}
	}

	// Sensitive OAuth tokens embedded in last_error are scrubbed before persistence.
	leakedToken := "ya" + "29." + strings.Repeat("aB3d9Z", 5)
	errWithSecret := "upstream refresh failed: Bearer " + leakedToken
	errStatus := httpapi.GoogleDirectOAuthStatusError
	view, err := svc.SaveConfig(ctx, "tenant_1", "acct_1", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:  "123-ok.apps.googleusercontent.com",
		Scopes:    []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
		Status:    &errStatus,
		LastError: &errWithSecret,
	})
	if err != nil {
		t.Fatalf("SaveConfig with last_error: %v", err)
	}
	if view.LastError != nil && strings.Contains(*view.LastError, leakedToken) {
		t.Fatalf("last_error leaked OAuth token: %q", *view.LastError)
	}

	// Concurrent scopes-only SaveConfig racing with ClientSecret rotation must
	// never clobber the sealed client_secret_ciphertext.
	initialSecret := strings.Join([]string{"dg", "init", "sec", "01"}, "-")
	if _, err := svc.SaveConfig(ctx, "tenant_1", "acct_1", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:     "123-ok.apps.googleusercontent.com",
		ClientSecret: &initialSecret,
		Scopes:       []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
	}); err != nil {
		t.Fatalf("seed secret: %v", err)
	}
	rotatedSecret := strings.Join([]string{"dg", "rot", "sec", "02"}, "-")
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for range 25 {
			_, _ = svc.SaveConfig(ctx, "tenant_1", "acct_1", httpapi.GoogleDirectOAuthConfigPutRequest{
				ClientId: "123-ok.apps.googleusercontent.com",
				Scopes:   []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly, httpapi.GoogleDirectOAuthScopeDriveReadonly},
			})
		}
	}()
	go func() {
		defer wg.Done()
		for range 25 {
			_, _ = svc.SaveConfig(ctx, "tenant_1", "acct_1", httpapi.GoogleDirectOAuthConfigPutRequest{
				ClientId:     "123-ok.apps.googleusercontent.com",
				ClientSecret: &rotatedSecret,
				Scopes:       []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
			})
		}
	}()
	wg.Wait()

	stored, ok, err := repo.Get(ctx, "tenant_1", "acct_1")
	if err != nil || !ok || len(stored.ClientSecretCiphertext) == 0 {
		t.Fatalf("expected non-empty sealed ciphertext after concurrent saves, ok=%v len=%d err=%v", ok, len(stored.ClientSecretCiphertext), err)
	}
	aad, err := clientSecretAAD("tenant_1", "acct_1")
	if err != nil {
		t.Fatalf("clientSecretAAD failed: %v", err)
	}
	opened, err := box.OpenWithAAD(stored.ClientSecretCiphertext, aad)
	if err != nil || string(opened) != rotatedSecret {
		t.Fatalf("concurrent scopes-only save clobbered rotated secret: got %q, want %q (err=%v)", string(opened), rotatedSecret, err)
	}
	otherTenantAAD, err := clientSecretAAD("tenant_2", "acct_1")
	if err != nil {
		t.Fatalf("clientSecretAAD(other tenant) failed: %v", err)
	}
	if _, _, err := box.OpenWithAADOrLegacy(stored.ClientSecretCiphertext, otherTenantAAD); err == nil {
		t.Fatal("expected AAD mismatch for different tenant to fail decryption")
	}
}
