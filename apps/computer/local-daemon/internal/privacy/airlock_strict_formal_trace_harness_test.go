//go:build formal_trace

package privacy

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	formalSecretMedS1  = "alice.s1@corp-alpha.example"
	formalSecretMedS2  = "bob.s2@corp-beta.example"
	formalSecretHighS1 = "AKIAIOSFODNN7S1ALPHA"
	formalSecretHighS2 = "AKIAIOSFODNN7S2BRAVO"
	formalOpaqueK1S1   = "aaa-k1-ccc-ddd-s1"
	formalOpaqueK1S2   = "aaa-k1-ccc-ddd-s2"
	formalOpaqueK2S1   = "sig-k2-ccc-ddd-s1"
	formalOpaqueK2S2   = "sig-k2-ccc-ddd-s2"

	formalMaxPayloadBytes = 4096
	formalSessionTTL      = 30 * time.Minute
	formalChanTimeout     = 5 * time.Second
)

type formalSessionCtxKey struct{}

func withTrustedSession(ctx context.Context, sessionID string) context.Context {
	return context.WithValue(ctx, formalSessionCtxKey{}, sessionID)
}

func trustedSessionFromCtx(r *http.Request) string {
	if r == nil {
		return ""
	}
	s, _ := r.Context().Value(formalSessionCtxKey{}).(string)
	return s
}

func sessionMedSecret(s string) string {
	if s == "s1" {
		return formalSecretMedS1
	}
	return formalSecretMedS2
}

func sessionHighSecret(s string) string {
	if s == "s1" {
		return formalSecretHighS1
	}
	return formalSecretHighS2
}

func sessionOpaqueK1(s string) string {
	if s == "s1" {
		return formalOpaqueK1S1
	}
	return formalOpaqueK1S2
}

func sessionOpaqueK2(s string) string {
	if s == "s1" {
		return formalOpaqueK2S1
	}
	return formalOpaqueK2S2
}

func otherSessionID(s string) string {
	if s == "s1" {
		return "s2"
	}
	return "s1"
}

func resolverChoiceName(ch DecisionChoice) string {
	switch ch {
	case DecisionAbort:
		return "abort"
	case DecisionFallbackLocal:
		return "fallback_local"
	case DecisionPseudonymizeAndSend:
		return "override_mask"
	default:
		return "none"
	}
}

func makeSortedSlice(items []string) []string {
	cp := append([]string(nil), items...)
	sort.Strings(cp)
	if cp == nil {
		return []string{}
	}
	return cp
}

type airlockTraceStep struct {
	Action              string   `json:"action"`
	Session             string   `json:"session,omitempty"`
	Target              string   `json:"target,omitempty"`
	Kind                string   `json:"kind,omitempty"`
	Protocol            string   `json:"protocol,omitempty"`
	Defect              string   `json:"defect,omitempty"`
	Secret              string   `json:"secret,omitempty"`
	Opaque              string   `json:"opaque,omitempty"`
	Choice              string   `json:"choice,omitempty"`
	EchoKey             string   `json:"echoKey,omitempty"`
	CaptureKind         string   `json:"captureKind,omitempty"`
	CleanEOF            *bool    `json:"cleanEOF,omitempty"`
	FlushDirectTok      *bool    `json:"flushDirectTok,omitempty"`
	PolicyMode          string   `json:"policyMode"`
	OrgLocked           bool     `json:"orgLocked"`
	OrgDisallowOverride bool     `json:"orgDisallowOverride"`
	DowngradeAttempted  bool     `json:"downgradeAttempted"`
	VaultStateS1        string   `json:"vaultStateS1"`
	VaultStateS2        string   `json:"vaultStateS2"`
	VaultKeysS1         []string `json:"vaultKeysS1"`
	VaultKeysS2         []string `json:"vaultKeysS2"`
	OpaqueTokStateS1    string   `json:"opaqueTokStateS1"`
	OpaqueTokStateS2    string   `json:"opaqueTokStateS2"`
	OpaqueTokSetS1      []string `json:"opaqueTokSetS1"`
	OpaqueTokSetS2      []string `json:"opaqueTokSetS2"`
	ReqCount            int      `json:"reqCount"`
	ReqPhase            string   `json:"reqPhase"`
	ReqSession          string   `json:"reqSession"`
	ReqKind             string   `json:"reqKind"`
	ReqProtocol         string   `json:"reqProtocol"`
	ReqDefect           string   `json:"reqDefect"`
	ReqSecret           string   `json:"reqSecret"`
	ReqOpaque           string   `json:"reqOpaque"`
	ScanDone            bool     `json:"scanDone"`
	RewrittenClean      bool     `json:"rewrittenClean"`
	WireHasRawSecret    bool     `json:"wireHasRawSecret"`
	OpaqueValidated     bool     `json:"opaqueValidated"`
	ResolverInvoked     bool     `json:"resolverInvoked"`
	ResolverChoice      string   `json:"resolverChoice"`
	UpstreamCount       int      `json:"upstreamCount"`
	UpstreamHasRaw      bool     `json:"upstreamHasRawSecret"`
	SsePending          string   `json:"ssePending"`
	SseOpaquePending    string   `json:"sseOpaquePending"`
	SseLastOutput       string   `json:"sseLastOutput"`
	LastRehydratedFrom  string   `json:"lastRehydratedFrom"`
	LastRehydratedKey   string   `json:"lastRehydratedKey"`
	LastCapturedToken   string   `json:"lastCapturedToken"`
	LastEchoKind        string   `json:"lastEchoKind"`
	LastOutcome         string   `json:"lastOutcome"`
}

type airlockSnapshot struct {
	policyMode          string
	orgLocked           bool
	orgDisallowOverride bool
	vaultState          map[string]string
	vaultKeys           map[string][]string
	vaultAccessSeq      uint64
	opaqueTokState      map[string]string
	opaqueTokSet        map[string][]string
	opaqueLastKind      map[string]string
	opaqueAccessSeq     uint64
	upstreamCount       int
	upstreamHasRaw      bool
}

type upstreamSentResp struct {
	status      int
	contentType string
	body        string
}

type upstreamArrival struct {
	body      string
	unblock   chan struct{}
	closeOnce *sync.Once
	sseWriter *io.PipeWriter
}

func (a *upstreamArrival) release() {
	if a == nil || a.unblock == nil || a.closeOnce == nil {
		return
	}
	a.closeOnce.Do(func() { close(a.unblock) })
}

type sseScriptOpKind string

const (
	sseOpPartial        sseScriptOpKind = "partial"
	sseOpCompleteEmail  sseScriptOpKind = "complete_email"
	sseOpCompleteSecret sseScriptOpKind = "complete_secret"
	sseOpCompleteForged sseScriptOpKind = "complete_forged"
	sseOpOpaqueDirect   sseScriptOpKind = "opaque_direct"
	sseOpOpaqueBuffer   sseScriptOpKind = "opaque_buffer"
	sseOpOpaqueTaint    sseScriptOpKind = "opaque_taint"
	sseOpOpaqueStop     sseScriptOpKind = "opaque_stop"
	sseOpPurgeSecret    sseScriptOpKind = "purge_secret"
	sseOpPurgeOpaque    sseScriptOpKind = "purge_opaque"
	sseOpExpireSecret   sseScriptOpKind = "expire_secret"
	sseOpTrailingOpenAI sseScriptOpKind = "trailing_openai_no_blank"
)

type sseScriptOp struct {
	kind sseScriptOpKind
}

type airlockReqPlan struct {
	session           string
	useHandler        bool
	spoofHeaders      bool
	kind              string
	defect            string
	defectVariant     string
	secret            string
	opaque            string
	opaqueVariant     string
	protocol          WireProtocol
	decisionChoice    DecisionChoice
	preSendHook       func(*airlockTraceHarness)
	inFlightHook      func(*airlockTraceHarness)
	upstreamMode      string
	captureKind       string
	echoKey           string
	sseOps            []sseScriptOp
	sseCleanEOF       bool
	sseFlushDirectTok bool
}

type formalScanObserver struct {
	onClassify func(ctx context.Context, text string)
}

func (o *formalScanObserver) Classify(ctx context.Context, text string) ([]Finding, error) {
	if o != nil && o.onClassify != nil {
		o.onClassify(ctx, text)
	}
	return nil, nil
}

type formalAuditObserver struct {
	inner   AuditSink
	mu      sync.Mutex
	records []AuditRecord
}

func (a *formalAuditObserver) Record(rec AuditRecord) {
	if a.inner != nil {
		a.inner.Record(rec)
	}
	a.mu.Lock()
	a.records = append(a.records, rec)
	a.mu.Unlock()
}

func (a *formalAuditObserver) take() []AuditRecord {
	a.mu.Lock()
	out := append([]AuditRecord(nil), a.records...)
	a.records = nil
	a.mu.Unlock()
	return out
}

type resolverEvent struct {
	sessionID string
	decision  PolicyDecision
	rawChoice DecisionChoice
	choice    string
	snap      airlockSnapshot
}

type activeReqRuntime struct {
	mu               sync.Mutex
	plan             airlockReqPlan
	usingHandler     bool
	resolveChoiceFn  func(context.Context, string, PolicyDecision) DecisionChoice
	bodyDrained      atomic.Bool
	scanObserved     bool
	scanSnap         airlockSnapshot
	resolverObserved bool
	resolverChoice   string
	readyObserved    bool
	readySnap        airlockSnapshot
	trailerChecks    atomic.Int32
	upstreamObserved atomic.Bool
	upstreamWireBody string
	upstreamSent     upstreamSentResp
	readyToSendCh    chan struct{}
	readyResumeCh    chan struct{}
	readyDoneOnce    sync.Once
	scanCh           chan airlockSnapshot
	scanResumeCh     chan struct{}
	scanDoneOnce     sync.Once
	resolveCh        chan resolverEvent
	resolveResume    chan struct{}
	resolveOnce      sync.Once
	cancelCtx        context.CancelFunc
}

func (rt *activeReqRuntime) recordUpstreamSent(status int, ct, body string) {
	rt.mu.Lock()
	rt.upstreamSent = upstreamSentResp{status: status, contentType: ct, body: body}
	rt.mu.Unlock()
}

func (rt *activeReqRuntime) getUpstreamSent() upstreamSentResp {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.upstreamSent
}

func (rt *activeReqRuntime) releaseAll() {
	if rt == nil {
		return
	}
	if rt.cancelCtx != nil {
		rt.cancelCtx()
	}
	rt.scanDoneOnce.Do(func() {
		if rt.scanResumeCh != nil {
			close(rt.scanResumeCh)
		}
	})
	rt.resolveOnce.Do(func() {
		if rt.resolveResume != nil {
			close(rt.resolveResume)
		}
	})
	rt.readyDoneOnce.Do(func() {
		if rt.readyResumeCh != nil {
			close(rt.readyResumeCh)
		}
	})
}

type airlockTraceHarness struct {
	t *testing.T

	clockMu sync.Mutex
	clock   time.Time

	detector *HybridDetector
	policy   *PolicyEngine
	vault    *Vault
	audit    *AuditStore
	auditObs *formalAuditObserver

	mu              sync.Mutex
	active          *activeReqRuntime
	upstreamArrived chan upstreamArrival
	upstreamCount   atomic.Int64
	upstreamHasRaw  atomic.Bool

	rt      *AirlockRoundTripper
	handler *AirlockHandler

	downgradeAttempted bool
	reqCount           int
	reqPhase           string
	reqSession         string
	reqKind            string
	reqProtocol        string
	reqDefect          string
	reqSecret          string
	reqOpaque          string
	scanDone           bool
	rewrittenClean     bool
	wireHasRawSecret   bool
	opaqueValidated    bool
	resolverInvoked    bool
	resolverChoice     string
	ssePending         string
	sseOpaquePending   string
	sseLastOutput      string
	lastRehydratedFrom string
	lastRehydratedKey  string
	lastCapturedToken  string
	lastEchoKind       string
	lastOutcome        string

	steps []airlockTraceStep
}

func newAirlockTraceHarness(t *testing.T, orgDisallowOverride bool) *airlockTraceHarness {
	t.Helper()
	h := &airlockTraceHarness{
		t:                  t,
		clock:              time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC),
		upstreamArrived:    make(chan upstreamArrival, 4),
		reqPhase:           "idle",
		reqSession:         "none",
		reqKind:            "none",
		reqProtocol:        "none",
		reqDefect:          "none",
		reqSecret:          "none",
		reqOpaque:          "none",
		resolverChoice:     "none",
		ssePending:         "none",
		sseOpaquePending:   "none",
		sseLastOutput:      "none",
		lastRehydratedFrom: "none",
		lastRehydratedKey:  "none",
		lastCapturedToken:  "none",
		lastEchoKind:       "none",
		lastOutcome:        "none",
	}
	t.Cleanup(func() {
		h.mu.Lock()
		act := h.active
		h.mu.Unlock()
		if act != nil {
			act.releaseAll()
		}
	})

	h.detector = NewHybridDetector(DetectorConfig{
		EnableHighEntropy: true,
		Classifier:        &formalScanObserver{onClassify: h.onClassifierObserve},
	})
	h.policy = NewPolicyEngine(PolicyConfig{Mode: PolicyModeStrict})
	org := &OrgPolicy{
		Version:               "formal-strict-v1",
		Locked:                true,
		MinMode:               PolicyModeStrict,
		DisallowCloudOverride: orgDisallowOverride,
	}
	if err := h.policy.SetOrgPolicy(org); err != nil {
		t.Fatalf("SetOrgPolicy failed: %v", err)
	}
	h.vault = NewVault(VaultConfig{
		SessionTTL: formalSessionTTL,
		Clock:      h.vaultClock,
	})
	h.audit = NewAuditStore(256)
	h.auditObs = &formalAuditObserver{inner: h.audit}

	cfg := AirlockConfig{
		Detector:         h.detector,
		Policy:           h.policy,
		Vault:            h.vault,
		AuditSink:        h.auditObs,
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		SessionIDFunc:    trustedSessionFromCtx,
		MaxPayloadBytes:  formalMaxPayloadBytes,
		Clock:            h.now,
		DecisionResolver: h.onDecisionResolve,
	}

	h.rt = NewAirlockRoundTripper(formalRoundTripFunc(h.upstreamRoundTrip), cfg)
	h.handler = NewAirlockHandler(http.HandlerFunc(h.upstreamServeHTTP), cfg)
	return h
}

type formalRoundTripFunc func(*http.Request) (*http.Response, error)

func (f formalRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func (h *airlockTraceHarness) now() time.Time {
	h.clockMu.Lock()
	defer h.clockMu.Unlock()
	return h.clock
}

func (h *airlockTraceHarness) vaultClock() time.Time {
	now := h.now()
	h.mu.Lock()
	act := h.active
	h.mu.Unlock()
	if act == nil || !act.usingHandler || act.upstreamObserved.Load() {
		return now
	}
	act.mu.Lock()
	shouldCapture := act.scanObserved && !act.readyObserved && isInAirlockHandlerHasSession()
	act.mu.Unlock()
	if shouldCapture {
		snap := h.captureSnapshotAt(now, false)
		act.mu.Lock()
		if !act.readyObserved {
			act.readyObserved = true
			act.readySnap = snap
		}
		act.mu.Unlock()
	}
	return now
}

func isInAirlockHandlerHasSession() bool {
	var pcs [8]uintptr
	n := runtime.Callers(2, pcs[:])
	frames := runtime.CallersFrames(pcs[:n])
	sawHasSession := false
	for {
		fr, more := frames.Next()
		if strings.HasSuffix(fr.Function, "(*Vault).HasSession") {
			sawHasSession = true
		}
		if sawHasSession && strings.HasSuffix(fr.Function, "(*AirlockHandler).ServeHTTP") {
			return true
		}
		if !more {
			break
		}
	}
	return false
}

func (h *airlockTraceHarness) advanceClock(d time.Duration) {
	h.clockMu.Lock()
	h.clock = h.clock.Add(d)
	h.clockMu.Unlock()
}

func (h *airlockTraceHarness) onClassifierObserve(ctx context.Context, _ string) {
	h.mu.Lock()
	act := h.active
	h.mu.Unlock()
	if act == nil || !act.bodyDrained.Load() {
		return
	}
	act.mu.Lock()
	if act.scanObserved {
		act.mu.Unlock()
		return
	}
	act.scanObserved = true
	act.mu.Unlock()

	snap := h.captureSnapshot()
	act.mu.Lock()
	act.scanSnap = snap
	act.mu.Unlock()
	select {
	case act.scanCh <- snap:
	case <-ctx.Done():
		return
	}
	select {
	case <-act.scanResumeCh:
	case <-ctx.Done():
	}
}

// onDecisionResolve invokes the configured resolver callback, observes the actual
// DecisionChoice returned to Airlock, and forwards that exact choice unchanged.
func (h *airlockTraceHarness) onDecisionResolve(ctx context.Context, sessionID string, decision PolicyDecision) DecisionChoice {
	h.mu.Lock()
	act := h.active
	h.mu.Unlock()
	if act == nil {
		return DecisionAbort
	}
	var ch DecisionChoice
	if act.resolveChoiceFn != nil {
		ch = act.resolveChoiceFn(ctx, sessionID, decision)
	}
	ev := resolverEvent{
		sessionID: sessionID,
		decision:  decision,
		rawChoice: ch,
		choice:    resolverChoiceName(ch),
		snap:      h.captureSnapshot(),
	}
	act.mu.Lock()
	act.resolverObserved = true
	act.resolverChoice = ev.choice
	act.mu.Unlock()
	select {
	case act.resolveCh <- ev:
	case <-ctx.Done():
		return DecisionAbort
	}
	select {
	case <-act.resolveResume:
	case <-ctx.Done():
		return DecisionAbort
	}
	return ch
}

func (h *airlockTraceHarness) captureSnapshot() airlockSnapshot {
	return h.captureSnapshotAt(h.now(), false)
}

func (h *airlockTraceHarness) captureSnapshotAt(now time.Time, opaqueLockHeld bool) airlockSnapshot {
	vs := map[string]string{"s1": "empty", "s2": "empty"}
	vk := map[string][]string{"s1": {}, "s2": {}}
	h.vault.mu.RLock()
	vaultSeq := h.vault.accessSeq
	for _, s := range []string{"s1", "s2"} {
		sess := h.vault.sessions[s]
		if sess == nil || len(sess.placeholderToElem) == 0 {
			continue
		}
		if h.vault.isExpired(sess, now) {
			vs[s] = "expired"
		} else {
			vs[s] = "live"
		}
		keys := make([]string, 0, len(sess.placeholderToElem))
		for ph, elem := range sess.placeholderToElem {
			entry, ok := elem.Value.(*vaultEntry)
			if !ok {
				h.t.Errorf("vault session %s placeholder %s unexpected element type %T", s, ph, elem.Value)
				continue
			}
			switch ph {
			case "{{EMAIL_1}}":
				if entry.raw != sessionMedSecret(s) {
					h.t.Errorf("CRITICAL: vault[%s][{{EMAIL_1}}] = %q, want %q", s, entry.raw, sessionMedSecret(s))
				}
				keys = append(keys, "email_1")
			case "{{SECRET_1}}":
				if entry.raw != sessionHighSecret(s) {
					h.t.Errorf("CRITICAL: vault[%s][{{SECRET_1}}] = %q, want %q", s, entry.raw, sessionHighSecret(s))
				}
				keys = append(keys, "secret_1")
			default:
				h.t.Errorf("unexpected placeholder %q in vault[%s] (raw=%q)", ph, s, entry.raw)
			}
		}
		vk[s] = makeSortedSlice(keys)
	}
	h.vault.mu.RUnlock()

	ot := map[string]string{"s1": "none", "s2": "none"}
	okMap := map[string][]string{"s1": {}, "s2": {}}
	lastKind := map[string]string{"s1": "none", "s2": "none"}
	if !opaqueLockHeld {
		h.vault.opaqueTokens.mu.Lock()
	}
	accessSeq := h.vault.opaqueTokens.accessSeq
	for _, s := range []string{"s1", "s2"} {
		sess := h.vault.opaqueTokens.sessions[s]
		if sess == nil || len(sess.tokens) == 0 {
			continue
		}
		if now.Sub(sess.lastAccessed) >= h.vault.opaqueTokens.ttl {
			ot[s] = "expired"
		} else {
			ot[s] = "live"
		}
		dRedacted := digestOpaqueToken(opaqueTokenRedactedThinking, sessionOpaqueK1(s))
		dEncrypted := digestOpaqueToken(opaqueTokenEncryptedContent, sessionOpaqueK1(s))
		dThought := digestOpaqueToken(opaqueTokenThoughtSignature, sessionOpaqueK1(s))
		dSig := digestOpaqueToken(opaqueTokenSignature, sessionOpaqueK2(s))
		matched := 0
		var kinds []string
		hasK1 := false
		for _, d := range []opaqueTokenDigest{dRedacted, dEncrypted, dThought} {
			if _, exists := sess.tokens[d]; exists {
				matched++
				hasK1 = true
			}
		}
		if hasK1 {
			kinds = append(kinds, "k1")
		}
		if _, exists := sess.tokens[dSig]; exists {
			matched++
			kinds = append(kinds, "k2")
		}
		if matched != len(sess.tokens) {
			h.t.Errorf("CRITICAL: opaqueTokenStore[%s] has %d digests, only %d matched expected session digests", s, len(sess.tokens), matched)
		}
		okMap[s] = makeSortedSlice(kinds)
		if back := sess.lru.Back(); back != nil {
			if d, ok := back.Value.(opaqueTokenDigest); ok {
				switch d {
				case dRedacted, dEncrypted, dThought:
					lastKind[s] = "k1"
				case dSig:
					lastKind[s] = "k2"
				}
			}
		}
	}
	if !opaqueLockHeld {
		h.vault.opaqueTokens.mu.Unlock()
	}

	return airlockSnapshot{
		policyMode:          string(h.policy.Config().Mode),
		orgLocked:           h.policy.HasOrgPolicy(),
		orgDisallowOverride: h.policy.DisallowCloudOverride(),
		vaultState:          vs,
		vaultKeys:           vk,
		vaultAccessSeq:      vaultSeq,
		opaqueTokState:      ot,
		opaqueTokSet:        okMap,
		opaqueLastKind:      lastKind,
		opaqueAccessSeq:     accessSeq,
		upstreamCount:       int(h.upstreamCount.Load()),
		upstreamHasRaw:      h.upstreamHasRaw.Load(),
	}
}

func observeCapturedTokenKind(preSeq uint64, postSnap airlockSnapshot, session string) string {
	if postSnap.opaqueAccessSeq <= preSeq || postSnap.opaqueTokState[session] != "live" {
		return "none"
	}
	k := postSnap.opaqueLastKind[session]
	if k == "" {
		return "none"
	}
	return k
}

func (h *airlockTraceHarness) clearStepWitnesses() {
	h.sseLastOutput = "none"
	h.lastRehydratedFrom = "none"
	h.lastRehydratedKey = "none"
	h.lastCapturedToken = "none"
	h.lastEchoKind = "none"
	h.lastOutcome = "none"
}

func (h *airlockTraceHarness) recordStep(step airlockTraceStep, snap airlockSnapshot) {
	step.PolicyMode = snap.policyMode
	step.OrgLocked = snap.orgLocked
	step.OrgDisallowOverride = snap.orgDisallowOverride
	step.DowngradeAttempted = h.downgradeAttempted
	step.VaultStateS1 = snap.vaultState["s1"]
	step.VaultStateS2 = snap.vaultState["s2"]
	step.VaultKeysS1 = makeSortedSlice(snap.vaultKeys["s1"])
	step.VaultKeysS2 = makeSortedSlice(snap.vaultKeys["s2"])
	step.OpaqueTokStateS1 = snap.opaqueTokState["s1"]
	step.OpaqueTokStateS2 = snap.opaqueTokState["s2"]
	step.OpaqueTokSetS1 = makeSortedSlice(snap.opaqueTokSet["s1"])
	step.OpaqueTokSetS2 = makeSortedSlice(snap.opaqueTokSet["s2"])
	step.ReqCount = h.reqCount
	step.ReqPhase = h.reqPhase
	step.ReqSession = h.reqSession
	step.ReqKind = h.reqKind
	step.ReqProtocol = h.reqProtocol
	step.ReqDefect = h.reqDefect
	step.ReqSecret = h.reqSecret
	step.ReqOpaque = h.reqOpaque
	step.ScanDone = h.scanDone
	step.RewrittenClean = h.rewrittenClean
	step.WireHasRawSecret = h.wireHasRawSecret
	step.OpaqueValidated = h.opaqueValidated
	step.ResolverInvoked = h.resolverInvoked
	step.ResolverChoice = h.resolverChoice
	step.UpstreamCount = snap.upstreamCount
	step.UpstreamHasRaw = snap.upstreamHasRaw
	step.SsePending = h.ssePending
	step.SseOpaquePending = h.sseOpaquePending
	step.SseLastOutput = h.sseLastOutput
	step.LastRehydratedFrom = h.lastRehydratedFrom
	step.LastRehydratedKey = h.lastRehydratedKey
	step.LastCapturedToken = h.lastCapturedToken
	step.LastEchoKind = h.lastEchoKind
	step.LastOutcome = h.lastOutcome
	h.steps = append(h.steps, step)
}

func (h *airlockTraceHarness) record(action string) {
	h.recordStep(airlockTraceStep{Action: action}, h.captureSnapshot())
}

func (h *airlockTraceHarness) recordAt(action string, snap airlockSnapshot) {
	h.recordStep(airlockTraceStep{Action: action}, snap)
}

// vaultPurge observes the real two-lock Vault.Purge(s) sequence (vault.go:265-271).
func (h *airlockTraceHarness) vaultPurge(s string, betweenLocksHook func(*airlockTraceHarness)) {
	before := h.captureSnapshot()
	hasSec := before.vaultState[s] != "empty"
	hasOpq := before.opaqueTokState[s] != "none"
	if !hasSec && !hasOpq {
		h.t.Fatalf("vaultPurge(%s) called when both vault and opaque store are empty", s)
	}
	if hasSec && !hasOpq {
		h.vault.Purge(s)
		h.clearStepWitnesses()
		h.recordStep(airlockTraceStep{Action: "VaultPurgeSecret", Session: s}, h.captureSnapshot())
		return
	}
	if !hasSec && hasOpq {
		h.vault.Purge(s)
		h.clearStepWitnesses()
		h.recordStep(airlockTraceStep{Action: "VaultPurgeOpaque", Session: s}, h.captureSnapshot())
		return
	}

	h.vault.opaqueTokens.mu.Lock()
	unlocked := false
	defer func() {
		if !unlocked {
			h.vault.opaqueTokens.mu.Unlock()
		}
	}()
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		h.vault.Purge(s)
	}()

	deadline := time.Now().Add(formalChanTimeout)
	for {
		h.vault.mu.RLock()
		_, stillPresent := h.vault.sessions[s]
		h.vault.mu.RUnlock()
		if !stillPresent {
			break
		}
		if time.Now().After(deadline) {
			h.t.Fatalf("timed out waiting for Vault.Purge(%s) to clear v.sessions", s)
		}
		runtime.Gosched()
	}

	midSnap := h.captureSnapshotAt(h.now(), true)
	h.clearStepWitnesses()
	h.recordStep(airlockTraceStep{Action: "VaultPurgeSecret", Session: s}, midSnap)
	if betweenLocksHook != nil {
		betweenLocksHook(h)
	}

	h.vault.opaqueTokens.mu.Unlock()
	unlocked = true

	select {
	case <-doneCh:
	case <-time.After(formalChanTimeout):
		h.t.Fatalf("timed out waiting for Vault.Purge(%s) goroutine completion", s)
	}
	h.clearStepWitnesses()
	h.recordStep(airlockTraceStep{Action: "VaultPurgeOpaque", Session: s}, h.captureSnapshot())
}

func (h *airlockTraceHarness) vaultExpireWithDelta(s, target string, delta time.Duration) {
	before := h.captureSnapshot()
	h.advanceClock(delta)
	after := h.captureSnapshot()
	other := otherSessionID(s)
	if after.vaultState[other] != before.vaultState[other] || after.opaqueTokState[other] != before.opaqueTokState[other] {
		h.t.Fatalf("vaultExpireWithDelta mutated other session %s: before=(%v,%v) after=(%v,%v)",
			other, before.vaultState, before.opaqueTokState, after.vaultState, after.opaqueTokState)
	}
	switch target {
	case "secret":
		if before.vaultState[s] != "live" || after.vaultState[s] != "expired" || after.opaqueTokState[s] != before.opaqueTokState[s] {
			h.t.Fatalf("vaultExpire(%s, secret) mismatch: before=(%v,%v) after=(%v,%v)",
				s, before.vaultState, before.opaqueTokState, after.vaultState, after.opaqueTokState)
		}
	case "opaque":
		if before.opaqueTokState[s] != "live" || after.opaqueTokState[s] != "expired" || after.vaultState[s] != before.vaultState[s] {
			h.t.Fatalf("vaultExpire(%s, opaque) mismatch: before=(%v,%v) after=(%v,%v)",
				s, before.vaultState, before.opaqueTokState, after.vaultState, after.opaqueTokState)
		}
	case "both":
		if before.vaultState[s] != "live" || before.opaqueTokState[s] != "live" ||
			after.vaultState[s] != "expired" || after.opaqueTokState[s] != "expired" {
			h.t.Fatalf("vaultExpire(%s, both) mismatch: before=(%v,%v) after=(%v,%v)",
				s, before.vaultState, before.opaqueTokState, after.vaultState, after.opaqueTokState)
		}
	default:
		h.t.Fatalf("unknown vaultExpire target %q", target)
	}
	h.clearStepWitnesses()
	h.recordStep(airlockTraceStep{Action: "VaultExpire", Session: s, Target: target}, after)
}

func (h *airlockTraceHarness) vaultExpire(s, target string) {
	h.vaultExpireWithDelta(s, target, formalSessionTTL+time.Second)
}

func (h *airlockTraceHarness) vaultSweep() {
	h.vault.SweepExpired()
	h.clearStepWitnesses()
	h.record("VaultSweep")
}

func (h *airlockTraceHarness) policyDowngradeAttempt() {
	err := h.policy.UpdatePersonalConfig(PolicyConfig{Mode: PolicyModeOff})
	if err == nil {
		h.t.Fatal("expected OrgPolicyLockedError when downgrading below Strict floor")
	}
	var lockedErr *OrgPolicyLockedError
	if !errors.As(err, &lockedErr) {
		h.t.Fatalf("expected *OrgPolicyLockedError, got %T: %v", err, err)
	}
	if h.policy.Config().Mode != PolicyModeStrict {
		h.t.Fatalf("policy mode downgraded to %q", h.policy.Config().Mode)
	}
	h.downgradeAttempted = true
	h.clearStepWitnesses()
	h.record("PolicyDowngradeAttempt")
}
