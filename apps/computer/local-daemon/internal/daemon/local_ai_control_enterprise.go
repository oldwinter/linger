package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	transportpkg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	privatefspkg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

const (
	orgPolicyFileName           = "org-policy.json"
	orgPolicyFileSchema         = "linger.privacy-org-policy/v1"
	enterpriseAuditBatchSchema  = "lingerx.audit_ingest.v1"
	enterpriseAuditEventAirlock = "airlock.decision"
	enterpriseAuditEventViolate = "policy.violation"

	defaultAuditBatchSize        = 32
	maxAuditBatchSize            = 256
	defaultAuditQueueSize        = 1024
	defaultAuditFlushInterval    = 5 * time.Second
	defaultAuditRequestTimeout   = 5 * time.Second
	defaultAuditInitialBackoff   = 1 * time.Second
	defaultAuditMaxBackoff       = 60 * time.Second
	defaultAuditMaxRetries       = 4
	defaultAuditDegradeCooldown  = 5 * time.Minute
	maxAuditResponseDrainBytes   = 16 * 1024
	maxAuditShortFieldBytes      = 128
	maxAuditAttrValueBytes       = 256
	maxAuditHostBytes            = 253
	maxAuditAttributesPerEvent   = 16
	errorCodeOrgPolicyInvalid    = "ORG_POLICY_INVALID"
	actionUpdateOrgPolicy        = "update_org_policy"
	actionOrgPolicyStatus        = "org_policy_status"
	actionFlushEnterpriseAudit   = "flush_enterprise_audit"
	enterpriseAuditIngestPathFmt = "/v0/tenants/%s/enterprise/audit-events/ingest"
)

var (
	auditSafeCategoryRe = regexp.MustCompile(`^[A-Z][A-Z0-9_-]{0,63}$`)
	auditSecretPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----`),
		regexp.MustCompile(`(?i)\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`),
		regexp.MustCompile(`\beyJ[0-9A-Za-z_-]{10,}\.eyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\b`),
		regexp.MustCompile(`\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[pou]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b`),
	}
	auditAllowedAttrKeys = map[string]bool{
		"airlock_mode":    true,
		"decision":        true,
		"policy_field":    true,
		"policy_version":  true,
		"reason_code":     true,
		"rule_count":      true,
		"session_id":      true,
		"target_category": true,
	}
)

// OrgPolicyControlError represents a structured validation error returned by
// enterprise local_ai_control actions.
type OrgPolicyControlError struct {
	Code      string
	Message   string
	Retryable bool
}

// Error implements error.
func (e *OrgPolicyControlError) Error() string {
	if e == nil {
		return errorCodeOrgPolicyInvalid
	}
	return e.Message
}

func classifyLocalAiControlErrorWithEnterprise(err error) (code, message string, retryable bool) {
	var lockErr *privacy.OrgPolicyLockedError
	if errors.As(err, &lockErr) {
		return lockErr.Code, lockErr.Error(), false
	}
	var persistErr *AirlockPersistError
	if errors.As(err, &persistErr) {
		code := persistErr.Code
		if code == "" {
			code = errorCodeAirlockPersistFailed
		}
		return code, persistErr.Error(), true
	}
	var orgErr *OrgPolicyControlError
	if errors.As(err, &orgErr) {
		return orgErr.Code, orgErr.Message, orgErr.Retryable
	}
	return classifyLocalAiControlError(err)
}

type storedOrgPolicy struct {
	Schema    string            `json:"schema"`
	OrgPolicy privacy.OrgPolicy `json:"org_policy"`
}

type localAiControlEnterprise struct {
	orgPolicy          *privacy.OrgPolicy
	uploader           *EnterpriseAuditUploader
	tenantID           string
	actorID            string
	controlPlaneOrigin string
	controlPlaneToken  string
}

func (c *LocalAiController) ensureEnterpriseLocked() *localAiControlEnterprise {
	if c.enterprise == nil {
		c.enterprise = &localAiControlEnterprise{}
	}
	return c.enterprise
}

// AuditCategoryCounts maps uppercase sensitive entity categories to counts.
type AuditCategoryCounts = map[string]int

// EnterpriseAuditUploadEvent is one strictly secret-free compliance record
// submitted in batches to TeamHub's hash-chained enterprise audit ledger.
type EnterpriseAuditUploadEvent struct {
	EventID                string              `json:"event_id"`
	TenantID               string              `json:"tenant_id,omitempty"`
	EventType              string              `json:"event_type"`
	OccurredAt             string              `json:"occurred_at"`
	ActorID                string              `json:"actor_id,omitempty"`
	ComputerID             string              `json:"computer_id,omitempty"`
	Action                 string              `json:"action"`
	Outcome                string              `json:"outcome"`
	PolicyVersion          string              `json:"policy_version,omitempty"`
	NetworkMode            string              `json:"network_mode,omitempty"`
	DomainClass            string              `json:"domain_class"`
	TargetHost             string              `json:"target_host,omitempty"`
	BytesSent              int64               `json:"bytes_sent"`
	BytesReceived          int64               `json:"bytes_received"`
	RedactedTotal          int                 `json:"redacted_total"`
	RedactedCategoryCounts AuditCategoryCounts `json:"redacted_category_counts,omitempty"`
	AirgapLocked           bool                `json:"airgap_locked"`
	Attributes             map[string]string   `json:"attributes,omitempty"`
}

// EnterpriseAuditBatchRequest is the batch ingest envelope POSTed to TeamHub.
type EnterpriseAuditBatchRequest struct {
	SchemaVersion string                       `json:"schema_version"`
	ComputerID    string                       `json:"computer_id,omitempty"`
	Events        []EnterpriseAuditUploadEvent `json:"events"`
}

// EnterpriseAuditUploaderConfig configures the background batch audit uploader.
type EnterpriseAuditUploaderConfig struct {
	EndpointURL           string
	BaseURL               string
	TenantID              string
	ActorID               string
	ComputerID            string
	BearerToken           string
	HTTPClient            *http.Client
	BatchSize             int
	MaxQueueSize          int
	FlushInterval         time.Duration
	RequestTimeout        time.Duration
	InitialBackoff        time.Duration
	MaxBackoff            time.Duration
	MaxRetries            int
	SilentDegradeCooldown time.Duration
	Clock                 func() time.Time
	Logger                *slog.Logger
}

// EnterpriseAuditUploaderStats reports non-secret operational metrics for the uploader.
type EnterpriseAuditUploaderStats struct {
	Configured        bool   `json:"configured"`
	Degraded          bool   `json:"degraded"`
	Queued            int    `json:"queued"`
	Uploaded          int64  `json:"uploaded"`
	Dropped           int64  `json:"dropped"`
	Retries           int64  `json:"retries"`
	DegradedResponses int64  `json:"degraded_responses"`
	LastStatusCode    int    `json:"last_status_code,omitempty"`
	LastUploadAt      string `json:"last_upload_at,omitempty"`
}

// EnterpriseAuditUploader reliably batches and uploads zero-plaintext
// compliance audit records to TeamHub with exponential backoff and silent
// non-enterprise 404/403/501 degradation so inference is never blocked.
type EnterpriseAuditUploader struct {
	endpointURL     string
	computerID      string
	bearerToken     string
	client          *http.Client
	batchSize       int
	maxQueueSize    int
	flushInterval   time.Duration
	requestTimeout  time.Duration
	initialBackoff  time.Duration
	maxBackoff      time.Duration
	maxRetries      int
	degradeCooldown time.Duration
	now             func() time.Time
	logger          *slog.Logger

	mu                sync.Mutex
	queue             []EnterpriseAuditUploadEvent
	degraded          bool
	degradedUntil     time.Time
	degradeLogged     bool
	uploadedCount     int64
	droppedCount      int64
	retryCount        int64
	degradedResponses int64
	lastStatusCode    int
	lastUploadAt      time.Time
	started           bool
	closed            bool

	wakeCh    chan struct{}
	stopCh    chan struct{}
	stopOnce  sync.Once
	wg        sync.WaitGroup
	flushLock sync.Mutex
}

// NewEnterpriseAuditUploader constructs a non-blocking batch audit uploader.
func NewEnterpriseAuditUploader(cfg EnterpriseAuditUploaderConfig) *EnterpriseAuditUploader {
	endpoint := strings.TrimSpace(cfg.EndpointURL)
	if endpoint == "" {
		base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
		tenantID := url.PathEscape(strings.TrimSpace(cfg.TenantID))
		if base != "" && tenantID != "" {
			endpoint = base + fmt.Sprintf(enterpriseAuditIngestPathFmt, tenantID)
		}
	}
	batchSize := min(max(cfg.BatchSize, 0), maxAuditBatchSize)
	if batchSize == 0 {
		batchSize = defaultAuditBatchSize
	}
	maxQueue := cfg.MaxQueueSize
	if maxQueue <= 0 {
		maxQueue = defaultAuditQueueSize
	}
	flushInterval := defaultDuration(cfg.FlushInterval, defaultAuditFlushInterval)
	reqTimeout := defaultDuration(cfg.RequestTimeout, defaultAuditRequestTimeout)
	initBackoff := defaultDuration(cfg.InitialBackoff, defaultAuditInitialBackoff)
	maxBackoff := max(defaultDuration(cfg.MaxBackoff, defaultAuditMaxBackoff), initBackoff)
	maxRetries := cfg.MaxRetries
	if maxRetries < 0 {
		maxRetries = defaultAuditMaxRetries
	}
	degradeCooldown := defaultDuration(cfg.SilentDegradeCooldown, defaultAuditDegradeCooldown)
	clock := cfg.Clock
	if clock == nil {
		clock = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: reqTimeout}
	}
	return &EnterpriseAuditUploader{
		endpointURL:     endpoint,
		computerID:      strings.TrimSpace(cfg.ComputerID),
		bearerToken:     strings.TrimSpace(cfg.BearerToken),
		client:          client,
		batchSize:       batchSize,
		maxQueueSize:    maxQueue,
		flushInterval:   flushInterval,
		requestTimeout:  reqTimeout,
		initialBackoff:  initBackoff,
		maxBackoff:      maxBackoff,
		maxRetries:      maxRetries,
		degradeCooldown: degradeCooldown,
		now:             clock,
		logger:          logger,
		queue:           make([]EnterpriseAuditUploadEvent, 0, min(batchSize, maxQueue)),
		wakeCh:          make(chan struct{}, 1),
		stopCh:          make(chan struct{}),
	}
}

// Start launches the background batch flush loop if not already started.
func (u *EnterpriseAuditUploader) Start() {
	if u == nil || u.endpointURL == "" {
		return
	}
	u.mu.Lock()
	if u.started || u.closed {
		u.mu.Unlock()
		return
	}
	u.started = true
	u.wg.Add(1)
	u.mu.Unlock()

	go u.runLoop()
}

// Close stops the background uploader cleanly and waits for exit.
func (u *EnterpriseAuditUploader) Close() {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.closed = true
	u.mu.Unlock()
	u.stopOnce.Do(func() { close(u.stopCh) })
	u.wg.Wait()
}

// ResetDegraded clears any active non-enterprise silent-degradation window
// (for example after an organization pushes a fresh OrgPolicy).
func (u *EnterpriseAuditUploader) ResetDegraded() {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.degraded = false
	u.degradedUntil = time.Time{}
	u.degradeLogged = false
	u.mu.Unlock()
}

// Enqueue sanitizes ev and appends it to the bounded non-blocking queue.
// Returns false if the uploader is unconfigured, closed, or silently degraded
// against a non-enterprise TeamHub server.
func (u *EnterpriseAuditUploader) Enqueue(ev EnterpriseAuditUploadEvent) bool {
	if u == nil || u.endpointURL == "" {
		return false
	}
	sanitized := SanitizeEnterpriseAuditEvent(ev)
	now := u.now()

	u.mu.Lock()
	if u.closed {
		u.mu.Unlock()
		return false
	}
	if u.degraded {
		if now.Before(u.degradedUntil) {
			u.mu.Unlock()
			return false
		}
		u.degraded = false
		u.degradeLogged = false
	}
	if len(u.queue) >= u.maxQueueSize {
		copy(u.queue, u.queue[1:])
		u.queue[len(u.queue)-1] = sanitized
		u.droppedCount++
	} else {
		u.queue = append(u.queue, sanitized)
	}
	shouldWake := len(u.queue) >= u.batchSize
	u.mu.Unlock()

	if shouldWake {
		select {
		case u.wakeCh <- struct{}{}:
		default:
		}
	}
	return true
}

// Stats returns a thread-safe snapshot of uploader counters.
func (u *EnterpriseAuditUploader) Stats() EnterpriseAuditUploaderStats {
	if u == nil {
		return EnterpriseAuditUploaderStats{}
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	lastUpload := ""
	if !u.lastUploadAt.IsZero() {
		lastUpload = u.lastUploadAt.UTC().Format(time.RFC3339)
	}
	return EnterpriseAuditUploaderStats{
		Configured:        u.endpointURL != "",
		Degraded:          u.degraded && u.now().Before(u.degradedUntil),
		Queued:            len(u.queue),
		Uploaded:          u.uploadedCount,
		Dropped:           u.droppedCount,
		Retries:           u.retryCount,
		DegradedResponses: u.degradedResponses,
		LastStatusCode:    u.lastStatusCode,
		LastUploadAt:      lastUpload,
	}
}

func (u *EnterpriseAuditUploader) runLoop() {
	defer u.wg.Done()
	ticker := time.NewTicker(u.flushInterval)
	defer ticker.Stop()

	loopCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-u.stopCh:
			cancel()
		case <-loopCtx.Done():
		}
	}()

	for {
		select {
		case <-u.stopCh:
			return
		case <-u.wakeCh:
			_ = u.Flush(loopCtx)
		case <-ticker.C:
			_ = u.Flush(loopCtx)
		}
	}
}

// Flush drains and uploads all currently queued batches synchronously until the
// queue is empty, ctx is cancelled, the server silently degrades (404/403/501),
// or a batch exhausts its retry budget.
func (u *EnterpriseAuditUploader) Flush(ctx context.Context) error {
	if u == nil || u.endpointURL == "" {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	u.flushLock.Lock()
	defer u.flushLock.Unlock()

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		batch := u.popBatch()
		if len(batch) == 0 {
			return nil
		}
		outcome, err := u.sendBatchWithBackoff(ctx, batch)
		switch outcome {
		case batchDelivered:
			u.mu.Lock()
			u.uploadedCount += int64(len(batch))
			u.lastUploadAt = u.now()
			u.mu.Unlock()
		case batchSilentDegrade:
			return nil
		case batchPermanentDrop:
			u.mu.Lock()
			u.droppedCount += int64(len(batch))
			u.mu.Unlock()
		case batchRetryExhausted:
			u.requeueFront(batch)
			return err
		}
	}
}

type batchSendOutcome int

const (
	batchDelivered batchSendOutcome = iota
	batchSilentDegrade
	batchPermanentDrop
	batchRetryExhausted
)

func (u *EnterpriseAuditUploader) popBatch() []EnterpriseAuditUploadEvent {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.degraded && u.now().Before(u.degradedUntil) {
		u.queue = u.queue[:0]
		return nil
	}
	if len(u.queue) == 0 {
		return nil
	}
	n := min(u.batchSize, len(u.queue))
	batch := make([]EnterpriseAuditUploadEvent, n)
	copy(batch, u.queue[:n])
	remaining := len(u.queue) - n
	copy(u.queue, u.queue[n:])
	for i := remaining; i < len(u.queue); i++ {
		u.queue[i] = EnterpriseAuditUploadEvent{}
	}
	u.queue = u.queue[:remaining]
	return batch
}

func (u *EnterpriseAuditUploader) requeueFront(batch []EnterpriseAuditUploadEvent) {
	if len(batch) == 0 {
		return
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed || (u.degraded && u.now().Before(u.degradedUntil)) {
		return
	}
	combined := make([]EnterpriseAuditUploadEvent, 0, len(batch)+len(u.queue))
	combined = append(combined, batch...)
	combined = append(combined, u.queue...)
	if len(combined) > u.maxQueueSize {
		dropped := len(combined) - u.maxQueueSize
		combined = combined[dropped:]
		u.droppedCount += int64(dropped)
	}
	u.queue = combined
}

func (u *EnterpriseAuditUploader) enterSilentDegrade(statusCode int) {
	u.mu.Lock()
	u.degraded = true
	u.degradedUntil = u.now().Add(u.degradeCooldown)
	u.degradedResponses++
	u.lastStatusCode = statusCode
	u.queue = u.queue[:0]
	shouldLog := !u.degradeLogged
	u.degradeLogged = true
	u.mu.Unlock()

	if shouldLog {
		u.logger.Debug(
			"enterprise.audit_uploader_silent_degrade",
			"status_code", statusCode,
			"cooldown_seconds", int(u.degradeCooldown.Seconds()),
		)
	}
}

func (u *EnterpriseAuditUploader) sendBatchWithBackoff(
	ctx context.Context,
	batch []EnterpriseAuditUploadEvent,
) (batchSendOutcome, error) {
	sanitized := make([]EnterpriseAuditUploadEvent, len(batch))
	for i, ev := range batch {
		sanitized[i] = SanitizeEnterpriseAuditEvent(ev)
	}
	payload, err := json.Marshal(EnterpriseAuditBatchRequest{
		SchemaVersion: enterpriseAuditBatchSchema,
		ComputerID:    u.computerID,
		Events:        sanitized,
	})
	if err != nil {
		return batchPermanentDrop, err
	}

	backoff := u.initialBackoff
	var lastErr error
	for attempt := 0; attempt <= u.maxRetries; attempt++ {
		if attempt > 0 {
			u.mu.Lock()
			u.retryCount++
			u.mu.Unlock()
			if err := waitBackoffOrStop(ctx, u.stopCh, backoff); err != nil {
				return batchRetryExhausted, err
			}
			backoff *= 2
			if backoff > u.maxBackoff {
				backoff = u.maxBackoff
			}
		}

		reqCtx, cancel := context.WithTimeout(ctx, u.requestTimeout)
		req, reqErr := http.NewRequestWithContext(reqCtx, http.MethodPost, u.endpointURL, bytes.NewReader(payload))
		if reqErr != nil {
			cancel()
			return batchPermanentDrop, reqErr
		}
		req.Header.Set("Content-Type", "application/json")
		if u.bearerToken != "" {
			req.Header.Set("Authorization", "Bearer "+u.bearerToken)
		}
		if u.computerID != "" {
			req.Header.Set("X-Linger-Computer-ID", u.computerID)
		}

		resp, doErr := u.client.Do(req)
		if doErr != nil {
			cancel()
			lastErr = doErr
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxAuditResponseDrainBytes))
		_ = resp.Body.Close()
		cancel()

		u.mu.Lock()
		u.lastStatusCode = resp.StatusCode
		u.mu.Unlock()

		switch {
		case resp.StatusCode >= 200 && resp.StatusCode < 300:
			return batchDelivered, nil
		case resp.StatusCode == http.StatusNotFound ||
			resp.StatusCode == http.StatusForbidden ||
			resp.StatusCode == http.StatusNotImplemented:
			// TeamHub enterprise mode disabled or unmounted: degrade silently without retrying.
			u.enterSilentDegrade(resp.StatusCode)
			return batchSilentDegrade, nil
		case resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnprocessableEntity:
			u.logger.Warn("enterprise.audit_batch_rejected", "status_code", resp.StatusCode, "event_count", len(batch))
			return batchPermanentDrop, fmt.Errorf("audit batch rejected with HTTP %d", resp.StatusCode)
		default:
			lastErr = fmt.Errorf("audit ingest returned HTTP %d", resp.StatusCode)
		}
	}
	return batchRetryExhausted, lastErr
}

func waitBackoffOrStop(ctx context.Context, stopCh <-chan struct{}, delay time.Duration) error {
	if delay <= 0 {
		return nil
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-stopCh:
		return errors.New("audit uploader stopped")
	case <-timer.C:
		return nil
	}
}

// SanitizeEnterpriseAuditEvent strips any unsafe keys, control characters,
// oversized values, URL paths/queries, or secret-like material before an event
// can ever enter the audit upload queue or wire payload.
func SanitizeEnterpriseAuditEvent(in EnterpriseAuditUploadEvent) EnterpriseAuditUploadEvent {
	out := EnterpriseAuditUploadEvent{
		EventID:       sanitizeAuditBoundedString(in.EventID, maxAuditShortFieldBytes),
		TenantID:      sanitizeAuditBoundedString(in.TenantID, maxAuditShortFieldBytes),
		EventType:     sanitizeAuditBoundedString(in.EventType, maxAuditShortFieldBytes),
		OccurredAt:    sanitizeAuditBoundedString(in.OccurredAt, maxAuditShortFieldBytes),
		ActorID:       sanitizeAuditBoundedString(in.ActorID, maxAuditShortFieldBytes),
		ComputerID:    sanitizeAuditBoundedString(in.ComputerID, maxAuditShortFieldBytes),
		Action:        sanitizeAuditBoundedString(in.Action, maxAuditShortFieldBytes),
		Outcome:       sanitizeAuditBoundedString(in.Outcome, maxAuditShortFieldBytes),
		PolicyVersion: sanitizeAuditBoundedString(in.PolicyVersion, maxAuditShortFieldBytes),
		NetworkMode:   sanitizeAuditBoundedString(in.NetworkMode, maxAuditShortFieldBytes),
		DomainClass:   sanitizeAuditDomainClass(in.DomainClass),
		TargetHost:    sanitizeAuditHost(in.TargetHost),
		BytesSent:     max(in.BytesSent, int64(0)),
		BytesReceived: max(in.BytesReceived, int64(0)),
		RedactedTotal: max(in.RedactedTotal, 0),
		AirgapLocked:  in.AirgapLocked,
	}
	if out.EventType == "" {
		out.EventType = enterpriseAuditEventAirlock
	}
	if len(in.RedactedCategoryCounts) > 0 {
		counts := make(map[string]int, len(in.RedactedCategoryCounts))
		sum := 0
		for rawCat, count := range in.RedactedCategoryCounts {
			if count <= 0 {
				continue
			}
			cat := strings.ToUpper(strings.TrimSpace(rawCat))
			if !auditSafeCategoryRe.MatchString(cat) {
				continue
			}
			counts[cat] += count
			sum += count
		}
		if len(counts) > 0 {
			out.RedactedCategoryCounts = counts
			if out.RedactedTotal < sum {
				out.RedactedTotal = sum
			}
		}
	}
	if len(in.Attributes) > 0 {
		attrs := make(map[string]string, min(len(in.Attributes), maxAuditAttributesPerEvent))
		for k, v := range in.Attributes {
			if len(attrs) >= maxAuditAttributesPerEvent {
				break
			}
			normKey := strings.ToLower(strings.TrimSpace(k))
			if !auditAllowedAttrKeys[normKey] {
				continue
			}
			if cleanVal := sanitizeAuditBoundedString(v, maxAuditAttrValueBytes); cleanVal != "" {
				attrs[normKey] = cleanVal
			}
		}
		if len(attrs) > 0 {
			out.Attributes = attrs
		}
	}
	return out
}

func sanitizeAuditBoundedString(raw string, maxBytes int) string {
	val := strings.TrimSpace(raw)
	if val == "" || len(val) > maxBytes || strings.ContainsAny(val, "\r\n\x00") || containsAuditSecretPattern(val) {
		return ""
	}
	return val
}

func defaultDuration(v, fallback time.Duration) time.Duration {
	if v <= 0 {
		return fallback
	}
	return v
}

func sanitizeAuditHost(raw string) string {
	host := strings.ToLower(strings.TrimRight(strings.TrimSpace(raw), "."))
	if host == "" || len(host) > maxAuditHostBytes || strings.ContainsAny(host, " \t\r\n\x00/?#@\\") {
		return ""
	}
	if containsAuditSecretPattern(host) {
		return ""
	}
	return host
}

func sanitizeAuditDomainClass(raw string) string {
	switch strings.TrimSpace(raw) {
	case privacy.DomainClassNone,
		privacy.DomainClassLoopback,
		privacy.DomainClassPrivateLAN,
		privacy.DomainClassAllowlisted,
		privacy.DomainClassInternet,
		privacy.DomainClassMetadataBlocked:
		return strings.TrimSpace(raw)
	default:
		return privacy.DomainClassNone
	}
}

func containsAuditSecretPattern(val string) bool {
	for _, re := range auditSecretPatterns {
		if re.MatchString(val) {
			return true
		}
	}
	return false
}

// ConfigureEnterpriseAudit attaches and starts an EnterpriseAuditUploader on
// LocalAiController, cleanly closing any previously attached uploader.
func (c *LocalAiController) ConfigureEnterpriseAudit(cfg EnterpriseAuditUploaderConfig) *EnterpriseAuditUploader {
	if c == nil {
		return nil
	}
	if strings.TrimSpace(cfg.ComputerID) == "" {
		cfg.ComputerID = c.computerID
	}
	if cfg.Clock == nil {
		cfg.Clock = c.now
	}
	uploader := NewEnterpriseAuditUploader(cfg)

	c.mu.Lock()
	ent := c.ensureEnterpriseLocked()
	prev := ent.uploader
	if strings.TrimSpace(cfg.TenantID) != "" {
		ent.tenantID = strings.TrimSpace(cfg.TenantID)
	}
	if strings.TrimSpace(cfg.ActorID) != "" {
		ent.actorID = strings.TrimSpace(cfg.ActorID)
	}
	ent.uploader = uploader
	c.mu.Unlock()

	if prev != nil {
		prev.Close()
	}
	uploader.Start()
	return uploader
}

// CloseEnterpriseAudit stops any active background enterprise audit uploader.
func (c *LocalAiController) CloseEnterpriseAudit() {
	if c == nil {
		return
	}
	c.mu.Lock()
	var uploader *EnterpriseAuditUploader
	if c.enterprise != nil {
		uploader = c.enterprise.uploader
		c.enterprise.uploader = nil
	}
	c.mu.Unlock()
	if uploader != nil {
		uploader.Close()
	}
}

// FlushEnterpriseAudit synchronously drains queued enterprise audit events.
func (c *LocalAiController) FlushEnterpriseAudit(ctx context.Context) error {
	if c == nil {
		return nil
	}
	c.mu.RLock()
	var uploader *EnterpriseAuditUploader
	if c.enterprise != nil {
		uploader = c.enterprise.uploader
	}
	c.mu.RUnlock()
	if uploader == nil {
		return nil
	}
	return uploader.Flush(ctx)
}

// RecordEnterprise implements privacy.EnterpriseAuditSink, updating local
// session summaries via Record and non-blockingly queuing a zero-plaintext
// compliance event when enterprise audit upload is configured.
func (c *LocalAiController) RecordEnterprise(record privacy.EnterpriseAuditRecord) {
	if c == nil {
		return
	}
	c.recordAudit(record.AuditRecord, record.TargetHost, record.DomainClass)
	c.enqueueEnterpriseAirlockAudit(record)
}

func (c *LocalAiController) enqueueEnterpriseAirlockAudit(record privacy.EnterpriseAuditRecord) {
	c.mu.RLock()
	if c.enterprise == nil || c.enterprise.uploader == nil {
		c.mu.RUnlock()
		return
	}
	uploader := c.enterprise.uploader
	tenantID := c.enterprise.tenantID
	actorID := c.enterprise.actorID
	computerID := c.computerID
	nowFn := c.now
	c.mu.RUnlock()

	ts := record.Timestamp
	if ts.IsZero() {
		if nowFn == nil {
			nowFn = time.Now
		}
		ts = nowFn()
	}
	outcome := mapAirlockActionToOutcome(record.Action)
	counts := make(map[string]int, len(record.EntityCounts))
	for cat, n := range record.EntityCounts {
		if n > 0 {
			counts[string(cat)] = n
		}
	}
	attrs := map[string]string{}
	if record.AirlockMode != "" {
		attrs["airlock_mode"] = record.AirlockMode
	}
	if record.DecisionChoice != "" {
		attrs["decision"] = string(record.DecisionChoice)
	}
	if record.BlockedReason != "" {
		attrs["reason_code"] = record.BlockedReason
	}
	if record.SessionID != "" {
		attrs["session_id"] = record.SessionID
	}

	uploader.Enqueue(EnterpriseAuditUploadEvent{
		EventID:                record.ID,
		TenantID:               tenantID,
		EventType:              enterpriseAuditEventAirlock,
		OccurredAt:             ts.UTC().Format(time.RFC3339Nano),
		ActorID:                actorID,
		ComputerID:             computerID,
		Action:                 string(record.Action),
		Outcome:                outcome,
		PolicyVersion:          record.PolicyVersion,
		NetworkMode:            record.NetworkMode,
		DomainClass:            record.DomainClass,
		TargetHost:             record.TargetHost,
		BytesSent:              record.BytesSent,
		BytesReceived:          record.BytesReceived,
		RedactedTotal:          record.TotalEntities,
		RedactedCategoryCounts: counts,
		AirgapLocked:           strings.EqualFold(record.NetworkMode, "strict_airgap"),
		Attributes:             attrs,
	})
}

func mapAirlockActionToOutcome(action privacy.PolicyAction) string {
	switch action {
	case privacy.ActionAllow:
		return "allowed"
	case privacy.ActionPseudonymize:
		return "redacted"
	case privacy.ActionBlock:
		return "blocked"
	default:
		return "unknown"
	}
}

func (c *LocalAiController) enqueuePolicyViolationAuditLocked(action, field, reason string) {
	if c.enterprise == nil || c.enterprise.uploader == nil {
		return
	}
	uploader := c.enterprise.uploader
	tenantID := c.enterprise.tenantID
	actorID := c.enterprise.actorID
	computerID := c.computerID
	policyVersion := ""
	networkMode := ""
	if c.enterprise.orgPolicy != nil {
		policyVersion = c.enterprise.orgPolicy.Version
		networkMode = c.enterprise.orgPolicy.NetworkMode
	}
	nowFn := c.now
	if nowFn == nil {
		nowFn = time.Now
	}
	ts := nowFn()
	c.eventSeq++
	evID := fmt.Sprintf("policy-viol-%d-%d", ts.UnixMilli(), c.eventSeq)

	// Uploader.Enqueue only takes its own lock and never touches c.mu.
	uploader.Enqueue(EnterpriseAuditUploadEvent{
		EventID:       evID,
		TenantID:      tenantID,
		EventType:     enterpriseAuditEventViolate,
		OccurredAt:    ts.UTC().Format(time.RFC3339Nano),
		ActorID:       actorID,
		ComputerID:    computerID,
		Action:        action,
		Outcome:       "denied",
		PolicyVersion: policyVersion,
		NetworkMode:   networkMode,
		DomainClass:   privacy.DomainClassNone,
		AirgapLocked:  strings.EqualFold(networkMode, "strict_airgap"),
		Attributes: map[string]string{
			"policy_field": field,
			"reason_code":  reason,
		},
	})
}

func (c *LocalAiController) executeEnterpriseOrP2Action(
	ctx context.Context,
	action string,
	rawPayload json.RawMessage,
) (map[string]any, error) {
	switch action {
	case actionUpdateOrgPolicy:
		return c.executeUpdateOrgPolicy(rawPayload)
	case actionOrgPolicyStatus:
		return c.orgPolicyStatus(), nil
	case actionFlushEnterpriseAudit:
		if err := c.FlushEnterpriseAudit(ctx); err != nil {
			return nil, err
		}
		return c.orgPolicyStatus(), nil
	default:
		return c.executeP2Action(ctx, action, rawPayload)
	}
}

type updateOrgPolicyEnvelope struct {
	Clear                        bool                    `json:"clear"`
	OrgPolicy                    json.RawMessage         `json:"org_policy"`
	Version                      json.RawMessage         `json:"version"`
	PolicyVersion                json.RawMessage         `json:"policy_version"`
	Locked                       *bool                   `json:"locked"`
	PrivacyAirlockLocked         *bool                   `json:"privacy_airlock_locked"`
	MinMode                      string                  `json:"min_mode"`
	PrivacyMinMode               string                  `json:"privacy_min_mode"`
	RequiredBlockCategories      []string                `json:"required_block_categories"`
	OrgRequiredBlockCats         []string                `json:"privacy_required_block_categories"`
	OrgGlossary                  []privacy.GlossaryEntry `json:"org_glossary"`
	PrivacyOrgGlossary           []privacy.GlossaryEntry `json:"privacy_org_glossary"`
	RegexRules                   []privacy.OrgRegexRule  `json:"regex_rules"`
	OrgRegexRules                []privacy.OrgRegexRule  `json:"org_regex_rules"`
	PrivacyOrgRegexRules         []privacy.OrgRegexRule  `json:"privacy_org_regex_rules"`
	DisallowCloudOverride        *bool                   `json:"disallow_cloud_override"`
	PrivacyDisallowCloudOverride *bool                   `json:"privacy_disallow_cloud_override"`
	NetworkMode                  string                  `json:"network_mode"`
	AuditEndpoint                string                  `json:"audit_endpoint"`
	TeamHubBaseURL               string                  `json:"teamhub_base_url"`
	TenantID                     string                  `json:"tenant_id"`
	ActorID                      string                  `json:"actor_id"`
	BearerToken                  string                  `json:"bearer_token"`
}

func parseVersionToken(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return strings.TrimSpace(s)
	}
	var n int64
	if err := json.Unmarshal(trimmed, &n); err == nil {
		return strconv.FormatInt(n, 10)
	}
	return ""
}

func parseOrgPolicyFromEnvelope(rawPayload json.RawMessage) (privacy.OrgPolicy, updateOrgPolicyEnvelope, error) {
	var env updateOrgPolicyEnvelope
	if len(bytes.TrimSpace(rawPayload)) == 0 {
		return privacy.OrgPolicy{}, env, &OrgPolicyControlError{
			Code:    errorCodeOrgPolicyInvalid,
			Message: "update_org_policy payload is required",
		}
	}
	if err := json.Unmarshal(rawPayload, &env); err != nil {
		return privacy.OrgPolicy{}, env, &OrgPolicyControlError{
			Code:    errorCodeOrgPolicyInvalid,
			Message: "invalid update_org_policy payload",
		}
	}
	if env.Clear {
		return privacy.OrgPolicy{}, env, nil
	}

	source := env
	if nested := bytes.TrimSpace(env.OrgPolicy); len(nested) > 0 && !bytes.Equal(nested, []byte("null")) {
		var inner updateOrgPolicyEnvelope
		if err := json.Unmarshal(nested, &inner); err != nil {
			return privacy.OrgPolicy{}, env, &OrgPolicyControlError{
				Code:    errorCodeOrgPolicyInvalid,
				Message: "invalid nested org_policy object",
			}
		}
		source = inner
	}

	reqCatsRaw := firstNonEmptyStrings(source.RequiredBlockCategories, source.OrgRequiredBlockCats)
	reqCats := make([]privacy.EntityCategory, 0, len(reqCatsRaw))
	for _, raw := range reqCatsRaw {
		reqCats = append(reqCats, privacy.EntityCategory(strings.TrimSpace(raw)))
	}
	glossary := source.OrgGlossary
	if len(glossary) == 0 {
		glossary = source.PrivacyOrgGlossary
	}
	rules := firstNonEmptyOrgRules(source.RegexRules, source.OrgRegexRules, source.PrivacyOrgRegexRules)

	org := privacy.OrgPolicy{
		Version:                 firstNonEmpty(parseVersionToken(source.Version), parseVersionToken(source.PolicyVersion)),
		Locked:                  firstNonNilBool(source.Locked, source.PrivacyAirlockLocked),
		MinMode:                 privacy.PolicyMode(firstNonEmpty(strings.TrimSpace(source.MinMode), strings.TrimSpace(source.PrivacyMinMode))),
		RequiredBlockCategories: reqCats,
		OrgGlossary:             glossary,
		RegexRules:              rules,
		DisallowCloudOverride:   firstNonNilBool(source.DisallowCloudOverride, source.PrivacyDisallowCloudOverride),
		NetworkMode:             strings.TrimSpace(source.NetworkMode),
	}
	if err := privacy.ValidateOrgPolicy(org); err != nil {
		return privacy.OrgPolicy{}, env, &OrgPolicyControlError{Code: errorCodeOrgPolicyInvalid, Message: err.Error()}
	}
	return org, env, nil
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func firstNonNilBool(a, b *bool) bool {
	if a != nil {
		return *a
	}
	if b != nil {
		return *b
	}
	return false
}

func firstNonEmptyStrings(a, b []string) []string {
	if len(a) > 0 {
		return a
	}
	return b
}

func firstNonEmptyOrgRules(lists ...[]privacy.OrgRegexRule) []privacy.OrgRegexRule {
	for _, list := range lists {
		if len(list) > 0 {
			return list
		}
	}
	return nil
}

func (c *LocalAiController) executeUpdateOrgPolicy(rawPayload json.RawMessage) (map[string]any, error) {
	org, env, err := parseOrgPolicyFromEnvelope(rawPayload)
	if err != nil {
		return nil, err
	}
	if env.Clear {
		return c.clearOrgPolicy()
	}

	c.persistMu.Lock()
	defer c.persistMu.Unlock()

	c.mu.RLock()
	stateDir := c.stateDir
	basePolicyCfg := c.policyEngine.Config()
	curPolicy := c.policy
	if c.policy.BlockCategories != nil {
		curPolicy.BlockCategories = append([]string(nil), c.policy.BlockCategories...)
	}
	curGlossary := append([]LocalAiGlossaryEntry(nil), c.glossary...)
	curRegexRules := append([]privacy.OrgRegexRule(nil), c.regexRules...)
	gmEnabled := c.gameMode.Status().Enabled
	c.mu.RUnlock()

	// Stage the org policy on a shadow engine to compute the exact merged
	// floor and persist both files before mutating live in-memory state.
	stagedEngine := privacy.NewPolicyEngine(basePolicyCfg)
	if err := stagedEngine.SetOrgPolicy(&org); err != nil {
		return nil, &OrgPolicyControlError{
			Code:    errorCodeOrgPolicyInvalid,
			Message: err.Error(),
		}
	}
	effCfg := stagedEngine.Config()
	effOrg := stagedEngine.OrgPolicy()
	if effOrg == nil {
		cp := org.Clone()
		effOrg = &cp
	}
	storedOrg := effOrg.Clone()

	stagedPolicy := curPolicy
	stagedPolicy.Mode = string(effCfg.Mode)
	cats := make([]string, 0, len(effCfg.BlockCategories))
	for _, cat := range effCfg.BlockCategories {
		cats = append(cats, string(cat))
	}
	stagedPolicy.BlockCategories = cats
	stagedGlossary := fromPrivacyGlossaryEntries(privacy.MergeGlossaryWithOrg(effOrg, toPrivacyGlossaryEntries(curGlossary)))
	stagedSnap := buildAirlockConfigSnapshot(stagedPolicy, stagedGlossary, curRegexRules, gmEnabled)

	if err := c.persistOrgPolicyAndAirlockConfig(stateDir, storedOrg, stagedSnap); err != nil {
		return nil, err
	}

	if err := c.policyEngine.SetOrgPolicy(&org); err != nil {
		return nil, &OrgPolicyControlError{
			Code:    errorCodeOrgPolicyInvalid,
			Message: err.Error(),
		}
	}
	effCfg = c.policyEngine.Config()
	effOrg = c.policyEngine.OrgPolicy()
	if effOrg == nil {
		cp := org.Clone()
		effOrg = &cp
	}

	var auditCfg *EnterpriseAuditUploaderConfig
	c.mu.Lock()
	ent := c.ensureEnterpriseLocked()
	c.applyCompiledOrgPolicyLocked(ent, effCfg, effOrg)

	if strings.TrimSpace(env.TenantID) != "" {
		ent.tenantID = strings.TrimSpace(env.TenantID)
	}
	if strings.TrimSpace(env.ActorID) != "" {
		ent.actorID = strings.TrimSpace(env.ActorID)
	}

	if effOrg.EffectiveDisallowCloudOverride() {
		c.pruneDisallowedCloudOverridesLocked()
	}

	if strings.TrimSpace(env.AuditEndpoint) != "" || strings.TrimSpace(env.TeamHubBaseURL) != "" {
		token := strings.TrimSpace(env.BearerToken)
		if token == "" {
			token = ent.controlPlaneToken
		}
		auditCfg = &EnterpriseAuditUploaderConfig{
			EndpointURL: strings.TrimSpace(env.AuditEndpoint),
			BaseURL:     strings.TrimSpace(env.TeamHubBaseURL),
			TenantID:    ent.tenantID,
			ActorID:     ent.actorID,
			ComputerID:  c.computerID,
			BearerToken: token,
		}
	} else if ent.uploader == nil && ent.controlPlaneOrigin != "" && ent.tenantID != "" {
		auditCfg = &EnterpriseAuditUploaderConfig{
			BaseURL:     ent.controlPlaneOrigin,
			TenantID:    ent.tenantID,
			ActorID:     ent.actorID,
			ComputerID:  c.computerID,
			BearerToken: ent.controlPlaneToken,
		}
	}

	onChange := c.onAirlockPolicyChange
	statusResp := c.orgPolicyStatusMapLocked(effOrg)
	c.mu.Unlock()

	if auditCfg != nil {
		c.ConfigureEnterpriseAudit(*auditCfg)
	} else {
		c.mu.RLock()
		var existingUploader *EnterpriseAuditUploader
		if c.enterprise != nil {
			existingUploader = c.enterprise.uploader
		}
		c.mu.RUnlock()
		if existingUploader != nil {
			existingUploader.ResetDegraded()
		}
	}
	c.syncAutoReviewEnterpriseLock(effOrg, rawPayload)
	if onChange != nil {
		go onChange()
	}
	return statusResp, nil
}

func (c *LocalAiController) clearOrgPolicy() (map[string]any, error) {
	c.persistMu.Lock()
	defer c.persistMu.Unlock()

	c.mu.RLock()
	stateDir := c.stateDir
	c.mu.RUnlock()
	if err := c.removePersistedOrgPolicy(stateDir); err != nil {
		return nil, err
	}

	_ = c.policyEngine.SetOrgPolicy(nil)
	c.mu.Lock()
	if c.enterprise != nil {
		c.enterprise.orgPolicy = nil
	}
	_ = c.syncDetectorRegexRulesLocked()
	c.mu.Unlock()
	c.syncAutoReviewEnterpriseLock(nil, nil)
	return c.orgPolicyStatus(), nil
}

func (c *LocalAiController) pruneDisallowedCloudOverridesLocked() {
	if len(c.overrides) > 0 {
		kept := c.overrides[:0]
		for _, ov := range c.overrides {
			if ov.choice != privacy.DecisionPseudonymizeAndSend {
				kept = append(kept, ov)
			}
		}
		for i := len(kept); i < len(c.overrides); i++ {
			c.overrides[i] = approvedDecisionOverride{}
		}
		c.overrides = kept
	}
	for id, pending := range c.pending {
		filtered := make([]string, 0, len(pending.Choices))
		for _, ch := range pending.Choices {
			if ch != string(privacy.DecisionPseudonymizeAndSend) {
				filtered = append(filtered, ch)
			}
		}
		pending.Choices = filtered
		c.pending[id] = pending
	}
}

func (c *LocalAiController) validatePersonalPolicyChangeLocked(mode *string, blockCats []string) error {
	if c.enterprise == nil || c.enterprise.orgPolicy == nil {
		return nil
	}
	org := c.enterprise.orgPolicy
	proposed := toPrivacyPolicyConfig(c.policy)
	if mode != nil {
		proposed.Mode = privacy.PolicyMode(strings.TrimSpace(*mode))
	}
	if blockCats != nil {
		cats := make([]privacy.EntityCategory, 0, len(blockCats))
		for _, raw := range blockCats {
			if cat := privacy.EntityCategory(strings.ToUpper(strings.TrimSpace(raw))); cat != "" {
				cats = append(cats, cat)
			}
		}
		proposed.BlockCategories = cats
	}
	err := privacy.ValidatePersonalPolicyUpdate(org, proposed)
	if err != nil {
		var lockErr *privacy.OrgPolicyLockedError
		if errors.As(err, &lockErr) {
			c.enqueuePolicyViolationAuditLocked("policy_downgrade_blocked", lockErr.Field, lockErr.Reason)
		}
		return err
	}
	return nil
}

func (c *LocalAiController) updateGlossaryEnterprise(entries []LocalAiGlossaryEntry) (map[string]any, error) {
	return c.updateGlossaryInternal(entries, true)
}

func (c *LocalAiController) validateDecisionChoiceAgainstOrgLocked(choice string) error {
	if choice != string(privacy.DecisionPseudonymizeAndSend) {
		return nil
	}
	if !c.policyEngine.DisallowCloudOverride() {
		return nil
	}
	lockErr := &privacy.OrgPolicyLockedError{
		Code:      privacy.ErrorCodeOrgPolicyLocked,
		Field:     "privacy_disallow_cloud_override",
		Reason:    "cloud_override_disallowed_by_org",
		OrgFloor:  "true",
		Attempted: choice,
	}
	c.enqueuePolicyViolationAuditLocked("cloud_override_blocked", lockErr.Field, lockErr.Reason)
	return lockErr
}

func (c *LocalAiController) isOverrideDisallowedLocked(choice privacy.DecisionChoice) bool {
	return choice == privacy.DecisionPseudonymizeAndSend && c.policyEngine.DisallowCloudOverride()
}

func (c *LocalAiController) withEnterpriseAirlockStatus(status map[string]any) map[string]any {
	c.mu.RLock()
	var org *privacy.OrgPolicy
	if c.enterprise != nil && c.enterprise.orgPolicy != nil {
		cp := c.enterprise.orgPolicy.Clone()
		org = &cp
	}
	c.mu.RUnlock()
	if org == nil {
		return status
	}
	c.mu.RLock()
	status["org_policy"] = c.orgPolicyStatusMapLocked(org)
	c.mu.RUnlock()
	return status
}

func (c *LocalAiController) orgPolicyStatus() map[string]any {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.enterprise == nil || c.enterprise.orgPolicy == nil {
		resp := map[string]any{
			"org_policy_locked": false,
		}
		if c.enterprise != nil && c.enterprise.uploader != nil {
			resp["audit_uploader"] = c.enterprise.uploader.Stats()
		}
		return resp
	}
	return c.orgPolicyStatusMapLocked(c.enterprise.orgPolicy)
}

func (c *LocalAiController) orgPolicyStatusMapLocked(org *privacy.OrgPolicy) map[string]any {
	reqCats := make([]string, 0, len(org.RequiredBlockCategories))
	for _, cat := range org.RequiredBlockCategories {
		reqCats = append(reqCats, string(cat))
	}
	activeRules := sanitizePolicyRegexRules(org.RegexRules)
	if activeRules == nil {
		activeRules = []privacy.OrgRegexRule{}
	}
	resp := map[string]any{
		"org_policy_locked":         true,
		"version":                   org.Version,
		"locked":                    org.Locked,
		"min_mode":                  string(org.EffectiveMinMode()),
		"effective_mode":            c.policy.Mode,
		"required_block_categories": reqCats,
		"org_glossary_count":        len(org.OrgGlossary),
		"org_regex_rule_count":      len(activeRules),
		"regex_rules":               activeRules,
		"disallow_cloud_override":   org.EffectiveDisallowCloudOverride(),
		"network_mode":              org.NetworkMode,
		"locked_fields":             org.LockedFields(),
	}
	if c.enterprise != nil && c.enterprise.uploader != nil {
		resp["audit_uploader"] = c.enterprise.uploader.Stats()
	}
	return resp
}

func (c *LocalAiController) loadPersistedOrgPolicy(stateDir string) {
	if strings.TrimSpace(stateDir) == "" {
		return
	}
	path := filepath.Join(stateDir, orgPolicyFileName)
	raw, err := privatefspkg.ReadFile(path, maxAirlockConfigBytes)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			slog.Warn("privacy_airlock.org_policy_load_failed", "error", err)
		}
		return
	}
	var stored storedOrgPolicy
	if err := json.Unmarshal(raw, &stored); err != nil {
		slog.Warn("privacy_airlock.org_policy_parse_failed", "error", err)
		return
	}
	if err := c.policyEngine.SetOrgPolicy(&stored.OrgPolicy); err != nil {
		slog.Warn("privacy_airlock.org_policy_apply_failed", "error", err)
		return
	}
	effCfg := c.policyEngine.Config()
	effOrg := c.policyEngine.OrgPolicy()
	if effOrg == nil {
		return
	}
	c.mu.Lock()
	c.applyCompiledOrgPolicyLocked(c.ensureEnterpriseLocked(), effCfg, effOrg)
	c.mu.Unlock()
}

func (c *LocalAiController) applyCompiledOrgPolicyLocked(
	ent *localAiControlEnterprise,
	effCfg privacy.PolicyConfig,
	effOrg *privacy.OrgPolicy,
) privacy.OrgPolicy {
	storedOrg := effOrg.Clone()
	ent.orgPolicy = &storedOrg
	c.policy.Mode = string(effCfg.Mode)
	cats := make([]string, 0, len(effCfg.BlockCategories))
	for _, cat := range effCfg.BlockCategories {
		cats = append(cats, string(cat))
	}
	c.policy.BlockCategories = cats
	merged := privacy.MergeGlossaryWithOrg(effOrg, toPrivacyGlossaryEntries(c.glossary))
	c.glossary = fromPrivacyGlossaryEntries(merged)
	c.detector.SetGlossary(merged)
	_ = c.syncDetectorRegexRulesLocked()
	return storedOrg
}

func fromPrivacyGlossaryEntries(entries []privacy.GlossaryEntry) []LocalAiGlossaryEntry {
	out := make([]LocalAiGlossaryEntry, 0, len(entries))
	for _, e := range entries {
		out = append(out, LocalAiGlossaryEntry{
			Term:          e.Term,
			Category:      string(e.Category),
			CaseSensitive: e.CaseSensitive,
			WholeWord:     e.WholeWord,
		})
	}
	return out
}

func (d *Daemon) bindEnterpriseControlContext(action, tenantID, actorID string) {
	if d == nil || d.localAiControl == nil || action != actionUpdateOrgPolicy {
		return
	}
	origin, token := controlPlaneHTTPOriginAndToken(d.controlPlane)
	d.localAiControl.mu.Lock()
	ent := d.localAiControl.ensureEnterpriseLocked()
	if strings.TrimSpace(tenantID) != "" {
		ent.tenantID = strings.TrimSpace(tenantID)
	}
	if strings.TrimSpace(actorID) != "" {
		ent.actorID = strings.TrimSpace(actorID)
	}
	if origin != "" {
		ent.controlPlaneOrigin = origin
	}
	if token != "" {
		ent.controlPlaneToken = token
	}
	d.localAiControl.mu.Unlock()
}

func controlPlaneHTTPOriginAndToken(cp transportpkg.ControlPlane) (string, string) {
	var rawURL, token string
	switch gw := cp.(type) {
	case transportpkg.GatewayControlPlane:
		rawURL = gw.URL
		token = gw.BearerToken
	case *transportpkg.GatewayControlPlane:
		if gw != nil {
			rawURL = gw.URL
			token = gw.BearerToken
		}
	default:
		return "", ""
	}
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || parsed.Host == "" {
		return "", ""
	}
	var scheme string
	switch strings.ToLower(parsed.Scheme) {
	case "ws", "http":
		scheme = "http"
	case "wss", "https":
		scheme = "https"
	default:
		return "", ""
	}
	return (&url.URL{Scheme: scheme, Host: parsed.Host}).String(), strings.TrimSpace(token)
}
