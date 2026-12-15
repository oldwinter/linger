package composio

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLinearGraphQLErrorStructuredClassificationAndRedaction(t *testing.T) {
	t.Parallel()

	t.Run("classifies permission errors strictly from structured codes and HTTP status, never prose", func(t *testing.T) {
		for _, err := range []error{
			&LinearGraphQLError{Code: "FORBIDDEN"},
			&LinearGraphQLError{Code: "AUTHENTICATION_ERROR"},
			&LinearGraphQLError{Type: "INSUFFICIENT_PERMISSIONS"},
			&LinearGraphQLError{StatusCode: http.StatusUnauthorized},
			&LinearGraphQLError{StatusCode: http.StatusForbidden},
		} {
			if !IsLinearPermissionError(err) {
				t.Fatalf("expected IsLinearPermissionError(%+v) = true", err)
			}
		}

		// Natural-language prose alone MUST NOT trigger permission classification.
		if IsLinearPermissionError(errors.New("permission denied: insufficient admin scope")) {
			t.Fatal("prose error string must never trigger IsLinearPermissionError")
		}
		if IsLinearPermissionError(&LinearGraphQLError{Code: "INTERNAL_SERVER_ERROR", StatusCode: http.StatusInternalServerError}) {
			t.Fatal("non-permission structured GraphQL code must not trigger IsLinearPermissionError")
		}

		// Error() only surfaces sanitized code/type/status, never raw provider prose.
		gqlErr := &LinearGraphQLError{Code: "FORBIDDEN", StatusCode: http.StatusForbidden}
		if got := gqlErr.Error(); got != "Linear GraphQL error (FORBIDDEN)" {
			t.Fatalf("LinearGraphQLError.Error() = %q", got)
		}
	})

	t.Run("GraphQL response error strips raw provider message prose", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 200,
				"data": map[string]any{
					"errors": []any{
						map[string]any{
							"message": "RAW_PROVIDER_PROSE secret-tenant-hint forbidden",
							"extensions": map[string]any{
								"code":       "FORBIDDEN",
								"statusCode": 403,
							},
						},
					},
				},
			})
		}))
		defer server.Close()

		client, err := New(Config{BaseURL: server.URL, APIKey: "synthetic", EnvironmentKey: "test", HTTPClient: server.Client()})
		if err != nil {
			t.Fatal(err)
		}
		client.SetConnectionAuthority(func(context.Context, string) (ConnectionBinding, error) {
			return ConnectionBinding{UserID: client.UserIDForAccount("acct_1"), ToolkitSlug: "linear", AuthConfigID: "ac_lin"}, nil
		})

		_, err = client.IdentifyLinear(context.Background(), "ca_lin_1")
		if err == nil {
			t.Fatal("expected GraphQL error")
		}
		if !IsLinearPermissionError(err) {
			t.Fatalf("expected structured Linear permission error, got %v", err)
		}
		if strings.Contains(err.Error(), "RAW_PROVIDER_PROSE") || strings.Contains(err.Error(), "secret-tenant-hint") {
			t.Fatalf("Linear error leaked raw provider message prose: %q", err.Error())
		}
	})

	t.Run("R2-P2-9 unknown Linear extension code downgrades to linear_provider_error without echoing provider text", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 200,
				"data": map[string]any{
					"errors": []any{
						map[string]any{
							"message": "arbitrary provider prose",
							"extensions": map[string]any{
								"code": "CUSTOM_SECRET_TENANT_CODE_987654",
								"type": "CUSTOM_FREE_TEXT_TYPE_ABCDEF",
							},
						},
					},
				},
			})
		}))
		defer server.Close()

		client, err := New(Config{BaseURL: server.URL, APIKey: "synthetic", EnvironmentKey: "test", HTTPClient: server.Client()})
		if err != nil {
			t.Fatal(err)
		}
		client.SetConnectionAuthority(func(context.Context, string) (ConnectionBinding, error) {
			return ConnectionBinding{UserID: client.UserIDForAccount("acct_1"), ToolkitSlug: "linear", AuthConfigID: "ac_lin"}, nil
		})

		_, err = client.IdentifyLinear(context.Background(), "ca_lin_1")
		if err == nil {
			t.Fatal("expected GraphQL error")
		}
		if strings.Contains(err.Error(), "CUSTOM_SECRET_TENANT_CODE") || strings.Contains(err.Error(), "CUSTOM_FREE_TEXT_TYPE") {
			t.Fatalf("Linear error leaked arbitrary extension code: %q", err.Error())
		}
		var gqlErr *LinearGraphQLError
		if !errors.As(err, &gqlErr) {
			t.Fatalf("expected LinearGraphQLError, got %T", err)
		}
		if got := SafeLinearErrorCode(gqlErr.Code, gqlErr.Type); got != "linear_provider_error" {
			t.Fatalf("SafeLinearErrorCode = %q, want linear_provider_error", got)
		}
		if got := SafeLinearErrorCode("ARBITRARY_SECRET_12345", ""); got != "linear_provider_error" {
			t.Fatalf("SafeLinearErrorCode(direct unknown) = %q, want linear_provider_error", got)
		}
		if got := SafeLinearErrorCode("INVALID_INPUT", ""); got != "linear_invalid_input" {
			t.Fatalf("SafeLinearErrorCode(INVALID_INPUT) = %q, want linear_invalid_input", got)
		}
	})

	t.Run("R2-P2-1 DeleteLinearWebhook treats success=false as retryable error and NotFound as idempotent success", func(t *testing.T) {
		var mode string
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch mode {
			case "false":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": 200,
					"data":   map[string]any{"data": map[string]any{"webhookDelete": map[string]any{"success": false}}},
				})
			case "true":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": 200,
					"data":   map[string]any{"data": map[string]any{"webhookDelete": map[string]any{"success": true}}},
				})
			case "not_found":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": 200,
					"data": map[string]any{
						"errors": []any{map[string]any{"extensions": map[string]any{"code": "ENTITY_NOT_FOUND"}}},
					},
				})
			}
		}))
		defer server.Close()

		client, err := New(Config{BaseURL: server.URL, APIKey: "synthetic", EnvironmentKey: "test", HTTPClient: server.Client()})
		if err != nil {
			t.Fatal(err)
		}
		client.SetConnectionAuthority(func(context.Context, string) (ConnectionBinding, error) {
			return ConnectionBinding{UserID: client.UserIDForAccount("acct_1"), ToolkitSlug: "linear", AuthConfigID: "ac_lin"}, nil
		})

		mode = "false"
		err = client.DeleteLinearWebhook(context.Background(), "ca_lin_1", "wh_lin_1")
		if !errors.Is(err, ErrLinearWebhookDeleteFailed) {
			t.Fatalf("DeleteLinearWebhook(success=false) = %v, want ErrLinearWebhookDeleteFailed", err)
		}
		if IsLinearPermissionError(err) || IsLinearNotFoundError(err) {
			t.Fatalf("DeleteLinearWebhook(success=false) must be retryable, not permission/not-found: %v", err)
		}

		mode = "true"
		if err := client.DeleteLinearWebhook(context.Background(), "ca_lin_1", "wh_lin_1"); err != nil {
			t.Fatalf("DeleteLinearWebhook(success=true) = %v, want nil", err)
		}

		mode = "not_found"
		if err := client.DeleteLinearWebhook(context.Background(), "ca_lin_1", "wh_lin_1"); err != nil {
			t.Fatalf("DeleteLinearWebhook(ENTITY_NOT_FOUND) = %v, want nil", err)
		}
	})
}
