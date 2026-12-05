package clicredential

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testRunTokenA = "th_run_eyJqdGkiOiJydG9rXzEifQ.c2lnbmF0dXJlX2E"

func TestValidRunToken(t *testing.T) {
	if !ValidRunToken(testRunTokenA) {
		t.Fatalf("expected %q to be valid", testRunTokenA)
	}
	for _, bad := range []string{
		"",
		"th_agent_" + strings.Repeat("A", 43),
		"th_run_missingdot",
		"th_run_.emptybody",
		"th_run_body.",
		"th_run_bad!char.sig",
		"th_run_" + strings.Repeat("a", maxCredentialBytes) + ".sig",
	} {
		if ValidRunToken(bad) {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}

func TestExchangeRunTokenOverHTTP(t *testing.T) {
	expiresAt := time.Now().UTC().Add(15 * time.Minute).Truncate(time.Second)
	var gotAuth, gotTenant, gotAgent string
	var gotBody map[string]string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != runTokenExchangePath {
			http.NotFound(w, r)
			return
		}
		gotAuth = r.Header.Get("Authorization")
		gotTenant = r.Header.Get("X-TeamHub-Expected-Tenant-Id")
		gotAgent = r.Header.Get("X-TeamHub-Expected-Agent-Id")
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":       testRunTokenA,
			"run_id":             "run_123",
			"tenant_id":          "tenant-1",
			"agent_id":           "agent-1",
			"context_kind":       "room",
			"context_id":         "room-1",
			"policy_mode":        "default",
			"external_non_owner": true,
			"expires_at":         expiresAt.Format(time.RFC3339),
		})
	}))
	defer server.Close()

	store, err := Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
	if err != nil {
		t.Fatal(err)
	}
	store.SetHTTPClient(server.Client())

	bootstrap := "th_agent_" + strings.Repeat("A", 43)
	profile := Profile{URL: server.URL, TenantID: "tenant-1", AgentID: "agent-1"}
	if _, err := store.Put("tenant-1", "agent-1", profile, bootstrap, 3); err != nil {
		t.Fatal(err)
	}

	issued, err := store.ExchangeRunToken(context.Background(), RunTokenRequest{
		TenantID:    "tenant-1",
		AgentID:     "agent-1",
		RunID:       "run_123",
		ContextKind: "room",
		ContextID:   "room-1",
		PolicyMode:  "default",
	})
	if err != nil {
		t.Fatalf("ExchangeRunToken() error = %v", err)
	}
	if gotAuth != "Bearer "+bootstrap {
		t.Fatalf("Authorization header = %q, want Bearer bootstrap token", gotAuth)
	}
	if gotTenant != "tenant-1" || gotAgent != "agent-1" {
		t.Fatalf("expected identity headers = (%q, %q)", gotTenant, gotAgent)
	}
	if gotBody["run_id"] != "run_123" || gotBody["context_kind"] != "room" || gotBody["context_id"] != "room-1" {
		t.Fatalf("exchange request body = %+v", gotBody)
	}
	if issued.AccessToken != testRunTokenA || !issued.ExternalNonOwner || !issued.ExpiresAt.Equal(expiresAt) || issued.Profile != profile {
		t.Fatalf("issued = %+v", issued)
	}
}

func TestExchangeRunTokenFailsClosedAndRedactsBootstrap(t *testing.T) {
	bootstrap := "th_agent_" + strings.Repeat("Z", 43)

	t.Run("non-2xx status fails closed without leaking bootstrap token", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		}))
		defer server.Close()

		store, err := Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
		if err != nil {
			t.Fatal(err)
		}
		store.SetHTTPClient(server.Client())
		if _, err := store.Put("tenant-1", "agent-1", Profile{URL: server.URL, TenantID: "tenant-1", AgentID: "agent-1"}, bootstrap, 1); err != nil {
			t.Fatal(err)
		}

		_, err = store.ExchangeRunToken(context.Background(), RunTokenRequest{
			TenantID: "tenant-1", AgentID: "agent-1", RunID: "run_1", ContextKind: "task", ContextID: "task-1",
		})
		if !errors.Is(err, ErrRunTokenExchangeFailed) {
			t.Fatalf("error = %v, want ErrRunTokenExchangeFailed", err)
		}
		if strings.Contains(err.Error(), bootstrap) {
			t.Fatalf("error leaked bootstrap token: %v", err)
		}
	})

	t.Run("server returning th_agent token is rejected", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": bootstrap,
				"tenant_id":    "tenant-1",
				"agent_id":     "agent-1",
			})
		}))
		defer server.Close()

		store, err := Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
		if err != nil {
			t.Fatal(err)
		}
		store.SetHTTPClient(server.Client())
		if _, err := store.Put("tenant-1", "agent-1", Profile{URL: server.URL, TenantID: "tenant-1", AgentID: "agent-1"}, bootstrap, 1); err != nil {
			t.Fatal(err)
		}

		_, err = store.ExchangeRunToken(context.Background(), RunTokenRequest{
			TenantID: "tenant-1", AgentID: "agent-1", RunID: "run_1", ContextKind: "task", ContextID: "task-1",
		})
		if !errors.Is(err, ErrRunTokenExchangeFailed) {
			t.Fatalf("error = %v, want ErrRunTokenExchangeFailed", err)
		}
	})

	t.Run("tenant or agent mismatch is rejected", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": testRunTokenA,
				"tenant_id":    "tenant-other",
				"agent_id":     "agent-1",
			})
		}))
		defer server.Close()

		store, err := Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
		if err != nil {
			t.Fatal(err)
		}
		store.SetHTTPClient(server.Client())
		if _, err := store.Put("tenant-1", "agent-1", Profile{URL: server.URL, TenantID: "tenant-1", AgentID: "agent-1"}, bootstrap, 1); err != nil {
			t.Fatal(err)
		}

		_, err = store.ExchangeRunToken(context.Background(), RunTokenRequest{
			TenantID: "tenant-1", AgentID: "agent-1", RunID: "run_1", ContextKind: "room", ContextID: "room-1",
		})
		if !errors.Is(err, ErrRunTokenExchangeFailed) {
			t.Fatalf("error = %v, want ErrRunTokenExchangeFailed", err)
		}
	})

	t.Run("missing bootstrap credential returns ErrNotInstalled", func(t *testing.T) {
		store, err := Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
		if err != nil {
			t.Fatal(err)
		}
		_, err = store.ExchangeRunToken(context.Background(), RunTokenRequest{
			TenantID: "tenant-1", AgentID: "agent-1", RunID: "run_1", ContextKind: "room", ContextID: "room-1",
		})
		if !errors.Is(err, ErrNotInstalled) {
			t.Fatalf("error = %v, want ErrNotInstalled", err)
		}
	})
}
