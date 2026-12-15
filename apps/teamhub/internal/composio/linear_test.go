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
}
