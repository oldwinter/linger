package juryverdict

import (
	"errors"
	"math"
	"strings"
	"testing"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func sampleValidCard() httpapi.JuryVerdictCard {
	model := "qwen3.5-9b"
	redacted := 2
	return httpapi.JuryVerdictCard{
		SchemaVersion: 1,
		DebateId:      "debate_abc123",
		Topic:         "Adopt single-local multi-persona /jury?",
		JuryMode:      httpapi.SingleLocalMultiPersona,
		Summary:       "Yes, single local model with shared prefix cache protects 24 GB Macs.",
		VerdictLabel:  httpapi.Consensus,
		Tallies: httpapi.JuryVerdictTallies{
			Support: 2,
			Caution: 1,
			Oppose:  0,
			Abstain: 0,
		},
		Jurors: []httpapi.JuryJurorVerdict{
			{
				PersonaId: "pragmatic_architect",
				Name:      "Pragmatic Architect",
				RoleLabel: "Architect",
				ModelId:   "qwen3.5-9b",
				Provider:  httpapi.JuryPersonaProviderLocal,
				Stance:    httpapi.JuryVoteStanceSupport,
				Light:     httpapi.JuryVoteLightGreen,
				Headline:  "Zero multi-model co-load keeps memory predictable.",
				LatencyMs: 920,
			},
		},
		Consensus:            []string{"Cap maxActiveDebates at 1 on 24 GB hosts"},
		Divergences:          []httpapi.JuryDivergence{},
		RecommendedNextSteps: []string{"Ship collapsed single verdict card"},
		RoundsCompleted:      2,
		TotalTokens:          740,
		BudgetExhausted:      false,
		ParseMode:            httpapi.Structured,
		MemoryGuard: httpapi.JuryVerdictMemoryGuard{
			Constrained24gb:          true,
			MaxActiveDebates:         1,
			EffectiveConcurrency:     2,
			ActiveLocalModelId:       &model,
			MultiLocalBlocked:        true,
			SharedPrefixCacheEnabled: true,
			EstimatedKvDeltaMib:      210.5,
		},
		DetailsCollapsedByDefault: true,
		CreatedAt:                 time.Date(2026, 12, 7, 15, 0, 0, 0, time.UTC),
		AirlockRedactedCount:      &redacted,
	}
}

func TestValidateAndRenderEscapesHTMLAndBlocksSecrets(t *testing.T) {
	t.Parallel()

	card := sampleValidCard()
	card.Topic = `<img src=x onerror=alert(1)>`
	card.Summary = `Safe </script><script>evil()</script> summary`

	validated, err := Validate(card)
	if err != nil {
		t.Fatalf("Validate valid card failed: %v", err)
	}
	plain := RenderPlainSummary(validated)
	if !strings.Contains(plain, "[Jury · CONSENSUS]") || !strings.Contains(plain, "2 redacted") {
		t.Fatalf("unexpected plain summary: %s", plain)
	}
	rendered, err := RenderCollapsedHTMLCard(validated)
	if err != nil {
		t.Fatalf("RenderCollapsedHTMLCard failed: %v", err)
	}
	if strings.Contains(rendered, "<img src=x") || strings.Contains(rendered, "<script>evil()") {
		t.Fatalf("rendered HTML did not escape untrusted fields: %s", rendered)
	}
	if !strings.Contains(rendered, "<details ") || strings.Contains(rendered, "<details open") {
		t.Fatalf("expected details collapsed by default: %s", rendered)
	}

	// Schema version mismatch rejected.
	badVer := sampleValidCard()
	badVer.SchemaVersion = 2
	if _, err := Validate(badVer); !errors.Is(err, ErrInvalidVerdict) {
		t.Fatalf("bad schema_version err=%v, want ErrInvalidVerdict", err)
	}

	// Non-finite KV delta rejected.
	badKV := sampleValidCard()
	badKV.MemoryGuard.EstimatedKvDeltaMib = float32(math.NaN())
	if _, err := Validate(badKV); !errors.Is(err, ErrInvalidVerdict) {
		t.Fatalf("NaN kv err=%v, want ErrInvalidVerdict", err)
	}

	// Synthetic secret inside summary blocked.
	leaky := sampleValidCard()
	leaky.Summary = "leaked " + "gh" + "p_" + strings.Repeat("Ab3d9Z", 6)
	if _, err := Validate(leaky); !errors.Is(err, ErrSensitiveVerdict) {
		t.Fatalf("leaky card err=%v, want ErrSensitiveVerdict", err)
	}
}

func TestMagiReadingVerdictRendersSyncRateAndCappedPropositions(t *testing.T) {
	t.Parallel()

	card := sampleValidCard()
	card.VerdictLabel = httpapi.Split
	card.Tallies = httpapi.JuryVerdictTallies{Support: 2, Caution: 0, Oppose: 1, Abstain: 0}
	card.Jurors = []httpapi.JuryJurorVerdict{
		{
			PersonaId: "magi_melchior",
			Name:      "MELCHIOR",
			RoleLabel: "Empirical Verifier",
			ModelId:   "qwen3.5-9b",
			Provider:  httpapi.JuryPersonaProviderLocal,
			Stance:    httpapi.JuryVoteStanceSupport,
			Light:     httpapi.JuryVoteLightGreen,
			Headline:  "Verified latency claim in section 4.2.",
			LatencyMs: 620,
		},
		{
			PersonaId: "magi_balthasar",
			Name:      "BALTHASAR",
			RoleLabel: "Personal Vault Skeptic",
			ModelId:   "qwen3.5-9b",
			Provider:  httpapi.JuryPersonaProviderLocal,
			Stance:    httpapi.JuryVoteStanceOppose,
			Light:     httpapi.JuryVoteLightRed,
			Headline:  "Conflicts with [[2026-11-oMLX-Bench]].",
			LatencyMs: 640,
		},
		{
			PersonaId: "magi_casper",
			Name:      "CASPER",
			RoleLabel: "Migration Architect",
			ModelId:   "qwen3.5-9b",
			Provider:  httpapi.JuryPersonaProviderLocal,
			Stance:    httpapi.JuryVoteStanceSupport,
			Light:     httpapi.JuryVoteLightGreen,
			Headline:  "Run a 15-minute 16k replay tomorrow morning.",
			LatencyMs: 610,
		},
	}
	card.Divergences = []httpapi.JuryDivergence{
		{
			Topic: "Recall drop at 32k context",
			Positions: []httpapi.JuryDivergencePosition{
				{PersonaId: "magi_balthasar", Stance: "Matches [[2026-11-oMLX-Bench]] failure."},
			},
		},
	}
	card.RecommendedNextSteps = []string{
		"[Adopt into Wiki] Record section 4.2 throughput.",
		"[Mark for Experiment] Replay 16k benchmark.",
		"[Reject & Archive] Skip CUDA patch.",
		"[Reject & Archive] Overflow fourth item.",
	}

	if !IsMagiReadingVerdict(card) {
		t.Fatal("expected IsMagiReadingVerdict=true")
	}
	if got := FormatMagiSyncRate(card); got != "2/3 Consensus · 1 Divergence" {
		t.Fatalf("FormatMagiSyncRate=%q, want 2/3 Consensus · 1 Divergence", got)
	}

	// Server-side hard invariants: Validate forces DetailsCollapsedByDefault=true and caps <=3 propositions.
	card.DetailsCollapsedByDefault = false
	validated, err := Validate(card)
	if err != nil {
		t.Fatalf("Validate MAGI card failed: %v", err)
	}
	if !validated.DetailsCollapsedByDefault {
		t.Fatal("expected Validate to force DetailsCollapsedByDefault=true on MAGI verdict card")
	}
	if len(validated.RecommendedNextSteps) != MaxMagiPropositions {
		t.Fatalf("expected MAGI RecommendedNextSteps clamped to %d, got %d", MaxMagiPropositions, len(validated.RecommendedNextSteps))
	}

	rendered, err := RenderCollapsedHTMLCard(card)
	if err != nil {
		t.Fatalf("RenderCollapsedHTMLCard failed: %v", err)
	}
	if !strings.Contains(rendered, `data-magi-sync-rate="1"`) || !strings.Contains(rendered, "2/3 Consensus · 1 Divergence") {
		t.Fatalf("missing MAGI sync rate badge: %s", rendered)
	}
	if !strings.Contains(rendered, `data-magi-propositions="1"`) || strings.Contains(rendered, "Overflow fourth item.") {
		t.Fatalf("MAGI propositions block must cap propositions at 3 and omit overflow: %s", rendered)
	}
	if strings.Contains(rendered, "<details open") {
		t.Fatalf("MAGI card must stay collapsed by default even if caller sets false: %s", rendered)
	}
	if !strings.Contains(rendered, "padding-right:84px;") {
		t.Fatalf("expected top-right 84px host overlay safe zone on header: %s", rendered)
	}
	detailsIdx := strings.Index(rendered, "<details")
	if detailsIdx < 0 {
		t.Fatalf("expected <details> section: %s", rendered)
	}
	detailsHTML := rendered[detailsIdx:]
	if strings.Contains(detailsHTML, "Next steps") {
		t.Fatalf("MAGI card must not duplicate <=3 propositions inside <details>: %s", detailsHTML)
	}
}

func TestConsensusBadgeUsesOnAccentTokenAndHighContrastBadges(t *testing.T) {
	t.Parallel()

	for _, label := range []httpapi.JuryVerdictLabel{httpapi.Consensus, httpapi.Caution, httpapi.Split} {
		card := sampleValidCard()
		card.VerdictLabel = label
		rendered, err := RenderCollapsedHTMLCard(card)
		if err != nil {
			t.Fatalf("render %s failed: %v", label, err)
		}
		if strings.Contains(rendered, "color:#fff;") {
			t.Fatalf("badge for %s must not hardcode color:#fff (breaks Town Dark contrast): %s", label, rendered)
		}
		if label == httpapi.Consensus && !strings.Contains(rendered, "color:var(--color-on-accent, #ffffff)") {
			t.Fatalf("Consensus badge must use var(--color-on-accent, #ffffff): %s", rendered)
		}
		if label == httpapi.Caution && !strings.Contains(rendered, "color:var(--color-text-warning") {
			t.Fatalf("Caution badge must use var(--color-text-warning): %s", rendered)
		}
		if label == httpapi.Split && !strings.Contains(rendered, "color:var(--color-text-danger") {
			t.Fatalf("Split badge must use var(--color-text-danger): %s", rendered)
		}
	}
}

func TestFormatMagiSyncRateEdgeCases(t *testing.T) {
	t.Parallel()

	threeJurors := []httpapi.JuryJurorVerdict{
		{PersonaId: "magi_melchior", Name: "MELCHIOR"},
		{PersonaId: "magi_balthasar", Name: "BALTHASAR"},
		{PersonaId: "magi_casper", Name: "CASPER"},
	}

	cases := []struct {
		name        string
		tallies     httpapi.JuryVerdictTallies
		divergences []httpapi.JuryDivergence
		want        string
	}{
		{
			name:    "3/3 support consensus",
			tallies: httpapi.JuryVerdictTallies{Support: 3},
			want:    "3/3 Consensus",
		},
		{
			name:    "2/3 caution aligned with divergence",
			tallies: httpapi.JuryVerdictTallies{Support: 1, Caution: 2},
			divergences: []httpapi.JuryDivergence{
				{Topic: "Latency budget"},
			},
			want: "2/3 aligned (caution) · 1 Divergence",
		},
		{
			name:    "2/3 oppose aligned inferred divergence",
			tallies: httpapi.JuryVerdictTallies{Support: 1, Oppose: 2},
			want:    "2/3 aligned (oppose) · 1 Divergence",
		},
		{
			name:    "3/3 oppose aligned",
			tallies: httpapi.JuryVerdictTallies{Oppose: 3},
			want:    "3/3 aligned (oppose)",
		},
		{
			name:    "1-1-1 split returns No consensus",
			tallies: httpapi.JuryVerdictTallies{Support: 1, Caution: 1, Oppose: 1},
			want:    "No consensus",
		},
		{
			name:    "0/3 all abstain returns No votes",
			tallies: httpapi.JuryVerdictTallies{Abstain: 3},
			want:    "No votes",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			card := sampleValidCard()
			card.Jurors = threeJurors
			card.Tallies = tc.tallies
			card.Divergences = tc.divergences
			if got := FormatMagiSyncRate(card); got != tc.want {
				t.Fatalf("FormatMagiSyncRate=%q, want %q", got, tc.want)
			}
		})
	}
}

func TestValidateBlocksExtraRuntimeAndHeaderSecrets(t *testing.T) {
	t.Parallel()

	secrets := []struct {
		name  string
		value string
	}{
		{"mcp_ctx token", "leaked mcp_ctx_" + strings.Repeat("A1b2", 8)},
		{"cli_ctx token", "leaked cli_ctx_" + strings.Repeat("Z9y8", 8)},
		{"playwright extension token", "PLAYWRIGHT_MCP_EXTENSION_TOKEN=mySecretExtToken9988"},
		{"cookie header", "Header\nCookie: session_id=abc123def456789"},
		{"set-cookie header", "Set-Cookie: __Host-auth=secretTokenValue99; HttpOnly"},
	}

	for _, tc := range secrets {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			card := sampleValidCard()
			card.Summary = tc.value
			_, err := Validate(card)
			if !errors.Is(err, ErrSensitiveVerdict) {
				t.Fatalf("%s: err=%v, want ErrSensitiveVerdict", tc.name, err)
			}
			if strings.Contains(err.Error(), tc.value) {
				t.Fatalf("%s: error echoed plaintext secret: %v", tc.name, err)
			}
		})
	}

	// Secret hidden in a 4th MAGI proposition must still be blocked before clamping.
	leakyMagi := sampleValidCard()
	leakyMagi.Jurors = []httpapi.JuryJurorVerdict{
		{
			PersonaId: "magi_melchior",
			Name:      "MELCHIOR",
			RoleLabel: "Empirical Verifier",
			ModelId:   "qwen3.5-9b",
			Provider:  httpapi.JuryPersonaProviderLocal,
			Stance:    httpapi.JuryVoteStanceSupport,
			Light:     httpapi.JuryVoteLightGreen,
			Headline:  "Verified.",
			LatencyMs: 200,
		},
	}
	leakyMagi.RecommendedNextSteps = []string{
		"[Adopt into Wiki] Step 1.",
		"[Mark for Experiment] Step 2.",
		"[Reject & Archive] Step 3.",
		"Overflow mcp_ctx_" + strings.Repeat("Secret99", 4),
	}
	if _, err := Validate(leakyMagi); !errors.Is(err, ErrSensitiveVerdict) {
		t.Fatalf("secret in overflow MAGI step err=%v, want ErrSensitiveVerdict", err)
	}

	// Ordinary prose mentioning cookie without a credential header value must pass.
	benign := sampleValidCard()
	benign.Summary = "About cookie: it is a browser storage standard."
	if _, err := Validate(benign); err != nil {
		t.Fatalf("benign cookie prose rejected unexpectedly: %v", err)
	}
}
