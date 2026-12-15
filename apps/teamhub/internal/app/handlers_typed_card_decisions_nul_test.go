package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestDecideDecisionAndInternalIMChannelRejectNULBytes1495(t *testing.T) {
	t.Parallel()
	gin.SetMode(gin.TestMode)

	application := &App{}

	assertInvalidCard := func(t *testing.T, rec *httptest.ResponseRecorder) {
		t.Helper()
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status=%d body=%s, want 400 INVALID_CARD", rec.Code, rec.Body.String())
		}
		var env struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("decode error envelope %q: %v", rec.Body.String(), err)
		}
		if env.Error.Code != "INVALID_CARD" {
			t.Fatalf("error.code=%q body=%s, want INVALID_CARD", env.Error.Code, rec.Body.String())
		}
	}

	v0Probes := []struct {
		name       string
		decisionID string
		body       string
	}{
		{
			name:       "v0_decision_path_nul",
			decisionID: "dec_\x00evil",
			body:       `{"expected_version":1,"decision":"approve"}`,
		},
		{
			name:       "v0_decision_comment_nul",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"deny","comment":"bad\u0000comment"}`,
		},
		{
			name:       "v0_decision_connection_id_nul",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"approve","connection_id":"conn_\u00001"}`,
		},
		{
			name:       "v0_decision_links_nul",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"submit","links":["https://example.com/\u0000"]}`,
		},
		{
			name:       "v0_decision_answers_value_nul",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"submit","answers":{"q1":"hello\u0000world"}}`,
		},
		{
			name:       "v0_decision_answers_slice_nul",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"submit","answers":{"q1":["ok","bad\u0000opt"]}}`,
		},
		{
			name:       "v0_decision_answers_key_nul",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"submit","answers":{"q\u00001":"ok"}}`,
		},
	}

	for _, tc := range v0Probes {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "req_test_1495_"+tc.name)
			c.Params = gin.Params{{Key: "decisionId", Value: tc.decisionID}}
			c.Request = httptest.NewRequest(http.MethodPost, "/v0/decisions/test", strings.NewReader(tc.body))
			c.Request.Header.Set("Content-Type", "application/json")

			application.decideDecision(c)
			assertInvalidCard(t, rec)
		})
	}

	internalProbes := []struct {
		name       string
		bindingID  string
		decisionID string
		body       string
	}{
		{
			name:       "internal_im_binding_path_nul",
			bindingID:  "imc_\x00evil",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"approve","sender_external_id":"owner_1"}`,
		},
		{
			name:       "internal_im_decision_path_nul",
			bindingID:  "imc_1",
			decisionID: "dec_\x00evil",
			body:       `{"expected_version":1,"decision":"approve","sender_external_id":"owner_1"}`,
		},
		{
			name:       "internal_im_answers_nul",
			bindingID:  "imc_1",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"submit","sender_external_id":"owner_1","answers":{"q1":"bad\u0000val"}}`,
		},
		{
			name:       "internal_im_answers_nested_key_nul",
			bindingID:  "imc_1",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"submit","sender_external_id":"owner_1","answers":{"q1":{"k\u0000":"v"}}}`,
		},
		{
			name:       "internal_im_sender_nul",
			bindingID:  "imc_1",
			decisionID: "dec_1",
			body:       `{"expected_version":1,"decision":"approve","sender_external_id":"owner\u00001"}`,
		},
	}

	for _, tc := range internalProbes {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "req_test_1495_"+tc.name)
			c.Params = gin.Params{
				{Key: "bindingId", Value: tc.bindingID},
				{Key: "decisionId", Value: tc.decisionID},
			}
			c.Request = httptest.NewRequest(http.MethodPost, "/internal/v1/channels/bindings/test/decisions/test", strings.NewReader(tc.body))
			c.Request.Header.Set("Content-Type", "application/json")

			application.decideInternalIMChannelDecision(c)
			assertInvalidCard(t, rec)
		})
	}

	t.Run("internal_im_decision_state_path_nul", func(t *testing.T) {
		t.Parallel()
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_test_1495_state")
		c.Params = gin.Params{
			{Key: "bindingId", Value: "imc_\x001"},
			{Key: "decisionId", Value: "dec_1"},
		}
		c.Request = httptest.NewRequest(http.MethodGet, "/internal/v1/channels/bindings/test/decisions/test", nil)

		application.getInternalIMChannelDecisionState(c)
		assertInvalidCard(t, rec)
	})
}
