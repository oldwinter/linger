package edgemodel_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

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
}

func TestScenarioD_GuardAndPolishDraft(t *testing.T) {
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
	messy := "hey @Scout   pls   check teh deployemnt status for `/deploy --env=prod` at https://example.com/teh"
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
				_, _ = em.GuardAndPolishDraft(ctx, "pls check teh build")
			}
		}(i)
	}
	wg.Wait()
}
