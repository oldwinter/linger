package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/herdr"
)

const (
	maxTerminalAttachBufferBytes = 256 * 1024
	defaultTerminalInterruptSec  = 10
	defaultTerminalPollInterval  = 1500 * time.Millisecond
)

// TerminalComputerDTO represents an enrolled Local Computer or Companion host
// selectable in the Terminals scope bar.
type TerminalComputerDTO struct {
	ComputerID  string `json:"computer_id"`
	DisplayName string `json:"display_name"`
	Status      string `json:"status"`
	Online      bool   `json:"online"`
	Platform    string `json:"platform,omitempty"`
}

// TerminalMachineDTO represents a local or remote SSH machine managed by herdr-core.
type TerminalMachineDTO struct {
	Name         string `json:"name"`
	ID           string `json:"id,omitempty"`
	Host         string `json:"host,omitempty"`
	State        string `json:"state,omitempty"`
	Online       bool   `json:"online"`
	Version      string `json:"version,omitempty"`
	LiveCount    int    `json:"live_count,omitempty"`
	BlockedCount int    `json:"blocked_count,omitempty"`
}

// TerminalItemDTO is the enriched, JSON-stable terminal projection returned to native UIs.
type TerminalItemDTO struct {
	Address        string           `json:"address"`
	Name           string           `json:"name,omitempty"`
	DisplayName    string           `json:"display_name"`
	Machine        string           `json:"machine,omitempty"`
	App            string           `json:"app"`
	Template       string           `json:"template,omitempty"`
	Title          string           `json:"title,omitempty"`
	Where          string           `json:"where,omitempty"`
	Cwd            string           `json:"cwd,omitempty"`
	State          string           `json:"state"`
	EffectiveState string           `json:"effective_state"`
	Status         *herdr.OSCStatus `json:"status,omitempty"`
	Turn           int              `json:"turn,omitempty"`
	Keep           bool             `json:"keep,omitempty"`
	Parent         string           `json:"parent,omitempty"`
	Argv           []string         `json:"argv,omitempty"`
	Command        string           `json:"command,omitempty"`
	RoomLabel      string           `json:"room_label,omitempty"`
	WorkItemLabel  string           `json:"work_item_label,omitempty"`
	Preview        string           `json:"preview,omitempty"`
	Progress       *int             `json:"progress,omitempty"`
	ExitCode       *int             `json:"exit_code,omitempty"`
	Signal         string           `json:"signal,omitempty"`
	IsBlocked      bool             `json:"is_blocked"`
	IsWorking      bool             `json:"is_working"`
	IsIdle         bool             `json:"is_idle"`
	IsFinished     bool             `json:"is_finished"`
	CreatedMs      int64            `json:"created_ms,omitempty"`
	StatusMs       int64            `json:"status_ms,omitempty"`
}

// TerminalsListResultDTO is returned by terminals.list.
type TerminalsListResultDTO struct {
	Available          bool                  `json:"available"`
	ComputerOffline    bool                  `json:"computer_offline,omitempty"`
	NotConnected       bool                  `json:"not_connected,omitempty"`
	UnavailableReason  string                `json:"unavailable_reason,omitempty"`
	SyncError          string                `json:"sync_error,omitempty"`
	SelectedComputerID string                `json:"selected_computer_id,omitempty"`
	Computers          []TerminalComputerDTO `json:"computers"`
	CoreStatus         *herdr.CoreStatus     `json:"core_status,omitempty"`
	Machines           []TerminalMachineDTO  `json:"machines"`
	Templates          []herdr.TemplateInfo  `json:"templates"`
	Terminals          []TerminalItemDTO     `json:"terminals"`
	Demo               bool                  `json:"demo,omitempty"`
}

// TerminalReadResultDTO is returned by terminals.read.
type TerminalReadResultDTO struct {
	Address      string           `json:"address"`
	ComputerID   string           `json:"computer_id,omitempty"`
	Terminal     *TerminalItemDTO `json:"terminal,omitempty"`
	Text         string           `json:"text"`
	Complete     bool             `json:"complete"`
	How          string           `json:"how,omitempty"`
	Why          string           `json:"why,omitempty"`
	Lines        int              `json:"lines"`
	LineCount    int              `json:"line_count"`
	AttachMode   string           `json:"attach_mode"`
	AttachActive bool             `json:"attach_active"`
	Observe      bool             `json:"observe,omitempty"`
	Demo         bool             `json:"demo,omitempty"`
}

// TerminalAttachStateDTO is returned by terminals.attach.start and terminals.attach.stop.
type TerminalAttachStateDTO struct {
	Address    string `json:"address"`
	ComputerID string `json:"computer_id,omitempty"`
	Active     bool   `json:"active"`
	Mode       string `json:"mode"`
	Observe    bool   `json:"observe,omitempty"`
	Demo       bool   `json:"demo,omitempty"`
}

// TerminalAttachEventDTO is emitted via HostBridge.OnEvent with type "terminals.output".
type TerminalAttachEventDTO struct {
	Kind           string           `json:"kind"` // "output" | "status" | "mode" | "exit" | "error"
	Address        string           `json:"address"`
	ComputerID     string           `json:"computer_id,omitempty"`
	Text           string           `json:"text,omitempty"`
	Replace        bool             `json:"replace,omitempty"`
	Mode           string           `json:"mode,omitempty"`
	Complete       bool             `json:"complete,omitempty"`
	How            string           `json:"how,omitempty"`
	Why            string           `json:"why,omitempty"`
	Status         *herdr.OSCStatus `json:"status,omitempty"`
	EffectiveState string           `json:"effective_state,omitempty"`
	ExitCode       *int             `json:"exit_code,omitempty"`
	Reason         string           `json:"reason,omitempty"`
	Error          string           `json:"error,omitempty"`
}

// TerminalActionResultDTO is returned by terminals.sendPrompt, terminals.sendKeys,
// terminals.interrupt, terminals.kill, and terminals.remove.
type TerminalActionResultDTO struct {
	OK         bool     `json:"ok"`
	Address    string   `json:"address"`
	ComputerID string   `json:"computer_id,omitempty"`
	Sent       bool     `json:"sent,omitempty"`
	Keys       []string `json:"keys,omitempty"`
	State      string   `json:"state,omitempty"`
	Status     string   `json:"status,omitempty"`
	Effect     string   `json:"effect,omitempty"`
	Reason     string   `json:"reason,omitempty"`
	ExitCode   *int     `json:"exit_code,omitempty"`
	Removed    bool     `json:"removed,omitempty"`
	Demo       bool     `json:"demo,omitempty"`
}

// TerminalLaunchResultDTO is returned by terminals.launch.
type TerminalLaunchResultDTO struct {
	Terminal   TerminalItemDTO `json:"terminal"`
	ComputerID string          `json:"computer_id,omitempty"`
	Demo       bool            `json:"demo,omitempty"`
}

var (
	terminalsRegistryMu sync.Mutex
	terminalsRegistry   = map[*Runtime]*terminalsRuntimeState{}
)

type terminalsRuntimeState struct {
	mu             sync.Mutex
	selectedCompID string
	attach         *herdr.AttachClient
	attachAddr     string
	attachCompID   string
	attachMode     herdr.AttachMode
	attachObserve  bool
	attachBuffer   string

	demo           *terminalsDemoState
	demoAttachStop context.CancelFunc
	demoAttachAddr string
	demoAttachComp string
}

func (r *Runtime) terminalsState() *terminalsRuntimeState {
	terminalsRegistryMu.Lock()
	if existing, ok := terminalsRegistry[r]; ok {
		terminalsRegistryMu.Unlock()
		return existing
	}
	st := &terminalsRuntimeState{
		attachMode: herdr.AttachModeDisconnected,
	}
	terminalsRegistry[r] = st
	terminalsRegistryMu.Unlock()

	if r.baseCtx != nil {
		context.AfterFunc(r.baseCtx, func() {
			st.closeAll()
			terminalsRegistryMu.Lock()
			delete(terminalsRegistry, r)
			terminalsRegistryMu.Unlock()
		})
	}
	return st
}

func (st *terminalsRuntimeState) ensureDemo() *terminalsDemoState {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.demo == nil {
		st.demo = newTerminalsDemoState()
	}
	return st.demo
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
		return herdr.AttachModeWebSocket, true, false
	}
	return herdr.AttachModeDisconnected, false, false
}

func (r *Runtime) dispatchTerminalsAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "terminals.list":
		data, code, err := r.handleTerminalsList(ctx, payload)
		return data, code, true, err

	case "terminals.read":
		data, code, err := r.handleTerminalsRead(ctx, payload)
		return data, code, true, err

	case "terminals.attach.start":
		data, code, err := r.handleTerminalsAttachStart(ctx, payload)
		return data, code, true, err

	case "terminals.attach.stop":
		data, code, err := r.handleTerminalsAttachStop(payload)
		return data, code, true, err

	case "terminals.sendPrompt":
		data, code, err := r.handleTerminalsSendPrompt(ctx, payload)
		return data, code, true, err

	case "terminals.sendKeys":
		data, code, err := r.handleTerminalsSendKeys(ctx, payload)
		return data, code, true, err

	case "terminals.interrupt":
		data, code, err := r.handleTerminalsInterrupt(ctx, payload)
		return data, code, true, err

	case "terminals.kill":
		data, code, err := r.handleTerminalsKill(ctx, payload)
		return data, code, true, err

	case "terminals.remove":
		data, code, err := r.handleTerminalsRemove(ctx, payload)
		return data, code, true, err

	case "terminals.launch":
		data, code, err := r.handleTerminalsLaunch(ctx, payload)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handleTerminalsList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id,omitempty"`
	}
	if len(strings.TrimSpace(string(payload))) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	requestedCompID := strings.TrimSpace(p.ComputerID)

	ts := r.terminalsState()
	if r.hasDemo() {
		demo := ts.ensureDemo()
		res := demo.list(requestedCompID)
		ts.mu.Lock()
		ts.selectedCompID = res.SelectedComputerID
		ts.mu.Unlock()
		return res, "", nil
	}

	cl, compID, computers, offline := r.resolveHerdrClient(ctx, requestedCompID)
	if cl == nil {
		return TerminalsListResultDTO{
			Available:          false,
			NotConnected:       true,
			SelectedComputerID: compID,
			Computers:          nonNilSlice(computers),
			Machines:           []TerminalMachineDTO{},
			Templates:          []herdr.TemplateInfo{},
			Terminals:          []TerminalItemDTO{},
		}, "", nil
	}
	if compID == "" && (cl.API() == nil || cl.API().Mode() != api.AuthModeCompanion) {
		return TerminalsListResultDTO{
			Available:          false,
			NotConnected:       len(computers) == 0,
			SelectedComputerID: "",
			Computers:          nonNilSlice(computers),
			Machines:           []TerminalMachineDTO{},
			Templates:          []herdr.TemplateInfo{},
			Terminals:          []TerminalItemDTO{},
		}, "", nil
	}
	if offline {
		return TerminalsListResultDTO{
			Available:          false,
			ComputerOffline:    true,
			SelectedComputerID: compID,
			Computers:          nonNilSlice(computers),
			Machines:           []TerminalMachineDTO{},
			Templates:          []herdr.TemplateInfo{},
			Terminals:          []TerminalItemDTO{},
		}, "", nil
	}

	var (
		wg        sync.WaitGroup
		statusRes herdr.CoreStatus
		statusErr error
		listRes   herdr.ListTerminalsResult
		listErr   error
		machRes   []herdr.MachineView
		tplRes    []herdr.TemplateInfo
		tplErr    error
	)

	wg.Add(4)
	go func() {
		defer wg.Done()
		statusRes, statusErr = cl.Status(ctx)
	}()
	go func() {
		defer wg.Done()
		listRes, listErr = cl.ListTerminals(ctx, herdr.ListTerminalsOptions{All: true})
	}()
	go func() {
		defer wg.Done()
		machRes, _ = cl.Machines(ctx)
	}()
	go func() {
		defer wg.Done()
		tplRes, tplErr = cl.Templates(ctx)
	}()
	wg.Wait()

	isOffline := errors.Is(statusErr, herdr.ErrComputerOffline) || errors.Is(listErr, herdr.ErrComputerOffline)
	isUnavailable := isOffline ||
		(statusErr != nil && herdr.IsUnavailable(statusErr)) ||
		(listErr != nil && herdr.IsUnavailable(listErr)) ||
		(statusErr == nil && !statusRes.Available && listErr != nil)

	if isUnavailable {
		reason := ""
		var corePtr *herdr.CoreStatus
		if statusErr == nil {
			cp := statusRes
			corePtr = &cp
			reason = strings.TrimSpace(statusRes.Reason)
		}
		return TerminalsListResultDTO{
			Available:          false,
			ComputerOffline:    isOffline,
			UnavailableReason:  reason,
			SelectedComputerID: compID,
			Computers:          nonNilSlice(computers),
			CoreStatus:         corePtr,
			Machines:           []TerminalMachineDTO{},
			Templates:          []herdr.TemplateInfo{},
			Terminals:          []TerminalItemDTO{},
		}, "", nil
	}

	var corePtr *herdr.CoreStatus
	if statusErr == nil {
		cp := statusRes
		corePtr = &cp
	}
	mergedMachines := mergeHerdrMachines(machRes, listRes.Machines, statusRes.Machines)
	machineDTOs := make([]TerminalMachineDTO, 0, len(mergedMachines))
	for _, m := range mergedMachines {
		machineDTOs = append(machineDTOs, TerminalMachineDTO{
			Name:         strings.TrimSpace(m.Name),
			ID:           m.ID,
			Host:         m.Host,
			State:        m.EffectiveState(),
			Online:       m.IsOnline(),
			Version:      m.Version,
			LiveCount:    m.LiveCount,
			BlockedCount: m.BlockedCount,
		})
	}

	termDTOs := make([]TerminalItemDTO, 0, len(listRes.Terminals))
	for _, term := range listRes.Terminals {
		termDTOs = append(termDTOs, toTerminalItemDTO(term, ""))
	}

	templates := tplRes
	if tplErr != nil {
		templates = nil
	}

	syncErr := ""
	switch {
	case listErr != nil:
		syncErr = listErr.Error()
	case statusErr != nil:
		syncErr = statusErr.Error()
	}

	return TerminalsListResultDTO{
		Available:          true,
		SyncError:          syncErr,
		SelectedComputerID: compID,
		Computers:          nonNilSlice(computers),
		CoreStatus:         corePtr,
		Machines:           nonNilSlice(machineDTOs),
		Templates:          nonNilSlice(templates),
		Terminals:          nonNilSlice(termDTOs),
	}, "", nil
}

func (r *Runtime) handleTerminalsRead(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string `json:"address"`
		ComputerID string `json:"computer_id,omitempty"`
		Lines      int    `json:"lines,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	addr := strings.TrimSpace(p.Address)
	if addr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: address is required")
	}
	lines := p.Lines
	if lines <= 0 {
		lines = herdr.DefaultReadLines
	}
	ts := r.terminalsState()

	if r.hasDemo() {
		demo := ts.ensureDemo()
		res, ok := demo.read(strings.TrimSpace(p.ComputerID), addr, lines)
		if !ok {
			return nil, "TERMINAL_NOT_FOUND", herdr.ErrTerminalNotFound
		}
		mode, active, observe := ts.attachSnapshotFor(res.ComputerID, addr)
		res.AttachMode = string(mode)
		res.AttachActive = active
		res.Observe = observe
		return res, "", nil
	}

	cl, compID, _, offline := r.resolveHerdrClient(ctx, strings.TrimSpace(p.ComputerID))
	if cl == nil {
		return nil, "NOT_CONNECTED", herdr.ErrNotConnected
	}
	if offline {
		return nil, "COMPUTER_OFFLINE", herdr.ErrComputerOffline
	}

	var (
		wg      sync.WaitGroup
		readRes herdr.ReadResult
		readErr error
		termRes herdr.Terminal
		termErr error
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		readRes, readErr = cl.Read(ctx, addr, lines)
	}()
	go func() {
		defer wg.Done()
		termRes, termErr = cl.GetTerminal(ctx, addr)
	}()
	wg.Wait()

	if readErr != nil {
		return nil, herdrErrorCode(readErr), readErr
	}
	clean := herdr.SanitizeTerminalText(readRes.Text)

	var termPtr *TerminalItemDTO
	if termErr == nil && strings.TrimSpace(termRes.Address) != "" {
		dto := toTerminalItemDTO(termRes, lastNonEmptyLine(clean))
		termPtr = &dto
	}
	mode, active, observe := ts.attachSnapshotFor(compID, addr)

	return TerminalReadResultDTO{
		Address:      addr,
		ComputerID:   compID,
		Terminal:     termPtr,
		Text:         clean,
		Complete:     readRes.Complete,
		How:          readRes.How,
		Why:          readRes.Why,
		Lines:        lines,
		LineCount:    countSanitizedLines(clean),
		AttachMode:   string(mode),
		AttachActive: active,
		Observe:      observe,
	}, "", nil
}

func (r *Runtime) handleTerminalsAttachStart(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string `json:"address"`
		ComputerID string `json:"computer_id,omitempty"`
		Lines      int    `json:"lines,omitempty"`
		Cols       int    `json:"cols,omitempty"`
		Rows       int    `json:"rows,omitempty"`
		Observe    bool   `json:"observe,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	addr := strings.TrimSpace(p.Address)
	if addr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: address is required")
	}
	lines := p.Lines
	if lines <= 0 {
		lines = herdr.DefaultReadLines
	}
	cols := p.Cols
	if cols <= 0 {
		cols = 80
	}
	rows := p.Rows
	if rows <= 0 {
		rows = 28
	}

	ts := r.terminalsState()
	ts.stopAttach()

	if r.hasDemo() {
		demo := ts.ensureDemo()
		snap, ok := demo.read(strings.TrimSpace(p.ComputerID), addr, lines)
		if !ok {
			return nil, "TERMINAL_NOT_FOUND", herdr.ErrTerminalNotFound
		}
		runCtx, cancel := context.WithCancel(r.baseCtx)
		ts.mu.Lock()
		ts.demoAttachStop = cancel
		ts.demoAttachAddr = addr
		ts.demoAttachComp = snap.ComputerID
		ts.mu.Unlock()

		// Emit initial attached mode + snapshot asynchronously so callers that
		// process events receive live state immediately.
		go func(compID, address, initialText string) {
			r.emitTerminalEvent(TerminalAttachEventDTO{
				Kind:       "mode",
				Address:    address,
				ComputerID: compID,
				Mode:       string(herdr.AttachModeWebSocket),
			})
			r.emitTerminalEvent(TerminalAttachEventDTO{
				Kind:       "output",
				Address:    address,
				ComputerID: compID,
				Text:       initialText,
				Replace:    true,
				Mode:       string(herdr.AttachModeWebSocket),
				Complete:   true,
				How:        "demo",
			})
			ticker := time.NewTicker(4 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-runCtx.Done():
					return
				case <-ticker.C:
					if chunk, ok := demo.tickWorkingTerminal(compID, address); ok && chunk != "" {
						r.emitTerminalEvent(TerminalAttachEventDTO{
							Kind:       "output",
							Address:    address,
							ComputerID: compID,
							Text:       chunk,
							Replace:    false,
							Mode:       string(herdr.AttachModeWebSocket),
							Complete:   true,
						})
					}
				}
			}
		}(snap.ComputerID, addr, snap.Text)

		return TerminalAttachStateDTO{
			Address:    addr,
			ComputerID: snap.ComputerID,
			Active:     true,
			Mode:       string(herdr.AttachModeWebSocket),
			Observe:    false,
			Demo:       true,
		}, "", nil
	}

	cl, compID, _, offline := r.resolveHerdrClient(ctx, strings.TrimSpace(p.ComputerID))
	if cl == nil {
		return nil, "NOT_CONNECTED", herdr.ErrNotConnected
	}
	if offline {
		return nil, "COMPUTER_OFFLINE", herdr.ErrComputerOffline
	}

	var att *herdr.AttachClient
	att = cl.NewAttachClient(addr, herdr.AttachOptions{
		Cols:         cols,
		Rows:         rows,
		Observe:      p.Observe,
		PollInterval: defaultTerminalPollInterval,
		ReadLines:    lines,
	}, herdr.AttachCallbacks{
		OnOutput: func(out herdr.AttachOutput) {
			clean := herdr.SanitizeTerminalText(out.Text)
			ts.mu.Lock()
			if ts.attach != att || ts.attachAddr != addr {
				ts.mu.Unlock()
				return
			}
			if out.Replace {
				ts.attachBuffer = clean
			} else {
				combined := ts.attachBuffer + clean
				if len(combined) > maxTerminalAttachBufferBytes {
					combined = combined[len(combined)-maxTerminalAttachBufferBytes:]
				}
				ts.attachBuffer = combined
			}
			mode := ts.attachMode
			ts.mu.Unlock()

			r.emitTerminalEvent(TerminalAttachEventDTO{
				Kind:       "output",
				Address:    addr,
				ComputerID: compID,
				Text:       clean,
				Replace:    out.Replace,
				Mode:       string(mode),
				Complete:   out.Complete,
				How:        out.How,
				Why:        out.Why,
			})
		},
		OnStatus: func(st herdr.OSCStatus) {
			ts.mu.Lock()
			matched := ts.attach == att && ts.attachAddr == addr
			ts.mu.Unlock()
			if !matched {
				return
			}
			cp := st
			eff := strings.ToLower(strings.TrimSpace(st.State))
			r.emitTerminalEvent(TerminalAttachEventDTO{
				Kind:           "status",
				Address:        addr,
				ComputerID:     compID,
				Status:         &cp,
				EffectiveState: eff,
			})
		},
		OnModeChanged: func(mode herdr.AttachMode) {
			ts.mu.Lock()
			matched := ts.attach == att && ts.attachAddr == addr
			if matched {
				ts.attachMode = mode
				if mode == herdr.AttachModeDisconnected {
					ts.attach = nil
				}
			}
			ts.mu.Unlock()
			if !matched {
				return
			}
			r.emitTerminalEvent(TerminalAttachEventDTO{
				Kind:       "mode",
				Address:    addr,
				ComputerID: compID,
				Mode:       string(mode),
			})
		},
		OnExit: func(exitCode *int, reason string) {
			ts.mu.Lock()
			matched := ts.attach == att && ts.attachAddr == addr
			if matched {
				ts.attach = nil
				ts.attachMode = herdr.AttachModeDisconnected
			}
			ts.mu.Unlock()
			if !matched {
				return
			}
			r.emitTerminalEvent(TerminalAttachEventDTO{
				Kind:       "exit",
				Address:    addr,
				ComputerID: compID,
				Mode:       string(herdr.AttachModeDisconnected),
				ExitCode:   exitCode,
				Reason:     reason,
			})
			if r.coalescer != nil {
				r.coalescer.MarkDirty("live")
			}
		},
		OnError: func(err error) {
			if err == nil {
				return
			}
			ts.mu.Lock()
			matched := ts.attach == att && ts.attachAddr == addr
			ts.mu.Unlock()
			if !matched {
				return
			}
			r.emitTerminalEvent(TerminalAttachEventDTO{
				Kind:       "error",
				Address:    addr,
				ComputerID: compID,
				Error:      err.Error(),
			})
		},
	})

	ts.mu.Lock()
	ts.attach = att
	ts.attachAddr = addr
	ts.attachCompID = compID
	ts.attachObserve = p.Observe
	ts.attachMode = herdr.AttachModeDisconnected
	ts.attachBuffer = ""
	ts.mu.Unlock()

	if err := att.Connect(ctx); err != nil {
		ts.mu.Lock()
		if ts.attach == att {
			ts.attach = nil
			ts.attachAddr = ""
			ts.attachCompID = ""
			ts.attachMode = herdr.AttachModeDisconnected
		}
		ts.mu.Unlock()
		return nil, herdrErrorCode(err), err
	}

	mode := att.Mode()
	if mode == herdr.AttachModeDisconnected {
		// Connect succeeded via polling fallback goroutine; mode switches to polling asynchronously.
		mode = herdr.AttachModePolling
	}
	ts.mu.Lock()
	if ts.attach == att {
		ts.attachMode = mode
		ts.attachObserve = att.Observe()
	}
	ts.mu.Unlock()

	return TerminalAttachStateDTO{
		Address:    addr,
		ComputerID: compID,
		Active:     true,
		Mode:       string(mode),
		Observe:    att.Observe(),
	}, "", nil
}

func (r *Runtime) handleTerminalsAttachStop(payload json.RawMessage) (any, string, error) {
	var p struct {
		Address string `json:"address,omitempty"`
	}
	if len(strings.TrimSpace(string(payload))) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	ts := r.terminalsState()
	addr := strings.TrimSpace(p.Address)
	if addr != "" {
		ts.mu.Lock()
		activeAddr := firstNonEmpty(ts.attachAddr, ts.demoAttachAddr)
		ts.mu.Unlock()
		if activeAddr != "" && activeAddr != addr {
			return TerminalAttachStateDTO{
				Address: addr,
				Active:  false,
				Mode:    string(herdr.AttachModeDisconnected),
			}, "", nil
		}
	}
	ts.stopAttach()
	return TerminalAttachStateDTO{
		Address: addr,
		Active:  false,
		Mode:    string(herdr.AttachModeDisconnected),
	}, "", nil
}

func (r *Runtime) handleTerminalsSendPrompt(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string `json:"address"`
		ComputerID string `json:"computer_id,omitempty"`
		Text       string `json:"text"`
		IfBlocked  bool   `json:"if_blocked,omitempty"`
		Turn       *int   `json:"turn,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	addr := strings.TrimSpace(p.Address)
	text := strings.TrimSpace(p.Text)
	if addr == "" || text == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: address and text are required")
	}

	ts := r.terminalsState()
	if r.hasDemo() {
		demo := ts.ensureDemo()
		res, chunk, unblockedID, ok := demo.sendPrompt(strings.TrimSpace(p.ComputerID), addr, text)
		if !ok {
			return nil, "TERMINAL_NOT_FOUND", herdr.ErrTerminalNotFound
		}
		if unblockedID != "" && r.demo != nil {
			r.demo.replyTerminal(unblockedID)
			if r.coalescer != nil {
				r.coalescer.MarkDirty("core", "live")
			}
		}
		r.maybeEmitDemoOutput(ts, res.ComputerID, addr, chunk, res.Status)
		return res, "", nil
	}

	cl, compID, _, offline := r.resolveHerdrClient(ctx, strings.TrimSpace(p.ComputerID))
	if cl == nil {
		return nil, "NOT_CONNECTED", herdr.ErrNotConnected
	}
	if offline {
		return nil, "COMPUTER_OFFLINE", herdr.ErrComputerOffline
	}

	ts.mu.Lock()
	att := ts.attach
	attMatch := att != nil && ts.attachAddr == addr && (compID == "" || ts.attachCompID == compID) && ts.attachMode == herdr.AttachModeWebSocket && !ts.attachObserve
	ts.mu.Unlock()

	if !p.IfBlocked && attMatch {
		if err := att.Send(ctx, text); err != nil {
			return nil, herdrErrorCode(err), err
		}
		return TerminalActionResultDTO{
			OK:         true,
			Address:    addr,
			ComputerID: compID,
			Sent:       true,
		}, "", nil
	}

	req := herdr.SendRequest{
		Address: addr,
		Text:    text,
	}
	if p.IfBlocked {
		req.If = "blocked"
		req.Force = true
		if p.Turn != nil && *p.Turn > 0 {
			turn := *p.Turn
			req.Turn = &turn
		}
	}
	res, err := cl.Send(ctx, req)
	if err != nil {
		return nil, herdrErrorCode(err), err
	}
	if p.IfBlocked && r.coalescer != nil {
		r.coalescer.MarkDirty("live")
	}
	return TerminalActionResultDTO{
		OK:         res.OK || res.Sent,
		Address:    addr,
		ComputerID: compID,
		Sent:       res.Sent || res.OK,
		Status:     res.Status,
		Reason:     res.Reason,
	}, "", nil
}

func (r *Runtime) handleTerminalsSendKeys(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string   `json:"address"`
		ComputerID string   `json:"computer_id,omitempty"`
		Keys       []string `json:"keys"`
		Key        string   `json:"key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	addr := strings.TrimSpace(p.Address)
	keys := make([]string, 0, len(p.Keys)+1)
	for _, k := range p.Keys {
		if trimmed := strings.TrimSpace(k); trimmed != "" {
			keys = append(keys, trimmed)
		}
	}
	if len(keys) == 0 && strings.TrimSpace(p.Key) != "" {
		keys = append(keys, strings.TrimSpace(p.Key))
	}
	if addr == "" || len(keys) == 0 {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: address and keys are required")
	}

	ts := r.terminalsState()
	if r.hasDemo() {
		demo := ts.ensureDemo()
		res, chunk, unblockedID, ok := demo.sendKeys(strings.TrimSpace(p.ComputerID), addr, keys)
		if !ok {
			return nil, "TERMINAL_NOT_FOUND", herdr.ErrTerminalNotFound
		}
		if unblockedID != "" && r.demo != nil {
			r.demo.replyTerminal(unblockedID)
			if r.coalescer != nil {
				r.coalescer.MarkDirty("core", "live")
			}
		}
		r.maybeEmitDemoOutput(ts, res.ComputerID, addr, chunk, res.Status)
		return res, "", nil
	}

	cl, compID, _, offline := r.resolveHerdrClient(ctx, strings.TrimSpace(p.ComputerID))
	if cl == nil {
		return nil, "NOT_CONNECTED", herdr.ErrNotConnected
	}
	if offline {
		return nil, "COMPUTER_OFFLINE", herdr.ErrComputerOffline
	}

	ts.mu.Lock()
	att := ts.attach
	attMatch := att != nil && ts.attachAddr == addr && (compID == "" || ts.attachCompID == compID) && ts.attachMode == herdr.AttachModeWebSocket && !ts.attachObserve
	ts.mu.Unlock()

	if attMatch {
		if err := att.Keys(ctx, keys...); err != nil {
			return nil, herdrErrorCode(err), err
		}
		if r.coalescer != nil {
			r.coalescer.MarkDirty("live")
		}
		return TerminalActionResultDTO{
			OK:         true,
			Address:    addr,
			ComputerID: compID,
			Keys:       keys,
		}, "", nil
	}

	res, err := cl.Keys(ctx, herdr.KeysRequest{Address: addr, Keys: keys})
	if err != nil {
		return nil, herdrErrorCode(err), err
	}
	if r.coalescer != nil {
		r.coalescer.MarkDirty("live")
	}
	return TerminalActionResultDTO{
		OK:         res.OK || len(keys) > 0,
		Address:    addr,
		ComputerID: compID,
		Keys:       nonNilSlice(keys),
	}, "", nil
}

func (r *Runtime) handleTerminalsInterrupt(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string `json:"address"`
		ComputerID string `json:"computer_id,omitempty"`
		Timeout    int    `json:"timeout,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	addr := strings.TrimSpace(p.Address)
	if addr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: address is required")
	}
	timeout := p.Timeout
	if timeout <= 0 {
		timeout = defaultTerminalInterruptSec
	}

	ts := r.terminalsState()
	if r.hasDemo() {
		demo := ts.ensureDemo()
		res, chunk, unblockedID, ok := demo.interrupt(strings.TrimSpace(p.ComputerID), addr)
		if !ok {
			return nil, "TERMINAL_NOT_FOUND", herdr.ErrTerminalNotFound
		}
		if unblockedID != "" && r.demo != nil {
			r.demo.replyTerminal(unblockedID)
			if r.coalescer != nil {
				r.coalescer.MarkDirty("core", "live")
			}
		}
		r.maybeEmitDemoOutput(ts, res.ComputerID, addr, chunk, res.Status)
		return res, "", nil
	}

	cl, compID, _, offline := r.resolveHerdrClient(ctx, strings.TrimSpace(p.ComputerID))
	if cl == nil {
		return nil, "NOT_CONNECTED", herdr.ErrNotConnected
	}
	if offline {
		return nil, "COMPUTER_OFFLINE", herdr.ErrComputerOffline
	}

	res, err := cl.Interrupt(ctx, herdr.InterruptRequest{
		Address: addr,
		Timeout: timeout,
	})
	if err != nil {
		return nil, herdrErrorCode(err), err
	}
	if r.coalescer != nil {
		r.coalescer.MarkDirty("live")
	}
	return TerminalActionResultDTO{
		OK:         res.OK || true,
		Address:    addr,
		ComputerID: compID,
		State:      res.State,
		Status:     res.Status,
		Effect:     res.Effect,
		Reason:     res.Reason,
	}, "", nil
}

func (r *Runtime) handleTerminalsKill(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string `json:"address"`
		ComputerID string `json:"computer_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	addr := strings.TrimSpace(p.Address)
	if addr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: address is required")
	}

	ts := r.terminalsState()
	if r.hasDemo() {
		demo := ts.ensureDemo()
		res, chunk, unblockedID, ok := demo.kill(strings.TrimSpace(p.ComputerID), addr)
		if !ok {
			return nil, "TERMINAL_NOT_FOUND", herdr.ErrTerminalNotFound
		}
		if unblockedID != "" && r.demo != nil {
			r.demo.replyTerminal(unblockedID)
			if r.coalescer != nil {
				r.coalescer.MarkDirty("core", "live")
			}
		}
		r.maybeEmitDemoOutput(ts, res.ComputerID, addr, chunk, "error")
		ts.stopAttach()
		return res, "", nil
	}

	cl, compID, _, offline := r.resolveHerdrClient(ctx, strings.TrimSpace(p.ComputerID))
	if cl == nil {
		return nil, "NOT_CONNECTED", herdr.ErrNotConnected
	}
	if offline {
		return nil, "COMPUTER_OFFLINE", herdr.ErrComputerOffline
	}

	res, err := cl.Kill(ctx, addr)
	if err != nil {
		return nil, herdrErrorCode(err), err
	}
	ts.mu.Lock()
	shouldStop := ts.attachAddr == addr
	ts.mu.Unlock()
	if shouldStop {
		ts.stopAttach()
	}
	if r.coalescer != nil {
		r.coalescer.MarkDirty("live")
	}
	return TerminalActionResultDTO{
		OK:         res.OK || true,
		Address:    addr,
		ComputerID: compID,
		State:      firstNonEmpty(res.State, "finished"),
		ExitCode:   res.ExitCode,
		Reason:     res.Reason,
	}, "", nil
}

func (r *Runtime) handleTerminalsRemove(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Address    string `json:"address"`
		ComputerID string `json:"computer_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	addr := strings.TrimSpace(p.Address)
	if addr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: address is required")
	}

	ts := r.terminalsState()
	if r.hasDemo() {
		demo := ts.ensureDemo()
		res, ok := demo.remove(strings.TrimSpace(p.ComputerID), addr)
		if !ok {
			return nil, "TERMINAL_NOT_FOUND", herdr.ErrTerminalNotFound
		}
		ts.stopAttach()
		return res, "", nil
	}

	cl, compID, _, offline := r.resolveHerdrClient(ctx, strings.TrimSpace(p.ComputerID))
	if cl == nil {
		return nil, "NOT_CONNECTED", herdr.ErrNotConnected
	}
	if offline {
		return nil, "COMPUTER_OFFLINE", herdr.ErrComputerOffline
	}

	res, err := cl.Remove(ctx, addr)
	if err != nil {
		return nil, herdrErrorCode(err), err
	}
	ts.mu.Lock()
	shouldStop := ts.attachAddr == addr
	ts.mu.Unlock()
	if shouldStop {
		ts.stopAttach()
	}
	if r.coalescer != nil {
		r.coalescer.MarkDirty("live")
	}
	return TerminalActionResultDTO{
		OK:         res.OK || res.Removed,
		Address:    addr,
		ComputerID: compID,
		Removed:    res.Removed || res.OK,
	}, "", nil
}

func (r *Runtime) handleTerminalsLaunch(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id,omitempty"`
		MachineID  string `json:"machine_id,omitempty"`
		Command    string `json:"command,omitempty"`
		Cwd        string `json:"cwd,omitempty"`
		Name       string `json:"name,omitempty"`
		Preset     string `json:"preset,omitempty"`
		Task       string `json:"task,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	machine := strings.TrimSpace(p.MachineID)
	if strings.EqualFold(machine, "local") || machine == "__local__" || machine == "__all__" {
		machine = ""
	}
	cmd := strings.TrimSpace(p.Command)
	preset := strings.TrimSpace(p.Preset)
	if cmd == "" && preset == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: command or preset is required")
	}

	ts := r.terminalsState()
	if r.hasDemo() {
		demo := ts.ensureDemo()
		res := demo.launch(
			strings.TrimSpace(p.ComputerID),
			machine,
			cmd,
			strings.TrimSpace(p.Cwd),
			strings.TrimSpace(p.Name),
			preset,
			strings.TrimSpace(p.Task),
		)
		return res, "", nil
	}

	cl, compID, _, offline := r.resolveHerdrClient(ctx, strings.TrimSpace(p.ComputerID))
	if cl == nil {
		return nil, "NOT_CONNECTED", herdr.ErrNotConnected
	}
	if offline {
		return nil, "COMPUTER_OFFLINE", herdr.ErrComputerOffline
	}

	labels := map[string]string{
		"linger.origin": "mobile",
	}
	req := herdr.LaunchRequest{
		Cwd:    strings.TrimSpace(p.Cwd),
		On:     machine,
		Name:   strings.TrimSpace(p.Name),
		Keep:   true,
		Labels: labels,
	}
	if cmd != "" {
		req.Line = cmd
		if preset != "" {
			labels["linger.preset"] = preset
		}
	} else {
		req.Template = preset
		req.Task = strings.TrimSpace(p.Task)
	}

	launched, err := cl.Launch(ctx, req)
	if err != nil {
		return nil, herdrErrorCode(err), err
	}
	if r.coalescer != nil {
		r.coalescer.MarkDirty("live")
	}
	return TerminalLaunchResultDTO{
		Terminal:   toTerminalItemDTO(launched, ""),
		ComputerID: compID,
	}, "", nil
}

func (r *Runtime) emitTerminalEvent(ev TerminalAttachEventDTO) {
	var rev uint64
	if r.coalescer != nil {
		rev = r.coalescer.Rev()
	}
	r.emitEvent(EventEnvelope{
		Type: "terminals.output",
		Rev:  rev,
		Data: ev,
	})
}

func (r *Runtime) maybeEmitDemoOutput(ts *terminalsRuntimeState, compID, addr, chunk, effState string) {
	ts.mu.Lock()
	attached := ts.demoAttachStop != nil && ts.demoAttachAddr == addr && (compID == "" || ts.demoAttachComp == compID)
	ts.mu.Unlock()
	if !attached {
		return
	}
	if chunk != "" {
		r.emitTerminalEvent(TerminalAttachEventDTO{
			Kind:       "output",
			Address:    addr,
			ComputerID: compID,
			Text:       chunk,
			Replace:    false,
			Mode:       string(herdr.AttachModeWebSocket),
			Complete:   true,
		})
	}
	if effState != "" {
		r.emitTerminalEvent(TerminalAttachEventDTO{
			Kind:           "status",
			Address:        addr,
			ComputerID:     compID,
			Status:         &herdr.OSCStatus{State: effState},
			EffectiveState: effState,
		})
	}
}

func (r *Runtime) resolveHerdrClient(
	ctx context.Context,
	requestedCompID string,
) (*herdr.Client, string, []TerminalComputerDTO, bool) {
	if r.store == nil {
		return nil, requestedCompID, nil, false
	}
	ac := r.store.Client()
	snap := r.store.Snapshot()

	rawComputers := snap.Computers
	if len(rawComputers) == 0 && ac != nil && snap.TenantID != "" && ac.Mode() != api.AuthModeCompanion {
		if fetched, err := ac.ListLocalComputers(ctx, snap.TenantID); err == nil && len(fetched) > 0 {
			rawComputers = fetched
		}
	}

	computers := make([]TerminalComputerDTO, 0, len(rawComputers)+1)
	for _, c := range rawComputers {
		plat := ""
		if c.Platform != nil {
			plat = strings.TrimSpace(*c.Platform)
		}
		status := strings.TrimSpace(c.Status)
		online := status == "" || strings.EqualFold(status, "online")
		computers = append(computers, TerminalComputerDTO{
			ComputerID:  strings.TrimSpace(c.ComputerID),
			DisplayName: firstNonEmpty(strings.TrimSpace(c.DisplayName), strings.TrimSpace(c.ComputerID)),
			Status:      firstNonEmpty(status, "online"),
			Online:      online,
			Platform:    plat,
		})
	}

	// In Companion mode, synthesize an entry for the paired Desktop host when
	// the enrolled computer list is not populated yet.
	if len(computers) == 0 && ac != nil && ac.Mode() == api.AuthModeCompanion {
		compID := ""
		name := ""
		if snap.CompanionStatus != nil {
			compID = strings.TrimSpace(snap.CompanionStatus.ComputerID)
			name = strings.TrimSpace(snap.CompanionStatus.HostName)
		}
		if name == "" && snap.ActiveHost != nil {
			name = strings.TrimSpace(snap.ActiveHost.Name)
		}
		if compID == "" && snap.ActiveHost != nil {
			compID = strings.TrimSpace(snap.ActiveHost.ID)
		}
		if compID != "" || name != "" {
			computers = append(computers, TerminalComputerDTO{
				ComputerID:  firstNonEmpty(compID, "companion_local"),
				DisplayName: firstNonEmpty(name, "Desktop"),
				Status:      "online",
				Online:      true,
			})
		}
	}

	ts := r.terminalsState()
	ts.mu.Lock()
	compID := requestedCompID
	if compID == "" {
		compID = ts.selectedCompID
	}
	ts.mu.Unlock()

	if compID == "" && len(computers) > 0 {
		for _, c := range computers {
			if c.Online {
				compID = c.ComputerID
				break
			}
		}
		if compID == "" {
			compID = computers[0].ComputerID
		}
	}
	if compID == "" && snap.CompanionStatus != nil {
		compID = strings.TrimSpace(snap.CompanionStatus.ComputerID)
	}

	if compID != "" {
		ts.mu.Lock()
		ts.selectedCompID = compID
		ts.mu.Unlock()
	}

	offline := false
	for _, c := range computers {
		if c.ComputerID == compID {
			if !c.Online {
				offline = true
			}
			break
		}
	}

	if ac == nil {
		return nil, compID, computers, offline
	}
	return herdr.NewClientFromAPI(ac, compID), compID, computers, offline
}

func toTerminalItemDTO(term herdr.Terminal, fallbackPreview string) TerminalItemDTO {
	st := term.EffectiveStatus()
	isBlocked := term.IsBlocked()
	isWorking := term.IsWorking()
	isFinished := term.IsFinished()
	isIdle := !isBlocked && !isWorking && !isFinished

	var progressPtr *int
	if pct, ok := st.ProgressPercent(); ok && !isFinished {
		progressPtr = &pct
	}

	preview := firstNonEmpty(
		strings.TrimSpace(st.Msg),
		strings.TrimSpace(st.Title),
		strings.TrimSpace(term.Title),
		strings.TrimSpace(term.Where),
		strings.TrimSpace(fallbackPreview),
	)

	cmd := ""
	if term.Foreground != nil && len(term.Foreground.Argv) > 0 {
		cmd = strings.TrimSpace(strings.Join(term.Foreground.Argv, " "))
	} else if len(term.Argv) > 0 {
		cmd = strings.TrimSpace(strings.Join(term.Argv, " "))
	}
	if cmd == "" {
		cmd = term.EffectiveApp()
	}

	var statusPtr *herdr.OSCStatus
	if st.State != "" || st.Kind != "" || st.Msg != "" || st.Detail != "" || st.Title != "" || st.Progress != nil {
		cp := st
		statusPtr = &cp
	}

	return TerminalItemDTO{
		Address:        term.Address,
		Name:           term.Name,
		DisplayName:    term.DisplayName(),
		Machine:        term.EffectiveMachine(),
		App:            term.EffectiveApp(),
		Template:       term.Template,
		Title:          term.Title,
		Where:          term.Where,
		Cwd:            term.EffectiveCwd(),
		State:          term.State,
		EffectiveState: st.State,
		Status:         statusPtr,
		Turn:           term.Turn,
		Keep:           term.Keep,
		Parent:         term.Parent,
		Argv:           slices.Clone(term.Argv),
		Command:        cmd,
		RoomLabel:      term.RoomLabel(),
		WorkItemLabel:  term.WorkItemLabel(),
		Preview:        preview,
		Progress:       progressPtr,
		ExitCode:       term.ExitCode,
		Signal:         term.Signal,
		IsBlocked:      isBlocked,
		IsWorking:      isWorking,
		IsIdle:         isIdle,
		IsFinished:     isFinished,
		CreatedMs:      term.CreatedMs,
		StatusMs:       term.StatusMs,
	}
}

func mergeHerdrMachines(groups ...[]herdr.MachineView) []herdr.MachineView {
	seen := map[string]int{}
	var out []herdr.MachineView
	for _, g := range groups {
		for _, m := range g {
			name := strings.TrimSpace(m.Name)
			if name == "" {
				continue
			}
			if idx, ok := seen[name]; ok {
				if out[idx].Version == "" {
					out[idx].Version = m.Version
				}
				if out[idx].EffectiveState() == "" {
					out[idx].State = m.EffectiveState()
				}
				if out[idx].Online == nil && m.Online != nil {
					v := *m.Online
					out[idx].Online = &v
				}
				continue
			}
			seen[name] = len(out)
			out = append(out, m)
		}
	}
	return out
}

func herdrErrorCode(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, herdr.ErrNotConnected):
		return "NOT_CONNECTED"
	case errors.Is(err, herdr.ErrComputerOffline):
		return "COMPUTER_OFFLINE"
	case errors.Is(err, herdr.ErrUnavailable):
		return "HERDR_UNAVAILABLE"
	case errors.Is(err, herdr.ErrTerminalNotFound):
		return "TERMINAL_NOT_FOUND"
	case errors.Is(err, herdr.ErrUnauthorized):
		return "UNAUTHORIZED"
	case errors.Is(err, herdr.ErrPreconditionFailed):
		return "PRECONDITION_FAILED"
	default:
		return "HERDR_ERROR"
	}
}

func countSanitizedLines(text string) int {
	trimmed := strings.TrimRight(text, "\n")
	if trimmed == "" {
		return 0
	}
	return strings.Count(trimmed, "\n") + 1
}

func tailLines(text string, maxLines int) string {
	if maxLines <= 0 || text == "" {
		return text
	}
	lines := strings.Split(strings.TrimRight(text, "\n"), "\n")
	if len(lines) <= maxLines {
		return text
	}
	return strings.Join(lines[len(lines)-maxLines:], "\n")
}

func lastNonEmptyLine(text string) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if line := strings.TrimSpace(lines[i]); line != "" {
			return line
		}
	}
	return ""
}

// --- Rich Interactive Demo Mode State (isolated from demo.go) ---

type demoTerminalRecord struct {
	computerID      string
	demoInboxTermID string
	term            herdr.Terminal
	output          string
	tickStep        int
}

type terminalsDemoState struct {
	mu        sync.Mutex
	computers []TerminalComputerDTO
	machines  map[string][]TerminalMachineDTO
	templates []herdr.TemplateInfo
	records   []*demoTerminalRecord
	nextSeq   int
}

func floatPtr(v float64) *float64 { return &v }
func intPtr(v int) *int           { return &v }

func newTerminalsDemoState() *terminalsDemoState {
	nowMs := time.Now().UTC().UnixMilli()
	return &terminalsDemoState{
		computers: []TerminalComputerDTO{
			{
				ComputerID:  "comp_studio_mac",
				DisplayName: "Studio Mac",
				Status:      "online",
				Online:      true,
				Platform:    "darwin-arm64",
			},
			{
				ComputerID:  "comp_build_linux",
				DisplayName: "Build Box Linux",
				Status:      "online",
				Online:      true,
				Platform:    "linux-amd64",
			},
		},
		machines: map[string][]TerminalMachineDTO{
			"comp_studio_mac": {
				{Name: "prod-gpu-1", Host: "10.24.0.18", State: "connected", Online: true, Version: "0.2.4", LiveCount: 1},
				{Name: "staging-eu", Host: "10.24.2.9", State: "offline", Online: false, Version: "0.2.3"},
			},
			"comp_build_linux": {
				{Name: "ci-runner-2", Host: "10.42.0.5", State: "connected", Online: true, Version: "0.2.4", LiveCount: 1},
			},
		},
		templates: []herdr.TemplateInfo{
			{
				Name:        "claude-review",
				Description: "Review branch diff and run race tests",
				Agent:       "claude",
				Cwd:         "~/orca/workspaces/linger",
				Keep:        true,
			},
			{
				Name:        "codex-fix",
				Description: "Autonomous bug fix and verification loop",
				Agent:       "codex",
				Cwd:         "~/orca/workspaces/linger/mobile",
				Keep:        true,
			},
			{
				Name:        "dev-shell",
				Description: "Interactive login shell with project env",
				Agent:       "zsh",
				Cwd:         "~/orca/workspaces/linger",
				Keep:        true,
			},
		},
		records: []*demoTerminalRecord{
			{
				computerID:      "comp_studio_mac",
				demoInboxTermID: "term_demo_1",
				term: herdr.Terminal{
					Address:   "local/codex-mobile",
					Name:      "android-bridge",
					Agent:     "codex",
					Title:     "Confirm APK signing keystore path? [y/N]",
					Cwd:       "~/orca/workspaces/linger/whelk/mobile",
					State:     "live",
					Status:    &herdr.OSCStatus{State: "blocked", Kind: "permission", Msg: "Confirm APK signing keystore path? [y/N]", App: "codex", Detail: "Will sign app-release.apk using ~/.android/release.jks"},
					Turn:      3,
					Keep:      true,
					Argv:      []string{"codex", "--sandbox", "workspace-write"},
					Labels:    map[string]string{"linger.room": "Acme Launch", "linger.work_item": "WI-104"},
					CreatedMs: nowMs - 18*60*1000,
					StatusMs:  nowMs - 3*60*1000,
				},
				output: strings.Join([]string{
					"$ ./scripts/build-android-core.sh arm64-v8a",
					"  -> compiling mobile/cmd/liblingercore (arm64-v8a)",
					"  -> verified 16 KB ELF alignment (PT_LOAD p_align=16384)",
					"  -> liblingercore.so (8.3 MB)",
					"$ ./gradlew :app:testDebugUnitTest :app:assembleDebug",
					"  BUILD SUCCESSFUL in 14s",
					"Confirm APK signing keystore path? [y/N]",
				}, "\n"),
			},
			{
				computerID: "comp_studio_mac",
				term: herdr.Terminal{
					Address:   "local/claude-refactor",
					Name:      "terminals-port",
					Agent:     "claude",
					Title:     "Running Go corebridge race tests",
					Cwd:       "~/orca/workspaces/linger/mobile",
					State:     "live",
					Status:    &herdr.OSCStatus{State: "working", Msg: "Running go test -tags corebridge -race ./corebridge/...", App: "claude", Progress: floatPtr(64)},
					Turn:      5,
					Keep:      true,
					Argv:      []string{"claude", "--model", "opus"},
					Labels:    map[string]string{"linger.room": "Release Ops"},
					CreatedMs: nowMs - 25*60*1000,
					StatusMs:  nowMs - 12*1000,
				},
				output: strings.Join([]string{
					"$ go test -tags corebridge -race -count=1 ./corebridge/...",
					"=== RUN   TestBridgeStartAndSnapshot",
					"--- PASS: TestBridgeStartAndSnapshot (0.14s)",
					"=== RUN   TestTerminalsActionsHTTPAndWS",
					"--- PASS: TestTerminalsActionsHTTPAndWS (0.28s)",
					"=== RUN   TestAttachPollingFallback",
					"  checking reconnect backoff & ANSI sanitization...",
				}, "\n"),
			},
			{
				computerID: "comp_studio_mac",
				term: herdr.Terminal{
					Address:   "prod-gpu-1/train-eval",
					Name:      "eval-worker",
					Machine:   "prod-gpu-1",
					Agent:     "python3",
					Title:     "Evaluating edge triage quantized weights",
					Cwd:       "/srv/ml/edge-triage",
					State:     "live",
					Status:    &herdr.OSCStatus{State: "working", Msg: "Epoch 4/6 · precision 0.942 · latency 18.4ms", App: "python3", Progress: floatPtr(72)},
					Keep:      true,
					Argv:      []string{"python3", "eval_quant.py", "--batch", "32"},
					CreatedMs: nowMs - 40*60*1000,
					StatusMs:  nowMs - 20*1000,
				},
				output: strings.Join([]string{
					"$ python3 eval_quant.py --batch 32",
					"[01/06] loss=0.412 acc=0.884 p95=19.1ms",
					"[02/06] loss=0.319 acc=0.916 p95=18.8ms",
					"[03/06] loss=0.264 acc=0.935 p95=18.5ms",
					"[04/06] loss=0.228 acc=0.942 p95=18.4ms",
				}, "\n"),
			},
			{
				computerID: "comp_studio_mac",
				term: herdr.Terminal{
					Address:   "local/dev-shell",
					Name:      "linger-shell",
					Agent:     "zsh",
					Cwd:       "~/orca/workspaces/linger",
					State:     "live",
					Status:    &herdr.OSCStatus{State: "idle", Msg: "Ready on branch main", App: "zsh"},
					Keep:      true,
					Argv:      []string{"zsh", "-l"},
					CreatedMs: nowMs - 90*60*1000,
					StatusMs:  nowMs - 15*60*1000,
				},
				output: strings.Join([]string{
					"$ git status -sb",
					"## main...origin/main",
					"$ pnpm env:inventory:check",
					"OK: 0 drift items",
					"alex@studio-mac linger % ",
				}, "\n"),
			},
			{
				computerID: "comp_studio_mac",
				term: herdr.Terminal{
					Address:   "local/release-tag",
					Name:      "release-cut",
					Agent:     "bash",
					Cwd:       "~/orca/workspaces/linger",
					State:     "finished",
					ExitCode:  intPtr(0),
					Keep:      true,
					Argv:      []string{"bash", "scripts/check-hybrid-v2.sh"},
					CreatedMs: nowMs - 120*60*1000,
					StatusMs:  nowMs - 50*60*1000,
				},
				output: strings.Join([]string{
					"$ bash mobile/scripts/check-hybrid-v2.sh",
					"==> [1/5] Checking -tags corebridge dependency isolation... OK",
					"==> [2/5] Running -tags corebridge Go vet & race tests... OK",
					"==> [3/5] Smoke-building host C ABI shared library... OK",
					"==> [4/5] Checking Android strings*.xml parity... OK",
					"==> [5/5] Checking canonical 24 Android agent avatar assets... OK",
					"All Mobile Hybrid v2 checks passed.",
				}, "\n"),
			},
			{
				computerID: "comp_build_linux",
				term: herdr.Terminal{
					Address:   "ci-runner-2/apk-matrix",
					Name:      "ndk-matrix",
					Machine:   "ci-runner-2",
					Agent:     "bash",
					Cwd:       "/var/builds/linger/mobile",
					State:     "live",
					Status:    &herdr.OSCStatus{State: "idle", Msg: "Awaiting next arm64-v8a artifact", App: "bash"},
					Keep:      true,
					Argv:      []string{"bash", "./scripts/build-android-core.sh"},
					CreatedMs: nowMs - 30*60*1000,
					StatusMs:  nowMs - 5*60*1000,
				},
				output: strings.Join([]string{
					"$ ndk-build --version",
					"Android NDK r27c (arm64-v8a)",
					"$ ls -lh android/app/src/main/jniLibs/arm64-v8a",
					"liblingercore.so  8.3M",
					"runner@ci-runner-2:/var/builds/linger/mobile$ ",
				}, "\n"),
			},
		},
		nextSeq: 10,
	}
}

func (d *terminalsDemoState) resolveCompLocked(compID string) string {
	if compID != "" {
		for _, c := range d.computers {
			if c.ComputerID == compID {
				return compID
			}
		}
	}
	if len(d.computers) > 0 {
		return d.computers[0].ComputerID
	}
	return "comp_studio_mac"
}

func (d *terminalsDemoState) findLocked(compID, addr string) *demoTerminalRecord {
	for _, rec := range d.records {
		if rec.term.Address == addr && (compID == "" || rec.computerID == compID) {
			return rec
		}
	}
	// Fallback match by address across computers so taps from Live work seamlessly.
	for _, rec := range d.records {
		if rec.term.Address == addr {
			return rec
		}
	}
	return nil
}

func (d *terminalsDemoState) list(requestedCompID string) TerminalsListResultDTO {
	d.mu.Lock()
	defer d.mu.Unlock()
	compID := d.resolveCompLocked(requestedCompID)
	items := make([]TerminalItemDTO, 0, len(d.records))
	liveCnt, finCnt, blkCnt, workCnt := 0, 0, 0, 0
	for _, rec := range d.records {
		if rec.computerID != compID {
			continue
		}
		dto := toTerminalItemDTO(rec.term, lastNonEmptyLine(rec.output))
		items = append(items, dto)
		if dto.IsFinished {
			finCnt++
		} else {
			liveCnt++
		}
		if dto.IsBlocked {
			blkCnt++
		}
		if dto.IsWorking {
			workCnt++
		}
	}
	machines := slices.Clone(d.machines[compID])
	if machines == nil {
		machines = []TerminalMachineDTO{}
	}
	return TerminalsListResultDTO{
		Available:          true,
		SelectedComputerID: compID,
		Computers:          slices.Clone(d.computers),
		CoreStatus: &herdr.CoreStatus{
			Available:     true,
			Version:       "0.2.4",
			CoreID:        "core_demo_" + compID,
			CoreName:      compID,
			LiveCount:     liveCnt,
			FinishedCount: finCnt,
			BlockedCount:  blkCnt,
			WorkingCount:  workCnt,
		},
		Machines:  machines,
		Templates: slices.Clone(d.templates),
		Terminals: items,
		Demo:      true,
	}
}

func (d *terminalsDemoState) read(compID, addr string, lines int) (TerminalReadResultDTO, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	rec := d.findLocked(compID, addr)
	if rec == nil {
		return TerminalReadResultDTO{}, false
	}
	clean := herdr.SanitizeTerminalText(tailLines(rec.output, lines))
	dto := toTerminalItemDTO(rec.term, lastNonEmptyLine(clean))
	return TerminalReadResultDTO{
		Address:    rec.term.Address,
		ComputerID: rec.computerID,
		Terminal:   &dto,
		Text:       clean,
		Complete:   true,
		How:        "history",
		Lines:      lines,
		LineCount:  countSanitizedLines(clean),
		AttachMode: string(herdr.AttachModeDisconnected),
		Demo:       true,
	}, true
}

func (d *terminalsDemoState) tickWorkingTerminal(compID, addr string) (string, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	rec := d.findLocked(compID, addr)
	if rec == nil || !rec.term.IsWorking() {
		return "", false
	}
	rec.tickStep++
	chunk := fmt.Sprintf("\n[%s] step %d ok", time.Now().Format("15:04:05"), rec.tickStep)
	rec.output += chunk
	return chunk, true
}

func (d *terminalsDemoState) sendPrompt(compID, addr, text string) (TerminalActionResultDTO, string, string, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	rec := d.findLocked(compID, addr)
	if rec == nil {
		return TerminalActionResultDTO{}, "", "", false
	}
	wasBlocked := rec.term.IsBlocked()
	chunk := "\n> " + text + "\n[accepted] Running command..."
	rec.output += chunk
	rec.term.Turn++
	rec.term.Status = &herdr.OSCStatus{
		State: "working",
		Msg:   "Processing: " + text,
		App:   rec.term.EffectiveApp(),
	}
	rec.term.StatusMs = time.Now().UTC().UnixMilli()
	unblockedID := ""
	if wasBlocked {
		unblockedID = rec.demoInboxTermID
	}
	return TerminalActionResultDTO{
		OK:         true,
		Address:    rec.term.Address,
		ComputerID: rec.computerID,
		Sent:       true,
		Status:     "working",
		Demo:       true,
	}, chunk, unblockedID, true
}

func (d *terminalsDemoState) sendKeys(compID, addr string, keys []string) (TerminalActionResultDTO, string, string, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	rec := d.findLocked(compID, addr)
	if rec == nil {
		return TerminalActionResultDTO{}, "", "", false
	}
	wasBlocked := rec.term.IsBlocked()
	joined := strings.Join(keys, " ")
	first := strings.ToLower(strings.TrimSpace(keys[0]))
	unblockedID := ""
	nextState := rec.term.EffectiveStatus().State
	var chunk string

	switch first {
	case "y", "enter", "return":
		if wasBlocked {
			chunk = "\n" + joined + "\nApproved. Continuing execution..."
			rec.term.Status = &herdr.OSCStatus{State: "working", Msg: "Resumed after approval", App: rec.term.EffectiveApp()}
			nextState = "working"
			unblockedID = rec.demoInboxTermID
		} else {
			chunk = "\n[" + joined + "]"
		}
	case "n", "esc", "escape":
		if wasBlocked {
			chunk = "\n" + joined + "\nCancelled by user. Returned to prompt."
			rec.term.Status = &herdr.OSCStatus{State: "idle", Msg: "Prompt declined", App: rec.term.EffectiveApp()}
			nextState = "idle"
			unblockedID = rec.demoInboxTermID
		} else {
			chunk = "\n[" + joined + "]"
		}
	case "ctrl+c", "c-c":
		chunk = "\n^C"
		rec.term.Status = &herdr.OSCStatus{State: "idle", Msg: "Interrupted", App: rec.term.EffectiveApp()}
		nextState = "idle"
		if wasBlocked {
			unblockedID = rec.demoInboxTermID
		}
	default:
		chunk = "\n[key:" + joined + "]"
	}
	rec.output += chunk
	rec.term.StatusMs = time.Now().UTC().UnixMilli()
	return TerminalActionResultDTO{
		OK:         true,
		Address:    rec.term.Address,
		ComputerID: rec.computerID,
		Keys:       slices.Clone(keys),
		Status:     nextState,
		Demo:       true,
	}, chunk, unblockedID, true
}

func (d *terminalsDemoState) interrupt(compID, addr string) (TerminalActionResultDTO, string, string, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	rec := d.findLocked(compID, addr)
	if rec == nil {
		return TerminalActionResultDTO{}, "", "", false
	}
	wasBlocked := rec.term.IsBlocked()
	chunk := "\n^C\n[SIGINT delivered - terminal idle]"
	rec.output += chunk
	rec.term.Status = &herdr.OSCStatus{State: "idle", Msg: "Interrupted (SIGINT)", App: rec.term.EffectiveApp()}
	rec.term.StatusMs = time.Now().UTC().UnixMilli()
	unblockedID := ""
	if wasBlocked {
		unblockedID = rec.demoInboxTermID
	}
	return TerminalActionResultDTO{
		OK:         true,
		Address:    rec.term.Address,
		ComputerID: rec.computerID,
		State:      "live",
		Status:     "idle",
		Effect:     "idle",
		Demo:       true,
	}, chunk, unblockedID, true
}

func (d *terminalsDemoState) kill(compID, addr string) (TerminalActionResultDTO, string, string, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	rec := d.findLocked(compID, addr)
	if rec == nil {
		return TerminalActionResultDTO{}, "", "", false
	}
	wasBlocked := rec.term.IsBlocked()
	chunk := "\n[process killed (SIGKILL, exit 137)]"
	rec.output += chunk
	rec.term.State = "finished"
	rec.term.Status = nil
	rec.term.OSCStatus = nil
	rec.term.Signal = "SIGKILL"
	rec.term.ExitCode = intPtr(137)
	rec.term.StatusMs = time.Now().UTC().UnixMilli()
	unblockedID := ""
	if wasBlocked {
		unblockedID = rec.demoInboxTermID
	}
	return TerminalActionResultDTO{
		OK:         true,
		Address:    rec.term.Address,
		ComputerID: rec.computerID,
		State:      "finished",
		ExitCode:   intPtr(137),
		Demo:       true,
	}, chunk, unblockedID, true
}

func (d *terminalsDemoState) remove(compID, addr string) (TerminalActionResultDTO, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i, rec := range d.records {
		if rec.term.Address == addr && (compID == "" || rec.computerID == compID) {
			resolvedComp := rec.computerID
			d.records = append(d.records[:i], d.records[i+1:]...)
			return TerminalActionResultDTO{
				OK:         true,
				Address:    addr,
				ComputerID: resolvedComp,
				Removed:    true,
				Demo:       true,
			}, true
		}
	}
	return TerminalActionResultDTO{}, false
}

func (d *terminalsDemoState) launch(compID, machine, command, cwd, name, preset, task string) TerminalLaunchResultDTO {
	d.mu.Lock()
	defer d.mu.Unlock()
	resolvedComp := d.resolveCompLocked(compID)
	d.nextSeq++
	prefix := "local"
	if machine != "" {
		prefix = machine
	}
	addr := fmt.Sprintf("%s/t%d", prefix, d.nextSeq)

	app := "shell"
	resolvedCwd := cwd
	if preset != "" {
		for _, tpl := range d.templates {
			if tpl.Name == preset {
				if tpl.Agent != "" {
					app = tpl.Agent
				}
				if resolvedCwd == "" {
					resolvedCwd = tpl.Cwd
				}
				break
			}
		}
	}
	if command != "" {
		fields := strings.Fields(command)
		if len(fields) > 0 {
			app = fields[0]
		}
	} else if app == "shell" && preset != "" {
		app = preset
	}
	if resolvedCwd == "" {
		resolvedCwd = "~/orca/workspaces/linger"
	}

	displayName := firstNonEmpty(name, preset, app)
	launchCmd := firstNonEmpty(command, preset)
	nowMs := time.Now().UTC().UnixMilli()
	var argv []string
	if command != "" {
		argv = strings.Fields(command)
	} else {
		argv = []string{app}
	}
	statusMsg := "Started " + launchCmd
	if task != "" {
		statusMsg = task
	}

	term := herdr.Terminal{
		Address:   addr,
		Name:      displayName,
		Machine:   machine,
		Agent:     app,
		Template:  preset,
		Cwd:       resolvedCwd,
		State:     "live",
		Status:    &herdr.OSCStatus{State: "working", Msg: statusMsg, App: app},
		Turn:      1,
		Keep:      true,
		Argv:      argv,
		Labels:    map[string]string{"linger.origin": "mobile"},
		CreatedMs: nowMs,
		StatusMs:  nowMs,
	}
	initOut := fmt.Sprintf("$ %s\n[launched on %s in %s]\n%s", launchCmd, prefix, resolvedCwd, statusMsg)
	rec := &demoTerminalRecord{
		computerID: resolvedComp,
		term:       term,
		output:     initOut,
	}
	d.records = append([]*demoTerminalRecord{rec}, d.records...)
	return TerminalLaunchResultDTO{
		Terminal:   toTerminalItemDTO(term, statusMsg),
		ComputerID: resolvedComp,
		Demo:       true,
	}
}
