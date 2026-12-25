package herdrcore

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

// FeatureHerdrCoreConversationV2 is advertised in GET .../herdr-core/status
// features[] when native 7-engine transcript v2, byte-offset paging, SSE
// streaming, ImageStore, and bidirectional status fusion are enabled.
const FeatureHerdrCoreConversationV2 = "herdr_core_conversation_v2"

// TerminalContextFromTerminal projects a herdrcore.Terminal into a
// transcript.TerminalContext for 7-engine session discovery and streaming.
func TerminalContextFromTerminal(term Terminal) transcript.TerminalContext {
	ctx := transcript.TerminalContext{
		Address:   term.Address,
		Cwd:       term.Cwd,
		Argv:      term.Argv,
		CreatedMS: term.CreatedMS,
		Labels:    term.Labels,
	}
	if term.PID != nil {
		ctx.PID = *term.PID
	}
	if term.Foreground != nil {
		ctx.ForegroundPID = term.Foreground.PID
		ctx.ForegroundCwd = term.Foreground.Cwd
		ctx.ForegroundCmd = term.Foreground.Name
		ctx.ForegroundArg = term.Foreground.Argv
	}
	if term.Status != nil {
		ctx.StatusApp = term.Status.App
		ctx.StatusState = term.Status.State
	}
	return ctx
}

// FuseTerminalStatus combines OSC 7501 status, Wave B1 pane health (including
// its stale-blocked bare-shell guard), structured transcript signals
// (AskUserQuestion, running subagents, active goals), and fresh screen-box
// inspection (pi/omp approval boxes without prose false-positives).
//
// Precedence rules:
//  1. Live terminals only; finished terminals are returned unchanged.
//  2. Wave B1's bare-shell stale-blocked guard is preserved: never clear a
//     real approval prompt if fresh screen text shows a live interactive box
//     or if the transcript has an unresolved AskUserQuestion.
//  3. Unresolved transcript AskUserQuestion/ask_question promotes status to
//     blocked (kind=question).
//  4. Genuine screen approval/question box promotes status to blocked
//     (preserving existing OSC 7501 blocked message if already blocked).
//  5. Active running subagents or active goals preserve working (preventing
//     premature idle/done flip) whenever status is not blocked or error.
func FuseTerminalStatus(
	term Terminal,
	page *transcript.ConversationPage,
	freshScreenText string,
	eval PaneHealthEvaluation,
) Terminal {
	if term.State != TerminalStateLive {
		return term
	}

	screenBox := DetectScreenBox(freshScreenText)
	hasPendingAsk := page != nil && page.Supported && page.HasPendingAskUser
	hasRunningSubagent := hasActiveSubagent(page)
	hasActiveGoal := page != nil && page.Supported && page.HasActiveGoal

	// Preserve Wave B1's stale-blocked clearing ONLY when neither the fresh
	// screen nor the transcript confirms an active interactive prompt.
	clearedBlocked := eval.ClearedBlocked && !screenBox.Detected && !hasPendingAsk
	if clearedBlocked && term.Status != nil && term.Status.State == StatusBlocked {
		cleared := *term.Status
		cleared.State = StatusIdle
		cleared.Kind = nil
		cleared.Msg = ""
		term.Status = &cleared
	}

	// Signal 1: Unresolved AskUserQuestion / ask_question in transcript -> blocked (question).
	if hasPendingAsk && !clearedBlocked {
		term.Status = promoteBlockedStatus(term.Status, page.Agent, BlockedKindQuestion, page.AskUserQuestion)
	}

	// Signal 2: Genuine interactive approval/question box on fresh screen -> blocked.
	if screenBox.Detected && !clearedBlocked {
		app := ""
		if page != nil {
			app = page.Agent
		}
		term.Status = promoteBlockedStatus(term.Status, app, screenBox.Kind, screenBox.Summary)
	}

	// Signal 3: Running background subagents or active goals preserve working
	// (preventing premature idle/done flip while children are still running).
	if hasRunningSubagent || hasActiveGoal {
		currentState := ""
		if term.Status != nil {
			currentState = term.Status.State
		}
		if currentState != StatusBlocked && currentState != StatusError && currentState != StatusWorking {
			next := Status{State: StatusWorking}
			if term.Status != nil {
				next = *term.Status
				next.State = StatusWorking
			}
			if next.App == "" && page != nil {
				next.App = page.Agent
			}
			if strings.TrimSpace(next.Msg) == "" {
				if hasRunningSubagent {
					next.Msg = "Waiting for running subagent"
				} else {
					next.Msg = "Goal in progress"
				}
			}
			term.Status = &next
		}
	}

	health := eval.Health
	if health.Kind != "" {
		term.Health = &health
	}
	return term
}

func promoteBlockedStatus(current *Status, agent, kind, msg string) *Status {
	var next Status
	if current != nil {
		next = *current
	}
	if next.App == "" && agent != "" {
		next.App = agent
	}
	// If already blocked with an explicit OSC 7501 message/kind, preserve them
	// and only backfill missing kind/message.
	alreadyBlocked := current != nil && current.State == StatusBlocked
	next.State = StatusBlocked
	if !alreadyBlocked || next.Kind == nil || strings.TrimSpace(*next.Kind) == "" {
		if kind != "" {
			k := kind
			next.Kind = &k
		}
	}
	if !alreadyBlocked || strings.TrimSpace(next.Msg) == "" {
		if strings.TrimSpace(msg) != "" {
			next.Msg = clip(RedactSecrets(msg), 500)
		}
	}
	return &next
}

func hasActiveSubagent(page *transcript.ConversationPage) bool {
	if page == nil || !page.Supported {
		return false
	}
	for _, sa := range page.PendingSubagents {
		if sa.Running {
			return true
		}
	}
	return false
}
