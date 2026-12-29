// Package deeplink parses, validates, and builds canonical lingerx:// (and
// legacy linger://) deep-link URIs for LingerX Mobile Pocket Handoff routing.
package deeplink

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	// MaxURILength bounds incoming deep-link URIs to prevent oversized payloads.
	MaxURILength = 4096
	// MaxUtteranceRunes bounds prefilled Quick-Talk utterances from deep links.
	MaxUtteranceRunes = 2000
	// MaxQueryParams bounds the number of query parameters accepted in any deep link.
	MaxQueryParams = 32
	// MaxQueryKeyLength bounds the byte length of any single query parameter name.
	MaxQueryKeyLength = 64
	// MaxQueryValueLength bounds the decoded byte length of any single query
	// parameter value, except the pair route's d payload which is bounded by
	// MaxURILength.
	MaxQueryValueLength = 2048
)

// Kind identifies the destination route encoded by a validated deep-link URI.
type Kind string

const (
	KindPair     Kind = "pair"
	KindApproval Kind = "approval"
	KindTalk     Kind = "talk"
	KindBriefing Kind = "briefing"
	KindRooms    Kind = "rooms"
	KindRoom     Kind = "room"
	KindWidget   Kind = "widget"
	KindHelpers  Kind = "helpers"
	KindHelper   Kind = "helper"
)

// Reason classifies why Parse rejected a deep-link URI so callers can surface
// calm, localized fail-closed guidance.
type Reason string

const (
	ReasonNone           Reason = ""
	ReasonMalformed      Reason = "malformed"
	ReasonOversized      Reason = "oversized"
	ReasonUnsafeChars    Reason = "unsafe_chars"
	ReasonUnknownRoute   Reason = "unknown_route"
	ReasonInvalidID      Reason = "invalid_id"
	ReasonDuplicateParam Reason = "duplicate_param"
	ReasonUnknownParam   Reason = "unknown_param"
)

// ParseError wraps ErrInvalidURI with a structured validation reason.
type ParseError struct {
	Reason Reason
	Detail string
}

func (e *ParseError) Error() string {
	if e == nil {
		return ErrInvalidURI.Error()
	}
	if e.Detail == "" {
		return fmt.Sprintf("%v (%s)", ErrInvalidURI, e.Reason)
	}
	return fmt.Sprintf("%v (%s: %s)", ErrInvalidURI, e.Reason, e.Detail)
}

// Unwrap preserves compatibility with errors.Is(err, ErrInvalidURI).
func (e *ParseError) Unwrap() error {
	return ErrInvalidURI
}

func newParseError(reason Reason, detail string) error {
	return &ParseError{Reason: reason, Detail: detail}
}

// ErrorReason returns the structured rejection Reason for a Parse error.
func ErrorReason(err error) Reason {
	if err == nil {
		return ReasonNone
	}
	var pe *ParseError
	if errors.As(err, &pe) && pe.Reason != ReasonNone {
		return pe.Reason
	}
	return ReasonMalformed
}

// ErrorI18nKey maps a deep-link rejection error to a user-facing localized toast key.
func ErrorI18nKey(err error) string {
	switch ErrorReason(err) {
	case ReasonUnknownRoute:
		return "handoff.deeplink.unknown_action"
	case ReasonInvalidID, ReasonDuplicateParam, ReasonUnknownParam:
		return "handoff.deeplink.invalid_target"
	default:
		return "handoff.deeplink.invalid"
	}
}

// Link holds the sanitized destination and routing parameters of a parsed URI.
type Link struct {
	Kind       Kind
	RawURI     string
	HostID     string
	RoomID     string
	HelperID   string
	DecisionID string
	BriefingID string
	WidgetID   string
	EventID    string
	MessageID  string
	Utterance  string
	Source     string
}

// ErrInvalidURI indicates a malformed, unsupported, or unsafe deep-link URI.
var ErrInvalidURI = errors.New("deeplink: invalid deep-link URI")

var (
	idSegmentRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
	sourceRE    = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)
)

// IsValidID reports whether s matches the strict deep-link identifier grammar
// (1-128 ASCII alphanumerics, underscores, or hyphens starting with alphanumeric).
func IsValidID(s string) bool {
	return isValidID(s)
}

// IsSupportedScheme reports whether raw starts with lingerx:// or linger://.
func IsSupportedScheme(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	return strings.HasPrefix(lower, "lingerx://") || strings.HasPrefix(lower, "linger://")
}

// Parse validates and parses a lingerx:// or linger:// deep-link URI.
// It fails closed on oversized inputs, control or bidi-override characters
// (raw or percent-encoded), invalid UTF-8, fragments, path traversal segments,
// duplicate or unknown parameters, unknown routes/actions, and malformed IDs.
func Parse(raw string) (Link, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return Link{}, newParseError(ReasonMalformed, "empty URI")
	}
	if len(trimmed) > MaxURILength {
		return Link{}, newParseError(ReasonOversized, "URI exceeds max length")
	}
	if containsUnsafeChars(trimmed) {
		return Link{}, newParseError(ReasonUnsafeChars, "unsafe characters in URI")
	}
	if strings.Contains(trimmed, "#") {
		return Link{}, newParseError(ReasonMalformed, "fragment not permitted")
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return Link{}, newParseError(ReasonMalformed, err.Error())
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "lingerx" && scheme != "linger" {
		return Link{}, newParseError(ReasonMalformed, "unsupported scheme")
	}
	if u.User != nil || u.Port() != "" || u.Opaque != "" || u.Fragment != "" {
		return Link{}, newParseError(ReasonMalformed, "unexpected authority or opaque component")
	}
	if containsUnsafeChars(u.Host) || containsUnsafeChars(u.Path) {
		return Link{}, newParseError(ReasonUnsafeChars, "unsafe decoded characters in path or host")
	}
	if strings.ContainsAny(u.Path, "\\") || strings.ContainsAny(u.RawPath, "\\") {
		return Link{}, newParseError(ReasonMalformed, "backslash in path")
	}
	if hasTraversalSegment(u.Path) || hasTraversalSegment(u.RawPath) || hasEncodedDotSegment(u.EscapedPath()) {
		return Link{}, newParseError(ReasonMalformed, "path traversal segment")
	}

	route := strings.ToLower(strings.TrimSpace(u.Host))
	segments, ok := parsePathSegments(u.Path)
	if !ok {
		return Link{}, newParseError(ReasonMalformed, "invalid path segments")
	}

	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return Link{}, newParseError(ReasonMalformed, "malformed query string")
	}
	if err := validateQueryCommon(route, q); err != nil {
		return Link{}, err
	}

	switch route {
	case string(KindPair):
		if len(segments) > 0 {
			return Link{}, newParseError(ReasonMalformed, "pair link must not include path segments")
		}
		if len(q) == 0 {
			return Link{}, newParseError(ReasonInvalidID, "pair link missing query parameters")
		}
		return Link{
			Kind:   KindPair,
			RawURI: trimmed,
		}, nil

	case string(KindApproval), "approvals":
		if len(segments) > 1 {
			return Link{}, newParseError(ReasonMalformed, "too many approval path segments")
		}
		if err := rejectUnknownParams(q, "decision_id", "room_id", "host_id", "event_id"); err != nil {
			return Link{}, err
		}
		decisionID := ""
		if len(segments) == 1 {
			if !isValidID(segments[0]) {
				return Link{}, newParseError(ReasonInvalidID, "invalid decision_id path segment")
			}
			decisionID = segments[0]
		}
		qDecisionID, err := optionalID(q, "decision_id")
		if err != nil {
			return Link{}, err
		}
		if qDecisionID != "" {
			if decisionID != "" && decisionID != qDecisionID {
				return Link{}, newParseError(ReasonDuplicateParam, "conflicting decision_id in path and query")
			}
			decisionID = qDecisionID
		}
		roomID, err := optionalID(q, "room_id")
		if err != nil {
			return Link{}, err
		}
		hostID, err := optionalID(q, "host_id")
		if err != nil {
			return Link{}, err
		}
		eventID, err := optionalID(q, "event_id")
		if err != nil {
			return Link{}, err
		}
		return Link{
			Kind:       KindApproval,
			RawURI:     trimmed,
			DecisionID: decisionID,
			RoomID:     roomID,
			HostID:     hostID,
			EventID:    eventID,
		}, nil

	case string(KindTalk):
		if len(segments) > 0 {
			return Link{}, newParseError(ReasonMalformed, "talk link must not include path segments")
		}
		if err := rejectUnknownParams(q, "host_id", "utterance", "source"); err != nil {
			return Link{}, err
		}
		hostID, err := optionalID(q, "host_id")
		if err != nil {
			return Link{}, err
		}
		utterance := ""
		if vals, present := q["utterance"]; present && len(vals) == 1 {
			utterance = strings.TrimSpace(vals[0])
			if utf8.RuneCountInString(utterance) > MaxUtteranceRunes {
				return Link{}, newParseError(ReasonOversized, "utterance exceeds max rune length")
			}
		}
		source := ""
		if vals, present := q["source"]; present && len(vals) == 1 {
			source = strings.ToLower(strings.TrimSpace(vals[0]))
			if source == "" || !sourceRE.MatchString(source) {
				return Link{}, newParseError(ReasonInvalidID, "invalid source parameter")
			}
		}
		return Link{
			Kind:      KindTalk,
			RawURI:    trimmed,
			HostID:    hostID,
			Utterance: utterance,
			Source:    source,
		}, nil

	case string(KindBriefing):
		if len(segments) > 1 {
			return Link{}, newParseError(ReasonMalformed, "too many briefing path segments")
		}
		if err := rejectUnknownParams(q, "host_id", "briefing_id"); err != nil {
			return Link{}, err
		}
		briefingID := ""
		if len(segments) == 1 {
			if !isValidID(segments[0]) {
				return Link{}, newParseError(ReasonInvalidID, "invalid briefing_id path segment")
			}
			briefingID = segments[0]
		}
		qBriefingID, err := optionalID(q, "briefing_id")
		if err != nil {
			return Link{}, err
		}
		if qBriefingID != "" {
			if briefingID != "" && briefingID != qBriefingID {
				return Link{}, newParseError(ReasonDuplicateParam, "conflicting briefing_id in path and query")
			}
			briefingID = qBriefingID
		}
		hostID, err := optionalID(q, "host_id")
		if err != nil {
			return Link{}, err
		}
		return Link{
			Kind:       KindBriefing,
			RawURI:     trimmed,
			HostID:     hostID,
			BriefingID: briefingID,
		}, nil

	case string(KindRooms):
		if len(segments) > 0 {
			return Link{}, newParseError(ReasonMalformed, "rooms link must not include path segments")
		}
		if err := rejectUnknownParams(q, "host_id"); err != nil {
			return Link{}, err
		}
		hostID, err := optionalID(q, "host_id")
		if err != nil {
			return Link{}, err
		}
		return Link{
			Kind:   KindRooms,
			RawURI: trimmed,
			HostID: hostID,
		}, nil

	case string(KindRoom):
		if len(segments) != 1 || !isValidID(segments[0]) {
			return Link{}, newParseError(ReasonInvalidID, "missing or invalid room_id path segment")
		}
		if err := rejectUnknownParams(q, "host_id", "event_id", "message"); err != nil {
			return Link{}, err
		}
		hostID, err := optionalID(q, "host_id")
		if err != nil {
			return Link{}, err
		}
		eventID, err := optionalID(q, "event_id")
		if err != nil {
			return Link{}, err
		}
		messageID, err := optionalID(q, "message")
		if err != nil {
			return Link{}, err
		}
		if eventID != "" && messageID != "" && eventID != messageID {
			return Link{}, newParseError(ReasonDuplicateParam, "conflicting event_id and message parameters")
		}
		return Link{
			Kind:      KindRoom,
			RawURI:    trimmed,
			RoomID:    segments[0],
			HostID:    hostID,
			EventID:   eventID,
			MessageID: messageID,
		}, nil

	case string(KindWidget):
		if len(segments) > 1 {
			return Link{}, newParseError(ReasonMalformed, "too many widget path segments")
		}
		if err := rejectUnknownParams(q, "widget_id", "room_id", "host_id"); err != nil {
			return Link{}, err
		}
		widgetID := ""
		if len(segments) == 1 {
			if !isValidID(segments[0]) {
				return Link{}, newParseError(ReasonInvalidID, "invalid widget_id path segment")
			}
			widgetID = segments[0]
		}
		qWidgetID, err := optionalID(q, "widget_id")
		if err != nil {
			return Link{}, err
		}
		if qWidgetID != "" {
			if widgetID != "" && widgetID != qWidgetID {
				return Link{}, newParseError(ReasonDuplicateParam, "conflicting widget_id in path and query")
			}
			widgetID = qWidgetID
		}
		roomID, err := optionalID(q, "room_id")
		if err != nil {
			return Link{}, err
		}
		hostID, err := optionalID(q, "host_id")
		if err != nil {
			return Link{}, err
		}
		return Link{
			Kind:     KindWidget,
			RawURI:   trimmed,
			WidgetID: widgetID,
			RoomID:   roomID,
			HostID:   hostID,
		}, nil

	case string(KindHelpers):
		if len(segments) > 0 {
			return Link{}, newParseError(ReasonMalformed, "helpers link must not include path segments")
		}
		if err := rejectUnknownParams(q, "host_id"); err != nil {
			return Link{}, err
		}
		hostID, err := optionalID(q, "host_id")
		if err != nil {
			return Link{}, err
		}
		return Link{
			Kind:   KindHelpers,
			RawURI: trimmed,
			HostID: hostID,
		}, nil

	case string(KindHelper):
		if len(segments) != 1 || !isValidID(segments[0]) {
			return Link{}, newParseError(ReasonInvalidID, "missing or invalid helper_id path segment")
		}
		if err := rejectUnknownParams(q, "host_id"); err != nil {
			return Link{}, err
		}
		hostID, err := optionalID(q, "host_id")
		if err != nil {
			return Link{}, err
		}
		return Link{
			Kind:     KindHelper,
			RawURI:   trimmed,
			HelperID: segments[0],
			HostID:   hostID,
		}, nil

	default:
		return Link{}, newParseError(ReasonUnknownRoute, "unsupported deep-link route")
	}
}

// BuildApprovalURI builds a canonical lingerx://approval[/<decisionID>] deep link.
func BuildApprovalURI(decisionID, roomID, hostID, eventID string) string {
	u := url.URL{Scheme: "lingerx", Host: string(KindApproval)}
	decisionID = strings.TrimSpace(decisionID)
	if isValidID(decisionID) {
		u.Path = "/" + decisionID
	}
	q := url.Values{}
	if id := strings.TrimSpace(roomID); isValidID(id) {
		q.Set("room_id", id)
	}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	if id := strings.TrimSpace(eventID); isValidID(id) {
		q.Set("event_id", id)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildRoomsURI builds a canonical lingerx://rooms deep link.
func BuildRoomsURI(hostID string) string {
	u := url.URL{Scheme: "lingerx", Host: string(KindRooms)}
	q := url.Values{}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildRoomURI builds a canonical lingerx://room/<roomID> deep link, or "" if roomID is invalid.
func BuildRoomURI(roomID, hostID, eventID string) string {
	roomID = strings.TrimSpace(roomID)
	if !isValidID(roomID) {
		return ""
	}
	u := url.URL{Scheme: "lingerx", Host: string(KindRoom), Path: "/" + roomID}
	q := url.Values{}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	if id := strings.TrimSpace(eventID); isValidID(id) {
		q.Set("event_id", id)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildRoomMessageURI builds a canonical lingerx://room/<roomID>?message=<messageID>
// deep link matching Desktop pinned-card cross-device handoff URIs. Returns ""
// when roomID is invalid or messageID is non-empty yet fails strict ID validation.
func BuildRoomMessageURI(roomID, messageID, hostID string) string {
	roomID = strings.TrimSpace(roomID)
	if !isValidID(roomID) {
		return ""
	}
	u := url.URL{Scheme: "lingerx", Host: string(KindRoom), Path: "/" + roomID}
	q := url.Values{}
	if id := strings.TrimSpace(messageID); id != "" {
		if !isValidID(id) {
			return ""
		}
		q.Set("message", id)
	}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildTalkURI builds a canonical lingerx://talk deep link, capping utterance
// so the encoded URI always fits within MaxURILength and MaxQueryValueLength.
func BuildTalkURI(hostID, utterance, source string) string {
	u := url.URL{Scheme: "lingerx", Host: string(KindTalk)}
	q := url.Values{}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	if src := strings.ToLower(strings.TrimSpace(source)); sourceRE.MatchString(src) {
		q.Set("source", src)
	}
	if utt := strings.TrimSpace(utterance); utt != "" && !containsUnsafeChars(utt) {
		runes := []rune(utt)
		if len(runes) > MaxUtteranceRunes {
			runes = runes[:MaxUtteranceRunes]
		}
		for len(runes) > 0 {
			candidate := strings.TrimSpace(string(runes))
			if candidate == "" {
				break
			}
			if len(candidate) <= MaxQueryValueLength {
				q.Set("utterance", candidate)
				u.RawQuery = q.Encode()
				if len(u.String()) <= MaxURILength {
					return u.String()
				}
			}
			// Trim down proportionally so large multi-byte UTF-8 utterances converge quickly.
			nextLen := len(runes) * 3 / 4
			if nextLen == len(runes) {
				nextLen--
			}
			runes = runes[:nextLen]
		}
		q.Del("utterance")
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildBriefingURI builds a canonical lingerx://briefing deep link.
func BuildBriefingURI(hostID string) string {
	return BuildBriefingSessionURI("", hostID)
}

// BuildBriefingSessionURI builds a canonical lingerx://briefing[/<briefingID>] deep link.
func BuildBriefingSessionURI(briefingID, hostID string) string {
	u := url.URL{Scheme: "lingerx", Host: string(KindBriefing)}
	briefingID = strings.TrimSpace(briefingID)
	if isValidID(briefingID) {
		u.Path = "/" + briefingID
	}
	q := url.Values{}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildWidgetURI builds a canonical lingerx://widget[/<widgetID>] deep link for
// iOS WidgetKit / Android Glance pinned live card taps. Returns "" when widgetID
// is non-empty yet fails strict identifier validation.
func BuildWidgetURI(widgetID, roomID, hostID string) string {
	u := url.URL{Scheme: "lingerx", Host: string(KindWidget)}
	widgetID = strings.TrimSpace(widgetID)
	if widgetID != "" {
		if !isValidID(widgetID) {
			return ""
		}
		u.Path = "/" + widgetID
	}
	q := url.Values{}
	if id := strings.TrimSpace(roomID); isValidID(id) {
		q.Set("room_id", id)
	}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildHelpersURI builds a canonical lingerx://helpers deep link.
func BuildHelpersURI(hostID string) string {
	u := url.URL{Scheme: "lingerx", Host: string(KindHelpers)}
	q := url.Values{}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildHelperURI builds a canonical lingerx://helper/<helperID> deep link, or "" if helperID is invalid.
func BuildHelperURI(helperID, hostID string) string {
	helperID = strings.TrimSpace(helperID)
	if !isValidID(helperID) {
		return ""
	}
	u := url.URL{Scheme: "lingerx", Host: string(KindHelper), Path: "/" + helperID}
	q := url.Values{}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

func isValidID(v string) bool {
	return idSegmentRE.MatchString(v)
}

func validateQueryCommon(route string, q url.Values) error {
	if len(q) > MaxQueryParams {
		return newParseError(ReasonOversized, "too many query parameters")
	}
	seenLower := make(map[string]struct{}, len(q))
	for k, vals := range q {
		if k == "" {
			return newParseError(ReasonMalformed, "empty query parameter name")
		}
		if len(k) > MaxQueryKeyLength {
			return newParseError(ReasonOversized, "query parameter name too long")
		}
		if containsUnsafeChars(k) {
			return newParseError(ReasonUnsafeChars, "unsafe characters in query key")
		}
		low := strings.ToLower(k)
		if _, dup := seenLower[low]; dup || len(vals) > 1 {
			return newParseError(ReasonDuplicateParam, "duplicate query parameter "+k)
		}
		seenLower[low] = struct{}{}
		maxValLen := MaxQueryValueLength
		if route == string(KindPair) && k == "d" {
			maxValLen = MaxURILength
		}
		for _, v := range vals {
			if len(v) > maxValLen {
				return newParseError(ReasonOversized, "query parameter value too long")
			}
			if containsUnsafeChars(v) {
				return newParseError(ReasonUnsafeChars, "unsafe characters in query value")
			}
		}
	}
	return nil
}

func rejectUnknownParams(q url.Values, allowed ...string) error {
	if len(q) == 0 {
		return nil
	}
	allowedSet := make(map[string]struct{}, len(allowed))
	for _, k := range allowed {
		allowedSet[k] = struct{}{}
	}
	for k := range q {
		if _, ok := allowedSet[k]; ok {
			continue
		}
		if strings.EqualFold(k, "action") {
			return newParseError(ReasonUnknownRoute, "unsupported action parameter")
		}
		return newParseError(ReasonUnknownParam, "unsupported query parameter "+k)
	}
	return nil
}

func optionalID(q url.Values, key string) (string, error) {
	vals, present := q[key]
	if !present {
		return "", nil
	}
	if len(vals) != 1 {
		return "", newParseError(ReasonDuplicateParam, "duplicate parameter "+key)
	}
	raw := strings.TrimSpace(vals[0])
	if raw == "" || !isValidID(raw) {
		return "", newParseError(ReasonInvalidID, "invalid identifier "+key)
	}
	return raw, nil
}

func parsePathSegments(p string) ([]string, bool) {
	if p == "" || p == "/" {
		return nil, true
	}
	if strings.Contains(p, "//") {
		return nil, false
	}
	trimmed := strings.Trim(p, "/")
	if trimmed == "" {
		return nil, true
	}
	parts := strings.Split(trimmed, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return nil, false
		}
	}
	return parts, true
}

func hasTraversalSegment(p string) bool {
	if p == "" {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "." || seg == ".." {
			return true
		}
	}
	return false
}

func hasEncodedDotSegment(escaped string) bool {
	low := strings.ToLower(escaped)
	return strings.Contains(low, "%2e") || strings.Contains(low, "%2f") || strings.Contains(low, "%5c")
}

func containsUnsafeChars(s string) bool {
	if !utf8.ValidString(s) {
		return true
	}
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) || r == '\u2028' || r == '\u2029' || r == '\uFEFF' {
			return true
		}
		if r == '\u200E' || r == '\u200F' || r == '\u061C' ||
			(r >= '\u202A' && r <= '\u202E') || (r >= '\u2066' && r <= '\u2069') {
			return true
		}
	}
	return false
}
