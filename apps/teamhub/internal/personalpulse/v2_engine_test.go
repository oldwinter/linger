package personalpulse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type captureSynthesizer struct {
	lastReq SynthesisRequest
	rawJSON string
	err     error
	calls   int
}

func (c *captureSynthesizer) SynthesizeJSON(_ context.Context, req SynthesisRequest) (json.RawMessage, error) {
	c.calls++
	c.lastReq = req
	if c.err != nil {
		return nil, c.err
	}
	return json.RawMessage(c.rawJSON), nil
}

func TestOutputMatchesLocaleAllowsMixedChineseAndTechnicalTerms(t *testing.T) {
	t.Parallel()

	mixedCases := []string{
		"PR #2645 TypeScript PostgreSQL GitHub LingerX Notion \u63a8\u8350\u5f15\u64ce\u91cd\u6784",
		"\u5df2\u5b8c\u6210 TypeScript \u4e0e PostgreSQL \u8fc1\u79fb\uff0c\u53ef\u4ee5\u7ee7\u7eed PR #2645 \u590d\u6838",
		"\u53bb Notion \u548c GitHub \u786e\u8ba4 LingerX v2 \u53d1\u5e03\u6e05\u5355",
		"\u66f4\u65b0 GraphQL / OpenAPI \u63a5\u53e3\u6587\u6863",
	}
	for _, tc := range mixedCases {
		if !OutputMatchesLocale(LocaleZhCN, tc) {
			t.Errorf("expected mixed Chinese+tech text to PASS zh-CN locale guard, failed for %q", tc)
		}
	}

	englishLeaks := []string{
		"Action needed: verify local proof for goal checkpoints",
		"Good morning, this is your LingerX workspace summary.",
		"Follow up on PR #2645 TypeScript PostgreSQL migration",
		"Next step: check GitHub CI status",
	}
	for _, tc := range englishLeaks {
		if OutputMatchesLocale(LocaleZhCN, tc) {
			t.Errorf("expected pure English text to FAIL zh-CN locale guard, passed for %q", tc)
		}
	}

	// Verify accounts.generation_language precedence in ResolveLocaleWithAccount.
	if got := ResolveLocaleWithAccount("", "zh-CN", "en-US", "pure english sample"); got != LocaleZhCN {
		t.Fatalf("expected accounts.generation_language zh-CN to override Accept-Language, got %s", got)
	}
	if got := ResolveLocaleWithAccount("en", "zh-CN", "zh-CN"); got != LocaleEn {
		t.Fatalf("expected explicit locale en to override account language, got %s", got)
	}
	if got := ResolveLocaleWithAccount("", "", "zh-CN,zh;q=0.9"); got != LocaleZhCN {
		t.Fatalf("expected Accept-Language fallback to zh-CN, got %s", got)
	}
}

func TestOfflineFallbackCatalogHasZeroBannedJargon(t *testing.T) {
	t.Parallel()

	formatWithSamples := func(tmpl string) string {
		s := tmpl
		replacements := []struct{ old, new string }{
			{"%[1]s", "Sample Topic"},
			{"%[2]d", "2"},
			{"%d%%", "75%"},
			{"%%", "%"},
			{"%d", "3"},
			{"%s", "Sample Item"},
		}
		for _, r := range replacements {
			s = strings.ReplaceAll(s, r.old, r.new)
		}
		return s
	}

	for _, pair := range []struct {
		name string
		copy pulseStrings
	}{
		{name: "zh-CN", copy: pulseCopyZhCN},
		{name: "en", copy: pulseCopyEn},
	} {
		v := reflect.ValueOf(pair.copy)
		vt := v.Type()
		for i := 0; i < v.NumField(); i++ {
			field := vt.Field(i)
			if field.Type.Kind() != reflect.String {
				continue
			}
			rendered := formatWithSamples(v.Field(i).String())
			if bad, phrase := ContainsBannedJargon(rendered); bad {
				t.Errorf("offline fallback catalog %s.%s contains banned jargon %q in %q",
					pair.name, field.Name, phrase, rendered)
			}
		}
	}

	// Verify ContainsBannedJargon actively detects every blueprint banlist category.
	bannedSamples := []string{
		"\u8bf7\u6309\u9a8c\u6536\u6807\u51c6\u5c01\u5b58\u8bc1\u636e",
		"\u5de5\u4f5c\u9879\u5c1a\u672a\u95ed\u73af\uff0c\u5efa\u8bae\u6c89\u6dc0\u5230\u77e5\u8bc6\u5e93",
		"\u68c0\u6d4b\u5230\u8de8\u6e90\u4e3b\u9898\u5171\u632f\uff0c\u8bf7\u63d0\u70bc\u672c\u5730\u4fe1\u53f7",
		"\u751f\u6d3b\u70bc\u91d1\u4e2d\u53d1\u73b0\u6f5c\u6d41\u4e0e\u591c\u95f4\u53cd\u520d\u9759\u9ed8\u7ebf\u7d22",
		"\u5951\u5408\u5ea6 84% \u7ec8\u5c40\u7ed3\u679c \u6267\u884c\u8fb9\u754c \u62a4\u680f \u4e0b\u8fbe\u8f6c\u5411",
		"\u5f53\u524d\u6709 2 \u4e2a\u8fdb\u884c\u4e2d\u76ee\u6807\u30011 \u9879\u5df2\u9501\u5b9a\u6807\u51c6",
		"Verification digest sha256:a1b2c3d4e5f6 ready",
	}
	for _, sample := range bannedSamples {
		if bad, _ := ContainsBannedJargon(sample); !bad {
			t.Errorf("expected ContainsBannedJargon to catch %q", sample)
		}
	}
}

func TestSemanticClusteringAvoidsTwoGramSnowballAndEvictsResolvedItems(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)

	// Three signals: A and B share an explicit wiki anchor ("projects/pulse-v2")
	// and MUST cluster together; C only shares generic bridge tokens with B and
	// has a completely distinct topic anchor ("people/finance-audit") so it MUST
	// NOT snowball into cluster A+B.
	sigA := PulseSignal{
		EvidenceID:         "meeting:cap_1",
		SourceKind:         "meeting_memo",
		Title:              "Pulse v2 async synthesis timeout budget",
		Body:               "Raise timeout to 90s for [[projects/pulse-v2]] synthesis worker.",
		Date:               "2026-12-27",
		At:                 now.Add(-2 * time.Hour),
		UrgencyBoost:       10,
		Evidence:           EvidenceItem{Label: "Meeting memo", Kind: "meeting_memo", Ref: "meeting:cap_1", Date: "2026-12-27"},
		EntityAnchors:      []string{"wiki:projects/pulse-v2"},
		WikiPageRefs:       []string{"projects/pulse-v2"},
		TopicSignature:     computeSemanticTopicSignature("Pulse v2 async synthesis", []string{"wiki:projects/pulse-v2"}, []string{"projects/pulse-v2"}),
		SeedTokens:         tokenizeSignalText("Pulse v2 async synthesis timeout budget"),
		SuggestionCategory: "connection",
	}
	sigB := PulseSignal{
		EvidenceID:         "wiki:doc_pulse",
		SourceKind:         "wiki",
		Title:              "Pulse v2 rollout checklist and Q4 budget review",
		Body:               "Track rollout milestones in projects/pulse-v2 and align budget.",
		Date:               "2026-12-27",
		At:                 now.Add(-3 * time.Hour),
		UrgencyBoost:       8,
		Evidence:           EvidenceItem{Label: "Wiki page", Kind: "wiki", Ref: "wiki:doc_pulse", Date: "2026-12-27"},
		EntityAnchors:      []string{"wiki:projects/pulse-v2"},
		WikiPageRefs:       []string{"projects/pulse-v2"},
		TopicSignature:     computeSemanticTopicSignature("Pulse v2 rollout", []string{"wiki:projects/pulse-v2"}, []string{"projects/pulse-v2"}),
		SeedTokens:         tokenizeSignalText("Pulse v2 rollout checklist Q4 budget review"),
		SuggestionCategory: "wiki_gap",
	}
	sigC := PulseSignal{
		EvidenceID:         "tracking:ti_travel",
		SourceKind:         "tracking_item",
		Title:              "Q4 budget review for Tokyo travel reimbursement",
		Body:               "Submit airline receipts and hotel invoices for Q4 budget review.",
		Date:               "2026-12-27",
		At:                 now.Add(-1 * time.Hour),
		UrgencyBoost:       7,
		Evidence:           EvidenceItem{Label: "Tracking item", Kind: "tracking_item", Ref: "tracking:ti_travel", Date: "2026-12-27"},
		EntityAnchors:      []string{"person:finance-team"},
		TopicSignature:     computeSemanticTopicSignature("Tokyo travel reimbursement", []string{"person:finance-team"}, nil),
		SeedTokens:         tokenizeSignalText("Q4 budget review Tokyo travel reimbursement airline receipts"),
		SuggestionCategory: "errand",
	}
	// Resolved signal that matches CompiledMemory.ResolvedItems -> MUST be evicted!
	sigResolved := PulseSignal{
		EvidenceID:         "tracking:ti_done_dns",
		SourceKind:         "tracking_item",
		Title:              "Rotate staging SSL certificate",
		Body:               "Renew and deploy staging SSL certificate before Friday.",
		Date:               "2026-12-26",
		At:                 now.Add(-4 * time.Hour),
		UrgencyBoost:       12,
		Evidence:           EvidenceItem{Label: "Tracking item", Kind: "tracking_item", Ref: "tracking:ti_done_dns", Date: "2026-12-26"},
		TopicSignature:     computeSemanticTopicSignature("Rotate staging SSL certificate", nil, nil),
		SeedTokens:         tokenizeSignalText("Rotate staging SSL certificate"),
		SuggestionCategory: "errand",
	}

	fabric := &ContextFabric{
		Locale: LocaleEn,
		CompiledMemory: CompiledMemoryDigest{
			ResolvedItems: []string{"Rotate staging SSL certificate"},
		},
		WorkItems: []store.ListRecentOwnerWorkItemsForPulseRow{},
	}
	resolved := buildResolvedIndex(fabric)
	gate := buildSuppressionGate(fabric, now)

	clusters := buildSemanticTopicClusters([]PulseSignal{sigA, sigB, sigC, sigResolved}, resolved, gate, now, 10)
	if len(clusters) != 2 {
		t.Fatalf("expected 2 distinct semantic clusters (A+B grouped, C separate, resolved evicted), got %d: %+v", len(clusters), clusters)
	}

	var foundPulseCluster, foundTravelCluster bool
	for _, cl := range clusters {
		for _, s := range cl.Signals {
			if s.EvidenceID == "tracking:ti_done_dns" {
				t.Fatalf("resolved item %q was not evicted from topic clusters", s.Title)
			}
		}
		if len(cl.Signals) == 2 {
			ids := cl.Signals[0].EvidenceID + "," + cl.Signals[1].EvidenceID
			if strings.Contains(ids, "meeting:cap_1") && strings.Contains(ids, "wiki:doc_pulse") {
				foundPulseCluster = true
			}
			if strings.Contains(ids, "tracking:ti_travel") {
				t.Fatalf("snowball drift: unrelated travel signal merged into pulse cluster: %s", ids)
			}
		}
		if len(cl.Signals) == 1 && cl.Signals[0].EvidenceID == "tracking:ti_travel" {
			foundTravelCluster = true
		}
	}
	if !foundPulseCluster || !foundTravelCluster {
		t.Fatalf("expected both Pulse (A+B) and Travel (C) clusters, got pulse=%v travel=%v", foundPulseCluster, foundTravelCluster)
	}
}

func TestSuppressionGateEnforcesCooldownFatigueGuidelinesAndActionHomeParity(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)
	dismissedSig := computeSemanticTopicSignature("Migrate legacy billing cron", nil, nil)
	fatiguedSig := computeSemanticTopicSignature("Clean old S3 staging buckets", nil, nil)
	boostedSig := computeSemanticTopicSignature("Launch Personal Pulse v2", nil, nil)

	fabric := &ContextFabric{
		Locale: LocaleEn,
		Curation: Curation{
			FocusPrompt: "Focus on Launch Personal Pulse v2 release readiness",
			MutedTopics: []string{"newsletter digest"},
		},
		Ideas: []Idea{
			{
				ID:             "idea_dismissed_1",
				Status:         "dismissed",
				Title:          "Migrate legacy billing cron",
				Summary:        "Move old billing cron script to River.",
				TopicSignature: dismissedSig,
			},
		},
		Suppressions: []SuppressionEntry{
			{
				TopicKey:        fatiguedSig,
				EntityAnchors:   []string{"bucket:s3-staging"},
				Reason:          "exposure_fatigue",
				ExposureCount:   2,
				SuppressedUntil: now.AddDate(0, 0, 7),
			},
		},
		RuleBook: proactive.RuleBook{
			Rules: []proactive.Rule{
				{ID: "r1", Status: proactive.RuleActive, Text: "marketing standup -> stay silent"},
				{ID: "r2", Status: proactive.RuleActive, Text: "production outage -> tell now"},
			},
		},
		ActionHomeMutes: []ActionHomeMute{
			{RuleKey: "automation_noise", Category: "automation", Label: "nightly lint bot"},
		},
	}

	gate := buildSuppressionGate(fabric, now)

	// 1. Dismissed idea topic blocked even under a brand-new source_key.
	if sup, reason := gate.IsSuppressed(dismissedSig, nil, "Legacy billing cron cleanup", "Rewrite billing cron", ""); !sup || reason != "dismissed" {
		t.Fatalf("expected dismissed topic suppressed with reason=dismissed, got sup=%v reason=%q", sup, reason)
	}
	// 2. 2-edition exposure fatigue suppressed (both by topicSig and entity anchor).
	if sup, reason := gate.IsSuppressed(fatiguedSig, nil, "Clean old S3 staging buckets", "", ""); !sup || reason != "exposure_fatigue" {
		t.Fatalf("expected exposure_fatigue suppression, got sup=%v reason=%q", sup, reason)
	}
	if sup, reason := gate.IsSuppressed("topic:other", []string{"bucket:s3-staging"}, "Unrelated title", "", ""); !sup || reason != "suppressed_anchor" {
		t.Fatalf("expected entity anchor suppression, got sup=%v reason=%q", sup, reason)
	}
	// 3. Curation muted_topics suppressed.
	if sup, reason := gate.IsSuppressed("topic:nl", nil, "Weekly newsletter digest", "Curated newsletter digest", ""); !sup || reason != "muted_topic" {
		t.Fatalf("expected muted_topic suppression, got sup=%v reason=%q", sup, reason)
	}
	// 4. Proactive stay_silent rule suppressed.
	if sup, reason := gate.IsSuppressed("topic:mkt", nil, "Marketing standup notes", "Notes from marketing standup", ""); !sup || reason != "proactive_stay_silent" {
		t.Fatalf("expected proactive_stay_silent suppression, got sup=%v reason=%q", sup, reason)
	}
	// 5. ActionHome mute parity (both by category and label).
	if sup, reason := gate.IsSuppressed("topic:auto", nil, "Some automation job", "", "automation"); !sup || reason != "actionhome_muted" {
		t.Fatalf("expected actionhome_muted by category, got sup=%v reason=%q", sup, reason)
	}
	if sup, reason := gate.IsSuppressed("topic:bot", nil, "Check nightly lint bot output", "", ""); !sup || reason != "actionhome_muted" {
		t.Fatalf("expected actionhome_muted by label, got sup=%v reason=%q", sup, reason)
	}
	// 6. Focus prompt + proactive remind_directly boost matching items cleanly.
	boost, _ := gate.FocusAndGuidelineBoost(boostedSig, "Launch Personal Pulse v2", "Final production outage verification")
	if boost < 20 {
		t.Fatalf("expected strong focus+guideline boost >= 20, got %d", boost)
	}
}

func TestFullEditionSynthesisDropsHallucinatedEvidenceCleansJargonAndInjectsCurationPrompt(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 8, 30, 0, 0, time.UTC)
	fabric := &ContextFabric{
		TenantID:        "ten_1",
		OwnerActorID:    "actor_1",
		Locale:          LocaleZhCN,
		UserProfileCard: "Senior systems architect focusing on LingerX Personal Pulse v2 and PostgreSQL reliability.",
		Curation: Curation{
			FocusPrompt: "\u8fd9\u5468\u91cd\u70b9\u5173\u6ce8 PR #2645 \u548c PostgreSQL \u8fc1\u79fb",
			MutedTopics: []string{"\u5468\u62a5\u6a21\u677f"},
		},
		RuleBook: proactive.RuleBook{
			Rules: []proactive.Rule{
				{ID: "rule_1", Status: proactive.RuleActive, Text: "\u53d1\u5e03\u963b\u585e -> \u7acb\u5373\u63d0\u9192"},
			},
		},
		CompiledMemory: CompiledMemoryDigest{
			TomorrowFocus:   []string{"\u786e\u8ba4 PR #2645 \u7684 TypeScript \u63a5\u53e3"},
			UnresolvedItems: []string{"\u5b8c\u6210 Personal Pulse v2 \u96c6\u6210\u6d4b\u8bd5"},
			ResolvedItems:   []string{"\u4fee\u590d\u65e7\u7248 CSS \u6837\u5f0f"},
		},
		Goals: []Goal{
			{
				ID:                  "goal_1",
				Title:               "\u4e0a\u7ebf Personal Pulse v2",
				Status:              "active",
				Health:              "on_track",
				ProgressPercent:     50,
				RecommendedNextStep: "\u8dd1\u5b8c PostgreSQL \u6d4b\u8bd5",
			},
		},
	}

	fallbackBundle := PersistedEditionBundle{
		EditionDay:       "2026-12-27",
		Locale:           "zh-CN",
		EditionSlot:      "morning",
		Headline:         "\u65e9\u4e0a\u597d\uff0c\u4eca\u5929\u6709 2 \u4ef6\u4e8b\u503c\u5f97\u5148\u770b\u4e00\u773c",
		SummaryNarration: "\u65e9\u4e0a\u597d\uff0c\u5148\u770b PR #2645 \u548c PostgreSQL \u8fc1\u79fb\u3002",
		Highlights:       []string{"\u786e\u8ba4 PR #2645"},
		CuratedCards: []MomentItem{
			{
				Key:            "card_real",
				Category:       "needs_you",
				Kind:           "tracking_commitment",
				Title:          "\u786e\u8ba4 PR #2645 \u548c PostgreSQL \u8fc1\u79fb",
				Summary:        "\u9700\u8981\u5728\u4e0a\u5348\u5b8c\u6210 TypeScript \u4e0e Go \u5951\u7ea6\u5bf9\u9f50\u3002",
				SourceLabel:    "\u627f\u8bfa\u8ddf\u8fdb",
				SourceRef:      "tracking:ti_real",
				TopicSignature: "topic:real",
				Timestamp:      now,
				EvidenceRefs: []EvidenceItem{
					{Label: "PR #2645 checklist", Kind: "tracking_item", Ref: "tracking:ti_real", Date: "2026-12-27"},
				},
			},
			{
				Key:            "card_hallucinated_target",
				Category:       "agent_work",
				Kind:           "wiki_update",
				Title:          "\u68c0\u67e5 Wiki \u8bb0\u5f55",
				Summary:        "Wiki \u4e2d\u6709\u6700\u65b0\u8bbe\u8ba1\u8ba8\u8bba\u3002",
				SourceLabel:    "\u4e2a\u4eba Wiki",
				SourceRef:      "wiki:doc_1",
				TopicSignature: "topic:wiki1",
				Timestamp:      now,
				EvidenceRefs: []EvidenceItem{
					{Label: "Wiki design doc", Kind: "wiki", Ref: "wiki:doc_1", Date: "2026-12-27"},
				},
			},
		},
		IdeaSuggestions: []candidateIdea{
			{
				SourceKey:          "idea:real_1",
				OriginKind:         "tracking_item",
				SuggestionCategory: "errand",
				Title:              "\u8865\u9f50 PostgreSQL \u96c6\u6210\u6d4b\u8bd5",
				Summary:            "\u7528\u771f\u5b9e PostgreSQL 17 \u9a8c\u8bc1\u6240\u6709\u9694\u79bb\u67e5\u8be2\u3002",
				WhyNow:             "\u4eca\u5929\u5c31\u8981\u51bb\u7ed3 Wave 1 \u5951\u7ea6\u3002",
				SuggestedFirstStep: "\u8fd0\u884c with-test-database.sh",
				RunPrompt:          "\u5e2e\u6211\u8dd1\u4e00\u904d Personal Pulse v2 \u7684 PostgreSQL 17 \u96c6\u6210\u6d4b\u8bd5",
				Evidence:           []EvidenceItem{{Label: "PR #2645 checklist", Kind: "tracking_item", Ref: "tracking:ti_real", Date: "2026-12-27"}},
			},
		},
		GoalRecommendations: []GoalRecommendation{
			{
				SourceKey:   "rec:real_1",
				Title:       "\u5b8c\u6210 Personal Pulse v2 \u53d1\u5e03",
				Outcome:     "\u65b0\u5f15\u64ce\u7a33\u5b9a\u4e0a\u7ebf",
				Rationale:   "\u591a\u4e2a\u6765\u6e90\u90fd\u6307\u5411\u8fd9\u4e2a\u91cc\u7a0b\u7891\u3002",
				Cadence:     "weekly",
				Checkpoints: []string{"\u5b8c\u6210 Wave 1 \u540e\u7aef"},
				Evidence:    []EvidenceItem{{Label: "PR #2645 checklist", Kind: "tracking_item", Ref: "tracking:ti_real", Date: "2026-12-27"}},
			},
		},
		ActiveGoalNudges: map[string]string{
			"goal_1": "\u8dd1\u5b8c PostgreSQL \u6d4b\u8bd5",
		},
		GenerationSource: GenerationSourceFallback,
		GeneratedAt:      now,
	}

	// Mock LLM returns:
	// - card_real: grounded (tracking:ti_real) with mixed Chinese + TypeScript/PR #2645 AND one soft jargon word ("work item" in zh) to verify anti-jargon rewrite!
	// - card_hallucinated_target: cites NON-EXISTENT evidence_id "fabricated:999" -> MUST BE DROPPED!
	// - idea:real_1: grounded (tracking:ti_real) -> KEPT with custom run_prompt!
	// - idea_fake: cites NON-EXISTENT evidence_id -> DROPPED!
	// - active_goal_nudges: warm coach nudge for goal_1!
	llmJSON, _ := json.Marshal(llmFullEditionPayload{
		Headline:         "\u4eca\u5929\u5148\u641e\u5b9a PR #2645 \u548c PostgreSQL \u8fc1\u79fb",
		SummaryNarration: "\u65e9\u4e0a\u597d\uff0cPR #2645 \u7684 TypeScript \u4e0e PostgreSQL \u6539\u52a8\u5df2\u7ecf\u5c31\u7eea\uff0c\u4eca\u5929\u5148\u628a\u96c6\u6210\u6d4b\u8bd5\u8dd1\u7eff\u5c31\u53ef\u4ee5\u6536\u5c3e\u3002",
		Highlights:       []string{"\u786e\u8ba4 PR #2645 TypeScript \u5951\u7ea6"},
		Cards: []llmSynthesizedCard{
			{
				CardKey:     "card_real",
				Title:       "\u63a8\u8fdb PR #2645 \u7684 PostgreSQL \u5de5\u4f5c\u9879", // contains banned zh jargon ("work item") -> rewritten to natural zh ("task")
				Summary:     "\u4f60\u4e4b\u524d\u8bb0\u4e0b\u8981\u5b8c\u6210 TypeScript \u548c PostgreSQL \u9a8c\u8bc1\uff0c\u73b0\u5728\u53ef\u4ee5\u76f4\u63a5\u8dd1\u6d4b\u8bd5\u3002",
				ActionLabel: "\u8ba9\u52a9\u624b\u5148\u505a",
				ActionKind:  "delegate_agent",
				RunPrompt:   "\u5e2e\u6211\u8fd0\u884c PR #2645 \u7684 PostgreSQL \u96c6\u6210\u6d4b\u8bd5",
				EvidenceIDs: []string{"tracking:ti_real"},
			},
			{
				CardKey:     "card_hallucinated_target",
				Title:       "\u51ed\u7a7a\u634f\u9020\u7684\u4f1a\u8bae\u5b89\u6392",
				Summary:     "\u4e0b\u5348 4 \u70b9\u6709\u4e00\u4e2a\u4e0d\u5b58\u5728\u7684\u5ba2\u6237\u8bc4\u5ba1\u3002",
				ActionLabel: "\u53bb\u5904\u7406",
				ActionKind:  "open",
				EvidenceIDs: []string{"fabricated:999"},
			},
		},
		IdeaSuggestions: []llmSynthesizedIdea{
			{
				SourceKey:          "idea:real_1",
				Title:              "\u987a\u624b\u8dd1\u5b8c PostgreSQL 17 \u5168\u91cf\u6d4b\u8bd5",
				Summary:            "\u5728\u63d0\u4ea4 PR #2645 \u524d\u9a8c\u8bc1\u6240\u6709\u79df\u6237\u9694\u79bb\u67e5\u8be2\u3002",
				WhyNow:             "\u4eca\u5929\u5c31\u8981\u51bb\u7ed3 Wave 1 \u5951\u7ea6\u3002",
				SuggestedFirstStep: "\u8fd0\u884c with-test-database.sh",
				SuggestionCategory: "errand",
				RunPrompt:          "\u8bf7\u5e2e\u6211\u6267\u884c PostgreSQL 17 \u96c6\u6210\u6d4b\u8bd5\u5e76\u6c47\u603b\u7ed3\u679c",
				Tags:               []string{"PostgreSQL", "PR #2645"},
				EvidenceIDs:        []string{"tracking:ti_real"},
			},
			{
				SourceKey:          "idea:hallucinated",
				Title:              "\u5e7b\u89c9\u70b9\u5b50",
				Summary:            "\u4e0d\u5b58\u5728\u7684\u51fa\u5904",
				WhyNow:             "\u73b0\u5728",
				SuggestedFirstStep: "\u505a",
				SuggestionCategory: "errand",
				RunPrompt:          "\u505a",
				Tags:               []string{"fake"},
				EvidenceIDs:        []string{"does_not_exist"},
			},
		},
		GoalRecommendations: []llmSynthesizedGoal{
			{
				SourceKey:   "rec:real_1",
				Title:       "\u628a Personal Pulse v2 \u540e\u7aef\u7a33\u5b9a\u4ea4\u4ed8",
				Outcome:     "\u6240\u6709\u96c6\u6210\u6d4b\u8bd5\u4e0e\u5951\u7ea6\u68c0\u67e5\u5168\u7eff",
				Rationale:   "\u5f53\u524d\u6240\u6709\u91cd\u70b9\u4efb\u52a1\u90fd\u56f4\u7ed5 PR #2645 \u5c55\u5f00\u3002",
				Checkpoints: []string{"\u8dd1\u901a PostgreSQL 17 \u96c6\u6210\u6d4b\u8bd5", "\u51bb\u7ed3 Wave 1 \u5951\u7ea6\u6587\u6863"},
				EvidenceIDs: []string{"tracking:ti_real"},
			},
		},
		ActiveGoalNudges: []llmActiveGoalNudge{
			{
				GoalID:        "goal_1",
				NextStepNudge: "\u4eca\u5929\u53ea\u9700\u8981\u5148\u628a PostgreSQL \u6d4b\u8bd5\u8dd1\u901a\uff0c\u5176\u4f59\u90fd\u5df2\u5c31\u7eea\u3002",
			},
		},
	})

	synth := &captureSynthesizer{rawJSON: string(llmJSON)}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	result := synthesizeFullEditionWithLLM(context.Background(), synth, logger, fabric, nil, fallbackBundle, true)

	if synth.calls != 1 {
		t.Fatalf("expected 1 LLM call, got %d", synth.calls)
	}
	if !synth.lastReq.AllowRuntimeFallback {
		t.Fatalf("expected AllowRuntimeFallback=true (deadlock lifted)")
	}
	// Verify curation focus, muted topics, active proactive rules, user profile, and compiled memory were fed into prompt!
	for _, want := range []string{
		"user_profile_card",
		"user_curation_and_preferences",
		"compiled_memory_digest",
		"PR #2645",
		"\u5468\u62a5\u6a21\u677f",
		"\u53d1\u5e03\u963b\u585e",
		"Senior systems architect",
	} {
		if !strings.Contains(synth.lastReq.UserInput, want) {
			t.Errorf("expected LLM user prompt to contain %q, got:\n%s", want, synth.lastReq.UserInput)
		}
	}

	if result.GenerationSource != GenerationSourceLLM {
		t.Fatalf("expected generation_source=llm, got %s (fallback_reason=%s)", result.GenerationSource, result.FallbackReason)
	}
	if result.DroppedUngrounded < 2 {
		t.Fatalf("expected at least 2 ungrounded hallucinated items dropped (1 card + 1 idea), got %d", result.DroppedUngrounded)
	}
	if result.JargonRewrites < 1 {
		t.Fatalf("expected anti-jargon guard to rewrite banned phrase, got JargonRewrites=%d", result.JargonRewrites)
	}
	if len(result.CuratedCards) != 1 || result.CuratedCards[0].Key != "card_real" {
		t.Fatalf("expected only grounded card_real to survive, got %+v", result.CuratedCards)
	}
	if bad, phrase := ContainsBannedJargon(result.CuratedCards[0].Title); bad {
		t.Fatalf("card title still contains banned jargon %q: %q", phrase, result.CuratedCards[0].Title)
	}
	if len(result.IdeaSuggestions) != 1 || result.IdeaSuggestions[0].SourceKey != "idea:real_1" {
		t.Fatalf("expected only grounded idea:real_1 to survive, got %+v", result.IdeaSuggestions)
	}
	if !strings.Contains(result.IdeaSuggestions[0].RunPrompt, "PostgreSQL 17") {
		t.Fatalf("expected synthesized run_prompt preserved, got %q", result.IdeaSuggestions[0].RunPrompt)
	}
	if !strings.Contains(result.ActiveGoalNudges["goal_1"], "PostgreSQL") {
		t.Fatalf("expected active goal coaching nudge persisted, got %+v", result.ActiveGoalNudges)
	}
}

func TestCuratedMomentsHardQuotaAndSingleCardPerTopic(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)
	items := make([]MomentItem, 0, 10)
	// Two items sharing the SAME topic_signature (only the top-ranked one should enter curated).
	items = append(items,
		MomentItem{Key: "m_dup_1", Title: "Deploy release train", TopicSignature: "topic:release", PriorityScore: 450, Timestamp: now},
		MomentItem{Key: "m_dup_2", Title: "Deploy release train reminder", TopicSignature: "topic:release", PriorityScore: 440, Timestamp: now},
	)
	for i := 0; i < 7; i++ {
		items = append(items, MomentItem{
			Key:            fmt.Sprintf("m_unique_%d", i),
			Title:          fmt.Sprintf("Distinct matter %d", i),
			TopicSignature: fmt.Sprintf("topic:distinct_%d", i),
			PriorityScore:  400 - i*10,
			Timestamp:      now,
		})
	}

	curated, overflow := partitionCuratedMoments(items, MaxCuratedMomentsPerEdition)
	if len(curated) != MaxCuratedMomentsPerEdition {
		t.Fatalf("expected curated len=%d, got %d", MaxCuratedMomentsPerEdition, len(curated))
	}
	// 9 input items with 1 duplicate topic = 8 unique topics -> 5 curated + 3 overflow (duplicate dropped completely).
	expectedOverflow := len(items) - 1 - MaxCuratedMomentsPerEdition
	if len(overflow) != expectedOverflow {
		t.Fatalf("expected overflow len=%d (duplicate topic excluded everywhere), got %d", expectedOverflow, len(overflow))
	}
	seenTopics := make(map[string]bool)
	for _, card := range append(append([]MomentItem{}, curated...), overflow...) {
		if seenTopics[card.TopicSignature] {
			t.Fatalf("duplicate topic_signature %q across moments + overflow_moments", card.TopicSignature)
		}
		seenTopics[card.TopicSignature] = true
	}
}

func TestValidateEvidenceIDsValidatesAllClaimedIDsPastCap(t *testing.T) {
	t.Parallel()

	catalog := make(map[string]EvidenceItem, 10)
	valid10 := make([]string, 0, 10)
	for i := 1; i <= 10; i++ {
		id := fmt.Sprintf("ev_%d", i)
		catalog[id] = EvidenceItem{Label: fmt.Sprintf("Evidence %d", i), Kind: "tracking_item", Ref: id}
		valid10 = append(valid10, id)
	}

	// 8 valid IDs followed by a fabricated 9th ID MUST fail validation!
	withHallucinated9th := append(append([]string{}, valid10[:8]...), "fabricated:9th")
	if resolved, ok := ValidateEvidenceIDs(withHallucinated9th, catalog); ok || len(resolved) != 0 {
		t.Fatalf("expected ValidateEvidenceIDs to reject fabricated 9th ID, got ok=%v len=%d", ok, len(resolved))
	}

	// 10 valid IDs MUST pass and cap returned deduplicated evidence to 8.
	resolved, ok := ValidateEvidenceIDs(valid10, catalog)
	if !ok || len(resolved) != 8 {
		t.Fatalf("expected 10 valid IDs to pass and cap at 8, got ok=%v len=%d", ok, len(resolved))
	}
}

func TestSynthesizeJobArgsDeduplicatesReasonsAndForce(t *testing.T) {
	t.Parallel()

	args := SynthesizeJobArgs{
		TenantID:     "ten_1",
		OwnerActorID: "actor_1",
		EditionDay:   "2026-12-27",
		Locale:       "zh-CN",
	}
	raw, err := json.Marshal(args)
	if err != nil {
		t.Fatalf("marshal SynthesizeJobArgs: %v", err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatalf("unmarshal SynthesizeJobArgs: %v", err)
	}
	if len(fields) != 4 {
		t.Fatalf("expected strictly 4 canonical unique fields in SynthesizeJobArgs, got %v", fields)
	}
	for _, forbidden := range []string{"force", "reason"} {
		if _, exists := fields[forbidden]; exists {
			t.Fatalf("SynthesizeJobArgs must not serialize mutable %q in ByArgs unique key", forbidden)
		}
	}
}

type stubSynthesisRunner struct {
	err          error
	requestedAt  time.Time
	hasRequested bool
	finalized    int
	finalReason  string
}

func (r *stubSynthesisRunner) SynthesizeAndPersistEdition(context.Context, SynthesisJobRequest) (SynthesisRunSummary, error) {
	return SynthesisRunSummary{}, r.err
}

func (r *stubSynthesisRunner) SynthesisRequestedAt(context.Context, string, string) (time.Time, bool, error) {
	return r.requestedAt, r.hasRequested, nil
}

func (r *stubSynthesisRunner) FinalizeDegradedSynthesis(_ context.Context, _ SynthesisJobRequest, reason string) error {
	r.finalized++
	r.finalReason = reason
	r.hasRequested = false
	return nil
}

func TestSynthesisWorkerSnoozesOnModelCallPendingAndOffline(t *testing.T) {
	t.Parallel()

	baseNow := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)

	for _, tc := range []struct {
		name           string
		err            error
		expectedReason string
	}{
		{name: "pending", err: roomagent.ErrModelCallPending, expectedReason: "model_call_pending"},
		{name: "offline", err: roomagent.ErrModelCallComputerOffline, expectedReason: "computer_offline"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runner := &stubSynthesisRunner{
				err:          tc.err,
				requestedAt:  baseNow,
				hasRequested: true,
			}
			now := baseNow.Add(60 * time.Second)
			worker := &synthesisWorker{
				runner: runner,
				logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
				nowFn:  func() time.Time { return now },
			}
			job := &river.Job[SynthesizeJobArgs]{
				JobRow: &rivertype.JobRow{CreatedAt: baseNow},
				Args: SynthesizeJobArgs{
					TenantID:     "ten_1",
					OwnerActorID: "actor_1",
					EditionDay:   "2026-12-27",
					Locale:       "zh-CN",
				},
			}

			// Within the 3-minute bounded retry window -> snooze cleanly for 30s.
			err := worker.Work(context.Background(), job)
			if err == nil {
				t.Fatalf("expected River JobSnooze error within bounded window, got nil")
			}
			var snoozeErr *river.JobSnoozeError
			if !errors.As(err, &snoozeErr) {
				t.Fatalf("expected *river.JobSnoozeError, got %T (%v)", err, err)
			}
			if snoozeErr.Duration != pendingModelCallSnooze {
				t.Fatalf("expected snooze duration %v, got %v", pendingModelCallSnooze, snoozeErr.Duration)
			}
			if runner.finalized != 0 {
				t.Fatalf("expected 0 finalizations while within retry window, got %d", runner.finalized)
			}

			// Past the 3-minute bounded retry window -> stop snoozing, finalize & clear watermark, release job!
			now = baseNow.Add(maxPendingSnoozeWindow + 10*time.Second)
			if err := worker.Work(context.Background(), job); err != nil {
				t.Fatalf("expected nil after bounded retry window exhaustion, got %v", err)
			}
			if runner.finalized != 1 || runner.finalReason != tc.expectedReason {
				t.Fatalf("expected FinalizeDegradedSynthesis called once with reason=%q, got count=%d reason=%q",
					tc.expectedReason, runner.finalized, runner.finalReason)
			}
			if runner.hasRequested {
				t.Fatalf("expected synthesis_requested_at cleared after retry exhaustion")
			}
		})
	}
}

func TestMultiParagraphDigestAndCompiledMemoryExtraction(t *testing.T) {
	t.Parallel()

	markdown := `---
title: Release Strategy
---
# Release Strategy

Line one is only a short header overview for quick indexing.

Paragraph two holds the real technical decision: switch PostgreSQL synthesis jobs to River QueueGeneration with a 90-second budget and keep [[people/lin-wei]] informed before Friday.

Paragraph three explains rollback steps and canary monitoring thresholds.`

	digest := extractMultiParagraphDigest(markdown, 4, maxWikiDigestRunes)
	if !strings.Contains(digest, "Paragraph two holds the real technical decision") {
		t.Fatalf("expected multi-paragraph digest to include paragraph 2 (not line-1 truncation), got %q", digest)
	}
	if !strings.Contains(digest, "Paragraph three explains rollback steps") {
		t.Fatalf("expected multi-paragraph digest to include paragraph 3, got %q", digest)
	}

	dailyMD := `# Daily Memory 2026-12-26

## Tomorrow Focus
- Finalize Personal Pulse v2 contract tests
- Review Anarlog speaker bindings with Lin Wei

## Unresolved Items
- Confirm migration numbering before opening PR

## Resolved Items
- Fixed CJK 2-gram snowball drift

## Patterns
- Morning engineering blocks produce highest focus`

	var compiled CompiledMemoryDigest
	mergeCompiledMemoryMarkdown(&compiled, "daily", "Daily 2026-12-26", dailyMD, "mem_daily_1", "2026-12-26")
	if len(compiled.TomorrowFocus) != 2 || len(compiled.UnresolvedItems) != 1 || len(compiled.ResolvedItems) != 1 || len(compiled.Patterns) != 1 {
		t.Fatalf("unexpected compiled memory extraction: %+v", compiled)
	}
}

func TestCompareSynthesisCursorTotalOrderAndScheduleDefaults(t *testing.T) {
	t.Parallel()

	t1 := time.Date(2026, 12, 26, 7, 0, 0, 0, time.UTC)
	t2 := t1.Add(time.Hour)
	ordered := []synthesisCursor{
		{hasGeneratedAt: false, tenantID: "ten_A", ownerActorID: "act_1"},
		{hasGeneratedAt: false, tenantID: "ten_A", ownerActorID: "act_2"},
		{hasGeneratedAt: false, tenantID: "ten_a", ownerActorID: "act_1"},
		{hasGeneratedAt: true, generatedAt: t1, tenantID: "ten_0", ownerActorID: "act_1"},
		{hasGeneratedAt: true, generatedAt: t1, tenantID: "ten_0", ownerActorID: "act_2"},
		{hasGeneratedAt: true, generatedAt: t2, tenantID: "ten_0", ownerActorID: "act_0"},
	}

	for i := range ordered {
		if got := compareSynthesisCursor(ordered[i], ordered[i]); got != 0 {
			t.Fatalf("compareSynthesisCursor(%d, %d) = %d, want 0", i, i, got)
		}
		for j := i + 1; j < len(ordered); j++ {
			if got := compareSynthesisCursor(ordered[i], ordered[j]); got >= 0 {
				t.Fatalf("expected ordered[%d] < ordered[%d], got %d", i, j, got)
			}
			if got := compareSynthesisCursor(ordered[j], ordered[i]); got <= 0 {
				t.Fatalf("expected ordered[%d] > ordered[%d], got %d", j, i, got)
			}
		}
	}

	svc := &Service{}
	pageSize, enqueueBudget, maxScanRows, startCursor := svc.synthesisScheduleConfig()
	if pageSize != defaultSynthesisPageSize || enqueueBudget != defaultSynthesisEnqueueBudget || maxScanRows != defaultSynthesisMaxScanRows || startCursor != nil {
		t.Fatalf("unexpected defaults: page=%d enqueue=%d scan=%d cursor=%v", pageSize, enqueueBudget, maxScanRows, startCursor)
	}

	svc.setSynthesisScheduleBudgets(200, 50, 80)
	pageSize, enqueueBudget, maxScanRows, _ = svc.synthesisScheduleConfig()
	if pageSize != 80 || enqueueBudget != 50 || maxScanRows != 80 {
		t.Fatalf("expected pageSize clamped to maxScanRows=80, got page=%d enqueue=%d scan=%d", pageSize, enqueueBudget, maxScanRows)
	}

	// Verify context cancellation while sweep lock is held returns ctx.Err().
	release, err := svc.acquireSynthesisSweepLock(context.Background())
	if err != nil {
		t.Fatalf("acquire lock: %v", err)
	}
	defer release()
	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := svc.acquireSynthesisSweepLock(cancelCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled while sweep lock held, got %v", err)
	}
}
