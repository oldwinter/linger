package localtools

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// OpenKitchenState represents the lifecycle state of a live browser session.
type OpenKitchenState string

// Open Kitchen session lifecycle states.
const (
	OpenKitchenStateIdle           OpenKitchenState = "idle"
	OpenKitchenStateBrowsing       OpenKitchenState = "browsing"
	OpenKitchenStateNeedsTakeover  OpenKitchenState = "needs_takeover"
	OpenKitchenStateUserTakingOver OpenKitchenState = "user_taking_over"
	OpenKitchenStateResuming       OpenKitchenState = "resuming"
	OpenKitchenStateStopped        OpenKitchenState = "stopped"
	OpenKitchenStateAirgapBlocked  OpenKitchenState = "airgap_blocked"
	OpenKitchenStatePackRequired   OpenKitchenState = "pack_required"
	OpenKitchenStateError          OpenKitchenState = "error"
)

// ErrBrowserAirgapBlocked is returned when Flight Mode (Air-Gapped Mode) blocks
// an external website navigation in the local browser executor.
var ErrBrowserAirgapBlocked = errors.New("AIRGAP_BLOCKED: Flight Mode is on, so external web browsing is paused. Turn off Flight Mode to browse external websites")

// ErrOpenKitchenStopped is returned when the user clicks the emergency Stop
// button in the Open Kitchen viewport.
var ErrOpenKitchenStopped = errors.New("OPEN_KITCHEN_STOPPED: browsing was stopped by the user")

func openKitchenOrPackNotRunStatus(err error) string {
	switch {
	case errors.Is(err, ErrBrowserAirgapBlocked):
		return "browser_airgap_blocked"
	case errors.Is(err, ErrOpenKitchenStopped):
		return "browser_stopped_by_user"
	default:
		return managedBrowserPackNotRunStatus(err)
	}
}

// OpenKitchenSessionView is the serialized JSON representation of one active or
// recently settled browser session surfaced to Desktop and Web clients.
type OpenKitchenSessionView struct {
	SessionID       string              `json:"session_id"`
	AgentID         string              `json:"agent_id,omitempty"`
	RoomID          string              `json:"room_id,omitempty"`
	RunRef          string              `json:"run_ref,omitempty"`
	TaskID          string              `json:"task_id,omitempty"`
	SourceKind      string              `json:"source_kind,omitempty"`
	AppName         string              `json:"app_name,omitempty"`
	BundleID        string              `json:"bundle_id,omitempty"`
	State           OpenKitchenState    `json:"state"`
	PageTitle       string              `json:"page_title,omitempty"`
	DisplayURL      string              `json:"display_url,omitempty"`
	Domain          string              `json:"domain,omitempty"`
	StepKind        string              `json:"step_kind,omitempty"`
	StepSummary     string              `json:"step_summary,omitempty"`
	Cursor          *OpenKitchenCursor  `json:"cursor,omitempty"`
	Blocker         *OpenKitchenBlocker `json:"blocker,omitempty"`
	FrameSeq        uint64              `json:"frame_seq"`
	FrameDataURL    string              `json:"frame_data_url,omitempty"`
	FrameWidth      int                 `json:"frame_width,omitempty"`
	FrameHeight     int                 `json:"frame_height,omitempty"`
	CanTakeOver     bool                `json:"can_take_over"`
	Interactive     bool                `json:"interactive"`
	Isolated        bool                `json:"isolated"`
	BrowserEnvID    string              `json:"browser_env_id,omitempty"`
	BrowserEnvName  string              `json:"browser_env_name,omitempty"`
	BrowserEnvColor string              `json:"browser_env_color,omitempty"`
	VaultFillActive bool                `json:"vault_fill_active,omitempty"`
	FeedStatus      string              `json:"feed_status,omitempty"`
	FeedDegraded    bool                `json:"feed_degraded,omitempty"`
	InputYieldUntil string              `json:"input_yield_until,omitempty"`
	UpdatedAt       string              `json:"updated_at"`
	ErrorMessage    string              `json:"error_message,omitempty"`
	TakeoverCount   int                 `json:"takeover_count,omitempty"`
}

// OpenKitchenSnapshot is the wire payload returned by GET /open-kitchen/state
// and streamed over GET /open-kitchen/events.
type OpenKitchenSnapshot struct {
	DaemonInstanceID   string                           `json:"daemon_instance_id,omitempty"`
	StateSeq           uint64                           `json:"state_seq"`
	Available          bool                             `json:"available"`
	PackInstalled      bool                             `json:"pack_installed"`
	AirgapEnabled      bool                             `json:"airgap_enabled"`
	ActiveSessionID    string                           `json:"active_session_id,omitempty"`
	Sessions           []OpenKitchenSessionView         `json:"sessions"`
	NativeCuaPip       *NativeCuaPipState               `json:"native_cua_pip,omitempty"`
	HumanTakeover      *uiruntime.HumanTakeoverSnapshot `json:"human_takeover,omitempty"`
	HumanTakeoverPrefs *uiruntime.HumanTakeoverPrefs    `json:"human_takeover_prefs,omitempty"`
	UpdatedAt          string                           `json:"updated_at"`
}

const (
	openKitchenMinFrameInterval = 600 * time.Millisecond
	openKitchenWatchInterval    = 1200 * time.Millisecond
	openKitchenWatchTTL         = 60 * time.Second
	openKitchenEndedRetention   = 3 * time.Minute
	openKitchenMaxSessions      = 12
)

type openKitchenSessionRecord struct {
	sessionID        string
	op               *operation
	leaseToken       uint64
	ownerRegSeq      uint64
	stepSeq          uint64
	takeoverSeq      uint64
	agentID          string
	roomID           string
	runRef           string
	taskID           string
	state            OpenKitchenState
	pageTitle        string
	displayURL       string
	domain           string
	stepKind         string
	stepSummary      string
	cursor           *OpenKitchenCursor
	blocker          *OpenKitchenBlocker
	frameSeq         uint64
	frameDataURL     string
	frameWidth       int
	frameHeight      int
	lastFrameAt      time.Time
	watching         bool
	watchUntil       time.Time
	isolated         bool
	browserEnvID     string
	browserEnvName   string
	browserEnvColor  string
	errorMessage     string
	takeoverCount    int
	updatedAt        time.Time
	endedAt          time.Time
	browserEndpoint  string
	browserProfile   string
	stoppedByUser    bool
	handbackInFlight bool
}

type openKitchenHub struct {
	manager          *Manager
	daemonInstanceID string

	mu                  sync.Mutex
	closed              bool
	autoPause           bool
	stateSeq            uint64
	cachedPackInstalled bool
	packCacheInit       bool
	sessions            map[string]*openKitchenSessionRecord
	nextOpRegSeq        uint64
	opRegSeq            map[*operation]uint64
	activeSessionID     string
	cursorSeq           uint64
	nextSubID           uint64
	subscribers         map[uint64]chan OpenKitchenSnapshot
	watchRunning        bool
	watchWake           chan struct{}
	stopWatch           chan struct{}
	watchDone           chan struct{}
	watchCtx            context.Context
	cancelWatch         context.CancelFunc
	unsubAirgap         func()

	// Test seams; nil uses the real CDP implementations.
	captureFrameFn  func(ctx context.Context, browserEndpoint string) (*openKitchenCapturedFrame, error)
	bringFrontFn    func(ctx context.Context, browserEndpoint, profileDir string) error
	dispatchInputFn func(ctx context.Context, browserEndpoint string, input OpenKitchenTakeoverInput) error
	nowFn           func() time.Time
}

func newOpenKitchenHub(manager *Manager) *openKitchenHub {
	watchCtx, cancelWatch := context.WithCancel(context.Background())
	h := &openKitchenHub{
		manager:          manager,
		daemonInstanceID: "ok-" + rand.Text(),
		sessions:         map[string]*openKitchenSessionRecord{},
		opRegSeq:         map[*operation]uint64{},
		subscribers:      map[uint64]chan OpenKitchenSnapshot{},
		watchWake:        make(chan struct{}, 1),
		stopWatch:        make(chan struct{}),
		watchCtx:         watchCtx,
		cancelWatch:      cancelWatch,
		nowFn:            time.Now,
	}
	h.unsubAirgap = airgap.OnChange(h.handleAirgapChanged)
	return h
}

func (h *openKitchenHub) DaemonInstanceID() string {
	if h == nil {
		return ""
	}
	return h.daemonInstanceID
}

func (h *openKitchenHub) now() time.Time {
	if h != nil && h.nowFn != nil {
		return h.nowFn()
	}
	return time.Now()
}

// SetAutoPause enables or disables blocking tool-boundary takeover pause when
// a deterministic login/QR/Passkey/2FA/CAPTCHA blocker is detected.
func (h *openKitchenHub) SetAutoPause(enabled bool) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.autoPause = enabled
	h.mu.Unlock()
}

func (h *openKitchenHub) shouldAutoPause() bool {
	if h == nil {
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.autoPause || len(h.subscribers) > 0
}

func (h *openKitchenHub) Close() {
	if h == nil {
		return
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	h.opRegSeq = nil
	unsub := h.unsubAirgap
	h.unsubAirgap = nil
	cancelWatch := h.cancelWatch
	close(h.stopWatch)
	watchDone := h.watchDone
	for id, ch := range h.subscribers {
		close(ch)
		delete(h.subscribers, id)
	}
	for _, rec := range h.sessions {
		rec.frameDataURL = ""
	}
	h.mu.Unlock()
	if cancelWatch != nil {
		cancelWatch()
	}
	if unsub != nil {
		unsub()
	}
	if watchDone != nil {
		<-watchDone
	}
}

func (h *openKitchenHub) handleAirgapChanged(enabled bool) {
	if h == nil {
		return
	}
	type teardownTarget struct {
		op      *operation
		agentID string
	}
	var toTeardown []teardownTarget
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	now := h.now()
	if enabled {
		for _, rec := range h.sessions {
			if !isActiveOpenKitchenState(rec.state) {
				continue
			}
			if !isLoopbackOrLocalBrowserURL(rec.displayURL) {
				rec.state = OpenKitchenStateAirgapBlocked
				rec.handbackInFlight = false
				rec.blocker = nil
				rec.watching = false
				rec.watchUntil = time.Time{}
				rec.stepKind = "stopped"
				rec.stepSummary = "External browsing paused by Flight Mode"
				rec.errorMessage = ErrBrowserAirgapBlocked.Error()
				rec.updatedAt = now
				rec.endedAt = now
				rec.frameDataURL = ""
				toTeardown = append(toTeardown, teardownTarget{op: rec.op, agentID: rec.agentID})
			}
		}
	}
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()

	if h.manager != nil && h.manager.cuaPip != nil {
		h.manager.cuaPip.SetDaemonAirgapPaused(enabled)
	}

	if !enabled {
		return
	}
	for _, target := range toTeardown {
		h.teardownOperationAndBrowser(target.op, target.agentID, false)
	}
	// Terminate every running unfenced managed Chromium instance so pre-existing
	// external tabs and WebSockets cannot continue networking in Flight Mode.
	if h.manager != nil {
		type runningBrowser struct {
			mapKey string
			nb     *nativeBrowser
		}
		h.manager.mu.Lock()
		running := make([]runningBrowser, 0, len(h.manager.browsers))
		for mapKey, nb := range h.manager.browsers {
			if nb != nil && !nb.airgapFenced {
				running = append(running, runningBrowser{mapKey: mapKey, nb: nb})
			}
		}
		h.manager.mu.Unlock()
		for _, entry := range running {
			_ = h.manager.stopNativeBrowserByKey(entry.mapKey, entry.nb)
		}
	}
}

func isActiveOpenKitchenState(state OpenKitchenState) bool {
	switch state {
	case OpenKitchenStateBrowsing, OpenKitchenStateNeedsTakeover, OpenKitchenStateUserTakingOver, OpenKitchenStateResuming:
		return true
	default:
		return false
	}
}

func (op *operation) getAgentBrowserSession() *agentBrowserSession {
	op.mu.Lock()
	s := op.agentBrowserSession
	op.mu.Unlock()
	return s
}

func (op *operation) setAgentBrowserSession(s *agentBrowserSession) {
	op.mu.Lock()
	op.agentBrowserSession = s
	op.mu.Unlock()
}

func (op *operation) takeAgentBrowserSession() *agentBrowserSession {
	op.mu.Lock()
	s := op.agentBrowserSession
	op.agentBrowserSession = nil
	op.mu.Unlock()
	return s
}

func (op *operation) restoreAgentBrowserSessionIfNil(s *agentBrowserSession) {
	if s == nil {
		return
	}
	op.mu.Lock()
	if op.agentBrowserSession == nil {
		op.agentBrowserSession = s
	}
	op.mu.Unlock()
}

func (op *operation) getNativeBrowser() *nativeBrowser {
	op.mu.Lock()
	nb := op.nativeBrowser
	op.mu.Unlock()
	return nb
}

func (op *operation) setNativeBrowser(nb *nativeBrowser) {
	op.mu.Lock()
	op.nativeBrowser = nb
	op.mu.Unlock()
}

func (op *operation) getUserChrome() *browserConnection {
	op.mu.Lock()
	c := op.userChrome
	op.mu.Unlock()
	return c
}

func (op *operation) setUserChrome(c *browserConnection) {
	op.mu.Lock()
	op.userChrome = c
	op.mu.Unlock()
}

func sessionIDForOp(op *operation) string {
	if op == nil {
		return ""
	}
	if op.identity.OperationID != "" {
		return op.identity.OperationID
	}
	if op.label != "" {
		return op.label
	}
	return fmt.Sprintf("op-%p", op)
}

func (h *openKitchenHub) isOperationLiveLocked(op *operation) bool {
	if op == nil || op.openKitchenStopped.Load() || op.ended() {
		return false
	}
	if op.ctx != nil && op.ctx.Err() != nil {
		return false
	}
	if h.manager != nil && h.manager.humanTakeover != nil {
		if tok := op.humanTakeoverLeaseToken(); tok != 0 && h.manager.humanTakeover.IsStoppedForLease(tok, op.humanTakeoverOpID()) {
			return false
		}
	}
	return true
}

type openKitchenStepHandle struct {
	sessionID          string
	rec                *openKitchenSessionRecord
	op                 *operation
	leaseToken         uint64
	stepSeq            uint64
	initialTakeoverSeq uint64
}

func (h *openKitchenHub) regSeqForOpLocked(op *operation) uint64 {
	if h.opRegSeq == nil {
		h.opRegSeq = map[*operation]uint64{}
	}
	if seq, ok := h.opRegSeq[op]; ok {
		return seq
	}
	h.nextOpRegSeq++
	h.opRegSeq[op] = h.nextOpRegSeq
	return h.nextOpRegSeq
}

func (h *openKitchenHub) hasDistinctLiveOwnerLocked(sessionID string, op *operation) bool {
	rec := h.sessions[sessionID]
	return rec != nil &&
		rec.op != nil &&
		rec.op != op &&
		!rec.stoppedByUser &&
		isActiveOpenKitchenState(rec.state) &&
		h.isOperationLiveLocked(rec.op)
}

// verifyStepHandleLocked verifies that handle still refers to the EXACT active
// session record AND step sequence registered at step start, owned by the same
// live operation and unchanged human-takeover lease generation.
func (h *openKitchenHub) verifyStepHandleLocked(handle openKitchenStepHandle) bool {
	if h.closed || handle.rec == nil || handle.op == nil || handle.stepSeq == 0 {
		return false
	}
	if !h.isOperationLiveLocked(handle.op) {
		return false
	}
	if h.sessions[handle.sessionID] != handle.rec {
		return false
	}
	if handle.rec.op != handle.op || handle.rec.stoppedByUser || !isActiveOpenKitchenState(handle.rec.state) {
		return false
	}
	if handle.rec.stepSeq != handle.stepSeq {
		return false
	}
	if handle.rec.leaseToken != handle.leaseToken || handle.op.humanTakeoverLeaseToken() != handle.leaseToken {
		return false
	}
	return true
}

// lookupOwnedActiveSessionLocked resolves an existing active session record
// strictly owned by op and its current human-takeover lease generation.
// Post-step writebacks (RecordStepResult, markBrowsingAfterResume) MUST use
// this helper or verifyStepHandleLocked instead of ensureSessionLocked so a
// late, stopped, or closing operation can never resurrect a finished session
// or overwrite a replacement session reusing the same sessionID.
func (h *openKitchenHub) lookupOwnedActiveSessionLocked(op *operation) *openKitchenSessionRecord {
	if !h.isOperationLiveLocked(op) {
		return nil
	}
	rec := h.sessions[sessionIDForOp(op)]
	if rec == nil || rec.op != op || rec.stoppedByUser || !isActiveOpenKitchenState(rec.state) {
		return nil
	}
	opToken := op.humanTakeoverLeaseToken()
	if rec.leaseToken != 0 && opToken != rec.leaseToken {
		return nil
	}
	if rec.leaseToken == 0 && opToken != 0 {
		rec.leaseToken = opToken
	}
	return rec
}

// syncSessionEnvAndEndpointLocked refreshes rec's isolation state, active
// browser environment identity, and CDP endpoint strictly from op's current
// state. When op switches environments or moves to a non-isolated browser
// (such as userChrome where nb == nil), stale endpoints and frames from the
// prior environment are cleared immediately so frames never leak across
// environments. Unresolved custom environments never silently fabricate
// default metadata.
func (h *openKitchenHub) syncSessionEnvAndEndpointLocked(rec *openKitchenSessionRecord, op *operation) {
	if rec == nil || op == nil {
		return
	}
	prevIsolated := rec.isolated
	prevEnvID := rec.browserEnvID
	prevEndpoint := rec.browserEndpoint

	isolated := op.getUserChrome() == nil
	nb := op.getNativeBrowser()
	rec.isolated = isolated
	if !isolated {
		rec.browserEndpoint = ""
		rec.browserProfile = ""
		rec.browserEnvID = ""
		rec.browserEnvName = ""
		rec.browserEnvColor = ""
	} else {
		envID := op.getBrowserEnvID()
		if nb != nil && nb.effectiveEnvID() == envID {
			rec.browserEndpoint = nb.endpoint
			rec.browserProfile = nb.profile
		} else {
			rec.browserEndpoint = ""
			rec.browserProfile = ""
		}
		if h.manager != nil {
			if env, err := h.manager.ResolveBrowserEnvironment(envID); err == nil {
				rec.browserEnvID = env.ID
				rec.browserEnvName = env.Name
				rec.browserEnvColor = env.Color
			} else {
				rec.browserEndpoint = ""
				rec.browserProfile = ""
				rec.browserEnvID = envID
				rec.browserEnvName = ""
				rec.browserEnvColor = ""
			}
		} else {
			rec.browserEnvID = envID
		}
	}
	if prevIsolated != rec.isolated || prevEnvID != rec.browserEnvID || (prevEndpoint != "" && prevEndpoint != rec.browserEndpoint) {
		rec.frameDataURL = ""
		rec.frameWidth = 0
		rec.frameHeight = 0
		rec.lastFrameAt = time.Time{}
	}
}

func (h *openKitchenHub) ensureSessionLocked(op *operation) *openKitchenSessionRecord {
	if !h.isOperationLiveLocked(op) {
		return nil
	}
	id := sessionIDForOp(op)
	isolated := op.getUserChrome() == nil
	opToken := op.humanTakeoverLeaseToken()
	opSeq := h.regSeqForOpLocked(op)
	rec := h.sessions[id]
	if rec != nil && rec.op != nil && rec.op != op && isActiveOpenKitchenState(rec.state) && !rec.stoppedByUser && h.isOperationLiveLocked(rec.op) {
		// Never allow an unleased, older lease generation, or previously
		// registered older reentrant operation to steal a live record owned
		// by a newer active operation.
		if rec.leaseToken != 0 && (opToken == 0 || opToken < rec.leaseToken) {
			return nil
		}
		if rec.ownerRegSeq != 0 && opSeq < rec.ownerRegSeq {
			return nil
		}
	}
	isReplacementOp := rec != nil && (rec.op != op || (opToken != 0 && rec.leaseToken != 0 && rec.leaseToken != opToken))
	if rec == nil || isReplacementOp {
		// Allocate a brand-new session record whenever a distinct operation or
		// lease generation reuses the same sessionID so stoppedByUser, blockers,
		// and prior takeover state from a retired generation NEVER leak onto the
		// replacement operation.
		rec = &openKitchenSessionRecord{
			sessionID:   id,
			op:          op,
			leaseToken:  opToken,
			ownerRegSeq: opSeq,
			agentID:     op.spec.AgentID,
			roomID:      op.spec.ScopeID,
			runRef:      op.spec.ExecutionRunRef,
			taskID:      op.spec.TaskID,
			state:       OpenKitchenStateBrowsing,
			isolated:    isolated,
			updatedAt:   h.now(),
		}
		h.sessions[id] = rec
	} else {
		if rec.leaseToken == 0 && opToken != 0 {
			rec.leaseToken = opToken
		}
		if rec.ownerRegSeq == 0 {
			rec.ownerRegSeq = opSeq
		}
		rec.isolated = isolated
		if op.spec.ScopeID != "" {
			rec.roomID = op.spec.ScopeID
		}
		if op.spec.ExecutionRunRef != "" {
			rec.runRef = op.spec.ExecutionRunRef
		}
	}
	h.syncSessionEnvAndEndpointLocked(rec, op)
	h.activeSessionID = id
	h.pruneLocked()
	return rec
}

func (h *openKitchenHub) pruneLocked() {
	now := h.now()
	for id, rec := range h.sessions {
		if !rec.endedAt.IsZero() && now.Sub(rec.endedAt) > openKitchenEndedRetention {
			rec.frameDataURL = ""
			delete(h.sessions, id)
			if h.activeSessionID == id {
				h.activeSessionID = ""
			}
		}
	}
	for len(h.sessions) > openKitchenMaxSessions {
		var oldestID string
		var oldestTime time.Time
		for id, rec := range h.sessions {
			if isActiveOpenKitchenState(rec.state) {
				continue
			}
			if oldestID == "" || rec.updatedAt.Before(oldestTime) {
				oldestID = id
				oldestTime = rec.updatedAt
			}
		}
		if oldestID == "" {
			break
		}
		delete(h.sessions, oldestID)
		if h.activeSessionID == oldestID {
			h.activeSessionID = ""
		}
	}
	if len(h.opRegSeq) > openKitchenMaxSessions*4 {
		for op := range h.opRegSeq {
			if !h.isOperationLiveLocked(op) {
				delete(h.opRegSeq, op)
			}
		}
	}
}

func (h *openKitchenHub) snapshotLocked(includeFrame bool, minSeq uint64) OpenKitchenSnapshot {
	return h.buildSnapshotLocked(includeFrame, minSeq, true)
}

func (h *openKitchenHub) buildSnapshotLocked(includeFrame bool, minSeq uint64, refreshPack bool) OpenKitchenSnapshot {
	h.pruneLocked()
	packInstalled := h.cachedPackInstalled
	if refreshPack || !h.packCacheInit {
		packInstalled = h.manager != nil && h.manager.HasManagedBrowserTools()
		h.cachedPackInstalled = packInstalled
		h.packCacheInit = true
	}
	h.stateSeq++
	seq := h.stateSeq
	airgapOn := airgap.Enabled()
	views := make([]OpenKitchenSessionView, 0, len(h.sessions))
	for _, rec := range h.sessions {
		view := OpenKitchenSessionView{
			SessionID:       rec.sessionID,
			AgentID:         rec.agentID,
			RoomID:          rec.roomID,
			RunRef:          rec.runRef,
			TaskID:          rec.taskID,
			State:           rec.state,
			PageTitle:       rec.pageTitle,
			DisplayURL:      rec.displayURL,
			Domain:          rec.domain,
			StepKind:        rec.stepKind,
			StepSummary:     rec.stepSummary,
			FrameSeq:        rec.frameSeq,
			FrameWidth:      rec.frameWidth,
			FrameHeight:     rec.frameHeight,
			CanTakeOver:     rec.isolated && (rec.state == OpenKitchenStateBrowsing || rec.state == OpenKitchenStateNeedsTakeover),
			Interactive:     rec.isolated && rec.state == OpenKitchenStateUserTakingOver && rec.browserEndpoint != "",
			Isolated:        rec.isolated,
			BrowserEnvID:    rec.browserEnvID,
			BrowserEnvName:  rec.browserEnvName,
			BrowserEnvColor: rec.browserEnvColor,
			UpdatedAt:       rec.updatedAt.UTC().Format(time.RFC3339),
			ErrorMessage:    rec.errorMessage,
			TakeoverCount:   rec.takeoverCount,
		}
		if rec.cursor != nil {
			cursorCopy := *rec.cursor
			view.Cursor = &cursorCopy
		}
		if rec.blocker != nil {
			blockerCopy := *rec.blocker
			view.Blocker = &blockerCopy
		}
		if includeFrame && rec.frameDataURL != "" && (minSeq == 0 || rec.frameSeq > minSeq) {
			view.FrameDataURL = rec.frameDataURL
		}
		views = append(views, view)
	}
	var nativeCuaPip *NativeCuaPipState
	if h.manager != nil && h.manager.cuaPip != nil {
		nativeCuaPip = h.manager.cuaPip.NativeState()
		if cuaViews := h.manager.cuaPip.SessionViews(includeFrame, minSeq); len(cuaViews) > 0 {
			views = append(views, cuaViews...)
		}
	}
	slices.SortFunc(views, func(a, b OpenKitchenSessionView) int {
		aActive := isActiveOpenKitchenState(a.State)
		bActive := isActiveOpenKitchenState(b.State)
		if aActive != bActive {
			if aActive {
				return -1
			}
			return 1
		}
		return strings.Compare(b.UpdatedAt, a.UpdatedAt)
	})
	activeID := h.activeSessionID
	if activeID != "" {
		if _, ok := h.sessions[activeID]; !ok {
			activeID = ""
		}
	}
	if activeID == "" && len(views) > 0 {
		activeID = views[0].SessionID
	}
	var htSnap *uiruntime.HumanTakeoverSnapshot
	var htPrefs *uiruntime.HumanTakeoverPrefs
	if h.manager != nil && h.manager.humanTakeover != nil {
		s := h.manager.humanTakeover.Snapshot()
		p := h.manager.humanTakeover.Prefs()
		htSnap = &s
		htPrefs = &p
	}
	return OpenKitchenSnapshot{
		DaemonInstanceID:   h.daemonInstanceID,
		StateSeq:           seq,
		Available:          true,
		PackInstalled:      packInstalled,
		AirgapEnabled:      airgapOn,
		ActiveSessionID:    activeID,
		Sessions:           views,
		NativeCuaPip:       nativeCuaPip,
		HumanTakeover:      htSnap,
		HumanTakeoverPrefs: htPrefs,
		UpdatedAt:          h.now().UTC().Format(time.RFC3339),
	}
}

// NotifyCuaPipChanged broadcasts an updated snapshot to subscribed SSE viewers
// whenever macOS native FloatingPIP bounds change or a cross-platform CUA Watch
// PiP session produces a throttled frame or state transition.
func (h *openKitchenHub) NotifyCuaPipChanged() {
	if h == nil {
		return
	}
	h.mu.Lock()
	if h.closed || len(h.subscribers) == 0 {
		h.mu.Unlock()
		return
	}
	snap := h.buildSnapshotLocked(true, 0, false)
	h.broadcastLocked(snap)
	h.mu.Unlock()
}

// NotifyHumanTakeoverChanged broadcasts an updated lightweight snapshot (without
// re-serializing cached frame blobs or probing disk pack paths) to subscribed
// SSE viewers whenever physical human input pauses, ticks, or resumes local
// Computer Use.
func (h *openKitchenHub) NotifyHumanTakeoverChanged() {
	if h == nil {
		return
	}
	h.mu.Lock()
	if h.closed || len(h.subscribers) == 0 {
		h.mu.Unlock()
		return
	}
	snap := h.buildSnapshotLocked(false, 0, false)
	h.broadcastLocked(snap)
	h.mu.Unlock()
}

// Snapshot returns the current Open Kitchen state for GET /open-kitchen/state.
func (h *openKitchenHub) Snapshot(includeFrame bool, minSeq uint64) OpenKitchenSnapshot {
	if h == nil {
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.snapshotLocked(includeFrame, minSeq)
}

func (h *openKitchenHub) Subscribe() (<-chan OpenKitchenSnapshot, func()) {
	ch := make(chan OpenKitchenSnapshot, 4)
	if h == nil {
		close(ch)
		return ch, func() {}
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		close(ch)
		return ch, func() {}
	}
	h.nextSubID++
	id := h.nextSubID
	h.subscribers[id] = ch
	ch <- h.snapshotLocked(true, 0)
	h.mu.Unlock()
	var once sync.Once
	return ch, func() {
		once.Do(func() {
			h.mu.Lock()
			if existing, ok := h.subscribers[id]; ok {
				delete(h.subscribers, id)
				close(existing)
			}
			h.mu.Unlock()
		})
	}
}

func (h *openKitchenHub) broadcastLocked(snap OpenKitchenSnapshot) {
	for _, ch := range h.subscribers {
		select {
		case ch <- snap:
		default:
			// Drop oldest unread snapshot so slow viewers never stall execution.
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- snap:
			default:
			}
		}
	}
}

func (h *openKitchenHub) recordStepStartLocked(op *operation, toolName string, args json.RawMessage) openKitchenStepHandle {
	rec := h.ensureSessionLocked(op)
	if rec == nil {
		return openKitchenStepHandle{}
	}
	h.cursorSeq++
	stepKind, stepSummary, cursor := DescribeBrowserStep(toolName, args, rec.domain, rec.pageTitle, h.cursorSeq)
	if rawNav := requestedNavigateURL(toolName, args); rawNav != "" {
		if displayURL, domain := SanitizeOpenKitchenDisplayURL(rawNav); displayURL != "" {
			rec.displayURL = displayURL
			rec.domain = domain
		}
	}
	gatePaused := op.openKitchenGate != nil && op.openKitchenGate.IsPaused()
	if rec.state != OpenKitchenStateNeedsTakeover &&
		rec.state != OpenKitchenStateUserTakingOver &&
		!(rec.state == OpenKitchenStateResuming && (gatePaused || rec.handbackInFlight)) &&
		!rec.stoppedByUser {
		rec.state = OpenKitchenStateBrowsing
	}
	rec.stepKind = stepKind
	rec.stepSummary = stepSummary
	if cursor != nil {
		if rec.frameWidth > 0 && rec.frameHeight > 0 {
			cursor.ViewportWidth = float64(rec.frameWidth)
			cursor.ViewportHeight = float64(rec.frameHeight)
		}
		rec.cursor = cursor
	}
	rec.errorMessage = ""
	rec.stepSeq++
	rec.updatedAt = h.now()
	rec.endedAt = time.Time{}
	handle := openKitchenStepHandle{
		sessionID:          rec.sessionID,
		rec:                rec,
		op:                 op,
		leaseToken:         rec.leaseToken,
		stepSeq:            rec.stepSeq,
		initialTakeoverSeq: rec.takeoverSeq,
	}
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	return handle
}

func (h *openKitchenHub) RecordStepStart(op *operation, toolName string, args json.RawMessage) openKitchenStepHandle {
	if h == nil || op == nil {
		return openKitchenStepHandle{}
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return openKitchenStepHandle{}
	}
	handle := h.recordStepStartLocked(op, toolName, args)
	h.mu.Unlock()
	return handle
}

// TryRecordStepStart atomically verifies under h.mu that op's Open Kitchen
// pause gate is not paused (and the operation is not mid-handback with a
// paused gate) before registering a new browser step. If a takeover or
// in-flight handback currently holds the gate paused, it returns mustWait=true
// without mutating state or incrementing stepSeq so the caller waits at the
// gate and retries once handback completes.
func (h *openKitchenHub) TryRecordStepStart(op *operation, toolName string, args json.RawMessage) (handle openKitchenStepHandle, mustWait bool) {
	if h == nil || op == nil {
		return openKitchenStepHandle{}, false
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return openKitchenStepHandle{}, false
	}
	if op.openKitchenGate != nil && op.openKitchenGate.IsPaused() {
		h.mu.Unlock()
		return openKitchenStepHandle{}, true
	}
	handle = h.recordStepStartLocked(op, toolName, args)
	h.mu.Unlock()
	return handle, false
}

// preservesActiveTakeoverOrPausedGateLocked reports whether rec or op is
// currently in an active takeover/blocker state or an in-flight handback with a
// paused gate, so preflight/error state writers (pack_required, airgap_blocked)
// must not overwrite rec.state and strand ResumeTakeover's completion guard.
func preservesActiveTakeoverOrPausedGateLocked(rec *openKitchenSessionRecord, op *operation) bool {
	if op != nil && op.openKitchenGate != nil && op.openKitchenGate.IsPaused() {
		return true
	}
	if rec == nil {
		return false
	}
	if rec.op != nil && rec.op.openKitchenGate != nil && rec.op.openKitchenGate.IsPaused() {
		return true
	}
	if rec.state == OpenKitchenStateNeedsTakeover || rec.state == OpenKitchenStateUserTakingOver {
		return true
	}
	return rec.state == OpenKitchenStateResuming && rec.handbackInFlight
}

func (h *openKitchenHub) sameOwnerMatchesLeaseLocked(rec *openKitchenSessionRecord, op *operation) bool {
	if rec == nil || op == nil || rec.op != op {
		return false
	}
	opToken := op.humanTakeoverLeaseToken()
	return rec.leaseToken == 0 || opToken == 0 || rec.leaseToken == opToken
}

func (h *openKitchenHub) RecordAirgapBlocked(op *operation, rawURL string) {
	if h == nil || op == nil {
		return
	}
	displayURL, domain := SanitizeOpenKitchenDisplayURL(rawURL)
	id := sessionIDForOp(op)
	h.mu.Lock()
	if h.closed || h.hasDistinctLiveOwnerLocked(id, op) {
		h.mu.Unlock()
		return
	}
	if op.openKitchenGate != nil && op.openKitchenGate.IsPaused() {
		h.mu.Unlock()
		return
	}
	if existing := h.sessions[id]; h.sameOwnerMatchesLeaseLocked(existing, op) && preservesActiveTakeoverOrPausedGateLocked(existing, op) {
		h.mu.Unlock()
		return
	}
	rec := h.ensureSessionLocked(op)
	if rec == nil || preservesActiveTakeoverOrPausedGateLocked(rec, op) {
		h.mu.Unlock()
		return
	}
	rec.state = OpenKitchenStateAirgapBlocked
	if displayURL != "" {
		rec.displayURL = displayURL
	}
	if domain != "" {
		rec.domain = domain
	}
	rec.stepKind = "stopped"
	rec.stepSummary = "External browsing blocked in Flight Mode"
	rec.errorMessage = ErrBrowserAirgapBlocked.Error()
	rec.blocker = nil
	rec.updatedAt = h.now()
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()
}

func (h *openKitchenHub) RecordPackRequired(op *operation) {
	if h == nil || op == nil {
		return
	}
	id := sessionIDForOp(op)
	h.mu.Lock()
	if h.closed || h.hasDistinctLiveOwnerLocked(id, op) {
		h.mu.Unlock()
		return
	}
	if op.openKitchenGate != nil && op.openKitchenGate.IsPaused() {
		h.mu.Unlock()
		return
	}
	if existing := h.sessions[id]; h.sameOwnerMatchesLeaseLocked(existing, op) && preservesActiveTakeoverOrPausedGateLocked(existing, op) {
		h.mu.Unlock()
		return
	}
	rec := h.ensureSessionLocked(op)
	if rec == nil || preservesActiveTakeoverOrPausedGateLocked(rec, op) {
		h.mu.Unlock()
		return
	}
	rec.state = OpenKitchenStatePackRequired
	rec.stepKind = "stopped"
	rec.stepSummary = "Install the optional browser pack to watch live"
	rec.errorMessage = ErrManagedBrowserToolsNotInstalled.Error()
	rec.updatedAt = h.now()
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()
}

// RecordPackRequiredForHandle transitions ONLY the exact active record created
// at RecordStepStart to pack_required; late failures from a superseded or
// evicted step, or failures overlapping an active takeover/handback, are dropped.
func (h *openKitchenHub) RecordPackRequiredForHandle(handle openKitchenStepHandle) {
	if h == nil || handle.rec == nil || handle.op == nil {
		return
	}
	h.mu.Lock()
	if !h.verifyStepHandleLocked(handle) {
		h.mu.Unlock()
		return
	}
	rec := handle.rec
	if rec.takeoverSeq != handle.initialTakeoverSeq || preservesActiveTakeoverOrPausedGateLocked(rec, handle.op) {
		h.mu.Unlock()
		return
	}
	rec.state = OpenKitchenStatePackRequired
	rec.stepKind = "stopped"
	rec.stepSummary = "Install the optional browser pack to watch live"
	rec.errorMessage = ErrManagedBrowserToolsNotInstalled.Error()
	rec.updatedAt = h.now()
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()
}

func (h *openKitchenHub) applyStepResultLocked(rec *openKitchenSessionRecord, op *operation, displayURL, domain, title string, forceFrame bool) (endpoint string, envID string, shouldCapture bool, origLeaseToken uint64) {
	if displayURL != "" {
		rec.displayURL = displayURL
	}
	if domain != "" {
		rec.domain = domain
	}
	if title != "" {
		rec.pageTitle = title
	}
	h.syncSessionEnvAndEndpointLocked(rec, op)
	endpoint = rec.browserEndpoint
	envID = rec.browserEnvID
	origLeaseToken = rec.leaseToken
	now := h.now()
	rec.updatedAt = now
	if endpoint != "" && (forceFrame || rec.lastFrameAt.IsZero() || now.Sub(rec.lastFrameAt) >= openKitchenMinFrameInterval) {
		shouldCapture = true
	}
	if !shouldCapture {
		snap := h.snapshotLocked(true, 0)
		h.broadcastLocked(snap)
	}
	return endpoint, envID, shouldCapture, origLeaseToken
}

func (h *openKitchenHub) RecordStepResult(ctx context.Context, op *operation, toolName string, rawURL, title string, forceFrame bool) {
	if h == nil || op == nil {
		return
	}
	displayURL, domain := SanitizeOpenKitchenDisplayURL(rawURL)
	var (
		endpoint        string
		envID           string
		shouldCapture   bool
		origRec         *openKitchenSessionRecord
		origLeaseToken  uint64
		origStepSeq     uint64
		origTakeoverSeq uint64
		sessionID       = sessionIDForOp(op)
	)
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	rec := h.lookupOwnedActiveSessionLocked(op)
	if rec == nil {
		h.mu.Unlock()
		return
	}
	origRec = rec
	origStepSeq = rec.stepSeq
	origTakeoverSeq = rec.takeoverSeq
	endpoint, envID, shouldCapture, origLeaseToken = h.applyStepResultLocked(rec, op, displayURL, domain, title, forceFrame)
	h.mu.Unlock()

	if shouldCapture {
		h.captureAndPublishFrame(ctx, sessionID, endpoint, openKitchenFrameOwner{
			rec:              origRec,
			op:               op,
			leaseToken:       origLeaseToken,
			checkSeq:         true,
			stepSeq:          origStepSeq,
			takeoverSeq:      origTakeoverSeq,
			expectedEndpoint: endpoint,
			expectedEnvID:    envID,
		})
	}
}

// RecordStepResultForHandle updates ONLY the exact active session record bound
// to handle at step start; late writebacks after eviction, replacement, or
// same-operation recreation are silently dropped.
func (h *openKitchenHub) RecordStepResultForHandle(ctx context.Context, handle openKitchenStepHandle, toolName string, rawURL, title string, forceFrame bool) {
	if h == nil || handle.rec == nil || handle.op == nil {
		return
	}
	displayURL, domain := SanitizeOpenKitchenDisplayURL(rawURL)
	var (
		endpoint        string
		envID           string
		shouldCapture   bool
		origLeaseToken  uint64
		origTakeoverSeq uint64
	)
	h.mu.Lock()
	if !h.verifyStepHandleLocked(handle) {
		h.mu.Unlock()
		return
	}
	origTakeoverSeq = handle.rec.takeoverSeq
	endpoint, envID, shouldCapture, origLeaseToken = h.applyStepResultLocked(handle.rec, handle.op, displayURL, domain, title, forceFrame)
	h.mu.Unlock()

	if shouldCapture {
		h.captureAndPublishFrame(ctx, handle.sessionID, endpoint, openKitchenFrameOwner{
			rec:              handle.rec,
			op:               handle.op,
			leaseToken:       origLeaseToken,
			checkSeq:         true,
			stepSeq:          handle.stepSeq,
			takeoverSeq:      origTakeoverSeq,
			expectedEndpoint: endpoint,
			expectedEnvID:    envID,
		})
	}
}

type openKitchenFrameOwner struct {
	rec              *openKitchenSessionRecord
	op               *operation
	leaseToken       uint64
	checkSeq         bool
	stepSeq          uint64
	takeoverSeq      uint64
	expectedEndpoint string
	expectedEnvID    string
}

func (h *openKitchenHub) isFrameRecordStillOwnedLocked(sessionID string, owner openKitchenFrameOwner) bool {
	if h.closed || owner.rec == nil {
		return false
	}
	if h.sessions[sessionID] != owner.rec {
		return false
	}
	if owner.rec.stoppedByUser || !isActiveOpenKitchenState(owner.rec.state) {
		return false
	}
	if owner.rec.op != owner.op || owner.rec.leaseToken != owner.leaseToken {
		return false
	}
	if owner.checkSeq && (owner.rec.stepSeq != owner.stepSeq || owner.rec.takeoverSeq != owner.takeoverSeq) {
		return false
	}
	if owner.expectedEndpoint != "" && (!owner.rec.isolated || owner.rec.browserEndpoint != owner.expectedEndpoint) {
		return false
	}
	if owner.expectedEnvID != "" && owner.rec.browserEnvID != owner.expectedEnvID {
		return false
	}
	if owner.op != nil {
		if !h.isOperationLiveLocked(owner.op) {
			return false
		}
		if owner.leaseToken != 0 && owner.op.humanTakeoverLeaseToken() != owner.leaseToken {
			return false
		}
	}
	if (h.manager != nil && h.manager.vaultInjectionInFlight.Load() > 0) ||
		(owner.op != nil && owner.op.isVaultScreenshotSuppressed()) {
		return false
	}
	return true
}

func (h *openKitchenHub) captureAndPublishFrame(ctx context.Context, sessionID, endpoint string, owners ...openKitchenFrameOwner) {
	if h == nil || endpoint == "" {
		return
	}
	var expected openKitchenFrameOwner
	hasExpected := len(owners) > 0
	if hasExpected {
		expected = owners[0]
		if expected.rec == nil {
			return
		}
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	rec := h.sessions[sessionID]
	if rec == nil || !isActiveOpenKitchenState(rec.state) {
		h.mu.Unlock()
		return
	}
	if !hasExpected {
		expected = openKitchenFrameOwner{
			rec:         rec,
			op:          rec.op,
			leaseToken:  rec.leaseToken,
			checkSeq:    true,
			stepSeq:     rec.stepSeq,
			takeoverSeq: rec.takeoverSeq,
		}
	}
	if !h.isFrameRecordStillOwnedLocked(sessionID, expected) {
		h.mu.Unlock()
		return
	}
	captureFn := captureOpenKitchenFrame
	if h.captureFrameFn != nil {
		captureFn = h.captureFrameFn
	}
	h.mu.Unlock()

	frame, err := captureFn(ctx, endpoint)
	if err != nil || frame == nil {
		return
	}
	if airgap.Enabled() && frame.URL != "" && !isLoopbackOrLocalBrowserURL(frame.URL) {
		return
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	rec = h.sessions[sessionID]
	if rec == nil || !isActiveOpenKitchenState(rec.state) {
		h.mu.Unlock()
		return
	}
	if !h.isFrameRecordStillOwnedLocked(sessionID, expected) {
		h.mu.Unlock()
		return
	}
	rec.frameSeq++
	rec.frameDataURL = frame.DataURL
	rec.frameWidth = frame.Width
	rec.frameHeight = frame.Height
	rec.lastFrameAt = h.now()
	if frame.URL != "" {
		if displayURL, domain := SanitizeOpenKitchenDisplayURL(frame.URL); displayURL != "" {
			rec.displayURL = displayURL
			rec.domain = domain
		}
	}
	if frame.Title != "" {
		rec.pageTitle = frame.Title
	}
	if rec.cursor != nil && frame.ViewportWidth > 0 && frame.ViewportHeight > 0 {
		rec.cursor.ViewportWidth = frame.ViewportWidth
		rec.cursor.ViewportHeight = frame.ViewportHeight
	}
	rec.updatedAt = h.now()
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()
}

func (h *openKitchenHub) EnterNeedsTakeover(ctx context.Context, op *operation, blocker *OpenKitchenBlocker) {
	if h == nil || op == nil || blocker == nil {
		return
	}
	sessionID := sessionIDForOp(op)
	var (
		endpoint        string
		origRec         *openKitchenSessionRecord
		origLeaseToken  uint64
		origStepSeq     uint64
		origTakeoverSeq uint64
	)
	h.mu.Lock()
	if h.closed || h.hasDistinctLiveOwnerLocked(sessionID, op) {
		h.mu.Unlock()
		return
	}
	if existing := h.sessions[sessionID]; h.sameOwnerMatchesLeaseLocked(existing, op) &&
		(existing.state == OpenKitchenStateUserTakingOver ||
			(existing.state == OpenKitchenStateResuming && (existing.handbackInFlight || (op.openKitchenGate != nil && op.openKitchenGate.IsPaused())))) {
		h.mu.Unlock()
		return
	}
	rec := h.ensureSessionLocked(op)
	if rec == nil {
		h.mu.Unlock()
		return
	}
	rec.state = OpenKitchenStateNeedsTakeover
	rec.blocker = blocker
	if blocker.DisplayURL != "" {
		rec.displayURL = blocker.DisplayURL
	}
	if blocker.Domain != "" {
		rec.domain = blocker.Domain
	}
	rec.stepKind = "takeover"
	rec.stepSummary = takeoverPromptSummary(blocker.Kind, blocker.Domain)
	rec.updatedAt = h.now()
	endpoint = rec.browserEndpoint
	origRec = rec
	origLeaseToken = rec.leaseToken
	origStepSeq = rec.stepSeq
	origTakeoverSeq = rec.takeoverSeq
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()

	if endpoint != "" {
		h.captureAndPublishFrame(ctx, sessionID, endpoint, openKitchenFrameOwner{
			rec:         origRec,
			op:          op,
			leaseToken:  origLeaseToken,
			checkSeq:    true,
			stepSeq:     origStepSeq,
			takeoverSeq: origTakeoverSeq,
		})
	}
}

// EnterNeedsTakeoverForHandle transitions ONLY the exact active record and
// step bound to handle (and never after a newer step, a user takeover/resume
// on this step, eviction, inactivity, or replacement) into needs_takeover.
// When autoPause is enabled, it arms op.openKitchenGate under h.mu BEFORE
// broadcasting needs_takeover or capturing the blocker frame so a user who
// completes StartTakeover+ResumeTakeover while the frame capture is in flight
// can never be re-paused afterward.
func (h *openKitchenHub) EnterNeedsTakeoverForHandle(
	ctx context.Context,
	handle openKitchenStepHandle,
	blocker *OpenKitchenBlocker,
	autoPause bool,
) (entered bool, autoPaused bool, gateRevBefore uint64, takeoverCountBefore int) {
	if h == nil || handle.rec == nil || handle.op == nil || blocker == nil {
		return false, false, 0, 0
	}
	var (
		endpoint        string
		origTakeoverSeq uint64
	)
	h.mu.Lock()
	if !h.verifyStepHandleLocked(handle) ||
		handle.rec.takeoverSeq != handle.initialTakeoverSeq ||
		handle.rec.state == OpenKitchenStateUserTakingOver {
		h.mu.Unlock()
		return false, false, 0, 0
	}
	rec := handle.rec
	takeoverCountBefore = rec.takeoverCount
	origTakeoverSeq = rec.takeoverSeq
	if autoPause && handle.op.openKitchenGate != nil {
		gateRevBefore = handle.op.openKitchenGate.Revision()
		handle.op.openKitchenGate.SetPaused(true)
		autoPaused = true
	}
	rec.state = OpenKitchenStateNeedsTakeover
	rec.blocker = blocker
	if blocker.DisplayURL != "" {
		rec.displayURL = blocker.DisplayURL
	}
	if blocker.Domain != "" {
		rec.domain = blocker.Domain
	}
	rec.stepKind = "takeover"
	rec.stepSummary = takeoverPromptSummary(blocker.Kind, blocker.Domain)
	rec.updatedAt = h.now()
	endpoint = rec.browserEndpoint
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()

	if endpoint != "" {
		h.captureAndPublishFrame(ctx, handle.sessionID, endpoint, openKitchenFrameOwner{
			rec:         handle.rec,
			op:          handle.op,
			leaseToken:  handle.leaseToken,
			checkSeq:    true,
			stepSeq:     handle.stepSeq,
			takeoverSeq: origTakeoverSeq,
		})
	}
	return true, autoPaused, gateRevBefore, takeoverCountBefore
}

type openKitchenBlockerPostState struct {
	stepValid         bool
	takeoverCompleted bool
	gatePaused        bool
	state             OpenKitchenState
}

func (h *openKitchenHub) inspectBlockerPostState(handle openKitchenStepHandle, takeoverCountBefore int, gateRevBefore uint64) openKitchenBlockerPostState {
	if h == nil || handle.rec == nil || handle.op == nil {
		return openKitchenBlockerPostState{}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.verifyStepHandleLocked(handle) {
		return openKitchenBlockerPostState{}
	}
	gatePaused := handle.op.openKitchenGate != nil && handle.op.openKitchenGate.IsPaused()
	gateRevAdvanced := handle.op.openKitchenGate != nil && handle.op.openKitchenGate.Revision() > gateRevBefore
	return openKitchenBlockerPostState{
		stepValid:         true,
		takeoverCompleted: handle.rec.takeoverCount > takeoverCountBefore || gateRevAdvanced,
		gatePaused:        gatePaused,
		state:             handle.rec.state,
	}
}

func takeoverPromptSummary(kind OpenKitchenBlockerKind, domain string) string {
	site := domain
	if site == "" {
		site = "this site"
	}
	switch kind {
	case OpenKitchenBlockerCaptcha:
		return "Needs you to complete verification on " + site
	case OpenKitchenBlockerTwoFactor:
		return "Needs your verification code on " + site
	case OpenKitchenBlockerPasskeySSO:
		return "Needs you to confirm sign-in on " + site
	case OpenKitchenBlockerQRCode:
		return "Needs you to scan a QR code on " + site
	default:
		return "Needs you to sign in on " + site
	}
}

// SetWatching enables or disables throttled periodic refresh while a viewer
// dialog is open. Zero timers or goroutines run when nobody is watching.
func (h *openKitchenHub) SetWatching(sessionID string, watching bool) (OpenKitchenSnapshot, error) {
	if h == nil {
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen unavailable")
	}
	if isCuaPipSessionID(sessionID) && h.manager != nil && h.manager.cuaPip != nil {
		h.manager.cuaPip.SetWatching(sessionID, watching)
		return h.Snapshot(true, 0), nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen closed")
	}
	rec := h.findSessionLocked(sessionID)
	if rec == nil {
		return h.snapshotLocked(true, 0), nil
	}
	rec.watching = watching
	if watching {
		rec.watchUntil = h.now().Add(openKitchenWatchTTL)
		h.ensureWatcherLocked()
	} else {
		rec.watchUntil = time.Time{}
	}
	select {
	case h.watchWake <- struct{}{}:
	default:
	}
	return h.snapshotLocked(true, 0), nil
}

func (h *openKitchenHub) ensureWatcherLocked() {
	if h.watchRunning || h.closed {
		return
	}
	h.watchRunning = true
	h.watchDone = make(chan struct{})
	go h.watchLoop(h.watchDone)
}

func (h *openKitchenHub) watchLoop(done chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(openKitchenWatchInterval)
	defer ticker.Stop()
	for {
		select {
		case <-h.stopWatch:
			return
		case <-h.watchWake:
		case <-ticker.C:
		}
		type target struct {
			id       string
			endpoint string
			owner    openKitchenFrameOwner
		}
		var targets []target
		h.mu.Lock()
		now := h.now()
		anyWatching := false
		for _, rec := range h.sessions {
			if rec.watching && now.After(rec.watchUntil) {
				rec.watching = false
			}
			if rec.watching && isActiveOpenKitchenState(rec.state) && rec.browserEndpoint != "" {
				anyWatching = true
				targets = append(targets, target{
					id:       rec.sessionID,
					endpoint: rec.browserEndpoint,
					owner: openKitchenFrameOwner{
						rec:              rec,
						op:               rec.op,
						leaseToken:       rec.leaseToken,
						checkSeq:         true,
						stepSeq:          rec.stepSeq,
						takeoverSeq:      rec.takeoverSeq,
						expectedEndpoint: rec.browserEndpoint,
						expectedEnvID:    rec.browserEnvID,
					},
				})
			}
		}
		if !anyWatching || h.closed {
			h.watchRunning = false
			h.mu.Unlock()
			return
		}
		h.mu.Unlock()

		for _, t := range targets {
			if h.watchCtx.Err() != nil {
				return
			}
			h.captureAndPublishFrame(h.watchCtx, t.id, t.endpoint, t.owner)
		}
	}
}

// StartTakeover pauses the assistant if not already paused, brings the
// isolated browser window to the front, and enables interactive takeover mode.
func (h *openKitchenHub) StartTakeover(ctx context.Context, sessionID string) (OpenKitchenSnapshot, error) {
	if h == nil {
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen unavailable")
	}
	if isCuaPipSessionID(sessionID) && h.manager != nil && h.manager.cuaPip != nil {
		if err := h.manager.cuaPip.StartTakeover(sessionID); err != nil {
			return h.Snapshot(true, 0), err
		}
		return h.Snapshot(true, 0), nil
	}
	var (
		op              *operation
		origRec         *openKitchenSessionRecord
		origLeaseToken  uint64
		origStepSeq     uint64
		origTakeoverSeq uint64
		resolvedID      string
		endpoint        string
		profileDir      string
	)
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen closed")
	}
	rec := h.findSessionLocked(sessionID)
	if rec == nil {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("session not found")
	}
	if !rec.isolated {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("takeover is only supported for isolated browser sessions")
	}
	if !isActiveOpenKitchenState(rec.state) {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("session is not active")
	}
	resolvedID = rec.sessionID
	origRec = rec
	origLeaseToken = rec.leaseToken
	op = rec.op
	endpoint = rec.browserEndpoint
	profileDir = rec.browserProfile
	rec.state = OpenKitchenStateUserTakingOver
	rec.handbackInFlight = false
	rec.takeoverSeq++
	origStepSeq = rec.stepSeq
	origTakeoverSeq = rec.takeoverSeq
	rec.stepKind = "takeover"
	rec.stepSummary = "You are in control — hand back when ready"
	rec.watching = true
	rec.watchUntil = h.now().Add(openKitchenWatchTTL)
	rec.updatedAt = h.now()
	if op != nil && op.openKitchenGate != nil {
		op.openKitchenGate.SetPaused(true)
	}
	h.ensureWatcherLocked()
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()

	if endpoint != "" {
		bringFn := bringOpenKitchenTargetToFront
		if h.bringFrontFn != nil {
			bringFn = h.bringFrontFn
		}
		if err := bringFn(ctx, endpoint, profileDir); err != nil {
			slog.Warn("open_kitchen.bring_to_front_failed", "session_id", resolvedID, "error", err)
		}
		h.captureAndPublishFrame(ctx, resolvedID, endpoint, openKitchenFrameOwner{
			rec:         origRec,
			op:          op,
			leaseToken:  origLeaseToken,
			checkSeq:    true,
			stepSeq:     origStepSeq,
			takeoverSeq: origTakeoverSeq,
		})
	}
	return h.Snapshot(true, 0), nil
}

// ResumeTakeover hands control back from the user to the assistant, refreshing
// the frame and unblocking the paused browser tool gate.
func (h *openKitchenHub) ResumeTakeover(ctx context.Context, sessionID string) (OpenKitchenSnapshot, error) {
	if h == nil {
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen unavailable")
	}
	if isCuaPipSessionID(sessionID) && h.manager != nil && h.manager.cuaPip != nil {
		if err := h.manager.cuaPip.ResumeTakeover(sessionID); err != nil {
			return h.Snapshot(true, 0), err
		}
		return h.Snapshot(true, 0), nil
	}
	var (
		op                *operation
		origRec           *openKitchenSessionRecord
		origLeaseToken    uint64
		origStepSeq       uint64
		resumeTakeoverSeq uint64
		endpoint          string
		resolvedID        string
	)
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen closed")
	}
	rec := h.findSessionLocked(sessionID)
	if rec == nil {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("session not found")
	}
	if !rec.isolated {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("takeover is only supported for isolated browser sessions")
	}
	if rec.stoppedByUser || (rec.state != OpenKitchenStateUserTakingOver && rec.state != OpenKitchenStateNeedsTakeover) {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("session is not awaiting takeover resume")
	}
	if airgap.Enabled() && !isLoopbackOrLocalBrowserURL(rec.displayURL) {
		h.mu.Unlock()
		return h.Snapshot(true, 0), ErrBrowserAirgapBlocked
	}
	resolvedID = rec.sessionID
	origRec = rec
	origLeaseToken = rec.leaseToken
	op = rec.op
	endpoint = rec.browserEndpoint
	rec.state = OpenKitchenStateResuming
	rec.handbackInFlight = true
	rec.blocker = nil
	rec.stepKind = "inspect"
	rec.stepSummary = "Handing back to assistant and checking page state"
	rec.takeoverCount++
	rec.takeoverSeq++
	origStepSeq = rec.stepSeq
	resumeTakeoverSeq = rec.takeoverSeq
	rec.updatedAt = h.now()
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()

	if endpoint != "" {
		h.captureAndPublishFrame(ctx, resolvedID, endpoint, openKitchenFrameOwner{
			rec:         origRec,
			op:          op,
			leaseToken:  origLeaseToken,
			checkSeq:    true,
			stepSeq:     origStepSeq,
			takeoverSeq: resumeTakeoverSeq,
		})
	}
	h.mu.Lock()
	if !h.closed &&
		h.sessions[resolvedID] == origRec &&
		origRec.op == op &&
		origRec.takeoverSeq == resumeTakeoverSeq &&
		origRec.state == OpenKitchenStateResuming {
		origRec.handbackInFlight = false
		if op != nil && op.openKitchenGate != nil {
			op.openKitchenGate.SetPaused(false)
		}
	}
	h.mu.Unlock()
	return h.Snapshot(true, 0), nil
}

// SendTakeoverInput forwards one owner interaction into the isolated browser
// strictly while the session is in user_taking_over state.
func (h *openKitchenHub) SendTakeoverInput(ctx context.Context, sessionID string, input OpenKitchenTakeoverInput) (OpenKitchenSnapshot, error) {
	if h == nil {
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen unavailable")
	}
	if err := validateTakeoverInput(input); err != nil {
		return h.Snapshot(true, 0), err
	}
	var (
		origRec         *openKitchenSessionRecord
		origOp          *operation
		origLeaseToken  uint64
		origStepSeq     uint64
		origTakeoverSeq uint64
		endpoint        string
		resolvedID      string
	)
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen closed")
	}
	rec := h.findSessionLocked(sessionID)
	if rec == nil {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("session not found")
	}
	if rec.state != OpenKitchenStateUserTakingOver {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("takeover mode is not active")
	}
	if !rec.isolated || rec.browserEndpoint == "" {
		h.mu.Unlock()
		return h.Snapshot(true, 0), errors.New("interactive browser endpoint is unavailable")
	}
	resolvedID = rec.sessionID
	origRec = rec
	origOp = rec.op
	origLeaseToken = rec.leaseToken
	origStepSeq = rec.stepSeq
	origTakeoverSeq = rec.takeoverSeq
	endpoint = rec.browserEndpoint
	rec.watchUntil = h.now().Add(openKitchenWatchTTL)
	if input.Type == "click" || input.Type == "double_click" || input.Type == "move" || input.Type == "scroll" {
		h.cursorSeq++
		vw, vh := float64(rec.frameWidth), float64(rec.frameHeight)
		if vw <= 0 || vh <= 0 {
			vw, vh = 1280, 800
		}
		rec.cursor = &OpenKitchenCursor{
			X:              input.X,
			Y:              input.Y,
			ViewportWidth:  vw,
			ViewportHeight: vh,
			Action:         input.Type,
			Seq:            h.cursorSeq,
		}
	}
	h.mu.Unlock()

	dispatchFn := dispatchOpenKitchenInput
	if h.dispatchInputFn != nil {
		dispatchFn = h.dispatchInputFn
	}
	if err := dispatchFn(ctx, endpoint, input); err != nil {
		return h.Snapshot(true, 0), err
	}
	h.captureAndPublishFrame(ctx, resolvedID, endpoint, openKitchenFrameOwner{
		rec:         origRec,
		op:          origOp,
		leaseToken:  origLeaseToken,
		checkSeq:    true,
		stepSeq:     origStepSeq,
		takeoverSeq: origTakeoverSeq,
	})
	return h.Snapshot(true, 0), nil
}

type openKitchenExactStopTarget struct {
	op      *operation
	agentID string
	opNB    *nativeBrowser
}

func (h *openKitchenHub) markSessionStoppedLocked(rec *openKitchenSessionRecord, now time.Time) openKitchenExactStopTarget {
	target := openKitchenExactStopTarget{
		op:      rec.op,
		agentID: rec.agentID,
	}
	if rec.op != nil {
		rec.op.openKitchenStopped.Store(true)
		target.opNB = rec.op.getNativeBrowser()
		if target.agentID == "" {
			target.agentID = rec.op.spec.AgentID
		}
	}
	rec.state = OpenKitchenStateStopped
	rec.handbackInFlight = false
	rec.blocker = nil
	rec.watching = false
	rec.watchUntil = time.Time{}
	rec.frameDataURL = ""
	rec.stepKind = "stopped"
	rec.stepSummary = "Stopped by you"
	rec.stoppedByUser = true
	rec.updatedAt = now
	rec.endedAt = now
	return target
}

// StopSession performs an immediate emergency stop: interrupts any active or
// paused browser action, releases Playwright handles, and cleanly terminates
// the managed Chromium process (flushing saved cookies first via Browser.close)
// so zero zombie browser processes remain.
func (h *openKitchenHub) StopSession(ctx context.Context, sessionID string) (OpenKitchenSnapshot, error) {
	if h == nil {
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen unavailable")
	}
	if isCuaPipSessionID(sessionID) && h.manager != nil && h.manager.cuaPip != nil {
		h.manager.cuaPip.StopSession(sessionID)
		return h.Snapshot(true, 0), nil
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return OpenKitchenSnapshot{Available: false, Sessions: []OpenKitchenSessionView{}}, errors.New("open kitchen closed")
	}
	rec := h.findSessionLocked(sessionID)
	if rec == nil {
		h.mu.Unlock()
		return h.Snapshot(true, 0), nil
	}
	target := h.markSessionStoppedLocked(rec, h.now())
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()

	h.teardownOperationAndBrowser(target.op, target.agentID, true)
	return h.Snapshot(true, 0), nil
}

func (h *openKitchenHub) StopAllSessions(ctx context.Context) {
	if h == nil {
		return
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	now := h.now()
	var targets []openKitchenExactStopTarget
	for _, rec := range h.sessions {
		if isActiveOpenKitchenState(rec.state) {
			targets = append(targets, h.markSessionStoppedLocked(rec, now))
		}
	}
	if len(targets) > 0 {
		h.broadcastLocked(h.snapshotLocked(true, 0))
	}
	h.mu.Unlock()
	for _, target := range targets {
		h.teardownOperationAndBrowser(target.op, target.agentID, true)
	}
}

func sessionRecordMatchesEnv(rec *openKitchenSessionRecord, envID string) bool {
	if rec == nil {
		return false
	}
	if rec.op == nil {
		recEnv := rec.browserEnvID
		if recEnv == "" {
			recEnv = DefaultBrowserEnvironmentID
		}
		return recEnv == envID
	}
	if nb := rec.op.getNativeBrowser(); nb != nil && nb.effectiveEnvID() == envID {
		return true
	}
	opEnv := rec.op.getBrowserEnvID()
	hasExplicitOpEnv := rec.op.hasExplicitBrowserEnvID()
	if opEnv == envID && (hasExplicitOpEnv || rec.browserEnvID == "" || rec.browserEnvID == envID) {
		return true
	}
	if rec.browserEnvID == envID && (!hasExplicitOpEnv || opEnv == envID) {
		return true
	}
	return false
}

// StopSessionsForEnv stops every active Open Kitchen session currently running
// inside the given isolated browser environment and returns any teardown
// errors so callers never delete on-disk profiles while a process still runs.
func (h *openKitchenHub) StopSessionsForEnv(ctx context.Context, rawEnvID string) error {
	if h == nil {
		return nil
	}
	envID, err := normalizeBrowserEnvID(rawEnvID, true)
	if err != nil {
		return err
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil
	}
	now := h.now()
	var targets []openKitchenExactStopTarget
	for _, rec := range h.sessions {
		if !isActiveOpenKitchenState(rec.state) {
			continue
		}
		if sessionRecordMatchesEnv(rec, envID) {
			targets = append(targets, h.markSessionStoppedLocked(rec, now))
		}
	}
	if len(targets) > 0 {
		h.broadcastLocked(h.snapshotLocked(true, 0))
	}
	h.mu.Unlock()
	var errs []error
	for _, target := range targets {
		if tdErr := h.teardownExactOperationAndBrowser(target.op, target.agentID, target.opNB, true); tdErr != nil {
			errs = append(errs, tdErr)
		}
	}
	return errors.Join(errs...)
}

// StopSessionsForLeases stops ONLY active Open Kitchen browser sessions whose
// exact non-reusable human-takeover LeaseToken appears in leases. Matching,
// state transition, and target capture happen atomically inside ONE h.mu
// critical section so a delayed teardown can never re-lookup a reused sessionID
// and cancel a newer replacement lease.
func (h *openKitchenHub) StopSessionsForLeases(ctx context.Context, leases []uiruntime.HumanTakeoverLeaseRef) {
	if h == nil || len(leases) == 0 {
		return
	}
	tokenSet := make(map[uint64]bool, len(leases))
	for _, l := range leases {
		if l.LeaseToken != 0 {
			tokenSet[l.LeaseToken] = true
		}
	}
	if len(tokenSet) == 0 {
		return
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	now := h.now()
	var targets []openKitchenExactStopTarget
	for _, rec := range h.sessions {
		if !isActiveOpenKitchenState(rec.state) || rec.op == nil {
			continue
		}
		if tok := rec.op.humanTakeoverLeaseToken(); tok != 0 && tokenSet[tok] {
			targets = append(targets, h.markSessionStoppedLocked(rec, now))
		}
	}
	if len(targets) > 0 {
		h.broadcastLocked(h.snapshotLocked(true, 0))
	}
	h.mu.Unlock()
	for _, target := range targets {
		_ = h.teardownExactOperationAndBrowser(target.op, target.agentID, target.opNB, true)
	}
}

func (h *openKitchenHub) StopSessionsForTarget(ctx context.Context, roomID string, operationIDs []string) {
	if h == nil {
		return
	}
	roomID = strings.TrimSpace(roomID)
	opIDSet := make(map[string]bool, len(operationIDs))
	for _, id := range operationIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			opIDSet[trimmed] = true
		}
	}
	if roomID == "" && len(opIDSet) == 0 {
		return
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	now := h.now()
	var targets []openKitchenExactStopTarget
	for _, rec := range h.sessions {
		if !isActiveOpenKitchenState(rec.state) {
			continue
		}
		matched := false
		// When exact operation IDs were supplied, match ONLY leased operations
		// whose assigned humanTakeoverOpID is in that set (never aliases or
		// roomID OR-matching).
		if len(opIDSet) > 0 {
			if rec.op != nil && rec.op.humanTakeoverLeaseToken() != 0 && opIDSet[rec.op.humanTakeoverOpID()] {
				matched = true
			}
		} else if roomID != "" && strings.TrimSpace(rec.roomID) == roomID {
			matched = true
		}
		if matched {
			targets = append(targets, h.markSessionStoppedLocked(rec, now))
		}
	}
	if len(targets) > 0 {
		h.broadcastLocked(h.snapshotLocked(true, 0))
	}
	h.mu.Unlock()
	for _, target := range targets {
		_ = h.teardownExactOperationAndBrowser(target.op, target.agentID, target.opNB, true)
	}
}

func (h *openKitchenHub) teardownExactOperationAndBrowser(op *operation, agentID string, expectedNB *nativeBrowser, stoppedByUser bool) error {
	var errs []error
	opNB := expectedNB
	if op != nil {
		if stoppedByUser {
			op.openKitchenStopped.Store(true)
		}
		if op.openKitchenGate != nil {
			op.openKitchenGate.Close()
		}
		if op.cancel != nil {
			op.cancel()
		}
		// Atomically detach any pooled session under op.mu so concurrent
		// dropBrowserSession / op.close cannot race or double-release it.
		if session := op.takeAgentBrowserSession(); session != nil && h.manager != nil {
			if err := h.manager.releaseAgentBrowser(session, false); err != nil {
				op.restoreAgentBrowserSessionIfNil(session)
				errs = append(errs, err)
			}
		}
		if opNB == nil {
			opNB = op.getNativeBrowser()
		}
		if agentID == "" {
			agentID = op.spec.AgentID
		}
	}
	// Only stop manager.browsers[agentID] if it is still the EXACT nativeBrowser
	// instance belonging to the stopped operation so a newer replacement
	// operation reusing the same agentID/sessionID is never disrupted.
	if h.manager != nil && agentID != "" && opNB != nil {
		mapKey := browserInstanceMapKey(agentID, opNB.effectiveEnvID())
		h.manager.mu.Lock()
		nb := h.manager.browsers[mapKey]
		h.manager.mu.Unlock()
		if nb != nil && nb == opNB {
			if err := h.manager.stopNativeBrowserByKey(mapKey, nb); err != nil {
				errs = append(errs, err)
			}
			opNB = nil
		}
	}
	if opNB != nil {
		if err := opNB.close(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (h *openKitchenHub) teardownOperationAndBrowser(op *operation, agentID string, stoppedByUser bool) {
	var opNB *nativeBrowser
	if op != nil {
		if stoppedByUser {
			op.openKitchenStopped.Store(true)
		}
		if op.openKitchenGate != nil {
			op.openKitchenGate.Close()
		}
		if op.cancel != nil {
			op.cancel()
		}
		// Atomically detach any pooled session under op.mu so concurrent
		// dropBrowserSession / op.close cannot race or double-release it.
		if session := op.takeAgentBrowserSession(); session != nil && h.manager != nil {
			if err := h.manager.releaseAgentBrowser(session, false); err != nil {
				op.restoreAgentBrowserSessionIfNil(session)
			}
		}
		opNB = op.getNativeBrowser()
		if agentID == "" {
			agentID = op.spec.AgentID
		}
	}
	if h.manager != nil && agentID != "" {
		envID := DefaultBrowserEnvironmentID
		if op != nil {
			envID = op.getBrowserEnvID()
		} else if opNB != nil {
			envID = opNB.effectiveEnvID()
		}
		mapKey := browserInstanceMapKey(agentID, envID)
		h.manager.mu.Lock()
		nb := h.manager.browsers[mapKey]
		h.manager.mu.Unlock()
		if nb != nil {
			_ = h.manager.stopNativeBrowserByKey(mapKey, nb)
			if nb == opNB {
				opNB = nil
			}
		}
	}
	if opNB != nil {
		_ = opNB.close()
	}
}

// FinishOperation cleans up Open Kitchen tracking whenever an operation closes
// normally, times out, or cancels from TeamHub.
func (h *openKitchenHub) FinishOperation(op *operation) {
	if h == nil || op == nil {
		return
	}
	id := sessionIDForOp(op)
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	delete(h.opRegSeq, op)
	rec := h.sessions[id]
	if rec == nil || rec.op != op {
		h.mu.Unlock()
		return
	}
	now := h.now()
	if isActiveOpenKitchenState(rec.state) {
		rec.state = OpenKitchenStateStopped
		rec.stepKind = "stopped"
		if op.openKitchenStopped.Load() {
			rec.stepSummary = "Stopped by you"
		} else {
			rec.stepSummary = "Browsing finished"
		}
	}
	rec.blocker = nil
	rec.handbackInFlight = false
	rec.watching = false
	rec.watchUntil = time.Time{}
	rec.frameDataURL = ""
	rec.op = nil
	rec.updatedAt = now
	rec.endedAt = now
	snap := h.snapshotLocked(true, 0)
	h.broadcastLocked(snap)
	h.mu.Unlock()
}

func (h *openKitchenHub) findSessionLocked(sessionID string) *openKitchenSessionRecord {
	trimmed := strings.TrimSpace(sessionID)
	if trimmed != "" {
		return h.sessions[trimmed]
	}
	if h.activeSessionID != "" {
		if rec := h.sessions[h.activeSessionID]; rec != nil {
			return rec
		}
	}
	for _, rec := range h.sessions {
		if isActiveOpenKitchenState(rec.state) {
			return rec
		}
	}
	return nil
}

func isOpenKitchenReadOnlyBrowserTool(name string, args json.RawMessage) bool {
	switch name {
	case "browser_snapshot", "browser_take_screenshot", "browser_console_messages", "browser_network_requests":
		return true
	case "browser_tabs":
		if len(args) == 0 {
			return false
		}
		var params struct {
			Action string `json:"action"`
		}
		if json.Unmarshal(args, &params) == nil {
			act := strings.TrimSpace(params.Action)
			return act == "" || act == "list"
		}
		return false
	default:
		return false
	}
}

func isOpenKitchenFreshObservationBrowserTool(name string) bool {
	return name == "browser_snapshot" || name == "browser_take_screenshot"
}

func isOpenKitchenBrowserPageChangingTool(name string, args json.RawMessage) bool {
	switch name {
	case "browser_navigate", "browser_navigate_back", "browser_navigate_forward", "browser_close":
		return true
	case "browser_tabs":
		var params struct {
			Action string `json:"action"`
		}
		if json.Unmarshal(args, &params) == nil {
			act := strings.TrimSpace(params.Action)
			return act != "" && act != "list"
		}
		return true
	default:
		return false
	}
}

type browserHumanTakeoverRevKey struct{}

func withBrowserHumanTakeoverRev(ctx context.Context, rev uint64) context.Context {
	return context.WithValue(ctx, browserHumanTakeoverRevKey{}, rev)
}

func browserHumanTakeoverRevFromContext(ctx context.Context) (uint64, bool) {
	if ctx == nil {
		return 0, false
	}
	rev, ok := ctx.Value(browserHumanTakeoverRevKey{}).(uint64)
	return rev, ok
}

func (op *operation) browserObservationTargetKey() string {
	if op == nil {
		return uiruntime.BrowserTargetKey("default", 0)
	}
	return uiruntime.BrowserTargetKey(sessionIDForOp(op), op.browserPageGen.Load())
}

func isOpenKitchenMutatingBrowserTool(name string) bool {
	return !isOpenKitchenReadOnlyBrowserTool(name, nil)
}

func isFlightModeDisallowedBrowserTool(name string) bool {
	switch name {
	case "browser_evaluate", "browser_run_code", "browser_navigate_back", "browser_navigate_forward":
		return true
	default:
		return false
	}
}

func (op *operation) recordBrowserAirgapBlock(target string) error {
	scope := networkactivity.Scope{
		Owner: op.spec.OwnerActorID,
		Room:  op.spec.ScopeID,
		Turn:  op.spec.ExecutionRunRef,
	}
	airgap.RecordBlocked(&networkactivity.Device, scope, networkactivity.SourceBrowser, "url", target)
	if op.manager != nil && op.manager.openKitchen != nil {
		op.manager.openKitchen.RecordAirgapBlocked(op, target)
	}
	return ErrBrowserAirgapBlocked
}

// checkBrowserAirgap enforces Flight Mode (Air-Gapped Mode) before any
// external website access in the local browser executor.
func (op *operation) checkBrowserAirgap(name string, args json.RawMessage) error {
	if !airgap.Enabled() {
		return nil
	}
	if isFlightModeDisallowedBrowserTool(name) {
		target := op.getLastBrowserURL()
		if target == "" {
			target = name
		}
		return op.recordBrowserAirgapBlock(target)
	}
	targetURL := requestedNavigateURL(name, args)
	if targetURL == "" && name == "browser_tabs" {
		var params struct {
			URL string `json:"url"`
		}
		if json.Unmarshal(args, &params) == nil {
			targetURL = strings.TrimSpace(params.URL)
		}
	}
	if targetURL == "" {
		targetURL = op.getLastBrowserURL()
	}
	return op.checkBrowserAirgapTarget(targetURL, name)
}

// checkBrowserAirgapTarget enforces Flight Mode against a resolved or live page URL.
func (op *operation) checkBrowserAirgapTarget(targetURL, fallbackTarget string) error {
	if !airgap.Enabled() {
		return nil
	}
	trimmed := strings.TrimSpace(targetURL)
	if trimmed == "" {
		return op.recordBrowserAirgapBlock(fallbackTarget)
	}
	if !isLoopbackOrLocalBrowserURL(trimmed) {
		return op.recordBrowserAirgapBlock(trimmed)
	}
	if !strings.EqualFold(trimmed, "about:blank") {
		if err := airgap.CheckURL(trimmed); err != nil {
			return op.recordBrowserAirgapBlock(trimmed)
		}
	}
	return nil
}

// runOpenKitchenBrowserCall wraps nativeBrowserCall with Flight Mode guard,
// low-overhead throttled frame updates, Network Activity tracking, site-session
// indexing, and automatic Take Over pause/resume without ever holding browser
// locks or action-journal receipts while waiting on the user.
func (op *operation) runOpenKitchenBrowserCall(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
	if op.openKitchenStopped.Load() {
		return nil, ErrOpenKitchenStopped
	}
	var ht *uiruntime.HumanTakeoverController
	var htOpID string
	var htLeaseToken uint64
	var preCallHTRev uint64
	readOnly := isOpenKitchenReadOnlyBrowserTool(name, args)
	if op.manager != nil && op.manager.humanTakeover != nil {
		ht = op.manager.humanTakeover
		htOpID = op.ensureHumanTakeoverActive()
		htLeaseToken = op.humanTakeoverLeaseToken()
	}
	hub := (*openKitchenHub)(nil)
	if op.manager != nil {
		hub = op.manager.openKitchen
	}
	var (
		stepHandle openKitchenStepHandle
		targetKey  string
	)
	// Unified pause + preflight + atomic step-registration loop: re-check BOTH
	// humanTakeover (including pending monitor startup behind a draining
	// Stop()) and openKitchenGate, then atomically register the step under
	// hub.mu ONLY while the gate remains open so an in-flight call can never
	// overwrite an in-flight ResumeTakeover's "resuming" state or dispatch
	// while the gate is paused.
	for {
		for {
			if op.openKitchenStopped.Load() {
				return nil, ErrOpenKitchenStopped
			}
			if ht != nil {
				if ht.IsStoppedForLease(htLeaseToken, htOpID) {
					if op.openKitchenStopped.Load() {
						return nil, ErrOpenKitchenStopped
					}
					return nil, uiruntime.ErrHumanKeptControl
				}
				if ht.IsPausedForLease(htLeaseToken, htOpID) || ht.IsMonitorPendingStart() {
					if _, waitErr := ht.WaitIfPausedForLease(ctx, htLeaseToken, htOpID); waitErr != nil {
						if op.openKitchenStopped.Load() {
							return nil, ErrOpenKitchenStopped
						}
						return nil, waitErr
					}
					continue
				}
			}
			if op.openKitchenGate != nil && op.openKitchenGate.IsPaused() {
				if _, _, waitErr := op.openKitchenGate.Wait(ctx); waitErr != nil {
					if op.openKitchenStopped.Load() {
						return nil, ErrOpenKitchenStopped
					}
					return nil, waitErr
				}
				continue
			}
			break
		}
		targetKey = op.browserObservationTargetKey()
		if ht != nil {
			if ht.IsStoppedForLease(htLeaseToken, htOpID) {
				return nil, uiruntime.ErrHumanKeptControl
			}
			if !readOnly {
				if needsFresh, _ := ht.RequiresFreshObservationForLease(htLeaseToken, htOpID, targetKey); needsFresh {
					return nil, codedErrorf("COMPUTER_STALE_SNAPSHOT", "paused for human input; capture a fresh page snapshot before acting: %w", errNotSent)
				}
			}
			preCallHTRev = ht.LeaseRevision(htLeaseToken, htOpID)
			ctx = withBrowserHumanTakeoverRev(ctx, preCallHTRev)
		}
		if err := op.prepareBrowserEnvBeforeStep(ctx, name, args); err != nil {
			return nil, err
		}
		if err := op.checkBrowserAirgap(name, args); err != nil {
			return nil, err
		}
		if name == "browser_take_screenshot" && op.isVaultScreenshotSuppressed() {
			return nil, ErrVaultScreenshotBlocked
		}
		if op.manager != nil && !op.manager.HasManagedBrowserTools() {
			if hub != nil {
				hub.RecordPackRequired(op)
			}
			return nil, ErrManagedBrowserToolsNotInstalled
		}
		if hub != nil {
			var mustWait bool
			stepHandle, mustWait = hub.TryRecordStepStart(op, name, args)
			if mustWait {
				continue
			}
		}
		break
	}

	prevPageURL, _ := op.pages.current()
	var (
		result json.RawMessage
		err    error
	)
	if name == vaultFillToolName {
		result, err = op.vaultFillCall(ctx, args)
	} else {
		result, err = op.nativeBrowserCallWithVaultPlaceholders(ctx, name, args)
	}
	if err != nil {
		if op.openKitchenStopped.Load() {
			return nil, ErrOpenKitchenStopped
		}
		if errors.Is(err, ErrManagedBrowserToolsNotInstalled) && hub != nil {
			hub.RecordPackRequiredForHandle(stepHandle)
		}
		return result, err
	}

	text, frameURLs, isErr := extractToolResultTextAndFrames(result)
	if ht != nil && !isErr {
		if isOpenKitchenFreshObservationBrowserTool(name) {
			if uiruntime.IsValidFreshObservationResult(result) {
				ht.RecordFreshObservationForLease(htLeaseToken, htOpID, targetKey, preCallHTRev)
			}
		} else {
			nextPageURL, _ := op.pages.current()
			pageNavigated := nextPageURL != "" && nextPageURL != prevPageURL
			if isOpenKitchenBrowserPageChangingTool(name, args) || pageNavigated {
				op.browserPageGen.Add(1)
				ht.InvalidateFreshObservationForLease(htLeaseToken, htOpID, "browser:")
			}
		}
	}
	var observedURL, pageTitle string
	if isPageStateBrowserTool(name) {
		if pageSection := extractStructuredPageSection(text); pageSection != "" {
			observedURL, pageTitle = extractPageURLAndTitle(pageSection)
		}
	}
	navURL := requestedNavigateURL(name, args)
	effectiveURL := observedURL
	if effectiveURL == "" {
		effectiveURL = navURL
	}
	if effectiveURL == "" {
		effectiveURL = op.getLastBrowserURL()
	}

	// Record privacy-safe host-only network activity & isolated profile site metadata.
	if !isErr && effectiveURL != "" {
		if navURL != "" || name == "browser_navigate" || name == "browser_navigate_back" || name == "browser_tabs" {
			networkactivity.RecordBrowserNavigation(
				networkactivity.Scope{
					Owner: op.spec.OwnerActorID,
					Room:  op.spec.ScopeID,
					Turn:  op.spec.ExecutionRunRef,
				},
				effectiveURL,
				"complete",
			)
		}
		if op.getUserChrome() == nil && op.manager != nil {
			if envID := op.getBrowserEnvID(); envID == DefaultBrowserEnvironmentID {
				op.manager.recordOpenKitchenVisitedSite(effectiveURL)
			} else {
				op.manager.recordOpenKitchenVisitedSiteForEnv(envID, effectiveURL)
			}
		}
	}

	forceFrame := name == "browser_navigate" || name == "browser_click" || name == "browser_mouse_click_xy" || name == "browser_type" || name == "browser_fill_form"
	if hub != nil {
		hub.RecordStepResultForHandle(ctx, stepHandle, name, effectiveURL, pageTitle, forceFrame)
	}

	// Automatic deterministic blocker detection (login, QR, Passkey/SSO, 2FA, CAPTCHA).
	if !isErr && !op.live && hub != nil {
		if blocker := DetectOpenKitchenBlocker(effectiveURL, text, frameURLs); blocker != nil {
			entered, autoPaused, gateRevBefore, takeoverCountBefore := hub.EnterNeedsTakeoverForHandle(ctx, stepHandle, blocker, hub.shouldAutoPause())
			if entered {
				result = attachOpenKitchenBlockerMeta(result, blocker, false)
			}
			if entered && autoPaused && op.openKitchenGate != nil {
				post := hub.inspectBlockerPostState(stepHandle, takeoverCountBefore, gateRevBefore)
				if !post.stepValid {
					// A newer step (or replacement/stop) superseded this step while
					// the blocker frame was capturing; exit without touching the
					// current session state or pause gate.
					return result, nil
				}
				// Only skip waiting when this blocker's hand-back completed AND
				// the gate is not currently re-paused by a subsequent takeover.
				resumed := post.takeoverCompleted && !post.gatePaused && post.state != OpenKitchenStateUserTakingOver
				if !resumed {
					_, waitedResumed, waitErr := op.openKitchenGate.Wait(ctx)
					if waitErr != nil {
						if op.openKitchenStopped.Load() {
							return nil, ErrOpenKitchenStopped
						}
						return nil, waitErr
					}
					resumed = waitedResumed
				}
				if op.openKitchenStopped.Load() {
					return nil, ErrOpenKitchenStopped
				}
				post = hub.inspectBlockerPostState(stepHandle, takeoverCountBefore, gateRevBefore)
				if !post.stepValid || post.gatePaused || post.state == OpenKitchenStateUserTakingOver {
					return result, nil
				}
				if resumed {
					// Capture fresh post-takeover page snapshot so the assistant
					// continues seamlessly from the newly signed-in/verified page.
					if fresh, snapErr := op.nativeBrowserCall(ctx, "browser_snapshot", json.RawMessage(`{}`)); snapErr == nil {
						freshText, _, _ := extractToolResultTextAndFrames(fresh)
						freshURL, freshTitle := extractPageURLAndTitle(freshText)
						if freshURL != "" && op.getUserChrome() == nil && op.manager != nil {
							if envID := op.getBrowserEnvID(); envID == DefaultBrowserEnvironmentID {
								op.manager.recordOpenKitchenVisitedSite(freshURL)
							} else {
								op.manager.recordOpenKitchenVisitedSiteForEnv(envID, freshURL)
							}
						}
						hub.RecordStepResultForHandle(ctx, stepHandle, "browser_snapshot", freshURL, freshTitle, true)
						hub.markBrowsingAfterResumeForHandle(stepHandle)
						return attachOpenKitchenBlockerMeta(fresh, blocker, true), nil
					}
					hub.markBrowsingAfterResumeForHandle(stepHandle)
					return attachOpenKitchenBlockerMeta(result, blocker, true), nil
				}
			}
		}
	}

	return result, nil
}

func (h *openKitchenHub) markBrowsingAfterResume(op *operation) {
	if h == nil || op == nil {
		return
	}
	h.mu.Lock()
	if rec := h.lookupOwnedActiveSessionLocked(op); rec != nil &&
		rec.state == OpenKitchenStateResuming &&
		!rec.handbackInFlight &&
		(op.openKitchenGate == nil || !op.openKitchenGate.IsPaused()) {
		rec.state = OpenKitchenStateBrowsing
		rec.blocker = nil
		rec.stepKind = "inspect"
		rec.stepSummary = "Continuing after your hand-back"
		rec.updatedAt = h.now()
		h.broadcastLocked(h.snapshotLocked(true, 0))
	}
	h.mu.Unlock()
}

func (h *openKitchenHub) markBrowsingAfterResumeForHandle(handle openKitchenStepHandle) {
	if h == nil || handle.rec == nil || handle.op == nil {
		return
	}
	h.mu.Lock()
	if h.verifyStepHandleLocked(handle) &&
		handle.rec.state == OpenKitchenStateResuming &&
		!handle.rec.handbackInFlight &&
		(handle.op.openKitchenGate == nil || !handle.op.openKitchenGate.IsPaused()) {
		rec := handle.rec
		rec.state = OpenKitchenStateBrowsing
		rec.blocker = nil
		rec.stepKind = "inspect"
		rec.stepSummary = "Continuing after your hand-back"
		rec.updatedAt = h.now()
		h.broadcastLocked(h.snapshotLocked(true, 0))
	}
	h.mu.Unlock()
}

func attachOpenKitchenBlockerMeta(result json.RawMessage, blocker *OpenKitchenBlocker, completed bool) json.RawMessage {
	if blocker == nil || len(result) == 0 {
		return result
	}
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["open_kitchen_takeover"] = map[string]any{
		"completed":   completed,
		"kind":        blocker.Kind,
		"domain":      blocker.Domain,
		"display_url": blocker.DisplayURL,
		"reason_code": blocker.ReasonCode,
	}
	reply["_meta"] = meta
	if completed {
		content, _ := reply["content"].([]any)
		notice := fmt.Sprintf("OPEN_KITCHEN_TAKEOVER_COMPLETED: the user completed the %s step on %s and handed control back. Continue seamlessly from this updated page state.", blocker.Kind, blocker.Domain)
		reply["content"] = append(content, map[string]any{"type": "text", "text": notice})
	}
	encoded, err := json.Marshal(reply)
	if err != nil {
		return result
	}
	return encoded
}
