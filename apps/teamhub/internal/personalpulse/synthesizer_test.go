package personalpulse

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

func assertStrictJSONSchemaNode(t *testing.T, node any, path string) {
	t.Helper()
	switch v := node.(type) {
	case []any:
		for i, item := range v {
			assertStrictJSONSchemaNode(t, item, fmt.Sprintf("%s[%d]", path, i))
		}
	case map[string]any:
		if props, ok := v["properties"].(map[string]any); ok {
			if addl, ok := v["additionalProperties"].(bool); !ok || addl {
				t.Fatalf("strict schema object at %s must set additionalProperties=false", path)
			}
			reqRaw, ok := v["required"].([]any)
			if !ok {
				t.Fatalf("strict schema object at %s missing required array", path)
			}
			reqSet := make(map[string]struct{}, len(reqRaw))
			for _, r := range reqRaw {
				s, ok := r.(string)
				if !ok {
					t.Fatalf("strict schema object at %s has non-string required entry %T", path, r)
				}
				if _, dup := reqSet[s]; dup {
					t.Fatalf("strict schema object at %s lists duplicate required key %q", path, s)
				}
				reqSet[s] = struct{}{}
				if _, exists := props[s]; !exists {
					t.Fatalf("strict schema object at %s lists unknown required key %q", path, s)
				}
			}
			for key := range props {
				if _, found := reqSet[key]; !found {
					t.Fatalf("strict schema object at %s sets additionalProperties=false but omits property %q from required", path, key)
				}
			}
			for key, child := range props {
				assertStrictJSONSchemaNode(t, child, path+"."+key)
			}
		}
		if items, ok := v["items"]; ok {
			assertStrictJSONSchemaNode(t, items, path+".items")
		}
		for _, comb := range []string{"anyOf", "oneOf", "allOf"} {
			if branch, ok := v[comb]; ok {
				assertStrictJSONSchemaNode(t, branch, path+"."+comb)
			}
		}
	}
}

func compileStrictSchema(t *testing.T, name string, schema map[string]any) *jsonschema.Schema {
	t.Helper()
	raw, err := json.Marshal(schema)
	if err != nil {
		t.Fatalf("marshal %s: %v", name, err)
	}
	var doc any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal %s: %v", name, err)
	}
	assertStrictJSONSchemaNode(t, doc, name)

	compiler := jsonschema.NewCompiler()
	resource := name + ".json"
	if err := compiler.AddResource(resource, doc); err != nil {
		t.Fatalf("add %s resource: %v", name, err)
	}
	compiled, err := compiler.Compile(resource)
	if err != nil {
		t.Fatalf("compile %s: %v", name, err)
	}
	return compiled
}

func TestPersonalPulseStrictJSONSchemasRequireEveryProperty(t *testing.T) {
	t.Parallel()

	schemas := []struct {
		name   string
		schema map[string]any
	}{
		{name: "ideaRefinementSchema", schema: ideaRefinementSchema()},
		{name: "momentsEditorialSchema", schema: momentsEditorialSchema()},
		{name: "goalRecRefinementSchema", schema: goalRecRefinementSchema()},
		{name: "fullEditionSchema", schema: fullEditionSchema()},
	}
	for _, tc := range schemas {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			compileStrictSchema(t, tc.name, tc.schema)
		})
	}

	ideaItem := ideaRefinementSchema()["properties"].(map[string]any)["items"].(map[string]any)["items"].(map[string]any)
	ideaRequired := ideaItem["required"].([]string)
	for _, key := range []string{"run_prompt", "suggestion_category"} {
		if !slices.Contains(ideaRequired, key) {
			t.Fatalf("ideaRefinementSchema.items.items must require %q, got %v", key, ideaRequired)
		}
	}

	cardItem := fullEditionSchema()["properties"].(map[string]any)["cards"].(map[string]any)["items"].(map[string]any)
	cardRequired := cardItem["required"].([]string)
	if !slices.Contains(cardRequired, "run_prompt") {
		t.Fatalf("fullEditionSchema.cards.items must require %q, got %v", "run_prompt", cardRequired)
	}
}

func TestIdeaRefinementDecodesStringEmptyAndNullRunPrompt(t *testing.T) {
	t.Parallel()

	compiled := compileStrictSchema(t, "ideaRefinementSchema", ideaRefinementSchema())

	cases := []struct {
		name          string
		runPromptJSON string
		categoryJSON  string
		wantRunPrompt string
		wantCategory  string
	}{
		{
			name:          "prompt_string",
			runPromptJSON: `"Draft the migration summary and run the verification suite"`,
			categoryJSON:  `"unblock"`,
			wantRunPrompt: "Draft the migration summary and run the verification suite",
			wantCategory:  "unblock",
		},
		{
			name:          "empty_string",
			runPromptJSON: `""`,
			categoryJSON:  `""`,
			wantRunPrompt: "Fallback run prompt",
			wantCategory:  "errand",
		},
		{
			name:          "null_value",
			runPromptJSON: `null`,
			categoryJSON:  `null`,
			wantRunPrompt: "Fallback run prompt",
			wantCategory:  "errand",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			payload := fmt.Sprintf(`{"items":[{"source_key":"work_item:wi_1","title":"Tighten strict schema check","summary":"Keep every property required when additionalProperties is false.","why_now":"Strict structured output models reject incomplete required lists.","suggested_first_step":"Update the schema required slice and verify decoding.","suggestion_category":%s,"run_prompt":%s,"tags":["schema","ci"]}]}`,
				tc.categoryJSON, tc.runPromptJSON)

			var doc any
			if err := json.Unmarshal([]byte(payload), &doc); err != nil {
				t.Fatalf("unmarshal payload: %v", err)
			}
			if err := compiled.Validate(doc); err != nil {
				t.Fatalf("payload failed strict ideaRefinementSchema validation: %v", err)
			}

			base := []candidateIdea{{
				SourceKey:          "work_item:wi_1",
				OriginKind:         "unmet_promise",
				SuggestionCategory: "errand",
				Title:              "Fallback title",
				Summary:            "Fallback summary",
				WhyNow:             "Fallback why now",
				SuggestedFirstStep: "Fallback first step",
				RunPrompt:          "Fallback run prompt",
				Evidence:           []EvidenceItem{{Label: "CI check", Kind: "work_item", Ref: "wi_1"}},
				Tags:               []string{"fallback"},
				Confidence:         80,
			}}

			synth := &stubSynthesizer{reply: json.RawMessage(payload)}
			refined, ok := refineIdeasWithLLM(context.Background(), synth, "ten_1", "actor_1", LocaleEn, base)
			if !ok {
				t.Fatalf("expected refineIdeasWithLLM to succeed for %s", tc.name)
			}
			if refined[0].RunPrompt != tc.wantRunPrompt {
				t.Fatalf("RunPrompt=%q, want %q", refined[0].RunPrompt, tc.wantRunPrompt)
			}
			if refined[0].SuggestionCategory != tc.wantCategory {
				t.Fatalf("SuggestionCategory=%q, want %q", refined[0].SuggestionCategory, tc.wantCategory)
			}
		})
	}
}

func TestFullEditionCardSchemaValidatesAndDecodesNullableRunPrompt(t *testing.T) {
	t.Parallel()

	compiled := compileStrictSchema(t, "fullEditionSchema", fullEditionSchema())
	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)

	for _, tc := range []struct {
		name          string
		runPromptJSON string
		wantRunPrompt string
	}{
		{name: "prompt_string", runPromptJSON: `"Run the Personal Pulse schema tests"`, wantRunPrompt: "Run the Personal Pulse schema tests"},
		{name: "empty_string", runPromptJSON: `""`, wantRunPrompt: ""},
		{name: "null_value", runPromptJSON: `null`, wantRunPrompt: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			payload := fmt.Sprintf(`{
				"headline": "Check the Personal Pulse schema update",
				"summary_narration": "Your strict JSON schema fix is ready to verify before pushing.",
				"highlights": ["Verify strict schema required keys"],
				"cards": [{
					"card_key": "card_1",
					"title": "Verify strict schema fix",
					"summary": "Confirm every property is included in required.",
					"action_label": "Run check",
					"action_kind": "chat",
					"run_prompt": %s,
					"evidence_ids": ["tracking:ti_1"]
				}],
				"idea_suggestions": [],
				"goal_recommendations": [],
				"active_goal_nudges": []
			}`, tc.runPromptJSON)

			var doc any
			if err := json.Unmarshal([]byte(payload), &doc); err != nil {
				t.Fatalf("unmarshal payload: %v", err)
			}
			if err := compiled.Validate(doc); err != nil {
				t.Fatalf("payload failed strict fullEditionSchema validation: %v", err)
			}

			fabric := &ContextFabric{
				TenantID:     "ten_1",
				OwnerActorID: "actor_1",
				Locale:       LocaleEn,
			}
			fallback := PersistedEditionBundle{
				EditionDay:       "2026-12-27",
				Locale:           "en",
				EditionSlot:      "morning",
				Headline:         "Fallback headline",
				SummaryNarration: "Fallback narration",
				CuratedCards: []MomentItem{{
					Key:            "card_1",
					Category:       "needs_you",
					Kind:           "tracking_commitment",
					Title:          "Fallback card",
					Summary:        "Fallback summary",
					SourceLabel:    "Tracking",
					SourceRef:      "tracking:ti_1",
					TopicSignature: "topic:schema",
					Timestamp:      now,
					EvidenceRefs: []EvidenceItem{{
						Label: "Schema check",
						Kind:  "tracking_item",
						Ref:   "tracking:ti_1",
						Date:  "2026-12-27",
					}},
				}},
				GeneratedAt: now,
			}

			synth := &stubSynthesizer{reply: json.RawMessage(payload)}
			logger := slog.New(slog.NewTextHandler(io.Discard, nil))
			bundle := synthesizeFullEditionWithLLM(context.Background(), synth, logger, fabric, nil, fallback, false)
			if bundle.GenerationSource != GenerationSourceLLM {
				t.Fatalf("expected GenerationSource=%q, got %q (fallback_reason=%q)", GenerationSourceLLM, bundle.GenerationSource, bundle.FallbackReason)
			}
			if len(bundle.CuratedCards) != 1 || bundle.CuratedCards[0].RecommendedAction == nil {
				t.Fatalf("expected 1 synthesized card with RecommendedAction, got %+v", bundle.CuratedCards)
			}
			if bundle.CuratedCards[0].RecommendedAction.RunPrompt != tc.wantRunPrompt {
				t.Fatalf("card RunPrompt=%q, want %q", bundle.CuratedCards[0].RecommendedAction.RunPrompt, tc.wantRunPrompt)
			}
		})
	}
}
