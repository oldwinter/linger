package app

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSanitizeLocalSpeechAndTtsModelErrorsScrubSocketsAndPaths(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	seen := now.Add(-10 * time.Second)
	rawSocket := "dial unix /Users/host/.lingerx/tts-sidecar.sock: connect: no such file or directory"
	rawPipe := `\\.\pipe\linger-voice-sidecar: connect: ECONNREFUSED`

	speechSnap := teamhubinternal.LocalSpeechSnapshot{
		Available:  true,
		ObservedAt: now,
		Models: []teamhubinternal.LocalSpeechModel{
			{
				Id:            "sensevoice-small",
				Name:          "SenseVoice Small",
				Engine:        "sherpa-onnx",
				Languages:     []string{"en", "zh"},
				LanguageCount: 2,
				QualityRating: teamhubinternal.LocalSpeechQualityFastCjk,
				License:       "Apache-2.0",
				LicenseUrl:    "https://example.invalid/license",
				State:         teamhubinternal.LocalSpeechModelStateFailed,
				Error: &teamhubinternal.LocalSpeechModelError{
					Code:    " ENGINE_START_FAILED ",
					Message: rawSocket,
				},
			},
			{
				Id:            "whisper-large-v3-turbo",
				Name:          "Whisper Large v3 Turbo",
				Engine:        "whisper.cpp",
				Languages:     []string{"en"},
				LanguageCount: 1,
				QualityRating: teamhubinternal.LocalSpeechQualityHighMultilingual,
				License:       "MIT",
				LicenseUrl:    "https://example.invalid/license",
				State:         teamhubinternal.LocalSpeechModelStateFailed,
				Error: &teamhubinternal.LocalSpeechModelError{
					Code:    "DOWNLOAD_FAILED",
					Message: "network unreachable",
				},
			},
		},
	}

	sanitizeLocalSpeechSnapshot(&speechSnap)
	if speechSnap.Models[0].Error == nil || speechSnap.Models[0].Error.Code != "ENGINE_START_FAILED" || speechSnap.Models[0].Error.Message != "" {
		t.Fatalf("expected raw socket error scrubbed on speech snapshot, got %+v", speechSnap.Models[0].Error)
	}
	if speechSnap.Models[1].Error == nil || speechSnap.Models[1].Error.Message != "network unreachable" {
		t.Fatalf("expected benign speech error preserved, got %+v", speechSnap.Models[1].Error)
	}

	ttsSnap := teamhubinternal.LocalTtsSnapshot{
		Available:  true,
		ObservedAt: now,
		Models: []teamhubinternal.LocalTtsModel{
			{
				Id:            "kokoro-v1.0-int8",
				Name:          "Kokoro v1.0 INT8",
				Engine:        "onnxruntime",
				Languages:     []string{"en", "zh"},
				LanguageCount: 2,
				License:       "Apache-2.0",
				LicenseUrl:    "https://example.invalid/license",
				State:         teamhubinternal.LocalSpeechModelStateIdle,
				Error: &teamhubinternal.LocalSpeechModelError{
					Code:    "LOAD_FAILED",
					Message: rawPipe,
				},
			},
			{
				Id:            "moss-tts-nano-100m",
				Name:          "MOSS TTS Nano",
				Engine:        "onnxruntime",
				Languages:     []string{"en"},
				LanguageCount: 1,
				License:       "Apache-2.0",
				LicenseUrl:    "https://example.invalid/license",
				State:         teamhubinternal.LocalSpeechModelStateIdle,
				Error: &teamhubinternal.LocalSpeechModelError{
					Code:    "LOAD_FAILED",
					Message: "ONNX runtime DLL failed to initialize",
				},
			},
		},
	}

	sanitizeLocalTtsSnapshot(&ttsSnap)
	if ttsSnap.Models[0].Error == nil || ttsSnap.Models[0].Error.Message != "" {
		t.Fatalf("expected named pipe error scrubbed on tts snapshot, got %+v", ttsSnap.Models[0].Error)
	}
	if ttsSnap.Models[1].Error == nil || ttsSnap.Models[1].Error.Message != "ONNX runtime DLL failed to initialize" {
		t.Fatalf("expected benign tts error preserved, got %+v", ttsSnap.Models[1].Error)
	}

	// Read-path views must also sanitize legacy stored snapshots containing raw socket paths.
	rawSpeechJSON := `{"available":true,"observed_at":"2027-01-02T03:00:00Z","models":[{"id":"sensevoice-small","name":"SenseVoice Small","engine":"sherpa-onnx","languages":["en"],"language_count":1,"quality_rating":"fast-cjk","license":"Apache-2.0","license_url":"https://example.invalid","state":"failed","error":{"code":"ENGINE_START_FAILED","message":"dial unix /Users/host/.lingerx/tts-sidecar.sock: connect: no such file or directory"}}]}`
	speechView, err := localSpeechView(agentruntimestate.LocalSpeechRecord{
		ComputerID:  "comp_1",
		DisplayName: "Mac mini QA",
		Status:      "online",
		LastSeenAt:  &seen,
		Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot:    json.RawMessage(rawSpeechJSON),
	}, "actor_owner", now)
	if err != nil {
		t.Fatalf("localSpeechView error: %v", err)
	}
	if len(speechView.Models) != 1 || speechView.Models[0].Error == nil || speechView.Models[0].Error.Message != "" {
		t.Fatalf("expected read-path speech view to scrub stored socket path, got %+v", speechView.Models)
	}

	rawTtsJSON := `{"available":true,"observed_at":"2027-01-02T03:00:00Z","models":[{"id":"kokoro-v1.0-int8","name":"Kokoro v1.0 INT8","engine":"onnxruntime","languages":["en"],"language_count":1,"license":"Apache-2.0","license_url":"https://example.invalid","state":"idle","error":{"code":"LOAD_FAILED","message":"dial unix /tmp/linger-daemon.sock: connect: ECONNREFUSED"}}]}`
	ttsView, err := localTtsView(agentruntimestate.LocalTtsRecord{
		ComputerID:  "comp_1",
		DisplayName: "Mac mini QA",
		Status:      "online",
		LastSeenAt:  &seen,
		Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
		Snapshot:    json.RawMessage(rawTtsJSON),
	}, "actor_owner", now)
	if err != nil {
		t.Fatalf("localTtsView error: %v", err)
	}
	if len(ttsView.Models) != 1 || ttsView.Models[0].Error == nil || ttsView.Models[0].Error.Message != "" {
		t.Fatalf("expected read-path tts view to scrub stored socket path, got %+v", ttsView.Models)
	}
}

func TestScrubComputerMessageAndByokGatewayFailureRedactsSocketsPipesAndErrno(t *testing.T) {
	t.Parallel()
	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}

	unsafeCases := []struct {
		name      string
		message   string
		forbidden []string
	}{
		{
			name:      "non-home unix socket and errno",
			message:   "dial unix /tmp/linger-daemon.sock: connect: ECONNREFUSED",
			forbidden: []string{"/tmp/linger-daemon.sock", ".sock", "ECONNREFUSED", "dial unix"},
		},
		{
			name:      "windows named pipe and EPIPE",
			message:   `open \\.\pipe\linger-byok: connect: EPIPE`,
			forbidden: []string{`\\.\pipe\`, "linger-byok", "EPIPE"},
		},
		{
			name:      "single-backslash windows named pipe",
			message:   `open \.\pipe\linger-tts failed`,
			forbidden: []string{`\.\pipe\`, "linger-tts"},
		},
		{
			name:      "syscall no such file tail",
			message:   "dial unix /var/run/sidecar.sock: connect: no such file or directory",
			forbidden: []string{"/var/run/sidecar.sock", "no such file or directory", "dial unix"},
		},
		{
			name:      "go stack trace with handler.go line",
			message:   "gateway panic: stack at handler.go:415",
			forbidden: []string{"handler.go:415", "stack at"},
		},
		{
			name:      "goroutine stack header",
			message:   "goroutine 12 [running]: main.startGateway()",
			forbidden: []string{"goroutine 12", "startGateway"},
		},
	}

	for _, tc := range unsafeCases {
		if !strings.Contains(tc.name, "stack") && !strings.Contains(tc.name, "goroutine") {
			scrubbed := scrubComputerMessage(tc.message)
			for _, bad := range tc.forbidden {
				if strings.Contains(scrubbed, bad) {
					t.Fatalf("scrubComputerMessage(%s) leaked %q in %q", tc.name, bad, scrubbed)
				}
			}
		}

		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Set("request_id", "req-3673")
		c.Request = httptest.NewRequest(http.MethodPost, "/model-source", nil)
		a.writeModelSourceFailure(c, "comp_1", "apply", &roomagent.ModelSourceError{
			Code:    "BYOK_GATEWAY_FAILED",
			Message: tc.message,
		})
		var body httpapi.ErrorResponse
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode response (%s): %v", tc.name, err)
		}
		if w.Code != http.StatusBadGateway || body.Error.Code != string(httpapi.ModelSourceErrorCodeByokGatewayFailed) {
			t.Fatalf("%s: unexpected status=%d body=%+v", tc.name, w.Code, body)
		}
		if body.Error.Details != nil {
			t.Fatalf("%s: expected unsafe transport message to omit gateway details, got %+v", tc.name, body.Error.Details)
		}
		if body.Error.Message != modelSourceErrorMessages[httpapi.ModelSourceErrorCodeByokGatewayFailed] {
			t.Fatalf("%s: expected generic BYOK gateway summary, got %q", tc.name, body.Error.Message)
		}
	}

	// Space-containing macOS/Windows home paths must be fully scrubbed without leaking trailing segments.
	spacePathCases := []struct {
		input     string
		forbidden []string
	}{
		{
			input:     "cannot read ~/Library/Application Support/Linger failed to start",
			forbidden: []string{"~/Library", "Application Support", "Support/Linger", "Linger"},
		},
		{
			input:     "cannot open /Users/host/Library/Application Support/Linger/state.json now",
			forbidden: []string{"/Users/host", "Application Support", "Support/Linger", "state.json"},
		},
		{
			input:     `failed at C:\Users\Alice Smith\AppData\Local\Linger\secret.key during boot`,
			forbidden: []string{`C:\Users`, "Alice Smith", "AppData", "secret.key"},
		},
	}
	for _, tc := range spacePathCases {
		scrubbed := scrubComputerMessage(tc.input)
		for _, bad := range tc.forbidden {
			if strings.Contains(scrubbed, bad) {
				t.Fatalf("scrubComputerMessage(%q) leaked %q in %q", tc.input, bad, scrubbed)
			}
		}
	}

	// Persistence-boundary voice sanitizer must also scrub /etc, /opt, /proc, /dev, /Library, /Volumes,
	// space-containing home paths, single-backslash named pipes, and stack frames.
	for _, unsafeVoice := range []string{
		"open /etc/passwd: permission denied",
		"failed reading /Library/Caches/x",
		"missing /opt/linger/sidecar",
		"cannot stat /proc/self/fd/3",
		"cannot open /dev/null",
		"missing /Volumes/External/model.bin",
		`open \.\pipe\linger-tts failed`,
		"failed loading ~/Library/Application Support/Linger",
		"stack at handler.go:415",
		"goroutine 12 [running]: main.start()",
	} {
		if got := sanitizeVoiceModelErrorMessage(unsafeVoice); got != "" {
			t.Fatalf("sanitizeVoiceModelErrorMessage(%q) = %q, want empty", unsafeVoice, got)
		}
	}

	// Legitimate gateway error messages (including benign /bin/ps) stay intact.
	benign := "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it"
	if got := safeComputerMessage(benign); got != benign {
		t.Fatalf("safeComputerMessage altered benign message: got=%q want=%q", got, benign)
	}
	if got := safeComputerMessage("port 18100 in use"); got != "port 18100 in use" {
		t.Fatalf("safeComputerMessage altered port detail: got=%q", got)
	}
}
