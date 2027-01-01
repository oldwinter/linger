package messagecreation

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var (
	nova   = store.Actor{ID: "actor_nova", TenantID: "tenant_one", Kind: "agent", DisplayName: "Nova"}
	review = store.Actor{ID: "actor_review", TenantID: "tenant_one", Kind: "agent", DisplayName: "Release Reviewer"}
	leo    = store.Actor{ID: "actor_leo", TenantID: "tenant_one", Kind: "human", DisplayName: "Leo"}
)

func TestNoticesCarryThePublicShapeAndAPlainLine(t *testing.T) {
	for _, test := range []struct {
		name   string
		author store.Actor
		notice Notice
		json   string
		text   string
	}{
		{
			"created here", nova, AgentCreated(review, nil),
			`{"type":"agent_created","agent":{"id":"actor_review","tenant_id":"tenant_one","kind":"agent","display_name":"Release Reviewer"}}`,
			"Nova created Release Reviewer and added it to this Room.",
		},
		{
			"created after approval", nova, AgentCreated(review, &leo),
			`{"type":"agent_created","agent":{"id":"actor_review","tenant_id":"tenant_one","kind":"agent","display_name":"Release Reviewer"},"approved_by":{"id":"actor_leo","tenant_id":"tenant_one","kind":"human","display_name":"Leo"}}`,
			"Nova created Release Reviewer after Leo approved it.",
		},
		{
			"member added", leo, MemberAdded(nova),
			`{"type":"member_added","member":{"id":"actor_nova","tenant_id":"tenant_one","kind":"agent","display_name":"Nova"}}`,
			"Leo added Nova to this Room.",
		},
		{
			"self initialized", review, AgentProfileChanged(review, true, []FieldChange{{Field: "name", Before: "New Agent", After: "Release Reviewer"}}, true),
			`{"type":"agent_profile_changed","agent":{"id":"actor_review","tenant_id":"tenant_one","kind":"agent","display_name":"Release Reviewer"},"initialized":true,"changes":[{"field":"name","before":"New Agent","after":"Release Reviewer"}],"instructions_changed":true}`,
			"New Agent set up its identity as Release Reviewer.",
		},
		{
			"initialized by another Agent", nova, AgentProfileChanged(review, true, []FieldChange{{Field: "name", Before: "New Agent", After: "Release Reviewer"}}, true),
			"", "Nova set up New Agent as Release Reviewer.",
		},
		{
			"updated", nova, AgentProfileChanged(review, false, []FieldChange{{Field: "description", Before: "Checks lists.", After: "Checks lists and tests."}}, true),
			`{"type":"agent_profile_changed","agent":{"id":"actor_review","tenant_id":"tenant_one","kind":"agent","display_name":"Release Reviewer"},"initialized":false,"changes":[{"field":"description","before":"Checks lists.","after":"Checks lists and tests."}],"instructions_changed":true}`,
			"Nova updated Release Reviewer: description, instructions.",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			if test.json != "" {
				encoded, err := json.Marshal(test.notice)
				if err != nil || string(encoded) != test.json {
					t.Fatalf("json=%s err=%v", encoded, err)
				}
			}
			if text := test.notice.Text(test.author); text != test.text {
				t.Fatalf("text=%q", text)
			}
		})
	}
}

func TestAProfileNoticeNeverCarriesInstructionText(t *testing.T) {
	notice := AgentProfileChanged(review, false, nil, true)
	encoded, err := json.Marshal(notice)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "prompt") || !strings.Contains(string(encoded), `"changes":[]`) {
		t.Fatalf("notice=%s", encoded)
	}
	if notice.Empty() || !AgentProfileChanged(review, false, nil, false).Empty() {
		t.Fatal("only a change with nothing changed is empty")
	}
}

func TestWebLocalSearchAndTipNoticesJSONAndText(t *testing.T) {
	updated := WebLocalSearchUpdated(true, []string{"google", "bing"}, []string{}, 10)
	encoded, err := json.Marshal(updated)
	if err != nil {
		t.Fatal(err)
	}
	wantJSON := `{"type":"web_local_search_updated","enabled":true,"sources":["google","bing"],"free_sources":[],"limit":10}`
	if string(encoded) != wantJSON {
		t.Fatalf("json = %s, want %s", encoded, wantJSON)
	}
	if got := updated.Text(nova); got != "Nova updated local search (google, bing; 10 results)." {
		t.Fatalf("text = %q", got)
	}

	quotaNoBackend := WebSearchTip("quota_tip", "", []string{"google"})
	if got := quotaNoBackend.Text(nova); got != "Search provider quota was reached; switched to local and free search. Manage Web search in Connectors." {
		t.Fatalf("quota tip without backend text = %q", got)
	}
}

func TestContextCompactedAndRuntimeSwitchedNotices(t *testing.T) {
	before, after := int64(195100), int64(51300)
	fullCompact := ContextCompacted(nova, "codex", "gpt-5.4", &before, &after, "auto")
	if got := fullCompact.Text(nova); got != "Context compacted · 195.1k → 51.3k tokens" {
		t.Fatalf("full compaction text = %q", got)
	}
	encoded, err := json.Marshal(fullCompact)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), `"type":"context_compacted"`) ||
		!strings.Contains(string(encoded), `"tokens_before":195100`) ||
		!strings.Contains(string(encoded), `"tokens_after":51300`) {
		t.Fatalf("encoded = %s", encoded)
	}

	beforeOnly := ContextCompacted(nova, "claude", "claude-sonnet-4-6", &before, nil, "periodic")
	if got := beforeOnly.Text(nova); got != "Context compacted · 195.1k tokens before" {
		t.Fatalf("before-only text = %q", got)
	}

	degraded := ContextCompacted(nova, "antigravity", "", nil, nil, "periodic")
	if got := degraded.Text(nova); got != "Context compacted" {
		t.Fatalf("degraded text = %q", got)
	}
	fallback := ContextCompactedWithFallbackModel(nova, "codex", "gpt-5.4", "gpt-5.4-mini", &before, &after, "auto")
	if got := fallback.Text(nova); got != "Context compacted with fallback model gpt-5.4-mini · 195.1k → 51.3k tokens" {
		t.Fatalf("fallback compaction text = %q", got)
	}

	switched := RuntimeSwitched(RuntimeSwitchedInput{
		Agent:           nova,
		FromRuntimeType: "codex",
		FromModel:       "gpt-5.4",
		FromModelLabel:  "GPT-5.4",
		ToRuntimeType:   "antigravity",
		ToModel:         "gemini-4-neon",
		ToModelLabel:    "Gemini 4 Neon",
		Scope:           "agent",
	})
	if got := switched.Text(leo); got != "GPT-5.4 · Codex → Gemini 4 Neon · Antigravity · Agent default" {
		t.Fatalf("switched text = %q", got)
	}

	hostDefault := RuntimeSwitched(RuntimeSwitchedInput{
		Agent:           nova,
		FromRuntimeType: "codex",
		FromModel:       "codex-default",
		FromModelLabel:  "Codex default",
		ToRuntimeType:   "claude",
		ToModel:         "claude-sonnet-4-6",
		ToModelLabel:    "Claude Sonnet 4.6",
		Scope:           "chat",
	})
	if got := hostDefault.Text(leo); got != "Codex default → Claude Sonnet 4.6 · Claude Code · This chat only" {
		t.Fatalf("host-default deduplicated text = %q", got)
	}

	effortOnly := RuntimeSwitched(RuntimeSwitchedInput{
		Agent:               nova,
		FromRuntimeType:     "codex",
		FromModel:           "gpt-5.4",
		FromModelLabel:      "GPT-5.4",
		FromReasoningEffort: "medium",
		ToRuntimeType:       "codex",
		ToModel:             "gpt-5.4",
		ToModelLabel:        "GPT-5.4",
		ToReasoningEffort:   "high",
		Scope:               "deferred",
	})
	if got := effortOnly.Text(leo); got != "GPT-5.4 · Codex (medium) → GPT-5.4 · Codex (high) · After run" {
		t.Fatalf("effort-only text = %q", got)
	}
}
