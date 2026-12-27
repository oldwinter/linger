package app

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestUpdateVoiceSettingsValidationNeverLogsOrEchoesRawVocabulary(t *testing.T) {
	var logBuf bytes.Buffer
	application := &App{
		logger: slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}

	const secretTerm = "SUPER_SECRET_VOCAB_TERM_99182"
	cases := []struct {
		name string
		body string
	}{
		{name: "non-array vocabulary", body: `{"custom_vocabulary":"` + secretTerm + `"}`},
		{name: "non-string element", body: `{"custom_vocabulary":["` + secretTerm + `", 123]}`},
		{name: "null element in array", body: `{"custom_vocabulary":["` + secretTerm + `", null]}`},
		{name: "non-string spoken language", body: `{"spoken_languages":[null]}`},
		{name: "non-string summary output language", body: `{"summary_output_language":123}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			logBuf.Reset()
			c, recorder := spaceTestContext("/v0/tenants/tenant_space/voice-settings")
			c.Params = gin.Params{{Key: "tenantId", Value: "tenant_space"}}
			c.Request = httptest.NewRequest(http.MethodPatch, "/v0/tenants/tenant_space/voice-settings", strings.NewReader(tc.body))
			c.Request.Header.Set("Content-Type", "application/json")

			application.updateVoiceSettings(c)

			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status=%d want=400 body=%s", recorder.Code, recorder.Body.String())
			}
			if !strings.Contains(recorder.Body.String(), `"code":"INVALID_REQUEST"`) {
				t.Fatalf("expected INVALID_REQUEST envelope, got %s", recorder.Body.String())
			}
			if strings.Contains(recorder.Body.String(), secretTerm) {
				t.Fatalf("privacy violation: HTTP error response echoed raw vocabulary term: %s", recorder.Body.String())
			}
			if strings.Contains(logBuf.String(), secretTerm) {
				t.Fatalf("privacy violation: slog output echoed raw vocabulary term: %s", logBuf.String())
			}
		})
	}
}
