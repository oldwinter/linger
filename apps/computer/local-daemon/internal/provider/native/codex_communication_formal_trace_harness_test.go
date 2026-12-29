//go:build formal_trace

package native

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

const (
	formalTraceWriteText = "Explicit verified public answer"
	formalTraceThreadID  = "thread-formal"
	formalTraceTurnID    = "turn-formal"
)

type formalTraceStep struct {
	Action                      string `json:"action"`
	StepAction                  string `json:"stepAction,omitempty"`
	Committed                   *bool  `json:"committed,omitempty"`
	HTTPState                   string `json:"httpState,omitempty"`
	ReviewMode                  string `json:"reviewMode"`
	GateLive                    bool   `json:"gateLive"`
	StreamCancelled             bool   `json:"streamCancelled"`
	GrantState                  string `json:"grantState"`
	RenewCount                  int    `json:"renewCount"`
	SlotDigest                  string `json:"slotDigest"`
	RunToolDenied               bool   `json:"runToolDenied"`
	RunWriteUncertain           bool   `json:"runWriteUncertain"`
	CallCount                   int    `json:"callCount"`
	CallPhase                   string `json:"callPhase"`
	CallAction                  string `json:"callAction"`
	HTTPWritePosts              int    `json:"httpWritePosts"`
	HTTPReceiptPosts            int    `json:"httpReceiptPosts"`
	ReviewCount                 int    `json:"reviewCount"`
	CallWritePosts              int    `json:"callWritePosts"`
	CallReceiptPosts            int    `json:"callReceiptPosts"`
	LastResult                  string `json:"lastResult"`
	LastResultAction            string `json:"lastResultAction"`
	WriteAfterDenied            bool   `json:"writeAfterDenied"`
	ReviewAfterDenied           bool   `json:"reviewAfterDenied"`
	WriteOrReviewAfterUncertain bool   `json:"writeOrReviewAfterUncertain"`
	WriteWithBadGateOrGrant     bool   `json:"writeWithBadGateOrGrant"`
	NeedsApprovalPoisoned       bool   `json:"needsApprovalPoisoned"`
}

type callPlan struct {
	tool, arguments, stepAction string
	invalid, reviewTimeout      bool
	reviewVerdict               permission.Decision
	reviewHold                  func(*formalTraceHarness)
	wMode, rMode, sMode         string
	wCommit                     bool
	inFlight, receiptFn         func(*formalTraceHarness)
}

type formalMockRequester struct {
	count, forgets atomic.Int32
	entered        chan func(json.RawMessage) error
}

func (r *formalMockRequester) Request(_ string, _ map[string]any, respond func(json.RawMessage) error) error {
	r.count.Add(1)
	r.entered <- respond
	return nil
}

func (r *formalMockRequester) Forget(_ string) { r.forgets.Add(1) }

type formalHTTPArrival struct {
	kind          string
	unblock, done chan struct{}
}

type formalTraceHarness struct {
	t                        *testing.T
	reviewMode, grantState   string
	standard                 bool
	tokenTTL                 time.Duration
	expiresAt                time.Time
	hub                      *httptest.Server
	client                   *runcommunication.Client
	tokenReq                 clicredential.RunTokenRequest
	proc                     *codexProcess
	op                       *codexOperation
	requester                *formalMockRequester
	srvMu                    sync.Mutex
	slotDigest, expectedHex  string
	httpWrites, httpReceipts atomic.Int32
	httpArrived              chan formalHTTPArrival
	activePlan               callPlan
	renewCount, callCount    int
	callPhase, callAction    string
	callWrites, callReceipts int
	lastResult, lastAction   string
	runWriteUncertain        bool
	writeAfterDenied         bool
	reviewAfterDenied        bool
	writeOrReviewAfterUncert bool
	writeWithBadGateOrGrant  bool
	needsApprovalPoisoned    bool
	steps                    []formalTraceStep
	nextCallSeq              int
}

func newFormalTraceHarness(t *testing.T, reviewMode string, reviewTimeout, tokenTTL time.Duration) *formalTraceHarness {
	t.Helper()
	rawWrite, err := json.Marshal(runcommunication.Request{Action: "reply", Text: formalTraceWriteText})
	if err != nil {
		t.Fatalf("marshal write fixture: %v", err)
	}
	sum := sha256.Sum256(rawWrite)
	h := &formalTraceHarness{
		t: t, reviewMode: reviewMode, standard: reviewMode == "standard", tokenTTL: tokenTTL,
		slotDigest: "none", expectedHex: hex.EncodeToString(sum[:]), httpArrived: make(chan formalHTTPArrival, 4),
		grantState: "valid", callPhase: "idle", callAction: "none", lastResult: "none", lastAction: "none",
	}
	h.hub = httptest.NewServer(http.HandlerFunc(h.handleTeamHub))
	t.Cleanup(h.hub.Close)
	h.tokenReq = clicredential.RunTokenRequest{
		TenantID: "tenant-formal", AgentID: "agent-formal", RunID: "run-formal",
		ContextKind: "room", ContextID: "room-formal", PolicyMode: "default",
	}
	issued := h.validToken()
	h.expiresAt = issued.ExpiresAt
	h.client = runcommunication.New(h.tokenReq, issued)
	if h.client == nil {
		t.Fatal("failed to build runcommunication.Client")
	}
	spec := RunSpec{Communication: h.client}
	if reviewMode == "reviewed" {
		h.requester = &formalMockRequester{entered: make(chan func(json.RawMessage) error, 4)}
		if reviewTimeout <= 0 {
			reviewTimeout = 5 * time.Second
		}
		spec.PermissionReviewer = &permission.Reviewer{
			Requester: h.requester, Timeout: reviewTimeout,
			Environment: permission.Environment{RuntimeVersion: "0.179.0"},
		}
		spec.CodexPermissionHook = &permission.CodexHook{ReviewPermissions: true}
	} else {
		spec.CodexVersion = "0.179.0"
		spec.CodexPermissionHook = &permission.CodexHook{StopHook: true}
	}
	h.proc = &codexProcess{threadID: formalTraceThreadID}
	h.op = newCodexOperation(h.proc, Profile{}, spec, "", 1, false, true, slog.New(slog.DiscardHandler))
	h.op.startStream(t.Context())
	h.op.gateArmed = true
	h.proc.op = h.op
	if !h.op.admit("turn/started", formalTraceTurnID, "") {
		t.Fatal("failed to admit turn/started")
	}
	n := &codexNotification{}
	n.Turn.ID = formalTraceTurnID
	h.op.turnStarted(n)
	t.Cleanup(func() { h.op.cancelStream(nil); h.op.closeStream() })
	return h
}

func (h *formalTraceHarness) validToken() clicredential.IssuedRunToken {
	ttl := h.tokenTTL
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	return clicredential.IssuedRunToken{
		AccessToken: "th_run_synthetic.formaltrace", CommunicationGrant: "grant-formal-synthetic",
		CommunicationStandard: h.standard, RunID: h.tokenReq.RunID, ContextKind: h.tokenReq.ContextKind,
		ContextID: h.tokenReq.ContextID, PolicyMode: h.tokenReq.PolicyMode, ExpiresAt: time.Now().Add(ttl),
		Profile: clicredential.Profile{TenantID: h.tokenReq.TenantID, AgentID: h.tokenReq.AgentID, URL: h.hub.URL},
	}
}

func (h *formalTraceHarness) handleTeamHub(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.URL.Path != "/api/agent/v1/run-communication" ||
		r.Header.Get("X-TeamHub-Run-Grant") != "grant-formal-synthetic" ||
		r.Header.Get("X-TeamHub-Expected-Tenant-Id") != h.tokenReq.TenantID ||
		r.Header.Get("X-TeamHub-Expected-Agent-Id") != h.tokenReq.AgentID {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	var req runcommunication.Request
	if json.NewDecoder(r.Body).Decode(&req) != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	kind := "write"
	if req.Action == "status" {
		h.httpReceipts.Add(1)
		if req.Digest != "" {
			kind = "receipt"
		} else {
			kind = "status"
		}
	} else {
		h.httpWrites.Add(1)
	}
	unblock, done := make(chan struct{}), make(chan struct{})
	defer close(done)
	h.httpArrived <- formalHTTPArrival{kind: kind, unblock: unblock, done: done}
	select {
	case <-unblock:
	case <-r.Context().Done():
		return
	}
	h.srvMu.Lock()
	defer h.srvMu.Unlock()
	p := h.activePlan
	switch kind {
	case "write":
		switch p.wMode {
		case "confirmed":
			if h.slotDigest == "other" {
				w.WriteHeader(http.StatusConflict)
				return
			}
			h.slotDigest = "d1"
			_, _ = io.WriteString(w, `{"state":"confirmed"}`)
		case "denied":
			w.WriteHeader(http.StatusForbidden)
		case "conflict":
			w.WriteHeader(http.StatusConflict)
		case "503", "307", "truncated", "badstate":
			if p.wCommit && h.slotDigest != "other" {
				h.slotDigest = "d1"
			}
			switch p.wMode {
			case "503":
				w.WriteHeader(http.StatusServiceUnavailable)
			case "307":
				w.Header().Set("Location", "/redirect-ignored")
				w.WriteHeader(http.StatusTemporaryRedirect)
			case "truncated":
				_, _ = io.WriteString(w, "{")
			case "badstate":
				_, _ = io.WriteString(w, `{"state":"ok"}`)
			}
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	case "receipt":
		switch p.rMode {
		case "503":
			w.WriteHeader(http.StatusServiceUnavailable)
		case "403":
			w.WriteHeader(http.StatusForbidden)
		default:
			if h.slotDigest == "d1" && req.Digest == h.expectedHex {
				_, _ = io.WriteString(w, `{"state":"confirmed"}`)
			} else {
				_, _ = io.WriteString(w, `{"state":"unknown"}`)
			}
		}
	case "status":
		switch p.sMode {
		case "denied":
			w.WriteHeader(http.StatusForbidden)
		case "conflict":
			w.WriteHeader(http.StatusConflict)
		case "unknown":
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			if h.slotDigest != "none" {
				_, _ = io.WriteString(w, `{"state":"confirmed"}`)
			} else {
				_, _ = io.WriteString(w, `{"state":"unknown"}`)
			}
		}
	}
}

func (h *formalTraceHarness) probeCall() codexRunCall {
	return codexRunCall{CallID: "probe", ThreadID: formalTraceThreadID, TurnID: formalTraceTurnID, Tool: "teamhub_run_reply"}
}

func (h *formalTraceHarness) syncUncertainIdle() {
	h.op.runToolMu.Lock()
	h.runWriteUncertain = h.op.runWriteUncertain
	h.op.runToolMu.Unlock()
}

func (h *formalTraceHarness) slot() string {
	h.srvMu.Lock()
	defer h.srvMu.Unlock()
	return h.slotDigest
}

func (h *formalTraceHarness) reviews() int {
	if h.requester == nil {
		return 0
	}
	return int(h.requester.count.Load())
}

func (h *formalTraceHarness) record(action, stepAction string, committed *bool, httpState string) {
	if h.callPhase == "idle" {
		h.syncUncertainIdle()
	}
	h.steps = append(h.steps, formalTraceStep{
		Action: action, StepAction: stepAction, Committed: committed, HTTPState: httpState,
		ReviewMode: h.reviewMode, GateLive: h.op.liveRunCall(h.probeCall()),
		StreamCancelled: h.op.streamCtx.Err() != nil, GrantState: h.grantState, RenewCount: h.renewCount,
		SlotDigest: h.slot(), RunToolDenied: h.op.runToolDenied.Load(), RunWriteUncertain: h.runWriteUncertain,
		CallCount: h.callCount, CallPhase: h.callPhase, CallAction: h.callAction,
		HTTPWritePosts: int(h.httpWrites.Load()), HTTPReceiptPosts: int(h.httpReceipts.Load()),
		ReviewCount: h.reviews(), CallWritePosts: h.callWrites, CallReceiptPosts: h.callReceipts,
		LastResult: h.lastResult, LastResultAction: h.lastAction,
		WriteAfterDenied: h.writeAfterDenied, ReviewAfterDenied: h.reviewAfterDenied,
		WriteOrReviewAfterUncertain: h.writeOrReviewAfterUncert,
		WriteWithBadGateOrGrant:     h.writeWithBadGateOrGrant,
		NeedsApprovalPoisoned:       h.needsApprovalPoisoned,
	})
}

func (h *formalTraceHarness) gateClose() {
	if !h.op.liveRunCall(h.probeCall()) {
		return
	}
	h.op.admit("turn/completed", formalTraceTurnID, "")
	n := &codexNotification{}
	n.Turn.ID, n.Turn.Status = formalTraceTurnID, "completed"
	h.op.turnFinished(n)
	h.record("GateClose", "", nil, "")
}

func (h *formalTraceHarness) streamCancel() {
	if h.op.streamCtx.Err() != nil {
		return
	}
	h.op.cancelStream(nil)
	h.record("StreamCancel", "", nil, "")
}

func (h *formalTraceHarness) cliDecline() {
	if h.op.runToolDenied.Load() {
		return
	}
	h.op.item("item/completed", &codexItem{
		ID: fmt.Sprintf("cli-%d", len(h.steps)), Type: "commandExecution", Status: "declined",
		Command: json.RawMessage(`"teamhub message send --content declined"`),
	})
	h.record("CliDeclineLatch", "", nil, "")
}

func (h *formalTraceHarness) grantExpire() {
	if h.grantState != "valid" {
		return
	}
	if wait := time.Until(h.expiresAt.Add(5 * time.Millisecond)); wait > 0 {
		time.Sleep(wait)
	}
	h.grantState = "expired"
	h.record("GrantExpire", "", nil, "")
}

func (h *formalTraceHarness) renewFail(kind int) {
	if h.grantState == "revoked" {
		return
	}
	bad := h.validToken()
	switch kind % 4 {
	case 0:
		bad.CommunicationGrant = ""
	case 1:
		bad.ExternalNonOwner = true
	case 2:
		bad.CommunicationStandard = !h.standard
	default:
		bad.PolicyMode = "read_only_sweep"
	}
	if h.client.Renew(bad) {
		h.t.Fatal("expected invalid Renew to fail")
	}
	h.grantState = "revoked"
	h.record("RenewFail", "", nil, "")
}

func (h *formalTraceHarness) renewSuccess() {
	if h.grantState == "valid" {
		return
	}
	fresh := h.validToken()
	if !h.client.Renew(fresh) {
		h.t.Fatal("expected valid Renew to succeed")
	}
	h.expiresAt, h.grantState = fresh.ExpiresAt, "valid"
	h.renewCount++
	h.record("RenewSuccess", "", nil, "")
}

func (h *formalTraceHarness) competingCommit() {
	h.srvMu.Lock()
	if h.slotDigest != "none" {
		h.srvMu.Unlock()
		return
	}
	h.slotDigest = "other"
	h.srvMu.Unlock()
	h.record("CompetingSlotCommit", "", nil, "")
}

func (h *formalTraceHarness) lateCommit() {
	h.srvMu.Lock()
	if h.httpWrites.Load() == 0 || h.slotDigest != "none" {
		h.srvMu.Unlock()
		return
	}
	h.slotDigest = "d1"
	h.srvMu.Unlock()
	h.record("LateWriteCommit", "", nil, "")
}

func (h *formalTraceHarness) observeWriteDispatch(live, streamCanceled, denied, uncertain bool, grant string) {
	if denied {
		h.writeAfterDenied = true
	}
	if uncertain {
		h.writeOrReviewAfterUncert = true
	}
	if !live || streamCanceled || grant != "valid" {
		h.writeWithBadGateOrGrant = true
	}
}
