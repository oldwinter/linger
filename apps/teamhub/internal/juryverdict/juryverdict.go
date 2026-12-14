// Package juryverdict validates structured /jury verdict cards (schema_version 1,
// aligned with node-services local-arena CyberDebate output), blocks leaked
// credentials, and renders a single non-spamming, strictly HTML-escaped Room
// verdict card plus plain-text summary.
package juryverdict

import (
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	// SchemaVersion is the supported JuryVerdictCard schema version.
	SchemaVersion = 1
	// MaxJurors bounds how many juror lamps a single verdict card may carry.
	MaxJurors = 8
	// MaxListItems bounds consensus, divergence, and next-step bullet lists.
	MaxListItems = 12
	// MaxMagiPropositions caps Overnight MAGI Reading decision propositions.
	MaxMagiPropositions = 3
	// MaxRequestBytes caps the JSON payload accepted by POST /v0/rooms/:roomId/jury-verdicts.
	MaxRequestBytes = 96 * 1024
)

var extraVerdictSecretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`\b(?:mcp|cli)_ctx_[A-Za-z0-9._-]{8,}\b`),
	regexp.MustCompile(`(?i)\bPLAYWRIGHT_MCP_EXTENSION_TOKEN\s*[:=]\s*["']?[A-Za-z0-9._-]{8,}["']?`),
	regexp.MustCompile(`(?i)(?:^|[\s;])(?:set-)?cookie\s*:\s*(?:[^\s"'\x60;]{8,}|(?:[A-Za-z0-9_.-]+=[^\s"'\x60;]+(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s"'\x60;]+)*))`),
	regexp.MustCompile(`(?i)\bproxy-authorization\s*[:=]\s*[^\s"'\x60]{8,}`),
}

var (
	// ErrInvalidVerdict reports a malformed or out-of-bounds JuryVerdictCard.
	ErrInvalidVerdict = errors.New("invalid jury verdict card")
	// ErrSensitiveVerdict reports potential credentials inside a JuryVerdictCard.
	ErrSensitiveVerdict = errors.New("jury verdict card contains potential secrets")
)

// Validate normalizes and strictly validates card against schema_version 1
// bounds, enums, finite numbers, control characters, and secret scanning.
func Validate(card httpapi.JuryVerdictCard) (httpapi.JuryVerdictCard, error) {
	if card.SchemaVersion != SchemaVersion {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: schema_version must be %d", ErrInvalidVerdict, SchemaVersion)
	}
	var err error
	if card.DebateId, err = cleanSingleLine(card.DebateId, 1, 128, "debate_id"); err != nil {
		return httpapi.JuryVerdictCard{}, err
	}
	if card.Topic, err = cleanText(card.Topic, 1, 500, "topic"); err != nil {
		return httpapi.JuryVerdictCard{}, err
	}
	if card.Summary, err = cleanText(card.Summary, 1, 2000, "summary"); err != nil {
		return httpapi.JuryVerdictCard{}, err
	}
	switch card.JuryMode {
	case httpapi.SingleLocalMultiPersona, httpapi.HybridLocalPlusCloud, httpapi.MultiLocal:
	default:
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: unsupported jury_mode", ErrInvalidVerdict)
	}
	switch card.VerdictLabel {
	case httpapi.Consensus, httpapi.Split, httpapi.Caution:
	default:
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: unsupported verdict_label", ErrInvalidVerdict)
	}
	switch card.ParseMode {
	case httpapi.Structured, httpapi.Fallback:
	default:
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: unsupported parse_mode", ErrInvalidVerdict)
	}
	if card.RoundsCompleted < 1 || card.RoundsCompleted > 12 {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: rounds_completed must be between 1 and 12", ErrInvalidVerdict)
	}
	if card.TotalTokens < 0 {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: total_tokens must be non-negative", ErrInvalidVerdict)
	}
	if card.AirlockRedactedCount != nil && *card.AirlockRedactedCount < 0 {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: airlock_redacted_count must be non-negative", ErrInvalidVerdict)
	}
	if card.CreatedAt.IsZero() {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: created_at is required", ErrInvalidVerdict)
	}
	if card.Tallies.Support < 0 || card.Tallies.Caution < 0 || card.Tallies.Oppose < 0 || card.Tallies.Abstain < 0 ||
		card.Tallies.Support+card.Tallies.Caution+card.Tallies.Oppose+card.Tallies.Abstain > MaxJurors*2 {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: invalid tallies", ErrInvalidVerdict)
	}
	if len(card.Jurors) == 0 || len(card.Jurors) > MaxJurors {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: jurors must contain 1 to %d items", ErrInvalidVerdict, MaxJurors)
	}
	jurors := make([]httpapi.JuryJurorVerdict, 0, len(card.Jurors))
	for i, j := range card.Jurors {
		if j.PersonaId, err = cleanSingleLine(j.PersonaId, 1, 128, fmt.Sprintf("jurors[%d].persona_id", i)); err != nil {
			return httpapi.JuryVerdictCard{}, err
		}
		if j.Name, err = cleanSingleLine(j.Name, 1, 120, fmt.Sprintf("jurors[%d].name", i)); err != nil {
			return httpapi.JuryVerdictCard{}, err
		}
		if j.RoleLabel, err = cleanSingleLine(j.RoleLabel, 1, 120, fmt.Sprintf("jurors[%d].role_label", i)); err != nil {
			return httpapi.JuryVerdictCard{}, err
		}
		if j.ModelId, err = cleanSingleLine(j.ModelId, 1, 200, fmt.Sprintf("jurors[%d].model_id", i)); err != nil {
			return httpapi.JuryVerdictCard{}, err
		}
		if j.Headline, err = cleanText(j.Headline, 1, 320, fmt.Sprintf("jurors[%d].headline", i)); err != nil {
			return httpapi.JuryVerdictCard{}, err
		}
		if j.Provider != httpapi.JuryPersonaProviderLocal && j.Provider != httpapi.JuryPersonaProviderCloud {
			return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: jurors[%d].provider invalid", ErrInvalidVerdict, i)
		}
		switch j.Stance {
		case httpapi.JuryVoteStanceSupport, httpapi.JuryVoteStanceCaution, httpapi.JuryVoteStanceOppose, httpapi.JuryVoteStanceAbstain:
		default:
			return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: jurors[%d].stance invalid", ErrInvalidVerdict, i)
		}
		switch j.Light {
		case httpapi.JuryVoteLightGreen, httpapi.JuryVoteLightAmber, httpapi.JuryVoteLightRed, httpapi.JuryVoteLightNeutral:
		default:
			return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: jurors[%d].light invalid", ErrInvalidVerdict, i)
		}
		if j.LatencyMs < 0 {
			return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: jurors[%d].latency_ms must be non-negative", ErrInvalidVerdict, i)
		}
		jurors = append(jurors, j)
	}
	card.Jurors = jurors

	if card.Consensus, err = cleanStringList(card.Consensus, MaxListItems, 400, "consensus"); err != nil {
		return httpapi.JuryVerdictCard{}, err
	}
	if card.RecommendedNextSteps, err = cleanStringList(card.RecommendedNextSteps, MaxListItems, 400, "recommended_next_steps"); err != nil {
		return httpapi.JuryVerdictCard{}, err
	}
	if len(card.Divergences) > MaxListItems {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: divergences exceeds %d items", ErrInvalidVerdict, MaxListItems)
	}
	divergences := make([]httpapi.JuryDivergence, 0, len(card.Divergences))
	for i, d := range card.Divergences {
		if d.Topic, err = cleanText(d.Topic, 1, 240, fmt.Sprintf("divergences[%d].topic", i)); err != nil {
			return httpapi.JuryVerdictCard{}, err
		}
		if len(d.Positions) > MaxJurors {
			return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: divergences[%d].positions exceeds %d", ErrInvalidVerdict, i, MaxJurors)
		}
		positions := make([]httpapi.JuryDivergencePosition, 0, len(d.Positions))
		for k, p := range d.Positions {
			if p.PersonaId, err = cleanSingleLine(p.PersonaId, 1, 128, "personaId"); err != nil {
				return httpapi.JuryVerdictCard{}, err
			}
			if p.Stance, err = cleanText(p.Stance, 1, 320, "stance"); err != nil {
				return httpapi.JuryVerdictCard{}, err
			}
			_ = k
			positions = append(positions, p)
		}
		d.Positions = positions
		divergences = append(divergences, d)
	}
	card.Divergences = divergences

	if card.MemoryGuard.MaxActiveDebates < 1 || card.MemoryGuard.EffectiveConcurrency < 1 {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: memory_guard limits must be >= 1", ErrInvalidVerdict)
	}
	kv := float64(card.MemoryGuard.EstimatedKvDeltaMib)
	if math.IsNaN(kv) || math.IsInf(kv, 0) || kv < 0 {
		return httpapi.JuryVerdictCard{}, fmt.Errorf("%w: memory_guard.estimated_kv_delta_mib must be finite and >= 0", ErrInvalidVerdict)
	}
	if card.MemoryGuard.ActiveLocalModelId != nil {
		cleaned, cleanErr := cleanSingleLine(*card.MemoryGuard.ActiveLocalModelId, 1, 200, "active_local_model_id")
		if cleanErr != nil {
			return httpapi.JuryVerdictCard{}, cleanErr
		}
		card.MemoryGuard.ActiveLocalModelId = &cleaned
	}
	card.CreatedAt = card.CreatedAt.UTC().Truncate(time.Millisecond)

	raw, err := json.Marshal(card)
	if err != nil {
		return httpapi.JuryVerdictCard{}, err
	}
	if hasSensitiveVerdictContent(card, string(raw)) {
		return httpapi.JuryVerdictCard{}, ErrSensitiveVerdict
	}

	if IsMagiReadingVerdict(card) {
		card.DetailsCollapsedByDefault = true
		if len(card.RecommendedNextSteps) > MaxMagiPropositions {
			card.RecommendedNextSteps = card.RecommendedNextSteps[:MaxMagiPropositions]
		}
	}
	return card, nil
}

func hasSensitiveVerdictContent(card httpapi.JuryVerdictCard, rawJSON string) bool {
	if findings := agentpackage.ScanContent("verdict_card.json", rawJSON); len(findings) > 0 {
		return true
	}
	plain := collectVerdictPlaintext(card)
	if findings := agentpackage.ScanContent("verdict_card.txt", plain); len(findings) > 0 {
		return true
	}
	for _, pattern := range extraVerdictSecretPatterns {
		if pattern.MatchString(plain) || pattern.MatchString(rawJSON) {
			return true
		}
	}
	return false
}

func collectVerdictPlaintext(card httpapi.JuryVerdictCard) string {
	var b strings.Builder
	write := func(s string) {
		if s == "" {
			return
		}
		b.WriteString(s)
		b.WriteByte('\n')
	}
	write(card.DebateId)
	write(card.Topic)
	write(card.Summary)
	for _, j := range card.Jurors {
		write(j.PersonaId)
		write(j.Name)
		write(j.RoleLabel)
		write(j.ModelId)
		write(j.Headline)
	}
	for _, item := range card.Consensus {
		write(item)
	}
	for _, div := range card.Divergences {
		write(div.Topic)
		for _, pos := range div.Positions {
			write(pos.PersonaId)
			write(pos.Stance)
		}
	}
	for _, step := range card.RecommendedNextSteps {
		write(step)
	}
	if card.MemoryGuard.ActiveLocalModelId != nil {
		write(*card.MemoryGuard.ActiveLocalModelId)
	}
	return b.String()
}

// RenderPlainSummary produces a compact, searchable single-message text summary
// readable on Web, Mobile native timelines, and notification previews.
func RenderPlainSummary(card httpapi.JuryVerdictCard) string {
	var b strings.Builder
	fmt.Fprintf(
		&b,
		"[Jury · %s] %s — %s (%d support / %d caution / %d oppose / %d abstain",
		strings.ToUpper(string(card.VerdictLabel)),
		card.Topic,
		card.Summary,
		card.Tallies.Support,
		card.Tallies.Caution,
		card.Tallies.Oppose,
		card.Tallies.Abstain,
	)
	if card.AirlockRedactedCount != nil && *card.AirlockRedactedCount > 0 {
		fmt.Fprintf(&b, " · %d redacted", *card.AirlockRedactedCount)
	}
	b.WriteString(")")
	return b.String()
}

// IsMagiReadingVerdict reports whether card was produced by the 3 MAGI Reading
// Club Sages (MELCHIOR, BALTHASAR, CASPER).
func IsMagiReadingVerdict(card httpapi.JuryVerdictCard) bool {
	for _, j := range card.Jurors {
		switch j.PersonaId {
		case "magi_melchior", "magi_balthasar", "magi_casper":
			return true
		}
	}
	return false
}

// FormatMagiSyncRate produces a concise sync-rate label from a MAGI verdict
// card's tallies:
//   - leading == 0 (all abstained / no votes) -> "No votes"
//   - leading == 1 or tied leading stances -> "No consensus"
//   - leading >= 2 with support majority -> "{leading}/{total} Consensus" (+ divergence suffix)
//   - leading >= 2 with caution/oppose majority -> "{leading}/{total} aligned ({stance})" (+ divergence suffix)
func FormatMagiSyncRate(card httpapi.JuryVerdictCard) string {
	total := len(card.Jurors)
	if total == 0 {
		return "No votes"
	}
	support := max(0, card.Tallies.Support)
	caution := max(0, card.Tallies.Caution)
	oppose := max(0, card.Tallies.Oppose)

	rawLeading := support
	leadingStance := "support"
	if caution > rawLeading {
		rawLeading = caution
		leadingStance = "caution"
	}
	if oppose > rawLeading {
		rawLeading = oppose
		leadingStance = "oppose"
	}
	leading := min(total, rawLeading)
	if leading == 0 {
		return "No votes"
	}

	ties := 0
	if support == rawLeading {
		ties++
	}
	if caution == rawLeading {
		ties++
	}
	if oppose == rawLeading {
		ties++
	}
	if leading < 2 || ties > 1 {
		return "No consensus"
	}

	divCount := len(card.Divergences)
	if divCount == 0 && total > leading {
		divCount = total - leading
	}
	base := fmt.Sprintf("%d/%d Consensus", leading, total)
	if leadingStance != "support" {
		base = fmt.Sprintf("%d/%d aligned (%s)", leading, total, leadingStance)
	}
	if divCount == 0 {
		return base
	}
	if divCount == 1 {
		return base + " · 1 Divergence"
	}
	return fmt.Sprintf("%s · %d Divergences", base, divCount)
}

type badgeVisualStyle struct {
	background string
	foreground string
	border     string
}

// RenderCollapsedHTMLCard builds a self-contained, zero-network, strictly
// HTML-escaped collapsible <details> verdict card designed for LingerX's
// sandboxed html_fragment frame and Desktop Pinned Live Cards.
func RenderCollapsedHTMLCard(card httpapi.JuryVerdictCard) (string, error) {
	isMagi := IsMagiReadingVerdict(card)
	if isMagi {
		card.DetailsCollapsedByDefault = true
		if len(card.RecommendedNextSteps) > MaxMagiPropositions {
			card.RecommendedNextSteps = card.RecommendedNextSteps[:MaxMagiPropositions]
		}
	}

	encodedJSON, err := json.Marshal(card)
	if err != nil {
		return "", err
	}
	// Neutralize any closing script/HTML tags inside embedded JSON metadata.
	safeJSON := strings.NewReplacer(
		"<", `\u003c`,
		">", `\u003e`,
		"&", `\u0026`,
	).Replace(string(encodedJSON))

	badgeStyle := map[httpapi.JuryVerdictLabel]badgeVisualStyle{
		httpapi.Consensus: {
			background: "var(--color-accent, #1a1a17)",
			foreground: "var(--color-on-accent, #ffffff)",
			border:     "transparent",
		},
		httpapi.Caution: {
			background: "var(--color-background-secondary, #f4f4f0)",
			foreground: "var(--color-text-warning, #7a4700)",
			border:     "var(--color-text-warning, #7a4700)",
		},
		httpapi.Split: {
			background: "var(--color-background-secondary, #f4f4f0)",
			foreground: "var(--color-text-danger, #991b1b)",
			border:     "var(--color-text-danger, #991b1b)",
		},
	}[card.VerdictLabel]
	if badgeStyle.background == "" {
		badgeStyle = badgeVisualStyle{
			background: "var(--color-background-secondary, #f4f4f0)",
			foreground: "var(--color-text-primary, #1a1a17)",
			border:     "var(--color-border-secondary, rgba(128,128,128,.35))",
		}
	}

	openAttr := ""
	if !isMagi && !card.DetailsCollapsedByDefault {
		openAttr = " open"
	}

	var b strings.Builder
	b.WriteString(`<section class="jv-card" style="width:100%;max-width:500px;box-sizing:border-box;font-family:var(--font-sans,system-ui,-apple-system,sans-serif);color:var(--color-text-primary,inherit);background:var(--color-background-primary,transparent);border:1px solid var(--color-border-tertiary,rgba(128,128,128,.22));border-radius:12px;padding:14px 16px;line-height:1.4;">`)
	b.WriteString(`<header style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding-right:84px;margin-bottom:6px;">`)
	b.WriteString(`<div style="display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;">`)
	fmt.Fprintf(&b, `<span style="font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;padding:2px 8px;border-radius:999px;background:%s;color:%s;border:1px solid %s;">%s</span>`,
		badgeStyle.background, badgeStyle.foreground, badgeStyle.border, html.EscapeString(string(card.VerdictLabel)))
	if isMagi {
		fmt.Fprintf(&b, `<span data-magi-sync-rate="1" style="font-size:11px;font-weight:600;font-family:var(--font-mono,ui-monospace,monospace);padding:2px 8px;border-radius:999px;background:var(--color-background-secondary,rgba(128,128,128,.12));color:var(--color-text-primary,inherit);border:1px solid var(--color-border-tertiary,rgba(128,128,128,.24));">MAGI · %s</span>`,
			html.EscapeString(FormatMagiSyncRate(card)))
	}
	b.WriteString(`</div>`)
	fmt.Fprintf(&b, `<span style="font-size:11px;color:var(--color-text-secondary,inherit);opacity:.78;font-variant-numeric:tabular-nums;">%dS · %dC · %dO · %dA · %d tok</span>`,
		card.Tallies.Support, card.Tallies.Caution, card.Tallies.Oppose, card.Tallies.Abstain, card.TotalTokens)
	b.WriteString(`</header>`)
	fmt.Fprintf(&b, `<h3 style="margin:0 0 4px;font-size:14px;font-weight:600;color:var(--color-text-primary,inherit);">%s</h3>`, html.EscapeString(card.Topic))
	fmt.Fprintf(&b, `<p style="margin:0 0 10px;font-size:13px;color:var(--color-text-secondary,inherit);opacity:.92;">%s</p>`, html.EscapeString(card.Summary))

	if card.AirlockRedactedCount != nil && *card.AirlockRedactedCount > 0 {
		fmt.Fprintf(&b, `<div style="font-size:11px;color:var(--color-text-secondary,inherit);opacity:.82;margin-bottom:8px;">Airlock redacted %d sensitive item(s) before cloud routing.</div>`, *card.AirlockRedactedCount)
	}

	b.WriteString(`<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">`)
	for _, j := range card.Jurors {
		dot := lampHex(j.Light)
		fmt.Fprintf(&b, `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;padding:3px 8px;border-radius:999px;background:var(--color-background-secondary,transparent);border:1px solid var(--color-border-tertiary,rgba(128,128,128,.25));">`+
			`<span style="width:7px;height:7px;border-radius:50%%;background:%s;display:inline-block;"></span>`+
			`<strong>%s</strong> <span style="color:var(--color-text-secondary,inherit);opacity:.78;">%s</span></span>`,
			dot, html.EscapeString(j.Name), html.EscapeString(string(j.Stance)))
	}
	b.WriteString(`</div>`)

	if isMagi && len(card.RecommendedNextSteps) > 0 {
		limit := min(len(card.RecommendedNextSteps), MaxMagiPropositions)
		b.WriteString(`<div data-magi-propositions="1" style="margin-bottom:8px;padding:8px 10px;border-radius:8px;background:var(--color-background-secondary,rgba(128,128,128,.08));border:1px solid var(--color-border-tertiary,rgba(128,128,128,.18));">`)
		b.WriteString(`<div style="font-size:11px;font-weight:600;margin-bottom:4px;color:var(--color-text-secondary,inherit);">Decision propositions (read-only until you choose)</div>`)
		b.WriteString(`<ol style="margin:0;padding-left:16px;font-size:12px;">`)
		for i := 0; i < limit; i++ {
			fmt.Fprintf(&b, `<li style="margin-bottom:2px;">%s</li>`, html.EscapeString(card.RecommendedNextSteps[i]))
		}
		b.WriteString(`</ol></div>`)
	}

	fmt.Fprintf(&b, `<details%s style="font-size:12px;border-top:1px solid var(--color-border-tertiary,rgba(128,128,128,.16));padding-top:8px;">`, openAttr)
	fmt.Fprintf(&b, `<summary style="cursor:pointer;font-weight:600;user-select:none;">Juror breakdown (%d round(s))</summary>`, card.RoundsCompleted)
	b.WriteString(`<ul style="margin:8px 0 0;padding-left:18px;">`)
	for _, j := range card.Jurors {
		fmt.Fprintf(&b, `<li style="margin-bottom:4px;"><strong>%s</strong> (%s · %s): %s</li>`,
			html.EscapeString(j.Name),
			html.EscapeString(string(j.Provider)),
			html.EscapeString(j.ModelId),
			html.EscapeString(j.Headline),
		)
	}
	b.WriteString(`</ul>`)
	if len(card.Consensus) > 0 {
		b.WriteString(`<div style="margin-top:8px;font-weight:600;">Consensus</div><ul style="margin:4px 0 0;padding-left:18px;">`)
		for _, item := range card.Consensus {
			fmt.Fprintf(&b, `<li>%s</li>`, html.EscapeString(item))
		}
		b.WriteString(`</ul>`)
	}
	if len(card.Divergences) > 0 {
		b.WriteString(`<div style="margin-top:8px;font-weight:600;">Divergences</div><ul style="margin:4px 0 0;padding-left:18px;">`)
		for _, div := range card.Divergences {
			fmt.Fprintf(&b, `<li><strong>%s</strong>`, html.EscapeString(div.Topic))
			for _, pos := range div.Positions {
				fmt.Fprintf(&b, ` — %s: %s`, html.EscapeString(pos.PersonaId), html.EscapeString(pos.Stance))
			}
			b.WriteString(`</li>`)
		}
		b.WriteString(`</ul>`)
	}
	if len(card.RecommendedNextSteps) > 0 && !isMagi {
		b.WriteString(`<div style="margin-top:8px;font-weight:600;">Next steps</div><ul style="margin:4px 0 0;padding-left:18px;">`)
		for _, item := range card.RecommendedNextSteps {
			fmt.Fprintf(&b, `<li>%s</li>`, html.EscapeString(item))
		}
		b.WriteString(`</ul>`)
	}
	b.WriteString(`</details>`)
	fmt.Fprintf(&b, `<script type="application/json" data-linger-jury-verdict="1">%s</script>`, safeJSON)
	b.WriteString(`</section>`)
	return b.String(), nil
}

func lampHex(light httpapi.JuryVoteLight) string {
	switch light {
	case httpapi.JuryVoteLightGreen:
		return "var(--color-text-success, #15803d)"
	case httpapi.JuryVoteLightAmber:
		return "var(--color-text-warning, #955804)"
	case httpapi.JuryVoteLightRed:
		return "var(--color-text-danger, #c63a0b)"
	default:
		return "var(--color-text-tertiary, #64748b)"
	}
}

func cleanSingleLine(raw string, minRunes, maxRunes int, field string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if !utf8.ValidString(trimmed) {
		return "", fmt.Errorf("%w: %s must be valid UTF-8", ErrInvalidVerdict, field)
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) {
			return "", fmt.Errorf("%w: %s contains disallowed control characters", ErrInvalidVerdict, field)
		}
	}
	count := utf8.RuneCountInString(trimmed)
	if count < minRunes || count > maxRunes {
		return "", fmt.Errorf("%w: %s length must be between %d and %d", ErrInvalidVerdict, field, minRunes, maxRunes)
	}
	return trimmed, nil
}

func cleanText(raw string, minRunes, maxRunes int, field string) (string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, '\x00') {
		return "", fmt.Errorf("%w: %s must be valid UTF-8 without NUL bytes", ErrInvalidVerdict, field)
	}
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	trimmed := strings.TrimSpace(normalized)
	for _, r := range trimmed {
		if unicode.IsControl(r) && r != '\n' && r != '\t' {
			return "", fmt.Errorf("%w: %s contains disallowed control characters", ErrInvalidVerdict, field)
		}
	}
	count := utf8.RuneCountInString(trimmed)
	if count < minRunes || count > maxRunes {
		return "", fmt.Errorf("%w: %s length must be between %d and %d", ErrInvalidVerdict, field, minRunes, maxRunes)
	}
	return trimmed, nil
}

func cleanStringList(items []string, maxItems, maxRunes int, field string) ([]string, error) {
	if len(items) > maxItems {
		return nil, fmt.Errorf("%w: %s exceeds %d items", ErrInvalidVerdict, field, maxItems)
	}
	out := make([]string, 0, len(items))
	for i, item := range items {
		cleaned, err := cleanText(item, 1, maxRunes, fmt.Sprintf("%s[%d]", field, i))
		if err != nil {
			return nil, err
		}
		out = append(out, cleaned)
	}
	return out, nil
}
