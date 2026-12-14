package workitem

import (
	"encoding/json"
	"net/url"
	"strings"
	"unicode/utf8"
)

const (
	maxExternalLinks       = 20
	maxExternalLinkLabel   = 200
	maxExternalLinkURL     = 2048
	maxExternalLinkRef     = 256
	maxExternalLinkStatus  = 64
	maxExternalLinkSummary = 300
	maxWaitReasonRunes     = 500
	maxWakeSourceRunes     = 200
)

// NormalizeExternalLinks validates and normalizes structured external links attached to a Work Item.
func NormalizeExternalLinks(links []ExternalLink) ([]ExternalLink, error) {
	if len(links) == 0 {
		return []ExternalLink{}, nil
	}
	if len(links) > maxExternalLinks {
		return nil, ErrInvalid
	}
	normalized := make([]ExternalLink, 0, len(links))
	for _, link := range links {
		kind := strings.TrimSpace(link.Kind)
		if !validRequired(kind, "pr", "issue", "worktree", "herdr_terminal", "url") {
			return nil, ErrInvalid
		}
		label := strings.TrimSpace(link.Label)
		if label == "" || utf8.RuneCountInString(label) > maxExternalLinkLabel || hasControlChar(label, false) {
			return nil, ErrInvalid
		}
		rawURL := strings.TrimSpace(link.URL)
		if kind == "url" && rawURL == "" {
			return nil, ErrInvalid
		}
		if rawURL != "" {
			if utf8.RuneCountInString(rawURL) > maxExternalLinkURL || hasControlChar(rawURL, false) {
				return nil, ErrInvalid
			}
			parsed, err := url.ParseRequestURI(rawURL)
			if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
				return nil, ErrInvalid
			}
		}
		ref := strings.TrimSpace(link.Ref)
		if utf8.RuneCountInString(ref) > maxExternalLinkRef || hasControlChar(ref, false) {
			return nil, ErrInvalid
		}
		status := strings.TrimSpace(link.Status)
		if utf8.RuneCountInString(status) > maxExternalLinkStatus || hasControlChar(status, false) {
			return nil, ErrInvalid
		}
		summary := strings.TrimSpace(link.Summary)
		if utf8.RuneCountInString(summary) > maxExternalLinkSummary || hasControlChar(summary, false) {
			return nil, ErrInvalid
		}
		normalized = append(normalized, ExternalLink{
			Kind:    kind,
			Label:   label,
			URL:     rawURL,
			Ref:     ref,
			Status:  status,
			Summary: summary,
		})
	}
	return normalized, nil
}

// EncodeExternalLinks marshals normalized external links as a JSON array.
func EncodeExternalLinks(links []ExternalLink) ([]byte, error) {
	if len(links) == 0 {
		return []byte("[]"), nil
	}
	return json.Marshal(links)
}

// DecodeExternalLinks decodes persisted external link JSON bytes, defaulting to an empty slice.
func DecodeExternalLinks(raw []byte) []ExternalLink {
	if len(raw) == 0 {
		return []ExternalLink{}
	}
	var links []ExternalLink
	if err := json.Unmarshal(raw, &links); err != nil || links == nil {
		return []ExternalLink{}
	}
	return links
}

// NormalizeWaitReason trims and validates a Work Item wait reason string.
func NormalizeWaitReason(value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if utf8.RuneCountInString(trimmed) > maxWaitReasonRunes || hasControlChar(trimmed, true) {
		return "", ErrInvalid
	}
	return trimmed, nil
}

// NormalizeWakeSource trims and validates a Work Item wake source identifier.
func NormalizeWakeSource(value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if utf8.RuneCountInString(trimmed) > maxWakeSourceRunes || hasControlChar(trimmed, false) {
		return "", ErrInvalid
	}
	return trimmed, nil
}

func hasControlChar(value string, allowNewlineAndTab bool) bool {
	if !utf8.ValidString(value) {
		return true
	}
	for _, r := range value {
		if r == 0x7f {
			return true
		}
		if r < 0x20 {
			if allowNewlineAndTab && (r == '\n' || r == '\t') {
				continue
			}
			return true
		}
	}
	return false
}
