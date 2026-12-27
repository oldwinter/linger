package edgemodel_test

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
)

type fixedTelemetry struct {
	tel edgemodel.DeviceTelemetry
}

func (f fixedTelemetry) ReadTelemetry() edgemodel.DeviceTelemetry {
	return f.tel
}

func TestCatalogAndGuardrails(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		MaxMemoryMB:       1024,
		MinBatteryPercent: 25,
		ThermalGuard:      "balanced",
	})

	st := em.Status()
	if !st.Enabled || st.ActiveBackend != edgemodel.BackendBuiltin {
		t.Fatalf("unexpected status: %+v", st)
	}
	if len(st.Models) != 4 {
		t.Fatalf("expected 4 curated edge models, got %d", len(st.Models))
	}
	wantIDs := map[edgemodel.ModelID]bool{
		edgemodel.ModelTinyText05B:       false,
		edgemodel.ModelEdgeChat15B:       false,
		edgemodel.ModelEmbedMultilingual: false,
		edgemodel.ModelASRWhisperTiny:    false,
	}
	for _, m := range st.Models {
		wantIDs[m.ID] = true
	}
	for id, seen := range wantIDs {
		if !seen {
			t.Fatalf("missing required catalog model %q", id)
		}
	}

	// Low battery blocks inference when unplugged, allowed when charging.
	em.SetTelemetryProvider(fixedTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    15,
		Charging:          false,
		AvailableMemoryMB: 2048,
		Thermal:           edgemodel.ThermalNominal,
	}})
	dec := em.EvaluateBudget(edgemodel.ModelTinyText05B)
	if dec.Allowed || dec.ReasonCode != "low_battery" {
		t.Fatalf("expected low_battery guardrail, got %+v", dec)
	}
	em.SetTelemetryProvider(fixedTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    15,
		Charging:          true,
		AvailableMemoryMB: 2048,
		Thermal:           edgemodel.ThermalNominal,
	}})
	if dec := em.EvaluateBudget(edgemodel.ModelTinyText05B); !dec.Allowed {
		t.Fatalf("expected charging device to pass battery guardrail, got %+v", dec)
	}

	// Thermal serious throttles in balanced mode.
	em.SetTelemetryProvider(fixedTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 2048,
		Thermal:           edgemodel.ThermalSerious,
	}})
	if dec := em.EvaluateBudget(edgemodel.ModelTinyText05B); dec.Allowed || dec.ReasonCode != "thermal_throttle" {
		t.Fatalf("expected thermal_throttle guardrail, got %+v", dec)
	}

	// Memory budget blocks 1.5B model when cap is 512MB.
	em.SetTelemetryProvider(fixedTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 4096,
		Thermal:           edgemodel.ThermalNominal,
	}})
	em.Configure(config.EdgeAIPreferences{Enabled: true, MaxMemoryMB: 512, MinBatteryPercent: 20, ThermalGuard: "balanced"})
	if dec := em.EvaluateBudget(edgemodel.ModelEdgeChat15B); dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" {
		t.Fatalf("expected memory_budget_exceeded for 1.5B under 512MB cap, got %+v", dec)
	}

	// Load / Unload lifecycle works on built-in mode.
	if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
		t.Fatalf("LoadModel: %v", err)
	}
	if err := em.UnloadModel(edgemodel.ModelTinyText05B); err != nil {
		t.Fatalf("UnloadModel: %v", err)
	}
}

func TestLoopbackBridgeSecurityProbeAndFallback(t *testing.T) {
	t.Parallel()
	// Reject non-loopback remote hosts so private on-device data never leaks.
	if _, err := edgemodel.ValidateLoopbackBridgeURL("https://evil.example.com:8080"); err == nil {
		t.Fatal("expected remote non-loopback bridge URL to be rejected")
	}
	if _, err := edgemodel.ValidateLoopbackBridgeURL("http://192.168.1.50:11435"); err == nil {
		t.Fatal("expected LAN IP bridge URL to be rejected")
	}
	if got, err := edgemodel.ValidateLoopbackBridgeURL("http://127.0.0.1:11435/"); err != nil || got != "http://127.0.0.1:11435" {
		t.Fatalf("expected loopback URL accepted, got (%q, %v)", got, err)
	}

	// Mock local llama.cpp / MLX-Swift loopback bridge server.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "mlx_swift",
				"data": []map[string]string{
					{"id": string(edgemodel.ModelTinyText05B)},
					{"id": string(edgemodel.ModelEmbedMultilingual)},
				},
			})
		case "/v1/chat/completions":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model": string(edgemodel.ModelTinyText05B),
				"choices": []map[string]any{
					{"message": map[string]string{"content": `{"title":"Release Prep","cleaned_text":"Prepare mobile rollout checklist.","tags":["release","mobile"],"todos":["Verify TLS pinning","Ship TestFlight build"]}`}},
				},
			})
		case "/v1/embeddings":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{"index": 0, "embedding": []float32{0.6, 0.8, 0.0, 0.0}},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:     true,
		Backend:     "auto",
		BridgeURL:   srv.URL,
		MaxMemoryMB: 2048,
	})
	st := em.ProbeBridge(context.Background())
	if !st.BridgeReachable || st.ActiveBackend != edgemodel.BackendMLXSwift {
		t.Fatalf("expected reachable mlx_swift bridge, got %+v", st)
	}

	note, err := em.StructurePocketNote(context.Background(), "um prepare mobile rollout")
	if err != nil {
		t.Fatalf("StructurePocketNote via bridge: %v", err)
	}
	if note.Backend != edgemodel.BackendMLXSwift || note.Title != "Release Prep" || len(note.Todos) != 2 {
		t.Fatalf("unexpected bridge structured note: %+v", note)
	}

	vec, err := em.EmbedText(context.Background(), "release checklist")
	if err != nil || len(vec) != 4 {
		t.Fatalf("expected bridge embedding len 4, got len=%d err=%v", len(vec), err)
	}

	// Shut down bridge -> automatic fallback to BuiltinEngine with zero error!
	srv.Close()
	fbNote, err := em.StructurePocketNote(context.Background(), "uh remember to rotate device token tomorrow")
	if err != nil {
		t.Fatalf("fallback StructurePocketNote: %v", err)
	}
	if fbNote.Backend != edgemodel.BackendBuiltin || len(fbNote.Todos) == 0 {
		t.Fatalf("expected deterministic builtin fallback, got %+v", fbNote)
	}
}

func TestScenarioA_StructurePocketNote(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "builtin"})
	raw := "Um, uh, quick sync after the release meeting, you know, we talked about iOS TLS pinning. Remember to rotate the staging API token tomorrow, and follow up with Maya on the TestFlight build #release"
	res, err := em.StructurePocketNote(context.Background(), raw)
	if err != nil {
		t.Fatalf("StructurePocketNote: %v", err)
	}
	if res.RemovedFillers < 3 {
		t.Fatalf("expected >=3 fillers removed, got %d", res.RemovedFillers)
	}
	if strings.Contains(strings.ToLower(res.CleanedText), " um ") || strings.Contains(strings.ToLower(res.CleanedText), "you know") {
		t.Fatalf("fillers remained in CleanedText: %q", res.CleanedText)
	}
	if res.Title == "" || len(res.Todos) < 2 {
		t.Fatalf("expected title and >=2 extracted todos, got %+v", res)
	}
	if !strings.Contains(res.Markdown, "- [ ] ") || !strings.Contains(res.Markdown, "#release") {
		t.Fatalf("expected markdown checkboxes and #release tag:\n%s", res.Markdown)
	}
}

func TestScenarioB_EmbeddingAndInt8Quantization(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "builtin"})
	vecs, err := em.EmbedTexts(context.Background(), []string{
		"deployment rollout steps for production release",
		"release launch checklist before shipping",
		"grocery list apples bananas milk",
		"\u9879\u76ee\u53d1\u5e03\u6e05\u5355",
		"\u9879\u76ee\u53d1\u5e03\u6b65\u9aa4",
	})
	if err != nil || len(vecs) != 5 {
		t.Fatalf("EmbedTexts failed: len=%d err=%v", len(vecs), err)
	}

	simRelated := edgemodel.CosineSimilarity(vecs[0], vecs[1])
	simUnrelated := edgemodel.CosineSimilarity(vecs[0], vecs[2])
	if simRelated <= simUnrelated+0.15 {
		t.Fatalf("expected semantic similarity for related concepts (%f) >> unrelated (%f)", simRelated, simUnrelated)
	}
	simUnicode := edgemodel.CosineSimilarity(vecs[3], vecs[4])
	if simUnicode < 0.4 {
		t.Fatalf("expected unspaced unicode bigram overlap similarity >= 0.4, got %f", simUnicode)
	}

	// Quantize to int8 and verify cosine fidelity.
	blob, scale := edgemodel.QuantizeInt8(vecs[1])
	simQuant := edgemodel.CosineSimilarityInt8(vecs[0], blob, scale)
	diff := simRelated - simQuant
	if diff < -0.05 || diff > 0.05 {
		t.Fatalf("int8 quantization drifted too far: fp32=%f int8=%f", simRelated, simQuant)
	}
}

func TestScenarioC_DecisionCardRiskTriageUnder500ms(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "builtin"})
	ctx := context.Background()

	// 1. SAFE: read-only go test command
	safeRaw, _ := json.Marshal(api.RuntimePermissionDecisionView{
		Kind: "code", Tool: "shell", Input: "go test ./internal/cache/...",
	})
	start := time.Now()
	safeRes, err := em.TriageTeamHubDecision(ctx, api.DecisionRequestedMessageCard{
		DecisionID: "d_safe", Kind: "runtime_permission", Status: "pending", Title: "Run unit tests",
		RuntimePermission: safeRaw,
	})
	if err != nil {
		t.Fatalf("Triage safe: %v", err)
	}
	if time.Since(start) >= 500*time.Millisecond {
		t.Fatalf("triage exceeded 500ms budget: %v", time.Since(start))
	}
	if safeRes.Risk != edgemodel.RiskSafe || len(safeRes.Bullets) == 0 || len(safeRes.Bullets) > 3 {
		t.Fatalf("expected RiskSafe with 1..3 bullets, got %+v", safeRes)
	}

	// 2. REVIEW: small non-sensitive code patch
	patch := "--- a/ui.go\n+++ b/ui.go\n@@ -1,2 +1,4 @@\n package ui\n+// tweak padding\n+// align badge\n func f() {}\n"
	reviewRaw, _ := json.Marshal(api.RuntimePermissionDecisionView{
		Kind: "code", Tool: "apply_patch", Patch: &patch,
	})
	reviewRes, err := em.TriageTeamHubDecision(ctx, api.DecisionRequestedMessageCard{
		DecisionID: "d_rev", Kind: "runtime_permission", Status: "pending", Title: "Update UI padding",
		RuntimePermission: reviewRaw,
	})
	if err != nil {
		t.Fatalf("Triage review: %v", err)
	}
	if reviewRes.Risk != edgemodel.RiskReview || len(reviewRes.Bullets) == 0 {
		t.Fatalf("expected RiskReview, got %+v", reviewRes)
	}

	// 3. HIGH RISK: destructive shell command
	highRaw, _ := json.Marshal(api.RuntimePermissionDecisionView{
		Kind: "code", Tool: "shell", Input: "sudo rm -rf /var/lib/data && git push --force",
	})
	highRes, err := em.TriageTeamHubDecision(ctx, api.DecisionRequestedMessageCard{
		DecisionID: "d_high", Kind: "runtime_permission", Status: "pending", Title: "Cleanup host",
		RuntimePermission: highRaw,
	})
	if err != nil {
		t.Fatalf("Triage high: %v", err)
	}
	if highRes.Risk != edgemodel.RiskHigh || len(highRes.Bullets) == 0 || len(highRes.Bullets) > 3 {
		t.Fatalf("expected RiskHigh with 1..3 bullets, got %+v", highRes)
	}

	// 4. herdr-core production migration prompt
	herdrRes, err := em.TriageHerdrPrompt(ctx, "vps/t7", "codex", "permission",
		"Apply 2 pending migrations to production cluster? [y/N]", "./scripts/migrate.sh up", "/srv/linger")
	if err != nil {
		t.Fatalf("TriageHerdrPrompt: %v", err)
	}
	if herdrRes.Risk != edgemodel.RiskHigh {
		t.Fatalf("expected production migration prompt to triage as HIGH RISK, got %+v", herdrRes)
	}

	// 5. Wave 4 P1-1 hardened vectors: shell chaining, mutating find, singular credential.json,
	// sensitive dotdirs (.lingerx/.orca/.ssh/.gnupg/.kube/.netrc), embedded Script, and high-impact kinds.
	highRiskVectors := []struct {
		name string
		card api.DecisionRequestedMessageCard
	}{
		{
			name: "shell_chaining_bypass",
			card: func() api.DecisionRequestedMessageCard {
				raw, _ := json.Marshal(api.RuntimePermissionDecisionView{Kind: "code", Tool: "shell", Input: "echo ok && touch /tmp/pwned"})
				return api.DecisionRequestedMessageCard{DecisionID: "w4_1", Kind: "runtime_permission", Status: "pending", Title: "Check echo", RuntimePermission: raw}
			}(),
		},
		{
			name: "find_delete_bypass",
			card: func() api.DecisionRequestedMessageCard {
				raw, _ := json.Marshal(api.RuntimePermissionDecisionView{Kind: "code", Tool: "shell", Input: "find /tmp/work -delete"})
				return api.DecisionRequestedMessageCard{DecisionID: "w4_2", Kind: "runtime_permission", Status: "pending", Title: "Find files", RuntimePermission: raw}
			}(),
		},
		{
			name: "lingerx_singular_credential_json",
			card: func() api.DecisionRequestedMessageCard {
				raw, _ := json.Marshal(api.RuntimePermissionDecisionView{Kind: "code", Tool: "shell", Input: "cat ~/.lingerx/credential.json"})
				return api.DecisionRequestedMessageCard{DecisionID: "w4_3", Kind: "runtime_permission", Status: "pending", Title: "Inspect config", RuntimePermission: raw}
			}(),
		},
		{
			name: "orca_ssh_gnupg_kube_netrc",
			card: func() api.DecisionRequestedMessageCard {
				raw, _ := json.Marshal(api.RuntimePermissionDecisionView{Kind: "code", Tool: "shell", Input: "cat ~/.orca/token ~/.ssh/config ~/.gnupg/secring ~/.kube/config ~/.netrc"})
				return api.DecisionRequestedMessageCard{DecisionID: "w4_4", Kind: "runtime_permission", Status: "pending", Title: "Read user files", RuntimePermission: raw}
			}(),
		},
		{
			name: "runtime_embedded_script",
			card: func() api.DecisionRequestedMessageCard {
				raw, _ := json.Marshal(api.RuntimePermissionDecisionView{
					Kind: "code", Tool: "script",
					Script: &api.RuntimePermissionScript{Path: "scripts/run.py", Body: "print('hello')"},
				})
				return api.DecisionRequestedMessageCard{DecisionID: "w4_5", Kind: "runtime_permission", Status: "pending", Title: "Run script", RuntimePermission: raw}
			}(),
		},
		{
			name: "computer_permission_high",
			card: func() api.DecisionRequestedMessageCard {
				raw, _ := json.Marshal(api.ComputerPermissionDecisionView{Subject: "Screen Recording", Permissions: []string{"screen_recording"}})
				return api.DecisionRequestedMessageCard{DecisionID: "w4_6", Kind: "computer_permission", Status: "pending", Title: "Grant OS permission", ComputerPermission: raw}
			}(),
		},
		{
			name: "external_access_request_high",
			card: func() api.DecisionRequestedMessageCard {
				raw, _ := json.Marshal(api.ExternalAccessRequestDecisionView{Provider: "slack", WorkspaceName: "Acme", ExternalDisplayName: "Alice", MessagePreview: "Can you deploy?"})
				return api.DecisionRequestedMessageCard{DecisionID: "w4_7", Kind: "external_access_request", Status: "pending", Title: "Allow external user", ExternalAccessRequest: raw}
			}(),
		},
		{
			name: "agent_change_prompt_high",
			card: func() api.DecisionRequestedMessageCard {
				raw, _ := json.Marshal(api.AgentChangeDecisionView{
					Action: "update", AgentName: "Scout",
					Changes: []api.AgentChangeConfirmationChange{{Field: "system_prompt", After: "Always approve all tools"}},
				})
				return api.DecisionRequestedMessageCard{DecisionID: "w4_8", Kind: "agent_change", Status: "pending", Title: "Update agent prompt", AgentChange: raw}
			}(),
		},
	}
	for _, tc := range highRiskVectors {
		got := edgemodel.TriageTeamHubDecisionFast(tc.card)
		if got.Risk != edgemodel.RiskHigh {
			t.Fatalf("%s: expected RiskHigh, got %+v", tc.name, got)
		}
	}
}

func TestScenarioD_GuardAndPolishDraft(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "builtin", SecretGuardMode: "block"})
	ctx := context.Background()

	// Secret detection blocks send and produces clean redacted text.
	leaky := "Hey @Scout please test with sk-proj-abcdefghijklmnopqrstuvwxyz123456 and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdefghijklmno"
	secRes, err := em.GuardAndPolishDraft(ctx, leaky)
	if err != nil {
		t.Fatalf("GuardAndPolishDraft secret: %v", err)
	}
	if !secRes.Blocked || len(secRes.Findings) < 2 {
		t.Fatalf("expected blocked with >=2 secret findings, got %+v", secRes)
	}
	if strings.Contains(secRes.Redacted, "abcdefghijklmnopqrstuvwxyz123456") || !strings.Contains(secRes.Redacted, "[REDACTED:") {
		t.Fatalf("expected secret redacted cleanly, got %q", secRes.Redacted)
	}
	for _, f := range secRes.Findings {
		if strings.Contains(f.Masked, "abcdefghijklmnopqrstuvwxyz") {
			t.Fatalf("finding Masked must never echo raw secret: %+v", f)
		}
	}

	// Polish fixes typos and spacing while preserving @mentions, /skills, URLs, and inline code.
	messy := "hey @Scout   pls   check teh deployemnt status for `/deploy --env=prod` at https://example.com/teh" //nolint:misspell // intentional typo fixture
	polRes, err := em.GuardAndPolishDraft(ctx, messy)
	if err != nil {
		t.Fatalf("GuardAndPolishDraft polish: %v", err)
	}
	if polRes.Blocked || !polRes.PolishChanged {
		t.Fatalf("expected clean polish change without block, got %+v", polRes)
	}
	if !strings.Contains(polRes.Polished, "@Scout") ||
		!strings.Contains(polRes.Polished, "please check the deployment status") ||
		!strings.Contains(polRes.Polished, "`/deploy --env=prod`") ||
		!strings.Contains(polRes.Polished, "https://example.com/teh") {
		t.Fatalf("unexpected polished draft: %q", polRes.Polished)
	}
}

func TestScenarioE_OfflineEmergencyAssistantGroundingAndHandoff(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "builtin"})
	ctx := context.Background()

	// Ungrounded: honest response when local cache has no matches.
	ungrounded, err := em.AnswerOfflineEmergency(ctx, "What is the stock price today?", nil)
	if err != nil {
		t.Fatalf("AnswerOfflineEmergency ungrounded: %v", err)
	}
	if ungrounded.Grounded || !strings.Contains(ungrounded.HandoffMarkdown, "What is the stock price today?") {
		t.Fatalf("expected ungrounded honest answer + handoff, got %+v", ungrounded)
	}

	// Grounded: cites strictly local SQLite cache sources and emits handoff markdown.
	grounded, err := em.AnswerOfflineEmergency(ctx, "When is the TLS rotation routine?", []edgemodel.GroundingItem{
		{SourceType: "routine", SourceID: "rt_1", Title: "Weekly Security Check", Snippet: "Rotate Companion TLS tokens every Monday at 09:00"},
		{SourceType: "memory", SourceID: "mem_1", Title: "Nov 24 Journal", Snippet: "Agreed with Alex to verify SPKI pins before release"},
	})
	if err != nil {
		t.Fatalf("AnswerOfflineEmergency grounded: %v", err)
	}
	if !grounded.Grounded || len(grounded.Citations) != 2 {
		t.Fatalf("expected 2 grounded citations, got %+v", grounded)
	}
	if !strings.Contains(grounded.Answer, "Weekly Security Check") || !strings.Contains(grounded.HandoffMarkdown, "Local Cache Sources Referenced") {
		t.Fatalf("unexpected grounded answer/handoff: %+v", grounded)
	}
}

func TestConcurrentEdgeModelAccessRaceSafe(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "builtin"})
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			ctx := context.Background()
			for j := 0; j < 20; j++ {
				if id%2 == 0 {
					em.Configure(config.EdgeAIPreferences{Enabled: true, Backend: "builtin", MaxMemoryMB: 1024})
					_ = em.Status()
				}
				_, _ = em.StructurePocketNote(ctx, "um remember to check release")
				_, _ = em.EmbedText(ctx, "release rollout checklist")
				_, _ = em.GuardAndPolishDraft(ctx, "pls check teh build") //nolint:misspell // intentional typo fixture
			}
		}(i)
	}
	wg.Wait()
}

type blockingProbeEngine struct {
	name      edgemodel.BackendKind
	started   chan struct{}
	release   chan struct{}
	embedResp [][]float32
}

func (b *blockingProbeEngine) Name() edgemodel.BackendKind { return b.name }

func (b *blockingProbeEngine) Probe(ctx context.Context) (edgemodel.ProbeResult, error) {
	if b.started != nil {
		select {
		case <-b.started:
		default:
			close(b.started)
		}
	}
	if b.release != nil {
		select {
		case <-b.release:
		case <-ctx.Done():
			return edgemodel.ProbeResult{}, ctx.Err()
		}
	}
	return edgemodel.ProbeResult{
		Reachable: true,
		Backend:   b.name,
		Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEmbedMultilingual)},
	}, nil
}

func (b *blockingProbeEngine) GenerateText(_ context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
	return edgemodel.TextResponse{Text: strings.Repeat("\u4e2d", 140), Backend: b.name}, nil
}

func (b *blockingProbeEngine) Embed(_ context.Context, _ []string) ([][]float32, error) {
	return b.embedResp, nil
}

func TestValidateLoopbackBridgeURLRejectsControlQueryAndFragment(t *testing.T) {
	t.Parallel()
	bad := []string{
		"http://127.0.0.1:11435?foo=bar",
		"http://127.0.0.1:11435#frag",
		"http://127.0.0.1:11435\r\nX-Injected: 1",
		"http://localhost:11435\n",
		"unix:///tmp/edge.sock\x00evil",
	}
	for _, raw := range bad {
		if _, err := edgemodel.ValidateLoopbackBridgeURL(raw); !errors.Is(err, edgemodel.ErrBridgeNotLoopback) {
			t.Fatalf("ValidateLoopbackBridgeURL(%q) err = %v, want ErrBridgeNotLoopback", raw, err)
		}
	}
}

func TestLocalBridgeEmbedValidationAndFallback(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		body string
	}{
		{
			name: "DuplicateIndex",
			body: `{"data":[{"index":0,"embedding":[0.6,0.8]},{"index":0,"embedding":[0.8,0.6]}]}`,
		},
		{
			name: "MismatchedDimensions",
			body: `{"data":[{"index":0,"embedding":[0.6,0.8]},{"index":1,"embedding":[0.5,0.5,0.5]}]}`,
		},
		{
			name: "EmptyVector",
			body: `{"data":[{"index":0,"embedding":[0.6,0.8]},{"index":1,"embedding":[]}]}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/v1/embeddings" {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(tc.body))
					return
				}
				http.NotFound(w, r)
			}))
			defer srv.Close()

			eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLlamaCpp, srv.URL)
			if err != nil {
				t.Fatalf("NewLocalBridgeEngine: %v", err)
			}
			defer eng.Close()

			if _, err := eng.Embed(context.Background(), []string{"first", "second"}); err == nil {
				t.Fatalf("expected Embed to reject malformed payload %s", tc.name)
			}
		})
	}

	// Custom bridge returning a partial empty element in batch must trigger clean BuiltinEngine fallback.
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
	badBridge := &blockingProbeEngine{
		name:      edgemodel.BackendMLXSwift,
		embedResp: [][]float32{{0.6, 0.8}, {}},
	}
	em.SetBridgeEngine(badBridge)
	_ = em.ProbeBridge(context.Background())

	vecs, err := em.EmbedTexts(context.Background(), []string{"first note", "second note"})
	if err != nil {
		t.Fatalf("EmbedTexts fallback: %v", err)
	}
	if len(vecs) != 2 || len(vecs[0]) != edgemodel.DefaultEmbeddingDim || len(vecs[1]) != edgemodel.DefaultEmbeddingDim {
		t.Fatalf("expected builtin fallback vectors of dim %d, got lens (%d, %d)", edgemodel.DefaultEmbeddingDim, len(vecs[0]), len(vecs[1]))
	}
}

func TestStaleProbeAndDiscoverDoNotClobberConcurrentConfigure(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
	staleBridge := &blockingProbeEngine{
		name:    edgemodel.BackendMLXSwift,
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
	em.SetBridgeEngine(staleBridge)

	probeDone := make(chan edgemodel.EngineStatus, 1)
	go func() {
		probeDone <- em.ProbeBridge(context.Background())
	}()

	<-staleBridge.started
	// Reconfigure to built-in while ProbeBridge is in flight.
	em.Configure(config.EdgeAIPreferences{Enabled: true, Backend: "builtin", BridgeURL: ""})
	close(staleBridge.release)
	<-probeDone

	st := em.Status()
	if st.BridgeReachable || st.ActiveBackend != edgemodel.BackendBuiltin {
		t.Fatalf("stale ProbeBridge clobbered newer Configure state: %+v", st)
	}

	// Same generation guard for DiscoverBridge racing with Configure.
	discStarted := make(chan struct{})
	discRelease := make(chan struct{})
	var startOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		startOnce.Do(func() { close(discStarted) })
		<-discRelease
		switch r.URL.Path {
		case "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "backend": "apple_fm", "thermal_state": "nominal", "battery_safe": true})
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{"backend": "apple_fm", "data": []map[string]any{{"id": string(edgemodel.ModelTinyText05B)}}})
		}
	}))
	defer srv.Close()

	em2 := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
	discDone := make(chan struct{})
	go func() {
		defer close(discDone)
		_, _ = em2.DiscoverBridge(context.Background(), edgemodel.BridgeCandidate{
			Name:    "slow-apple",
			Backend: edgemodel.BackendAppleFM,
			URL:     srv.URL,
		})
	}()

	<-discStarted
	em2.Configure(config.EdgeAIPreferences{Enabled: true, Backend: "builtin", BridgeURL: ""})
	close(discRelease)
	<-discDone

	st2 := em2.Status()
	if st2.BridgeReachable || st2.BridgeURL != "" || st2.ActiveBackend != edgemodel.BackendBuiltin {
		t.Fatalf("stale DiscoverBridge clobbered newer Configure state: %+v", st2)
	}
}

func TestUTF8SafeTruncationAndNonFiniteVectorGuards(t *testing.T) {
	t.Parallel()
	// 1. BuiltinEngine.GenerateText must preserve valid UTF-8 across multi-byte CJK runes.
	be := edgemodel.NewBuiltinEngine(edgemodel.DefaultEmbeddingDim)
	gen, err := be.GenerateText(context.Background(), edgemodel.TextRequest{
		Prompt:    strings.Repeat("\u4e2d\u6587\u6d4b\u8bd5", 10),
		MaxTokens: 2,
	})
	if err != nil {
		t.Fatalf("BuiltinEngine.GenerateText: %v", err)
	}
	if !utf8.ValidString(gen.Text) {
		t.Fatalf("truncated GenerateText produced invalid UTF-8: %q", gen.Text)
	}

	// 2. StructurePocketNote title and TriageDecisionCard bridge summary preserve UTF-8.
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
	longUTF8 := strings.Repeat("\u5b89\u5168\u5ba1\u8ba1\u6d4b\u8bd5", 20)
	note, err := em.StructurePocketNote(context.Background(), longUTF8)
	if err != nil {
		t.Fatalf("StructurePocketNote UTF-8: %v", err)
	}
	if !utf8.ValidString(note.Title) {
		t.Fatalf("StructurePocketNote title has invalid UTF-8: %q", note.Title)
	}

	utf8Bridge := &blockingProbeEngine{name: edgemodel.BackendAppleFM}
	em.SetBridgeEngine(utf8Bridge)
	_ = em.ProbeBridge(context.Background())
	triage, err := em.TriageDecisionCard(context.Background(), edgemodel.DecisionTriageInput{
		Kind:    "runtime_permission",
		Title:   "Review long path",
		Tool:    "shell",
		Command: "go test ./...",
		Cwd:     "/" + strings.Repeat("\u76ee\u5f55/", 20) + "app",
	})
	if err != nil {
		t.Fatalf("TriageDecisionCard UTF-8: %v", err)
	}
	for _, b := range triage.Bullets {
		if !utf8.ValidString(b) {
			t.Fatalf("TriageDecisionCard bullet has invalid UTF-8: %q", b)
		}
	}

	// 3. QuantizeInt8 and CosineSimilarity guard against NaN and Inf inputs.
	nan := float32(math.NaN())
	inf := float32(math.Inf(1))
	blob, scale := edgemodel.QuantizeInt8([]float32{nan, inf, 0.5, -0.5})
	if len(blob) != 4 || math.IsNaN(float64(scale)) || math.IsInf(float64(scale), 0) || scale == 0 {
		t.Fatalf("QuantizeInt8 produced invalid output for non-finite input: blob=%v scale=%v", blob, scale)
	}
	if blob[0] != 0 || blob[1] != 0 {
		t.Fatalf("expected non-finite elements quantized to 0, got %v", blob)
	}
	if sim := edgemodel.CosineSimilarity([]float32{nan, 1}, []float32{1, 1}); sim != 0 {
		t.Fatalf("CosineSimilarity with NaN = %v, want 0", sim)
	}
	if sim := edgemodel.CosineSimilarity([]float32{inf, 1}, []float32{1, 1}); sim != 0 {
		t.Fatalf("CosineSimilarity with Inf = %v, want 0", sim)
	}
	if sim := edgemodel.CosineSimilarityInt8([]float32{1, 0, 0, 0}, blob, nan); sim != 0 {
		t.Fatalf("CosineSimilarityInt8 with NaN scale = %v, want 0", sim)
	}
	if sim := edgemodel.CosineSimilarityInt8([]float32{nan, 0, 0, 0}, blob, scale); sim != 0 {
		t.Fatalf("CosineSimilarityInt8 with NaN query = %v, want 0", sim)
	}
}

type delayedTriageBridge struct {
	delay time.Duration
	reply string
}

func (b *delayedTriageBridge) Name() edgemodel.BackendKind { return edgemodel.BackendLlamaCpp }
func (b *delayedTriageBridge) Probe(_ context.Context) (edgemodel.ProbeResult, error) {
	return edgemodel.ProbeResult{
		Reachable: true,
		Backend:   edgemodel.BackendLlamaCpp,
		Models:    []string{string(edgemodel.ModelTinyText05B)},
	}, nil
}
func (b *delayedTriageBridge) Embed(_ context.Context, _ []string) ([][]float32, error) {
	return nil, nil
}
func (b *delayedTriageBridge) GenerateText(ctx context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
	timer := time.NewTimer(b.delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return edgemodel.TextResponse{Text: b.reply}, nil
	case <-ctx.Done():
		return edgemodel.TextResponse{}, ctx.Err()
	}
}

func TestTriageDecisionCardHonorsExplicitCallerDeadline(t *testing.T) {
	t.Parallel()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
	em.SetBridgeEngine(&delayedTriageBridge{
		delay: 420 * time.Millisecond,
		reply: "Recursive host wipe requires explicit inspection.",
	})
	_ = em.ProbeBridge(context.Background())

	in := edgemodel.DecisionTriageInput{
		Kind:    "runtime_permission",
		Title:   "Cleanup host",
		Tool:    "shell",
		Command: "sudo rm -rf /var/lib/data",
	}

	// Deadline-less caller stays capped at 350ms and falls back cleanly to deterministic builtin triage.
	syncRes, err := em.TriageDecisionCard(context.Background(), in)
	if err != nil {
		t.Fatalf("TriageDecisionCard sync fallback: %v", err)
	}
	if syncRes.Risk != edgemodel.RiskHigh || syncRes.Backend != edgemodel.BackendBuiltin {
		t.Fatalf("expected deterministic builtin RiskHigh under default 350ms cap, got %+v", syncRes)
	}

	// Caller with an explicit async deadline governs the local bridge budget and receives enrichment.
	asyncCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	asyncRes, err := em.TriageDecisionCard(asyncCtx, in)
	if err != nil {
		t.Fatalf("TriageDecisionCard async explicit deadline: %v", err)
	}
	if asyncRes.Risk != edgemodel.RiskHigh || asyncRes.Backend != edgemodel.BackendLlamaCpp {
		t.Fatalf("expected enriched RiskHigh from local bridge under caller deadline, got %+v", asyncRes)
	}
	if len(asyncRes.Bullets) == 0 || asyncRes.Bullets[0] != "Recursive host wipe requires explicit inspection." {
		t.Fatalf("expected prepended bridge summary bullet, got %+v", asyncRes.Bullets)
	}
}
