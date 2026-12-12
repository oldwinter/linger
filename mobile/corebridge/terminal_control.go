package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/oldwinter/linger/mobile/internal/herdr"
)

// A control change belongs to one existing attach. Never open a second
// session or silently fall back to writing through REST on a mode failure.
func (r *Runtime) changeTerminalControl(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string `json:"address"`
		ComputerID string `json:"computer_id"`
		Observe    *bool  `json:"observe"`
	}
	if err := decodePayload(payload, &p); err != nil || p.Observe == nil || p.Address == "" || p.ComputerID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("an explicit mode, computer and address are required")
	}
	ts := r.terminalsState()
	ts.mu.Lock()
	result := TerminalAttachStateDTO{ComputerID: p.ComputerID, Address: p.Address, Active: true, Mode: string(herdr.AttachModeWebSocket), Observe: *p.Observe}
	if ts.demoAttachStop != nil && ts.demoAttachAddr == p.Address && ts.demoAttachComp == p.ComputerID {
		ts.attachObserve = *p.Observe
		ts.mu.Unlock()
		result.Demo = true
		return result, "", nil
	}
	att := ts.attach
	if att == nil || ts.attachAddr != p.Address || ts.attachCompID != p.ComputerID || ts.attachMode != herdr.AttachModeWebSocket {
		ts.mu.Unlock()
		return nil, "ATTACH_REQUIRED", errors.New("connect to the live terminal first")
	}
	ts.mu.Unlock()
	// Older endpoints may not acknowledge a control frame. Fail closed before
	// the client's compatibility timeout can assume the requested mode.
	deadline, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	err := att.SetMode(deadline, *p.Observe)
	cancel()
	ts.mu.Lock()
	defer ts.mu.Unlock()
	if err != nil {
		return nil, herdrErrorCode(err), err
	}
	if ts.attach != att || att.Mode() != herdr.AttachModeWebSocket || att.Observe() != *p.Observe {
		return nil, "ATTACH_CHANGED", errors.New("terminal attach changed")
	}
	ts.attachObserve = *p.Observe
	return result, "", nil
}

func (st *terminalsRuntimeState) stopAttach() {
	st.mu.Lock()
	att := st.attach
	st.attach = nil
	st.attachAddr = ""
	st.attachCompID = ""
	st.attachMode = herdr.AttachModeDisconnected
	st.attachObserve = false
	st.attachBuffer = ""

	demoCancel := st.demoAttachStop
	st.demoAttachStop = nil
	st.demoAttachAddr = ""
	st.demoAttachComp = ""
	st.mu.Unlock()

	if demoCancel != nil {
		demoCancel()
	}
	if att != nil {
		_ = att.Close()
	}
}

func (st *terminalsRuntimeState) closeAll() {
	st.stopAttach()
}

func (st *terminalsRuntimeState) attachSnapshotFor(compID, address string) (herdr.AttachMode, bool, bool) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.attach != nil && st.attachAddr == address && (compID == "" || st.attachCompID == compID) {
		return st.attachMode, true, st.attachObserve
	}
	if st.demoAttachStop != nil && st.demoAttachAddr == address && (compID == "" || st.demoAttachComp == compID) {
		return herdr.AttachModeWebSocket, true, st.attachObserve
	}
	return herdr.AttachModeDisconnected, false, false
}
