package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

func buildRunActionsTool(goos string) tool {
	names := slices.Sorted(maps.Keys(inputTools))
	if goos != "darwin" {
		names = slices.DeleteFunc(names, func(n string) bool { return n == "invoke_menu" })
	}
	step := map[string]any{"type": "object", "properties": map[string]any{"tool": map[string]any{"type": "string", "enum": names}}, "required": []string{"tool"}}
	batchDescription := "Preferred for two or more inputs you can already plan on one get_window_state snapshot, for example set a field, click Save and press Return. Each step names an input tool with its usual arguments, such as pid, window_id and element_token. Runs the steps in order, stops at the first failed step and says which steps ran, then reads the last step's window once, as one input does. Steps keep their tokens valid for the next steps; a token from an older read is refused. Pass read with get_window_state arguments such as {pid, window_id, include_screenshot: true} to attach a final screenshot."
	if goos == "darwin" {
		batchDescription = "Runs one or more planned inputs in one call, for example cmd+shift+g, type a path and press Return. Each step names an input tool with its usual arguments, such as pid, window_id and element_token. Runs the steps in order and stops at the first failed step and says which steps ran. Inputs keep the read's tokens valid, so later steps can use them; a token from an older read is refused, and a step with role and name is found when it runs. Steps report only whether they were sent. The call then reads the window once and returns what changed: by default the last step's window, or the app's focused window when that step names none; pass read with get_window_state arguments, such as {pid, window_id, query}, to read another window."
	}
	batchProperties := map[string]any{"actions": map[string]any{"type": "array", "minItems": 1, "maxItems": maxBatchActions, "items": step}}
	if goos == "darwin" || goos == "windows" {
		desc := "get_window_state arguments for the read after the last step; pass {pid, window_id, include_screenshot: true} for a final screenshot."
		if goos == "darwin" {
			desc = "get_window_state arguments for the read after the last step; defaults to the last step's window with since: \"latest\"."
		}
		batchProperties["read"] = map[string]any{"type": "object", "description": desc}
	}
	return tool{Name: "run_actions", Description: batchDescription, InputSchema: schema(batchProperties, "actions")}
}

func isMacBackgroundBatchStep(name string, step map[string]any) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	if !backgroundTools[name] && name != "set_value" {
		return false
	}
	if foregroundInput(name, step) {
		return false
	}
	if modifiers, _ := step["modifier"].([]any); len(modifiers) > 0 {
		return false
	}
	return true
}

func (c *cuaSession) checkWindowToken(arguments map[string]any) error {
	if (runtime.GOOS == "darwin" || runtime.GOOS == "windows") && arguments["window_id"] != nil && c.snapshots != nil && c.snapshots.staleWindowToken(arguments) {
		return codedErrorf("COMPUTER_STALE_SNAPSHOT", "read the target window again before sending input: %w", errNotSent)
	}
	return nil
}

func validVisualWindow(arguments map[string]any, mode string) bool {
	pid, _ := arguments["pid"].(float64)
	window, _ := arguments["window_id"].(float64)
	return (mode == "always" || mode == "if_changed") && pid > 0 && pid == float64(int(pid)) && window > 0 && window == float64(int(window))
}

func isImagePart(item json.RawMessage) bool {
	var part struct{ Type string }
	return json.Unmarshal(item, &part) == nil && part.Type == "image"
}

type canonicalRunActions struct {
	Actions []map[string]any
	Read    map[string]any
}

// decodeCanonicalRunActions parses run_actions strictly by exact lowercase JSON
// keys (matching permission.GUIReuseKey) and rejects ambiguous mixed-case
// aliases before review or execution.
func decodeCanonicalRunActions(args json.RawMessage) (canonicalRunActions, error) {
	var raw map[string]json.RawMessage
	if json.Unmarshal(args, &raw) != nil || raw == nil {
		return canonicalRunActions{}, fmt.Errorf("actions must list 1 to %d steps: %w", maxBatchActions, errNotSent)
	}
	for key := range raw {
		if (strings.EqualFold(key, "actions") && key != "actions") || (strings.EqualFold(key, "read") && key != "read") {
			return canonicalRunActions{}, codedErrorf("COMPUTER_INPUT_NOT_SENT", "unsupported batch field spelling %q; use lowercase actions and read: %w", key, errNotSent)
		}
	}
	var out canonicalRunActions
	actionsRaw, ok := raw["actions"]
	if !ok || json.Unmarshal(actionsRaw, &out.Actions) != nil || len(out.Actions) == 0 || len(out.Actions) > maxBatchActions {
		return canonicalRunActions{}, fmt.Errorf("actions must list 1 to %d steps: %w", maxBatchActions, errNotSent)
	}
	for i, step := range out.Actions {
		if step == nil {
			return canonicalRunActions{}, fmt.Errorf("step %d: must be an object: %w", i+1, errNotSent)
		}
		for key := range step {
			if strings.EqualFold(key, "tool") && key != "tool" {
				return canonicalRunActions{}, codedErrorf("COMPUTER_INPUT_NOT_SENT", "step %d: unsupported tool field spelling %q; use lowercase tool: %w", i+1, key, errNotSent)
			}
			if strings.EqualFold(key, "delivery_mode") && key != "delivery_mode" {
				return canonicalRunActions{}, codedErrorf("COMPUTER_INPUT_NOT_SENT", "step %d: unsupported delivery_mode spelling %q; use lowercase delivery_mode: %w", i+1, key, errNotSent)
			}
		}
	}
	if readRaw, ok := raw["read"]; ok && len(readRaw) > 0 && string(readRaw) != "null" {
		if json.Unmarshal(readRaw, &out.Read) != nil {
			return canonicalRunActions{}, fmt.Errorf("read must be a JSON object: %w", errNotSent)
		}
	}
	return out, nil
}

// runActions sends inputs planned on one snapshot in order and reads the last
// window once. Each step is its own driver call: an input does not replace the
// snapshot, so later steps keep their tokens, and a token from an older read
// is refused instead of rebound to another element with the same label, as
// Cua run_steps would.
func (c *cuaSession) runActions(ctx context.Context, args json.RawMessage) (json.RawMessage, error) {
	params, err := decodeCanonicalRunActions(args)
	if err != nil {
		return nil, err
	}
	names := make([]string, len(params.Actions))
	allBackground := runtime.GOOS == "darwin"
	batchTargetPID := 0
	for i, step := range params.Actions {
		names[i], _ = step["tool"].(string)
		if !inputTools[names[i]] || (runtime.GOOS != "darwin" && names[i] == "invoke_menu") {
			return nil, fmt.Errorf("step %d: tool must be one of the window input tools", i+1)
		}
		delete(step, "tool")
		for key := range step {
			if key == "session" || strings.HasPrefix(key, "_") {
				return nil, fmt.Errorf("step %d: %s is owned by the Computer", i+1, key)
			}
		}
		// All tokens in the batch were chosen before its first input.
		if err := c.checkWindowToken(step); err != nil {
			return nil, fmt.Errorf("step %d: batch was not sent: %w", i+1, err)
		}
		if allBackground {
			p, okP := asFloat64(step["pid"])
			_, stepWID := c.targetWindow(step)
			if !isMacBackgroundBatchStep(names[i], step) || located(names[i], step) || (stepWID > 0 && c.isWindowOtherSpace(float64(stepWID))) || ((names[i] == "click" || names[i] == "set_value") && c.isOverlayEditableToken(step["element_token"])) || (names[i] == "click" && (c.isMenuBarToken(step["element_token"]) || (step["x"] != nil && c.isWindowAXUnresolved(step["window_id"])))) || !okP || p <= 0 || (batchTargetPID != 0 && batchTargetPID != int(p)) {
				allBackground = false
			} else {
				batchTargetPID = int(p)
			}
		}
	}
	var batchFocusOpID string
	var batchFocusLeaseToken uint64
	var batchFocusPreRev uint64
	if ht := c.humanTakeover(); ht != nil {
		if c.op != nil {
			batchFocusOpID = c.op.humanTakeoverOpID()
			batchFocusLeaseToken = c.op.humanTakeoverLeaseToken()
		}
		batchFocusPreRev = ht.LeaseRevision(batchFocusLeaseToken, batchFocusOpID)
	}
	batchPrevFrontPID := 0
	if allBackground && batchTargetPID > 0 {
		if front, frontErr := frontmostPID(ctx); frontErr == nil && front > 0 {
			batchPrevFrontPID = front
		}
	}
	batchFocusManaged := allBackground && batchTargetPID > 0 && batchPrevFrontPID > 0
	batchTargetBundleID := ""
	if allBackground && batchTargetPID > 0 && runtime.GOOS == "darwin" {
		if bid, _, ok := electronAXAppIdentity(ctx, batchTargetPID); ok {
			batchTargetBundleID = bid
		}
	}
	batchDispatched := false
	batchEscalated := false
	batchUnknown := false
	batchTrackedPID := 0
	var batchTrackedWID uint32
	if batchFocusManaged {
		defer func() {
			if batchDispatched && !batchEscalated {
				c.restoreFocusIfStolenWithLeaseRev(ctx, batchPrevFrontPID, batchTargetPID, batchFocusLeaseToken, batchFocusOpID, batchFocusPreRev)
			}
		}()
	}
	var batchReceipt *actionReceipt
	batchJournaled := false
	finishBatchJournal := func() error {
		if batchReceipt == nil {
			return nil
		}
		r := batchReceipt
		batchReceipt = nil
		c.invalidateModalPanels(batchTargetPID)
		if batchUnknown {
			c.mu.Lock()
			c.unknown = r
			c.mu.Unlock()
			c.op.markUnknown()
		}
		if finErr := r.finish(!batchUnknown); finErr != nil {
			c.mu.Lock()
			c.unknown = r
			c.mu.Unlock()
			c.op.markUnknown()
			return errors.Join(mcpproxy.ErrCleanupUnconfirmed, finErr)
		}
		return nil
	}
	if ht := c.humanTakeover(); ht != nil {
		var batchOpID string
		var batchLeaseToken uint64
		if c.op != nil {
			batchOpID = c.op.humanTakeoverOpID()
			batchLeaseToken = c.op.humanTakeoverLeaseToken()
		}
		if ht.IsStoppedForLease(batchLeaseToken, batchOpID) {
			return nil, fmt.Errorf("%w: %w", uiruntime.ErrHumanKeptControl, errNotSent)
		}
		if ht.IsMonitorPendingStart() || ht.IsPausedForLease(batchLeaseToken, batchOpID) || ht.LeaseRevision(batchLeaseToken, batchOpID) != c.lastHumanTakeoverRev.Load() {
			c.invalidateSnapshotsAfterPause()
			return nil, codedErrorf("COMPUTER_STALE_SNAPSHOT", "paused for human input before batch; observe again: %w", errNotSent)
		}
	}
	if c.op != nil && c.op.pauseGate != nil && (c.op.pauseGate.IsPaused() || c.op.pauseGate.Revision() != c.lastPauseRev.Load()) {
		c.invalidateSnapshotsAfterPause()
		return nil, codedErrorf("COMPUTER_STALE_SNAPSHOT", "paused by user before batch; observe again: %w", errNotSent)
	}
	type batchOccPair struct {
		pid int64
		wid int64
	}
	seenOcc := make(map[batchOccPair]bool, 2)
	for _, step := range params.Actions {
		occPID, occWid := c.occlusionTarget(step)
		p, _ := asFloat64(occPID)
		w, _ := asFloat64(occWid)
		if p <= 0 && w <= 0 {
			continue
		}
		pair := batchOccPair{pid: int64(p), wid: int64(w)}
		if seenOcc[pair] {
			continue
		}
		seenOcc[pair] = true
		if info, _, blocked := c.checkSharedBrowserOcclusion(ctx, occPID, occWid, true, false); blocked {
			return windowOccludedToolResult(info), nil
		}
	}
	if c.uiFeatures().SettleV2 && allBackground && c.op != nil && c.op.manager != nil && c.op.manager.journal != nil {
		c.op.manager.retryCleanup()
		id := actionIdentity{AgentID: c.op.spec.AgentID, OperationID: c.op.identity.OperationID, Session: c.label, Background: !holdsFocus(ctx)}
		var jErr error
		batchReceipt, jErr = c.op.manager.journal.begin(ctx, id)
		if jErr != nil {
			return nil, jErr
		}
		batchJournaled = true
		c.invalidateModalPanels(batchTargetPID)
		defer func() {
			_ = finishBatchJournal()
		}()
	}
	var reports []json.RawMessage
	first := 0
	total := len(params.Actions)
	stopped := func(message string, cause error) (json.RawMessage, error) {
		note, _ := json.Marshal(map[string]string{"type": "text", "text": message})
		sc := map[string]any{"outcome": "failed", "completed_steps": first}
		if code := uiruntime.ErrorCode(cause); code != "" {
			sc["code"] = code
		}
		// stopped is only used after at least one step completed (first > 0).
		// Do not emit front_window_blocked here, or runtime.mjs would retry
		// the entire run_actions call individually and replay completed steps.
		if errors.Is(cause, errUIReviewDenied) {
			sc["error_reason"] = "review_denied"
		}
		if hint := escalationHintFromError(cause); hint != nil {
			sc["escalation_hint"] = hint
			if hint.RetryAfterMS > 0 {
				sc["retry_after_ms"] = hint.RetryAfterMS
			}
		}
		return json.Marshal(map[string]any{
			"isError": true, "content": append(reports, note),
			"structuredContent": sc,
		})
	}
	// send runs steps first..last (0-based) as one driver call and keeps its
	// report. A failure names the completed prefix, the state of the failed
	// steps and the suffix that was never sent, so only inputs proven unsent
	// are resent.
	sawPostMessageHotkey := false
	send := func(last int, name string, arguments any) (json.RawMessage, error) {
		stepCtx := context.WithValue(ctx, cuaInternalInput{}, cuaBatchContext{
			checked:        allBackground && last > 0,
			focusManaged:   batchFocusManaged,
			journaled:      batchJournaled,
			targetPID:      batchTargetPID,
			targetBundleID: batchTargetBundleID,
			dispatched:     &batchDispatched,
			escalated:      &batchEscalated,
			unknown:        &batchUnknown,
			trackedPID:     &batchTrackedPID,
			trackedWID:     &batchTrackedWID,
		})
		encoded, _ := json.Marshal(arguments)
		result, err := c.call(stepCtx, name, encoded)
		steps := fmt.Sprintf("Step %d", first+1)
		if last > first {
			steps = fmt.Sprintf("Steps %d-%d", first+1, last+1)
		}
		rest := ""
		if last+2 == total {
			rest = fmt.Sprintf(" Step %d was not sent.", total)
		} else if last+1 < total {
			rest = fmt.Sprintf(" Steps %d-%d were not sent.", last+2, total)
		}
		done := map[bool]string{true: "Step 1 completed. ", false: fmt.Sprintf("Steps 1-%d completed. ", first)}[first == 1]
		if first == 0 {
			done = ""
		}
		switch {
		case err == nil:
		case errors.Is(err, errOutcomeUnknown), errors.Is(err, mcpproxy.ErrCleanupUnconfirmed):
			return nil, fmt.Errorf("%s%s has an unknown outcome: do not resend it. Further writes in this Operation are blocked: %w.%s", done, steps, err, rest)
		case errors.Is(err, errNotSent):
			if first > 0 {
				return stopped(fmt.Sprintf("%sDo not replay the completed steps. %s was not sent: %s.%s", done, steps, err, rest), err)
			}
			return nil, fmt.Errorf("%s was not sent: %w.%s", steps, err, rest)
		default:
			return nil, fmt.Errorf("%s%s failed and may have taken effect: read the window before resending it: %w.%s", done, steps, err, rest)
		}
		var reply struct {
			IsError    bool              `json:"isError"`
			Content    []json.RawMessage `json:"content"`
			Structured json.RawMessage   `json:"structuredContent"`
		}
		if json.Unmarshal(result, &reply) == nil && reply.IsError {
			hint := ""
			if isDoubleClickFallbackError(result) {
				hint = doubleClickFallbackHint(runtime.GOOS)
			}
			note, _ := json.Marshal(map[string]string{"type": "text", "text": fmt.Sprintf("%s%s failed; the driver report below says which of them ran, and a failed step may have taken effect: read the window before resending it.%s%s", done, steps, rest, hint)})
			out := map[string]any{"isError": true, "content": append(append(reports, note), reply.Content...)}
			if len(reply.Structured) > 0 && string(reply.Structured) != "null" {
				var sc map[string]any
				if json.Unmarshal(reply.Structured, &sc) == nil && sc != nil {
					if first > 0 {
						// Earlier steps already ran, so do not mark the whole
						// batch as not_dispatched.
						delete(sc, "outcome")
					}
					out["structuredContent"] = sc
				}
			}
			refused, _ := json.Marshal(out)
			return refused, nil
		}
		if stepArgs, ok := arguments.(map[string]any); ok && isWindowsPostMessageHotkey(runtime.GOOS, name, stepArgs, result) {
			sawPostMessageHotkey = true
		}
		reports = append(reports, reply.Content...)
		first = last + 1
		return nil, nil
	}
	var target map[string]any
	for i, step := range params.Actions {
		if names[i] == "type_text" && i > 0 && (names[i-1] == "hotkey" || names[i-1] == "press_key") {
			// A shortcut such as cmd+shift+n or cmd+shift+g opens the field
			// the text is for a moment later; text sent before it lands in
			// the window, where a paste would drop copied files.
			var waitErr error
			if c.uiFeatures().SettleV2 {
				waitPID, waitWID := settlerWindowTarget(step)
				if waitPID == 0 && target != nil {
					waitPID, waitWID = settlerWindowTarget(target)
				}
				if waitPID > 0 {
					if c.settler.Remaining(waitPID, waitWID) == 0 {
						c.settler.DeferApp(waitPID, inputSettle)
					}
					waitErr = c.settler.Wait(ctx, waitPID, waitWID, sleepContext, nil)
				} else {
					waitErr = sleepContext(ctx, inputSettle)
				}
			} else {
				waitErr = sleepContext(ctx, inputSettle)
			}
			if waitErr != nil {
				return nil, fmt.Errorf("Steps 1-%d completed; steps %d-%d were not sent: %w", i, i+1, total, waitErr)
			}
		}
		if refused, err := send(i, names[i], step); refused != nil || err != nil {
			return refused, err
		}
		if step["pid"] != nil {
			target = map[string]any{"pid": step["pid"], "window_id": step["window_id"], "session": c.label}
		}
	}
	if finErr := finishBatchJournal(); finErr != nil {
		return nil, fmt.Errorf("Steps 1-%d completed; journal cleanup failed: %w", total, finErr)
	}
	if batchFocusManaged && batchDispatched && !batchEscalated {
		c.restoreFocusIfStolenWithLeaseRev(ctx, batchPrevFrontPID, batchTargetPID, batchFocusLeaseToken, batchFocusOpID, batchFocusPreRev)
	}
	if runtime.GOOS == "darwin" && params.Read == nil && target != nil {
		// Every input call ends with a read, as Codex's REPL ends a script
		// with getAXState, so the Agent never spends a turn only to look.
		params.Read = map[string]any{"pid": target["pid"], "since": "latest"}
		if target["window_id"] != nil {
			params.Read["window_id"] = target["window_id"]
		}
	}
	var readMeta json.RawMessage
	explicitRead := shouldRunExplicitBatchRead(runtime.GOOS, params.Read)
	var orderedModalIDs []uint32
	if explicitRead {
		backfillBatchReadTarget(params.Read, target)
		probePID := params.Read["pid"]
		probeWindow := params.Read["window_id"]
		if probePID == nil && target != nil {
			probePID = target["pid"]
		}
		if probeWindow == nil && target != nil {
			probeWindow = target["window_id"]
		}
		probe := &batchReadProbe{
			prevRows: c.currentWindowRows(probePID, probeWindow),
		}
		encoded, _ := json.Marshal(params.Read)
		readCtx := context.WithValue(ctx, batchReadProbeKey{}, probe)
		read, err := c.call(readCtx, "get_window_state", encoded)
		if err != nil {
			if errors.Is(err, errNotSent) && !errors.Is(err, mcpproxy.ErrCleanupUnconfirmed) && !errors.Is(err, errOutcomeUnknown) {
				return stopped(fmt.Sprintf("All %d steps completed. Do not replay them. Only the final read was not sent: %s", total, err), err)
			}
			return nil, fmt.Errorf("Steps 1-%d completed; the read after them failed: %w", total, err)
		}
		var reply struct {
			Content []json.RawMessage `json:"content"`
			Meta    json.RawMessage   `json:"_meta"`
		}
		if json.Unmarshal(read, &reply) == nil {
			reports = append(reports, reply.Content...)
			if len(reply.Meta) > 0 && string(reply.Meta) != "null" {
				readMeta = reply.Meta
			}
		}
		if probePID != nil && probeWindow != nil && c.shouldProbeOwnedWindows(runtime.GOOS, "run_actions", probePID, probe.readUnavailable, probe.wasReindexed, probe.wasUnchanged) {
			ownedNotes, detectedIDs, probedPanels := c.detectNewOwnedWindows(ctx, runtime.GOOS, probePID, probeWindow, c.label, probe.panelState)
			if len(ownedNotes) > 0 {
				reports = append(reports, ownedNotes...)
			}
			var layer8IDs []uint32
			if probedPanels.ok {
				var panelNote string
				panelNote, layer8IDs = modalPanelInfoFrom(probedPanels.panels, probeWindow)
				if !probe.panelState.ok && panelNote != "" {
					if notePart, marshalErr := json.Marshal(map[string]string{"type": "text", "text": panelNote}); marshalErr == nil {
						reports = append(reports, notePart)
					}
				}
			}
			// Preserve layer-8 modal priority ahead of layer-0 AX modals even
			// when the trailing get_window_state returned isError: true and
			// finishInput skipped modalPanelInfoFrom.
			if len(layer8IDs) > 0 || len(detectedIDs) > 0 {
				orderedModalIDs = make([]uint32, 0, len(layer8IDs)+len(detectedIDs))
				orderedModalIDs = append(orderedModalIDs, layer8IDs...)
				orderedModalIDs = append(orderedModalIDs, detectedIDs...)
			}
		}
	}
	payload := map[string]any{"content": reports}
	if len(readMeta) > 0 {
		payload["_meta"] = readMeta
	}
	result, _ := json.Marshal(payload)
	if len(orderedModalIDs) > 0 {
		result = withModalWindowIDs(result, orderedModalIDs)
	}
	if target == nil || runtime.GOOS == "darwin" || explicitRead {
		// The explicit read above already captured the final state.
		if sawPostMessageHotkey {
			result = withNote(result, windowsPostMessageHotkeyNote)
		}
		return result, nil
	}
	if target["window_id"] == nil {
		top, err := c.topWindow(ctx, target["pid"])
		if err != nil || top == nil {
			if sawPostMessageHotkey {
				result = withNote(result, windowsPostMessageHotkeyNote)
			}
			// The input was sent; a failed window lookup only skips the readback.
			return result, nil
		}
		target["window_id"] = top.WindowID
	}
	combined, dialogIDs, _ := c.withWindowState(ctx, "run_actions", target, result, "")
	if len(dialogIDs) > 0 {
		combined = withModalWindowIDs(combined, dialogIDs)
	}
	if sawPostMessageHotkey {
		combined = withNote(combined, windowsPostMessageHotkeyNote)
	}
	return combined, nil
}

type batchReadProbeKey struct{}

type panelProbeResult struct {
	panels    []modalPanel
	ok        bool
	attempted bool
}

type batchReadProbe struct {
	prevRows        map[string]string
	readUnavailable bool
	wasReindexed    bool
	wasUnchanged    bool
	panelState      panelProbeResult
}

func (c *cuaSession) currentWindowRows(pid, window any) map[string]string {
	if rows := c.snapshots.currentRows(pid, window); len(rows) > 0 {
		return rows
	}
	if c.op == nil {
		return nil
	}
	p, okP := asFloat64(pid)
	w, okW := asFloat64(window)
	if !okP || !okW || p <= 0 || w <= 0 {
		return nil
	}
	raw := c.op.reads.rowsFor(int64(p), int64(w))
	if len(raw) == 0 {
		return nil
	}
	rows := make(map[string]string, len(raw))
	for idx, body := range raw {
		rows[strconv.Itoa(idx)] = fmt.Sprintf("[%d] %s", idx, body)
	}
	return rows
}

func (p *batchReadProbe) observe(result json.RawMessage, err error) {
	if err != nil {
		p.readUnavailable = true
		return
	}
	var view struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Structured struct {
			Degraded    string `json:"degraded_reason"`
			SinceStatus string `json:"since_status"`
			Tree        string `json:"tree_markdown"`
			TreeDiff    string `json:"tree_diff"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &view) != nil || view.IsError || view.Structured.Degraded != "" {
		p.readUnavailable = true
		return
	}
	p.wasReindexed = view.Structured.SinceStatus == "reindexed" || strings.HasPrefix(view.Structured.TreeDiff, "reindexed:")
	p.wasUnchanged = view.Structured.SinceStatus == "no_change"
	if !p.wasUnchanged && !p.wasReindexed && view.Structured.SinceStatus == "" && len(p.prevRows) > 0 {
		// Explicit full reads (such as clickMany with {screenshot: true}) omit
		// since: "latest", so compare the new AX tree rows against the window's
		// pre-batch snapshot to detect an unchanged window on macOS and Windows.
		newRows := parseSnapshotRows(view.Structured.Tree)
		if len(newRows) == 0 {
			var sb strings.Builder
			for _, part := range view.Content {
				if part.Type == "text" {
					sb.WriteString(part.Text)
					sb.WriteByte('\n')
				}
			}
			newRows = parseSnapshotRows(sb.String())
		}
		if len(newRows) > 0 && maps.Equal(p.prevRows, newRows) {
			p.wasUnchanged = true
		}
	}
}

// shouldRunExplicitBatchRead reports whether runActions should execute
// params.Read directly through get_window_state (always on macOS when present,
// and on Windows when the caller explicitly requested a final screenshot).
func shouldRunExplicitBatchRead(goos string, read map[string]any) bool {
	if read == nil {
		return false
	}
	if goos == "darwin" {
		return true
	}
	wantShot, _ := read["include_screenshot"].(bool)
	return wantShot
}

// backfillBatchReadTarget copies pid and window_id from the last batch action
// only when the explicit read omitted both, preserving focused-window reads
// (such as {pid, max_depth: 3} for macOS sheets) and cross-window reads.
func backfillBatchReadTarget(read, target map[string]any) {
	if read == nil || target == nil || read["pid"] != nil || read["window_id"] != nil {
		return
	}
	if target["pid"] != nil {
		read["pid"] = target["pid"]
	}
	if target["window_id"] != nil {
		read["window_id"] = target["window_id"]
	}
}

// inputTools change a window. Their results report delivery, and often an
// unverifiable effect, but not what the window shows afterwards.
var inputTools = map[string]bool{"click": true, "double_click": true, "right_click": true, "drag": true, "scroll": true, "type_text": true, "set_value": true, "press_key": true, "hotkey": true, "invoke_menu": true}

// windowTools move or raise a window without sending it input.
var windowTools = map[string]bool{"bring_to_front": true, "set_window_frame": true}

// windowViewDelay lets an input's effect render before the read for actions
// that commonly open menus, dialogs, or focus changes (click, press_key,
// hotkey, select_menu, run_actions).
var windowViewDelay = 100 * time.Millisecond

// windowQuickViewDelay is a shorter render settle for in-place inputs
// (scroll, set_value, type_text, hover) that rarely spawn new windows.
var windowQuickViewDelay = 30 * time.Millisecond

func viewDelayForTool(toolName string) time.Duration {
	switch toolName {
	case "scroll", "set_value", "type_text", "hover":
		return windowQuickViewDelay
	default:
		return windowViewDelay
	}
}
