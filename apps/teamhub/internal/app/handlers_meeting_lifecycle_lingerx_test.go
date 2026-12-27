package app

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
)

func TestMeetingWorkspaceLifecycleErrorEnvelopes(t *testing.T) {
	t.Parallel()

	application := &App{
		logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
	}
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"audio not retained", meetingworkspace.ErrAudioNotRetained, http.StatusConflict, "AUDIO_NOT_RETAINED"},
		{"meeting archived", meetingworkspace.ErrMeetingArchived, http.StatusConflict, "MEETING_ARCHIVED"},
		{"capture in progress", meetingworkspace.ErrMeetingCaptureInProgress, http.StatusConflict, "MEETING_CAPTURE_IN_PROGRESS"},
		{"idempotency reused", meetingworkspace.ErrIdempotencyConflict, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED"},
		{"confirmation required", meetingworkspace.ErrConfirmationRequired, http.StatusBadRequest, "CONFIRMATION_REQUIRED"},
		{"airgap blocked", meetingworkspace.ErrAirgapBlocked, http.StatusForbidden, "AIRGAP_BLOCKED"},
		{"stt unavailable", meetingworkspace.ErrSTTUnavailable, http.StatusServiceUnavailable, "STT_PROVIDER_UNAVAILABLE"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/t1/meetings/cap_1/retranscribe", nil)

			handled := application.writeMeetingWorkspaceError(c, "test action", tc.err)
			if !handled {
				t.Fatalf("expected error %v to be handled", tc.err)
			}
			if recorder.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d body=%s", recorder.Code, tc.wantStatus, recorder.Body.String())
			}
			var payload struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
				t.Fatalf("decode error envelope: %v body=%s", err, recorder.Body.String())
			}
			if payload.Error.Code != tc.wantCode {
				t.Fatalf("code=%q want %q", payload.Error.Code, tc.wantCode)
			}
		})
	}
}

func TestVoiceSettingsAudioRetentionPolicyValidationAndDefault(t *testing.T) {
	t.Parallel()

	// Default voice settings model always serializes audio_retention_policy="forever".
	model := voiceSettingsModel(voice.Settings{
		SpeechProvider:       voice.SpeechProviderAuto,
		Language:             voice.DefaultVoiceLanguage,
		AudioRetentionPolicy: "",
	})
	if model.AudioRetentionPolicy == nil || string(*model.AudioRetentionPolicy) != "forever" {
		t.Fatalf("expected default audio_retention_policy=forever, got %+v", model.AudioRetentionPolicy)
	}

	// Non-string audio_retention_policy payload is rejected with 400 INVALID_REQUEST.
	application := &App{
		logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
	}
	for _, body := range []string{
		`{"audio_retention_policy":123}`,
		`{"audio_retention_policy":null}`,
		`{"audio_retention_policy":["7d"]}`,
	} {
		c, recorder := spaceTestContext("/v0/tenants/tenant_space/voice-settings")
		c.Params = gin.Params{{Key: "tenantId", Value: "tenant_space"}}
		c.Request = httptest.NewRequest(http.MethodPatch, "/v0/tenants/tenant_space/voice-settings", strings.NewReader(body))
		c.Request.Header.Set("Content-Type", "application/json")
		application.updateVoiceSettings(c)
		if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), `"INVALID_REQUEST"`) {
			t.Fatalf("body=%s: status=%d resp=%s want 400 INVALID_REQUEST", body, recorder.Code, recorder.Body.String())
		}
	}
}

func TestResolveOptionalIdempotencyKeyValidation(t *testing.T) {
	t.Parallel()

	application := &App{
		logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
	}
	newCtx := func(header string) (*gin.Context, *httptest.ResponseRecorder) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/t1/meetings/m1/resume-capture", nil)
		if header != "" {
			c.Request.Header.Set("Idempotency-Key", header)
		}
		return c, recorder
	}

	// Required missing key fails with 400 INVALID_IDEMPOTENCY_KEY.
	c, rec := newCtx("")
	if _, ok := application.resolveOptionalIdempotencyKey(c, nil, nil, true); ok || rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing required idempotency key: ok=%t status=%d", ok, rec.Code)
	}

	// Body fallback works cleanly when header omitted.
	bodyKey := "valid-body-key-1234"
	c, _ = newCtx("")
	if got, ok := application.resolveOptionalIdempotencyKey(c, nil, &bodyKey, true); !ok || got != bodyKey {
		t.Fatalf("expected body fallback key %q, got %q ok=%t", bodyKey, got, ok)
	}

	// Mismatched header and body keys fail closed with 400.
	hdrKey := "valid-hdr-key-9999"
	c, rec = newCtx(hdrKey)
	if _, ok := application.resolveOptionalIdempotencyKey(c, &hdrKey, &bodyKey, true); ok || rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for conflicting header/body idempotency keys: ok=%t status=%d", ok, rec.Code)
	}
}
