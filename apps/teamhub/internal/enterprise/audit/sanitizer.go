package audit

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// forbiddenAttributeKeyFragments identifies normalized attribute key names that
// indicate raw prompts, model responses, credentials, tokens, secrets, or raw
// matched sensitive entities.
var forbiddenAttributeKeyFragments = []string{
	"prompt",
	"message",
	"content",
	"body",
	"payload",
	"input",
	"output",
	"response",
	"completion",
	"raw",
	"plaintext",
	"excerpt",
	"snippet",
	"original",
	"matchedvalue",
	"secret",
	"token",
	"apikey",
	"password",
	"passwd",
	"privatekey",
	"credential",
	"authorization",
	"cookie",
	"jwt",
	"bearer",
	"ssn",
	"creditcard",
	"idcard",
	"taxid",
	"vault",
}

// allowedAttributeKeys is the strict allowlist used by SanitizeRawAttributes
// when stripping untrusted caller metadata maps down to compliance-safe fields.
var allowedAttributeKeys = map[string]bool{
	"airlock_mode":    true,
	"client_version":  true,
	"decision":        true,
	"export_format":   true,
	"idp_issuer":      true,
	"mcp_server":      true,
	"policy_field":    true,
	"policy_version":  true,
	"pool_node_id":    true,
	"provider_type":   true,
	"reason_code":     true,
	"request_id":      true,
	"room_id":         true,
	"rule_count":      true,
	"rule_id":         true,
	"session_id":      true,
	"target_category": true,
}

var (
	// safeCategoryKeyPattern enforces uppercase category identifiers only.
	safeCategoryKeyPattern = regexp.MustCompile(`^[A-Z][A-Z0-9_-]{0,63}$`)
	// safeAttrKeyPattern enforces lowercase snake_case attribute keys.
	safeAttrKeyPattern = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)
	// secretValuePatterns detect credential/secret material embedded in string values.
	secretValuePatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----`),
		regexp.MustCompile(`(?i)\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`),
		regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`),
		regexp.MustCompile(`\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[pou]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b`),
	}
)

// SanitizationReport records which forbidden or unsupported metadata keys were
// stripped by SanitizeRawAttributes.
type SanitizationReport struct {
	StrippedKeys []string
}

func normalizeKeyForBlocklist(key string) string {
	var b strings.Builder
	b.Grow(len(key))
	for i := 0; i < len(key); i++ {
		c := key[i]
		if c >= 'A' && c <= 'Z' {
			b.WriteByte(c + ('a' - 'A'))
		} else if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
			b.WriteByte(c)
		}
	}
	return b.String()
}

// IsForbiddenAttributeKey reports whether key names a sensitive plaintext,
// prompt, credential, token, secret, or raw-value field that must never appear
// in the compliance audit ledger.
func IsForbiddenAttributeKey(key string) bool {
	norm := normalizeKeyForBlocklist(key)
	if norm == "" {
		return true
	}
	// Explicitly safe aggregate counter keys such as token_count / max_tokens.
	if strings.HasSuffix(norm, "count") || strings.HasSuffix(norm, "counts") {
		if norm == "tokencount" || norm == "tokencounts" || norm == "redactedcount" || norm == "rulecount" {
			return false
		}
	}
	for _, frag := range forbiddenAttributeKeyFragments {
		if strings.Contains(norm, frag) {
			return true
		}
	}
	return false
}

// ContainsSensitiveSecretMaterial reports whether val contains recognizable
// private keys, JWTs, Bearer/Basic headers, or known API key prefixes.
func ContainsSensitiveSecretMaterial(val string) bool {
	for _, re := range secretValuePatterns {
		if re.MatchString(val) {
			return true
		}
	}
	return false
}

// SanitizeRawAttributes filters an untrusted metadata map down to strictly
// allowlisted, compliance-safe, non-secret string attributes. Forbidden keys
// (prompt, token, secret, raw_value, etc.) and values containing secret
// patterns are stripped and recorded in SanitizationReport.
func SanitizeRawAttributes(raw map[string]any) (map[string]string, SanitizationReport) {
	if len(raw) == 0 {
		return nil, SanitizationReport{}
	}
	keys := make([]string, 0, len(raw))
	for k := range raw {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	clean := make(map[string]string)
	var stripped []string
	for _, k := range keys {
		normKey := strings.ToLower(strings.TrimSpace(k))
		if IsForbiddenAttributeKey(normKey) || !allowedAttributeKeys[normKey] {
			stripped = append(stripped, k)
			continue
		}
		strVal, ok := stringifySafeScalar(raw[k])
		if !ok {
			stripped = append(stripped, k)
			continue
		}
		if len(strVal) > MaxAttributeValueBytes ||
			strings.ContainsAny(strVal, "\r\n\x00") ||
			ContainsSensitiveSecretMaterial(strVal) {
			stripped = append(stripped, k)
			continue
		}
		if len(clean) >= MaxAttributesPerEvent {
			stripped = append(stripped, k)
			continue
		}
		clean[normKey] = strVal
	}
	if len(clean) == 0 {
		clean = nil
	}
	return clean, SanitizationReport{StrippedKeys: stripped}
}

func stringifySafeScalar(v any) (string, bool) {
	switch val := v.(type) {
	case string:
		return strings.TrimSpace(val), true
	case bool:
		return strconv.FormatBool(val), true
	case int:
		return strconv.Itoa(val), true
	case int64:
		return strconv.FormatInt(val, 10), true
	case uint64:
		return strconv.FormatUint(val, 10), true
	default:
		return "", false
	}
}

// ValidateEventInput enforces the zero-plaintext policy and structural
// invariants on an EventInput prior to appending it to the SHA-256 hash chain.
func ValidateEventInput(in EventInput) error {
	if strings.TrimSpace(in.TenantID) == "" {
		return fmt.Errorf("%w: tenant_id is required", ErrInvalidAuditEvent)
	}
	if strings.TrimSpace(in.EventID) == "" {
		return fmt.Errorf("%w: event_id is required", ErrInvalidAuditEvent)
	}
	if in.OccurredAt.IsZero() {
		return fmt.Errorf("%w: occurred_at is required", ErrInvalidAuditEvent)
	}
	if strings.TrimSpace(in.Action) == "" {
		return fmt.Errorf("%w: action is required", ErrInvalidAuditEvent)
	}
	if !in.DomainClass.IsValid() {
		return fmt.Errorf("%w: unsupported domain_class %q", ErrInvalidAuditEvent, in.DomainClass)
	}

	// Counters must be strictly non-negative.
	if in.BytesSent < 0 || in.BytesReceived < 0 ||
		in.LocalTokens < 0 || in.PoolTokens < 0 || in.CloudTokens < 0 ||
		in.RedactedTotal < 0 {
		return fmt.Errorf("%w: byte, token, and redaction counters must be non-negative", ErrInvalidAuditEvent)
	}

	// Validate short structured fields against multiline/control chars, length, and secret patterns.
	shortFields := []struct {
		name string
		val  string
	}{
		{"tenant_id", in.TenantID},
		{"event_id", in.EventID},
		{"event_type", string(in.EventType)},
		{"actor_id", in.ActorID},
		{"actor_role", in.ActorRole},
		{"computer_id", in.ComputerID},
		{"action", in.Action},
		{"outcome", in.Outcome},
		{"policy_version", in.PolicyVersion},
		{"network_mode", in.NetworkMode},
		{"model_source", in.ModelSource},
		{"model_id", in.ModelID},
	}
	for _, f := range shortFields {
		if err := validateSafeStructuredField(f.name, f.val, MaxShortFieldBytes); err != nil {
			return err
		}
	}

	switch in.EventType {
	case EventTypeInferenceRequest, EventTypeAirlockDecision, EventTypeEgressAttempt,
		EventTypePolicyUpdated, EventTypePolicyViolation, EventTypeAirgapStateChange,
		EventTypeMCPInvocation, EventTypeAuthEvent, EventTypeAuditExport:
	default:
		return fmt.Errorf("%w: unsupported event_type", ErrInvalidAuditEvent)
	}
	// Include the daemon outcomes normalized by the enterprise service.
	switch in.Outcome {
	case "success", "denied", "failure", "warning", "allowed", "ok", "complete", "blocked", "rejected", "warn", "redacted":
	default:
		return fmt.Errorf("%w: unsupported outcome", ErrInvalidAuditEvent)
	}
	if in.DomainClass == DomainClassNone && (in.BytesSent != 0 || in.BytesReceived != 0) {
		return fmt.Errorf("%w: non-network events cannot transfer bytes", ErrInvalidAuditEvent)
	}

	// TargetHost must be a bare host or IP without URL credentials, paths, or query parameters.
	if in.TargetHost != "" {
		if err := validateSafeTargetHost(in.TargetHost); err != nil {
			return err
		}
	}

	// RedactedCategoryCounts must contain uppercase category identifiers and non-negative counts only.
	categoryTotal := 0
	for cat, count := range in.RedactedCategoryCounts {
		if !safeCategoryKeyPattern.MatchString(cat) {
			return fmt.Errorf("%w: redacted_category_counts key %q is not a valid category identifier", ErrSensitivePlaintextRejected, cat)
		}
		if count < 0 {
			return fmt.Errorf("%w: redacted_category_counts[%q] must be non-negative", ErrInvalidAuditEvent, cat)
		}
		if !addCounter(&categoryTotal, count, math.MaxInt) {
			return fmt.Errorf("%w: category total overflow", ErrInvalidAuditEvent)
		}
	}

	// Validate structured Attributes against forbidden keys, oversize payloads, and embedded secrets.
	if len(in.Attributes) > MaxAttributesPerEvent {
		return fmt.Errorf("%w: attributes count %d exceeds max %d", ErrInvalidAuditEvent, len(in.Attributes), MaxAttributesPerEvent)
	}
	for k, v := range in.Attributes {
		if IsForbiddenAttributeKey(k) {
			return fmt.Errorf("%w: forbidden attribute key %q", ErrSensitivePlaintextRejected, k)
		}
		if !safeAttrKeyPattern.MatchString(k) {
			return fmt.Errorf("%w: invalid attribute key syntax %q", ErrInvalidAuditEvent, k)
		}
		if err := validateSafeStructuredField("attributes."+k, v, MaxAttributeValueBytes); err != nil {
			return err
		}
	}
	return nil
}

func validateSafeStructuredField(name, val string, maxBytes int) error {
	if len(val) > maxBytes {
		return fmt.Errorf("%w: field %s length %d exceeds max %d", ErrSensitivePlaintextRejected, name, len(val), maxBytes)
	}
	if strings.ContainsAny(val, "\r\n\x00") {
		return fmt.Errorf("%w: field %s must not contain newlines or control characters", ErrSensitivePlaintextRejected, name)
	}
	if ContainsSensitiveSecretMaterial(val) {
		return fmt.Errorf("%w: field %s contains secret or credential material", ErrSensitivePlaintextRejected, name)
	}
	return nil
}

func validateSafeTargetHost(host string) error {
	if len(host) > MaxHostBytes {
		return fmt.Errorf("%w: target_host exceeds max length", ErrInvalidAuditEvent)
	}
	if strings.ContainsAny(host, " \t\r\n\x00/?#@\\") {
		return fmt.Errorf("%w: target_host %q must be a bare host without path, query, or credentials", ErrSensitivePlaintextRejected, host)
	}
	if ContainsSensitiveSecretMaterial(host) {
		return fmt.Errorf("%w: target_host contains secret material", ErrSensitivePlaintextRejected)
	}
	return nil
}

// ValidateEventNoSensitivePlaintext checks an existing AuditEvent against all
// zero-plaintext and structural invariants.
func ValidateEventNoSensitivePlaintext(ev AuditEvent) error {
	return ValidateEventInput(EventInput{
		TenantID:               ev.TenantID,
		EventID:                ev.EventID,
		EventType:              ev.EventType,
		OccurredAt:             ev.OccurredAt,
		ActorID:                ev.ActorID,
		ActorRole:              ev.ActorRole,
		ComputerID:             ev.ComputerID,
		Action:                 ev.Action,
		Outcome:                ev.Outcome,
		PolicyVersion:          ev.PolicyVersion,
		NetworkMode:            ev.NetworkMode,
		DomainClass:            ev.DomainClass,
		TargetHost:             ev.TargetHost,
		ModelSource:            ev.ModelSource,
		ModelID:                ev.ModelID,
		BytesSent:              ev.BytesSent,
		BytesReceived:          ev.BytesReceived,
		LocalTokens:            ev.LocalTokens,
		PoolTokens:             ev.PoolTokens,
		CloudTokens:            ev.CloudTokens,
		RedactedTotal:          ev.RedactedTotal,
		RedactedCategoryCounts: ev.RedactedCategoryCounts,
		AirgapLocked:           ev.AirgapLocked,
		Attributes:             ev.Attributes,
	})
}

func normalizeEventInput(in EventInput) EventInput {
	norm := EventInput{
		TenantID:      strings.TrimSpace(in.TenantID),
		EventID:       strings.TrimSpace(in.EventID),
		EventType:     EventType(strings.TrimSpace(string(in.EventType))),
		OccurredAt:    in.OccurredAt.UTC().Truncate(time.Microsecond),
		ActorID:       strings.TrimSpace(in.ActorID),
		ActorRole:     strings.TrimSpace(in.ActorRole),
		ComputerID:    strings.TrimSpace(in.ComputerID),
		Action:        strings.TrimSpace(in.Action),
		Outcome:       strings.TrimSpace(in.Outcome),
		PolicyVersion: strings.TrimSpace(in.PolicyVersion),
		NetworkMode:   strings.TrimSpace(in.NetworkMode),
		DomainClass:   in.DomainClass,
		TargetHost:    strings.ToLower(strings.TrimRight(strings.TrimSpace(in.TargetHost), ".")),
		ModelSource:   strings.TrimSpace(in.ModelSource),
		ModelID:       strings.TrimSpace(in.ModelID),
		BytesSent:     in.BytesSent,
		BytesReceived: in.BytesReceived,
		LocalTokens:   in.LocalTokens,
		PoolTokens:    in.PoolTokens,
		CloudTokens:   in.CloudTokens,
		RedactedTotal: in.RedactedTotal,
		AirgapLocked:  in.AirgapLocked,
	}
	if len(in.RedactedCategoryCounts) > 0 {
		norm.RedactedCategoryCounts = make(map[string]int, len(in.RedactedCategoryCounts))
		sum := 0
		for k, v := range in.RedactedCategoryCounts {
			norm.RedactedCategoryCounts[k] = v
			sum += v
		}
		if norm.RedactedTotal < sum {
			norm.RedactedTotal = sum
		}
	}
	if len(in.Attributes) > 0 {
		norm.Attributes = make(map[string]string, len(in.Attributes))
		for k, v := range in.Attributes {
			norm.Attributes[k] = v
		}
	}
	return norm
}
