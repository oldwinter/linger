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
)

func TestChaosQA3755P11SanitizerBlocksAnsiUrlCredsTracebacksAndPaths(t *testing.T) {
	t.Parallel()
	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}

	rejectAllCases := []struct {
		name      string
		input     string
		forbidden []string
	}{
		{
			name:      "ansi csi wrapped macos user path",
			input:     "\x1b[31m/Users/qa_host/Library/Application Support/LingerX/tts-sidecar\x1b[0m",
			forbidden: []string{"\x1b[", "/Users/qa_host", "Application Support", "tts-sidecar"},
		},
		{
			name:      "ansi csi wrapped tmp path",
			input:     "\x1b[31m/tmp/linger-daemon/ipc\x1b[0m",
			forbidden: []string{"\x1b[", "/tmp/linger-daemon"},
		},
		{
			name:      "ansi osc hyperlink escape",
			input:     "\x1b]8;;file:///etc/passwd\x07/Users/qa_host/.lingerx/secret.key\x1b]8;;\x1b\\",
			forbidden: []string{"\x1b]", "/etc/passwd", "/Users/qa_host", "secret.key"},
		},
		{
			name:      "python traceback",
			input:     `Traceback (most recent call last): File "loader.py", line 42, in load`,
			forbidden: []string{"Traceback", "loader.py", "line 42"},
		},
		{
			name:      "go panic runtime error",
			input:     "panic: runtime error: invalid memory address or nil pointer dereference",
			forbidden: []string{"panic:", "runtime error:"},
		},
		{
			name:      "node bare stack frame",
			input:     "worker crashed at /srv/gateway/index.js:42:13",
			forbidden: []string{"/srv/gateway/index.js", ":42:13"},
		},
		{
			name:      "node anonymous stack frame",
			input:     "failed at <anonymous> (/srv/gateway/index.js:42:13)",
			forbidden: []string{"<anonymous>", "/srv/gateway/index.js"},
		},
		{
			name:      "listen syscall tail",
			input:     "listen: address already in use",
			forbidden: []string{"listen:", "address already in use"},
		},
		{
			name:      "stat syscall tail",
			input:     "stat: no such file or directory",
			forbidden: []string{"stat:", "no such file or directory"},
		},
		{
			name:      "unlink syscall tail",
			input:     "unlink: permission denied",
			forbidden: []string{"unlink:", "permission denied"},
		},
		{
			name:      "mkdir syscall tail",
			input:     "mkdir: permission denied",
			forbidden: []string{"mkdir:", "permission denied"},
		},
		{
			name:      "rename syscall tail",
			input:     "rename: invalid argument",
			forbidden: []string{"rename:", "invalid argument"},
		},
		{
			name:      "file url path",
			input:     "file:///Users/qa_host/.lingerx/secret.key",
			forbidden: []string{"file://", "/Users/qa_host", "secret.key"},
		},
		{
			name:      "unc network share path",
			input:     `\\corp-fs01\private\models\secret.key`,
			forbidden: []string{"corp-fs01", "private", "secret.key"},
		},
		{
			name:      "non-Users windows drive path",
			input:     `C:\ProgramData\Linger\bifrost.conf`,
			forbidden: []string{`C:\ProgramData`, "bifrost.conf"},
		},
		{
			name:      "unix system path /Applications",
			input:     "/Applications/LingerX.app/Contents/MacOS/LingerX",
			forbidden: []string{"/Applications/", "LingerX.app"},
		},
		{
			name:      "unix system path /data-ssd",
			input:     "/data-ssd/models/qwen3-4b.gguf",
			forbidden: []string{"/data-ssd/", "qwen3-4b.gguf"},
		},
		{
			name:      "unix system path /mnt",
			input:     "/mnt/private/weights/model.bin",
			forbidden: []string{"/mnt/", "weights"},
		},
	}

	for _, tc := range rejectAllCases {
		t.Run(tc.name, func(t *testing.T) {
			if got := sanitizeVoiceModelErrorMessage(tc.input); got != "" {
				t.Fatalf("sanitizeVoiceModelErrorMessage(%q) = %q, want empty", tc.input, got)
			}
			if got := safeComputerMessage(tc.input); got != "" {
				t.Fatalf("safeComputerMessage(%q) = %q, want empty", tc.input, got)
			}

			w := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(w)
			c.Set("request_id", "req-3755")
			c.Request = httptest.NewRequest(http.MethodPost, "/model-source", nil)
			a.writeModelSourceFailure(c, "comp_1", "apply", &roomagent.ModelSourceError{
				Code:    "BYOK_GATEWAY_FAILED",
				Message: tc.input,
			})
			rawBody := w.Body.String()
			for _, bad := range tc.forbidden {
				if strings.Contains(rawBody, bad) {
					t.Fatalf("writeModelSourceFailure(%s) leaked %q in %s", tc.name, bad, rawBody)
				}
			}
		})
	}

	// Userless password URLs and single-token userinfo URLs must be rejected by
	// sanitizeVoiceModelErrorMessage and scrubbed of all credentials in scrubComputerMessage/safeComputerMessage.
	urlCredCases := []struct {
		name      string
		input     string
		forbidden []string
	}{
		{
			name:      "userless https api key url",
			input:     "https://:sk_live_qa_synthetic_999@api.example.invalid/v1 rejected (HTTP 401)",
			forbidden: []string{"sk_live_qa_synthetic_999", ":sk_live"},
		},
		{
			name:      "userless postgres password url",
			input:     "postgres://:qa_synthetic_pass@db.example.invalid:5432/prod failed",
			forbidden: []string{"qa_synthetic_pass", ":qa_synthetic"},
		},
		{
			name:      "single token https userinfo url",
			input:     "https://tok_secret@host.example.invalid/path failed",
			forbidden: []string{"tok_secret"},
		},
		{
			name:      "ansi wrapped userless url",
			input:     "\x1b[31mhttps://:sk_live_qa_synthetic_999@api.example.invalid/v1\x1b[0m rejected",
			forbidden: []string{"\x1b[", "sk_live_qa_synthetic_999"},
		},
	}
	for _, tc := range urlCredCases {
		t.Run(tc.name, func(t *testing.T) {
			if got := sanitizeVoiceModelErrorMessage(tc.input); got != "" {
				t.Fatalf("sanitizeVoiceModelErrorMessage(%q) = %q, want empty", tc.input, got)
			}
			scrubbed := scrubComputerMessage(tc.input)
			safe := safeComputerMessage(tc.input)
			for _, bad := range tc.forbidden {
				if strings.Contains(scrubbed, bad) {
					t.Fatalf("scrubComputerMessage(%s) leaked %q in %q", tc.name, bad, scrubbed)
				}
				if strings.Contains(safe, bad) {
					t.Fatalf("safeComputerMessage(%s) leaked %q in %q", tc.name, bad, safe)
				}
			}
		})
	}

	// Preserve benign messages expected by existing contracts.
	benignMessages := []string{
		"cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it",
		"port 18100 in use",
		"ONNX runtime DLL failed to initialize",
		"network unreachable",
		"Model is retired; remove it to free disk space.",
	}
	for _, benign := range benignMessages {
		if got := safeComputerMessage(benign); got != benign {
			t.Fatalf("safeComputerMessage altered benign message %q -> %q", benign, got)
		}
	}
	for _, benignVoice := range []string{
		"port 18100 in use",
		"ONNX runtime DLL failed to initialize",
		"network unreachable",
		"Model is retired; remove it to free disk space.",
	} {
		if got := sanitizeVoiceModelErrorMessage(benignVoice); got != benignVoice {
			t.Fatalf("sanitizeVoiceModelErrorMessage altered benign message %q -> %q", benignVoice, got)
		}
	}
}

func TestChaosQA3755P12SanitizesAndRedactsFallbackDetailModelErrorDetailAndRefusalDetail(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	seen := now.Add(-10 * time.Second)
	rawSocket := "dial unix /Users/qa_host/.lingerx/localmodels.sock: connect: no such file or directory"
	benignDetail := "GPU memory below threshold; using CPU fallback"
	benignModelDetail := "Model is retired; remove it to free disk space."

	t.Run("speech FallbackDetail write and read sanitization plus non-owner redaction", func(t *testing.T) {
		unsafeFallback := rawSocket
		snap := teamhubinternal.LocalSpeechSnapshot{
			Available:  true,
			ObservedAt: now,
			Runtime: &teamhubinternal.LocalSpeechRuntime{
				Running:           false,
				State:             teamhubinternal.LocalSpeechRuntimeStateError,
				RequestedDevice:   teamhubinternal.LocalSpeechRequestedDeviceGpu,
				FallbackDetail:    &unsafeFallback,
				KeepLoadedSeconds: 900,
			},
			Models: []teamhubinternal.LocalSpeechModel{},
		}
		sanitizeLocalSpeechSnapshot(&snap)
		if snap.Runtime.FallbackDetail != nil {
			t.Fatalf("write path leaked speech FallbackDetail: %q", *snap.Runtime.FallbackDetail)
		}

		// Legacy stored snapshot read path: unsafe scrubbed for owner; benign kept for owner, stripped for non-owner.
		legacyUnsafe := json.RawMessage(`{"available":true,"observed_at":"2027-01-02T03:00:00Z","runtime":{"running":false,"state":"error","requested_device":"gpu","fallback_detail":"dial unix /Users/qa_host/.lingerx/asr.sock: connect: no such file or directory","keep_loaded_seconds":900},"models":[]}`)
		ownerUnsafeView, err := localSpeechView(agentruntimestate.LocalSpeechRecord{
			ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
			Snapshot: legacyUnsafe,
		}, "owner_1", now)
		if err != nil {
			t.Fatal(err)
		}
		if ownerUnsafeView.Runtime == nil || ownerUnsafeView.Runtime.FallbackDetail != nil {
			t.Fatalf("owner speech view leaked unsafe FallbackDetail: %+v", ownerUnsafeView.Runtime)
		}

		legacyBenign := json.RawMessage(`{"available":true,"observed_at":"2027-01-02T03:00:00Z","runtime":{"running":true,"state":"loaded","requested_device":"gpu","fallback_detail":"` + benignDetail + `","keep_loaded_seconds":900},"models":[]}`)
		ownerBenignView, err := localSpeechView(agentruntimestate.LocalSpeechRecord{
			ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
			Snapshot: legacyBenign,
		}, "owner_1", now)
		if err != nil {
			t.Fatal(err)
		}
		if ownerBenignView.Runtime == nil || ownerBenignView.Runtime.FallbackDetail == nil || *ownerBenignView.Runtime.FallbackDetail != benignDetail {
			t.Fatalf("owner speech view lost benign FallbackDetail: %+v", ownerBenignView.Runtime)
		}
		memberBenignView, err := localSpeechView(agentruntimestate.LocalSpeechRecord{
			ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
			Snapshot: legacyBenign,
		}, "member_2", now)
		if err != nil {
			t.Fatal(err)
		}
		if memberBenignView.Runtime == nil || memberBenignView.Runtime.FallbackDetail != nil {
			t.Fatalf("non-owner speech view leaked FallbackDetail: %+v", memberBenignView.Runtime)
		}
	})

	t.Run("tts FallbackDetail write and read sanitization plus non-owner redaction", func(t *testing.T) {
		unsafeFallback := rawSocket
		snap := teamhubinternal.LocalTtsSnapshot{
			Available:  true,
			ObservedAt: now,
			Runtime: &teamhubinternal.LocalTtsRuntime{
				Running:           false,
				State:             teamhubinternal.LocalSpeechRuntimeStateError,
				RequestedDevice:   teamhubinternal.LocalSpeechRequestedDeviceGpu,
				FallbackDetail:    &unsafeFallback,
				KeepLoadedSeconds: 600,
			},
			Models: []teamhubinternal.LocalTtsModel{},
		}
		sanitizeLocalTtsSnapshot(&snap)
		if snap.Runtime.FallbackDetail != nil {
			t.Fatalf("write path leaked tts FallbackDetail: %q", *snap.Runtime.FallbackDetail)
		}

		legacyUnsafe := json.RawMessage(`{"available":true,"observed_at":"2027-01-02T03:00:00Z","runtime":{"running":false,"state":"error","requested_device":"gpu","fallback_detail":"dial unix /Users/qa_host/.lingerx/tts.sock: connect: no such file or directory","keep_loaded_seconds":600},"models":[]}`)
		ownerUnsafeView, err := localTtsView(agentruntimestate.LocalTtsRecord{
			ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
			Snapshot: legacyUnsafe,
		}, "owner_1", now)
		if err != nil {
			t.Fatal(err)
		}
		if ownerUnsafeView.Runtime == nil || ownerUnsafeView.Runtime.FallbackDetail != nil {
			t.Fatalf("owner tts view leaked unsafe FallbackDetail: %+v", ownerUnsafeView.Runtime)
		}

		legacyBenign := json.RawMessage(`{"available":true,"observed_at":"2027-01-02T03:00:00Z","runtime":{"running":true,"state":"loaded","requested_device":"gpu","fallback_detail":"` + benignDetail + `","keep_loaded_seconds":600},"models":[]}`)
		ownerBenignView, err := localTtsView(agentruntimestate.LocalTtsRecord{
			ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
			Snapshot: legacyBenign,
		}, "owner_1", now)
		if err != nil {
			t.Fatal(err)
		}
		if ownerBenignView.Runtime == nil || ownerBenignView.Runtime.FallbackDetail == nil || *ownerBenignView.Runtime.FallbackDetail != benignDetail {
			t.Fatalf("owner tts view lost benign FallbackDetail: %+v", ownerBenignView.Runtime)
		}
		memberBenignView, err := localTtsView(agentruntimestate.LocalTtsRecord{
			ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
			Snapshot: legacyBenign,
		}, "member_2", now)
		if err != nil {
			t.Fatal(err)
		}
		if memberBenignView.Runtime == nil || memberBenignView.Runtime.FallbackDetail != nil {
			t.Fatalf("non-owner tts view leaked FallbackDetail: %+v", memberBenignView.Runtime)
		}
	})

	t.Run("local models Error.Detail write/read sanitization, non-owner redaction, and Refusal.Detail sanitization", func(t *testing.T) {
		var snap teamhubinternal.LocalModelsSnapshot
		if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snap); err != nil {
			t.Fatal(err)
		}
		unsafeDetail := rawSocket
		safeDetail := benignModelDetail
		snap.Models[0].Error = &teamhubinternal.LocalModelError{
			Code:   teamhubinternal.INVALIDSTATE,
			Detail: &unsafeDetail,
		}
		snap.Models[1].Error = &teamhubinternal.LocalModelError{
			Code:   teamhubinternal.INVALIDSTATE,
			Detail: &safeDetail,
		}
		sanitizeLocalModelsSnapshot(&snap)
		if snap.Models[0].Error == nil || snap.Models[0].Error.Detail != nil {
			t.Fatalf("write path leaked unsafe LocalModel.Error.Detail: %+v", snap.Models[0].Error)
		}
		if snap.Models[1].Error == nil || snap.Models[1].Error.Detail == nil || *snap.Models[1].Error.Detail != benignModelDetail {
			t.Fatalf("write path altered benign LocalModel.Error.Detail: %+v", snap.Models[1].Error)
		}

		// Re-inject unsafe detail directly into stored JSON to verify read-path projection + non-owner redaction.
		var rawSnap map[string]any
		if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &rawSnap); err != nil {
			t.Fatal(err)
		}
		models := rawSnap["models"].([]any)
		models[0].(map[string]any)["error"] = map[string]any{"code": "INVALID_STATE", "detail": rawSocket}
		models[1].(map[string]any)["error"] = map[string]any{"code": "INVALID_STATE", "detail": benignModelDetail}
		encodedSnap, err := json.Marshal(rawSnap)
		if err != nil {
			t.Fatal(err)
		}
		rec := agentruntimestate.LocalModelsRecord{
			ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
			Snapshot: encodedSnap,
		}
		ownerView, err := localModelsView(rec, "owner_1", now)
		if err != nil {
			t.Fatal(err)
		}
		if ownerView.Models[0].Model.Error == nil || ownerView.Models[0].Model.Error.Detail != nil {
			t.Fatalf("owner read path leaked unsafe LocalModel.Error.Detail: %+v", ownerView.Models[0].Model.Error)
		}
		if ownerView.Models[1].Model.Error == nil || ownerView.Models[1].Model.Error.Detail == nil || *ownerView.Models[1].Model.Error.Detail != benignModelDetail {
			t.Fatalf("owner read path lost benign LocalModel.Error.Detail: %+v", ownerView.Models[1].Model.Error)
		}

		memberView, err := localModelsView(rec, "member_2", now)
		if err != nil {
			t.Fatal(err)
		}
		if memberView.Models[0].Model.Error == nil || memberView.Models[0].Model.Error.Detail != nil {
			t.Fatalf("non-owner read path leaked unsafe LocalModel.Error.Detail: %+v", memberView.Models[0].Model.Error)
		}
		if memberView.Models[1].Model.Error == nil || memberView.Models[1].Model.Error.Detail != nil {
			t.Fatalf("non-owner read path leaked benign LocalModel.Error.Detail: %+v", memberView.Models[1].Model.Error)
		}

		// localModelRefusalDetails: unsafe scrubbed, benign preserved.
		if details := localModelRefusalDetails(&roomagent.LocalModelActionRefusal{
			Code:   "INVALID_STATE",
			Detail: rawSocket,
		}); len(details) != 0 {
			t.Fatalf("localModelRefusalDetails leaked unsafe detail: %+v", details)
		}
		if details := localModelRefusalDetails(&roomagent.LocalModelActionRefusal{
			Code:   "INVALID_STATE",
			Detail: benignModelDetail,
		}); len(details) != 1 || details[0].Field != "detail" || details[0].Reason != benignModelDetail {
			t.Fatalf("localModelRefusalDetails lost benign detail: %+v", details)
		}
	})

	t.Run("local models kit Refusal.Detail sanitization", func(t *testing.T) {
		if details := localModelsKitRefusalDetails(&roomagent.LocalModelsKitActionRefusal{
			Code:   "KIT_UPDATE_IN_PROGRESS",
			Detail: rawSocket,
		}); len(details) != 0 {
			t.Fatalf("localModelsKitRefusalDetails leaked socket: %+v", details)
		}
		if details := localModelsKitRefusalDetails(&roomagent.LocalModelsKitActionRefusal{
			Code:   "KIT_UPDATE_IN_PROGRESS",
			Detail: "Another update check is running",
		}); len(details) != 1 || details[0].Field != "detail" || details[0].Reason != "Another update check is running" {
			t.Fatalf("localModelsKitRefusalDetails altered benign message: %+v", details)
		}
	})
}

func TestChaosQA3755R2CorruptedC1BareRootsAnonymousFrameAndEngineUpdateDetail(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	seen := now.Add(-10 * time.Second)

	// R1 P1: raw C1 byte 0x9B unmarshaled from JSON to U+FFFD must never bypass sanitizers.
	var decoded struct {
		D string `json:"d"`
	}
	if err := json.Unmarshal([]byte("{\"d\":\"\x9b31m/Users/qa_host/secret\x9bm\"}"), &decoded); err != nil {
		t.Fatalf("json.Unmarshal raw C1 payload: %v", err)
	}
	if !strings.ContainsRune(decoded.D, '\ufffd') {
		t.Fatalf("expected raw 0x9B JSON byte to unmarshal with U+FFFD, got %q", decoded.D)
	}

	r2RejectCases := []struct {
		name  string
		input string
	}{
		{name: "json unmarshaled raw 0x9b csi", input: decoded.D},
		{name: "ufffd csi etc passwd", input: "\ufffd31m/etc/passwd"},
		{name: "valid utf8 c1 u+009b csi", input: "\u009b31m/Users/qa_host/secret\u009bm"},
		{name: "bare /etc root", input: "/etc"},
		{name: "bare /opt root", input: "/opt"},
		{name: "bare /srv root", input: "/srv"},
		{name: "bare /mnt root", input: "/mnt"},
		{name: "bare /data-ssd root", input: "/data-ssd"},
		{name: "bare /Volumes root", input: "/Volumes"},
		{name: "bare /Applications root", input: "/Applications"},
		{name: "anonymous frame without line col", input: "at <anonymous> (eval)"},
		{name: "anonymous frame empty parens", input: "at <anonymous> ()"},
		{name: "async anonymous frame without line col", input: "at async <anonymous> (vm)"},
	}
	for _, tc := range r2RejectCases {
		t.Run(tc.name, func(t *testing.T) {
			if got := sanitizeLocalDiagnosticDetail(tc.input); got != "" {
				t.Fatalf("sanitizeLocalDiagnosticDetail(%q) = %q, want empty", tc.input, got)
			}
			if got := sanitizeVoiceModelErrorMessage(tc.input); got != "" {
				t.Fatalf("sanitizeVoiceModelErrorMessage(%q) = %q, want empty", tc.input, got)
			}
			if got := safeComputerMessage(tc.input); got != "" {
				t.Fatalf("safeComputerMessage(%q) = %q, want empty", tc.input, got)
			}
		})
	}

	// Prefix-glued corrupted C1 CSI is rejected by diagnostic sanitizers and scrubbed of host path in safeComputerMessage.
	prefixGlued := "err\ufffd31m/Users/qa_host/secret\ufffdm"
	if got := sanitizeLocalDiagnosticDetail(prefixGlued); got != "" {
		t.Fatalf("sanitizeLocalDiagnosticDetail(%q) = %q, want empty", prefixGlued, got)
	}
	if got := sanitizeVoiceModelErrorMessage(prefixGlued); got != "" {
		t.Fatalf("sanitizeVoiceModelErrorMessage(%q) = %q, want empty", prefixGlued, got)
	}
	if safe := safeComputerMessage(prefixGlued); strings.Contains(safe, "/Users") || strings.Contains(safe, "qa_host") || strings.Contains(safe, "secret") || strings.ContainsRune(safe, '\ufffd') {
		t.Fatalf("safeComputerMessage(%q) leaked path or replacement rune: %q", prefixGlued, safe)
	}

	// Bare roots inside prose are scrubbed in scrubComputerMessage and rejected by sanitizeLocalDiagnosticDetail.
	for _, root := range []string{"/etc", "/opt", "/srv", "/mnt", "/data-ssd", "/Volumes", "/Applications"} {
		prose := "cannot access " + root + " during boot"
		if got := sanitizeLocalDiagnosticDetail(prose); got != "" {
			t.Fatalf("sanitizeLocalDiagnosticDetail(%q) = %q, want empty", prose, got)
		}
		if scrubbed := scrubComputerMessage(prose); strings.Contains(scrubbed, root) {
			t.Fatalf("scrubComputerMessage(%q) leaked %q in %q", prose, root, scrubbed)
		}
	}

	// R1 P3-3: EngineUpdate.Error.Detail must drop traceback/panic/goroutine/go-line on both write and owner read,
	// keep benign owner detail intact, and strip Detail/Path for non-owners.
	unsafeDetails := []string{
		`Traceback (most recent call last): File "loader.py", line 42, in load`,
		"panic: runtime error: invalid memory address",
		"goroutine 12 [running]: main.startUpgrade()",
		"engine failed at main.go:42",
		"at <anonymous> (eval)",
	}
	for _, bad := range unsafeDetails {
		var snap teamhubinternal.LocalModelsSnapshot
		if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snap); err != nil {
			t.Fatal(err)
		}
		badCopy := bad
		snap.Models[0].EngineUpdate = &teamhubinternal.LocalModelEngineUpdate{
			Available:   true,
			Upgradeable: true,
			Error: &teamhubinternal.LocalModelError{
				Code:   teamhubinternal.HEALTHCHECKFAILED,
				Detail: &badCopy,
			},
		}
		sanitizeLocalModelsSnapshot(&snap)
		if snap.Models[0].EngineUpdate == nil || snap.Models[0].EngineUpdate.Error == nil || snap.Models[0].EngineUpdate.Error.Detail != nil {
			t.Fatalf("write path leaked EngineUpdate.Error.Detail for %q: %+v", bad, snap.Models[0].EngineUpdate)
		}

		// Legacy stored JSON read path for owner and non-owner.
		var rawSnap map[string]any
		if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &rawSnap); err != nil {
			t.Fatal(err)
		}
		models := rawSnap["models"].([]any)
		models[0].(map[string]any)["engine_update"] = map[string]any{
			"available":   true,
			"upgradeable": true,
			"error":       map[string]any{"code": "HEALTH_CHECK_FAILED", "detail": bad},
		}
		encoded, err := json.Marshal(rawSnap)
		if err != nil {
			t.Fatal(err)
		}
		rec := agentruntimestate.LocalModelsRecord{
			ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
			Snapshot: encoded,
		}
		ownerView, err := localModelsView(rec, "owner_1", now)
		if err != nil {
			t.Fatal(err)
		}
		if ownerView.Models[0].Model.EngineUpdate == nil || ownerView.Models[0].Model.EngineUpdate.Error == nil || ownerView.Models[0].Model.EngineUpdate.Error.Detail != nil {
			t.Fatalf("owner read path leaked EngineUpdate.Error.Detail for %q: %+v", bad, ownerView.Models[0].Model.EngineUpdate)
		}
	}

	// Benign owner EngineUpdate.Error.Detail is preserved for owner and stripped for non-owner.
	const benignUpgradeDetail = "Engine checksum verification failed; retry upgrade."
	var rawBenign map[string]any
	if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &rawBenign); err != nil {
		t.Fatal(err)
	}
	rawBenign["models"].([]any)[0].(map[string]any)["engine_update"] = map[string]any{
		"available":   true,
		"upgradeable": true,
		"error":       map[string]any{"code": "HEALTH_CHECK_FAILED", "detail": benignUpgradeDetail, "path": "/Users/qa_host/.linger/engine"},
	}
	benignEncoded, err := json.Marshal(rawBenign)
	if err != nil {
		t.Fatal(err)
	}
	benignRec := agentruntimestate.LocalModelsRecord{
		ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
		Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
		Snapshot: benignEncoded,
	}
	ownerBenignView, err := localModelsView(benignRec, "owner_1", now)
	if err != nil {
		t.Fatal(err)
	}
	if eu := ownerBenignView.Models[0].Model.EngineUpdate; eu == nil || eu.Error == nil || eu.Error.Detail == nil || *eu.Error.Detail != benignUpgradeDetail {
		t.Fatalf("owner read path lost benign EngineUpdate.Error.Detail: %+v", eu)
	}
	memberBenignView, err := localModelsView(benignRec, "member_2", now)
	if err != nil {
		t.Fatal(err)
	}
	if eu := memberBenignView.Models[0].Model.EngineUpdate; eu == nil || eu.Error == nil || eu.Error.Detail != nil || eu.Error.Path != nil {
		t.Fatalf("non-owner read path leaked EngineUpdate.Error Detail/Path: %+v", eu)
	}
}

func TestChaosQA3755R3DualPassScrubEngineUpdateAndAnonymousFrame(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	seen := now.Add(-10 * time.Second)

	// R2 P1: Glued ANSI/U+FFFD prefix + co-occurring redaction must never short-circuit and leak.
	gluedCoOccurringCases := []struct {
		name      string
		input     string
		forbidden []string
	}{
		{
			name:      "ufffd glued etc passwd with co-occurring tmp path",
			input:     "err\ufffd31m/etc/passwd\ufffdm and /tmp/x",
			forbidden: []string{"/etc/passwd", "passwd", "/tmp/x", "\ufffd"},
		},
		{
			name:      "ufffd glued etc passwd with co-occurring api_key",
			input:     "err\ufffd31m/etc/passwd\ufffdm and api_key=sk-12345678901234567890",
			forbidden: []string{"/etc/passwd", "passwd", "sk-12345678901234567890", "\ufffd"},
		},
		{
			name:      "ufffd glued etc passwd with co-occurring url query token",
			input:     "err\ufffd31m/etc/passwd\ufffdm and https://api.example.invalid/v1?token=secret",
			forbidden: []string{"/etc/passwd", "passwd", "token=secret", "\ufffd"},
		},
		{
			name:      "esc csi glued etc passwd with co-occurring tmp path",
			input:     "err\x1b[31m/etc/passwd\x1b[0m and /tmp/x",
			forbidden: []string{"/etc/passwd", "passwd", "/tmp/x", "\x1b"},
		},
		{
			name:      "c1 u+009b glued etc passwd with co-occurring tmp path",
			input:     "err\u009b31m/etc/passwd\u009bm and /tmp/x",
			forbidden: []string{"/etc/passwd", "passwd", "/tmp/x", "\u009b"},
		},
		{
			name:      "combined glued-prefix and mid-path ansi multi-segment",
			input:     "err\ufffd31m/etc/passwd\ufffdm and /Users/\x1b[31mqa_host/secret",
			forbidden: []string{"/etc/passwd", "passwd", "/Users", "qa_host", "secret", "\ufffd", "\x1b"},
		},
	}
	for _, tc := range gluedCoOccurringCases {
		t.Run(tc.name, func(t *testing.T) {
			scrubbed := scrubComputerMessage(tc.input)
			safe := safeComputerMessage(tc.input)
			for _, bad := range tc.forbidden {
				if strings.Contains(scrubbed, bad) {
					t.Fatalf("scrubComputerMessage(%q) leaked %q in %q", tc.input, bad, scrubbed)
				}
				if strings.Contains(safe, bad) {
					t.Fatalf("safeComputerMessage(%q) leaked %q in %q", tc.input, bad, safe)
				}
			}
		})
	}

	// Mid-path ANSI split and conflicting glued-prefix + single-segment mid-path ANSI must never leak either segment.
	failClosedCases := []struct {
		name           string
		input          string
		forbidden      []string
		wantExactScrub string
	}{
		{
			name:           "mid-path esc ansi split",
			input:          "/Users/\x1b[31mqa_host/secret",
			forbidden:      []string{"/Users", "qa_host", "secret", "\x1b"},
			wantExactScrub: "[REDACTED PATH]",
		},
		{
			name:           "mid-path ufffd ansi split",
			input:          "/Users/\ufffd31mqa_host/secret",
			forbidden:      []string{"/Users", "qa_host", "secret", "\ufffd"},
			wantExactScrub: "[REDACTED PATH]",
		},
		{
			name:           "combined glued-prefix and single-segment mid-path ansi",
			input:          "err\ufffd31m/etc/passwd\ufffdm and /Users/\x1b[31msecret",
			forbidden:      []string{"/etc/passwd", "passwd", "/Users", "secret", "\ufffd", "\x1b"},
			wantExactScrub: "[REDACTED]",
		},
		{
			name:           "adversarial duplicate token glued-prefix plus mid-path split",
			input:          "x\ufffd31m/Users/secret\ufffdm /Users/\x1b[31msecret",
			forbidden:      []string{"/Users", "secret", "\ufffd", "\x1b"},
			wantExactScrub: "[REDACTED]",
		},
	}
	for _, tc := range failClosedCases {
		t.Run(tc.name, func(t *testing.T) {
			scrubbed := scrubComputerMessage(tc.input)
			if scrubbed != tc.wantExactScrub {
				t.Fatalf("scrubComputerMessage(%q) = %q, want %q", tc.input, scrubbed, tc.wantExactScrub)
			}
			for _, bad := range tc.forbidden {
				if strings.Contains(scrubbed, bad) {
					t.Fatalf("scrubComputerMessage(%q) leaked %q in %q", tc.input, bad, scrubbed)
				}
			}
			if safe := safeComputerMessage(tc.input); safe != "" {
				t.Fatalf("safeComputerMessage(%q) = %q, want empty", tc.input, safe)
			}
		})
	}

	// R2 P3: scrubComputerMessage must scrub anonymous and file-line stack frames.
	for _, frame := range []string{
		"at <anonymous> (eval)",
		"at <anonymous> ()",
		"at async <anonymous> (vm)",
	} {
		if got := scrubComputerMessage(frame); got != "[REDACTED]" {
			t.Fatalf("scrubComputerMessage(%q) = %q, want [REDACTED]", frame, got)
		}
		if got := safeComputerMessage(frame); got != "" {
			t.Fatalf("safeComputerMessage(%q) = %q, want empty", frame, got)
		}
	}
	if got := scrubComputerMessage("worker crashed at /srv/gateway/index.js:42:13"); strings.Contains(got, "/srv/gateway") || strings.Contains(got, ":42:13") {
		t.Fatalf("scrubComputerMessage leaked stack frame in %q", got)
	}
	if got := scrubComputerMessage("err\ufffd31mat <anonymous> (eval)\ufffdm and /tmp/x"); strings.Contains(got, "<anonymous>") || strings.Contains(got, "eval") || strings.Contains(got, "/tmp/x") {
		t.Fatalf("scrubComputerMessage leaked glued anonymous frame in %q", got)
	}

	// EngineUpdate write and read paths must not leak glued ANSI paths or anonymous frames.
	engineInputs := []struct {
		name      string
		input     string
		forbidden []string
	}{
		{
			name:      "glued ufffd plus co-occurring tmp path",
			input:     "err\ufffd31m/etc/passwd\ufffdm and /tmp/x",
			forbidden: []string{"/etc/passwd", "passwd", "/tmp/x", "\ufffd"},
		},
		{
			name:      "combined glued plus mid-path ansi",
			input:     "err\ufffd31m/etc/passwd\ufffdm and /Users/\x1b[31mqa_host/secret",
			forbidden: []string{"/etc/passwd", "passwd", "/Users", "qa_host", "secret"},
		},
		{
			name:      "anonymous stack frame",
			input:     "at <anonymous> (eval)",
			forbidden: []string{"<anonymous>", "eval"},
		},
	}
	for _, tc := range engineInputs {
		t.Run("engine_update "+tc.name, func(t *testing.T) {
			var snap teamhubinternal.LocalModelsSnapshot
			if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &snap); err != nil {
				t.Fatal(err)
			}
			notesCopy := tc.input
			detailCopy := tc.input
			snap.Models[0].EngineUpdate = &teamhubinternal.LocalModelEngineUpdate{
				Available:    true,
				Upgradeable:  true,
				ReleaseNotes: &notesCopy,
				Error: &teamhubinternal.LocalModelError{
					Code:   teamhubinternal.HEALTHCHECKFAILED,
					Detail: &detailCopy,
				},
			}
			sanitizeLocalModelsSnapshot(&snap)
			eu := snap.Models[0].EngineUpdate
			if eu == nil || eu.Error == nil {
				t.Fatalf("unexpected nil engine_update: %+v", eu)
			}
			for _, bad := range tc.forbidden {
				if eu.ReleaseNotes != nil && strings.Contains(*eu.ReleaseNotes, bad) {
					t.Fatalf("write ReleaseNotes leaked %q in %q", bad, *eu.ReleaseNotes)
				}
				if eu.Error.Detail != nil && strings.Contains(*eu.Error.Detail, bad) {
					t.Fatalf("write Error.Detail leaked %q in %q", bad, *eu.Error.Detail)
				}
			}

			// Legacy stored JSON read path for both owner and non-owner.
			var rawSnap map[string]any
			if err := json.Unmarshal([]byte(storedLocalModelsSnapshotJSON), &rawSnap); err != nil {
				t.Fatal(err)
			}
			rawSnap["models"].([]any)[0].(map[string]any)["engine_update"] = map[string]any{
				"available":     true,
				"upgradeable":   true,
				"release_notes": tc.input,
				"error":         map[string]any{"code": "HEALTH_CHECK_FAILED", "detail": tc.input},
			}
			encoded, err := json.Marshal(rawSnap)
			if err != nil {
				t.Fatal(err)
			}
			rec := agentruntimestate.LocalModelsRecord{
				ComputerID: "comp_1", DisplayName: "Mac QA", Status: "online", LastSeenAt: &seen,
				Owner:    agentruntimestate.LocalComputerOwner{TenantID: "t1", OwnerActorID: "owner_1"},
				Snapshot: encoded,
			}
			for _, viewer := range []string{"owner_1", "member_2"} {
				view, err := localModelsView(rec, viewer, now)
				if err != nil {
					t.Fatal(err)
				}
				viewEU := view.Models[0].Model.EngineUpdate
				if viewEU == nil || viewEU.Error == nil {
					t.Fatalf("viewer %s: unexpected nil engine_update: %+v", viewer, viewEU)
				}
				for _, bad := range tc.forbidden {
					if viewEU.ReleaseNotes != nil && strings.Contains(*viewEU.ReleaseNotes, bad) {
						t.Fatalf("viewer %s read ReleaseNotes leaked %q in %q", viewer, bad, *viewEU.ReleaseNotes)
					}
					if viewEU.Error.Detail != nil && strings.Contains(*viewEU.Error.Detail, bad) {
						t.Fatalf("viewer %s read Error.Detail leaked %q in %q", viewer, bad, *viewEU.Error.Detail)
					}
				}
			}
		})
	}

	// Benign ANSI-colored messages and benign /bin/ps remain intact.
	if got := scrubComputerMessage("warning: \x1b[31mport 18100 in use\x1b[0m"); got != "warning: port 18100 in use" {
		t.Fatalf("scrubComputerMessage altered benign ANSI message: %q", got)
	}
	if got := safeComputerMessage("warning: \x1b[31mport 18100 in use\x1b[0m"); got != "warning: port 18100 in use" {
		t.Fatalf("safeComputerMessage altered benign ANSI message: %q", got)
	}
	benignPs := "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '\x1b[31m/bin/ps\x1b[0m'); stopped it"
	wantPs := "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it"
	if got := safeComputerMessage(benignPs); got != wantPs {
		t.Fatalf("safeComputerMessage altered benign /bin/ps with ANSI: got=%q want=%q", got, wantPs)
	}
}
