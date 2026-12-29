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
	formalTraceTextD1   = "Explicit verified public answer alpha"
	formalTraceTextD2   = "Explicit verified public answer beta"
	formalTraceThreadID = "thread-formal"
	formalTraceTurnID   = "turn-formal"
	formalChanTimeout   = 60 * time.Second
)

type formalTraceStep struct {
	Action               string `json:"action"`
	StepAction           string `json:"stepAction,omitempty"`
	Digest               string `json:"digest,omitempty"`
	Committed            *bool  `json:"committed,omitempty"`
	HTTPState            string `json:"httpState,omitempty"`
	ReviewMode           string `json:"reviewMode"`
	GateLive             bool   `json:"gateLive"`
	StreamCancelled      bool   `json:"streamCancelled"`
	CallCtxCancelled     bool   `json:"callCtxCancelled"`
	GrantState           string `json:"grantState"`
	SnapGrant            string `json:"snapGrant"`
	RenewCount           int    `json:"renewCount"`
	SlotDigest           string `json:"slotDigest"`
	InflightWriteDigest  string `json:"inflightWriteDigest"`
	RunToolDenied        bool   `json:"runToolDenied"`
	RunWriteUncertain    bool   `json:"runWriteUncertain"`
	UnrelatedDeclineSeen bool   `json:"unrelatedDeclineSeen"`
	CallCount            int    `json:"callCount"`
	CallPhase            string `json:"callPhase"`
	CallAction           string `json:"callAction"`
	CallDigest           string `json:"callDigest"`
	HTTPWritePosts       int    `json:"httpWritePosts"`
	HTTPReceiptPosts     int    `json:"httpReceiptPosts"`
	ReviewCount          int    `json:"reviewCount"`
	WritesAtCallStart    int    `json:"writesAtCallStart"`
	ReceiptsAtCallStart  int    `json:"receiptsAtCallStart"`
	LastResult           string `json:"lastResult"`
	LastResultAction     string `json:"lastResultAction"`
	LastWriteDigest      string `json:"lastWriteDigest"`
}

type callPlan struct {
	tool, arguments      string
	reviewVerdict        permission.Decision
	reviewHold           func(*formalTraceHarness)
	wMode, rMode, sMode  string
	wCommit              bool
	inFlight, receiptFn  func(*formalTraceHarness)
	overflowQueueOnAdmit bool
}

type formalReviewEntry struct {
	id      string
	payload map[string]any
	respond func(json.RawMessage) error
}

type formalMockRequester struct {
	count     atomic.Int32
	entered   chan formalReviewEntry
	forgotten chan string
}

func (r *formalMockRequester) Request(id string, payload map[string]any, respond func(json.RawMessage) error) error {
	r.count.Add(1)
	sendWithin(r.entered, formalReviewEntry{id: id, payload: payload, respond: respond}, formalChanTimeout)
	return nil
}

func (r *formalMockRequester) Forget(id string) {
	sendWithin(r.forgotten, id, formalChanTimeout)
}

type observedHTTP struct {
	kind           string // "write", "receipt", "status"
	reqAction      string // "reply", "progress", "decision", "status"
	reqReceipt     string // target action for "status"/"receipt"
	reqDigestLabel string // "d1", "d2", or "none"
	reqDigestHex   string
	statusCode     int
	respState      string // "confirmed", "unknown", "ok", "truncated", or ""
	committed      bool
	slotBefore     string
	slotAfter      string
}

type issuedGrantInfo struct {
	gen       int
	bearer    string
	expiresAt time.Time
}

type formalHTTPArrival struct {
	kind           string
	reqAction      string
	reqReceipt     string
	reqDigestLabel string
	reqDigestHex   string
	reqGrantHeader string
	reqGrantGen    int
	observedAt     time.Time
	unblock        chan struct{}
	done           chan observedHTTP
}

type runtimeSnapshot struct {
	gateLive             bool
	streamCancelled      bool
	callCtxCancelled     bool
	grantState           string
	liveGrant            string
	snapGrant            string
	renewCount           int
	slotDigest           string
	inflightWriteDigest  string
	denied               bool
	uncertain            bool
	unrelatedDeclineSeen bool
	writes               int
	receipts             int
	reviews              int
}

type formalTraceHarness struct {
	t                      *testing.T
	reviewMode, grantState string
	activeSnapGrantHeader  string
	standard               bool
	useSynctest            bool
	tokenTTL               time.Duration
	expiresAt              time.Time

	hub       *httptest.Server
	hubURL    string
	client    *runcommunication.Client
	tokenReq  clicredential.RunTokenRequest
	proc      *codexProcess
	op        *codexOperation
	requester *formalMockRequester

	canonicalHexByDigest map[string]string
	digestByCanonicalHex map[string]string

	srvMu                  sync.Mutex
	grantGen               int
	liveGrant              string
	issuedGrants           map[string]issuedGrantInfo
	slotDigest             string
	slotHex                string
	inflightWriteDigest    string
	activePlan             callPlan
	httpWrites             atomic.Int32
	httpReceipts           atomic.Int32
	httpArrived            chan formalHTTPArrival
	protocolViolationErrMu sync.Mutex
	protocolViolationErr   string

	lastWriteGrantGen    int
	lastReceiptGrantGen  int
	renewCount           int
	unrelatedDeclineSeen bool
	callCount            int
	callPhase            string
	callAction           string
	callDigest           string
	writesAtCallStart    int
	receiptsAtCallStart  int
	lastResult           string
	lastResultAction     string
	lastWriteDigest      string
	runWriteUncertain    bool
	steps                []formalTraceStep
	nextCallSeq          int
}

func canonicalWriteDigestHex(text string) (string, error) {
	raw, err := json.Marshal(runcommunication.Request{Action: "reply", Text: text})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

func isHTTPDeniedStatus(code int) bool {
	switch code {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusBadRequest,
		http.StatusNotFound, http.StatusMethodNotAllowed:
		return true
	default:
		return false
	}
}

func isHTTPUncertainStatus(code int, respState string) bool {
	if isHTTPDeniedStatus(code) || code == http.StatusConflict {
		return false
	}
	if code == http.StatusOK {
		return respState != "confirmed"
	}
	return true
}

func sendWithin[T any](ch chan<- T, v T, timeout time.Duration) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case ch <- v:
		return true
	case <-timer.C:
		return false
	}
}

func recvWithin[T any](t *testing.T, ch <-chan T, label string) T {
	t.Helper()
	timer := time.NewTimer(formalChanTimeout)
	defer timer.Stop()
	select {
	case v := <-ch:
		return v
	case <-timer.C:
		t.Fatalf("timed out waiting for %s after %s", label, formalChanTimeout)
		var zero T
		return zero
	}
}

func newFormalTraceHarness(t *testing.T, reviewMode string, reviewTimeout, tokenTTL time.Duration) *formalTraceHarness {
	t.Helper()
	return newFormalTraceHarnessOpts(t, reviewMode, reviewTimeout, tokenTTL, true, false)
}

func newFormalTraceHarnessSynctest(t *testing.T, reviewMode string, reviewTimeout, tokenTTL time.Duration) *formalTraceHarness {
	t.Helper()
	return newFormalTraceHarnessOpts(t, reviewMode, reviewTimeout, tokenTTL, false, true)
}

func newFormalTraceHarnessOpts(t *testing.T, reviewMode string, reviewTimeout, tokenTTL time.Duration, withHTTP, useSynctest bool) *formalTraceHarness {
	t.Helper()
	hexD1, err := canonicalWriteDigestHex(formalTraceTextD1)
	if err != nil {
		t.Fatalf("hash d1: %v", err)
	}
	hexD2, err := canonicalWriteDigestHex(formalTraceTextD2)
	if err != nil {
		t.Fatalf("hash d2: %v", err)
	}
	if hexD1 == hexD2 {
		t.Fatal("d1 and d2 digests must be distinct")
	}

	h := &formalTraceHarness{
		t:           t,
		reviewMode:  reviewMode,
		standard:    reviewMode == "standard",
		useSynctest: useSynctest,
		tokenTTL:    tokenTTL,
		tokenReq: clicredential.RunTokenRequest{
			TenantID: "tenant-formal", AgentID: "agent-formal", RunID: "run-formal",
			ContextKind: "room", ContextID: "room-formal", PolicyMode: "default",
		},
		canonicalHexByDigest: map[string]string{"d1": hexD1, "d2": hexD2},
		digestByCanonicalHex: map[string]string{hexD1: "d1", hexD2: "d2"},
		issuedGrants:         map[string]issuedGrantInfo{},
		slotDigest:           "none",
		inflightWriteDigest:  "none",
		httpArrived:          make(chan formalHTTPArrival, 4),
		grantState:           "valid",
		callPhase:            "idle",
		callAction:           "none",
		callDigest:           "none",
		lastResult:           "none",
		lastResultAction:     "none",
		lastWriteDigest:      "none",
	}

	if withHTTP {
		// Build unstarted server first so tokenReq and digest tables are published
		// strictly before any HTTP handler goroutine can run.
		h.hub = httptest.NewUnstartedServer(http.HandlerFunc(h.handleTeamHub))
		h.hub.Start()
		h.hubURL = h.hub.URL
		t.Cleanup(func() {
			h.hub.Close()
			h.protocolViolationErrMu.Lock()
			msg := h.protocolViolationErr
			h.protocolViolationErrMu.Unlock()
			if msg != "" {
				t.Errorf("server protocol violation: %s", msg)
			}
		})
	} else {
		// Synctest scenarios prove zero-HTTP rejection/timeout paths with virtual time.
		h.hubURL = "http://127.0.0.1:1"
	}

	issued := h.validToken()
	h.expiresAt = issued.ExpiresAt
	h.srvMu.Lock()
	h.liveGrant = issued.CommunicationGrant
	h.srvMu.Unlock()
	h.client = runcommunication.New(h.tokenReq, issued)
	if h.client == nil {
		t.Fatal("failed to build runcommunication.Client")
	}

	spec := RunSpec{Communication: h.client}
	if reviewMode == "reviewed" {
		h.requester = &formalMockRequester{
			entered:   make(chan formalReviewEntry, 4),
			forgotten: make(chan string, 4),
		}
		if reviewTimeout <= 0 {
			reviewTimeout = 10 * time.Minute
		}
		spec.PermissionReviewer = &permission.Reviewer{
			Requester:   h.requester,
			Timeout:     reviewTimeout,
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
	h.drainNonToolEvents()
	t.Cleanup(func() { h.op.cancelStream(nil); h.op.closeStream() })
	return h
}

func (h *formalTraceHarness) drainNonToolEvents() {
	for {
		select {
		case ev := <-h.op.queue:
			if ev.event.Kind == EventToolCall || ev.event.Kind == EventToolOutput {
				return
			}
		default:
			return
		}
	}
}

func (h *formalTraceHarness) noteServerViolation(msg string) {
	h.protocolViolationErrMu.Lock()
	if h.protocolViolationErr == "" {
		h.protocolViolationErr = msg
	}
	h.protocolViolationErrMu.Unlock()
}

func (h *formalTraceHarness) validToken() clicredential.IssuedRunToken {
	ttl := h.tokenTTL
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	expiresAt := time.Now().Add(ttl)
	h.srvMu.Lock()
	h.grantGen++
	gen := h.grantGen
	grant := fmt.Sprintf("grant-formal-gen-%d", gen)
	bearer := fmt.Sprintf("th_run_synthetic.formaltrace-gen-%d", gen)
	h.issuedGrants[grant] = issuedGrantInfo{gen: gen, bearer: bearer, expiresAt: expiresAt}
	h.srvMu.Unlock()
	return clicredential.IssuedRunToken{
		AccessToken: bearer, CommunicationGrant: grant,
		CommunicationStandard: h.standard, RunID: h.tokenReq.RunID, ContextKind: h.tokenReq.ContextKind,
		ContextID: h.tokenReq.ContextID, PolicyMode: h.tokenReq.PolicyMode, ExpiresAt: expiresAt,
		Profile: clicredential.Profile{TenantID: h.tokenReq.TenantID, AgentID: h.tokenReq.AgentID, URL: h.hubURL},
	}
}

func (h *formalTraceHarness) invalidToken(kind int) clicredential.IssuedRunToken {
	ttl := h.tokenTTL
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	bad := clicredential.IssuedRunToken{
		AccessToken: "th_run_synthetic.formaltrace-invalid", CommunicationGrant: "grant-formal-invalid",
		CommunicationStandard: h.standard, RunID: h.tokenReq.RunID, ContextKind: h.tokenReq.ContextKind,
		ContextID: h.tokenReq.ContextID, PolicyMode: h.tokenReq.PolicyMode, ExpiresAt: time.Now().Add(ttl),
		Profile: clicredential.Profile{TenantID: h.tokenReq.TenantID, AgentID: h.tokenReq.AgentID, URL: h.hubURL},
	}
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
	return bad
}

func (h *formalTraceHarness) snapGrantForHeader(header, liveGrant, grantState string, now time.Time) string {
	if header == "" {
		return "none"
	}
	h.srvMu.Lock()
	info, ok := h.issuedGrants[header]
	h.srvMu.Unlock()
	if !ok {
		h.t.Fatalf("observed untracked synthetic grant header %q", header)
	}
	if !now.Before(info.expiresAt) {
		return "expired"
	}
	if grantState == "valid" && header == liveGrant {
		return "valid"
	}
	return "stale_valid"
}

func (h *formalTraceHarness) handleTeamHub(w http.ResponseWriter, r *http.Request) {
	gotGrant := r.Header.Get("X-TeamHub-Run-Grant")
	gotAuth := r.Header.Get("Authorization")
	h.srvMu.Lock()
	grantInfo, knownGrant := h.issuedGrants[gotGrant]
	h.srvMu.Unlock()
	if r.Method != http.MethodPost || r.URL.Path != "/api/agent/v1/run-communication" ||
		!knownGrant || gotAuth != "Bearer "+grantInfo.bearer ||
		r.Header.Get("X-TeamHub-Expected-Tenant-Id") != h.tokenReq.TenantID ||
		r.Header.Get("X-TeamHub-Expected-Agent-Id") != h.tokenReq.AgentID {
		h.noteServerViolation(fmt.Sprintf("unexpected HTTP headers or path (grant=%q known=%v)", gotGrant, knownGrant))
		w.WriteHeader(http.StatusForbidden)
		return
	}
	rawBody, err := io.ReadAll(r.Body)
	if err != nil {
		h.noteServerViolation("failed to read HTTP request body")
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	var req runcommunication.Request
	if json.Unmarshal(rawBody, &req) != nil {
		h.noteServerViolation("malformed JSON request body")
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	kind := "write"
	reqDigestLabel := "none"
	reqDigestHex := ""
	if req.Action == "status" {
		if req.Text != "" || len(req.Options) != 0 ||
			(req.Receipt != "reply" && req.Receipt != "progress" && req.Receipt != "decision") {
			h.noteServerViolation(fmt.Sprintf("invalid status request payload: %+v", req))
		}
		h.httpReceipts.Add(1)
		if req.Digest != "" {
			kind = "receipt"
			reqDigestHex = req.Digest
			if label, ok := h.digestByCanonicalHex[req.Digest]; ok {
				reqDigestLabel = label
			} else {
				h.noteServerViolation(fmt.Sprintf("unrecognized receipt digest %q", req.Digest))
			}
		} else {
			kind = "status"
		}
	} else {
		if req.Receipt != "" || req.Digest != "" {
			h.noteServerViolation(fmt.Sprintf("write request carried receipt/digest fields: %+v", req))
		}
		h.httpWrites.Add(1)
		canonicalRaw, mErr := json.Marshal(req)
		if mErr == nil {
			sum := sha256.Sum256(canonicalRaw)
			reqDigestHex = hex.EncodeToString(sum[:])
			if label, ok := h.digestByCanonicalHex[reqDigestHex]; ok {
				reqDigestLabel = label
			} else {
				h.noteServerViolation(fmt.Sprintf("unrecognized write digest %q", reqDigestHex))
			}
		}
	}

	unblock := make(chan struct{})
	done := make(chan observedHTTP, 1)
	if !sendWithin(h.httpArrived, formalHTTPArrival{
		kind: kind, reqAction: req.Action, reqReceipt: req.Receipt,
		reqDigestLabel: reqDigestLabel, reqDigestHex: reqDigestHex,
		reqGrantHeader: gotGrant, reqGrantGen: grantInfo.gen, observedAt: time.Now(),
		unblock: unblock, done: done,
	}, formalChanTimeout) {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}

	select {
	case <-unblock:
	case <-r.Context().Done():
		h.srvMu.Lock()
		slotNow := h.slotDigest
		h.srvMu.Unlock()
		sendWithin(done, observedHTTP{
			kind: kind, reqAction: req.Action, reqReceipt: req.Receipt,
			reqDigestLabel: reqDigestLabel, reqDigestHex: reqDigestHex,
			statusCode: 0, respState: "", committed: false, slotBefore: slotNow, slotAfter: slotNow,
		}, formalChanTimeout)
		return
	}

	h.srvMu.Lock()
	p := h.activePlan
	slotBefore := h.slotDigest
	obs := observedHTTP{
		kind: kind, reqAction: req.Action, reqReceipt: req.Receipt,
		reqDigestLabel: reqDigestLabel, reqDigestHex: reqDigestHex,
		slotBefore: slotBefore, slotAfter: slotBefore,
	}

	switch kind {
	case "write":
		switch p.wMode {
		case "confirmed":
			if h.slotDigest != "none" && h.slotDigest != reqDigestLabel {
				obs.statusCode = http.StatusConflict
				w.WriteHeader(http.StatusConflict)
			} else {
				h.slotDigest, h.slotHex = reqDigestLabel, reqDigestHex
				obs.committed, obs.statusCode, obs.respState, obs.slotAfter = true, http.StatusOK, "confirmed", h.slotDigest
				_, _ = io.WriteString(w, `{"state":"confirmed"}`)
			}
		case "denied":
			obs.statusCode = http.StatusForbidden
			w.WriteHeader(http.StatusForbidden)
		case "conflict":
			obs.statusCode = http.StatusConflict
			w.WriteHeader(http.StatusConflict)
		case "503", "307", "truncated", "badstate":
			if p.wCommit && (h.slotDigest == "none" || h.slotDigest == reqDigestLabel) {
				h.slotDigest, h.slotHex = reqDigestLabel, reqDigestHex
				obs.committed, obs.slotAfter = true, h.slotDigest
			}
			switch p.wMode {
			case "503":
				obs.statusCode = http.StatusServiceUnavailable
				w.WriteHeader(http.StatusServiceUnavailable)
			case "307":
				obs.statusCode = http.StatusTemporaryRedirect
				w.Header().Set("Location", "/redirect-ignored")
				w.WriteHeader(http.StatusTemporaryRedirect)
			case "truncated":
				obs.statusCode, obs.respState = http.StatusOK, "truncated"
				_, _ = io.WriteString(w, "{")
			case "badstate":
				obs.statusCode, obs.respState = http.StatusOK, "ok"
				_, _ = io.WriteString(w, `{"state":"ok"}`)
			}
		default:
			obs.statusCode = http.StatusInternalServerError
			w.WriteHeader(http.StatusInternalServerError)
		}
	case "receipt":
		switch p.rMode {
		case "503":
			obs.statusCode = http.StatusServiceUnavailable
			w.WriteHeader(http.StatusServiceUnavailable)
		case "403":
			obs.statusCode = http.StatusForbidden
			w.WriteHeader(http.StatusForbidden)
		default:
			obs.statusCode = http.StatusOK
			if h.slotHex != "" && req.Digest == h.slotHex {
				obs.respState = "confirmed"
				_, _ = io.WriteString(w, `{"state":"confirmed"}`)
			} else {
				obs.respState = "unknown"
				_, _ = io.WriteString(w, `{"state":"unknown"}`)
			}
		}
	case "status":
		switch p.sMode {
		case "denied":
			obs.statusCode = http.StatusForbidden
			w.WriteHeader(http.StatusForbidden)
		case "conflict":
			obs.statusCode = http.StatusConflict
			w.WriteHeader(http.StatusConflict)
		case "unknown":
			obs.statusCode = http.StatusServiceUnavailable
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			obs.statusCode = http.StatusOK
			if h.slotHex != "" {
				obs.respState = "confirmed"
				_, _ = io.WriteString(w, `{"state":"confirmed"}`)
			} else {
				obs.respState = "unknown"
				_, _ = io.WriteString(w, `{"state":"unknown"}`)
			}
		}
	}
	h.srvMu.Unlock()
	sendWithin(done, obs, formalChanTimeout)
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

func (h *formalTraceHarness) captureSnapshot() runtimeSnapshot {
	if h.callPhase == "idle" {
		h.syncUncertainIdle()
	}
	h.srvMu.Lock()
	slotDigest := h.slotDigest
	liveGrant := h.liveGrant
	h.srvMu.Unlock()
	streamCancelled := h.op.streamCtx.Err() != nil
	denied := h.op.runToolDenied.Load()
	h.op.mu.Lock()
	runToolsClosed := h.op.runToolClosed || h.op.gateClosed || h.op.terminalSeen
	h.op.mu.Unlock()
	callCtxCancelled := streamCancelled || denied || runToolsClosed
	snapGrant := h.snapGrantForHeader(h.activeSnapGrantHeader, liveGrant, h.grantState, time.Now())
	return runtimeSnapshot{
		gateLive:             h.op.liveRunCall(h.probeCall()),
		streamCancelled:      streamCancelled,
		callCtxCancelled:     callCtxCancelled,
		grantState:           h.grantState,
		liveGrant:            liveGrant,
		snapGrant:            snapGrant,
		renewCount:           h.renewCount,
		slotDigest:           slotDigest,
		inflightWriteDigest:  h.inflightWriteDigest,
		denied:               denied,
		uncertain:            h.runWriteUncertain,
		unrelatedDeclineSeen: h.unrelatedDeclineSeen,
		writes:               int(h.httpWrites.Load()),
		receipts:             int(h.httpReceipts.Load()),
		reviews:              h.reviews(),
	}
}

func (h *formalTraceHarness) recordAtSnapshot(action, stepAction, digest string, committed *bool, httpState string, snap runtimeSnapshot) {
	h.steps = append(h.steps, formalTraceStep{
		Action: action, StepAction: stepAction, Digest: digest, Committed: committed, HTTPState: httpState,
		ReviewMode: h.reviewMode, GateLive: snap.gateLive,
		StreamCancelled: snap.streamCancelled, CallCtxCancelled: snap.callCtxCancelled, GrantState: snap.grantState, SnapGrant: snap.snapGrant, RenewCount: snap.renewCount,
		SlotDigest: snap.slotDigest, InflightWriteDigest: snap.inflightWriteDigest,
		RunToolDenied: snap.denied, RunWriteUncertain: snap.uncertain,
		UnrelatedDeclineSeen: snap.unrelatedDeclineSeen,
		CallCount:            h.callCount, CallPhase: h.callPhase, CallAction: h.callAction, CallDigest: h.callDigest,
		HTTPWritePosts: snap.writes, HTTPReceiptPosts: snap.receipts,
		ReviewCount: snap.reviews, WritesAtCallStart: h.writesAtCallStart, ReceiptsAtCallStart: h.receiptsAtCallStart,
		LastResult: h.lastResult, LastResultAction: h.lastResultAction, LastWriteDigest: h.lastWriteDigest,
	})
}

func (h *formalTraceHarness) record(action, stepAction, digest string, committed *bool, httpState string) {
	h.recordAtSnapshot(action, stepAction, digest, committed, httpState, h.captureSnapshot())
}

func (h *formalTraceHarness) gateClose() {
	if !h.op.liveRunCall(h.probeCall()) {
		return
	}
	h.op.admit("turn/completed", formalTraceTurnID, "")
	n := &codexNotification{}
	n.Turn.ID, n.Turn.Status = formalTraceTurnID, "completed"
	h.op.turnFinished(n)
	h.record("GateClose", "", "", nil, "")
}

func (h *formalTraceHarness) transportDeadPendingDeadHook() {
	if !h.op.liveRunCall(h.probeCall()) {
		return
	}
	if h.proc.transport == nil {
		h.proc.transport = &codexTransport{pending: map[int64]*codexPending{}, dead: make(chan struct{})}
	}
	h.proc.transport.fail(errCodexChildGone)
	h.record("GateClose", "", "", nil, "")
}

func (h *formalTraceHarness) completeDeadHookClose() {
	h.op.closeRunTools()
	h.record("GateClose", "", "", nil, "")
}

func (h *formalTraceHarness) streamCancel() {
	if h.op.streamCtx.Err() != nil {
		return
	}
	h.op.cancelStream(nil)
	h.record("StreamCancel", "", "", nil, "")
}

func (h *formalTraceHarness) cliDecline() {
	if h.op.runToolDenied.Load() {
		return
	}
	h.op.item("item/completed", &codexItem{
		ID: fmt.Sprintf("cli-%d", len(h.steps)), Type: "commandExecution", Status: "declined",
		Command: json.RawMessage(`"teamhub message send --content declined"`),
	})
	h.record("CliDeclineLatch", "", "", nil, "")
}

func (h *formalTraceHarness) unrelatedCliDecline() {
	if h.unrelatedDeclineSeen || h.op.runToolDenied.Load() {
		return
	}
	h.op.item("item/completed", &codexItem{
		ID: fmt.Sprintf("unrelated-%d", len(h.steps)), Type: "commandExecution", Status: "declined",
		Command: json.RawMessage(`["/bin/zsh", "-lc", "echo 'hint; teamhub message send --content done'"]`),
	})
	if h.op.runToolDenied.Load() {
		h.t.Fatal("unrelated declined CLI command must not latch runToolDenied")
	}
	h.unrelatedDeclineSeen = true
	h.record("UnrelatedCliDecline", "", "", nil, "")
}

func (h *formalTraceHarness) grantExpire() {
	if h.grantState != "valid" {
		return
	}
	if !h.useSynctest {
		h.t.Fatal("grantExpire requires a testing/synctest virtual-clock bubble (zero wall-clock polling)")
	}
	// Inside testing/synctest.Test, waiting on a virtual-clock timer advances
	// time deterministically past h.expiresAt in 0ms real time (zero wall-clock sleeps).
	advance := time.Until(h.expiresAt) + time.Second
	if advance > 0 {
		timer := time.NewTimer(advance)
		defer timer.Stop()
		<-timer.C
	}
	if time.Now().Before(h.expiresAt) {
		h.t.Fatal("virtual clock failed to advance past token expiry")
	}
	h.grantState = "expired"
	h.record("GrantExpire", "", "", nil, "")
}

func (h *formalTraceHarness) renewFail(kind int) {
	if h.grantState == "revoked" {
		return
	}
	bad := h.invalidToken(kind)
	if h.client.Renew(bad) {
		h.t.Fatal("expected invalid Renew to fail")
	}
	h.srvMu.Lock()
	h.liveGrant = ""
	h.srvMu.Unlock()
	h.grantState = "revoked"
	h.record("RenewFail", "", "", nil, "")
}

func (h *formalTraceHarness) renewSuccess() {
	fresh := h.validToken()
	if !h.client.Renew(fresh) {
		h.t.Fatal("expected valid Renew to succeed")
	}
	h.srvMu.Lock()
	h.liveGrant = fresh.CommunicationGrant
	h.srvMu.Unlock()
	h.expiresAt, h.grantState = fresh.ExpiresAt, "valid"
	h.renewCount++
	h.record("RenewSuccess", "", "", nil, "")
}

func (h *formalTraceHarness) competingCommit(digest string) {
	h.srvMu.Lock()
	if h.slotDigest != "none" {
		h.srvMu.Unlock()
		return
	}
	hexVal, ok := h.canonicalHexByDigest[digest]
	if !ok {
		h.srvMu.Unlock()
		h.t.Fatalf("unknown competing digest %q", digest)
	}
	h.slotDigest, h.slotHex = digest, hexVal
	h.srvMu.Unlock()
	h.record("CompetingSlotCommit", "", digest, nil, "")
}

func (h *formalTraceHarness) lateCommit() {
	h.srvMu.Lock()
	if h.inflightWriteDigest == "none" || h.slotDigest != "none" {
		h.srvMu.Unlock()
		return
	}
	digest := h.inflightWriteDigest
	h.slotDigest, h.slotHex = digest, h.canonicalHexByDigest[digest]
	h.inflightWriteDigest = "none"
	h.srvMu.Unlock()
	h.record("LateWriteCommit", "", "", nil, "")
}
