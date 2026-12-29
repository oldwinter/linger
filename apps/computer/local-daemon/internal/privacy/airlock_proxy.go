package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	// HeaderSessionID carries the session identifier scoping the reversible vault.
	HeaderSessionID = "X-Linger-Privacy-Session"
	// HeaderDecisionChoice carries an explicit owner Decision Card choice on retry.
	HeaderDecisionChoice = "X-Linger-Privacy-Decision"
	// HeaderAirlockAction reports the policy action applied to the request.
	HeaderAirlockAction = "X-Linger-Airlock-Action"
	// HeaderAirlockMaskedCount reports how many sensitive spans were masked.
	HeaderAirlockMaskedCount = "X-Linger-Airlock-Masked-Count"

	defaultMaxPayloadBytes = 16 * 1024 * 1024
)

// DecisionResolver optionally resolves a blocked PolicyDecision synchronously
// (for example, prompting a local Decision Card or consulting a cached choice).
type DecisionResolver func(ctx context.Context, sessionID string, decision PolicyDecision) DecisionChoice

type airlockContextKey int

const (
	contextKeyWireProtocol airlockContextKey = iota + 1
	contextKeyAuditEndpoint
	contextKeyRequestOrigin
)

// RequestOrigin carries trusted, runtime-verified provenance for an outbound
// cloud request inspected by Privacy Airlock. It must only be populated by
// server-side Daemon proxies from admitted Operation context, never from
// untrusted client HTTP headers.
type RequestOrigin struct {
	RoomID   string
	RunID    string
	TaskID   string
	Verified bool
}

// WithRequestOrigin attaches trusted Operation provenance to ctx so Privacy
// Airlock pending decisions and decision receipts can bind to an exact Room,
// Run, and Task without trusting client-supplied headers.
func WithRequestOrigin(ctx context.Context, origin RequestOrigin) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	sanitized := RequestOrigin{
		RoomID:   strings.TrimSpace(origin.RoomID),
		RunID:    strings.TrimSpace(origin.RunID),
		TaskID:   strings.TrimSpace(origin.TaskID),
		Verified: origin.Verified,
	}
	return context.WithValue(ctx, contextKeyRequestOrigin, sanitized)
}

// RequestOriginFromContext extracts trusted Operation provenance attached via
// WithRequestOrigin. Unverified or empty origins are rejected fail-closed.
func RequestOriginFromContext(ctx context.Context) (RequestOrigin, bool) {
	if ctx == nil {
		return RequestOrigin{}, false
	}
	origin, ok := ctx.Value(contextKeyRequestOrigin).(RequestOrigin)
	if !ok || !origin.Verified {
		return RequestOrigin{}, false
	}
	origin.RoomID = strings.TrimSpace(origin.RoomID)
	origin.RunID = strings.TrimSpace(origin.RunID)
	origin.TaskID = strings.TrimSpace(origin.TaskID)
	if origin.RoomID == "" && origin.RunID == "" && origin.TaskID == "" {
		return RequestOrigin{}, false
	}
	return origin, true
}

// WithWireProtocol attaches an explicit WireProtocol to ctx so custom upstream
// paths rewritten by a reverse proxy cannot bypass Privacy Airlock inspection.
func WithWireProtocol(ctx context.Context, proto WireProtocol) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, contextKeyWireProtocol, proto)
}

// WireProtocolFromContext extracts an explicit WireProtocol attached via WithWireProtocol.
func WireProtocolFromContext(ctx context.Context) (WireProtocol, bool) {
	if ctx == nil {
		return ProtocolUnknown, false
	}
	proto, ok := ctx.Value(contextKeyWireProtocol).(WireProtocol)
	if !ok || proto == "" || proto == ProtocolUnknown {
		return ProtocolUnknown, false
	}
	return proto, true
}

// WithAuditEndpoint attaches a secret-free logical endpoint path to ctx for audit
// records and pending decision metadata.
func WithAuditEndpoint(ctx context.Context, endpoint string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, contextKeyAuditEndpoint, endpoint)
}

// AuditEndpointFromContext extracts the logical endpoint path attached via WithAuditEndpoint.
func AuditEndpointFromContext(ctx context.Context) (string, bool) {
	if ctx == nil {
		return "", false
	}
	ep, ok := ctx.Value(contextKeyAuditEndpoint).(string)
	if !ok || strings.TrimSpace(ep) == "" {
		return "", false
	}
	return ep, true
}

// AirlockConfig configures the HTTP Privacy Airlock middleware and RoundTripper.
type AirlockConfig struct {
	Detector         *HybridDetector
	Policy           *PolicyEngine
	Vault            *Vault
	AuditSink        AuditSink
	Logger           *slog.Logger
	DecisionResolver DecisionResolver
	SessionIDFunc    func(r *http.Request) string
	// DefaultProtocol provides an explicit fallback WireProtocol for POST requests
	// targeting custom non-standard upstream paths whose suffix does not match
	// /chat/completions, /responses, or /messages.
	DefaultProtocol WireProtocol
	// LocalFallbackResolver optionally resolves a verified loopback local model
	// runtime when an owner Decision Card or policy resolves to DecisionFallbackLocal.
	// When nil, DecisionFallbackLocal fails closed with HTTP 428.
	LocalFallbackResolver LocalFallbackResolver
	// LocalFallbackTransport optionally overrides the loopback HTTP RoundTripper
	// used for local fallback requests (for example TLS test servers on 127.0.0.1).
	// Strict loopback URL validation and zero-redirect enforcement always apply.
	LocalFallbackTransport http.RoundTripper
	MaxPayloadBytes        int64
	Clock                  func() time.Time
}

type airlockCore struct {
	detector               *HybridDetector
	policy                 *PolicyEngine
	vault                  *Vault
	audit                  AuditSink
	logger                 *slog.Logger
	decisionResolver       DecisionResolver
	sessionIDFunc          func(r *http.Request) string
	defaultProtocol        WireProtocol
	localFallbackResolver  LocalFallbackResolver
	localFallbackTransport http.RoundTripper
	fallbackMetrics        localFallbackMetrics
	maxPayloadBytes        int64
	now                    func() time.Time
	seq                    atomic.Uint64
}

func newAirlockCore(cfg AirlockConfig) *airlockCore {
	detector := cfg.Detector
	if detector == nil {
		detector = NewHybridDetector(DetectorConfig{EnableHighEntropy: true})
	}
	policy := cfg.Policy
	if policy == nil {
		policy = NewPolicyEngine(DefaultPolicyConfig())
	}
	vault := cfg.Vault
	if vault == nil {
		vault = NewVault(VaultConfig{})
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	maxBytes := cfg.MaxPayloadBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxPayloadBytes
	}
	clock := cfg.Clock
	if clock == nil {
		clock = time.Now
	}
	fallbackTransport := cfg.LocalFallbackTransport
	if fallbackTransport == nil && cfg.LocalFallbackResolver != nil {
		fallbackTransport = defaultLocalFallbackLoopbackTransport()
	}
	return &airlockCore{
		detector:               detector,
		policy:                 policy,
		vault:                  vault,
		audit:                  cfg.AuditSink,
		logger:                 logger,
		decisionResolver:       cfg.DecisionResolver,
		sessionIDFunc:          cfg.SessionIDFunc,
		defaultProtocol:        cfg.DefaultProtocol,
		localFallbackResolver:  cfg.LocalFallbackResolver,
		localFallbackTransport: fallbackTransport,
		maxPayloadBytes:        maxBytes,
		now:                    clock,
	}
}

func (c *airlockCore) nextRecordID() string {
	return fmt.Sprintf("airlock-%d-%d", c.now().UnixMilli(), c.seq.Add(1))
}

func (c *airlockCore) resolveSessionID(r *http.Request) string {
	if c.sessionIDFunc != nil {
		if id := strings.TrimSpace(c.sessionIDFunc(r)); id != "" {
			return id
		}
	}
	// Never trust client-supplied X-Linger-Privacy-Session headers to prevent
	// cross-session Vault exfiltration; isolate each request when no trusted
	// SessionIDFunc is configured.
	return "req-" + c.nextRecordID()
}

func (c *airlockCore) resolveAuditEndpoint(r *http.Request) string {
	if ep, ok := AuditEndpointFromContext(r.Context()); ok {
		return ep
	}
	if r != nil && r.URL != nil {
		return r.URL.Path
	}
	return ""
}

func detectWireProtocol(path string) WireProtocol {
	switch {
	case strings.HasSuffix(path, "/chat/completions"):
		return ProtocolOpenAIChat
	case strings.HasSuffix(path, "/responses"):
		return ProtocolOpenAIResponses
	case strings.HasSuffix(path, "/messages"), strings.HasSuffix(path, "/messages/count_tokens"):
		return ProtocolAnthropicMessages
	default:
		return ProtocolUnknown
	}
}

func (c *airlockCore) resolveWireProtocol(r *http.Request) WireProtocol {
	if r == nil || r.Method != http.MethodPost {
		return ProtocolUnknown
	}
	if proto, ok := WireProtocolFromContext(r.Context()); ok {
		return proto
	}
	if r.URL != nil {
		if proto := detectWireProtocol(r.URL.Path); proto != ProtocolUnknown {
			return proto
		}
	}
	if c.defaultProtocol != "" && c.defaultProtocol != ProtocolUnknown {
		return c.defaultProtocol
	}
	return ProtocolUnknown
}

func isJSONContentType(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(trimmed)
	if err != nil {
		return false
	}
	lower := strings.ToLower(mediaType)
	return lower == "application/json" || strings.HasSuffix(lower, "+json")
}

type airlockRejection struct {
	status int
	code   string
	msg    string
	reason string
}

func (c *airlockCore) buildRejectionResponse(inspected *inspectedRequest, rej *airlockRejection) (int, []byte, map[string]string) {
	payload := map[string]any{
		"error": map[string]any{
			"code":    rej.code,
			"message": rej.msg,
			"details": map[string]any{
				"session_id": inspected.sessionID,
				"reason":     rej.reason,
			},
		},
	}
	body, _ := json.Marshal(payload)
	headers := map[string]string{
		"Content-Type":         "application/json",
		HeaderAirlockAction:    string(ActionBlock),
		HeaderSessionID:        inspected.sessionID,
		"X-Linger-Privacy-Msg": rej.reason,
	}
	return rej.status, body, headers
}

type inspectedRequest struct {
	sessionID          string
	protocol           WireProtocol
	endpoint           string
	targetHost         string
	domainClass        string
	bytesSent          int64
	rewrittenBody      []byte
	fallbackDoc        map[string]any
	action             PolicyAction
	decision           PolicyDecision
	resolved           ResolvedDecision
	maskedCount        int
	classifierUsed     bool
	classifierDegraded bool
}

func (c *airlockCore) inspectAndRewriteRequest(ctx context.Context, r *http.Request, proto WireProtocol) (*inspectedRequest, *airlockRejection, error) {
	sessionID := c.resolveSessionID(r)
	endpoint := c.resolveAuditEndpoint(r)
	targetHost, domainClass := ClassifyTargetHost(r)

	reject := func(status int, code, msg, reason string) (*inspectedRequest, *airlockRejection, error) {
		inspected := &inspectedRequest{
			sessionID:   sessionID,
			protocol:    proto,
			endpoint:    endpoint,
			targetHost:  targetHost,
			domainClass: domainClass,
			action:      ActionBlock,
			resolved: ResolvedDecision{
				Action:  ActionBlock,
				Aborted: true,
				Reason:  reason,
			},
		}
		return inspected, &airlockRejection{
			status: status,
			code:   code,
			msg:    msg,
			reason: reason,
		}, nil
	}

	// Fail closed when Airlock is active: reject compressed payloads and non-JSON
	// Content-Type so uninspected content can never bypass detection.
	if hasNonEmptyContentEncoding(r.Header) {
		return reject(
			http.StatusUnsupportedMediaType,
			"PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
			"Compressed request payloads cannot be inspected while Privacy Airlock is active.",
			"unsupported_content_encoding",
		)
	}
	ctValues := r.Header.Values("Content-Type")
	if len(ctValues) > 1 {
		return reject(
			http.StatusForbidden,
			"PRIVACY_AIRLOCK_HEADER_BLOCKED",
			"Duplicate Content-Type headers are not permitted while Privacy Airlock is active.",
			"duplicate_content_type",
		)
	}
	if len(ctValues) != 1 || !isJSONContentType(ctValues[0]) || hasDisallowedJSONContentTypeParams(ctValues[0]) {
		return reject(
			http.StatusUnsupportedMediaType,
			"PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE",
			"Only application/json request payloads are permitted while Privacy Airlock is active.",
			"unsupported_content_type",
		)
	}
	if r.Body == nil {
		return reject(
			http.StatusBadRequest,
			"PRIVACY_AIRLOCK_INVALID_JSON",
			"Request payload must be a valid JSON object while Privacy Airlock is active.",
			"invalid_json",
		)
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, c.maxPayloadBytes+1))
	_ = r.Body.Close()
	if err != nil {
		return nil, nil, err
	}
	if hasRequestTrailers(r) || hasInboundTrailers(r.Context()) {
		return reject(
			http.StatusForbidden,
			"PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED",
			"HTTP request trailers are not permitted while Privacy Airlock is active.",
			"trailer_not_allowed",
		)
	}
	if int64(len(rawBody)) > c.maxPayloadBytes {
		return reject(
			http.StatusRequestEntityTooLarge,
			"PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
			"Request payload exceeds the Privacy Airlock inspection limit.",
			"payload_too_large",
		)
	}

	doc, strictMeta, err := decodeStrictJSONObject(rawBody)
	if err != nil || doc == nil {
		// Fail closed on malformed, trailing, or non-object JSON while Airlock is active.
		return reject(
			http.StatusBadRequest,
			"PRIVACY_AIRLOCK_INVALID_JSON",
			"Request payload must be a valid JSON object while Privacy Airlock is active.",
			"invalid_json",
		)
	}

	// Collect all prompt text slots plus shadowed duplicate-key strings and inspect each one.
	trustedTokens := c.opaqueTokenCheckerForSession(sessionID)
	slots := collectPromptSlots(doc, proto, trustedTokens)
	if len(strictMeta.shadowedStrings) > 0 {
		appendReadOnlyInspectionSlots(strictMeta.shadowedStrings, &slots)
	}
	allFindings := make([]Finding, 0)
	slotFindings := make([][]Finding, len(slots))
	classifierUsed := false
	classifierDegraded := false
	orgLock := c.policy.orgLockSnapshot()

	for i, slot := range slots {
		text := slot.get()
		if text == "" {
			continue
		}
		var findings []Finding
		if slot.structuredOnly {
			findings = c.detector.detectStructuredOnly(text)
		} else {
			res := c.detector.Detect(ctx, text)
			if res.ClassifierUsed {
				classifierUsed = true
			}
			if res.ClassifierDegraded {
				classifierDegraded = true
			}
			findings = res.Findings
		}
		if orgLock != nil {
			if orgFindings := detectOrgSlotFindings(orgLock, text); len(orgFindings) > 0 {
				findings = mergeFindingsWithOrgPrecedence(findings, orgFindings, len(text))
			}
		}
		slotFindings[i] = findings
		allFindings = append(allFindings, findings...)
	}

	decision := c.policy.Evaluate(allFindings)
	// Never trust client-supplied X-Linger-Privacy-Decision headers: override
	// choices may only come from the Daemon's authenticated DecisionResolver.
	var choice DecisionChoice
	if decision.Action == ActionBlock && c.decisionResolver != nil {
		decisionCtx := WithAuditEndpoint(ctx, endpoint)
		choice = c.decisionResolver(decisionCtx, sessionID, decision)
	}
	resolved := c.policy.ApplyDecision(decision, choice)
	if resolved.FallbackLocal && len(decision.AllowedChoices) > 0 && !slices.Contains(decision.AllowedChoices, DecisionFallbackLocal) {
		resolved = ResolvedDecision{
			Action:  ActionBlock,
			Aborted: true,
			Reason:  "fallback_local_disallowed_by_policy",
		}
	}

	out := &inspectedRequest{
		sessionID:          sessionID,
		protocol:           proto,
		endpoint:           endpoint,
		targetHost:         targetHost,
		domainClass:        domainClass,
		action:             resolved.Action,
		decision:           decision,
		resolved:           resolved,
		classifierUsed:     classifierUsed,
		classifierDegraded: classifierDegraded,
	}

	var postStrictSanitizers []func()
	if resolved.Action == ActionPseudonymize {
		allowSet := make(map[EntityCategory]struct{}, len(c.policy.Config().AllowCategories))
		for _, cat := range c.policy.Config().AllowCategories {
			allowSet[cat] = struct{}{}
		}
		filteredPerSlot := make([][]Finding, len(slots))
		for i, slot := range slots {
			if len(slotFindings[i]) == 0 {
				continue
			}
			filtered := make([]Finding, 0, len(slotFindings[i]))
			for _, f := range slotFindings[i] {
				if _, allowed := allowSet[f.Category]; !allowed {
					filtered = append(filtered, f)
				}
			}
			if len(filtered) == 0 {
				continue
			}
			if slot.set == nil {
				out.action = ActionBlock
				out.resolved = ResolvedDecision{
					Action: ActionBlock, Choice: choice, Aborted: true, Reason: "unrewritable_sensitive_content",
				}
				return out, nil, nil
			}
			filteredPerSlot[i] = filtered
		}
		out.maskedCount, postStrictSanitizers = pseudonymizeFilteredSlots(c.vault, sessionID, slots, filteredPerSlot)
	}
	willForwardLocal := out.action == ActionBlock && out.resolved.FallbackLocal && c.localFallbackResolver != nil
	if (out.action != ActionBlock || willForwardLocal) && c.policy.Config().Mode == PolicyModeStrict {
		if field, opaque := findOpaqueMultimodalField(doc, proto, trustedTokens); opaque {
			return reject(
				http.StatusForbidden,
				"PRIVACY_AIRLOCK_OPAQUE_MULTIMODAL",
				"Opaque multimodal payloads cannot be statically audited while Privacy Airlock is in Strict mode.",
				"opaque_multimodal:"+field,
			)
		}
	}
	if willForwardLocal {
		if field, remote := findRemoteMultimodalFetchURL(doc); remote {
			return reject(
				http.StatusForbidden,
				CodeAirlockRemoteMediaBlocked,
				"Remote multimodal URLs cannot be fetched while routing through Privacy Airlock local fallback.",
				"remote_multimodal_url:"+field,
			)
		}
		sanitizeNonStrictDataURIs(doc, postStrictSanitizers)
		out.fallbackDoc = doc
		return out, nil, nil
	}
	if out.action != ActionBlock {
		// Sanitize covert data: URI parameters and re-serialize canonical JSON.
		sanitizeNonStrictDataURIs(doc, postStrictSanitizers)
		encoded, err := encodeCanonicalJSON(doc)
		if err != nil {
			return nil, nil, err
		}
		out.rewrittenBody = encoded
		out.bytesSent = int64(len(out.rewrittenBody))
	}
	return out, nil, nil
}

func (c *airlockCore) emitAudit(inspected *inspectedRequest, rehydratedCount int, bytesReceived int64) {
	counts := make(map[EntityCategory]int, len(inspected.decision.CategoryCounts))
	total := 0
	for cat, n := range inspected.decision.CategoryCounts {
		counts[cat] = n
		total += n
	}
	blockedReason := ""
	if inspected.action == ActionBlock {
		blockedReason = inspected.resolved.Reason
	}
	rec := AuditRecord{
		ID:                 c.nextRecordID(),
		Timestamp:          c.now(),
		SessionID:          inspected.sessionID,
		Protocol:           inspected.protocol,
		Endpoint:           inspected.endpoint,
		Action:             inspected.action,
		DecisionChoice:     inspected.resolved.Choice,
		EntityCounts:       counts,
		TotalEntities:      total,
		ClassifierUsed:     inspected.classifierUsed,
		ClassifierDegraded: inspected.classifierDegraded,
		RehydratedCount:    rehydratedCount,
		BlockedReason:      blockedReason,
	}
	if entSink, ok := c.audit.(EnterpriseAuditSink); ok {
		orgLock := c.policy.orgLockSnapshot()
		policyVersion := ""
		networkMode := ""
		if orgLock != nil {
			policyVersion = orgLock.policy.Version
			networkMode = orgLock.policy.NetworkMode
		}
		domainClass := inspected.domainClass
		if domainClass == "" {
			domainClass = DomainClassNone
		}
		entSink.RecordEnterprise(EnterpriseAuditRecord{
			AuditRecord:     rec,
			PolicyVersion:   policyVersion,
			NetworkMode:     networkMode,
			AirlockMode:     string(c.policy.Config().Mode),
			DomainClass:     domainClass,
			TargetHost:      inspected.targetHost,
			BytesSent:       inspected.bytesSent,
			BytesReceived:   max(bytesReceived, int64(0)),
			OrgPolicyLocked: orgLock != nil,
		})
	} else if c.audit != nil {
		c.audit.Record(rec)
	}
	// Structured slog telemetry: strictly metadata and counts, NEVER raw secret strings.
	c.logger.Info(
		"privacy.airlock_processed",
		"session_id", rec.SessionID,
		"protocol", string(rec.Protocol),
		"endpoint", rec.Endpoint,
		"action", string(rec.Action),
		"decision_choice", string(rec.DecisionChoice),
		"total_entities", rec.TotalEntities,
		"entity_counts", rec.EntityCounts,
		"rehydrated_count", rec.RehydratedCount,
		"classifier_used", rec.ClassifierUsed,
		"classifier_degraded", rec.ClassifierDegraded,
		"blocked_reason", rec.BlockedReason,
	)
}

func (c *airlockCore) buildBlockedResponse(inspected *inspectedRequest) (int, []byte, map[string]string) {
	status := http.StatusForbidden
	code := "PRIVACY_AIRLOCK_BLOCKED"
	msg := "Request contains restricted sensitive data and requires an owner privacy decision before leaving this computer."
	actionHeader := string(ActionBlock)

	if inspected.resolved.FallbackLocal {
		status = http.StatusPreconditionRequired
		code = "PRIVACY_AIRLOCK_FALLBACK_LOCAL"
		msg = "Request diverted to local model by owner privacy decision."
		actionHeader = string(DecisionFallbackLocal)
	}

	payload := map[string]any{
		"error": map[string]any{
			"code":    code,
			"message": msg,
			"details": map[string]any{
				"session_id":    inspected.sessionID,
				"reason":        inspected.resolved.Reason,
				"entity_counts": inspected.decision.CategoryCounts,
				"choices":       inspected.decision.AllowedChoices,
			},
		},
	}
	body, _ := json.Marshal(payload)
	headers := map[string]string{
		"Content-Type":         "application/json",
		HeaderAirlockAction:    actionHeader,
		HeaderSessionID:        inspected.sessionID,
		"X-Linger-Privacy-Msg": inspected.resolved.Reason,
	}
	return status, body, headers
}

func (c *airlockCore) rehydrateJSONBody(sessionID string, proto WireProtocol, body []byte) ([]byte, int) {
	if c.vault == nil || !c.vault.HasSession(sessionID) || len(body) == 0 {
		return body, 0
	}
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil {
		return body, 0
	}
	slots := collectResponseSlots(doc, proto)
	total := 0
	for _, slot := range slots {
		text := slot.get()
		if text == "" {
			continue
		}
		var (
			restored string
			count    int
		)
		if slot.jsonStringEscape {
			restored, count = c.vault.RehydrateJSONStringText(sessionID, text)
		} else {
			restored, count = c.vault.RehydrateText(sessionID, text)
		}
		if count > 0 {
			slot.set(restored)
			total += count
		}
	}
	if total == 0 {
		return body, 0
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return body, 0
	}
	return encoded, total
}

// AirlockRoundTripper wraps an http.RoundTripper so outbound cloud requests pass
// through the Privacy Airlock and inbound JSON or SSE responses are transparently
// re-hydrated before reaching the caller. It plugs directly into localmodels.byokPathProxy.
type AirlockRoundTripper struct {
	next http.RoundTripper
	core *airlockCore
}

// NewAirlockRoundTripper creates a Privacy Airlock http.RoundTripper wrapper.
func NewAirlockRoundTripper(next http.RoundTripper, cfg AirlockConfig) *AirlockRoundTripper {
	if next == nil {
		next = http.DefaultTransport
	}
	return &AirlockRoundTripper{
		next: next,
		core: newAirlockCore(cfg),
	}
}

// LocalFallbackMetrics returns secret-free counters for local fallback routing.
func (t *AirlockRoundTripper) LocalFallbackMetrics() LocalFallbackMetricsSnapshot {
	if t == nil || t.core == nil {
		return LocalFallbackMetricsSnapshot{}
	}
	return t.core.fallbackMetrics.snapshot()
}

// CloseIdleConnections closes idle connections on both the cloud and loopback
// local-fallback transports.
func (t *AirlockRoundTripper) CloseIdleConnections() {
	if t == nil {
		return
	}
	if idler, ok := t.next.(closeIdler); ok {
		idler.CloseIdleConnections()
	}
	if t.core != nil {
		t.core.closeIdleLocalConnections()
	}
}

func isSafeReadOnlyMethod(method string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	default:
		return false
	}
}

func (c *airlockCore) rejectUnsupportedProtocol(r *http.Request) (*inspectedRequest, *airlockRejection) {
	sessionID := c.resolveSessionID(r)
	endpoint := c.resolveAuditEndpoint(r)
	targetHost, domainClass := ClassifyTargetHost(r)
	reason := "unsupported_protocol"
	msg := "Wire protocol is not supported by Privacy Airlock; forwarding blocked fail-closed."
	if strings.HasPrefix(strings.ToLower(endpoint), "/v1beta/") || strings.EqualFold(endpoint, "/v1beta") {
		reason = "unsupported_protocol_gemini"
		msg = "Privacy Airlock does not yet support the Gemini wire protocol; forwarding blocked fail-closed."
	}
	inspected := &inspectedRequest{
		sessionID:   sessionID,
		protocol:    ProtocolUnknown,
		endpoint:    endpoint,
		targetHost:  targetHost,
		domainClass: domainClass,
		action:      ActionBlock,
		resolved: ResolvedDecision{
			Action:  ActionBlock,
			Aborted: true,
			Reason:  reason,
		},
	}
	rej := &airlockRejection{
		status: http.StatusForbidden,
		code:   "PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL",
		msg:    msg,
		reason: reason,
	}
	return inspected, rej
}

// RoundTrip implements http.RoundTripper.
func (t *AirlockRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if t.core.policy.Config().Mode == PolicyModeOff {
		return t.next.RoundTrip(clonePassthroughRequest(req, false))
	}
	bodyGuard := newRoundTripBodyGuard(req)
	defer bodyGuard.releaseIfOwned()

	boundary := t.core.guardHTTPBoundary(nil, req)
	if boundary.ctxErr != nil {
		return nil, bodyGuard.abortPeek(boundary)
	}
	if boundary.rej != nil {
		resp := t.core.syntheticRejectionResponse(req, boundary.inspected, boundary.rej)
		if boundary.closeConn {
			resp.Header.Set("Connection", "close")
			resp.Close = true
		}
		return resp, nil
	}
	proto := t.core.resolveWireProtocol(req)
	if proto == ProtocolUnknown {
		if isSafeReadOnlyMethod(req.Method) {
			return t.next.RoundTrip(bodyGuard.cloneForPassthrough(req, boundary.bodyConsumed))
		}
		inspected, rej := t.core.rejectUnsupportedProtocol(req)
		return t.core.syntheticRejectionResponse(req, inspected, rej), nil
	}

	inspected, rej, err := t.core.inspectAndRewriteRequest(req.Context(), bodyGuard.shallowRequestWithManagedBody(req), proto)
	if err != nil {
		return nil, err
	}
	if rej == nil && (hasRequestTrailers(req) || hasInboundTrailers(req.Context())) {
		inspected, rej = t.core.buildGuardRejection(
			req, proto, http.StatusForbidden,
			"PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED",
			"HTTP request trailers are not permitted while Privacy Airlock is active.",
			"trailer_not_allowed",
		)
	}
	if rej != nil {
		resp := t.core.syntheticRejectionResponse(req, inspected, rej)
		if rej.reason == "trailer_not_allowed" || rej.reason == "upgrade_not_allowed" || rej.reason == "duplicate_content_type" {
			resp.Header.Set("Connection", "close")
			resp.Close = true
		}
		return resp, nil
	}

	if inspected.action == ActionBlock {
		if inspected.resolved.FallbackLocal && t.core.localFallbackResolver != nil {
			return t.core.roundTripLocalFallback(req, inspected)
		}
		t.core.emitAudit(inspected, 0, 0)
		status, body, headers := t.core.buildBlockedResponse(inspected)
		return buildSyntheticResponse(req, status, body, headers), nil
	}

	// Strip internal airlock headers and client Accept-Encoding so Go's Transport
	// transparently decompresses upstream responses for placeholder re-hydration.
	outReq := cloneRewrittenRequest(req, inspected.rewrittenBody)

	resp, err := t.next.RoundTrip(outReq)
	if err != nil {
		t.core.emitAudit(inspected, 0, 0)
		return nil, err
	}

	resp.Header.Set(HeaderAirlockAction, string(inspected.action))
	resp.Header.Set(HeaderSessionID, inspected.sessionID)
	resp.Header.Set(HeaderAirlockMaskedCount, strconv.Itoa(inspected.maskedCount))

	needsRehydration := t.core.vault.HasSession(inspected.sessionID)
	captureTokens := resp.StatusCode >= http.StatusOK && resp.StatusCode < http.StatusMultipleChoices &&
		t.core.shouldCaptureOpaqueTokens(proto)
	if !needsRehydration && !captureTokens {
		t.core.emitAudit(inspected, 0, max(resp.ContentLength, int64(0)))
		return resp, nil
	}

	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(ct, "text/event-stream") {
		if !needsRehydration {
			resp.Body = &opaqueTokenCaptureReadCloser{
				src:      resp.Body,
				observer: newOpaqueTokenSSEObserver(t.core.vault, inspected.sessionID, proto),
				onDone: func(bytesRead int64) {
					t.core.emitAudit(inspected, 0, bytesRead)
				},
			}
			return resp, nil
		}
		resp.Header.Del("Content-Length")
		resp.ContentLength = -1
		sseSrc := resp.Body
		if captureTokens {
			sseSrc = &opaqueTokenCaptureReadCloser{
				src:      resp.Body,
				observer: newOpaqueTokenSSEObserver(t.core.vault, inspected.sessionID, proto),
			}
		}
		countedBody := &countingReadCloser{src: sseSrc}
		resp.Body = NewRehydratingSSEReader(
			countedBody,
			t.core.vault,
			inspected.sessionID,
			proto,
			func(rehydratedCount int) {
				t.core.emitAudit(inspected, rehydratedCount, countedBody.Count())
			},
		)
		return resp, nil
	}

	if strings.Contains(ct, "application/json") || isJSONContentType(ct) {
		rawResp, readErr := io.ReadAll(io.LimitReader(resp.Body, t.core.maxPayloadBytes+1))
		if readErr != nil {
			_ = resp.Body.Close()
			t.core.emitAudit(inspected, 0, 0)
			return nil, readErr
		}
		if int64(len(rawResp)) > t.core.maxPayloadBytes {
			// Oversized JSON response exceeds buffering budget: stream raw bytes
			// through without truncation or unbounded RAM allocation.
			resp.Body = &multiReadCloser{
				Reader: io.MultiReader(bytes.NewReader(rawResp), resp.Body),
				closer: resp.Body,
			}
			t.core.emitAudit(inspected, 0, max(resp.ContentLength, int64(len(rawResp))))
			return resp, nil
		}
		_ = resp.Body.Close()
		if captureTokens {
			t.core.captureOpaqueTokensFromJSON(inspected.sessionID, proto, rawResp)
		}
		rehydrated := rawResp
		count := 0
		if needsRehydration {
			rehydrated, count = t.core.rehydrateJSONBody(inspected.sessionID, proto, rawResp)
		}
		resp.Body = io.NopCloser(bytes.NewReader(rehydrated))
		resp.ContentLength = int64(len(rehydrated))
		resp.Header.Set("Content-Length", strconv.Itoa(len(rehydrated)))
		t.core.emitAudit(inspected, count, int64(len(rawResp)))
		return resp, nil
	}

	t.core.emitAudit(inspected, 0, max(resp.ContentLength, int64(0)))
	return resp, nil
}

// AirlockHandler wraps an http.Handler (such as an httputil.ReverseProxy) with
// the Privacy Airlock for both JSON and streaming SSE responses.
type AirlockHandler struct {
	next http.Handler
	core *airlockCore
}

// NewAirlockHandler creates a Privacy Airlock http.Handler middleware.
func NewAirlockHandler(next http.Handler, cfg AirlockConfig) *AirlockHandler {
	return &AirlockHandler{
		next: next,
		core: newAirlockCore(cfg),
	}
}

// LocalFallbackMetrics returns secret-free counters for local fallback routing.
func (h *AirlockHandler) LocalFallbackMetrics() LocalFallbackMetricsSnapshot {
	if h == nil || h.core == nil {
		return LocalFallbackMetricsSnapshot{}
	}
	return h.core.fallbackMetrics.snapshot()
}

// CloseIdleConnections closes any idle connections held by the loopback
// local-fallback transport.
func (h *AirlockHandler) CloseIdleConnections() {
	if h != nil && h.core != nil {
		h.core.closeIdleLocalConnections()
	}
}

func buildSyntheticResponse(req *http.Request, status int, body []byte, headers map[string]string) *http.Response {
	hdr := make(http.Header, len(headers))
	for k, v := range headers {
		hdr.Set(k, v)
	}
	return &http.Response{
		StatusCode:    status,
		Status:        fmt.Sprintf("%d %s", status, http.StatusText(status)),
		Header:        hdr,
		Body:          io.NopCloser(bytes.NewReader(body)),
		ContentLength: int64(len(body)),
		Request:       req,
	}
}

// ServeHTTP implements http.Handler.
func (h *AirlockHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.core.policy.Config().Mode == PolicyModeOff {
		h.next.ServeHTTP(w, clonePassthroughRequest(r, false))
		return
	}
	boundary := h.core.guardHTTPBoundary(w, r)
	if boundary.ctxErr != nil {
		handleReadOnlyBodyTimeout(w, r, boundary.peekDone)
		return
	}
	if boundary.rej != nil {
		h.core.writeBoundaryRejection(w, r, boundary)
		return
	}
	proto := h.core.resolveWireProtocol(r)
	if proto == ProtocolUnknown {
		if isSafeReadOnlyMethod(r.Method) {
			h.next.ServeHTTP(w, clonePassthroughRequest(r, boundary.bodyConsumed))
			return
		}
		inspected, rej := h.core.rejectUnsupportedProtocol(r)
		h.core.writeRequestRejection(w, r, inspected, rej)
		return
	}

	inspected, rej, err := h.core.inspectAndRewriteRequest(r.Context(), r, proto)
	if err != nil {
		writeBadPayloadRejection(w, r)
		return
	}
	if rej != nil {
		if rej.reason == "trailer_not_allowed" || rej.reason == "upgrade_not_allowed" || rej.reason == "duplicate_content_type" {
			w.Header().Set("Connection", "close")
		}
		h.core.writeRequestRejection(w, r, inspected, rej)
		return
	}

	if inspected.action == ActionBlock {
		if inspected.resolved.FallbackLocal && h.core.localFallbackResolver != nil {
			h.core.serveLocalFallbackHTTP(w, r, inspected)
			return
		}
		h.core.emitAudit(inspected, 0, 0)
		status, body, headers := h.core.buildBlockedResponse(inspected)
		for k, v := range headers {
			w.Header().Set(k, v)
		}
		w.WriteHeader(status)
		_, _ = w.Write(body)
		return
	}

	outReq := cloneRewrittenRequest(r, inspected.rewrittenBody)

	needsRehydration := h.core.vault.HasSession(inspected.sessionID)
	captureTokens := h.core.shouldCaptureOpaqueTokens(proto)
	if !needsRehydration && !captureTokens {
		w.Header().Set(HeaderAirlockAction, string(inspected.action))
		w.Header().Set(HeaderSessionID, inspected.sessionID)
		w.Header().Set(HeaderAirlockMaskedCount, strconv.Itoa(inspected.maskedCount))
		h.next.ServeHTTP(w, outReq)
		h.core.emitAudit(inspected, 0, 0)
		return
	}

	// Stream-aware response interceptor: passes SSE chunks incrementally while
	// buffering JSON responses cleanly so Content-Length stays accurate.
	sw := &airlockResponseWriter{
		dst:              w,
		core:             h.core,
		inspected:        inspected,
		proto:            proto,
		header:           make(http.Header),
		status:           http.StatusOK,
		needsRehydration: needsRehydration,
		captureTokens:    captureTokens,
	}
	h.next.ServeHTTP(sw, outReq)
	sw.finish()
}

type multiReadCloser struct {
	io.Reader
	closer io.Closer
}

func (m *multiReadCloser) Close() error {
	if m.closer != nil {
		return m.closer.Close()
	}
	return nil
}

type airlockResponseWriter struct {
	dst              http.ResponseWriter
	core             *airlockCore
	inspected        *inspectedRequest
	proto            WireProtocol
	header           http.Header
	status           int
	wroteHeader      bool
	isSSE            bool
	streamingRaw     bool
	needsRehydration bool
	captureTokens    bool
	writeFailed      bool
	sse              *SSERehydrator
	tokenObserver    *opaqueTokenSSEObserver
	jsonBuf          bytes.Buffer
	bytesReceived    int64
	flusher          http.Flusher
}

func (w *airlockResponseWriter) Header() http.Header {
	return w.header
}

func (w *airlockResponseWriter) maxBufferBytes() int64 {
	if w.core != nil && w.core.maxPayloadBytes > 0 {
		return w.core.maxPayloadBytes
	}
	return defaultMaxPayloadBytes
}

func (w *airlockResponseWriter) setAirlockHeaders(dst http.Header) {
	if w.inspected == nil {
		return
	}
	dst.Set(HeaderAirlockAction, string(w.inspected.action))
	dst.Set(HeaderSessionID, w.inspected.sessionID)
	dst.Set(HeaderAirlockMaskedCount, strconv.Itoa(w.inspected.maskedCount))
}

func (w *airlockResponseWriter) spillRawToDest() error {
	w.streamingRaw = true
	copyHeaders(w.dst.Header(), w.header)
	w.setAirlockHeaders(w.dst.Header())
	w.dst.WriteHeader(w.status)
	if f, ok := w.dst.(http.Flusher); ok {
		w.flusher = f
	}
	if w.jsonBuf.Len() > 0 {
		buffered := w.jsonBuf.Bytes()
		if _, err := w.dst.Write(buffered); err != nil {
			w.jsonBuf.Reset()
			return err
		}
		w.jsonBuf.Reset()
	}
	return nil
}

func (w *airlockResponseWriter) WriteHeader(code int) {
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	w.status = code
	ct := strings.ToLower(w.header.Get("Content-Type"))
	if strings.Contains(ct, "text/event-stream") {
		w.isSSE = true
		if w.needsRehydration {
			w.sse = NewSSERehydrator(w.core.vault, w.inspected.sessionID, w.proto)
		}
		if w.captureTokens && code >= http.StatusOK && code < http.StatusMultipleChoices {
			w.tokenObserver = newOpaqueTokenSSEObserver(w.core.vault, w.inspected.sessionID, w.proto)
		}
		copyHeaders(w.dst.Header(), w.header)
		w.dst.Header().Del("Content-Length")
		w.setAirlockHeaders(w.dst.Header())
		w.dst.WriteHeader(code)
		if f, ok := w.dst.(http.Flusher); ok {
			w.flusher = f
		}
		return
	}
	if !strings.Contains(ct, "application/json") && !isJSONContentType(ct) {
		w.streamingRaw = true
		copyHeaders(w.dst.Header(), w.header)
		w.setAirlockHeaders(w.dst.Header())
		w.dst.WriteHeader(code)
		if f, ok := w.dst.(http.Flusher); ok {
			w.flusher = f
		}
	}
}

func (w *airlockResponseWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		if w.header.Get("Content-Type") == "" {
			w.header.Set("Content-Type", http.DetectContentType(p))
		}
		w.WriteHeader(http.StatusOK)
	}
	w.bytesReceived += int64(len(p))
	if w.isSSE {
		if w.tokenObserver != nil {
			w.tokenObserver.Write(p)
		}
		if w.sse != nil {
			out := w.sse.ProcessChunk(string(p))
			if out != "" {
				if _, err := io.WriteString(w.dst, out); err != nil {
					w.writeFailed = true
					return 0, err
				}
			}
			return len(p), nil
		}
		n, err := w.dst.Write(p)
		if err != nil {
			w.writeFailed = true
		}
		return n, err
	}
	if w.streamingRaw {
		return w.dst.Write(p)
	}
	if int64(w.jsonBuf.Len())+int64(len(p)) > w.maxBufferBytes() {
		if err := w.spillRawToDest(); err != nil {
			return 0, err
		}
		return w.dst.Write(p)
	}
	return w.jsonBuf.Write(p)
}

func (w *airlockResponseWriter) Flush() {
	if (w.isSSE || w.streamingRaw) && w.flusher != nil {
		w.flusher.Flush()
	}
}

func (w *airlockResponseWriter) finish() {
	if w.isSSE {
		if w.tokenObserver != nil {
			w.tokenObserver.Finish(!w.writeFailed)
		}
		rehydratedCount := 0
		if w.sse != nil {
			if tail := w.sse.Flush(); tail != "" {
				_, _ = io.WriteString(w.dst, tail)
			}
			rehydratedCount = w.sse.RehydratedCount()
		}
		if w.flusher != nil {
			w.flusher.Flush()
		}
		w.core.emitAudit(w.inspected, rehydratedCount, w.bytesReceived)
		return
	}
	if w.streamingRaw {
		if w.flusher != nil {
			w.flusher.Flush()
		}
		w.core.emitAudit(w.inspected, 0, w.bytesReceived)
		return
	}
	raw := w.jsonBuf.Bytes()
	rehydratedCount := 0
	ct := strings.ToLower(w.header.Get("Content-Type"))
	if strings.Contains(ct, "application/json") || isJSONContentType(ct) {
		if w.captureTokens && w.status >= http.StatusOK && w.status < http.StatusMultipleChoices {
			w.core.captureOpaqueTokensFromJSON(w.inspected.sessionID, w.proto, raw)
		}
		if w.needsRehydration {
			raw, rehydratedCount = w.core.rehydrateJSONBody(w.inspected.sessionID, w.proto, raw)
		}
	}
	copyHeaders(w.dst.Header(), w.header)
	w.setAirlockHeaders(w.dst.Header())
	w.dst.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.dst.WriteHeader(w.status)
	_, _ = w.dst.Write(raw)
	w.core.emitAudit(w.inspected, rehydratedCount, w.bytesReceived)
}

func copyHeaders(dst, src http.Header) {
	for k, vals := range src {
		dst[k] = append([]string(nil), vals...)
	}
}

type textSlot struct {
	get              func() string
	set              func(string) // nil for decoded views that cannot update their parent
	jsonStringEscape bool
	structuredOnly   bool
}

// collectResponseSlots extracts mutable text references inside non-streaming JSON
// responses from OpenAI Chat, OpenAI Responses, and Anthropic Messages endpoints.
func collectResponseSlots(doc map[string]any, proto WireProtocol) []textSlot {
	var slots []textSlot
	addMapKey := func(m map[string]any, key string, jsonEscape bool) {
		if _, ok := m[key].(string); ok {
			slots = append(slots, textSlot{
				get:              func() string { return m[key].(string) },
				set:              func(v string) { m[key] = v },
				jsonStringEscape: jsonEscape,
			})
		}
	}

	if metaVal, hasMeta := doc["metadata"]; hasMeta {
		if _, ok := metaVal.(string); ok {
			addMapKey(doc, "metadata", false)
		} else {
			collectAllStrings(metaVal, &slots)
		}
	}

	switch proto {
	case ProtocolOpenAIChat:
		if choices, ok := doc["choices"].([]any); ok {
			for _, chAny := range choices {
				ch, ok := chAny.(map[string]any)
				if !ok {
					continue
				}
				if msg, ok := ch["message"].(map[string]any); ok {
					addMapKey(msg, "content", false)
					addMapKey(msg, "reasoning_content", false)
					addMapKey(msg, "reasoning", false)
					addMapKey(msg, "refusal", false)
					if fc, ok := msg["function_call"].(map[string]any); ok {
						addMapKey(fc, "arguments", true)
					}
					if tcs, ok := msg["tool_calls"].([]any); ok {
						for _, tcAny := range tcs {
							if tc, ok := tcAny.(map[string]any); ok {
								if fn, ok := tc["function"].(map[string]any); ok {
									addMapKey(fn, "arguments", true)
								}
							}
						}
					}
				}
			}
		}
	case ProtocolOpenAIResponses:
		addMapKey(doc, "output_text", false)
		if outputs, ok := doc["output"].([]any); ok {
			for _, itemAny := range outputs {
				item, ok := itemAny.(map[string]any)
				if !ok {
					continue
				}
				addMapKey(item, "arguments", true)
				addMapKey(item, "text", false)
				addMapKey(item, "refusal", false)
				if content, ok := item["content"].([]any); ok {
					for _, partAny := range content {
						if part, ok := partAny.(map[string]any); ok {
							addMapKey(part, "text", false)
							addMapKey(part, "refusal", false)
						}
					}
				}
				if summary, ok := item["summary"].([]any); ok {
					for _, partAny := range summary {
						if part, ok := partAny.(map[string]any); ok {
							addMapKey(part, "text", false)
						}
					}
				}
			}
		}
	case ProtocolAnthropicMessages:
		if content, ok := doc["content"].([]any); ok {
			for _, blockAny := range content {
				block, ok := blockAny.(map[string]any)
				if !ok {
					continue
				}
				addMapKey(block, "text", false)
				addMapKey(block, "thinking", false)
				if inputObj, ok := block["input"].(map[string]any); ok {
					collectAllStrings(inputObj, &slots)
				}
			}
		}
	}
	return slots
}

func collectAllStrings(v any, slots *[]textSlot) {
	switch typed := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, origKey := range keys {
			currentKey := origKey
			val := typed[origKey]
			if _, ok := val.(string); ok {
				*slots = append(*slots, textSlot{
					get: func() string {
						s, _ := typed[currentKey].(string)
						return s
					},
					set: func(nv string) {
						typed[currentKey] = nv
					},
				})
			} else {
				collectAllStrings(val, slots)
			}
			*slots = append(*slots, textSlot{
				get: func() string { return currentKey },
				set: func(nv string) {
					if nv == currentKey {
						return
					}
					entryVal := typed[currentKey]
					delete(typed, currentKey)
					targetKey := nv
					if _, exists := typed[targetKey]; exists {
						for suffix := 2; ; suffix++ {
							candidate := fmt.Sprintf("%s_%d", nv, suffix)
							if _, taken := typed[candidate]; !taken {
								targetKey = candidate
								break
							}
						}
					}
					typed[targetKey] = entryVal
					currentKey = targetKey
				},
			})
		}
	case []any:
		for i, item := range typed {
			idx := i
			if _, ok := item.(string); ok {
				*slots = append(*slots, textSlot{
					get: func() string { return typed[idx].(string) },
					set: func(nv string) { typed[idx] = nv },
				})
			} else {
				collectAllStrings(item, slots)
			}
		}
	}
}
