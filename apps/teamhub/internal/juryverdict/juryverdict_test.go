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
