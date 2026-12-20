package personalpulse

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func containsHan(s string) bool {
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			return true
		}
	}
	return false
}

type stubSynthesizer struct {
	reply     json.RawMessage
	err       error
	lastReq   SynthesisRequest
	callCount int
}

func (s *stubSynthesizer) SynthesizeJSON(_ context.Context, req SynthesisRequest) (json.RawMessage, error) {
	s.lastReq = req
	s.callCount++
	if s.err != nil {
		return nil, s.err
	}
	return s.reply, nil
}

func TestResolveLocalePrecedenceAndContentDetection(t *testing.T) {
	t.Parallel()

	// 1. Explicit locale wins over Accept-Language and content.
	if got := ResolveLocale("zh-CN", "en-US,en;q=0.9", "English content"); got != LocaleZhCN {
		t.Fatalf("explicit zh-CN got %s want zh-CN", got)
	}
	if got := ResolveLocale("en", "zh-CN,zh;q=0.9", "\u4e2d\u6587\u5185\u5bb9\u6d4b\u8bd5"); got != LocaleEn {
		t.Fatalf("explicit en got %s want en", got)
	}

	// 2. Accept-Language respects q-weights when explicit locale is empty.
	if got := ResolveLocale("", "en-US;q=0.6, zh-CN;q=0.9", "English content"); got != LocaleZhCN {
		t.Fatalf("weighted Accept-Language zh-CN got %s want zh-CN", got)
	}
	if got := ResolveLocale("", "fr-FR, zh-Hans-SG;q=0.8", ""); got != LocaleZhCN {
		t.Fatalf("zh-Hans-SG got %s want zh-CN", got)
	}

	// 3. Content language fallback detects Chinese when headers are absent.
	if got := ResolveLocale("", "", "\u4f18\u5316\u52a8\u6001\u548c\u70b9\u5b50\u7684\u667a\u80fd\u63a8\u8350\u7b97\u6cd5"); got != LocaleZhCN {
		t.Fatalf("Chinese content detection got %s want zh-CN", got)
	}
	if got := ResolveLocale("", "", "Ship Q2 release checklist"); got != LocaleEn {
		t.Fatalf("English content detection got %s want en", got)
	}

	// 4. OutputMatchesLocale guards against off-language LLM replies.
	if OutputMatchesLocale(LocaleZhCN, "This is pure English output with zero Chinese") {
		t.Fatalf("expected English output to fail zh-CN OutputMatchesLocale guard")
	}
	if !OutputMatchesLocale(LocaleZhCN, "\u4f18\u5316 Personal Pulse \u7684\u4e2d\u6587\u63a8\u8350\u4e0e\u5206\u8bcd\u805a\u7c7b") {
		t.Fatalf("expected mixed Chinese+technical identifier output to pass zh-CN guard")
	}
	if OutputMatchesLocale(LocaleEn, "\u5168\u90e8\u90fd\u662f\u4e2d\u6587\u5185\u5bb9\u6ca1\u6709\u82f1\u6587") {
		t.Fatalf("expected pure Chinese output to fail en OutputMatchesLocale guard")
	}
}

func TestCJKStopWordsPreventFalseCollisionsAndPreserveShortChineseThoughts(t *testing.T) {
	t.Parallel()

	// Unrelated Chinese notes sharing only boilerplate/filler words must NOT collide.
	// "We need to look at this issue today and handle it a bit"
	fillerA := tokenizeSignalText("\u6211\u4eec\u4eca\u5929\u9700\u8981\u5904\u7406\u4e00\u4e0b\u8fd9\u4e2a\u95ee\u9898\uff1a\u6570\u636e\u5e93\u5907\u4efd\u8fc1\u79fb")
	// "We need to look at this issue tomorrow and handle it a bit: UI dark theme color"
	fillerB := tokenizeSignalText("\u6211\u4eec\u660e\u5929\u9700\u8981\u770b\u770b\u4e00\u4e0b\u8fd9\u4e2a\u95ee\u9898\uff1a\u6697\u9ed1\u4e3b\u9898\u914d\u8272")
	if signalsMatchTopic(fillerA, fillerB) {
		t.Fatalf("unrelated Chinese notes with shared filler words should not collide: A=%v B=%v", fillerA, fillerB)
	}

	// Genuine topical match in Chinese + 2-letter tech acronyms (AI, UI) MUST collide.
	topicA := tokenizeSignalText("\u4f18\u5316 AI \u63a8\u8350\u7b97\u6cd5\u548c\u4e2d\u6587\u5206\u8bcd UI \u5c55\u793a")
	topicB := tokenizeSignalText("\u4e2d\u6587\u5206\u8bcd\u4e0e\u63a8\u8350\u7b97\u6cd5\u6548\u679c\u8bc4\u4f30")
	if !signalsMatchTopic(topicA, topicB) {
		t.Fatalf("related Chinese topics should match: A=%v B=%v", topicA, topicB)
	}
	if _, ok := topicA["ai"]; !ok {
		t.Fatalf("expected 2-letter tech token 'ai' to be preserved: %v", topicA)
	}
	if _, ok := topicA["ui"]; !ok {
		t.Fatalf("expected 2-letter tech token 'ui' to be preserved: %v", topicA)
	}

	// Concise 5-7 char Chinese thoughts must be preserved (previously dropped by rune < 8).
	shortZhBody := "- \u4f18\u5316\u4e2d\u6587\u5206\u8bcd\n- \u6536\u5230\n- \u4fee\u590d\u76ee\u6807\u9875\u9762"
	thoughts := extractMeaningfulPocketThoughts(shortZhBody, 3)
	if len(thoughts) != 2 {
		t.Fatalf("expected 2 meaningful concise Chinese thoughts (skipping short ack), got %d: %v", len(thoughts), thoughts)
	}

	// Low-signal chat noise filtering drops acks, slash commands, and self-generated prompts.
	for _, noise := range []string{
		"ok",
		"\u6536\u5230",
		"\u597d\u7684",
		"/help",
		"https://example.com/abc",
		"[Goal steer \u00b7 Test \u00b7 rev #1]\nDirective: check",
		"[\u76ee\u6807\u8f6c\u5411 \u00b7 \u6d4b\u8bd5 \u00b7 v1]",
	} {
		if !isLowSignalChatNoise(noise) {
			t.Fatalf("expected %q to be classified as low-signal chat noise", noise)
		}
	}
	if isLowSignalChatNoise("\u52a8\u6001\u3001\u70b9\u5b50\u548c\u76ee\u6807\u7684\u4e2d\u6587\u63a8\u8350\u7b97\u6cd5\u9700\u8981\u5168\u9762\u4f18\u5316") {
		t.Fatalf("expected real Chinese user message to pass noise filter")
	}

	// Leading @Agent mentions (e.g. "@Linger ...") are stripped cleanly from
	// conversation thoughts so Idea titles and Moments stay readable.
	convThoughts := extractConversationThoughts("@Linger \u6211\u4eec\u9700\u8981\u4f18\u5316\u79fb\u52a8\u7aef\u79bb\u7ebf\u7f13\u5b58\u540c\u6b65\u673a\u5236", 2)
	if len(convThoughts) != 1 || strings.HasPrefix(convThoughts[0], "@") {
		t.Fatalf("expected leading @mention stripped from conversation thought, got %v", convThoughts)
	}
}

func TestCrossSourceClusteringProducesNaturalChineseWithoutEnglishLeaks(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	signals := []rawPulseSignal{
		{
			ID:           "wiki:doc_1",
			SourceKind:   "wiki",
			Title:        "\u4e2a\u4eba\u8109\u640f\u4e2d\u6587\u63a8\u8350\u7b97\u6cd5\u8bbe\u8ba1",
			Summary:      "\u68b3\u7406\u4e2d\u6587\u5206\u8bcd\u3001\u505c\u7528\u8bcd\u4e0e\u8de8\u6e90\u805a\u7c7b\u65b9\u6848\u3002",
			Date:         "2026-12-20",
			At:           now.Add(-2 * time.Hour),
			UrgencyBoost: 6,
			Evidence:     EvidenceItem{Label: "\u4e2a\u4eba\u8109\u640f\u4e2d\u6587\u63a8\u8350\u7b97\u6cd5\u8bbe\u8ba1", Kind: "wiki", Ref: "doc_1", Date: "2026-12-20"},
			Tokens:       tokenizeSignalText("\u4e2a\u4eba\u8109\u640f\u4e2d\u6587\u63a8\u8350\u7b97\u6cd5\u8bbe\u8ba1 \u4e2d\u6587\u5206\u8bcd \u8de8\u6e90\u805a\u7c7b"),
		},
		{
			ID:           "conversation:msg_1",
			SourceKind:   "conversation",
			Title:        "\u4f18\u5316\u4e2d\u6587\u63a8\u8350\u7b97\u6cd5\u548c\u8de8\u6e90\u805a\u7c7b\u6548\u679c",
			Summary:      "\u52a8\u6001\u548c\u70b9\u5b50\u63a8\u8350\u9700\u8981\u5168\u91cf\u8f93\u51fa\u4e2d\u6587\u3002",
			Date:         "2026-12-20",
			At:           now.Add(-time.Hour),
			UrgencyBoost: 7,
			Evidence:     EvidenceItem{Label: "\u5bf9\u8bdd \u00b7 Another Me", Kind: "conversation", Ref: "room_1", Date: "2026-12-20"},
			Tokens:       tokenizeSignalText("\u4f18\u5316\u4e2d\u6587\u63a8\u8350\u7b97\u6cd5 \u8de8\u6e90\u805a\u7c7b \u52a8\u6001\u70b9\u5b50"),
		},
		{
			ID:           "pocket_note:2026-12-20:abc",
			SourceKind:   "pocket_note",
			Title:        "\u8865\u5145\u4e2d\u6587\u5206\u8bcd\u505c\u7528\u8bcd\u8868\u4e0e\u63a8\u8350\u7b97\u6cd5\u5355\u6d4b",
			Summary:      "",
			Date:         "2026-12-20",
			At:           now.Add(-3 * time.Hour),
			UrgencyBoost: 4,
			Evidence:     EvidenceItem{Label: "\u968f\u624b\u8bb0 \u00b7 2026-12-20", Kind: "pocket_note", Ref: "pocket:2026-12-20", Date: "2026-12-20"},
			Tokens:       tokenizeSignalText("\u8865\u5145\u4e2d\u6587\u5206\u8bcd\u505c\u7528\u8bcd\u8868 \u63a8\u8350\u7b97\u6cd5\u5355\u6d4b"),
		},
	}

	clusters, used := clusterCrossSourceSignals(signals, now, LocaleZhCN, nil, 3)
	if len(clusters) != 1 {
		t.Fatalf("expected 1 cross-source cluster, got %d (%+v)", len(clusters), clusters)
	}
	if len(used) != 3 {
		t.Fatalf("expected all 3 signals clustered, got %d", len(used))
	}
	cl := clusters[0]
	if cl.OriginKind != "wiki_collision" {
		t.Fatalf("origin=%s want wiki_collision", cl.OriginKind)
	}
	if len(cl.Evidence) != 3 {
		t.Fatalf("evidence count=%d want 3", len(cl.Evidence))
	}
	if cl.Confidence < 80 {
		t.Fatalf("expected high cross-source confidence >= 80, got %d", cl.Confidence)
	}
	for _, field := range []string{cl.WhyNow, cl.SuggestedFirstStep, strings.Join(cl.Tags, " ")} {
		if !containsHan(field) {
			t.Fatalf("expected Chinese localized copy, got %q", field)
		}
		if strings.Contains(field, "Cross-source overlap") || strings.Contains(field, "Ask Another Me to") {
			t.Fatalf("English template leaked into zh-CN cluster: %q", field)
		}
	}
}

func TestGoalHealthProgressNextStepsAndRecommendationsInChinese(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

	// 1. Checkpoint-less Goal derives progress from linked Work Items.
	noCPGoal := Goal{
		ID:                "goal_nocp",
		Title:             "\u65e0\u68c0\u67e5\u70b9\u76ee\u6807",
		Status:            "active",
		Cadence:           "weekly",
		TargetDate:        "2026-12-25",
		CreatedAt:         now.AddDate(0, 0, -5),
		LinkedWorkItemIDs: []string{"wi_done", "wi_open"},
	}
	hydrated := hydrateGoalLinksLocalized(noCPGoal, map[string]LinkedWorkItemSummary{
		"wi_done": {ID: "wi_done", Number: 1, Title: "\u5df2\u5b8c\u6210\u4efb\u52a1", State: "resolved", Resolution: "completed", UpdatedAt: now.Add(-time.Hour)},
		"wi_open": {ID: "wi_open", Number: 2, Title: "\u8fdb\u884c\u4e2d\u4efb\u52a1", State: "in_progress", UpdatedAt: now.Add(-30 * time.Minute)},
	}, nil, now, LocaleZhCN)
	if hydrated.ProgressPercent != 50 {
		t.Fatalf("checkpoint-less goal progress=%d want 50", hydrated.ProgressPercent)
	}
	if hydrated.RecommendedNextAction != "monitor" || !containsHan(hydrated.RecommendedNextStep) {
		t.Fatalf("expected Chinese monitor next step, got action=%q step=%q", hydrated.RecommendedNextAction, hydrated.RecommendedNextStep)
	}

	// 2. Manual/on_change goal untouched for 25 days with unverified checkpoints drifts.
	staleAt := now.AddDate(0, 0, -25)
	staleManual := Goal{
		ID:            "goal_stale",
		Title:         "\u957f\u671f\u624b\u52a8\u76ee\u6807",
		Status:        "active",
		Cadence:       "manual",
		CreatedAt:     staleAt,
		LastCheckinAt: &staleAt,
		Checkpoints:   []GoalCheckpoint{{ID: "cp_1", Title: "\u7b2c\u4e00\u9636\u6bb5", Verified: false}},
	}
	h, reason := deriveGoalHealth(staleManual, now)
	if h != "drifting" || reason != "cadence_overdue" {
		t.Fatalf("stale manual goal health=%s reason=%s want drifting/cadence_overdue", h, reason)
	}

	// 3. Deterministic Goal Recommendations in zh-CN deduplicate against existing Goals.
	existingGoals := []Goal{{
		ID:      "goal_existing",
		Title:   "\u4f18\u5316\u6570\u636e\u5e93\u8fde\u63a5\u6c60\u91cd\u8bd5\u673a\u5236",
		Outcome: "\u964d\u4f4e\u6570\u636e\u5e93\u8d85\u65f6\u62a5\u9519",
		Status:  "active",
	}}
	ideas := []Idea{
		{
			ID:         "idea_dup",
			Status:     "fresh",
			OriginKind: "local_pattern",
			Title:      "\u4f18\u5316\u6570\u636e\u5e93\u8fde\u63a5\u6c60\u91cd\u8bd5\u673a\u5236",
			Summary:    "\u964d\u4f4e\u6570\u636e\u5e93\u8d85\u65f6\u62a5\u9519",
			Confidence: 95,
			Locale:     "zh-CN",
			UpdatedAt:  now,
		},
		{
			ID:                 "idea_novel",
			Status:             "fresh",
			OriginKind:         "wiki_collision",
			Title:              "\u5efa\u7acb\u6bcf\u5468\u4ea7\u54c1\u53d1\u5e03\u8d28\u91cf\u95e8\u7981",
			Summary:            "\u81ea\u52a8\u6c47\u603b\u53d1\u7248\u98ce\u9669\u4e0e\u56de\u5f52\u7528\u4f8b\u3002",
			WhyNow:             "\u8fd1\u671f Wiki \u4e0e\u4f1a\u8bae\u591a\u6b21\u63d0\u53ca\u53d1\u7248\u68c0\u67e5\u6e05\u5355\u3002",
			SuggestedFirstStep: "\u68b3\u7406\u6838\u5fc3\u53d1\u7248\u9a8c\u6536\u68c0\u67e5\u70b9",
			Confidence:         89,
			Locale:             "zh-CN",
			UpdatedAt:          now,
		},
	}
	routineRuns := []store.ListRecentOwnerRoutineRunsForPulseRow{{
		ID:           "run_fail_1",
		RoutineID:    "rout_1",
		RoomID:       "room_1",
		RoutineName:  "\u6bcf\u65e5\u90ae\u4ef6\u6458\u8981",
		Status:       "failed",
		ErrorMessage: "timeout",
		EventAt:      toPGTimestamptz(now.Add(-2 * time.Hour)),
	}}
	recs := computeDeterministicGoalRecommendations(existingGoals, ideas, nil, routineRuns, nil, LocaleZhCN, now)
	if len(recs) != 2 {
		t.Fatalf("expected 2 novel recommendations (skipping existing goal duplicate), got %d: %+v", len(recs), recs)
	}
	for _, rec := range recs {
		if rec.SourceIdeaID == "idea_dup" {
			t.Fatalf("expected duplicate idea against active Goal to be filtered out")
		}
		if !containsHan(rec.Title) || !containsHan(rec.Rationale) || !containsHan(rec.Outcome) {
			t.Fatalf("expected full Chinese recommendation, got %+v", rec)
		}
		if len(rec.Checkpoints) < 2 {
			t.Fatalf("expected >= 2 checkpoints on recommendation, got %+v", rec.Checkpoints)
		}
	}
}

func TestLLMRefinementHonorsChineseAndRejectsOffLanguageFallback(t *testing.T) {
	t.Parallel()

	base := []candidateIdea{{
		SourceKey:          "work_item:wi_1",
		OriginKind:         "unmet_promise",
		Title:              "\u4f18\u5316\u52a8\u6001\u63a8\u8350",
		Summary:            "\u539f\u59cb\u4e2d\u6587\u6458\u8981",
		WhyNow:             "\u539f\u59cb\u4e2d\u6587\u539f\u56e0",
		SuggestedFirstStep: "\u539f\u59cb\u4e2d\u6587\u7b2c\u4e00\u6b65",
		Evidence:           []EvidenceItem{{Label: "#1", Kind: "work_item", Ref: "wi_1"}},
		Tags:               []string{"\u8ddf\u8fdb"},
		Confidence:         82,
	}}

	// 1. Valid Chinese LLM output updates candidate copy while keeping source_key & evidence intact.
	goodSynth := &stubSynthesizer{
		reply: json.RawMessage(`{"items":[{"source_key":"work_item:wi_1","title":"\u5347\u7ea7\u52a8\u6001\u4e0e\u70b9\u5b50\u4e2d\u6587\u63a8\u8350\u5f15\u64ce","summary":"\u7edf\u4e00\u524d\u540e\u7aef\u8bed\u8a00\u53c2\u6570\u5e76\u589e\u5f3a\u4e2d\u6587\u5206\u8bcd\u805a\u7c7b\u3002","why_now":"\u8fd1\u671f\u591a\u6761\u4e2d\u6587\u5de5\u4f5c\u8bb0\u5f55\u4ecd\u8fd4\u56de\u82f1\u6587\u6a21\u677f\u3002","suggested_first_step":"\u5148\u6253\u901a locale \u53c2\u6570\u5e76\u8865\u9f50\u4e2d\u6587\u505c\u7528\u8bcd\u8868\u3002","tags":["\u4e2d\u6587\u9002\u914d","\u63a8\u8350\u7b97\u6cd5"]}]}`),
	}
	refined, usedLLM := refineIdeasWithLLM(context.Background(), goodSynth, "ten_1", "act_1", LocaleZhCN, base)
	if !usedLLM {
		t.Fatalf("expected valid Chinese LLM refinement to succeed")
	}
	if !strings.Contains(goodSynth.lastReq.SystemPrompt, "Simplified Chinese (zh-CN)") {
		t.Fatalf("expected prompt to strictly require Simplified Chinese")
	}
	if refined[0].Title != "\u5347\u7ea7\u52a8\u6001\u4e0e\u70b9\u5b50\u4e2d\u6587\u63a8\u8350\u5f15\u64ce" || len(refined[0].Evidence) != 1 {
		t.Fatalf("unexpected refined idea: %+v", refined[0])
	}

	// 2. Misbehaving LLM replying in English when zh-CN was requested MUST be rejected cleanly.
	englishLeakSynth := &stubSynthesizer{
		reply: json.RawMessage(`{"items":[{"source_key":"work_item:wi_1","title":"English Leaked Title","summary":"English summary that ignored Chinese instruction.","why_now":"Because model ignored locale.","suggested_first_step":"Do something in English.","tags":["english"]}]}`),
	}
	fallback, usedBad := refineIdeasWithLLM(context.Background(), englishLeakSynth, "ten_1", "act_1", LocaleZhCN, base)
	if usedBad {
		t.Fatalf("expected English reply under zh-CN locale to be rejected")
	}
	if fallback[0].Title != base[0].Title {
		t.Fatalf("expected deterministic Chinese candidate preserved on off-language rejection, got %q", fallback[0].Title)
	}

	// 3. Offline / failing synthesizer degrades gracefully to deterministic output.
	errSynth := &stubSynthesizer{err: errors.New("connection refused")}
	if _, _, _, ok := refineMomentsEditorialWithLLM(context.Background(), errSynth, "ten_1", "act_1", LocaleZhCN, "evening", MomentsMetrics{ActiveGoals: 1}, nil, []MomentItem{{Key: "k1", Title: "\u6d4b\u8bd5"}}, false); ok {
		t.Fatalf("expected failing synthesizer to return ok=false")
	}
}

func TestMomentsChineseHeadlinesFocusFeedbackAndAgeDecay(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	goals := []Goal{{
		ID:               "goal_1",
		Title:            "\u5b8c\u6210 Personal Pulse \u4e2d\u6587\u5316",
		Status:           "active",
		Health:           "waiting_on_you",
		HealthReason:     "checkpoint_ready_to_verify",
		Cadence:          "weekly",
		ContractLocked:   true,
		ContractRevision: 2,
		ProgressPercent:  50,
	}}
	focus := buildFocusPrioritiesLocalized("ten_1", goals, nil, nil, now, LocaleZhCN)
	if len(focus) != 1 || !containsHan(focus[0].Subtitle) || strings.Contains(focus[0].Subtitle, "verified") {
		t.Fatalf("expected pure Chinese focus subtitle, got %+v", focus)
	}

	moments := []MomentItem{{
		Key:         "goal_cp_ready:goal_1:cp_1",
		Category:    "needs_you",
		Kind:        "checkpoint_ready",
		Title:       "\u5b8c\u6210 Personal Pulse \u4e2d\u6587\u5316 \u00b7 \u9a8c\u6536\u6d4b\u8bd5",
		SourceLabel: pulseCopy(LocaleZhCN).sourceGoalContract,
		Timestamp:   now.Add(-time.Hour),
	}}
	hl := buildEditionHeadlineLocalized("evening", MomentsMetrics{ActiveGoals: 1}, moments, LocaleZhCN)
	nar := buildEditionNarrationLocalized("evening", MomentsMetrics{ActiveGoals: 1, LockedContracts: 1}, focus, moments, LocaleZhCN)
	highlights := buildEditionHighlightsLocalized(goals, nil, moments, LocaleZhCN)
	if !containsHan(hl) || !containsHan(nar) || len(highlights) == 0 || !containsHan(highlights[0]) {
		t.Fatalf("expected Chinese Moments editorial fields: hl=%q nar=%q highlights=%v", hl, nar, highlights)
	}

	rule := buildRuleTextFromFeedbackLocalized("\u53d1\u7248\u963b\u585e", "tell_sooner", LocaleZhCN)
	if !strings.Contains(rule, "\u7acb\u5373\u63d0\u9192") {
		t.Fatalf("expected Chinese feedback rule text, got %q", rule)
	}

	// Non-needs_you stale item (>14d) must score lower than fresh item of same category.
	freshItem := MomentItem{Category: "agent_work", Kind: "work_completed", Timestamp: now.Add(-2 * time.Hour)}
	staleItem := MomentItem{Category: "agent_work", Kind: "work_completed", Timestamp: now.AddDate(0, 0, -20)}
	if scoreMomentItem(freshItem, now) <= scoreMomentItem(staleItem, now)+40 {
		t.Fatalf("expected strong age decay between fresh (%d) and stale (%d) work_completed moments",
			scoreMomentItem(freshItem, now), scoreMomentItem(staleItem, now))
	}
}
