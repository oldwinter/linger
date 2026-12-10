package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestExternalConnectionModelPopulatesDefaultWritePolicy(t *testing.T) {
	t.Parallel()
	empty := externalConnectionModel(externalsource.Connection{
		ID:       "conn_1",
		Provider: "github",
		Status:   "active",
		Revision: 1,
	}, false)
	if empty.DefaultWritePolicy == nil || *empty.DefaultWritePolicy != httpapi.Auto {
		t.Fatalf("empty DefaultWritePolicy = %v, want auto", empty.DefaultWritePolicy)
	}

	explicit := externalConnectionModel(externalsource.Connection{
		ID:                 "conn_2",
		Provider:           "github",
		Status:             "active",
		DefaultWritePolicy: externalsource.WritePolicyAlwaysAllow,
		Revision:           2,
	}, false)
	if explicit.DefaultWritePolicy == nil || *explicit.DefaultWritePolicy != httpapi.AlwaysAllow {
		t.Fatalf("explicit DefaultWritePolicy = %v, want always_allow", explicit.DefaultWritePolicy)
	}
}

func TestSetExternalConnectionDefaultWritePolicyRejectsInvalidBodies(t *testing.T) {
	t.Parallel()
	application := &App{}

	for name, body := range map[string]string{
		"malformed json":     `{"default_write_policy":`,
		"missing policy":     `{}`,
		"invalid policy":     `{"default_write_policy":"bypass_all"}`,
		"unknown extra key":  `{"default_write_policy":"auto","extra":true}`,
		"invalid apply type": `{"default_write_policy":"auto","apply_to_existing":"yes"}`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Set("request_id", "req_test_default_write_policy")
			c.Params = gin.Params{{Key: "externalConnectionId", Value: "conn_1"}}
			c.Request = httptest.NewRequest(http.MethodPut, "/v0/external-connections/conn_1/default-write-policy", strings.NewReader(body))
			c.Request.Header.Set("Content-Type", "application/json")

			application.setExternalConnectionDefaultWritePolicy(c)

			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status=%d body=%s want 400", recorder.Code, recorder.Body.String())
			}
			var errResp httpapi.ErrorResponse
			if err := json.Unmarshal(recorder.Body.Bytes(), &errResp); err != nil {
				t.Fatalf("unmarshal error envelope: %v", err)
			}
			if errResp.Error.Code != "INVALID_REQUEST" {
				t.Fatalf("error code=%q want INVALID_REQUEST", errResp.Error.Code)
			}
		})
	}
}

func TestExternalConnectionAuthContextOmitsLoopbackCallbackForPhone(t *testing.T) {
	got := make(chan map[string]any, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		got <- body
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"connected_account_id":"ca_1","redirect_url":"https://connect.example/link","expires_at":"2026-08-05T12:00:00Z"}`))
	}))
	defer server.Close()

	client, err := composio.New(composio.Config{
		BaseURL:        server.URL,
		APIKey:         "restricted-key",
		EnvironmentKey: "test",
		CallbackURL:    composio.OAuthCallbackURL("http://localhost:3100"),
		HTTPClient:     server.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}

	phoneCtx, err := externalConnectionAuthContext(mobilegateway.WithPhoneSession(context.Background(), []byte("digest")), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.CreateConnectionLink(phoneCtx, "gmail-auth", "account_1"); err != nil {
		t.Fatal(err)
	}
	if body := <-got; body["callback_url"] != nil {
		t.Fatalf("phone callback_url = %v, want omitted", body["callback_url"])
	}

	webCtx, err := externalConnectionAuthContext(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.CreateConnectionLink(webCtx, "gmail-auth", "account_1"); err != nil {
		t.Fatal(err)
	}
	if body := <-got; body["callback_url"] != "http://localhost:3100/oauth/composio-complete" {
		t.Fatalf("web callback_url = %v, want http://localhost:3100/oauth/composio-complete", body["callback_url"])
	}
}
