package api_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestPrivacyRouterAndJuryClientRoutes(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	fs, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer fs.Close()
	fs.SeedPrivacyJuryFixtures()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        fs.URL,
		Mode:           api.AuthModeCompanion,
		Token:          fs.ValidToken,
		TLSFingerprint: fs.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	// 1. Privacy Router overview strips raw glossary terms into GlossaryCount only.
	ov, err := cl.GetPrivacyRouterOverview(ctx, fs.TenantID, "comp_studio_mac")
	if err != nil {
		t.Fatalf("GetPrivacyRouterOverview: %v", err)
	}
	if ov.GlossaryCount != 3 || ov.Policy.Mode != api.PrivacyPolicyModeStandard || ov.Savings.MonthSavedUSD < 40 {
		t.Fatalf("unexpected privacy overview: %+v", ov)
	}
	reEncoded, _ := json.Marshal(ov)
	for _, sentinel := range []string{"GLOSSARY_SENTINEL_PROJECT_ORION", "GLOSSARY_SENTINEL_ACME_BANK", "GLOSSARY_SENTINEL_VIP_CLIENT"} {
		if strings.Contains(string(reEncoded), sentinel) {
			t.Fatalf("raw glossary sentinel %q survived decode", sentinel)
		}
	}

	// 2. Patch policy mode & local classifier.
	strict := api.PrivacyPolicyModeStrict
	clsOff := false
	pol, err := cl.UpdatePrivacyRouterPolicy(ctx, fs.TenantID, "comp_studio_mac", api.PrivacyPolicyPatch{
		Mode:                   &strict,
		LocalClassifierEnabled: &clsOff,
	})
	if err != nil {
		t.Fatalf("UpdatePrivacyRouterPolicy: %v", err)
	}
	if pol.Mode != api.PrivacyPolicyModeStrict || pol.LocalClassifierEnabled {
		t.Fatalf("unexpected patched policy: %+v", pol)
	}
	badMode := api.PrivacyPolicyMode("bogus")
	if _, err := cl.UpdatePrivacyRouterPolicy(ctx, fs.TenantID, "comp_studio_mac", api.PrivacyPolicyPatch{Mode: &badMode}); err == nil {
		t.Fatalf("expected invalid mode rejection")
	}

	// 3. Submit pending Airlock decision.
	if err := cl.SubmitPrivacyRouterDecision(ctx, fs.TenantID, "comp_studio_mac", "pad_01", api.PrivacyDecisionPseudonymize); err != nil {
		t.Fatalf("SubmitPrivacyRouterDecision: %v", err)
	}
	if got := fs.PrivacyJuryState().ResolvedDecisions["pad_01"]; got != api.PrivacyDecisionPseudonymize {
		t.Fatalf("expected resolved decision pseudonymize_and_send, got %q", got)
	}

	// 4. GET /v0/local-arena/guard returns 24 GB unified-memory guard limits.
	guard, err := cl.GetLocalArenaGuard(ctx)
	if err != nil {
		t.Fatalf("GetLocalArenaGuard: %v", err)
	}
	if !guard.Constrained24GB || guard.MaxActiveDebates != 1 || guard.MaxConcurrency != 2 {
		t.Fatalf("unexpected guard: %+v", guard)
	}

	// 5. POST /v0/local-arena/debates obeys caller ctx beyond short c.http.Timeout.
	shortCl, err := api.NewClient(api.ClientConfig{
		BaseURL:        fs.URL,
		Mode:           api.AuthModeCompanion,
		Token:          fs.ValidToken,
		TLSFingerprint: fs.Fingerprint,
		Timeout:        40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewClient(short): %v", err)
	}
	fs.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/local-arena/debates" {
			time.Sleep(90 * time.Millisecond)
		}
		return false
	})
	longCtx, cancelLong := context.WithTimeout(ctx, 2*time.Second)
	defer cancelLong()
	deb, err := shortCl.RunLocalArenaDebate(longCtx, api.LocalArenaDebateRequest{
		Topic: "Should we adopt hybrid search?",
		Personas: []api.LocalArenaDebatePersonaInput{
			{PresetID: "pragmatic_architect", ModelID: api.DefaultJuryLocalModelID, Provider: api.JuryProviderLocal},
			{PresetID: "sharp_pm", ModelID: api.DefaultJuryCloudModelID, Provider: api.JuryProviderCloud},
		},
		Rounds: 2,
	})
	fs.SetBeforeServe(nil)
	if err != nil {
		t.Fatalf("RunLocalArenaDebate should outlive short c.http.Timeout: %v", err)
	}
	if deb.VerdictCard.SchemaVersion != 1 || deb.VerdictCard.JuryMode != api.JuryModeHybridCloud || len(deb.VerdictCard.Jurors) != 3 {
		t.Fatalf("unexpected debate verdict card: %+v", deb.VerdictCard)
	}
	// Reject empty modelId and <2 personas locally before hitting node-services.
	if _, err := cl.RunLocalArenaDebate(ctx, api.LocalArenaDebateRequest{
		Topic: "Empty modelId rejected",
		Personas: []api.LocalArenaDebatePersonaInput{
			{PresetID: "pragmatic_architect", ModelID: "", Provider: api.JuryProviderLocal},
			{PresetID: "sharp_pm", ModelID: api.DefaultJuryLocalModelID, Provider: api.JuryProviderLocal},
		},
	}); err == nil {
		t.Fatalf("expected empty persona modelId rejection")
	}
	if _, err := cl.RunLocalArenaDebate(ctx, api.LocalArenaDebateRequest{
		Topic: "Single juror rejected",
		Personas: []api.LocalArenaDebatePersonaInput{
			{PresetID: "pragmatic_architect", ModelID: api.DefaultJuryLocalModelID, Provider: api.JuryProviderLocal},
		},
	}); err == nil {
		t.Fatalf("expected <2 personas rejection")
	}

	// 6. 24 GB guard blocks multi-local models & maps error cleanly with empty detail.
	_, err = cl.RunLocalArenaDebate(ctx, api.LocalArenaDebateRequest{
		Topic: "Multi local test",
		Personas: []api.LocalArenaDebatePersonaInput{
			{PresetID: "pragmatic_architect", ModelID: "qwen3-14b", Provider: api.JuryProviderLocal},
			{PresetID: "sharp_pm", ModelID: "llama3-8b", Provider: api.JuryProviderLocal},
		},
	})
	var apiErr *api.APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != 409 {
		t.Fatalf("expected 409 multi_local_model_blocked, got %v", err)
	}
	if detail := api.PresentErrorDetail(err); detail != "" {
		t.Fatalf("expected empty detail for multi_local_model_blocked, got %q", detail)
	}

	// 7. POST /v0/rooms/:id/jury-verdicts commits idempotently & blocks sensitive payloads safely.
	res1, err := cl.PostRoomJuryVerdict(ctx, "room_general", api.PostRoomJuryVerdictRequest{
		VerdictCard: deb.VerdictCard,
		Format:      api.RoomJuryFormatHTMLCard,
	}, "idem-jury-001")
	if err != nil {
		t.Fatalf("PostRoomJuryVerdict: %v", err)
	}
	if len(res1.Message.Segments) == 0 {
		t.Fatalf("expected html_fragment segment on committed verdict message")
	}
	parsedCard, ok := api.ExtractJuryVerdictCardFromHTML(res1.Message.Segments[0].HTML)
	if !ok || parsedCard.DebateID != deb.VerdictCard.DebateID || len(parsedCard.Jurors) != 3 {
		t.Fatalf("ExtractJuryVerdictCardFromHTML failed: ok=%v card=%+v", ok, parsedCard)
	}
	// Replay with same Idempotency-Key returns same message ID.
	res2, err := cl.PostRoomJuryVerdict(ctx, "room_general", api.PostRoomJuryVerdictRequest{
		VerdictCard: deb.VerdictCard,
		Format:      api.RoomJuryFormatHTMLCard,
	}, "idem-jury-001")
	if err != nil || res2.Message.ID != res1.Message.ID {
		t.Fatalf("expected idempotent replay %q, got (%q, %v)", res1.Message.ID, res2.Message.ID, err)
	}

	// 422 SENSITIVE_VERDICT_BLOCKED suppresses raw detail.
	badCard := deb.VerdictCard
	badCard.Summary = "Contains sk-live-SUPERSECRET_DO_NOT_LEAK"
	_, err = cl.PostRoomJuryVerdict(ctx, "room_general", api.PostRoomJuryVerdictRequest{
		VerdictCard: badCard,
	}, "idem-jury-002")
	if !errors.As(err, &apiErr) || apiErr.StatusCode != 422 || apiErr.Code != "SENSITIVE_VERDICT_BLOCKED" {
		t.Fatalf("expected 422 SENSITIVE_VERDICT_BLOCKED, got %v", err)
	}
	if detail := api.PresentErrorDetail(err); detail != "" {
		t.Fatalf("expected empty detail for SENSITIVE_VERDICT_BLOCKED, got %q", detail)
	}
	if presented := api.PresentError(err); strings.Contains(presented, "sk-live-") || strings.Contains(presented, "REDACTED_TEST") {
		t.Fatalf("presented error leaked secret diagnostic: %q", presented)
	}
}

func TestExtractJuryVerdictCardFromHTMLRejectsInvalid(t *testing.T) {
	if _, ok := api.ExtractJuryVerdictCardFromHTML(""); ok {
		t.Fatalf("empty html should fail")
	}
	if _, ok := api.ExtractJuryVerdictCardFromHTML("<div>ordinary widget</div>"); ok {
		t.Fatalf("ordinary html should fail")
	}
	badVer := `<section><script type="application/json" data-linger-jury-verdict="1">{"schema_version":2,"debate_id":"d1","topic":"t","jurors":[{"persona_id":"a"}]}</script></section>`
	if _, ok := api.ExtractJuryVerdictCardFromHTML(badVer); ok {
		t.Fatalf("schema_version=2 should fail")
	}
	oversized := `<script type="application/json" data-linger-jury-verdict="1">` + strings.Repeat("a", api.MaxJuryVerdictHTMLBytes+10) + `</script>`
	if _, ok := api.ExtractJuryVerdictCardFromHTML(oversized); ok {
		t.Fatalf("oversized script payload should fail")
	}
}
