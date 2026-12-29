package app

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestValidModelSourceSwitchMatchesRuntimeAndInputsToMode(t *testing.T) {
	t.Parallel()
	claude, pi, antigravity := httpapi.ModelSourceRuntimeClaude, httpapi.ModelSourceRuntimePi, httpapi.ModelSourceRuntimeAntigravity
	unknown := httpapi.ModelSourceRuntime("unknown-runtime")
	model := "qwen3-4b:Q4_K_M"
	badModel := "../qwen"
	byok := &httpapi.ByokInput{
		BaseUrl: "https://open.bigmodel.cn", Path: "/api/paas/v4", Endpoint: "/chat/completions",
		Protocol: httpapi.ByokProtocolOpenaiChat, ModelId: "vendor/model",
	}
	fullAddress := &httpapi.ByokInput{
		BaseUrl: "https://gw.example.com/full", Protocol: httpapi.ByokProtocolAnthropic, ModelId: "vendor/model",
	}
	with := func(change func(*httpapi.ByokInput)) *httpapi.ByokInput {
		changed := *byok
		change(&changed)
		return &changed
	}
	blankURL := with(func(b *httpapi.ByokInput) { b.BaseUrl = "  " })
	for _, test := range []struct {
		name    string
		request httpapi.ModelSourceSwitchRequest
		valid   bool
	}{
		{"remove connection", httpapi.ModelSourceSwitchRequest{Mode: "byok", ForgetSelfHosted: new(true)}, true},
		{"removal with switch", httpapi.ModelSourceSwitchRequest{Mode: "byok", Byok: byok, ForgetSelfHosted: new(true)}, false},
		{"independent Kit", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, Runtime: &pi, SelfHosted: with(func(b *httpapi.ByokInput) { b.ModelId = "qwen3-4b:Q4_K_M" }), KitAudio: new(true)}, true},
		{"compatible endpoint", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &pi, SelfHosted: byok}, true},
		{"mixed endpoints", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, SelfHosted: byok, Byok: byok}, false},
		{"hosted on subscription", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude, SelfHosted: byok}, false},
		{"hosted with native runtime", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, SelfHosted: byok}, false},
		{"audio on ordinary endpoint", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, SelfHosted: byok, KitAudio: new(true)}, false},
		{"byok", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: byok}, true},
		{"byok on pi", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &pi, Byok: byok}, true},
		{"byok without runtime", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Byok: byok}, true},
		{"byok without endpoint", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude}, false},
		{"byok blank URL", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: blankURL}, false},
		{"byok full address", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: fullAddress}, true},
		{"byok path without slash", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Path = "v1" })}, false},
		{"byok path with trailing slash", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Path = "/v1/" })}, false},
		{"byok endpoint with host", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Endpoint = "//evil.example.com/x" })}, false},
		{"byok endpoint with query", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Endpoint = "/chat?x=1" })}, false},
		{"byok unknown protocol", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: with(func(b *httpapi.ByokInput) { b.Protocol = "gemini" })}, false},
		{"subscription", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude}, true},
		{"subscription on antigravity", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &antigravity}, true},
		{"subscription on pi", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &pi}, false},
		{"subscription with endpoint", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude, Byok: byok}, false},
		{"local", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, LocalModelId: &model}, true},
		{"local on claude", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, Runtime: &claude}, false},
		{"local bad model", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, LocalModelId: &badModel}, false},
		{"unknown runtime", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &unknown, Byok: byok}, false},
		{"unknown mode", httpapi.ModelSourceSwitchRequest{Mode: "cloud", Runtime: &claude}, false},
	} {
		if got := validModelSourceSwitch(test.request); got != test.valid {
			t.Errorf("%s: valid=%v, want %v", test.name, got, test.valid)
		}
	}
}

func TestModelSourceRefusalCodesMapRoomErrors(t *testing.T) {
	t.Parallel()
	for _, computerCode := range []string{"LOAD_NO_ROOM", "MEMORY_INSUFFICIENT"} {
		got, ok := modelSourceRefusalCodes[computerCode]
		if !ok || got != httpapi.ModelSourceErrorCodeLocalModelNoRoom {
			t.Fatalf("%s mapped to %q (ok=%v), want %q", computerCode, got, ok, httpapi.ModelSourceErrorCodeLocalModelNoRoom)
		}
	}
	if got := modelSourceRefusalCodes["MODEL_SOURCE_EXPIRED"]; got != httpapi.ModelSourceErrorCodeModelSourceUnconfirmed {
		t.Fatalf("MODEL_SOURCE_EXPIRED mapped to %q, want %q", got, httpapi.ModelSourceErrorCodeModelSourceUnconfirmed)
	}
	if modelSourceErrorMessages[httpapi.ModelSourceErrorCodeLocalModelNoRoom] == "" {
		t.Fatal("LOCAL_MODEL_NO_ROOM has no message")
	}
}

func TestModelSourceSwitchOnlyRuntimeScopesByokAndLocalToPi(t *testing.T) {
	t.Parallel()
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeByok, true); got != "pi" {
		t.Fatalf("direct-Pi byok scope = %q, want pi", got)
	}
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeLocal, true); got != "pi" {
		t.Fatalf("direct-Pi local scope = %q, want pi", got)
	}
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeSubscription, true); got != "" {
		t.Fatalf("direct-Pi subscription scope = %q, want empty", got)
	}
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeByok, false); got != "" {
		t.Fatalf("legacy byok scope = %q, want empty", got)
	}
	if got := modelSourceSwitchOnlyRuntime(httpapi.ModelSourceModeLocal, false); got != "" {
		t.Fatalf("legacy local scope = %q, want empty", got)
	}

	claude := httpapi.ModelSourceRuntimeClaude
	byokAnthropic := &httpapi.ByokInput{
		BaseUrl: "https://api.example.com", Path: "/v1", Endpoint: "/messages",
		Protocol: httpapi.ByokProtocolAnthropic, ModelId: "claude-sonnet",
	}
	if got := modelSourceCommandRuntime(httpapi.ModelSourceSwitchRequest{
		Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: byokAnthropic,
	}, true); got == nil || *got != httpapi.ModelSourceRuntimePi {
		t.Fatalf("direct-Pi BYOK commandRuntime = %v, want pi", got)
	}
	if got := modelSourceCommandRuntime(httpapi.ModelSourceSwitchRequest{
		Mode: httpapi.ModelSourceModeByok, Runtime: &claude, Byok: byokAnthropic,
	}, false); got == nil || *got != httpapi.ModelSourceRuntimeClaude {
		t.Fatalf("legacy BYOK commandRuntime = %v, want claude", got)
	}
	if got := modelSourceCommandRuntime(httpapi.ModelSourceSwitchRequest{
		Mode: httpapi.ModelSourceModeByok, Byok: byokAnthropic,
	}, false); got == nil || *got != httpapi.ModelSourceRuntimeClaude {
		t.Fatalf("legacy BYOK omitted runtime commandRuntime = %v, want claude", got)
	}
}

func TestWriteModelSourceFailureMapsByokGatewayFailedWithComputerDetail(t *testing.T) {
	t.Parallel()
	application := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	run := func(err error) (int, httpapi.ErrorResponse) {
		t.Helper()
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Set("request_id", "req_model_source_test")
		application.writeModelSourceFailure(c, "computer_1", "apply", err)
		var body httpapi.ErrorResponse
		if decErr := json.Unmarshal(recorder.Body.Bytes(), &body); decErr != nil {
			t.Fatalf("decode response %s: %v", recorder.Body.String(), decErr)
		}
		return recorder.Code, body
	}

	gatewayDetail := "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it"
	status, body := run(&roomagent.ModelSourceError{Code: "BYOK_GATEWAY_FAILED", Message: gatewayDetail})
	if status != http.StatusBadGateway || body.Error.Code != "BYOK_GATEWAY_FAILED" || body.Error.Message != gatewayDetail {
		t.Fatalf("BYOK_GATEWAY_FAILED with detail: status=%d body=%+v", status, body)
	}
	if body.Error.Details == nil || len(*body.Error.Details) != 1 ||
		(*body.Error.Details)[0].Field != "gateway" || (*body.Error.Details)[0].Reason != gatewayDetail {
		t.Fatalf("BYOK_GATEWAY_FAILED details=%+v", body.Error.Details)
	}

	// Empty or overlong Computer messages fall back to TeamHub's summary without
	// emitting a gateway detail entry.
	for name, msg := range map[string]string{
		"empty":    "   ",
		"overlong": strings.Repeat("x", maxComputerMessageLength+1),
	} {
		status, body = run(&roomagent.ModelSourceError{Code: "BYOK_GATEWAY_FAILED", Message: msg})
		if status != http.StatusBadGateway || body.Error.Code != "BYOK_GATEWAY_FAILED" ||
			body.Error.Message != "The Computer could not configure its local BYOK gateway" ||
			body.Error.Details != nil {
			t.Fatalf("BYOK_GATEWAY_FAILED (%s): status=%d body=%+v", name, status, body)
		}
	}

	endpointDetail := "https://api.kimi.com/coding/v1/chat/completions rejected the API key (HTTP 401)."
	status, body = run(&roomagent.ModelSourceError{Code: "BYOK_AUTH_FAILED", Message: endpointDetail})
	if status != http.StatusConflict || body.Error.Code != "BYOK_AUTH_FAILED" ||
		body.Error.Message != endpointDetail || body.Error.Details != nil {
		t.Fatalf("BYOK_AUTH_FAILED: status=%d body=%+v", status, body)
	}

	status, body = run(&roomagent.ModelSourceError{
		Code:    "MODEL_SOURCE_FAILED",
		Message: "The Computer could not switch to the requested local model.",
	})
	if status != http.StatusBadGateway || body.Error.Code != "MODEL_SOURCE_FAILED" ||
		body.Error.Message != modelSourceErrorMessages[httpapi.ModelSourceErrorCodeModelSourceFailed] ||
		body.Error.Details != nil {
		t.Fatalf("MODEL_SOURCE_FAILED refusal: status=%d body=%+v", status, body)
	}

	status, body = run(&roomagent.ModelSourceError{Code: "UNEXPECTED_INTERNAL", Message: "private stack trace"})
	if status != http.StatusBadGateway || body.Error.Code != "MODEL_SOURCE_FAILED" ||
		body.Error.Message != modelSourceErrorMessages[httpapi.ModelSourceErrorCodeModelSourceFailed] ||
		body.Error.Details != nil {
		t.Fatalf("unknown refusal: status=%d body=%+v", status, body)
	}
}

func TestWriteModelSourceFailureClassifiesTimeoutsCancelsAndRedactsAllowedMessages(t *testing.T) {
	t.Parallel()
	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}

	run := func(cancelReq bool, err error) (int, httpapi.ErrorResponse) {
		t.Helper()
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Set("request_id", "req_model_source_test")
		reqCtx, cancel := context.WithCancel(context.Background())
		if cancelReq {
			cancel()
		} else {
			defer cancel()
		}
		c.Request = httptest.NewRequest(http.MethodPost, "/model-source", nil).WithContext(reqCtx)
		a.writeModelSourceFailure(c, "computer_1", "models", err)
		var body httpapi.ErrorResponse
		if decErr := json.Unmarshal(w.Body.Bytes(), &body); decErr != nil {
			t.Fatalf("decode response %q: %v", w.Body.String(), decErr)
		}
		return w.Code, body
	}

	if status, body := run(false, context.DeadlineExceeded); status != http.StatusGatewayTimeout || body.Error.Code != string(httpapi.ModelSourceErrorCodeModelSourceUnconfirmed) {
		t.Fatalf("deadline exceeded -> %d %+v", status, body)
	}
	if status, body := run(true, context.Canceled); status != http.StatusGatewayTimeout || body.Error.Code != string(httpapi.ModelSourceErrorCodeModelSourceUnconfirmed) {
		t.Fatalf("client cancel -> %d %+v", status, body)
	}
	if status, body := run(false, context.Canceled); status != http.StatusServiceUnavailable || body.Error.Code != string(httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable) {
		t.Fatalf("unexpected backend cancel -> %d %+v", status, body)
	}
	if status, body := run(false, &roomagent.ModelSourceError{Code: "MODEL_SOURCE_EXPIRED"}); status != http.StatusGatewayTimeout || body.Error.Code != string(httpapi.ModelSourceErrorCodeModelSourceUnconfirmed) {
		t.Fatalf("MODEL_SOURCE_EXPIRED -> %d %+v", status, body)
	}
	status, body := run(false, &roomagent.ModelSourceError{
		Code:    "BYOK_GATEWAY_FAILED",
		Message: `Operation not permitted: '/bin/ps' reading '/home/alice/.local/share/localmodels/state.json', ~/secret.key, and C:\Users\alice\secret.key calling https://user:pass@api.example.com/v1/models?api_key=sk-1234567890abcdef123456 with Bearer tok_secret`,
	})
	if status != http.StatusBadGateway || body.Error.Code != string(httpapi.ModelSourceErrorCodeByokGatewayFailed) {
		t.Fatalf("redacted BYOK_GATEWAY_FAILED -> %d %+v", status, body)
	}
	if body.Error.Details == nil || len(*body.Error.Details) != 1 || (*body.Error.Details)[0].Field != "gateway" || (*body.Error.Details)[0].Reason != body.Error.Message {
		t.Fatalf("expected scrubbed gateway detail, got %+v", body.Error.Details)
	}
	for _, leaked := range []string{"/home/alice", "~/secret.key", `C:\Users\alice`, "user:pass", "sk-1234567890abcdef123456", "api_key=", "tok_secret"} {
		if strings.Contains(body.Error.Message, leaked) {
			t.Fatalf("BYOK_GATEWAY_FAILED leaked %q in %q", leaked, body.Error.Message)
		}
	}
	if !strings.Contains(body.Error.Message, "'/bin/ps'") {
		t.Fatalf("BYOK_GATEWAY_FAILED redacted benign binary path '/bin/ps' in %q", body.Error.Message)
	}
}

func TestResolveDefaultSubscriptionRuntimeUsesReadyHostRuntime(t *testing.T) {
	t.Parallel()
	defaultClaude := httpapi.ModelSourceStatus{
		Mode:         httpapi.ModelSourceModeSubscription,
		Runtime:      httpapi.ModelSourceRuntimeClaude,
		RuntimeModel: "",
	}
	codexOnly := agentruntimestate.LocalComputer{
		Runtimes: json.RawMessage(`["codex"]`),
		RuntimeDiagnostics: json.RawMessage(`[
			{"type":"claude","status":"not_installed"},
			{"type":"codex","status":"ready"}
		]`),
	}
	if got := resolveDefaultSubscriptionRuntime(defaultClaude, codexOnly); got.Runtime != httpapi.ModelSourceRuntimeCodex {
		t.Fatalf("codex-only fallback runtime = %q, want %q", got.Runtime, httpapi.ModelSourceRuntimeCodex)
	}

	dshOnly := agentruntimestate.LocalComputer{
		Runtimes: json.RawMessage(`["dsh"]`),
		RuntimeDiagnostics: json.RawMessage(`[
			{"type":"claude","status":"not_installed"},
			{"type":"dsh","status":"ready"}
		]`),
	}
	if got := resolveDefaultSubscriptionRuntime(defaultClaude, dshOnly); got.Runtime != httpapi.ModelSourceRuntimeDsh {
		t.Fatalf("dsh-only fallback runtime = %q, want %q", got.Runtime, httpapi.ModelSourceRuntimeDsh)
	}

	preferredGemini := agentruntimestate.LocalComputer{
		Runtimes: json.RawMessage(`["codex","gemini"]`),
		RuntimeDiagnostics: json.RawMessage(`[
			{"type":"claude","status":"not_installed"},
			{"type":"codex","status":"ready"},
			{"type":"gemini","status":"ready","preferred":true}
		]`),
	}
	if got := resolveDefaultSubscriptionRuntime(defaultClaude, preferredGemini); got.Runtime != httpapi.ModelSourceRuntimeGemini {
		t.Fatalf("preferred ready BYOR runtime = %q, want %q", got.Runtime, httpapi.ModelSourceRuntimeGemini)
	}

	explicitModel := httpapi.ModelSourceStatus{
		Mode:         httpapi.ModelSourceModeSubscription,
		Runtime:      httpapi.ModelSourceRuntimeClaude,
		RuntimeModel: "claude-sonnet",
	}
	if got := resolveDefaultSubscriptionRuntime(explicitModel, codexOnly); got.Runtime != httpapi.ModelSourceRuntimeClaude {
		t.Fatalf("explicit subscription model runtime = %q, want %q", got.Runtime, httpapi.ModelSourceRuntimeClaude)
	}

	bothReady := agentruntimestate.LocalComputer{
		Runtimes: json.RawMessage(`["claude","codex"]`),
		RuntimeDiagnostics: json.RawMessage(`[
			{"type":"claude","status":"ready"},
			{"type":"codex","status":"ready","preferred":true}
		]`),
	}
	if got := resolveDefaultSubscriptionRuntime(defaultClaude, bothReady); got.Runtime != httpapi.ModelSourceRuntimeClaude {
		t.Fatalf("ready reported runtime = %q, want %q", got.Runtime, httpapi.ModelSourceRuntimeClaude)
	}

	piOnly := agentruntimestate.LocalComputer{
		Runtimes: json.RawMessage(`["pi"]`),
		RuntimeDiagnostics: json.RawMessage(`[
			{"type":"claude","status":"not_installed"},
			{"type":"pi","status":"ready"}
		]`),
	}
	if got := resolveDefaultSubscriptionRuntime(defaultClaude, piOnly); got.Runtime != httpapi.ModelSourceRuntimeClaude {
		t.Fatalf("pi-only computer must not substitute pi for subscription: got %q", got.Runtime)
	}

	byokStatus := httpapi.ModelSourceStatus{
		Mode:    httpapi.ModelSourceModeByok,
		Runtime: httpapi.ModelSourceRuntimePi,
	}
	if got := resolveDefaultSubscriptionRuntime(byokStatus, codexOnly); got.Runtime != httpapi.ModelSourceRuntimePi {
		t.Fatalf("non-subscription status modified: got %q", got.Runtime)
	}
}

func TestModelSourceAppliedMatchesRequestVerifiesSubscriptionRuntime(t *testing.T) {
	t.Parallel()
	claude := httpapi.ModelSourceRuntimeClaude
	codex := httpapi.ModelSourceRuntimeCodex
	antigravity := httpapi.ModelSourceRuntimeAntigravity
	pi := httpapi.ModelSourceRuntimePi

	cases := []struct {
		name    string
		request httpapi.ModelSourceSwitchRequest
		status  httpapi.ModelSourceStatus
		want    bool
	}{
		{
			name:    "subscription matching runtime",
			request: httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &codex},
			status:  httpapi.ModelSourceStatus{Mode: httpapi.ModelSourceModeSubscription, Runtime: codex},
			want:    true,
		},
		{
			name:    "subscription matching BYOR runtime",
			request: httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &antigravity},
			status:  httpapi.ModelSourceStatus{Mode: httpapi.ModelSourceModeSubscription, Runtime: antigravity},
			want:    true,
		},
		{
			name:    "subscription mismatched runtime",
			request: httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &codex},
			status:  httpapi.ModelSourceStatus{Mode: httpapi.ModelSourceModeSubscription, Runtime: claude},
			want:    false,
		},
		{
			name:    "mode mismatch",
			request: httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude},
			status:  httpapi.ModelSourceStatus{Mode: httpapi.ModelSourceModeLocal, Runtime: pi},
			want:    false,
		},
		{
			name:    "direct-Pi BYOK remapped runtime matches",
			request: httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &claude},
			status:  httpapi.ModelSourceStatus{Mode: httpapi.ModelSourceModeByok, Runtime: pi},
			want:    true,
		},
	}
	for _, tc := range cases {
		if got := modelSourceAppliedMatchesRequest(tc.request, tc.status); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestAcquireModelSourceSwitchLockSerializesSameComputerAndCleansUp(t *testing.T) {
	t.Parallel()
	a := &App{}

	release1, err := a.acquireModelSourceSwitchLock(t.Context(), "comp-1")
	if err != nil {
		t.Fatalf("first acquire: %v", err)
	}

	// A different Computer acquires without waiting.
	releaseOther, err := a.acquireModelSourceSwitchLock(t.Context(), "comp-2")
	if err != nil {
		t.Fatalf("other computer acquire: %v", err)
	}
	releaseOther()

	// A second caller for the same Computer waits until release1 runs.
	secondAcquired := make(chan func(), 1)
	secondErr := make(chan error, 1)
	go func() {
		release, acquireErr := a.acquireModelSourceSwitchLock(t.Context(), "comp-1")
		if acquireErr != nil {
			secondErr <- acquireErr
			return
		}
		secondAcquired <- release
	}()

	// A canceled third caller returns deadline exceeded without leaking a lock
	// reference.
	waitCtx, cancelWait := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancelWait()
	if _, err := a.acquireModelSourceSwitchLock(waitCtx, "comp-1"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected deadline exceeded while locked, got %v", err)
	}

	select {
	case <-secondAcquired:
		t.Fatal("second caller acquired lock before first released")
	default:
	}

	// Double release is safe and wakes the second caller.
	release1()
	release1()

	var release2 func()
	select {
	case err := <-secondErr:
		t.Fatalf("second acquire failed: %v", err)
	case release2 = <-secondAcquired:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for second caller to acquire lock")
	}
	release2()

	a.modelSourceSwitchMu.Lock()
	remaining := len(a.modelSourceSwitchLocks)
	a.modelSourceSwitchMu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected lock map to clean up after releases, got %d entries", remaining)
	}
}

func TestValidModelSourceSwitchBulkModelEffortScopeAndBusyPolicy(t *testing.T) {
	t.Parallel()
	antigravity := httpapi.ModelSourceRuntimeAntigravity
	pi := httpapi.ModelSourceRuntimePi
	model := "gemini-4-neon"
	effort := "xhigh"
	deferPolicy := httpapi.ModelSourceOnBusyDefer
	skipPolicy := httpapi.ModelSourceOnBusySkip
	terminatePolicy := httpapi.ModelSourceOnBusyTerminate
	scopeAll := httpapi.ModelSourceAgentScopeAll
	scopeFollow := httpapi.ModelSourceAgentScopeFollowDefault
	scopeSelected := httpapi.ModelSourceAgentScopeSelected
	agentIDs := []string{"actor_1", "actor_2"}
	emptyIDs := []string{}
	forceTrue := true

	cases := []struct {
		name    string
		request httpapi.ModelSourceSwitchRequest
		valid   bool
	}{
		{
			name: "subscription antigravity with model effort defer",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:            httpapi.ModelSourceModeSubscription,
				Runtime:         &antigravity,
				Model:           &model,
				ReasoningEffort: &effort,
				OnBusy:          &deferPolicy,
			},
			valid: true,
		},
		{
			name: "subscription with skip and follow_default",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:       httpapi.ModelSourceModeSubscription,
				Runtime:    &antigravity,
				AgentScope: &scopeFollow,
				OnBusy:     &skipPolicy,
			},
			valid: true,
		},
		{
			name: "subscription with selected agent_ids",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:       httpapi.ModelSourceModeSubscription,
				Runtime:    &antigravity,
				AgentScope: &scopeSelected,
				AgentIds:   &agentIDs,
				OnBusy:     &deferPolicy,
			},
			valid: true,
		},
		{
			name: "selected scope without agent_ids rejected",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:       httpapi.ModelSourceModeSubscription,
				Runtime:    &antigravity,
				AgentScope: &scopeSelected,
			},
			valid: false,
		},
		{
			name: "all scope with agent_ids rejected",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:       httpapi.ModelSourceModeSubscription,
				Runtime:    &antigravity,
				AgentScope: &scopeAll,
				AgentIds:   &agentIDs,
			},
			valid: false,
		},
		{
			name: "empty agent_ids rejected",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:       httpapi.ModelSourceModeSubscription,
				Runtime:    &antigravity,
				AgentScope: &scopeSelected,
				AgentIds:   &emptyIDs,
			},
			valid: false,
		},
		{
			name: "force_terminate conflicts with defer",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:           httpapi.ModelSourceModeSubscription,
				Runtime:        &antigravity,
				ForceTerminate: &forceTrue,
				OnBusy:         &deferPolicy,
			},
			valid: false,
		},
		{
			name: "force_terminate compatible with terminate",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:           httpapi.ModelSourceModeSubscription,
				Runtime:        &antigravity,
				ForceTerminate: &forceTrue,
				OnBusy:         &terminatePolicy,
			},
			valid: true,
		},
		{
			name: "model rejected on local mode",
			request: httpapi.ModelSourceSwitchRequest{
				Mode:    httpapi.ModelSourceModeLocal,
				Runtime: &pi,
				Model:   &model,
			},
			valid: false,
		},
	}

	for _, tc := range cases {
		if got := validModelSourceSwitch(tc.request); got != tc.valid {
			t.Errorf("%s: valid=%v, want %v", tc.name, got, tc.valid)
		}
	}
}

func TestHydrateSubscriptionStatusFromAgentsPreservesNonDefaultModelAndEffort(t *testing.T) {
	t.Parallel()
	highEffort := "high"
	status := httpapi.ModelSourceStatus{
		Mode:         httpapi.ModelSourceModeSubscription,
		Runtime:      httpapi.ModelSourceRuntimeClaude,
		RuntimeModel: "claude-sonnet-4-6",
	}
	agents := []httpapi.ModelSourceComputerAgent{
		{
			ActorId:         "actor_1",
			AgentId:         "agent_1",
			Name:            "Another Me",
			AgentType:       httpapi.ModelSourceComputerAgentTypeAnotherme,
			Runtime:         httpapi.ModelSourceRuntimeClaude,
			Model:           "claude-opus-4-6",
			ReasoningEffort: &highEffort,
		},
		{
			ActorId:   "actor_2",
			AgentId:   "agent_2",
			Name:      "Specialist",
			AgentType: httpapi.ModelSourceComputerAgentTypeGeneral,
			Runtime:   httpapi.ModelSourceRuntimeCodex,
			Model:     "gpt-5.3-codex",
		},
	}

	got := hydrateSubscriptionStatusFromAgents(status, agents)
	if got.RuntimeModel != "claude-opus-4-6" {
		t.Fatalf("RuntimeModel = %q, want %q", got.RuntimeModel, "claude-opus-4-6")
	}
	if got.ReasoningEffort == nil || *got.ReasoningEffort != "high" {
		t.Fatalf("ReasoningEffort = %v, want %q", got.ReasoningEffort, "high")
	}

	// Non-subscription modes must not be rewritten from agents.
	byok := httpapi.ModelSourceStatus{
		Mode:         httpapi.ModelSourceModeByok,
		Runtime:      httpapi.ModelSourceRuntimePi,
		RuntimeModel: "localmodels-byok",
	}
	if unchanged := hydrateSubscriptionStatusFromAgents(byok, agents); unchanged.RuntimeModel != "localmodels-byok" {
		t.Fatalf("byok RuntimeModel = %q, want unchanged", unchanged.RuntimeModel)
	}
}

func TestValidModelSourceSwitchEnforcesReasoningEffortCharsetAcrossAllModes(t *testing.T) {
	t.Parallel()
	claude := httpapi.ModelSourceRuntimeClaude
	pi := httpapi.ModelSourceRuntimePi
	localModel := "qwen3-4b:Q4_K_M"
	byok := &httpapi.ByokInput{
		BaseUrl: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions",
		Protocol: httpapi.ByokProtocolOpenaiChat, ModelId: "gpt-4.1-mini",
	}

	validEffort := "high"
	for _, tc := range []struct {
		name string
		req  httpapi.ModelSourceSwitchRequest
	}{
		{"byok valid effort", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &pi, Byok: byok, ReasoningEffort: &validEffort}},
		{"local valid effort", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, LocalModelId: &localModel, ReasoningEffort: &validEffort}},
		{"subscription valid effort", httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude, ReasoningEffort: &validEffort}},
	} {
		if !validModelSourceSwitch(tc.req) {
			t.Errorf("%s: expected valid=true", tc.name)
		}
	}

	for _, bad := range []string{"high\n", "low\r\ninjected", "-leading-dash", "bad!@#$", "more_than_twenty_chars_long"} {
		badCopy := bad
		for _, tc := range []struct {
			name string
			req  httpapi.ModelSourceSwitchRequest
		}{
			{"byok " + bad, httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeByok, Runtime: &pi, Byok: byok, ReasoningEffort: &badCopy}},
			{"local " + bad, httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeLocal, LocalModelId: &localModel, ReasoningEffort: &badCopy}},
			{"subscription " + bad, httpapi.ModelSourceSwitchRequest{Mode: httpapi.ModelSourceModeSubscription, Runtime: &claude, ReasoningEffort: &badCopy}},
		} {
			if validModelSourceSwitch(tc.req) {
				t.Errorf("%s: expected valid=false for invalid reasoning_effort %q", tc.name, bad)
			}
		}
	}
}

func TestResolvePostApplySubscriptionTargetPreservesPreValidatedModel(t *testing.T) {
	t.Parallel()
	diagnostics := json.RawMessage(`[
		{
			"type":"antigravity","status":"ready","protocol":"acp","checked_at":"2026-12-08T00:00:00Z",
			"models":[
				{"id":"gemini-4-neon","label":"Gemini 4 Neon","allowed_reasoning_effort":["low","medium","high","xhigh"],"default_reasoning_effort":"medium","is_default":true},
				{"id":"gemini-flash-plain","label":"Gemini Flash Plain","allowed_reasoning_effort":[]}
			]
		}
	]`)
	xhigh := "xhigh"

	// When requestedModel is omitted, pre-apply validated "gemini-4-neon" (which supports xhigh),
	// and host Apply returned fallback "gemini-flash-plain" (no xhigh), preserve "gemini-4-neon".
	model, effort, err := resolvePostApplySubscriptionTarget(
		diagnostics, diagnostics, "antigravity", "", "gemini-flash-plain", "gemini-4-neon", &xhigh,
	)
	if err != nil {
		t.Fatalf("resolvePostApplySubscriptionTarget unexpected error: %v", err)
	}
	if model != "gemini-4-neon" || effort != "xhigh" {
		t.Fatalf("got (%q, %q), want (gemini-4-neon, xhigh)", model, effort)
	}

	// Explicit incompatible model must still be rejected.
	if _, _, err := resolvePostApplySubscriptionTarget(
		diagnostics, diagnostics, "antigravity", "gemini-flash-plain", "gemini-flash-plain", "gemini-4-neon", &xhigh,
	); err == nil {
		t.Fatal("expected error when caller explicitly requested model without reasoning_effort support")
	}
}

func TestSubscriptionRuntimeReadyOnComputer(t *testing.T) {
	t.Parallel()
	diag := json.RawMessage(`[
		{"type":"codex","status":"ready"},
		{"type":"claude","status":"not_installed"}
	]`)
	if ready, known := subscriptionRuntimeReadyOnComputer(diag, nil, "codex"); !known || !ready {
		t.Fatalf("codex = (%v, %v), want (true, true)", ready, known)
	}
	if ready, known := subscriptionRuntimeReadyOnComputer(diag, nil, "claude"); !known || ready {
		t.Fatalf("claude = (%v, %v), want (false, true)", ready, known)
	}
	if ready, known := subscriptionRuntimeReadyOnComputer(diag, nil, "gemini"); !known || ready {
		t.Fatalf("missing gemini = (%v, %v), want (false, true)", ready, known)
	}
	inv := json.RawMessage(`["antigravity","pi"]`)
	if ready, known := subscriptionRuntimeReadyOnComputer(nil, inv, "antigravity"); !known || !ready {
		t.Fatalf("inventory antigravity = (%v, %v), want (true, true)", ready, known)
	}
	if ready, known := subscriptionRuntimeReadyOnComputer(nil, inv, "claude"); !known || ready {
		t.Fatalf("inventory claude = (%v, %v), want (false, true)", ready, known)
	}
	if ready, known := subscriptionRuntimeReadyOnComputer(nil, nil, "claude"); known || ready {
		t.Fatalf("empty inventory = (%v, %v), want (false, false)", ready, known)
	}
}

func TestModelSourceRejectsCloudSelectorForPrivateServer(t *testing.T) {
	req := httpapi.ModelSourceSwitchRequest{Mode: "byok", SelfHosted: &httpapi.ByokInput{ModelId: "org/private"}}
	status := nodeservicesinternal.ModelSourceStatus{Mode: "byok", Runtime: "pi", RuntimeModel: "localmodels-byok/org/private", SelfHosted: &nodeservicesinternal.SelfHostedStatus{Active: true, Endpoint: nodeservicesinternal.ByokSummary{ModelId: new("org/private")}}}
	if matchesHostedSelection(req, status) {
		t.Fatal("accepted cloud provider with the same model ID")
	}
	status.RuntimeModel = "localmodels-byok-studio/org/private"
	if !matchesHostedSelection(req, status) {
		t.Fatal("refused private model")
	}
	status.RuntimeModel = "localmodels-byok-studio/other"
	if matchesHostedSelection(req, status) {
		t.Fatal("accepted a different model")
	}
}

func TestValidModelSourceSwitchQualifiedSelectorLengthBoundaries(t *testing.T) {
	t.Parallel()
	pi := httpapi.ModelSourceRuntimePi
	mkInput := func(modelID string) *httpapi.ByokInput {
		return &httpapi.ByokInput{
			BaseUrl:  "http://192.168.1.20:8000",
			Path:     "/v1",
			Endpoint: "/chat/completions",
			Protocol: httpapi.ByokProtocolOpenaiChat,
			ModelId:  modelID,
		}
	}

	// Self-hosted standard ("localmodels-byok-<24hex>/", 42 chars): 78 passes (120), 79 fails (121).
	if !validModelSourceSwitch(httpapi.ModelSourceSwitchRequest{
		Mode:       httpapi.ModelSourceModeByok,
		Runtime:    &pi,
		SelfHosted: mkInput(strings.Repeat("a", 78)),
	}) {
		t.Fatal("expected 78-char self-hosted model_id (120-char qualified selector) to be valid")
	}
	if validModelSourceSwitch(httpapi.ModelSourceSwitchRequest{
		Mode:       httpapi.ModelSourceModeByok,
		Runtime:    &pi,
		SelfHosted: mkInput(strings.Repeat("a", 79)),
	}) {
		t.Fatal("expected 79-char self-hosted model_id (121-char qualified selector) to be rejected before Computer apply")
	}

	// Self-hosted remote Kit ("localmodels-lib-remote.<24hex>/", 48 chars): 72 passes (120), 73 fails (121).
	if !validModelSourceSwitch(httpapi.ModelSourceSwitchRequest{
		Mode:       httpapi.ModelSourceModeLocal,
		Runtime:    &pi,
		SelfHosted: mkInput(strings.Repeat("k", 72)),
	}) {
		t.Fatal("expected 72-char remote Kit model_id (120-char qualified selector) to be valid")
	}
	if validModelSourceSwitch(httpapi.ModelSourceSwitchRequest{
		Mode:       httpapi.ModelSourceModeLocal,
		Runtime:    &pi,
		SelfHosted: mkInput(strings.Repeat("k", 73)),
	}) {
		t.Fatal("expected 73-char remote Kit model_id (121-char qualified selector) to be rejected before Computer apply")
	}

	// Ordinary BYOK ("localmodels-byok/", 17 chars): 103 passes (120), 104 fails (121).
	if !validModelSourceSwitch(httpapi.ModelSourceSwitchRequest{
		Mode:    httpapi.ModelSourceModeByok,
		Runtime: &pi,
		Byok:    mkInput(strings.Repeat("b", 103)),
	}) {
		t.Fatal("expected 103-char BYOK model_id (120-char qualified selector) to be valid")
	}
	if validModelSourceSwitch(httpapi.ModelSourceSwitchRequest{
		Mode:    httpapi.ModelSourceModeByok,
		Runtime: &pi,
		Byok:    mkInput(strings.Repeat("b", 104)),
	}) {
		t.Fatal("expected 104-char BYOK model_id (121-char qualified selector) to be rejected before Computer apply")
	}
}
