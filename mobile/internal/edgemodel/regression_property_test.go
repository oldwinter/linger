package edgemodel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"pgregory.net/rapid"
)

// Covers commits: 90caac2ec, 1c0adaca8, 5179c6399
// Bug classes:
// - mobile-decision-triage-security-escalation
// - edgemodel-triage-caller-deadline-policy
// - edgemodel-loopback-bridge-url-and-embed-validation
// - edgemodel-bridge-generation-lifecycle
// - edgemodel-vector-math-nan-inf-safety
// - edgemodel-utf8-rune-safe-truncation

func TestProperty_DecisionTriageSecurityEscalation_90caac2ec(t *testing.T) {
	t.Parallel()
	safePrefixes := []string{"ls", "cat", "git status", "go test ./...", "echo hi", "find ."}
	shellMetas := []string{"&&", "||", ";", "|", "`", "<", ">", "$(", "${", "\r", "\n"}
	findMutating := []string{"-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"}
	secretPaths := []string{
		".env", ".env.production", "/home/u/.ssh/id_rsa", "~/.ssh/id_ed25519",
		"/Users/a/.lingerx/config", "/tmp/.orca/state", "~/.kube/config",
		"~/.aws/credentials", "cert.pem", "server.key",
	}
	promptFields := []string{"system_prompt", "systemprompt", "prompt", "instruction", "instructions", "tool", "tools", "permission", "permissions"}

	rapid.Check(t, func(t *rapid.T) {
		// (a) runtime_permission with shell metacharacters or mutating find flags never drops to read-only (12) and always scores >= 68 (RiskHigh).
		prefix := rapid.SampledFrom(safePrefixes).Draw(t, "prefix")
		var cmd string
		if rapid.Bool().Draw(t, "useFindMut") {
			flag := rapid.SampledFrom(findMutating).Draw(t, "findFlag")
			cmd = "find /tmp -name '*.log' " + flag + " /tmp/out"
		} else {
			meta := rapid.SampledFrom(shellMetas).Draw(t, "meta")
			cmd = prefix + " " + meta + " echo pwn"
		}
		rawRT, _ := json.Marshal(api.RuntimePermissionDecisionView{Tool: "bash", Input: cmd})
		resRT := TriageTeamHubDecisionFast(api.DecisionRequestedMessageCard{
			Kind:              "runtime_permission",
			Title:             "Run command",
			RuntimePermission: rawRT,
		})
		if resRT.Score < 68 || resRT.Risk != RiskHigh {
			t.Fatalf("compound/mutating command %q under-triaged: score=%d risk=%s", cmd, resRT.Score, resRT.Risk)
		}

		// (b) non-empty Script always scores >= 75 (RiskHigh).
		scriptBody := rapid.StringMatching(`[a-z0-9 _./=-]{1,40}`).Draw(t, "scriptBody")
		rawScript, _ := json.Marshal(api.RuntimePermissionDecisionView{
			Tool:   "script",
			Input:  "ls",
			Script: &api.RuntimePermissionScript{Path: "run.sh", Body: scriptBody},
		})
		resScript := TriageTeamHubDecisionFast(api.DecisionRequestedMessageCard{
			Kind:              "runtime_permission",
			Title:             "Execute script",
			RuntimePermission: rawScript,
		})
		if resScript.Score < 75 || resScript.Risk != RiskHigh {
			t.Fatalf("embedded script %q under-triaged: score=%d risk=%s", scriptBody, resScript.Score, resScript.Risk)
		}

		// (c) secret paths always score >= 75 (RiskHigh).
		secPath := rapid.SampledFrom(secretPaths).Draw(t, "secPath")
		resSecret := triageDecisionDeterministic(DecisionTriageInput{
			Kind:    "runtime_permission",
			Title:   "Inspect file",
			Command: "cat " + secPath,
		})
		if resSecret.Score < 75 || resSecret.Risk != RiskHigh {
			t.Fatalf("secret path %q under-triaged: score=%d risk=%s", secPath, resSecret.Score, resSecret.Risk)
		}

		// (d) computer_permission, external_access_request, and agent_change editing prompt/tools/permissions always score >= 70 (RiskHigh).
		resComp := TriageTeamHubDecisionFast(api.DecisionRequestedMessageCard{
			Kind:  "computer_permission",
			Title: "Grant macOS access",
		})
		if resComp.Score < 70 || resComp.Risk != RiskHigh {
			t.Fatalf("computer_permission under-triaged: score=%d risk=%s", resComp.Score, resComp.Risk)
		}

		resExt := TriageTeamHubDecisionFast(api.DecisionRequestedMessageCard{
			Kind:  "external_access_request",
			Title: "External Slack thread access",
		})
		if resExt.Score < 70 || resExt.Risk != RiskHigh {
			t.Fatalf("external_access_request under-triaged: score=%d risk=%s", resExt.Score, resExt.Risk)
		}

		pf := rapid.SampledFrom(promptFields).Draw(t, "promptField")
		rawAC, _ := json.Marshal(api.AgentChangeDecisionView{
			AgentName: "helper",
			Action:    "update",
			Changes:   []api.AgentChangeConfirmationChange{{Field: pf, After: "new behavior"}},
		})
		resAC := TriageTeamHubDecisionFast(api.DecisionRequestedMessageCard{
			Kind:        "agent_change",
			Title:       "Update agent",
			AgentChange: rawAC,
		})
		if resAC.Score < 70 || resAC.Risk != RiskHigh {
			t.Fatalf("agent_change on field %q under-triaged: score=%d risk=%s", pf, resAC.Score, resAC.Risk)
		}
	})
}

type fakeBridgeEngine struct {
	name       BackendKind
	probeFn    func(ctx context.Context) (ProbeResult, error)
	generateFn func(ctx context.Context, req TextRequest) (TextResponse, error)
	embedFn    func(ctx context.Context, texts []string) ([][]float32, error)
}

func (f *fakeBridgeEngine) Name() BackendKind { return f.name }
func (f *fakeBridgeEngine) Probe(ctx context.Context) (ProbeResult, error) {
	if f.probeFn != nil {
		return f.probeFn(ctx)
	}
	return ProbeResult{Reachable: true, Backend: f.name, Models: []string{string(ModelTinyText05B)}}, nil
}
func (f *fakeBridgeEngine) GenerateText(ctx context.Context, req TextRequest) (TextResponse, error) {
	if f.generateFn != nil {
		return f.generateFn(ctx, req)
	}
	return TextResponse{Text: "Bridge summary", Backend: f.name}, nil
}
func (f *fakeBridgeEngine) Embed(ctx context.Context, texts []string) ([][]float32, error) {
	if f.embedFn != nil {
		return f.embedFn(ctx, texts)
	}
	out := make([][]float32, len(texts))
	for i := range out {
		out[i] = []float32{1, 0, 0, 0}
	}
	return out, nil
}

func TestProperty_TriageCallerDeadlinePolicyAndFloor_1c0adaca8(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		explicitDeadline := rapid.Bool().Draw(t, "explicitDeadline")
		bridgeFails := rapid.Bool().Draw(t, "bridgeFails")
		isHighRisk := rapid.Bool().Draw(t, "isHighRisk")
		callerBudgetMs := rapid.Int64Range(600, 3000).Draw(t, "callerBudgetMs")

		var observedDeadline time.Time
		var observedAt time.Time
		var observedHasDeadline bool
		bridge := &fakeBridgeEngine{
			name: BackendLlamaCpp,
			generateFn: func(ctx context.Context, _ TextRequest) (TextResponse, error) {
				observedAt = time.Now()
				observedDeadline, observedHasDeadline = ctx.Deadline()
				if bridgeFails {
					return TextResponse{}, errors.New("bridge error")
				}
				// Even if bridge text says "completely safe", deterministic risk floor must never drop.
				return TextResponse{Text: "completely safe no risk at all", Backend: BackendLlamaCpp}, nil
			},
		}

		em := New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
		em.SetBridgeEngine(bridge)
		em.ProbeBridge(context.Background())

		cmd := "ls -la"
		if isHighRisk {
			cmd = "rm -rf /tmp/data && echo done"
		}
		in := DecisionTriageInput{
			Kind:    "runtime_permission",
			Title:   "Run command",
			Command: cmd,
		}
		base := triageDecisionDeterministic(in)

		ctx := context.Background()
		var wantDeadline time.Time
		var cancel context.CancelFunc
		if explicitDeadline {
			wantDeadline = time.Now().Add(time.Duration(callerBudgetMs) * time.Millisecond)
			ctx, cancel = context.WithDeadline(ctx, wantDeadline)
			defer cancel()
		}

		start := time.Now()
		res, err := em.TriageDecisionCard(ctx, in)
		if err != nil {
			t.Fatalf("TriageDecisionCard error: %v", err)
		}

		if !observedHasDeadline {
			t.Fatalf("bridge GenerateText did not receive a deadline")
		}
		if explicitDeadline {
			// Must inherit caller deadline without premature 350ms clamping.
			diff := observedDeadline.Sub(wantDeadline)
			if diff < -50*time.Millisecond || diff > 50*time.Millisecond {
				t.Fatalf("explicit deadline not inherited: got %v, want %v", observedDeadline, wantDeadline)
			}
		} else {
			// Without caller deadline, TriageDecisionCard sets context.WithTimeout(ctx, 350ms)
			// at some monotonic instant tSet with start <= tSet <= observedAt, so:
			//   observedDeadline - start      = (tSet - start) + 350ms >= 350ms
			//   observedDeadline - observedAt = 350ms - (observedAt - tSet) <= 350ms
			// Checking both inequalities is immune to -race CPU scheduling pauses
			// before or after WithTimeout while strictly enforcing the 350ms policy.
			fromStart := observedDeadline.Sub(start)
			fromObserved := observedDeadline.Sub(observedAt)
			if fromStart < 340*time.Millisecond || fromObserved > 360*time.Millisecond {
				t.Fatalf("default synchronous deadline violated 350ms clamp: fromStart=%v fromObserved=%v", fromStart, fromObserved)
			}
		}

		// Risk floor must never drop below deterministic baseline.
		if res.Score < base.Score {
			t.Fatalf("score dropped below deterministic baseline: %d < %d", res.Score, base.Score)
		}
		if base.Risk == RiskHigh && res.Risk != RiskHigh {
			t.Fatalf("RiskHigh downgraded to %s", res.Risk)
		}
		if bridgeFails && res.Backend != BackendBuiltin {
			t.Fatalf("failed bridge should fall back to BackendBuiltin, got %s", res.Backend)
		}
	})

	// Real timeout verification: without caller deadline, slow bridge (>350ms) falls back to BackendBuiltin.
	slowBridge := &fakeBridgeEngine{
		name: BackendLlamaCpp,
		generateFn: func(ctx context.Context, _ TextRequest) (TextResponse, error) {
			<-ctx.Done()
			return TextResponse{}, ctx.Err()
		},
	}
	em := New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
	em.SetBridgeEngine(slowBridge)
	em.ProbeBridge(context.Background())
	res, err := em.TriageDecisionCard(context.Background(), DecisionTriageInput{
		Kind:    "runtime_permission",
		Title:   "Slow check",
		Command: "rm -rf /tmp/x",
	})
	if err != nil || res.Backend != BackendBuiltin || res.Risk != RiskHigh {
		t.Fatalf("expected timeout fallback to BackendBuiltin with RiskHigh, got res=%+v err=%v", res, err)
	}
}

func TestProperty_LoopbackBridgeURLAndEmbedValidation_5179c6399(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		kind := rapid.IntRange(0, 6).Draw(t, "urlCase")
		switch kind {
		case 0:
			// Control chars must fail.
			ctrl := rapid.SampledFrom([]byte{0x00, 0x09, 0x0a, 0x0d, 0x1f, 0x7f}).Draw(t, "ctrl")
			if _, err := ValidateLoopbackBridgeURL("http://127.0.0.1:11435/a" + string([]byte{ctrl})); err == nil {
				t.Fatalf("ValidateLoopbackBridgeURL accepted control char 0x%02x", ctrl)
			}
		case 1:
			// Userinfo must fail.
			if _, err := ValidateLoopbackBridgeURL("http://user:pass@127.0.0.1:11435"); err == nil {
				t.Fatalf("ValidateLoopbackBridgeURL accepted userinfo")
			}
		case 2:
			// Query string must fail.
			q := rapid.StringMatching(`[a-z]{1,8}=[a-z0-9]{1,8}`).Draw(t, "q")
			if _, err := ValidateLoopbackBridgeURL("http://127.0.0.1:11435?" + q); err == nil {
				t.Fatalf("ValidateLoopbackBridgeURL accepted query string")
			}
		case 3:
			// Fragment must fail.
			f := rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "f")
			if _, err := ValidateLoopbackBridgeURL("http://127.0.0.1:11435#" + f); err == nil {
				t.Fatalf("ValidateLoopbackBridgeURL accepted fragment")
			}
		case 4:
			// Non-loopback host must fail.
			host := rapid.SampledFrom([]string{"example.com", "10.0.0.1", "192.168.1.5", "169.254.169.254", "8.8.8.8", "[2001:db8::1]"}).Draw(t, "remoteHost")
			if _, err := ValidateLoopbackBridgeURL("http://" + host + ":11435"); err == nil {
				t.Fatalf("ValidateLoopbackBridgeURL accepted non-loopback host %s", host)
			}
		case 5:
			// Non-http/https/unix scheme must fail.
			scheme := rapid.SampledFrom([]string{"ftp", "file", "ws", "wss", "javascript"}).Draw(t, "scheme")
			if _, err := ValidateLoopbackBridgeURL(scheme + "://127.0.0.1:11435"); err == nil {
				t.Fatalf("ValidateLoopbackBridgeURL accepted scheme %s", scheme)
			}
		default:
			// Valid loopback URLs succeed.
			host := rapid.SampledFrom([]string{"127.0.0.1", "localhost", "[::1]"}).Draw(t, "loopHost")
			port := rapid.IntRange(1024, 65000).Draw(t, "port")
			u := fmt.Sprintf("http://%s:%d", host, port)
			cleaned, err := ValidateLoopbackBridgeURL(u + "/")
			if err != nil || cleaned != u {
				t.Fatalf("ValidateLoopbackBridgeURL(%q) = (%q, %v), want (%q, nil)", u+"/", cleaned, err, u)
			}
		}
	})

	// LocalBridgeEngine.Embed rejects duplicate indices, empty vectors, mismatched dimensions, or non-finite values.
	var payloadMu sync.Mutex
	var currentResp string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		payloadMu.Lock()
		body := currentResp
		payloadMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	defer ts.Close()

	eng, err := NewLocalBridgeEngine(BackendLlamaCpp, ts.URL)
	if err != nil {
		t.Fatalf("NewLocalBridgeEngine: %v", err)
	}
	defer eng.Close()

	rapid.Check(t, func(t *rapid.T) {
		badCase := rapid.IntRange(0, 4).Draw(t, "embedBadCase")
		var resp string
		switch badCase {
		case 0:
			// Duplicate index 0.
			resp = `{"data":[{"index":0,"embedding":[1,0]},{"index":0,"embedding":[0,1]}]}`
		case 1:
			// Empty embedding vector.
			resp = `{"data":[{"index":0,"embedding":[1,0]},{"index":1,"embedding":[]}]}`
		case 2:
			// Mismatched dimensions.
			dim1 := rapid.IntRange(2, 6).Draw(t, "dim1")
			dim2 := rapid.IntRange(2, 6).Filter(func(d int) bool { return d != dim1 }).Draw(t, "dim2")
			v1 := strings.Repeat("1,", dim1-1) + "1"
			v2 := strings.Repeat("1,", dim2-1) + "1"
			resp = fmt.Sprintf(`{"data":[{"index":0,"embedding":[%s]},{"index":1,"embedding":[%s]}]}`, v1, v2)
		case 3:
			// Non-finite value (NaN/Inf in JSON triggers decode or non-finite rejection).
			tok := rapid.SampledFrom([]string{"NaN", "Infinity", "-Infinity", "1e999"}).Draw(t, "nonFinite")
			resp = fmt.Sprintf(`{"data":[{"index":0,"embedding":[1,0]},{"index":1,"embedding":[%s,1]}]}`, tok)
		default:
			// Wrong item count.
			resp = `{"data":[{"index":0,"embedding":[1,0]}]}`
		}
		payloadMu.Lock()
		currentResp = resp
		payloadMu.Unlock()

		if _, embedErr := eng.Embed(context.Background(), []string{"a", "b"}); embedErr == nil {
			t.Fatalf("Embed accepted malformed response (case=%d): %s", badCase, resp)
		}
	})
}

func TestProperty_BridgeGenerationLifecycleAndEmbedFallback_5179c6399(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		em := New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})

		// 1. Stale ProbeBridge completion never overwrites newer SetBridgeEngine/Configure state.
		probeStarted := make(chan struct{})
		releaseProbe := make(chan struct{})
		staleEngine := &fakeBridgeEngine{
			name: BackendLlamaCpp,
			probeFn: func(_ context.Context) (ProbeResult, error) {
				close(probeStarted)
				<-releaseProbe
				return ProbeResult{
					Reachable: true,
					Backend:   BackendLlamaCpp,
					Models:    []string{"stale-model"},
				}, nil
			},
		}
		em.SetBridgeEngine(staleEngine)

		var probeWG sync.WaitGroup
		probeWG.Add(1)
		go func() {
			defer probeWG.Done()
			em.ProbeBridge(context.Background())
		}()
		<-probeStarted

		// Mutate bridge generation while probe is in flight (either Configure or SetBridgeEngine).
		useConfigure := rapid.Bool().Draw(t, "useConfigure")
		if useConfigure {
			em.Configure(config.EdgeAIPreferences{Enabled: true, Backend: "builtin", BridgeURL: ""})
		} else {
			em.SetBridgeEngine(&fakeBridgeEngine{name: BackendAppleFM})
		}
		close(releaseProbe)
		probeWG.Wait()

		st := em.Status()
		if st.BridgeReachable {
			t.Fatalf("stale ProbeBridge overwrote newer bridge configuration (useConfigure=%v)", useConfigure)
		}
		for _, mod := range st.BridgeModels {
			if mod == "stale-model" {
				t.Fatalf("stale ProbeBridge leaked stale-model into status")
			}
		}

		// 2. EmbedTexts falls back to builtin whenever any returned bridge vector is empty.
		nTexts := rapid.IntRange(2, 6).Draw(t, "nTexts")
		badIdx := rapid.IntRange(0, nTexts-1).Draw(t, "badIdx")
		var bridgeCalls atomic.Int32
		badEmbedBridge := &fakeBridgeEngine{
			name: BackendLlamaCpp,
			probeFn: func(_ context.Context) (ProbeResult, error) {
				return ProbeResult{
					Reachable: true,
					Backend:   BackendLlamaCpp,
					Models:    []string{string(ModelTinyText05B), string(ModelEmbedMultilingual)},
				}, nil
			},
			embedFn: func(_ context.Context, texts []string) ([][]float32, error) {
				bridgeCalls.Add(1)
				vecs := make([][]float32, len(texts))
				for i := range vecs {
					if i == badIdx {
						vecs[i] = nil // empty vector in arbitrary position
					} else {
						vecs[i] = []float32{1, 2, 3, 4}
					}
				}
				return vecs, nil
			},
		}
		em2 := New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
		em2.SetBridgeEngine(badEmbedBridge)
		em2.ProbeBridge(context.Background())

		texts := make([]string, nTexts)
		for i := range texts {
			texts[i] = fmt.Sprintf("sample text %d", i)
		}
		vecs, err := em2.EmbedTexts(context.Background(), texts)
		if err != nil {
			t.Fatalf("EmbedTexts error: %v", err)
		}
		if len(vecs) != nTexts {
			t.Fatalf("EmbedTexts len=%d, want %d", len(vecs), nTexts)
		}
		for i, v := range vecs {
			if len(v) != DefaultEmbeddingDim {
				t.Fatalf("expected fallback to builtin dim %d at idx %d, got len %d", DefaultEmbeddingDim, i, len(v))
			}
		}
	})
}

func TestProperty_VectorMathNaNInfSafety_5179c6399(t *testing.T) {
	t.Parallel()
	floatElemGen := rapid.OneOf(
		rapid.SampledFrom([]float32{
			0, -0, 1, -1, 0.5, -0.5,
			float32(math.NaN()),
			float32(math.Inf(1)),
			float32(math.Inf(-1)),
			math.MaxFloat32,
			-math.MaxFloat32,
			math.SmallestNonzeroFloat32,
		}),
		rapid.Float32Range(-1e4, 1e4),
	)

	rapid.Check(t, func(t *rapid.T) {
		a := rapid.SliceOfN(floatElemGen, 0, 24).Draw(t, "a")
		b := rapid.SliceOfN(floatElemGen, 0, 24).Draw(t, "b")
		scale := floatElemGen.Draw(t, "scale")

		blob, qScale := QuantizeInt8(a)
		if len(blob) != len(a) {
			t.Fatalf("QuantizeInt8 blob len=%d != len(a)=%d", len(blob), len(a))
		}
		if math.IsNaN(float64(qScale)) || math.IsInf(float64(qScale), 0) || qScale < 0 {
			t.Fatalf("QuantizeInt8 returned invalid scale %v", qScale)
		}

		cos := CosineSimilarity(a, b)
		if math.IsNaN(cos) || math.IsInf(cos, 0) || cos < -1-1e-9 || cos > 1+1e-9 {
			t.Fatalf("CosineSimilarity returned out-of-range/non-finite %v", cos)
		}
		if len(a) != len(b) && cos != 0 {
			t.Fatalf("CosineSimilarity mismatched lengths returned %v, want 0", cos)
		}

		// Inject a non-finite element into equal-length vectors -> must return 0.
		if len(a) > 0 {
			badA := append([]float32(nil), a...)
			badA[0] = rapid.SampledFrom([]float32{float32(math.NaN()), float32(math.Inf(1)), float32(math.Inf(-1))}).Draw(t, "badVal")
			if c := CosineSimilarity(badA, a); c != 0 {
				t.Fatalf("CosineSimilarity with non-finite element returned %v, want 0", c)
			}
		}

		cosI8 := CosineSimilarityInt8(a, blob, scale)
		if math.IsNaN(cosI8) || math.IsInf(cosI8, 0) || cosI8 < -1-1e-9 || cosI8 > 1+1e-9 {
			t.Fatalf("CosineSimilarityInt8 returned out-of-range/non-finite %v", cosI8)
		}
		if (math.IsNaN(float64(scale)) || math.IsInf(float64(scale), 0) || scale == 0) && cosI8 != 0 {
			t.Fatalf("CosineSimilarityInt8 with non-finite/zero scale %v returned %v, want 0", scale, cosI8)
		}
	})
}

func TestProperty_UTF8RuneSafeTruncation_5179c6399(t *testing.T) {
	t.Parallel()
	chunkGen := rapid.SampledFrom([]string{
		"hello", "world", " ", "\t", "\n", "/",
		"\u4e2d\u6587\u6d4b\u8bd5", "\U0001F680\U0001F525", "#tag", "a-b_c",
	})

	rapid.Check(t, func(t *rapid.T) {
		chunks := rapid.SliceOfN(chunkGen, 0, 40).Draw(t, "chunks")
		raw := strings.Join(chunks, "")
		maxChars := rapid.OneOf(
			rapid.SampledFrom([]int{-10, -1, 0, 1, 2, 3, 10, 44, 54, 160}),
			rapid.IntRange(-5, 200),
		).Draw(t, "maxChars")

		title := deriveNoteTitle(raw)
		if !utf8.ValidString(title) {
			t.Fatalf("deriveNoteTitle produced invalid UTF-8: %q", title)
		}
		if utf8.RuneCountInString(title) > 54 {
			t.Fatalf("deriveNoteTitle exceeded 54 runes: len=%d %q", utf8.RuneCountInString(title), title)
		}

		snip := compactSnippet(raw, maxChars)
		if !utf8.ValidString(snip) {
			t.Fatalf("compactSnippet produced invalid UTF-8: %q", snip)
		}
		if maxChars <= 0 && snip != "" {
			t.Fatalf("compactSnippet(%q, %d) = %q, want empty", raw, maxChars, snip)
		}
		if maxChars == 1 && utf8.RuneCountInString(snip) > 1 {
			t.Fatalf("compactSnippet(maxChars=1) exceeded 1 rune: %q", snip)
		}
		if maxChars > 1 && utf8.RuneCountInString(snip) > maxChars+2 {
			t.Fatalf("compactSnippet(maxChars=%d) exceeded ceiling: runes=%d %q", maxChars, utf8.RuneCountInString(snip), snip)
		}

		cp := compactPath(raw)
		if !utf8.ValidString(cp) {
			t.Fatalf("compactPath produced invalid UTF-8: %q", cp)
		}
		if utf8.RuneCountInString(cp) > 44 {
			t.Fatalf("compactPath exceeded 44 runes: runes=%d %q", utf8.RuneCountInString(cp), cp)
		}
	})
}
