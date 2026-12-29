//go:build formal_trace

package privacy

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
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
	formalOpaqueTokS1  = "aaa-bbb-ccc-ddd-s1"
	formalOpaqueTokS2  = "aaa-bbb-ccc-ddd-s2"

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

func sessionOpaqueToken(s string) string {
	if s == "s1" {
		return formalOpaqueTokS1
	}
	return formalOpaqueTokS2
}

func otherSessionID(s string) string {
	if s == "s1" {
		return "s2"
	}
	return "s1"
}

type airlockTraceStep struct {
	Action              string            `json:"action"`
	Session             string            `json:"session,omitempty"`
	Target              string            `json:"target,omitempty"`
	Kind                string            `json:"kind,omitempty"`
	Defect              string            `json:"defect,omitempty"`
	Secret              string            `json:"secret,omitempty"`
	Opaque              string            `json:"opaque,omitempty"`
	CaptureToken        *bool             `json:"captureToken,omitempty"`
	IsSelf              *bool             `json:"isSelf,omitempty"`
	CleanEOF            *bool             `json:"cleanEOF,omitempty"`
	PolicyMode          string            `json:"policyMode"`
	OrgLocked           bool              `json:"orgLocked"`
	OrgDisallowOverride bool              `json:"orgDisallowOverride"`
	DowngradeAttempted  bool              `json:"downgradeAttempted"`
	VaultSecret         map[string]string `json:"vaultSecret"`
	OpaqueToken         map[string]string `json:"opaqueToken"`
	ReqCount            int               `json:"reqCount"`
	ReqPhase            string            `json:"reqPhase"`
	ReqSession          string            `json:"reqSession"`
	ReqKind             string            `json:"reqKind"`
	ReqDefect           string            `json:"reqDefect"`
	ReqSecret           string            `json:"reqSecret"`
	ReqOpaque           string            `json:"reqOpaque"`
	ScanDone            bool              `json:"scanDone"`
	RewrittenClean      bool              `json:"rewrittenClean"`
	UpstreamCount       int               `json:"upstreamCount"`
	UpstreamHasRaw      bool              `json:"upstreamHasRawSecret"`
	SsePending          string            `json:"ssePending"`
	SseOpaquePending    string            `json:"sseOpaquePending"`
	LastRehydratedFrom  string            `json:"lastRehydratedFrom"`
	LastEchoKind        string            `json:"lastEchoKind"`
	LastOutcome         string            `json:"lastOutcome"`
}

type airlockSnapshot struct {
	policyMode          string
	orgLocked           bool
	orgDisallowOverride bool
	vaultSecret         map[string]string
	opaqueToken         map[string]string
	upstreamCount       int
	upstreamHasRaw      bool
}

type upstreamArrival struct {
	body      string
	unblock   chan struct{}
	sseWriter *io.PipeWriter
}

type sseScriptOpKind string

const (
	sseOpPartial        sseScriptOpKind = "partial"
	sseOpCompleteSelf   sseScriptOpKind = "complete_self"
	sseOpCompleteForged sseScriptOpKind = "complete_forged"
	sseOpOpaqueBuffer   sseScriptOpKind = "opaque_buffer"
	sseOpOpaqueTaint    sseScriptOpKind = "opaque_taint"
	sseOpOpaqueStop     sseScriptOpKind = "opaque_stop"
	sseOpPurgeSelf      sseScriptOpKind = "purge_self"
	sseOpExpireSecret   sseScriptOpKind = "expire_secret"
)

type sseScriptOp struct {
	kind sseScriptOpKind
}

type airlockReqPlan struct {
	session         string
	useHandler      bool
	spoofHeaders    bool
	kind            string
	defect          string
	defectVariant   string
	secret          string
	opaque          string
	opaqueVariant   string
	protocol        WireProtocol
	decisionChoice  DecisionChoice
	inFlightHook    func(*airlockTraceHarness)
	upstreamMode    string
	captureToken    bool
	echoPlaceholder string
	sseOps          []sseScriptOp
	sseCleanEOF     bool
}

type airlockTraceHarness struct {
	t *testing.T

	clockMu sync.Mutex
	clock   time.Time

	detector *HybridDetector
	policy   *PolicyEngine
	vault    *Vault
	audit    *AuditStore

	mu              sync.Mutex
	activePlan      airlockReqPlan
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
	reqDefect          string
	reqSecret          string
	reqOpaque          string
	scanDone           bool
	rewrittenClean     bool
	ssePending         string
	sseOpaquePending   string
	lastRehydratedFrom string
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
		reqDefect:          "none",
		reqSecret:          "none",
		reqOpaque:          "none",
		ssePending:         "none",
		sseOpaquePending:   "none",
		lastRehydratedFrom: "none",
		lastEchoKind:       "none",
		lastOutcome:        "none",
	}
	h.detector = NewHybridDetector(DetectorConfig{EnableHighEntropy: true})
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
		Clock:      h.now,
	})
	h.audit = NewAuditStore(256)

	cfg := AirlockConfig{
		Detector:        h.detector,
		Policy:          h.policy,
		Vault:           h.vault,
		AuditSink:       h.audit,
		Logger:          slog.New(slog.NewTextHandler(io.Discard, nil)),
		SessionIDFunc:   trustedSessionFromCtx,
		MaxPayloadBytes: formalMaxPayloadBytes,
		Clock:           h.now,
		DecisionResolver: func(_ context.Context, _ string, _ PolicyDecision) DecisionChoice {
			h.mu.Lock()
			ch := h.activePlan.decisionChoice
			h.mu.Unlock()
			return ch
		},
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

func (h *airlockTraceHarness) advanceClock(d time.Duration) {
	h.clockMu.Lock()
	h.clock = h.clock.Add(d)
	h.clockMu.Unlock()
}

func (h *airlockTraceHarness) captureSnapshot() airlockSnapshot {
	now := h.now()
	vs := map[string]string{"s1": "empty", "s2": "empty"}
	h.vault.mu.RLock()
	for _, s := range []string{"s1", "s2"} {
		if sess := h.vault.sessions[s]; sess != nil {
			if h.vault.isExpired(sess, now) {
				vs[s] = "expired"
			} else if len(sess.placeholderToElem) > 0 {
				vs[s] = "live"
			}
		}
	}
	h.vault.mu.RUnlock()

	ot := map[string]string{"s1": "none", "s2": "none"}
	h.vault.opaqueTokens.mu.Lock()
	for _, s := range []string{"s1", "s2"} {
		if sess := h.vault.opaqueTokens.sessions[s]; sess != nil {
			if now.Sub(sess.lastAccessed) >= h.vault.opaqueTokens.ttl {
				ot[s] = "expired"
			} else if len(sess.tokens) > 0 {
				ot[s] = "live"
			}
		}
	}
	h.vault.opaqueTokens.mu.Unlock()

	return airlockSnapshot{
		policyMode:          string(h.policy.Config().Mode),
		orgLocked:           h.policy.HasOrgPolicy(),
		orgDisallowOverride: h.policy.DisallowCloudOverride(),
		vaultSecret:         vs,
		opaqueToken:         ot,
		upstreamCount:       int(h.upstreamCount.Load()),
		upstreamHasRaw:      h.upstreamHasRaw.Load(),
	}
}

func cloneStringMap(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func (h *airlockTraceHarness) recordStep(step airlockTraceStep, snap airlockSnapshot) {
	step.PolicyMode = snap.policyMode
	step.OrgLocked = snap.orgLocked
	step.OrgDisallowOverride = snap.orgDisallowOverride
	step.DowngradeAttempted = h.downgradeAttempted
	step.VaultSecret = cloneStringMap(snap.vaultSecret)
	step.OpaqueToken = cloneStringMap(snap.opaqueToken)
	step.ReqCount = h.reqCount
	step.ReqPhase = h.reqPhase
	step.ReqSession = h.reqSession
	step.ReqKind = h.reqKind
	step.ReqDefect = h.reqDefect
	step.ReqSecret = h.reqSecret
	step.ReqOpaque = h.reqOpaque
	step.ScanDone = h.scanDone
	step.RewrittenClean = h.rewrittenClean
	step.UpstreamCount = snap.upstreamCount
	step.UpstreamHasRaw = snap.upstreamHasRaw
	step.SsePending = h.ssePending
	step.SseOpaquePending = h.sseOpaquePending
	step.LastRehydratedFrom = h.lastRehydratedFrom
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

func (h *airlockTraceHarness) recordBool(action, field string, val bool) {
	b := val
	step := airlockTraceStep{Action: action}
	switch field {
	case "captureToken":
		step.CaptureToken = &b
	case "isSelf":
		step.IsSelf = &b
	case "cleanEOF":
		step.CleanEOF = &b
	}
	h.recordStep(step, h.captureSnapshot())
}

func (h *airlockTraceHarness) vaultPurge(s string) {
	h.vault.Purge(s)
	h.recordStep(airlockTraceStep{Action: "VaultPurge", Session: s}, h.captureSnapshot())
}

func (h *airlockTraceHarness) vaultExpire(s, target string) {
	before := h.captureSnapshot()
	h.advanceClock(formalSessionTTL + time.Second)
	after := h.captureSnapshot()
	switch target {
	case "secret":
		if before.vaultSecret[s] != "live" || after.vaultSecret[s] != "expired" || after.opaqueToken[s] != before.opaqueToken[s] {
			h.t.Fatalf("vaultExpire(%s, secret) mismatch: before=(%v,%v) after=(%v,%v)",
				s, before.vaultSecret, before.opaqueToken, after.vaultSecret, after.opaqueToken)
		}
	case "opaque":
		if before.opaqueToken[s] != "live" || after.opaqueToken[s] != "expired" || after.vaultSecret[s] != before.vaultSecret[s] {
			h.t.Fatalf("vaultExpire(%s, opaque) mismatch: before=(%v,%v) after=(%v,%v)",
				s, before.vaultSecret, before.opaqueToken, after.vaultSecret, after.opaqueToken)
		}
	case "both":
		if before.vaultSecret[s] != "live" || before.opaqueToken[s] != "live" ||
			after.vaultSecret[s] != "expired" || after.opaqueToken[s] != "expired" {
			h.t.Fatalf("vaultExpire(%s, both) mismatch: before=(%v,%v) after=(%v,%v)",
				s, before.vaultSecret, before.opaqueToken, after.vaultSecret, after.opaqueToken)
		}
	}
	h.recordStep(airlockTraceStep{Action: "VaultExpire", Session: s, Target: target}, after)
}

func (h *airlockTraceHarness) vaultExpireWithDelta(s, target string, delta time.Duration) {
	before := h.captureSnapshot()
	h.advanceClock(delta)
	after := h.captureSnapshot()
	other := otherSessionID(s)
	if after.vaultSecret[other] != before.vaultSecret[other] || after.opaqueToken[other] != before.opaqueToken[other] {
		h.t.Fatalf("vaultExpireWithDelta mutated other session %s: before=(%v,%v) after=(%v,%v)",
			other, before.vaultSecret, before.opaqueToken, after.vaultSecret, after.opaqueToken)
	}
	switch target {
	case "secret":
		if after.vaultSecret[s] != "expired" || after.opaqueToken[s] != before.opaqueToken[s] {
			h.t.Fatalf("vaultExpireWithDelta(%s, secret) mismatch: after=(%v,%v)", s, after.vaultSecret, after.opaqueToken)
		}
	case "opaque":
		if after.opaqueToken[s] != "expired" || after.vaultSecret[s] != before.vaultSecret[s] {
			h.t.Fatalf("vaultExpireWithDelta(%s, opaque) mismatch: after=(%v,%v)", s, after.vaultSecret, after.opaqueToken)
		}
	case "both":
		if after.vaultSecret[s] != "expired" || after.opaqueToken[s] != "expired" {
			h.t.Fatalf("vaultExpireWithDelta(%s, both) mismatch: after=(%v,%v)", s, after.vaultSecret, after.opaqueToken)
		}
	}
	h.recordStep(airlockTraceStep{Action: "VaultExpire", Session: s, Target: target}, after)
}

func (h *airlockTraceHarness) vaultSweep() {
	h.vault.SweepExpired()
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
	h.record("PolicyDowngradeAttempt")
}

func (h *airlockTraceHarness) checkUpstreamWireSafety(req *http.Request) string {
	if req.Header.Get(HeaderSessionID) != "" {
		h.t.Errorf("internal header %s leaked upstream", HeaderSessionID)
	}
	if req.Header.Get(HeaderDecisionChoice) != "" {
		h.t.Errorf("internal header %s leaked upstream", HeaderDecisionChoice)
	}
	var body string
	if req.Body != nil {
		raw, err := io.ReadAll(req.Body)
		if err != nil {
			h.t.Errorf("read upstream body: %v", err)
		}
		body = string(raw)
	}
	for _, secret := range []string{formalSecretMedS1, formalSecretMedS2, formalSecretHighS1, formalSecretHighS2} {
		if strings.Contains(body, secret) {
			h.upstreamHasRaw.Store(true)
		}
	}
	return body
}

func (h *airlockTraceHarness) buildUpstreamResponseBody(p airlockReqPlan) (int, string, []byte) {
	proto := p.protocol
	if proto == "" {
		proto = ProtocolAnthropicMessages
	}
	switch p.upstreamMode {
	case "error":
		return http.StatusInternalServerError, "application/json", []byte(
			fmt.Sprintf(`{"error":"upstream failed","content":[{"type":"redacted_thinking","data":%q}]}`, sessionOpaqueToken(p.session)),
		)
	case "json_oversized":
		pad := strings.Repeat("x", formalMaxPayloadBytes+256)
		return http.StatusOK, "application/json", []byte(
			fmt.Sprintf(`{"content":[{"type":"text","text":"{{EMAIL_1}} %s"},{"type":"redacted_thinking","data":%q}]}`, pad, sessionOpaqueToken(p.session)),
		)
	case "json_clean", "json_echo_self", "json_echo_forged", "":
		text := "clean assistant reply"
		switch p.upstreamMode {
		case "json_echo_self":
			ph := p.echoPlaceholder
			if ph == "" {
				ph = "{{EMAIL_1}}"
				if p.secret == "mutable_high" {
					ph = "{{SECRET_1}}"
				}
			}
			text = "echoed " + ph
		case "json_echo_forged":
			ph := p.echoPlaceholder
			if ph == "" {
				ph = "{{EMAIL_99}}"
			}
			text = "forged " + ph
		}
		switch proto {
		case ProtocolOpenAIChat:
			if p.captureToken {
				return http.StatusOK, "application/json", []byte(fmt.Sprintf(
					`{"choices":[{"index":0,"message":{"role":"assistant","content":%q,"extra_content":{"google":{"thought_signature":%q}}}}]}`,
					text, sessionOpaqueToken(p.session),
				))
			}
			return http.StatusOK, "application/json", []byte(fmt.Sprintf(
				`{"choices":[{"index":0,"message":{"role":"assistant","content":%q}}]}`, text,
			))
		case ProtocolOpenAIResponses:
			if p.captureToken {
				return http.StatusOK, "application/json", []byte(fmt.Sprintf(
					`{"output":[{"type":"reasoning","encrypted_content":%q},{"type":"message","content":[{"type":"output_text","text":%q}]}]}`,
					sessionOpaqueToken(p.session), text,
				))
			}
			return http.StatusOK, "application/json", []byte(fmt.Sprintf(
				`{"output":[{"type":"message","content":[{"type":"output_text","text":%q}]}]}`, text,
			))
		default:
			if p.captureToken {
				return http.StatusOK, "application/json", []byte(fmt.Sprintf(
					`{"content":[{"type":"redacted_thinking","data":%q},{"type":"text","text":%q}]}`,
					sessionOpaqueToken(p.session), text,
				))
			}
			return http.StatusOK, "application/json", []byte(fmt.Sprintf(
				`{"content":[{"type":"text","text":%q}]}`, text,
			))
		}
	default:
		return http.StatusOK, "application/json", []byte(`{"ok":true}`)
	}
}

func (h *airlockTraceHarness) upstreamRoundTrip(req *http.Request) (*http.Response, error) {
	body := h.checkUpstreamWireSafety(req)
	h.upstreamCount.Add(1)

	h.mu.Lock()
	p := h.activePlan
	h.mu.Unlock()

	if p.kind == "readonly" {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"data":[]}`)),
			Request:    req,
		}, nil
	}

	if p.upstreamMode == "sse" {
		pr, pw := io.Pipe()
		unblock := make(chan struct{})
		h.upstreamArrived <- upstreamArrival{body: body, unblock: unblock, sseWriter: pw}
		<-unblock
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
			Body:       pr,
			Request:    req,
		}, nil
	}

	unblock := make(chan struct{})
	h.upstreamArrived <- upstreamArrival{body: body, unblock: unblock}
	<-unblock

	status, ct, respBytes := h.buildUpstreamResponseBody(p)
	return &http.Response{
		StatusCode:    status,
		Header:        http.Header{"Content-Type": []string{ct}},
		Body:          io.NopCloser(bytes.NewReader(respBytes)),
		ContentLength: int64(len(respBytes)),
		Request:       req,
	}, nil
}

func (h *airlockTraceHarness) upstreamServeHTTP(w http.ResponseWriter, r *http.Request) {
	body := h.checkUpstreamWireSafety(r)
	h.upstreamCount.Add(1)

	h.mu.Lock()
	p := h.activePlan
	h.mu.Unlock()

	if p.kind == "readonly" {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"data":[]}`))
		return
	}

	unblock := make(chan struct{})
	h.upstreamArrived <- upstreamArrival{body: body, unblock: unblock}
	<-unblock

	status, ct, respBytes := h.buildUpstreamResponseBody(p)
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(status)
	_, _ = w.Write(respBytes)
}
