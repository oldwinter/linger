package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	piStatusCancelled           = "cancelled"
	piStartupBudget             = 30 * time.Second
	piCompactionBudget          = 10 * time.Minute
	piProbeBudget               = 2 * time.Second
	piUserStopAbortBudget       = 150 * time.Millisecond
	piUserStopTotalBudget       = 445 * time.Millisecond
	piAbortProbeBudget          = 500 * time.Millisecond
	piAbortExitWait             = 50 * time.Millisecond
	piAbortTermWait             = 25 * time.Millisecond
	piAbortGroupGrace           = 25 * time.Millisecond
	piAbortGroupConfirmWait     = 100 * time.Millisecond
	piAbortPipeDrain            = 50 * time.Millisecond
	piAbortReleaseWait          = 120 * time.Millisecond
	piAbortFailedSignalWait     = 25 * time.Millisecond
	piDetachedReaperProbeBudget = 250 * time.Millisecond
	piDetachedReaperPollInitial = 25 * time.Millisecond
	piDetachedReaperPollCeiling = 500 * time.Millisecond
	piMaxInvalidToolCallRetries = 2
	piInvalidToolCallRetryText  = "Your previous tool call failed validation (invalid_tool_call). Retry using only a declared tool name and strictly valid JSON arguments matching its schema, or answer directly without calling a tool."
	piRawToolCallRetryText      = "Your previous response emitted raw textual <tool_call> markup instead of a structured tool call, or targeted an undeclared tool. Invoke only a currently active declared tool using structured tool calling, or answer directly in plain text."
	piRawToolCallFailureText    = "Pi local model emitted unrecovered raw tool_call markup"
)

var (
	piAbortBudget            = 2 * time.Second
	piPlainCancelAbortBudget = piUserStopAbortBudget
	piAbortKillWait          = 245 * time.Millisecond
	// piAbortSignal replaces process.Signal inside urgent abort teardown in tests.
	piAbortSignal atomic.Pointer[func(*exec.Cmd, syscall.Signal) error]
	// piCancelledCtx is a pre-cancelled context used to bound first-call urgent
	// teardown through residency.stopWithContext.
	piCancelledCtx = func() context.Context {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		return ctx
	}()
)

func piSignal(cmd *exec.Cmd, sig syscall.Signal) error {
	if fn := piAbortSignal.Load(); fn != nil {
		return (*fn)(cmd, sig)
	}
	return process.Signal(cmd, sig)
}

func (p *piProcess) exitErr() error {
	if p == nil {
		return nil
	}
	if p.exited != nil && !piDone(p.exited) {
		return nil
	}
	return p.waitErr
}

func (t *piTurn) isSettledCleanly() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.settledClosed && !t.settleAborted && !t.aborted && t.failure == ""
}

// piCancelTracker captures the first observation of ctx cancellation once
// (even while the turn goroutine is blocked in an RPC) and derives one
// immutable teardown deadline from that timestamp.
type piCancelTracker struct {
	ctx context.Context

	mu         sync.Mutex
	observedAt time.Time
	deadlineAt time.Time
	stopWatch  func() bool
}

func newPiCancelTracker(ctx context.Context) *piCancelTracker {
	tracker := &piCancelTracker{ctx: ctx}
	if ctx == nil {
		return tracker
	}
	if ctx.Err() != nil {
		tracker.record(time.Now())
		return tracker
	}
	tracker.stopWatch = context.AfterFunc(ctx, func() {
		tracker.record(time.Now())
	})
	if ctx.Err() != nil {
		tracker.record(time.Now())
	}
	return tracker
}

func (c *piCancelTracker) record(at time.Time) (time.Time, time.Time) {
	if c == nil {
		return time.Time{}, time.Time{}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.observedAt.IsZero() {
		c.observedAt = at
		c.deadlineAt = piCancelDeadlineFrom(at)
	}
	return c.observedAt, c.deadlineAt
}

func (c *piCancelTracker) snapshot() (observedAt, deadlineAt time.Time) {
	if c == nil {
		return time.Time{}, time.Time{}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.observedAt.IsZero() && c.ctx != nil && c.ctx.Err() != nil {
		now := time.Now()
		c.observedAt = now
		c.deadlineAt = piCancelDeadlineFrom(now)
	}
	return c.observedAt, c.deadlineAt
}

func (c *piCancelTracker) deadline() time.Time {
	_, deadlineAt := c.snapshot()
	return deadlineAt
}

func (c *piCancelTracker) stop() {
	if c == nil {
		return
	}
	c.mu.Lock()
	stopWatch := c.stopWatch
	c.stopWatch = nil
	c.mu.Unlock()
	if stopWatch != nil {
		stopWatch()
	}
}

func piIsUserStop(ctx context.Context) bool {
	return ctx != nil && errors.Is(context.Cause(ctx), ErrUserStop)
}

func piAbortStepDeadline(observedAt, cancelDeadline time.Time, isUserStop bool) time.Time {
	stepCap := piUserStopAbortBudget
	if !isUserStop && piPlainCancelAbortBudget > 0 {
		stepCap = piPlainCancelAbortBudget
	}
	stepBudget := min(piAbortBudget, stepCap)
	stepDeadline := observedAt.Add(stepBudget)
	if (isUserStop || piPlainCancelAbortBudget <= piUserStopAbortBudget) &&
		!cancelDeadline.IsZero() && stepDeadline.After(cancelDeadline) {
		stepDeadline = cancelDeadline
	}
	return stepDeadline
}

// drive runs the startup exchange, waits for the turn to settle (and runs any
// stop-hook continuation on the same bound Pi process), then parks the process
// or stops it, and delivers the single Outcome.
func (t *piTurn) drive(prompt string) {
	began := time.Now()
	tracker := newPiCancelTracker(t.runCtx)
	defer tracker.stop()
	status, failure, startupFailureCode := statusCompleted, "", ""
	settled := false
	if err := t.startup(prompt); err != nil {
		status, failure = statusFailed, err.Error()
		if errors.Is(err, ErrPiModelAuthenticationRequired) {
			startupFailureCode = "authentication_required"
		}
	} else {
		stopHookActive := false
		invalidToolCallRetries := 0
		for {
			settled = false
			settledCh := t.settledCh()
			select {
			case <-settledCh:
				settled = true
			case <-t.proc.closed:
				select {
				case <-settledCh:
					settled = true
				default:
				}
			case <-t.runCtx.Done():
			}
			if !settled {
				break
			}
			t.timing("pi.agent_settled")
			if !t.oneShot && t.runCtx.Err() == nil && t.proc.alive() && invalidToolCallRetries < piMaxInvalidToolCallRetries {
				t.mu.Lock()
				retryInvalid := t.invalidToolCall && !t.aborted && t.steering == nil
				retryRawLeak := t.rawToolCallLeak && !t.aborted && t.steering == nil
				t.mu.Unlock()
				if retryInvalid || retryRawLeak {
					invalidToolCallRetries++
					retryPrompt := piInvalidToolCallRetryText
					if retryRawLeak {
						t.timing("pi.raw_tool_call_retry", "attempt", invalidToolCallRetries)
						retryPrompt = piRawToolCallRetryText
					} else {
						t.timing("pi.invalid_tool_call_retry", "attempt", invalidToolCallRetries)
					}
					t.resetForContinuation()
					if err := t.sendContinuationPrompt(retryPrompt); err != nil {
						settled = false
						status, failure = statusFailed, err.Error()
						if errors.Is(err, ErrPiModelAuthenticationRequired) {
							startupFailureCode = "authentication_required"
						}
						break
					}
					continue
				}
			}
			if t.stopHook == nil || t.oneShot {
				break
			}
			t.mu.Lock()
			clean := t.failure == "" && !t.lengthTruncated && t.sawAssistant && t.steering == nil
			truncatedCandidate := t.failure == "" &&
				t.lengthTruncated &&
				t.truncatedReason == TruncatedReasonMaxTokens &&
				t.sawAssistant &&
				t.steering == nil &&
				!stopHookActive
			t.mu.Unlock()
			if (!clean && !truncatedCandidate) || t.runCtx.Err() != nil || !t.proc.alive() {
				break
			}
			if truncatedCandidate {
				body, skipReason := t.safeTruncatedPublicBody()
				if body == "" || !t.canCommitTruncatedRoomReply() {
					if skipReason != "" {
						t.timing("pi.truncated_room_reply_skipped", "reason", skipReason)
					}
					break
				}
				request := StopHookRequest{
					Runtime:               "pi",
					StopHookActive:        stopHookActive,
					TruncatedPartialReply: true,
				}
				decision := t.stopHook(t.runCtx, request)
				if decision.Action == "block" && decision.TruncatedReplyTarget != nil && t.runCtx.Err() == nil && t.proc.alive() {
					deliverCtx, cancel := context.WithTimeout(t.runCtx, 30*time.Second)
					t.deliverTruncatedRoomReply(deliverCtx, *decision.TruncatedReplyTarget, body)
					cancel()
				}
				// Never auto-continue a truncated turn with a hidden continuation prompt.
				break
			}
			request := StopHookRequest{Runtime: "pi", StopHookActive: stopHookActive}
			request.CanDraftRoomReply = !stopHookActive && t.canDraftRoomReply()
			decision := t.stopHook(t.runCtx, request)
			reason := strings.TrimSpace(decision.Reason)
			if decision.Action != "block" || reason == "" || t.runCtx.Err() != nil || !t.proc.alive() {
				break
			}
			if request.CanDraftRoomReply && decision.RoomReply != nil {
				if t.intentionallySilent() {
					t.timing("pi.room_reply_skipped", "reason", piReplySilent, "attempt", 0)
					break
				}
				if t.replyToRoom(*decision.RoomReply) != piRoomReplyFailed {
					break
				}
				// Fall through to Stop-Hook continuation (t.sendPrompt(reason)) only
				// when drafting or committing failed and the turn is still alive/not interrupted.
				if t.runCtx.Err() != nil || !t.proc.alive() {
					break
				}
				t.mu.Lock()
				interrupted := t.aborted || t.steering != nil
				t.mu.Unlock()
				if interrupted {
					break
				}
			}
			t.resetForContinuation()
			stopHookActive = true
			if err := t.sendContinuationPrompt(reason); err != nil {
				settled = false
				status, failure = statusFailed, err.Error()
				if errors.Is(err, ErrPiModelAuthenticationRequired) {
					startupFailureCode = "authentication_required"
				}
				break
			}
		}
	}
	t.mu.Lock()
	t.stopping = true
	streamFailure, aborted := t.failure, t.aborted
	t.mu.Unlock()
	interrupted := t.runCtx.Err() != nil && !settled
	if t.runCtx.Err() != nil {
		t.abortActiveOMLXRequest()
	} else {
		t.clearActiveOMLXRequest()
	}
	switch {
	case interrupted:
		status, failure = piInterruption(t.runCtx)
	case status == statusCompleted && !settled:
		status, failure = statusFailed, "Pi exited before agent_settled"
		if aborted {
			status, failure = statusAborted, streamFailure
		} else if streamFailure != "" {
			failure = streamFailure
		}
	}
	t.recordTurnLink(true)
	if status == statusCompleted && settled && t.parkWithTracker(began, status, failure, tracker) {
		return
	}
	t.finishWithCancelTracker(began, status, failure, startupFailureCode, interrupted, tracker)
}

// startup checks the session identity of a fresh process, then submits the
// prompt. A reused process already passed the idle probe.
func (t *piTurn) startup(prompt string) error {
	if !t.reused && !t.oneShot {
		ctx, cancel := context.WithTimeout(t.runCtx, piStartupBudget)
		defer cancel()
		state, err := t.proc.sessionStateForModel(ctx, t.requestedModel)
		if err != nil {
			return err
		}
		window := piModelPositiveInt(state.Model.ContextWindow)
		maxTokens := piModelPositiveInt(state.Model.MaxTokens)
		if window > 0 || maxTokens > 0 {
			t.mu.Lock()
			if window > 0 {
				t.contextWindow = window
			}
			if maxTokens > 0 {
				t.maxTokens = maxTokens
			}
			t.mu.Unlock()
		}
		t.timing("pi.get_state_ok")
		if err := t.proc.applyThinkingLevel(ctx, state, t.requestedThinking); err != nil {
			return err
		}
	}
	t.snapshotTranscriptOffset()
	return t.sendPrompt(prompt)
}

type piPromptWait struct {
	changed    chan struct{}
	compacting bool
	changedAt  time.Time
}

func (t *piTurn) promptCompaction(active bool, observed time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	w := t.promptWait
	if w == nil || w.compacting == active {
		return
	}
	w.compacting, w.changedAt = active, observed
	select {
	case w.changed <- struct{}{}:
	default:
	}
}

func (t *piTurn) pinnedModel() string {
	model := normalizePiModelSelector(t.requestedModel)
	if model == "" || model == piDefaultModel || model == "default" {
		if t.proc != nil {
			model = normalizePiModelSelector(t.proc.requestedModel())
		}
	}
	if model == "" || model == piDefaultModel || model == "default" {
		return ""
	}
	return model
}

// verifyContinuationModel re-queries get_state immediately before every
// continuation or retry prompt whenever this turn is pinned to a concrete
// model, failing closed if Pi drifted to another model or empty ID.
func (t *piTurn) verifyContinuationModel() error {
	pinned := t.pinnedModel()
	if pinned == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(t.runCtx, piProbeBudget)
	defer cancel()
	_, err := t.proc.sessionStateForModel(ctx, pinned)
	return err
}

func (t *piTurn) sendContinuationPrompt(prompt string) error {
	if err := t.verifyContinuationModel(); err != nil {
		return err
	}
	return t.sendPrompt(prompt)
}

func (t *piTurn) sendPrompt(prompt string) error {
	return t.sendPromptWithBudgets(prompt, piStartupBudget, piCompactionBudget)
}

func (t *piTurn) sendPromptWithBudgets(prompt string, startup, ceiling time.Duration) error {
	writeCtx, cancel := context.WithTimeout(t.runCtx, startup)
	w := &piPromptWait{changed: make(chan struct{}, 1)}
	defer func() {
		cancel()
		t.mu.Lock()
		t.promptWait = nil
		t.mu.Unlock()
	}()
	admit := func() bool {
		t.mu.Lock()
		defer t.mu.Unlock()
		if writeCtx.Err() != nil {
			return false
		}
		t.promptWait = w
		return true
	}
	reply, err := t.proc.callWithWait(writeCtx, "prompt", map[string]any{"message": prompt}, admit, func(replies <-chan piReply) (piReply, error) {
		writtenAt := time.Now()
		timer := time.NewTimer(startup)
		defer timer.Stop()
		for {
			t.mu.Lock()
			deadline := writtenAt.Add(startup)
			if w.compacting {
				// All compactions before this reply share one ceiling.
				deadline = writtenAt.Add(ceiling)
			} else if w.changedAt.After(writtenAt) {
				deadline = w.changedAt.Add(startup)
			}
			t.mu.Unlock()
			remaining := time.Until(deadline)
			if remaining <= 0 {
				return piReply{}, context.DeadlineExceeded
			}
			timer.Reset(remaining)
			select {
			case reply := <-replies:
				return reply, nil
			case <-t.runCtx.Done():
				return piReply{}, t.runCtx.Err()
			case <-t.proc.closed:
				return piReply{}, t.proc.closedError()
			case <-w.changed:
			case <-timer.C:
			}
		}
	})
	if err != nil {
		return fmt.Errorf("Pi prompt did not start: %w", err)
	}
	var started struct {
		Disposition string `json:"disposition"`
	}
	_ = json.Unmarshal(reply.Data, &started)
	if started.Disposition != "started" {
		return fmt.Errorf("Pi prompt did not start (disposition %q)", started.Disposition)
	}
	t.timing("pi.prompt_ok")
	return nil
}

func piInterruption(ctx context.Context) (string, string) {
	if errors.Is(context.Cause(ctx), errRunBudgetExpired) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return statusTimeout, "operation timed out"
	}
	return piStatusCancelled, "operation cancelled"
}

// parkWithTracker keeps a cleanly settled process for the next turn on its
// session. The Outcome then goes out while Pi still runs, with neither exit flag.
func (t *piTurn) parkWithTracker(began time.Time, status, failure string, tracker *piCancelTracker) bool {
	p := t.proc
	t.mu.Lock()
	cancelled := status == piStatusCancelled
	// A successful abort also answers on an idle session. Require this turn's
	// aborted model response and settle, not just an empty queue or RPC ack.
	clean := t.failure == "" && t.runCtx.Err() == nil
	if cancelled {
		clean = t.modelPending && t.aborted && t.settleAborted && !t.compactionAbortRequested
	}
	clean = clean && t.sawAssistant && t.steering == nil
	t.mu.Unlock()
	if p.shape == nil || !clean || p.res.isStopping() || !p.alive() || !piResidents.enabled() || p.modelsConfigStale() {
		return false
	}
	// Steer admission is closed, so no new input can overtake the probe.
	probeBudget := piProbeBudget
	if cancelled && probeBudget > piAbortProbeBudget {
		probeBudget = piAbortProbeBudget
	}
	if cancelled {
		if cancelDeadline := tracker.deadline(); !cancelDeadline.IsZero() {
			remaining := time.Until(cancelDeadline)
			if remaining <= 0 {
				return false
			}
			if probeBudget > remaining {
				probeBudget = remaining
			}
		}
	}
	baseCtx := context.Background()
	if !cancelled && t.runCtx != nil {
		baseCtx = t.runCtx
	}
	probeCtx, cancel := context.WithTimeout(baseCtx, probeBudget)
	err := p.probeIdle(probeCtx)
	cancel()
	if err != nil {
		return false
	}
	p.mu.Lock()
	if (!cancelled && t.runCtx.Err() != nil) || p.res.isStopping() || p.turn != t {
		p.mu.Unlock()
		return false
	}
	p.turn = nil
	p.pendingCreate = cancelled && p.pendingCreate
	p.mu.Unlock()
	p.front.Unbind()
	outcome := t.outcomeFor(began, status, failure)
	outcome.Parked = true
	if !piResidents.park(p, t.fence, false, t.logger, t.readiness) {
		return false
	}
	tracker.stop()
	t.timing("pi.turn.parked")
	t.deliver(outcome)
	return true
}

// finish retires the process unless a user stop settled safely in place.
// An unconfirmed exit blocks spawning a second writer for the session.
func (t *piTurn) finish(began time.Time, status, failure, startupFailureCode string, interrupted bool) {
	tracker := newPiCancelTracker(t.runCtx)
	defer tracker.stop()
	t.finishWithCancelTracker(began, status, failure, startupFailureCode, interrupted, tracker)
}

func (t *piTurn) finishWithCancelTracker(began time.Time, status, failure, startupFailureCode string, interrupted bool, tracker *piCancelTracker) {
	p := t.proc
	if tracker == nil {
		tracker = newPiCancelTracker(t.runCtx)
		defer tracker.stop()
	}
	// Skip abortQueue when startup failed with a pre-prompt rejection so we do
	// not synthesize an abort turn on an idle process.
	var (
		abortAccepted      bool
		extensionGraceUsed bool
	)
	if status != statusCompleted && startupFailureCode == "" {
		var cleared bool
		abortAccepted, cleared, extensionGraceUsed = t.abortQueue(tracker)
		if status == piStatusCancelled && piIsUserStop(t.runCtx) &&
			abortAccepted && cleared && t.parkWithTracker(began, status, failure, tracker) {
			return
		}
	}
	isUserStop := piIsUserStop(t.runCtx)
	teardownDeadline := tracker.deadline()
	ctxCancelled := !teardownDeadline.IsZero()
	// Closing stdin during stop can make Pi exit cleanly without emitting agent_settled.
	endedBeforeStop := piDone(p.closed) || piDone(p.exited)
	if (extensionGraceUsed || (endedBeforeStop && piPlainCancelAbortBudget > piUserStopAbortBudget)) &&
		!isUserStop && ctxCancelled && time.Until(teardownDeadline) < piAbortKillWait {
		// A non-user-stop abort that explicitly waited past the abort step budget
		// for a slow extension settle hook (or observed a child exit during
		// clear_queue under a widened plain-cancel budget) needs a bounded
		// exit-confirmation window so a clean exit can still confirm.
		teardownDeadline = piCancelDeadlineFrom(time.Now())
	}
	settledCleanly := t.isSettledCleanly()
	var confirmed bool
	if (interrupted || ctxCancelled) && !settledCleanly {
		confirmed = p.stopAfterAbortWithDeadline(teardownDeadline, t.isSettledCleanly)
	} else {
		if !teardownDeadline.IsZero() {
			confirmed = p.stopGracefulBoundedWithDeadline(t.runCtx, teardownDeadline, t.isSettledCleanly)
		} else {
			confirmed = p.stopGracefulBounded(t.runCtx, t.isSettledCleanly)
		}
		if t.oneShot && status == statusCompleted && !confirmed && t.runCtx.Err() == nil {
			confirmed = p.stopConfirmRetry(t.runCtx)
		}
	}
	terminatedByUs := p.terminated.Load() && p.exitErr() != nil
	if confirmed && status == piStatusCancelled {
		t.mu.Lock()
		hasResult, running := t.settledClosed || t.aborted, t.running
		t.mu.Unlock()
		if hasResult {
			status, failure = t.settledStatus(abortAccepted)
		} else if running && endedBeforeStop && !terminatedByUs {
			status, failure = statusFailed, "Pi exited before agent_settled"
			interrupted = false
		}
	} else if status == statusCompleted {
		status, failure = t.settledStatus(false)
		if status == statusCompleted && !confirmed {
			status, failure = statusFailed, "Pi process exit could not be confirmed"
		}
	}
	if (status == statusAborted || status == piStatusCancelled) && !terminatedByUs && p.exitErr() != nil {
		status, failure = statusFailed, "Pi exited unsuccessfully: "+p.exitErr().Error()
		interrupted = false
	}
	outcome := t.outcomeFor(began, status, failure)
	if status == statusFailed && startupFailureCode != "" {
		outcome.FailureCode = startupFailureCode
	}
	if !confirmed && status == statusFailed && outcome.InternalReason == "" {
		outcome.InternalReason = "exit_unconfirmed"
	}
	outcome.ExitConfirmed, outcome.ExitUnconfirmed = confirmed, !confirmed
	if status == statusFailed && !interrupted && !terminatedByUs {
		if p.cmd != nil && (p.exited == nil || piDone(p.exited)) {
			mergeProcessExitDiagnostics(&outcome.Diagnostics, p.cmd.ProcessState)
		}
		if outcome.Error != "" {
			outcome.Error = withStderr(outcome.Error, "pi", p.stderrTail())
		}
	}
	p.unbind(t)
	if confirmed {
		piResidents.forget(p)
	} else {
		piResidents.hold(p)
	}
	tracker.stop()
	t.timing("pi.cleanup_completed", "code", status)
	t.deliver(outcome)
}

func (t *piTurn) outcomeFor(began time.Time, status, failure string) Outcome {
	outcome := Outcome{Status: status, Error: failure, SessionID: t.proc.sessionID, TurnID: t.id}
	t.mu.Lock()
	outcome.Output = t.output
	outcome.StopReason = t.assistantStopReason
	outcome.Usage, outcome.LastUsage = maps.Clone(t.usage), maps.Clone(t.lastUsage)
	compactions := t.compactions
	preTokens := t.compactionPreTokens
	postTokens := t.compactionPostTokens
	fallbackModel := t.compactionFallbackModel
	if status != statusCompleted {
		outcome.PublicDetail = failure
		if status == statusFailed && t.failure != "" && failure == t.failure {
			outcome.FailureCode = t.failureCode
			outcome.Diagnostics = t.diagnostics.clone()
		}
		switch {
		case t.lengthTruncated || t.assistantStopReason == "length":
			outcome.InternalReason = "length"
		case status == statusAborted || status == piStatusCancelled || t.aborted || t.assistantStopReason == "aborted":
			outcome.InternalReason = "aborted"
		case !t.settledClosed:
			outcome.InternalReason = "unsettled"
		case !t.sawAssistant && t.failure == "":
			outcome.InternalReason = "no_assistant"
		case t.proc != nil && !t.proc.res.isConfirmedStopped() && (t.proc.res.unreapedExit.Load() || t.proc.res.urgentUnconfirmed.Load() || (t.proc.exited != nil && !piDone(t.proc.exited))):
			outcome.InternalReason = "exit_unconfirmed"
		}
	}
	t.mu.Unlock()
	outcome.CompactionCount = &compactions
	if compactions > 0 {
		outcome.CompactionPreTokens = preTokens
		outcome.CompactionPostTokens = postTokens
		outcome.CompactionFallbackModel = fallbackModel
	}
	outcome.ElapsedMs = time.Since(began).Milliseconds()
	return outcome
}

// abortQueue clears queued steering before aborting and reports whether Pi
// accepted the abort while the turn was pending, whether the queue was empty,
// and whether a non-user-stop abort entered delayed extension settle grace.
func (t *piTurn) abortQueue(tracker *piCancelTracker) (accepted, empty, extensionGraceUsed bool) {
	observedAt, cancelDeadline := tracker.snapshot()
	now := time.Now()
	isUserStop := piIsUserStop(t.runCtx)
	var budgetDeadline time.Time
	if !cancelDeadline.IsZero() {
		if (isUserStop || piPlainCancelAbortBudget <= piUserStopAbortBudget) && !now.Before(cancelDeadline) {
			return false, false, false
		}
		budgetDeadline = piAbortStepDeadline(observedAt, cancelDeadline, isUserStop)
		if !now.Before(budgetDeadline) {
			return false, false, false
		}
	} else {
		budgetDeadline = now.Add(piAbortBudget)
	}
	budget, endBudget := context.WithDeadline(context.Background(), budgetDeadline)
	defer endBudget()

	var (
		tightenMu        sync.Mutex
		tightenClosed    bool
		tightenTimer     *time.Timer
		rpcCancelFn      context.CancelFunc
		rpcDeadlineTimer *time.Timer
		stopCancelWatch  func() bool
	)
	capActiveRPCLocked := func(obs, dl time.Time) {
		if tightenClosed {
			return
		}
		userStop := piIsUserStop(t.runCtx)
		stepCap := piAbortStepDeadline(obs, dl, userStop)
		if stepCap.Before(budgetDeadline) && tightenTimer == nil {
			if rem := time.Until(stepCap); rem <= 0 {
				endBudget()
			} else {
				tightenTimer = time.AfterFunc(rem, endBudget)
			}
		}
		if rpcCancelFn != nil && rpcDeadlineTimer == nil && userStop {
			if rem := time.Until(dl); rem <= 0 {
				rpcCancelFn()
			} else {
				rpcDeadlineTimer = time.AfterFunc(rem, rpcCancelFn)
			}
		}
	}
	if cancelDeadline.IsZero() && t.runCtx != nil {
		stopCancelWatch = context.AfterFunc(t.runCtx, func() {
			obs, dl := tracker.record(time.Now())
			tightenMu.Lock()
			capActiveRPCLocked(obs, dl)
			tightenMu.Unlock()
		})
	}
	defer func() {
		if stopCancelWatch != nil {
			stopCancelWatch()
		}
		tightenMu.Lock()
		tightenClosed = true
		if tightenTimer != nil {
			tightenTimer.Stop()
		}
		if rpcDeadlineTimer != nil {
			rpcDeadlineTimer.Stop()
		}
		tightenMu.Unlock()
	}()

	reply, clearErr := t.proc.call(budget, "clear_queue", nil, nil)
	if budget.Err() != nil {
		return false, false, false
	}
	var queue struct {
		Steering []string `json:"steering"`
		FollowUp []string `json:"followUp"`
	}
	empty = clearErr == nil && json.Unmarshal(reply.Data, &queue) == nil &&
		queue.Steering != nil && queue.FollowUp != nil && len(queue.Steering)+len(queue.FollowUp) == 0

	observedAt, cancelDeadline = tracker.snapshot()
	now = time.Now()
	isUserStop = piIsUserStop(t.runCtx)
	effectiveBudgetDeadline := budgetDeadline
	abortStepBudget := budget
	if !cancelDeadline.IsZero() {
		if (isUserStop || piPlainCancelAbortBudget <= piUserStopAbortBudget) && !now.Before(cancelDeadline) {
			return false, empty, false
		}
		stepCap := piAbortStepDeadline(observedAt, cancelDeadline, isUserStop)
		if stepCap.Before(effectiveBudgetDeadline) {
			effectiveBudgetDeadline = stepCap
		}
		if !now.Before(effectiveBudgetDeadline) {
			return false, empty, false
		}
		var endAbortStep context.CancelFunc
		abortStepBudget, endAbortStep = context.WithDeadline(budget, effectiveBudgetDeadline)
		defer endAbortStep()
	}

	// An aborted assistant message may precede a slow extension's settle hook.
	// Keep the RPC open for a bounded grace period to receive Pi's actual verdict.
	rpcDeadline := effectiveBudgetDeadline.Add(piExitWait)
	if isUserStop && !cancelDeadline.IsZero() && rpcDeadline.After(cancelDeadline) {
		rpcDeadline = cancelDeadline
	}
	ctx, cancel := context.WithDeadline(context.Background(), rpcDeadline)
	defer cancel()

	if cancelDeadline.IsZero() && t.runCtx != nil {
		tightenMu.Lock()
		rpcCancelFn = cancel
		if obs, dl := tracker.snapshot(); !dl.IsZero() {
			capActiveRPCLocked(obs, dl)
		}
		tightenMu.Unlock()
	}

	var graceUsed atomic.Bool
	stopTimer := context.AfterFunc(abortStepBudget, func() {
		t.mu.Lock()
		aborted := t.aborted
		t.mu.Unlock()
		if !aborted {
			cancel()
			return
		}
		if !piIsUserStop(t.runCtx) {
			graceUsed.Store(true)
		}
	})
	defer stopTimer()
	_, err := t.proc.call(ctx, "abort", nil, func() bool {
		t.mu.Lock()
		defer t.mu.Unlock()
		// Pi can report its own interruption while clear_queue is in flight.
		return !t.aborted && !t.settledClosed
	})
	return err == nil, empty, graceUsed.Load()
}

// stopAfterAbort retires a process after an explicit cancellation or timeout
// using tighter stdin-EOF and SIGTERM grace windows so a stalled child releases
// active upstream HTTP streams promptly instead of blocking for the full idle
// exit budget.
func (p *piProcess) stopAfterAbort() bool {
	if p.res.urgentUnconfirmed.Load() {
		return p.stopUrgentRetryBounded()
	}
	return p.stopAfterAbortWithDeadline(piCancelDeadlineFrom(time.Now()), nil)
}

func piUrgentStopWaitCap() time.Duration {
	waitCap := min(piExitWait, piAbortExitWait) +
		min(piTermWait, piAbortTermWait) +
		piAbortKillWait +
		min(piGroupGrace, piAbortGroupGrace) +
		min(piGroupConfirmWait, min(piAbortKillWait, piAbortGroupConfirmWait))
	if waitCap <= 0 {
		waitCap = piUserStopTotalBudget
	}
	return waitCap
}

func piCancelDeadlineFrom(observed time.Time) time.Time {
	budget := piUrgentStopWaitCap()
	if budget <= 0 {
		budget = piUserStopTotalBudget
	}
	return observed.Add(budget)
}

func (p *piProcess) closeChildPipesAsync() {
	go func() {
		if p.stdout != nil {
			_ = p.stdout.Close()
		}
	}()
	go func() {
		if p.stderrR != nil {
			_ = p.stderrR.Close()
		}
	}()
}

// drainChildPipes waits for both stdout and stderr drainers to finish within
// one shared deadline, closing any pipe that stays open asynchronously.
func (p *piProcess) drainChildPipes(budget time.Duration) {
	deadline := time.Now().Add(budget)
	if p.closed != nil && !piDone(p.closed) {
		if rem := time.Until(deadline); rem <= 0 || !piWaitClosed(p.closed, rem) {
			go func() {
				if p.stdout != nil {
					_ = p.stdout.Close()
				}
			}()
		}
	}
	if p.stderrDone != nil && !piDone(p.stderrDone) {
		if rem := time.Until(deadline); rem <= 0 || !piWaitClosed(p.stderrDone, rem) {
			go func() {
				if p.stderrR != nil {
					_ = p.stderrR.Close()
				}
			}()
		}
	}
}

func piWaitClosedOrCancel(ctx context.Context, done <-chan struct{}, budget time.Duration) (closed, cancelled bool) {
	if piDone(done) {
		return true, false
	}
	if ctx != nil && ctx.Err() != nil {
		return false, true
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	if ctx == nil {
		select {
		case <-done:
			return true, false
		case <-timer.C:
			return piDone(done), false
		}
	}
	select {
	case <-done:
		return true, false
	case <-ctx.Done():
		return piDone(done), true
	case <-timer.C:
		return piDone(done), false
	}
}

func (p *piProcess) finishUnconfirmedStop(confirmed bool) bool {
	if !confirmed {
		if p.exited != nil && !piDone(p.exited) {
			p.res.unreapedExit.Store(true)
		}
		if p.res.isConfirmedStopped() {
			piResidents.forget(p)
		} else {
			p.res.urgentUnconfirmed.Store(true)
			p.startDetachedReaper()
		}
	}
	return confirmed
}

// runStopWithDeadline serializes urgent teardown behind one absolute caller
// deadline captured when cancellation was first observed. If teardown reaches
// p.release() earlier, remaining caller wait is further capped to
// piAbortReleaseWait without ever extending past cancelDeadline.
func (p *piProcess) runStopWithDeadline(cancelDeadline time.Time, tree func(onRelease func()) bool) bool {
	if cancelDeadline.IsZero() {
		cancelDeadline = piCancelDeadlineFrom(time.Now())
	}
	remaining := time.Until(cancelDeadline)
	releaseCap := min(piAbortReleaseWait, piUrgentStopWaitCap())
	if releaseCap <= 0 {
		releaseCap = piAbortReleaseWait
	}
	var (
		watchCtx    context.Context
		cancelWatch context.CancelFunc
		waitAfter   time.Duration
		onRelease   func()
	)
	if remaining <= releaseCap {
		watchCtx = piCancelledCtx
		waitAfter = max(remaining, time.Nanosecond)
	} else {
		watchCtx, cancelWatch = context.WithTimeout(context.Background(), remaining-releaseCap)
		defer cancelWatch()
		waitAfter = releaseCap
		onRelease = cancelWatch
	}
	confirmed := p.res.stopWithContext(watchCtx, waitAfter, func() bool {
		return tree(onRelease)
	})
	return p.finishUnconfirmedStop(confirmed)
}

func (p *piProcess) runStopWithContext(ctx context.Context, tree func() bool) bool {
	waitCap := piUrgentStopWaitCap()
	confirmed := p.res.stopWithContext(ctx, waitCap, tree)
	return p.finishUnconfirmedStop(confirmed)
}

func (p *piProcess) stopAfterAbortWithDeadline(cancelDeadline time.Time, isSettled func() bool) bool {
	return p.runStopWithDeadline(cancelDeadline, func(onRelease func()) bool {
		return p.stopTreeUrgent(isSettled, onRelease)
	})
}

func (p *piProcess) stopGracefulBounded(ctx context.Context, isSettled func() bool) bool {
	if ctx != nil && ctx.Err() != nil {
		return p.stopGracefulBoundedWithDeadline(ctx, piCancelDeadlineFrom(time.Now()), isSettled)
	}
	return p.runStopWithContext(ctx, func() bool {
		return p.stopTreeGracefulBounded(ctx, isSettled, nil)
	})
}

func (p *piProcess) stopGracefulBoundedWithDeadline(ctx context.Context, cancelDeadline time.Time, isSettled func() bool) bool {
	return p.runStopWithDeadline(cancelDeadline, func(onRelease func()) bool {
		return p.stopTreeGracefulBounded(ctx, isSettled, onRelease)
	})
}

func (p *piProcess) stopTreeGracefulBounded(ctx context.Context, isSettled func() bool, onRelease func()) bool {
	go func() {
		if p.stdin != nil {
			_ = p.stdin.Close()
		}
	}()
	urgent := ctx != nil && ctx.Err() != nil
	exited := p.exited != nil && piDone(p.exited)
	if !exited && !urgent && p.exited != nil && !isFastShutdown() && piExitWait > 0 {
		var cancelled bool
		exited, cancelled = piWaitClosedOrCancel(ctx, p.exited, piExitWait)
		if cancelled {
			urgent = true
		}
	}
	if !exited {
		settledBeforeTerm := isSettled != nil && isSettled()
		termErr := piSignal(p.cmd, syscall.SIGTERM)
		if termErr == nil {
			p.terminated.Store(true)
			if isSettled != nil && !settledBeforeTerm {
				p.res.signaledWhileUnsettled.Store(true)
			}
		}
		if p.exited != nil {
			if urgent {
				termWait := min(piTermWait, piAbortTermWait)
				if termErr != nil && termWait > piAbortFailedSignalWait {
					termWait = piAbortFailedSignalWait
				}
				exited = piWaitClosed(p.exited, termWait)
			} else {
				var cancelled bool
				exited, cancelled = piWaitClosedOrCancel(ctx, p.exited, piTermWait)
				if cancelled {
					urgent = true
				}
			}
		}
		if !exited {
			settledBeforeKill := isSettled != nil && isSettled()
			killErr := piSignal(p.cmd, syscall.SIGKILL)
			if killErr == nil {
				p.terminated.Store(true)
				if isSettled != nil && !settledBeforeKill {
					p.res.signaledWhileUnsettled.Store(true)
				}
			}
			go func() {
				if p.stdout != nil {
					_ = p.stdout.Close()
				}
			}()
			if p.exited != nil {
				killWait := piAbortKillWait
				if killErr != nil && killWait > piAbortFailedSignalWait {
					killWait = piAbortFailedSignalWait
				}
				exited = piWaitClosed(p.exited, killWait)
			}
		}
	}
	if !exited {
		p.closeChildPipesAsync()
		if p.front != nil {
			p.front.Close()
		}
		p.res.unreapedExit.Store(true)
		p.res.urgentUnconfirmed.Store(true)
		p.startDetachedReaper()
		return false
	}
	if ctx != nil && ctx.Err() != nil {
		urgent = true
	}
	groupGrace := piGroupGrace
	groupConfirm := piGroupConfirmWait
	pipeDrain := piChildPipeDrain
	if urgent {
		groupGrace = min(piGroupGrace, piAbortGroupGrace)
		groupConfirm = min(piGroupConfirmWait, min(piAbortKillWait, piAbortGroupConfirmWait))
		pipeDrain = min(piChildPipeDrain, min(piAbortKillWait, piAbortPipeDrain))
	}
	confirmed := piTreeGone(p.cmd, groupGrace)
	if !confirmed {
		if piSignal(p.cmd, syscall.SIGKILL) == nil && urgent && piTreeCheck.Load() == nil {
			time.Sleep(10 * time.Millisecond)
		}
		confirmed = piTreeGone(p.cmd, groupConfirm)
	}
	if p.lineageOpID != "" {
		_ = process.ReapOperationLineage(p.lineageOpID, p.workDir)
	}
	if urgent && !confirmed {
		p.closeChildPipesAsync()
	} else {
		p.drainChildPipes(pipeDrain)
	}
	if !confirmed {
		if p.front != nil {
			p.front.Close()
		}
		p.res.urgentUnconfirmed.Store(true)
		p.startDetachedReaper()
		return false
	}
	if onRelease != nil {
		onRelease()
	}
	p.release()
	return true
}

func (p *piProcess) stopUrgentTree(probeWait time.Duration) bool {
	if p.exited != nil && !piDone(p.exited) {
		killErr := piSignal(p.cmd, syscall.SIGKILL)
		if killErr == nil {
			p.terminated.Store(true)
		}
		if killErr != nil && probeWait > piAbortFailedSignalWait {
			probeWait = piAbortFailedSignalWait
		}
		if !piWaitClosed(p.exited, probeWait) {
			p.startDetachedReaper()
			return false
		}
	}
	if p.cmd != nil {
		confirmed := piTreeGone(p.cmd, min(piGroupGrace, piAbortGroupGrace))
		if !confirmed {
			_ = piSignal(p.cmd, syscall.SIGKILL)
			confirmed = piTreeGone(p.cmd, min(piGroupConfirmWait, piAbortKillWait))
		}
		if !confirmed {
			p.startDetachedReaper()
			return false
		}
	}
	if p.lineageOpID != "" {
		_ = process.ReapOperationLineage(p.lineageOpID, p.workDir)
	}
	p.release()
	return true
}

func (p *piProcess) stopUrgentRetryBounded() bool {
	if p.res.isConfirmedStopped() {
		return true
	}
	p.startDetachedReaper()
	return p.res.isConfirmedStopped()
}

func (p *piProcess) stopUrgentIfHeld() bool {
	waitCap := min(piAbortExitWait, piAbortKillWait)
	if waitCap <= 0 {
		waitCap = piAbortKillWait
	}
	confirmed := p.res.stopBounded(waitCap, func() bool {
		return p.stopUrgentTree(waitCap)
	})
	if !confirmed {
		if p.res.isConfirmedStopped() {
			piResidents.forget(p)
		} else {
			p.startDetachedReaper()
		}
	}
	return confirmed
}

func (p *piProcess) stopConfirmRetry(ctx context.Context) bool {
	probeWait := min(piAbortExitWait, piAbortKillWait)
	if probeWait <= 0 {
		probeWait = piAbortKillWait
	}
	confirmed := p.res.stopWithContext(ctx, piUrgentStopWaitCap(), func() bool {
		return p.stopUrgentTree(probeWait)
	})
	if confirmed {
		p.res.urgentUnconfirmed.Store(false)
		p.res.unreapedExit.Store(false)
		return true
	}
	if p.res.isConfirmedStopped() {
		piResidents.forget(p)
	} else {
		p.startDetachedReaper()
	}
	return false
}

func (p *piProcess) startDetachedReaper() {
	if p.exited == nil && p.cmd == nil {
		return
	}
	p.res.reapOnce.Do(func() {
		go func() {
			if p.waitDetachedExitConfirmed() {
				piResidents.forget(p)
				return
			}
			if p.res.finalizeConfirmed(func() bool {
				if p.lineageOpID != "" {
					_ = process.ReapOperationLineage(p.lineageOpID, p.workDir)
				}
				p.release()
				return true
			}) {
				piResidents.forget(p)
			}
		}()
	})
}

func (p *piProcess) waitDetachedExitConfirmed() bool {
	if p.exited != nil {
		select {
		case <-p.exited:
		case <-p.res.confirmedChan():
			return true
		}
	}
	if p.res.isConfirmedStopped() {
		return true
	}
	if p.cmd != nil {
		if !piTreeGone(p.cmd, piGroupGrace) {
			if p.res.isConfirmedStopped() {
				return true
			}
			_ = piSignal(p.cmd, syscall.SIGKILL)
			probeBudget := min(piGroupConfirmWait, piDetachedReaperProbeBudget)
			backoff := piDetachedReaperPollInitial
			for !p.res.isConfirmedStopped() {
				if piTreeGone(p.cmd, probeBudget) {
					break
				}
				if p.res.isConfirmedStopped() {
					return true
				}
				timer := time.NewTimer(backoff)
				select {
				case <-p.res.confirmedChan():
					timer.Stop()
					return true
				case <-timer.C:
				}
				_ = piSignal(p.cmd, syscall.SIGKILL)
				if backoff < piDetachedReaperPollCeiling {
					backoff = min(backoff*2, piDetachedReaperPollCeiling)
				}
			}
		}
		if p.res.isConfirmedStopped() {
			return true
		}
	}
	return false
}

func (p *piProcess) stopTreeUrgent(isSettled func() bool, onRelease func()) bool {
	go func() {
		if p.stdin != nil {
			_ = p.stdin.Close()
		}
	}()
	exitWait := min(piExitWait, piAbortExitWait)
	termWait := min(piTermWait, piAbortTermWait)
	exited := p.exited != nil && piDone(p.exited)
	if !exited && p.exited != nil && !isFastShutdown() && exitWait > 0 {
		exited = piWaitClosed(p.exited, exitWait)
	}
	if !exited && p.exited != nil && isSettled != nil && isSettled() {
		// Normal agent_settled arrived during the short abort exit grace window;
		// stop urgent escalation and grant the remaining graceful stdin-EOF window.
		if !isFastShutdown() {
			if extra := piExitWait - exitWait; extra > 0 {
				exited = piWaitClosed(p.exited, extra)
			}
		}
	}
	if !exited {
		settledBeforeTerm := isSettled != nil && isSettled()
		termErr := piSignal(p.cmd, syscall.SIGTERM)
		if termErr == nil {
			p.terminated.Store(true)
			if isSettled != nil && !settledBeforeTerm {
				p.res.signaledWhileUnsettled.Store(true)
			}
		}
		waitAfterTerm := termWait
		if isSettled != nil && isSettled() {
			waitAfterTerm = piTermWait
		} else if termErr != nil && waitAfterTerm > piAbortFailedSignalWait {
			waitAfterTerm = piAbortFailedSignalWait
		}
		if p.exited != nil {
			exited = piWaitClosed(p.exited, waitAfterTerm)
		}
		if !exited && p.exited != nil && isSettled != nil && isSettled() {
			// Settlement arrived during the short SIGTERM window; extend to the full
			// graceful SIGTERM budget before escalating to SIGKILL.
			if extra := piTermWait - waitAfterTerm; extra > 0 {
				exited = piWaitClosed(p.exited, extra)
			}
		}
		if !exited {
			settledBeforeKill := isSettled != nil && isSettled()
			killErr := piSignal(p.cmd, syscall.SIGKILL)
			if killErr == nil {
				p.terminated.Store(true)
				if isSettled != nil && !settledBeforeKill {
					p.res.signaledWhileUnsettled.Store(true)
				}
			}
			go func() {
				if p.stdout != nil {
					_ = p.stdout.Close()
				}
			}()
			if p.exited != nil {
				killWait := piAbortKillWait
				if killErr != nil && killWait > piAbortFailedSignalWait {
					killWait = piAbortFailedSignalWait
				}
				exited = piWaitClosed(p.exited, killWait)
			}
		}
	}
	if !exited {
		// The child resisted termination past the bounded urgent window; release
		// pipes asynchronously and detach final reaping so callers never hang.
		p.closeChildPipesAsync()
		if p.front != nil {
			p.front.Close()
		}
		p.res.unreapedExit.Store(true)
		p.res.urgentUnconfirmed.Store(true)
		p.startDetachedReaper()
		return false
	}
	confirmed := piTreeGone(p.cmd, min(piGroupGrace, piAbortGroupGrace))
	if !confirmed {
		if piSignal(p.cmd, syscall.SIGKILL) == nil && piTreeCheck.Load() == nil {
			time.Sleep(10 * time.Millisecond)
		}
		confirmed = piTreeGone(p.cmd, min(piGroupConfirmWait, min(piAbortKillWait, piAbortGroupConfirmWait)))
	}
	if p.lineageOpID != "" {
		_ = process.ReapOperationLineage(p.lineageOpID, p.workDir)
	}
	if !confirmed {
		p.closeChildPipesAsync()
		if p.front != nil {
			p.front.Close()
		}
		p.res.urgentUnconfirmed.Store(true)
		p.startDetachedReaper()
		return false
	}
	p.drainChildPipes(min(piChildPipeDrain, min(piAbortKillWait, piAbortPipeDrain)))
	if onRelease != nil {
		onRelease()
	}
	p.release()
	return true
}

// settledStatus decides a turn that settled normally, after the stop.
func (t *piTurn) settledStatus(abortAccepted bool) (string, string) {
	t.mu.Lock()
	failure, aborted, compactionAbortRequested, sawAssistant := t.failure, t.aborted, t.compactionAbortRequested, t.sawAssistant
	// An idle Pi also accepts abort. Only an aborted settle attributes it to this turn.
	cancelled := abortAccepted && t.settleAborted
	t.mu.Unlock()
	p := t.proc
	switch {
	case cancelled:
		return piStatusCancelled, "operation cancelled"
	case compactionAbortRequested:
		return statusFailed, failure
	case aborted:
		return statusAborted, failure
	case failure != "":
		return statusFailed, failure
	case !sawAssistant:
		return statusFailed, "Pi settled without an assistant result"
	case p.exitErr() != nil && (!p.terminated.Load() || p.res.signaledWhileUnsettled.Load()):
		return statusFailed, "Pi exited unsuccessfully: " + p.exitErr().Error()
	case !p.res.isConfirmedStopped() && (p.res.unreapedExit.Load() || p.res.urgentUnconfirmed.Load() || (p.exited != nil && !piDone(p.exited))):
		return statusFailed, "Pi process exit could not be confirmed"
	}
	if !t.oneShot {
		if err := piValidateSession(p.sessionDir, p.sessionID, p.contextDir); err != nil {
			return statusFailed, err.Error()
		}
	}
	return statusCompleted, ""
}
