package pinnedwidget

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
)

type stubCompleter struct {
	reply string
	err   error
}

func (s stubCompleter) Complete(context.Context, agentpackage.PreviewCompletionRequest) (string, error) {
	return s.reply, s.err
}

func TestGenerateAllFourTemplatesAndDockingPersistence(t *testing.T) {
	svc, fq := newTestService()
	baseNow := time.Date(2026, 12, 15, 8, 0, 0, 0, time.UTC)
	svc.now = func() time.Time { return baseNow }
	fq.allowRoutine("ten_1", "actor_a", "rt_morning", "room_1", "Morning Digest")
	ctx := context.Background()

	templates := []string{
		TemplateKindDailyTodo,
		TemplateKindHabitTracker,
		TemplateKindBriefingDashboard,
		TemplateKindQuickActions,
	}
	for _, tpl := range templates {
		w, err := svc.GenerateLivePanel(ctx, "ten_1", "actor_a", GenerateInput{
			TemplateKind:   tpl,
			DockHome:       true,
			DockSidebar:    true,
			BoundRoutineID: "rt_morning",
		}, nil)
		if err != nil {
			t.Fatalf("GenerateLivePanel(%s): %v", tpl, err)
		}
		if w.PanelKind != PanelKindLivePanel || w.TemplateKind != tpl {
			t.Fatalf("unexpected kind/template: %+v", w)
		}
		if !w.DockHome || !w.DockSidebar {
			t.Fatalf("expected persistent docking flags preserved: %+v", w)
		}
		if w.BoundRoutineID != "rt_morning" {
			t.Fatalf("expected bound routine rt_morning, got %q", w.BoundRoutineID)
		}
		if w.PanelSpec == nil || len(w.PanelSpec.Blocks) == 0 {
			t.Fatalf("expected non-empty panel_spec for %s", tpl)
		}
		if strings.Contains(strings.ToLower(w.HTMLFragment), "<script") {
			t.Fatalf("generated html_fragment must never contain script tags: %s", w.HTMLFragment)
		}
	}

	// Verify bound Automation background run hydrates freshness in List.
	latestRunAt := baseNow.Add(30 * time.Minute)
	fq.setLatestRoutineRun("rt_morning", "succeeded", latestRunAt, "Morning digest refreshed")
	listed, err := svc.List(ctx, "ten_1", "actor_a")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(listed.Items) != 4 {
		t.Fatalf("expected 4 panels, got %d", len(listed.Items))
	}
	for _, item := range listed.Items {
		if item.LastRefreshedAt == nil || !item.LastRefreshedAt.Equal(latestRunAt) {
			t.Fatalf("expected routine freshness timestamp %v, got %v", latestRunAt, item.LastRefreshedAt)
		}
	}
}

func TestPanelReplyPreservesSiblingBlocksAndHistory(t *testing.T) {
	svc, _ := newTestService()
	ctx := context.Background()

	// Create a Briefing Dashboard panel with metrics + line chart + digest note.
	created, err := svc.GenerateLivePanel(ctx, "ten_1", "actor_a", GenerateInput{
		TemplateKind: TemplateKindBriefingDashboard,
		DockSidebar:  true,
	}, nil)
	if err != nil {
		t.Fatalf("GenerateLivePanel: %v", err)
	}
	// Mutate sibling metric block first to ensure edits survive a chart reply.
	specCopy := ClonePanelSpec(created.PanelSpec)
	specCopy.Blocks[0].Metrics[0].Value = "42"
	created, err = svc.Update(ctx, "ten_1", "actor_a", created.ID, UpdateInput{
		PanelSpec: specCopy,
	})
	if err != nil {
		t.Fatalf("Update sibling metric: %v", err)
	}
	beforeSiblingJSON, _ := json.Marshal(created.PanelSpec.Blocks[0])
	beforeDigestJSON, _ := json.Marshal(created.PanelSpec.Blocks[2])

	// 1. Structured chart type revision: line -> bar.
	updated, reply, revised, err := svc.ReplyBlock(ctx, "ten_1", "actor_a", created.ID, BlockReplyInput{
		ExpectedUpdatedAt: created.UpdatedAt,
		BlockID:           "blk_trend",
		Prompt:            "Switch the line chart to a bar chart",
		Mode:              "revise",
		Operation: &BlockReplyOperation{
			Kind:      "set_chart_type",
			ChartType: ChartTypeBar,
		},
	}, nil)
	if err != nil {
		t.Fatalf("ReplyBlock revise: %v", err)
	}
	if !revised || reply.Mode != "revise" {
		t.Fatalf("expected revised=true and mode=revise, got revised=%v reply=%+v", revised, reply)
	}
	if updated.PanelSpec.Blocks[1].ChartType != ChartTypeBar {
		t.Fatalf("expected chart_type=bar, got %q", updated.PanelSpec.Blocks[1].ChartType)
	}
	afterSiblingJSON, _ := json.Marshal(updated.PanelSpec.Blocks[0])
	afterDigestJSON, _ := json.Marshal(updated.PanelSpec.Blocks[2])
	if string(beforeSiblingJSON) != string(afterSiblingJSON) {
		t.Fatalf("sibling metric block changed!\nbefore: %s\nafter:  %s", beforeSiblingJSON, afterSiblingJSON)
	}
	if string(beforeDigestJSON) != string(afterDigestJSON) {
		t.Fatalf("sibling digest block changed!\nbefore: %s\nafter:  %s", beforeDigestJSON, afterDigestJSON)
	}

	// 2. Data drilldown question on the same chart block without mutating chart points.
	updated2, reply2, revised2, err := svc.ReplyBlock(ctx, "ten_1", "actor_a", updated.ID, BlockReplyInput{
		ExpectedUpdatedAt: updated.UpdatedAt,
		BlockID:           "blk_trend",
		Prompt:            "Which day last week was highest?",
		Mode:              "answer",
		Operation:         &BlockReplyOperation{Kind: "analyze_data"},
	}, nil)
	if err != nil {
		t.Fatalf("ReplyBlock answer: %v", err)
	}
	if revised2 || reply2.Mode != "answer" || !strings.Contains(reply2.Answer, "12") {
		t.Fatalf("expected quantitative peak answer containing 12, got revised=%v reply=%+v", revised2, reply2)
	}
	if len(updated2.PanelSpec.Blocks[1].Replies) != 2 {
		t.Fatalf("expected 2 preserved block replies, got %d", len(updated2.PanelSpec.Blocks[1].Replies))
	}

	// 3. Stale optimistic lock version is rejected with ErrConflict.
	_, _, _, err = svc.ReplyBlock(ctx, "ten_1", "actor_a", updated2.ID, BlockReplyInput{
		ExpectedUpdatedAt: created.UpdatedAt,
		BlockID:           "blk_trend",
		Prompt:            "Stale edit",
	}, nil)
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for stale updated_at, got %v", err)
	}
}

func TestPanelReplyWithLocalModelJSON(t *testing.T) {
	svc, _ := newTestService()
	ctx := context.Background()
	created, err := svc.GenerateLivePanel(ctx, "ten_1", "actor_a", GenerateInput{
		TemplateKind: TemplateKindBriefingDashboard,
	}, nil)
	if err != nil {
		t.Fatalf("GenerateLivePanel: %v", err)
	}

	revisedBlock := created.PanelSpec.Blocks[1]
	revisedBlock.ChartType = ChartTypeArea
	payloadBytes, _ := json.Marshal(map[string]any{
		"mode":          "revise",
		"answer":        "Switched chart to area view.",
		"revised_block": revisedBlock,
	})
	updated, reply, revised, err := svc.ReplyBlock(ctx, "ten_1", "actor_a", created.ID, BlockReplyInput{
		ExpectedUpdatedAt: created.UpdatedAt,
		BlockID:           "blk_trend",
		Prompt:            "Change this to an area chart",
	}, stubCompleter{reply: string(payloadBytes)})
	if err != nil {
		t.Fatalf("ReplyBlock with local model: %v", err)
	}
	if !revised || reply.AssistantSource != "local_model" || updated.PanelSpec.Blocks[1].ChartType != ChartTypeArea {
		t.Fatalf("expected local_model revision to area chart, got revised=%v reply=%+v chart=%q", revised, reply, updated.PanelSpec.Blocks[1].ChartType)
	}
}

func TestShareSanitizationSecretScanningAndXSSSafety(t *testing.T) {
	svc, _ := newTestService()
	ctx := context.Background()

	// Create a panel with private work_item_id, room_id, routine_id, and XSS attempt in text.
	spec := &LivePanelSpec{
		Version:      1,
		TemplateKind: TemplateKindDailyTodo,
		Subtitle:     `<img src=x onerror=alert(1)>`,
		SourcePrompt: "Private prompt with room context",
		Blocks: []LivePanelBlock{
			{
				ID:            "blk_todos",
				Kind:          BlockKindTodoList,
				Title:         "Tasks",
				SyncWorkItems: true,
				Items: []LivePanelTodoItem{
					{ID: "t1", Text: `<script>alert("xss")</script> Ship release`, Done: false, Priority: "high", WorkItemID: "wi_private_123"},
				},
			},
			{
				ID:    "blk_actions",
				Kind:  BlockKindActionBar,
				Title: "Actions",
				Actions: []LivePanelAction{
					{
						ID:          "a1",
						Label:       "Run Deploy",
						ActionKind:  ActionKindSendPrompt,
						SafetyLevel: ActionSafetyReadOnly, // must be forced to requires_approval!
						RoomID:      "room_secret_99",
						RoutineID:   "rt_secret_77",
						Prompt:      "Deploy production now",
					},
					{
						ID:          "a2",
						Label:       "Trigger Automation",
						ActionKind:  ActionKindRunRoutine,
						SafetyLevel: ActionSafetyReadOnly, // must be forced to requires_approval!
						RoutineID:   "rt_secret_77",
					},
				},
			},
		},
	}

	panelKind := PanelKindLivePanel
	created, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
		Title:     "Release Board",
		PanelKind: &panelKind,
		PanelSpec: spec,
	})
	if err != nil {
		t.Fatalf("Create live panel: %v", err)
	}

	// Verify fail-closed safety level coercion for send_prompt and run_routine.
	if created.PanelSpec.Blocks[1].Actions[0].SafetyLevel != ActionSafetyRequiresApproval {
		t.Fatalf("expected send_prompt to be forced to requires_approval, got %q", created.PanelSpec.Blocks[1].Actions[0].SafetyLevel)
	}
	if created.PanelSpec.Blocks[1].Actions[1].SafetyLevel != ActionSafetyRequiresApproval {
		t.Fatalf("expected run_routine to be forced to requires_approval, got %q", created.PanelSpec.Blocks[1].Actions[1].SafetyLevel)
	}
	// Verify rendered HTML escapes XSS cleanly and emits no script or raw img tags.
	if strings.Contains(created.HTMLFragment, "<script>") || strings.Contains(created.HTMLFragment, "<img ") || !strings.Contains(created.HTMLFragment, "&lt;img src=x onerror=alert(1)&gt;") {
		t.Fatalf("XSS payload was not escaped in HTMLFragment: %s", created.HTMLFragment)
	}

	// Create Public Garden share and verify private IDs/prompts are stripped.
	share, err := svc.CreateShare(ctx, "ten_1", "actor_a", created.ID, CreateShareInput{
		Title:                "Public Release Snapshot",
		AllowTeamLiveRefresh: true,
	})
	if err != nil {
		t.Fatalf("CreateShare: %v", err)
	}
	if !LivePanelTokenPattern.MatchString(share.ShareToken) {
		t.Fatalf("invalid share token format: %q", share.ShareToken)
	}
	rawShareSpec, _ := json.Marshal(share.SnapshotSpec)
	for _, forbidden := range []string{"wi_private_123", "room_secret_99", "rt_secret_77", "Deploy production now", "Private prompt"} {
		if strings.Contains(string(rawShareSpec), forbidden) {
			t.Fatalf("public share leaked private field %q in %s", forbidden, rawShareSpec)
		}
	}

	// Read share by token, then revoke and confirm lookup fails.
	record, err := svc.ReadShareByToken(ctx, share.ShareToken)
	if err != nil || record.Share.ID != share.ID {
		t.Fatalf("ReadShareByToken: %v %+v", err, record)
	}
	if err := svc.RevokeShare(ctx, "ten_1", "actor_a", created.ID, share.ID); err != nil {
		t.Fatalf("RevokeShare: %v", err)
	}
	if _, err := svc.ReadShareByToken(ctx, share.ShareToken); !errors.Is(err, ErrShareNotFound) {
		t.Fatalf("expected ErrShareNotFound after revoke, got %v", err)
	}

	// Verify credential in panel_spec is hard-blocked by secret scanner.
	secretSpec := BuildTemplateSpec(TemplateKindCustom, "", time.Now())
	secretSpec.Blocks[0].Body = "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz1234567890"
	_, err = svc.Create(ctx, "ten_1", "actor_a", CreateInput{
		Title:     "Leaked Secret Panel",
		PanelKind: &panelKind,
		PanelSpec: secretSpec,
	})
	if !errors.Is(err, ErrSensitiveSummary) {
		t.Fatalf("expected secret scanner to block panel_spec, got %v", err)
	}
}
