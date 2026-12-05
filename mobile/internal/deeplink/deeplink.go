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
)

// Kind identifies the destination route encoded by a validated deep-link URI.
type Kind string

const (
	KindPair     Kind = "pair"
	KindApproval Kind = "approval"
	KindTalk     Kind = "talk"
	KindBriefing Kind = "briefing"
	KindRoom     Kind = "room"
)

// Link holds the sanitized destination and routing parameters of a parsed URI.
type Link struct {
	Kind       Kind
	RawURI     string
	HostID     string
	RoomID     string
	DecisionID string
	EventID    string
	Utterance  string
	Source     string
}

// ErrInvalidURI indicates a malformed, unsupported, or unsafe deep-link URI.
var ErrInvalidURI = errors.New("deeplink: invalid deep-link URI")

var (
	idSegmentRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
	sourceRE    = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)
)

// IsSupportedScheme reports whether raw starts with lingerx:// or linger://.
func IsSupportedScheme(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	return strings.HasPrefix(lower, "lingerx://") || strings.HasPrefix(lower, "linger://")
}

// Parse validates and parses a lingerx:// or linger:// deep-link URI.
// It rejects oversized inputs, control or bidi-override characters, path
// traversal segments, unknown routes, and malformed identifiers.
func Parse(raw string) (Link, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > MaxURILength {
		return Link{}, ErrInvalidURI
	}
	if containsUnsafeChars(trimmed) {
		return Link{}, ErrInvalidURI
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return Link{}, fmt.Errorf("%w: %v", ErrInvalidURI, err)
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "lingerx" && scheme != "linger" {
		return Link{}, ErrInvalidURI
	}
	if u.User != nil || u.Port() != "" || u.Opaque != "" {
		return Link{}, ErrInvalidURI
	}
	if strings.ContainsAny(u.Path, "\\") || strings.ContainsAny(u.RawPath, "\\") {
		return Link{}, ErrInvalidURI
	}
	if hasTraversalSegment(u.Path) || hasTraversalSegment(u.RawPath) || hasEncodedDotSegment(u.EscapedPath()) {
		return Link{}, ErrInvalidURI
	}

	route := strings.ToLower(strings.TrimSpace(u.Host))
	segments, ok := parsePathSegments(u.Path)
	if !ok {
		return Link{}, ErrInvalidURI
	}

	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return Link{}, ErrInvalidURI
	}

	switch route {
	case string(KindPair):
		if len(segments) > 0 {
			return Link{}, ErrInvalidURI
		}
		return Link{
			Kind:   KindPair,
			RawURI: trimmed,
		}, nil

	case string(KindApproval):
		if len(segments) > 1 {
			return Link{}, ErrInvalidURI
		}
		decisionID := ""
		if len(segments) == 1 {
			if !isValidID(segments[0]) {
				return Link{}, ErrInvalidURI
			}
			decisionID = segments[0]
		}
		qDecisionID, ok := optionalID(q, "decision_id")
		if !ok {
			return Link{}, ErrInvalidURI
		}
		if qDecisionID != "" {
			if decisionID != "" && decisionID != qDecisionID {
				return Link{}, ErrInvalidURI
			}
			decisionID = qDecisionID
		}
		roomID, ok := optionalID(q, "room_id")
		if !ok {
			return Link{}, ErrInvalidURI
		}
		hostID, ok := optionalID(q, "host_id")
		if !ok {
			return Link{}, ErrInvalidURI
		}
		eventID, ok := optionalID(q, "event_id")
		if !ok {
			return Link{}, ErrInvalidURI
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
			return Link{}, ErrInvalidURI
		}
		hostID, ok := optionalID(q, "host_id")
		if !ok {
			return Link{}, ErrInvalidURI
		}
		utterance := strings.TrimSpace(q.Get("utterance"))
		if containsUnsafeChars(utterance) || utf8.RuneCountInString(utterance) > MaxUtteranceRunes {
			return Link{}, ErrInvalidURI
		}
		source := strings.ToLower(strings.TrimSpace(q.Get("source")))
		if source != "" && !sourceRE.MatchString(source) {
			return Link{}, ErrInvalidURI
		}
		return Link{
			Kind:      KindTalk,
			RawURI:    trimmed,
			HostID:    hostID,
			Utterance: utterance,
			Source:    source,
		}, nil

	case string(KindBriefing):
		if len(segments) > 0 {
			return Link{}, ErrInvalidURI
		}
		hostID, ok := optionalID(q, "host_id")
		if !ok {
			return Link{}, ErrInvalidURI
		}
		return Link{
			Kind:   KindBriefing,
			RawURI: trimmed,
			HostID: hostID,
		}, nil

	case string(KindRoom):
		if len(segments) != 1 || !isValidID(segments[0]) {
			return Link{}, ErrInvalidURI
		}
		hostID, ok := optionalID(q, "host_id")
		if !ok {
			return Link{}, ErrInvalidURI
		}
		eventID, ok := optionalID(q, "event_id")
		if !ok {
			return Link{}, ErrInvalidURI
		}
		return Link{
			Kind:    KindRoom,
			RawURI:  trimmed,
			RoomID:  segments[0],
			HostID:  hostID,
			EventID: eventID,
		}, nil

	default:
		return Link{}, ErrInvalidURI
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

// BuildTalkURI builds a canonical lingerx://talk deep link.
func BuildTalkURI(hostID, utterance, source string) string {
	u := url.URL{Scheme: "lingerx", Host: string(KindTalk)}
	q := url.Values{}
	if id := strings.TrimSpace(hostID); isValidID(id) {
		q.Set("host_id", id)
	}
	if utt := strings.TrimSpace(utterance); utt != "" && !containsUnsafeChars(utt) {
		if utf8.RuneCountInString(utt) > MaxUtteranceRunes {
			utt = string([]rune(utt)[:MaxUtteranceRunes])
		}
		q.Set("utterance", utt)
	}
	if src := strings.ToLower(strings.TrimSpace(source)); sourceRE.MatchString(src) {
		q.Set("source", src)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// BuildBriefingURI builds a canonical lingerx://briefing deep link.
func BuildBriefingURI(hostID string) string {
	u := url.URL{Scheme: "lingerx", Host: string(KindBriefing)}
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

func optionalID(q url.Values, key string) (string, bool) {
	raw := strings.TrimSpace(q.Get(key))
	if raw == "" {
		return "", true
	}
	if !isValidID(raw) {
		return "", false
	}
	return raw, true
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
	for _, r := range s {
		if r < 0x20 || r == 0x7f || r == '\u2028' || r == '\u2029' {
			return true
		}
		if (r >= '\u202A' && r <= '\u202E') || (r >= '\u2066' && r <= '\u2069') {
			return true
		}
	}
	return false
}
