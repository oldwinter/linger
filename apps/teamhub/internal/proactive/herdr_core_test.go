package proactive

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/notificationprefs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func blockedHerdrCoreReport(turn, statusMs int64) HerdrCoreReport {
	return HerdrCoreReport{
		ComputerID: "computer-1",
		Kind:       HerdrCoreAgentBlocked,
		Address:    "vps/t7",
		Machine:    "vps",
		Turn:       turn,
		StatusMs:   statusMs,
		Status:     &HerdrCoreStatus{State: "blocked", Kind: "permission", App: "codex", Msg: "Apply migration?"},
		Name:       "deploy",
		Cwd:        "/srv/app/api",
		Title:      "deploy migration",
		Template:   "codex",
		Parent:     "t1",
		Labels: map[string]string{
			HerdrCoreLabelRoom:     "room-1",
			HerdrCoreLabelWorkItem: "wi-42",
		},
		Tail: "Apply migration? [y/N]",
	}
}

func TestHerdrCoreEventCarriesStructuredStateAndWakePrompt(t *testing.T) {
	t.Parallel()
	event := HerdrCoreEvent("tenant", "owner", blockedHerdrCoreReport(4, 1732670400000))
	if err := event.validate(); err != nil {
		t.Fatal(err)
	}
	if event.ComputerID != "computer-1" || event.Grant != nil || event.Source != SourceHerdrCore ||
		event.Kind != HerdrCoreAgentBlocked || event.ExternalID != "computer-1/vps/t7/4/1732670400000" ||
		event.State != "4:1732670400000" || event.HerdrCore == nil ||
		event.HerdrCore.Address != "vps/t7" || event.HerdrCore.Machine != "vps" ||
		event.HerdrCore.Turn != 4 || event.HerdrCore.StatusMs != 1732670400000 ||
		event.HerdrCore.App != "codex" || event.HerdrCore.Cwd != "/srv/app/api" ||
		event.HerdrCore.BlockKind != "permission" || event.HerdrCore.BlockReason != "Apply migration?" {
		t.Fatalf("event=%+v", event)
	}
	for _, want := range []string{
		"What: A coding agent is waiting for an answer",
		"Machine: vps",
		"Terminal: vps/t7",
		"App: codex",
		"Directory: /srv/app/api",
		"Status: blocked",
		"Block kind: permission",
		"Block reason: Apply migration?",
		"Labels: linger.room=room-1, linger.work_item=wi-42",
		"Last lines of the terminal: Apply migration? [y/N]",
	} {
		if !strings.Contains(event.Summary, want) {
			t.Fatalf("summary lacks %q: %s", want, event.Summary)
		}
	}

	text := eventText("[Proactive event: decide yourself]", event, "", receivedAt)
	if !strings.Contains(text, "teamhub computer hc ask --address vps/t7 --turn 4 --status-ms 1732670400000 ") ||
		!strings.Contains(text, "herdr_ask_gated") ||
		!strings.Contains(text, "Block reason") ||
		!strings.Contains(text, "Block reason: Apply migration?") ||
		strings.Index(text, "Block reason: Apply migration?") > strings.Index(text, "</event>") ||
		strings.Index(text, "</event>") > strings.Index(text, "teamhub computer hc ask") {
		t.Fatalf("wake text=%q", text)
	}

	errReport := blockedHerdrCoreReport(5, 1732670500000)
	errReport.Kind = HerdrCoreAgentError
	errReport.Status = &HerdrCoreStatus{State: "error", App: "codex", Msg: "API timeout"}
	errEvent := HerdrCoreEvent("tenant", "owner", errReport)
	if !strings.Contains(errEvent.Summary, "What: A coding agent reported an error") ||
		!strings.Contains(errEvent.Summary, "Status: error: API timeout") ||
		strings.Contains(errEvent.Summary, "Block reason:") ||
		strings.Contains(errEvent.Summary, "Block kind:") ||
		errEvent.HerdrCore.BlockReason != "" || errEvent.HerdrCore.BlockKind != "" {
		t.Fatalf("error summary=%s ref=%+v", errEvent.Summary, errEvent.HerdrCore)
	}
	if errText := eventText("[Proactive event]", errEvent, "", receivedAt); strings.Contains(errText, "hc ask") {
		t.Fatalf("error event should not instruct hc ask: %q", errText)
	}

	both := event
	both.Grant = &reminder.GrantReference{ID: "grant", Revision: 1}
	if err := both.validate(); !errors.Is(err, ErrInvalidEvent) {
		t.Fatal("event with two authorities should be rejected")
	}
}

func TestHerdrCoreBlockedReasonAndTailFallback(t *testing.T) {
	t.Parallel()
	// Structured block reason reaches Another Me even when terminal tail is absent.
	reasonOnly := HerdrCoreReport{
		ComputerID: "computer-1",
		Kind:       HerdrCoreAgentBlocked,
		Address:    "t7",
		Turn:       2,
		StatusMs:   2000,
		Status:     &HerdrCoreStatus{State: "blocked", Kind: "question", App: "claude", Msg: "Keep existing config or overwrite?"},
	}
	reasonEvent := HerdrCoreEvent("tenant", "owner", reasonOnly)
	if !strings.Contains(reasonEvent.Summary, "Block kind: question") ||
		!strings.Contains(reasonEvent.Summary, "Block reason: Keep existing config or overwrite?") ||
		strings.Contains(reasonEvent.Summary, "Last lines of the terminal:") ||
		reasonEvent.HerdrCore.BlockKind != "question" ||
		reasonEvent.HerdrCore.BlockReason != "Keep existing config or overwrite?" {
		t.Fatalf("reason-only event=%+v summary=%s", reasonEvent.HerdrCore, reasonEvent.Summary)
	}

	// Omitted/empty status.msg and status.kind fall back cleanly to terminal tail.
	tailOnly := HerdrCoreReport{
		ComputerID: "computer-1",
		Kind:       HerdrCoreAgentBlocked,
		Address:    "t8",
		Turn:       3,
		StatusMs:   3000,
		Status:     &HerdrCoreStatus{State: "blocked", App: "claude", Msg: "   "},
		Tail:       "Overwrite config? [y/N]",
	}
	tailEvent := HerdrCoreEvent("tenant", "owner", tailOnly)
	if strings.Contains(tailEvent.Summary, "Block kind:") ||
		strings.Contains(tailEvent.Summary, "Block reason:") ||
		!strings.Contains(tailEvent.Summary, "Status: blocked") ||
		!strings.Contains(tailEvent.Summary, "Last lines of the terminal: Overwrite config? [y/N]") ||
		tailEvent.HerdrCore.BlockKind != "" ||
		tailEvent.HerdrCore.BlockReason != "" {
		t.Fatalf("tail-fallback event=%+v summary=%s", tailEvent.HerdrCore, tailEvent.Summary)
	}

	// Nil status still falls back cleanly to terminal tail.
	nilStatus := HerdrCoreReport{
		ComputerID: "computer-1",
		Kind:       HerdrCoreAgentBlocked,
		Address:    "t9",
		Turn:       4,
		StatusMs:   4000,
		Tail:       "Approve command? [y/N]",
	}
	nilEvent := HerdrCoreEvent("tenant", "owner", nilStatus)
	if strings.Contains(nilEvent.Summary, "Block kind:") ||
		strings.Contains(nilEvent.Summary, "Block reason:") ||
		!strings.Contains(nilEvent.Summary, "Last lines of the terminal: Approve command? [y/N]") {
		t.Fatalf("nil-status event summary=%s", nilEvent.Summary)
	}
}

func TestHerdrCoreDeduplicationUsesAddressTurnAndStatusMs(t *testing.T) {
	t.Parallel()
	day := Day(time.Date(2026, 11, 27, 2, 0, 0, 0, time.UTC))
	key := func(event Event) string {
		return SourceKey("event", event.Source+"\x00"+event.ExternalID+"\x00"+event.State, day)
	}
	first := HerdrCoreEvent("t", "o", blockedHerdrCoreReport(4, 1000))
	same := HerdrCoreEvent("t", "o", blockedHerdrCoreReport(4, 1000))
	nextStatus := HerdrCoreEvent("t", "o", blockedHerdrCoreReport(4, 2000))
	nextTurn := HerdrCoreEvent("t", "o", blockedHerdrCoreReport(5, 1000))

	if key(first) != key(same) {
		t.Fatal("identical (address, turn, status_ms) must deduplicate")
	}
	if key(first) == key(nextStatus) || key(first) == key(nextTurn) {
		t.Fatal("different turn or status_ms must be distinct states")
	}
}

func TestHerdrCoreMyRulesConditionMatching(t *testing.T) {
	t.Parallel()
	ref := HerdrCoreTerminalRef{
		Address:  "vps/t7",
		Machine:  "vps-prod-1",
		Turn:     4,
		StatusMs: 1000,
		App:      "codex",
		Cwd:      "/srv/app/api",
		Labels: map[string]string{
			HerdrCoreLabelRoom:     "room-1",
			HerdrCoreLabelWorkItem: "wi-42",
		},
	}

	if !MatchHerdrCoreCondition(&HerdrCoreRuleCondition{
		Machine: "vps-*",
		Cwd:     "/srv/app",
		App:     "Codex",
		Labels: map[string]string{
			HerdrCoreLabelRoom:     "room-1",
			HerdrCoreLabelWorkItem: "*",
		},
	}, ref) {
		t.Fatal("expected matching herdr_core rule condition")
	}

	for name, cond := range map[string]*HerdrCoreRuleCondition{
		"wrong machine":      {Machine: "local"},
		"sibling cwd prefix": {Cwd: "/srv/ap"},
		"wrong app":          {App: "claude"},
		"missing label":      {Labels: map[string]string{"herdr.space": "ops"}},
		"mismatched label":   {Labels: map[string]string{HerdrCoreLabelRoom: "room-2"}},
	} {
		if MatchHerdrCoreCondition(cond, ref) {
			t.Errorf("%s: expected non-match", name)
		}
	}

	localRef := ref
	localRef.Machine = ""
	if !MatchHerdrCoreCondition(&HerdrCoreRuleCondition{Machine: "local"}, localRef) {
		t.Fatal("expected local machine condition to match empty machine name")
	}

	guideline := Guideline{
		Version: 3,
		Rules: []Rule{
			{ID: "pr_1", Text: "Always notify on urgent prod work", Status: RuleActive},
			{
				ID:     "pr_2",
				Text:   "Always notify when codex on vps-prod-1 is blocked",
				Status: RuleActive,
				HerdrCore: &HerdrCoreRuleCondition{
					Machine: "vps-*",
					Cwd:     "/srv/app",
					App:     "codex",
					Labels:  map[string]string{HerdrCoreLabelRoom: "room-1"},
				},
			},
			{
				ID:        "pr_3",
				Text:      "Stay silent on local claude terminals",
				Status:    RuleActive,
				HerdrCore: &HerdrCoreRuleCondition{Machine: "local", App: "claude"},
			},
		},
	}

	matchingEvent := HerdrCoreEvent("tenant", "owner", HerdrCoreReport{
		ComputerID: "computer-1",
		Kind:       HerdrCoreAgentBlocked,
		Address:    "vps-prod-1/t7",
		Machine:    "vps-prod-1",
		Turn:       4,
		StatusMs:   1000,
		Status:     &HerdrCoreStatus{State: "blocked", App: "codex"},
		Cwd:        "/srv/app/api",
		Labels:     map[string]string{HerdrCoreLabelRoom: "room-1"},
	})
	judged := guideline.JudgeRulesForEvent(matchingEvent)
	if len(judged.Rules) != 2 || judged.Rules[0] != "Always notify on urgent prod work" ||
		judged.Rules[1] != "Always notify when codex on vps-prod-1 is blocked" {
		t.Fatalf("matched rules=%v", judged.Rules)
	}

	nonHerdrCore := HerdrEvent("tenant", "owner", blockedReport(1))
	judgedLegacy := guideline.JudgeRulesForEvent(nonHerdrCore)
	if len(judgedLegacy.Rules) != 1 || judgedLegacy.Rules[0] != "Always notify on urgent prod work" {
		t.Fatalf("legacy event should ignore herdr_core-scoped rules, got=%v", judgedLegacy.Rules)
	}
}

func TestHerdrCoreReportValidation(t *testing.T) {
	t.Parallel()
	service := New(nil, nil, nil)
	for _, mutate := range []func(*HerdrCoreReport){
		func(r *HerdrCoreReport) { r.Kind = "unknown_kind" },
		func(r *HerdrCoreReport) { r.Address = "   " },
		func(r *HerdrCoreReport) { r.Turn = -1 },
		func(r *HerdrCoreReport) { r.StatusMs = -1 },
	} {
		report := blockedHerdrCoreReport(1, 100)
		mutate(&report)
		if err := service.EnqueueHerdrCoreEvent(t.Context(), report); !errors.Is(err, ErrInvalidEvent) {
			t.Fatalf("report %+v: err=%v", report, err)
		}
	}
}

func TestHerdrCoreBlockedPushArgsAndClassification(t *testing.T) {
	t.Parallel()
	report := blockedHerdrCoreReport(4, 1732670400000)
	args := HerdrCoreBlockedPushArgs("tenant_1", report)
	if args.TenantID != "tenant_1" ||
		args.RoomID != "room-1" ||
		args.TerminalID != "computer-1/vps/t7" ||
		args.EventID != "computer-1/vps/t7/4/1732670400000" ||
		args.Turn != "blocked" {
		t.Fatalf("unexpected push args: %+v", args)
	}
	kind := mobilepush.ClassifyBlockedTerminal(mobilepush.BlockedTerminalEvent(args), store.ListPushTargetsForRoomRow{
		PushDecisions:  true,
		PushGrant:      "grant_1",
		PushServiceUrl: "https://push.example.com",
	})
	if kind != mobilepush.KindTerminalBlocked {
		t.Fatalf("ClassifyBlockedTerminal = %q, want %q", kind, mobilepush.KindTerminalBlocked)
	}

	noRoom := blockedHerdrCoreReport(5, 1732670500000)
	noRoom.Labels = nil
	noRoom.Address = "  t9  "
	noRoomArgs := HerdrCoreBlockedPushArgs(" tenant_1 ", noRoom)
	if noRoomArgs.TenantID != "tenant_1" || noRoomArgs.RoomID != "" ||
		noRoomArgs.TerminalID != "computer-1/t9" || noRoomArgs.Turn != "blocked" {
		t.Fatalf("unexpected no-room push args: %+v", noRoomArgs)
	}
}

func TestHerdrCoreReportIsBlocked(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		report HerdrCoreReport
		want   bool
	}{
		{
			name:   "agent_blocked kind",
			report: HerdrCoreReport{Kind: HerdrCoreAgentBlocked},
			want:   true,
		},
		{
			name:   "terminal_changed with blocked state",
			report: HerdrCoreReport{Kind: HerdrCoreTerminalChanged, Status: &HerdrCoreStatus{State: " BLOCKED "}},
			want:   true,
		},
		{
			name:   "terminal_changed with running state",
			report: HerdrCoreReport{Kind: HerdrCoreTerminalChanged, Status: &HerdrCoreStatus{State: "running"}},
			want:   false,
		},
		{
			name:   "agent_finished",
			report: HerdrCoreReport{Kind: HerdrCoreAgentFinished, Status: &HerdrCoreStatus{State: "idle"}},
			want:   false,
		},
		{
			name:   "agent_error without status",
			report: HerdrCoreReport{Kind: HerdrCoreAgentError},
			want:   false,
		},
	}
	for _, tc := range cases {
		if got := herdrCoreReportIsBlocked(tc.report); got != tc.want {
			t.Errorf("%s: herdrCoreReportIsBlocked = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestEvaluateHerdrCoreSubsessionPolicyMatrix(t *testing.T) {
	t.Parallel()

	type originCase struct {
		name           string
		labels         map[string]string
		parent         string
		isAgentSpawned bool
	}
	origins := []originCase{
		{
			name:           "explicit agent label",
			labels:         map[string]string{HerdrCoreLabelOrigin: "agent"},
			isAgentSpawned: true,
		},
		{
			name:           "agent_spawned label",
			labels:         map[string]string{HerdrCoreLabelOrigin: "agent_spawned"},
			isAgentSpawned: true,
		},
		{
			name:           "bare child parent without explicit origin fails open",
			labels:         map[string]string{HerdrCoreLabelRoom: "room-1"},
			parent:         "parent-term-1",
			isAgentSpawned: false,
		},
		{
			name:           "user_initiated label overrides parent",
			labels:         map[string]string{HerdrCoreLabelOrigin: "user_initiated"},
			parent:         "parent-term-1",
			isAgentSpawned: false,
		},
		{
			name:           "unknown origin fails open",
			labels:         map[string]string{HerdrCoreLabelRoom: "room-1"},
			parent:         "",
			isAgentSpawned: false,
		},
	}
	kinds := []string{HerdrCoreAgentFinished, HerdrCoreAgentError, HerdrCoreAgentBlocked}

	for _, origin := range origins {
		for _, kind := range kinds {
			for _, settingEnabled := range []bool{false, true} {
				report := blockedHerdrCoreReport(2, 200)
				report.Kind = kind
				report.Labels = origin.labels
				report.Parent = origin.parent
				ev := HerdrCoreEvent("tenant_1", "owner_1", report)
				if ev.HerdrCore == nil || ev.HerdrCore.Parent != origin.parent {
					t.Fatalf("HerdrCoreEvent lost Parent=%q: %+v", origin.parent, ev.HerdrCore)
				}

				decision := EvaluateHerdrCoreSubsessionPolicy(ev, settingEnabled)
				if !decision.RecordHistory {
					t.Fatalf("%s/%s/enabled=%v: RecordHistory=false", origin.name, kind, settingEnabled)
				}

				wantSuppress := origin.isAgentSpawned &&
					(kind == HerdrCoreAgentFinished || kind == HerdrCoreAgentError) &&
					!settingEnabled
				if decision.Suppress != wantSuppress {
					t.Fatalf("%s/%s/enabled=%v: Suppress=%v Reason=%q, want %v",
						origin.name, kind, settingEnabled, decision.Suppress, decision.Reason, wantSuppress)
				}
				if kind == HerdrCoreAgentBlocked && decision.Reason != notificationprefs.ReasonMandatoryBypassActionable {
					t.Fatalf("%s/blocked/enabled=%v: Reason=%q, want mandatory bypass",
						origin.name, settingEnabled, decision.Reason)
				}
			}
		}
	}
}

func TestSetBlockedTerminalPushEnqueuerPreservedAcrossWithClock(t *testing.T) {
	t.Parallel()
	service := New(nil, nil, nil)
	if service.HasBlockedTerminalPushEnqueuer() {
		t.Fatal("default service should have blocked-terminal push disabled")
	}
	service.SetBlockedTerminalPushEnqueuer(func(context.Context, pgx.Tx, mobilepush.TerminalBlockedArgs) error {
		return nil
	})
	if !service.HasBlockedTerminalPushEnqueuer() {
		t.Fatal("expected blocked-terminal push enqueuer to be set")
	}
	clocked := service.WithClock(func() time.Time { return receivedAt })
	if !clocked.HasBlockedTerminalPushEnqueuer() {
		t.Fatal("WithClock dropped blocked-terminal push enqueuer")
	}
	clocked.SetBlockedTerminalPushEnqueuer(nil)
	if clocked.HasBlockedTerminalPushEnqueuer() {
		t.Fatal("expected clearing push enqueuer to disable it")
	}
}

func TestSetNotificationPreferencesPreservedAcrossWithClock(t *testing.T) {
	service := New(nil, nil, nil)
	if service.subsessionNotificationPrefs() != nil {
		t.Fatal("default service should start with nil notification preferences reader")
	}
	prefs := notificationprefs.New(notificationprefs.Config{})
	service.SetNotificationPreferences(prefs)
	clocked := service.WithClock(func() time.Time { return receivedAt })
	if clocked.subsessionNotificationPrefs() != prefs {
		t.Fatal("WithClock dropped notification preferences reader")
	}
}
