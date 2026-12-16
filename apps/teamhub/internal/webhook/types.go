// Package webhook implements TeamHub's inbound webhook gateway: cryptographic
// signature verification across six provider adapters, per-hook rate limiting,
// declarative JSON filtering/projection/subject folding, untrusted payload
// fencing, and routing into proactive Task Subscriptions, once_wait Routines,
// Rooms, or the proactive event queue.
package webhook

import (
	"errors"
	"net/http"
	"regexp"
	"time"
)

// Adapter identifies the cryptographic signature and payload format expected by
// an inbound webhook endpoint.
type Adapter string

// Supported inbound webhook adapters.
const (
	AdapterStandard  Adapter = "standard"
	AdapterGitHub    Adapter = "github"
	AdapterSentry    Adapter = "sentry"
	AdapterLinear    Adapter = "linear"
	AdapterPagerDuty Adapter = "pagerduty"
	AdapterStripe    Adapter = "stripe"
)

// Gateway limits and defaults.
const (
	MaxInboundBodyBytes          = 1 << 20 // 1 MiB strict inbound body cap
	DefaultRateLimitPerHour      = 200
	MinRateLimitPerHour          = 1
	MaxRateLimitPerHour          = 10000
	DefaultReplayWindow          = 5 * time.Minute
	MaxNameRunes                 = 120
	DefaultListLimit             = 50
	MaxListLimit                 = 100
	DefaultCheckLimit            = 20
	MaxCheckPayloadBytes         = 64 << 10
	MaxCheckRequestBytes         = 256 << 10
	MaxPayloadSummaryBytes       = 8192
	MaxContainsRunes             = 512
	MaxSanitizedHeaders          = 64
	MaxSanitizedHeaderValueRunes = 512
	DedupeWindow                 = 24 * time.Hour
)

// Domain errors returned by the webhook service.
var (
	ErrNotFound                 = errors.New("webhook endpoint was not found")
	ErrForbidden                = errors.New("webhook operation is forbidden")
	ErrManagedWebhookForbidden  = errors.New("managed OAuth webhook endpoint cannot be inspected or mutated manually")
	ErrInvalid                  = errors.New("webhook input is invalid")
	ErrSecretStorageUnavailable = errors.New("webhook secret encryption storage is unavailable")
	ErrSignatureInvalid         = errors.New("webhook signature verification failed")
	ErrTimestampReplay          = errors.New("webhook timestamp is outside the allowed replay window")
	ErrRateLimited              = errors.New("webhook hourly rate limit exceeded")
	ErrDisabled                 = errors.New("webhook endpoint is disabled")
	ErrPayloadTooLarge          = errors.New("webhook payload exceeds the 1 MiB limit")
	ErrPayloadInvalid           = errors.New("webhook payload must be a valid JSON object")

	hookIDPattern = regexp.MustCompile(`^wh_[a-f0-9]{16,32}$`)
)

// ValidAdapter reports whether adapter is one of the six supported adapters.
func ValidAdapter(adapter Adapter) bool {
	switch adapter {
	case AdapterStandard, AdapterGitHub, AdapterSentry, AdapterLinear, AdapterPagerDuty, AdapterStripe:
		return true
	default:
		return false
	}
}

// AllAdapters returns the six supported inbound webhook adapters in canonical order.
func AllAdapters() []Adapter {
	return []Adapter{
		AdapterStandard,
		AdapterGitHub,
		AdapterSentry,
		AdapterLinear,
		AdapterPagerDuty,
		AdapterStripe,
	}
}

// Authority scopes management operations to one Tenant and Human owner.
type Authority struct {
	TenantID         string
	OwnerActorID     string
	CreatedByActorID string
}

// FilterConfig holds declarative filtering, projection, and folding rules for
// one webhook endpoint.
type FilterConfig struct {
	Where       []WhereRule `json:"where,omitempty"`
	Contains    string      `json:"contains,omitempty"`
	Pick        []string    `json:"pick,omitempty"`
	SubjectFrom string      `json:"subject_from,omitempty"`
}

// WhereRule tests one dot-separated JSON path in an inbound webhook payload.
type WhereRule struct {
	Path   string `json:"path"`
	Op     string `json:"op"`
	Value  any    `json:"value,omitempty"`
	Values []any  `json:"values,omitempty"`
}

// Endpoint describes a persisted webhook endpoint without its signing secret.
type Endpoint struct {
	ID               string       `json:"id"`
	TenantID         string       `json:"tenant_id"`
	OwnerActorID     string       `json:"owner_actor_id"`
	Name             string       `json:"name"`
	TargetRoomID     *string      `json:"target_room_id,omitempty"`
	TargetAgentID    *string      `json:"target_agent_id,omitempty"`
	Adapter          Adapter      `json:"adapter"`
	SecretEpoch      int64        `json:"secret_epoch"`
	Filters          FilterConfig `json:"filters"`
	RateLimitPerHour int          `json:"rate_limit_per_hour"`
	Enabled          bool         `json:"enabled"`
	Managed          bool         `json:"-"`
	CreatedByActorID string       `json:"created_by_actor_id"`
	CreatedAt        time.Time    `json:"created_at"`
	UpdatedAt        time.Time    `json:"updated_at"`
}

// EndpointWithSecret returns a webhook endpoint together with the newly minted
// signing secret. The plaintext secret is returned only on creation and secret
// rotation and is never persisted unencrypted or returned on subsequent reads.
type EndpointWithSecret struct {
	Endpoint Endpoint `json:"endpoint"`
	Secret   string   `json:"secret"`
}

// Delivery records one inbound webhook attempt and its disposition.
type Delivery struct {
	ID               string            `json:"id"`
	WebhookID        string            `json:"webhook_id"`
	Adapter          Adapter           `json:"adapter"`
	EventType        string            `json:"event_type,omitempty"`
	SubjectKey       string            `json:"subject_key,omitempty"`
	Status           string            `json:"status"`
	HTTPStatus       int               `json:"http_status"`
	PayloadSummary   map[string]any    `json:"payload_summary"`
	SanitizedHeaders map[string]string `json:"sanitized_headers,omitempty"`
	ErrorCode        string            `json:"error_code,omitempty"`
	ReceivedAt       time.Time         `json:"received_at"`
}

// CreateInput defines parameters for creating a new webhook endpoint.
type CreateInput struct {
	Name             string
	Adapter          Adapter
	TargetRoomID     *string
	TargetAgentID    *string
	Filters          FilterConfig
	RateLimitPerHour *int
	Enabled          *bool
}

// FilterPatch updates individual FilterConfig fields while preserving omitted ones.
type FilterPatch struct {
	Where       *[]WhereRule
	Contains    *string
	Pick        *[]string
	SubjectFrom *string
}

// UpdateInput defines mutable fields for updating an existing webhook endpoint.
type UpdateInput struct {
	Name             *string
	TargetRoomID     **string
	TargetAgentID    **string
	Filters          *FilterConfig
	FilterPatch      *FilterPatch
	RateLimitPerHour *int
	Enabled          *bool
}

// ReceiveInput carries the raw inbound HTTP webhook request into the gateway.
type ReceiveInput struct {
	HookID  string
	Headers http.Header
	RawBody []byte
}

// ReceiveResult reports the synchronous gateway disposition of one inbound
// webhook call.
type ReceiveResult struct {
	DeliveryID         string   `json:"delivery_id"`
	Status             string   `json:"status"`
	EventType          string   `json:"event_type,omitempty"`
	SubjectKey         string   `json:"subject_key,omitempty"`
	MatchedTaskIDs     []string `json:"matched_task_ids,omitempty"`
	TriggeredRoutineID string   `json:"triggered_routine_id,omitempty"`
	MessageID          string   `json:"message_id,omitempty"`
	Duplicate          bool     `json:"duplicate,omitempty"`
}

// WhereRuleFailure explains why a single declarative where rule did not match.
type WhereRuleFailure struct {
	RuleIndex int    `json:"rule_index"`
	Path      string `json:"path"`
	Op        string `json:"op"`
	Reason    string `json:"reason"`
}

// CheckInput configures a read-only dry-run filter check for one webhook endpoint.
type CheckInput struct {
	Limit         *int
	RawPayload    []byte
	Payload       map[string]any
	SampleHeaders map[string]string
	Filters       *FilterConfig
}

// CheckItem records the dry-run evaluation of one stored delivery or sample payload.
type CheckItem struct {
	DeliveryID     string             `json:"delivery_id,omitempty"`
	OriginalStatus string             `json:"original_status,omitempty"`
	ReceivedAt     *time.Time         `json:"received_at,omitempty"`
	Matched        bool               `json:"matched"`
	Indeterminate  bool               `json:"indeterminate"`
	FailedRules    []WhereRuleFailure `json:"failed_rules"`
	SubjectKey     string             `json:"subject_key,omitempty"`
	PickedPreview  map[string]any     `json:"picked_preview"`
	Note           string             `json:"note,omitempty"`
}

// CheckResult summarizes a read-only dry-run filter check without secrets or callback URLs.
type CheckResult struct {
	Endpoint           Endpoint    `json:"endpoint"`
	Mode               string      `json:"mode"`
	TotalCount         int         `json:"total_count"`
	MatchedCount       int         `json:"matched_count"`
	UnmatchedCount     int         `json:"unmatched_count"`
	IndeterminateCount int         `json:"indeterminate_count"`
	Items              []CheckItem `json:"items"`
}
