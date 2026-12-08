package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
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
