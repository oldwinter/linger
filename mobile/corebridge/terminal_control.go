package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/herdr"
)

func attachComputerMatches(attachedCompID, requestedCompID string, isCompanion bool) bool {
	if attachedCompID == requestedCompID {
		return true
	}
	return isCompanion && requestedCompID == ""
}

// A control change belongs to one existing attach. Never open a second
// session or silently fall back to writing through REST on a mode failure.
func (r *Runtime) changeTerminalControl(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string `json:"address"`
		ComputerID string `json:"computer_id"`
		Observe    *bool  `json:"observe"`
	}
	if err := decodePayload(payload, &p); err != nil || p.Observe == nil {
		return nil, "INVALID_PAYLOAD", errors.New("an explicit mode and address are required")
	}
	addr := strings.TrimSpace(p.Address)
	compID := strings.TrimSpace(p.ComputerID)
	if addr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("an explicit mode and address are required")
	}
	isCompanion := r.store != nil && r.store.SessionFor(ctx).Client != nil && r.store.SessionFor(ctx).Client.Mode() == api.AuthModeCompanion

	ts := r.terminalsState()
	ts.mu.Lock()
	if ts.demoAttachStop != nil && ts.demoAttachAddr == addr && (ts.demoAttachComp == compID || compID == "") {
		ts.attachObserve = *p.Observe
		resolvedComp := ts.demoAttachComp
		ts.mu.Unlock()
		return TerminalAttachStateDTO{
			ComputerID: resolvedComp,
			Address:    addr,
			Active:     true,
			Mode:       string(herdr.AttachModeWebSocket),
			Observe:    *p.Observe,
			Demo:       true,
		}, "", nil
	}
	att := ts.attach
	mode := ts.attachMode
	if att == nil || ts.attachAddr != addr {
		ts.mu.Unlock()
		return nil, "ATTACH_REQUIRED", errors.New("connect to the live terminal first")
	}
	if !attachComputerMatches(ts.attachCompID, compID, isCompanion) {
		code := "ATTACH_REQUIRED"
		if compID == "" {
			code = "INVALID_PAYLOAD"
		}
		ts.mu.Unlock()
		return nil, code, errors.New("connect to the live terminal first")
	}
	if mode != herdr.AttachModeWebSocket && mode != herdr.AttachModePolling {
		ts.mu.Unlock()
		return nil, "ATTACH_REQUIRED", errors.New("connect to the live terminal first")
	}
	ts.mu.Unlock()

	// Older endpoints may not acknowledge a control frame. Fail closed before
	// the client's compatibility timeout can assume the requested mode.
	deadline, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	finalMode, err := setLiveControl(deadline, att, *p.Observe)
	cancel()
	ts.mu.Lock()
	defer ts.mu.Unlock()
	if err != nil {
		return nil, herdrErrorCode(err), err
	}
	if ts.attach != att ||
		(finalMode != herdr.AttachModeWebSocket && finalMode != herdr.AttachModePolling) ||
		att.Observe() != *p.Observe {
		return nil, "ATTACH_CHANGED", errors.New("terminal attach changed")
	}
	ts.attachMode = finalMode
	ts.attachObserve = *p.Observe
	return TerminalAttachStateDTO{
		ComputerID: ts.attachCompID,
		Address:    addr,
		Active:     true,
		Mode:       string(finalMode),
		Observe:    *p.Observe,
	}, "", nil
}

// The relay upgrades the socket before its downstream PTY is ready.
// Only retry a rejected mode frame on that same attach, never a keystroke.
// Polling fallback sessions also allow explicit observe/control toggling for REST actions.
func setLiveControl(ctx context.Context, att *herdr.AttachClient, observe bool) (herdr.AttachMode, error) {
	for {
		mode := att.Mode()
		if mode != herdr.AttachModeWebSocket && mode != herdr.AttachModePolling {
			return herdr.AttachModeDisconnected, herdr.ErrNotConnected
		}
		err := att.SetMode(ctx, observe)
		var server *herdr.ClientError
		if !errors.As(err, &server) || server.Code != "SESSION_NOT_READY" {
			return att.Mode(), err
		}
		select {
		case <-ctx.Done():
			return att.Mode(), ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (st *terminalsRuntimeState) clearAttachLocked() (*herdr.AttachClient, context.CancelFunc) {
	st.attachGen++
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
	return att, demoCancel
}

func closeDisplacedAttach(att *herdr.AttachClient, demoCancel context.CancelFunc) {
	if demoCancel != nil {
		demoCancel()
	}
	if att != nil {
		_ = att.Close()
	}
}

func (st *terminalsRuntimeState) beginAttachGeneration() uint64 {
	st.mu.Lock()
	att, demoCancel := st.clearAttachLocked()
	gen := st.attachGen
	st.mu.Unlock()
	closeDisplacedAttach(att, demoCancel)
	return gen
}

func (st *terminalsRuntimeState) stopAttachFor(addr string) bool {
	st.mu.Lock()
	if addr != "" {
		activeAddr := firstNonEmpty(st.attachAddr, st.demoAttachAddr)
		if activeAddr != "" && activeAddr != addr {
			st.mu.Unlock()
			return false
		}
	}
	att, demoCancel := st.clearAttachLocked()
	st.mu.Unlock()
	closeDisplacedAttach(att, demoCancel)
	return true
}

func (st *terminalsRuntimeState) stopAttach() {
	st.stopAttachFor("")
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
