package privacy

import (
	"context"
	"strings"
	"unicode/utf8"
)

// EscalationStatus reports the outcome of a Mode A cloud-escalation privacy check.
type EscalationStatus string

// Supported Mode A cloud-escalation privacy check statuses.
const (
	EscalationStatusReady           EscalationStatus = "ready"
	EscalationStatusConfirmRequired EscalationStatus = "confirm_required"
	EscalationStatusFallbackLocal   EscalationStatus = "fallback_local"
)

// EscalationChannelKind accurately reflects whether the target cloud runtime
// also transits the local Airlock HTTP proxy (double protection) or operates
// as a direct Tier-2 OAuth runtime (brief-only protection).
type EscalationChannelKind string

// Supported outbound Airlock coverage levels for cloud escalation targets.
const (
	EscalationChannelProtected EscalationChannelKind = "protected"
	EscalationChannelDirect    EscalationChannelKind = "direct"
)

// EscalationChoice represents the owner's explicit decision on a Level 2
// cloud escalation privacy check.
type EscalationChoice string

// Supported owner choices for resolving a Level 2 cloud escalation check.
const (
	EscalationChoiceMaskAndEscalate  EscalationChoice = "mask_and_escalate"
	EscalationChoiceFallbackLocal    EscalationChoice = "fallback_local"
	EscalationChoiceSendOriginalOnce EscalationChoice = "send_original_once"
)

// ValidEscalationChoice reports whether raw is a supported Mode A decision choice.
func ValidEscalationChoice(raw string) bool {
	switch EscalationChoice(strings.TrimSpace(raw)) {
	case EscalationChoiceMaskAndEscalate,
		EscalationChoiceFallbackLocal,
		EscalationChoiceSendOriginalOnce:
		return true
	default:
		return false
	}
}

// ClassifyEscalationChannel maps a target runtime identifier to its real
// outbound Airlock proxy coverage without ever overstating protection.
func ClassifyEscalationChannel(targetRuntime string) EscalationChannelKind {
	switch strings.ToLower(strings.TrimSpace(targetRuntime)) {
	case "antigravity", "cursor", "hermes", "gemini":
		return EscalationChannelDirect
	default:
		return EscalationChannelProtected
	}
}

// EscalationFindingItem is the secret-free representation of one detected entity
// surfaced to TeamHub and the Room inline DecisionCard. It NEVER carries the raw secret.
type EscalationFindingItem struct {
	Index           int             `json:"index"`
	Category        EntityCategory  `json:"category"`
	Label           string          `json:"label"`
	Placeholder     string          `json:"placeholder"`
	Risk            RiskLevel       `json:"risk"`
	Source          DetectionSource `json:"source"`
	Confidence      float64         `json:"confidence"`
	RedactedPreview string          `json:"redacted_preview"`
	MaskedByDefault bool            `json:"masked_by_default"`
	SnippetIndex    int             `json:"snippet_index"`
}

// BriefScrubInput is the Mode A escalation payload produced by the local
// orchestrator (or pre-flight Smart Hybrid router) before cloud dispatch.
type BriefScrubInput struct {
	SessionID            string
	Brief                string
	ContextSnippets      []string
	TargetRuntime        string
	TargetModel          string
	Reason               string
	AllowWorkspaceAccess bool
	SilentLevel1         bool
	EngineUsed           ClassifierEngine
}

// BriefScrubSegmentFindings captures exact findings for one text segment
// (kept strictly in volatile RAM so Resolve applies user toggles cleanly).
type BriefScrubSegmentFindings struct {
	SnippetIndex int
	Text         string
	Findings     []Finding
}

// BriefScrubOutcome summarizes a Mode A brief privacy evaluation.
type BriefScrubOutcome struct {
	Status               EscalationStatus        `json:"status"`
	RiskTier             int                     `json:"risk_tier"`
	ChannelKind          EscalationChannelKind   `json:"channel_kind"`
	WorkspaceRiskWarning bool                    `json:"workspace_risk_warning"`
	EngineUsed           ClassifierEngine        `json:"engine_used"`
	ClassifierDegraded   bool                    `json:"classifier_degraded"`
	ScrubbedBrief        string                  `json:"scrubbed_brief"`
	ScrubbedSnippets     []string                `json:"scrubbed_snippets,omitempty"`
	TotalMasked          int                     `json:"total_masked"`
	EntityCounts         map[string]int          `json:"entity_counts"`
	Items                []EscalationFindingItem `json:"items"`
	BlockReason          string                  `json:"block_reason,omitempty"`

	// Internal volatile state kept strictly in RAM (never JSON serialized).
	Segments []BriefScrubSegmentFindings `json:"-"`
}

// EvaluateEscalationBrief inspects a Mode A escalation brief + snippets using
// detector and policyEngine.
//   - Level 0 (0 findings): returns Status=ready with original text untouched.
//   - Level 1 (medium/low findings, policy allows silent pseudonymization, and
//     SilentLevel1 is true): pseudonymizes directly into liveVault and returns Status=ready.
//   - Level 2 (policy blocks, or SilentLevel1=false with findings): leaves liveVault
//     untouched and builds a secret-free preview using an ephemeral preview vault,
//     returning Status=confirm_required.
func EvaluateEscalationBrief(
	ctx context.Context,
	detector *HybridDetector,
	policyEngine *PolicyEngine,
	liveVault *Vault,
	in BriefScrubInput,
) BriefScrubOutcome {
	channelKind := ClassifyEscalationChannel(in.TargetRuntime)
	workspaceWarning := channelKind == EscalationChannelDirect && in.AllowWorkspaceAccess
	engineUsed := in.EngineUsed
	if !ValidClassifierEngine(string(engineUsed)) {
		engineUsed = ClassifierEngineL1Only
	}

	out := BriefScrubOutcome{
		Status:               EscalationStatusReady,
		RiskTier:             0,
		ChannelKind:          channelKind,
		WorkspaceRiskWarning: workspaceWarning,
		EngineUsed:           engineUsed,
		ScrubbedBrief:        in.Brief,
		ScrubbedSnippets:     append([]string(nil), in.ContextSnippets...),
		EntityCounts:         map[string]int{},
		Items:                []EscalationFindingItem{},
	}

	if detector == nil || policyEngine == nil {
		return out
	}
	policyCfg := policyEngine.Config()
	if policyCfg.Mode == PolicyModeOff {
		return out
	}

	segments := make([]BriefScrubSegmentFindings, 0, 1+len(in.ContextSnippets))
	var allFindings []Finding
	degraded := false

	briefRes := detector.Detect(ctx, in.Brief)
	if briefRes.ClassifierDegraded {
		degraded = true
	}
	segments = append(segments, BriefScrubSegmentFindings{
		SnippetIndex: -1,
		Text:         in.Brief,
		Findings:     briefRes.Findings,
	})
	allFindings = append(allFindings, briefRes.Findings...)

	for i, snippet := range in.ContextSnippets {
		if strings.TrimSpace(snippet) == "" {
			segments = append(segments, BriefScrubSegmentFindings{
				SnippetIndex: i,
				Text:         snippet,
			})
			continue
		}
		snipRes := detector.Detect(ctx, snippet)
		if snipRes.ClassifierDegraded {
			degraded = true
		}
		segments = append(segments, BriefScrubSegmentFindings{
			SnippetIndex: i,
			Text:         snippet,
			Findings:     snipRes.Findings,
		})
		allFindings = append(allFindings, snipRes.Findings...)
	}

	out.ClassifierDegraded = degraded
	out.Segments = segments

	if len(allFindings) == 0 {
		return out
	}

	decision := policyEngine.Evaluate(allFindings)
	needsConfirm := decision.Action == ActionBlock || (!in.SilentLevel1 && len(allFindings) > 0)

	// In Level 2 (confirm_required), use an ephemeral preview vault so no raw
	// secret enters liveVault until the owner explicitly approves escalation.
	targetVault := liveVault
	vaultSession := in.SessionID
	if needsConfirm || targetVault == nil {
		targetVault = NewVault(VaultConfig{})
		vaultSession = "escalation-preview"
	}

	scrubbedBrief, scrubbedSnippets, items, counts, totalMasked := applySegmentsWithVault(
		targetVault,
		vaultSession,
		segments,
		nil,
	)

	out.ScrubbedBrief = scrubbedBrief
	out.ScrubbedSnippets = scrubbedSnippets
	out.Items = items
	out.EntityCounts = counts
	out.TotalMasked = totalMasked

	if needsConfirm {
		out.Status = EscalationStatusConfirmRequired
		out.RiskTier = 2
		out.BlockReason = decision.Reason
		if out.BlockReason == "" {
			out.BlockReason = "confirmation_required_by_policy"
		}
		return out
	}

	out.Status = EscalationStatusReady
	out.RiskTier = 1
	return out
}

// FinalizeEscalationBrief applies an owner's approved selection (optionally
// excluding false-positive indices) directly into liveVault so the scrubbed
// brief can be dispatched to the target cloud runtime and rehydrated later.
func FinalizeEscalationBrief(
	liveVault *Vault,
	sessionID string,
	segments []BriefScrubSegmentFindings,
	unmaskedIndices []int,
) (scrubbedBrief string, scrubbedSnippets []string, counts map[string]int, totalMasked int) {
	excluded := make(map[int]struct{}, len(unmaskedIndices))
	for _, idx := range unmaskedIndices {
		excluded[idx] = struct{}{}
	}
	scrubbedBrief, scrubbedSnippets, _, counts, totalMasked = applySegmentsWithVault(
		liveVault,
		sessionID,
		segments,
		excluded,
	)
	return scrubbedBrief, scrubbedSnippets, counts, totalMasked
}

func applySegmentsWithVault(
	vault *Vault,
	sessionID string,
	segments []BriefScrubSegmentFindings,
	excludedIndices map[int]struct{},
) (
	scrubbedBrief string,
	scrubbedSnippets []string,
	items []EscalationFindingItem,
	counts map[string]int,
	totalMasked int,
) {
	counts = make(map[string]int)
	items = []EscalationFindingItem{}
	if len(segments) > 1 {
		scrubbedSnippets = make([]string, len(segments)-1)
	}

	globalIdx := 0
	for _, seg := range segments {
		normalized := normalizeSpans(seg.Findings, len(seg.Text))
		kept := make([]Finding, 0, len(normalized))
		for _, f := range normalized {
			idx := globalIdx
			globalIdx++
			if _, skip := excludedIndices[idx]; skip {
				continue
			}
			raw := seg.Text[f.Start:f.End]
			placeholder := vault.GetOrCreatePlaceholder(sessionID, f.Category, raw)
			kept = append(kept, f)
			counts[string(f.Category)]++
			items = append(items, EscalationFindingItem{
				Index:           idx,
				Category:        f.Category,
				Label:           f.Label,
				Placeholder:     placeholder,
				Risk:            f.Risk,
				Source:          f.Source,
				Confidence:      f.Confidence,
				RedactedPreview: RedactPreviewForCard(f.Category, raw),
				MaskedByDefault: true,
				SnippetIndex:    seg.SnippetIndex,
			})
		}
		scrubbed, replaced := vault.Pseudonymize(sessionID, seg.Text, kept)
		totalMasked += replaced
		if seg.SnippetIndex < 0 {
			scrubbedBrief = scrubbed
		} else if seg.SnippetIndex < len(scrubbedSnippets) {
			scrubbedSnippets[seg.SnippetIndex] = scrubbed
		}
	}
	return scrubbedBrief, scrubbedSnippets, items, counts, totalMasked
}

// RedactPreviewForCard generates a non-reversible visual cue for the Room
// DecisionCard so the owner can verify what matched without exposing secrets.
func RedactPreviewForCard(cat EntityCategory, raw string) string {
	switch cat {
	case CategoryPrivateKey:
		return "[private key]"
	case CategoryContract:
		return "[contract excerpt]"
	case CategorySourceCode:
		return "[source excerpt]"
	}
	trimmed := strings.TrimSpace(raw)
	n := utf8.RuneCountInString(trimmed)
	if n <= 6 {
		return "****"
	}
	runes := []rune(trimmed)
	if n <= 12 {
		return string(runes[:2]) + "****" + string(runes[n-2:])
	}
	return string(runes[:3]) + "****" + string(runes[n-3:])
}
