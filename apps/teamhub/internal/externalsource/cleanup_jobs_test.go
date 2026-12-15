package externalsource

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type stubRemoteWebhookCleaner struct {
	ghHooks  []composio.GitHubRepoWebhook
	linHooks []composio.LinearWebhook
}

func (s stubRemoteWebhookCleaner) ListGitHubRepoWebhooks(context.Context, string, string, string) ([]composio.GitHubRepoWebhook, error) {
	return s.ghHooks, nil
}

func (s stubRemoteWebhookCleaner) DeleteGitHubRepoWebhook(context.Context, string, string, string, string) error {
	return nil
}

func (s stubRemoteWebhookCleaner) ListLinearWebhooks(context.Context, string) ([]composio.LinearWebhook, error) {
	return s.linHooks, nil
}

func (s stubRemoteWebhookCleaner) DeleteLinearWebhook(context.Context, string, string) error {
	return nil
}

func newCleanupListTestClient(t *testing.T, server *httptest.Server, toolkit string) *composio.Client {
	t.Helper()
	client, err := composio.New(composio.Config{
		BaseURL:        server.URL,
		APIKey:         "synthetic",
		EnvironmentKey: "test",
		HTTPClient:     server.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	client.SetConnectionAuthority(func(context.Context, string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{
			UserID:       client.UserIDForAccount("acct_cleanup_unit"),
			ToolkitSlug:  toolkit,
			AuthConfigID: "ac_" + toolkit,
		}, nil
	})
	return client
}

func TestCleanupListParsingFailClosedOnMalformedResponses(t *testing.T) {
	t.Parallel()

	ghCleanupRow := store.ManagedOauthWebhookCleanup{
		ID:                   "mwhc_gh_1",
		UpstreamConnectionID: "ca_gh_1",
		Provider:             "github",
		TargetScope:          "acme/repo",
		RemoteWebhookID:      "960101",
	}
	ghProvRow := store.ManagedOauthWebhookProvision{
		ID:                   "mwhp_gh_1",
		UpstreamConnectionID: "ca_gh_1",
		WebhookEndpointID:    "wh_gh_1",
		Provider:             "github",
		TargetScope:          "acme/repo",
		CallbackUrl:          "https://hub.example.test/hooks/v1/wh_gh_1",
	}

	for _, tc := range []struct {
		name    string
		headers map[string]string
		data    any
		wantOK  bool
	}{
		{
			name:    "github short page missing semicolon before rel=next fails closed",
			headers: map[string]string{"Link": `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; type="application/json" rel="next"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:   "github null page fails closed",
			data:   nil,
			wantOK: false,
		},
		{
			name:   "github invalid zero ID entry fails closed",
			data:   []map[string]any{{"id": 0, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK: false,
		},
		{
			name:   "github missing ID entry fails closed",
			data:   []map[string]any{{"active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK: false,
		},
		{
			name:   "github explicit empty array confirms absence",
			data:   []any{},
			wantOK: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":  http.StatusOK,
					"headers": tc.headers,
					"data":    tc.data,
				})
			}))
			defer server.Close()
			client := newCleanupListTestClient(t, server, "github")

			absent := confirmRemoteWebhookAbsentByID(context.Background(), client, ghCleanupRow, "")
			if absent != tc.wantOK {
				t.Fatalf("confirmRemoteWebhookAbsentByID = %v, want %v", absent, tc.wantOK)
			}
			ids, err := findRemoteOrphanWebhooksByCallback(context.Background(), client, ghProvRow, "")
			if tc.wantOK {
				if err != nil || len(ids) != 0 {
					t.Fatalf("findRemoteOrphanWebhooksByCallback = (%v, %v), want ([], nil)", ids, err)
				}
			} else if !errors.Is(err, composio.ErrWebhookListTruncated) {
				t.Fatalf("findRemoteOrphanWebhooksByCallback err = %v, want ErrWebhookListTruncated", err)
			}
		})
	}

	linCleanupRow := store.ManagedOauthWebhookCleanup{
		ID:                   "mwhc_lin_1",
		UpstreamConnectionID: "ca_lin_1",
		Provider:             "linear",
		TargetScope:          "*",
		RemoteWebhookID:      "lin_960201",
	}
	linProvRow := store.ManagedOauthWebhookProvision{
		ID:                   "mwhp_lin_1",
		UpstreamConnectionID: "ca_lin_1",
		WebhookEndpointID:    "wh_lin_1",
		Provider:             "linear",
		TargetScope:          "*",
		CallbackUrl:          "https://hub.example.test/hooks/v1/wh_lin_1",
	}

	for _, tc := range []struct {
		name   string
		nodes  any
		wantOK bool
	}{
		{
			name:   "linear missing ID node fails closed",
			nodes:  []any{map[string]any{"label": "Other", "url": "https://other.example/hooks/1", "enabled": true}},
			wantOK: false,
		},
		{
			name:   "linear blank ID node fails closed",
			nodes:  []any{map[string]any{"id": "   ", "url": "https://other.example/hooks/1", "enabled": true}},
			wantOK: false,
		},
		{
			name:   "linear explicit empty nodes confirms absence",
			nodes:  []any{},
			wantOK: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"data": map[string]any{
							"webhooks": map[string]any{
								"nodes":    tc.nodes,
								"pageInfo": map[string]any{"hasNextPage": false, "endCursor": nil},
							},
						},
					},
				})
			}))
			defer server.Close()
			client := newCleanupListTestClient(t, server, "linear")

			absent := confirmRemoteWebhookAbsentByID(context.Background(), client, linCleanupRow, "")
			if absent != tc.wantOK {
				t.Fatalf("confirmRemoteWebhookAbsentByID = %v, want %v", absent, tc.wantOK)
			}
			ids, err := findRemoteOrphanWebhooksByCallback(context.Background(), client, linProvRow, "")
			if tc.wantOK {
				if err != nil || len(ids) != 0 {
					t.Fatalf("findRemoteOrphanWebhooksByCallback = (%v, %v), want ([], nil)", ids, err)
				}
			} else if !errors.Is(err, composio.ErrWebhookListTruncated) {
				t.Fatalf("findRemoteOrphanWebhooksByCallback err = %v, want ErrWebhookListTruncated", err)
			}
		})
	}

	t.Run("cleanup_jobs defense-in-depth rejects blank ID from custom cleaner", func(t *testing.T) {
		t.Parallel()
		stub := stubRemoteWebhookCleaner{
			ghHooks:  []composio.GitHubRepoWebhook{{ID: "  ", ConfigURL: "https://other.example/1"}},
			linHooks: []composio.LinearWebhook{{ID: "", URL: "https://other.example/2"}},
		}
		if confirmRemoteWebhookAbsentByID(context.Background(), stub, ghCleanupRow, "") {
			t.Fatal("github blank ID entry must not confirm absence")
		}
		if _, err := findRemoteOrphanWebhooksByCallback(context.Background(), stub, ghProvRow, ""); !errors.Is(err, composio.ErrWebhookListTruncated) {
			t.Fatalf("github blank ID err = %v, want ErrWebhookListTruncated", err)
		}
		if confirmRemoteWebhookAbsentByID(context.Background(), stub, linCleanupRow, "") {
			t.Fatal("linear blank ID entry must not confirm absence")
		}
		if _, err := findRemoteOrphanWebhooksByCallback(context.Background(), stub, linProvRow, ""); !errors.Is(err, composio.ErrWebhookListTruncated) {
			t.Fatalf("linear blank ID err = %v, want ErrWebhookListTruncated", err)
		}
	})
}
