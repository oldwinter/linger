// Package googleoauth implements a local direct Google OAuth 2.0 PKCE engine,
// owner-only encrypted credential storage, and SSRF-locked Google REST adapters
// for Gmail, Google Calendar, and Google Drive.
package googleoauth

import (
	"fmt"
	"slices"
	"strings"
)

// AuthModeDirectOAuth identifies connections authorized directly through the
// user's own Google Cloud OAuth application instead of Composio.
const AuthModeDirectOAuth = "direct_oauth"

// Canonical minimal least-privilege scope identifiers supported for Direct
// Google OAuth mode.
const (
	ScopeGmailReadonly    = "gmail.readonly"
	ScopeGmailCompose     = "gmail.compose"
	ScopeCalendarReadonly = "calendar.readonly"
	ScopeCalendarEvents   = "calendar.events"
	ScopeDriveReadonly    = "drive.readonly"
	ScopeDriveFile        = "drive.file"
)

// ScopeInfo describes one selectable least-privilege Google OAuth scope.
type ScopeInfo struct {
	Key         string `json:"key"`
	URI         string `json:"uri"`
	Service     string `json:"service"`
	Access      string `json:"access"`
	Description string `json:"description"`
}

var scopeCatalog = []ScopeInfo{
	{
		Key:         ScopeGmailReadonly,
		URI:         "https://www.googleapis.com/auth/gmail.readonly",
		Service:     "gmail",
		Access:      "read",
		Description: "Read Gmail messages, threads, and profile metadata",
	},
	{
		Key:         ScopeGmailCompose,
		URI:         "https://www.googleapis.com/auth/gmail.compose",
		Service:     "gmail",
		Access:      "write",
		Description: "Create and update Gmail drafts (sending still requires confirmation)",
	},
	{
		Key:         ScopeCalendarReadonly,
		URI:         "https://www.googleapis.com/auth/calendar.readonly",
		Service:     "google_calendar",
		Access:      "read",
		Description: "Read Google Calendar calendars and events",
	},
	{
		Key:         ScopeCalendarEvents,
		URI:         "https://www.googleapis.com/auth/calendar.events",
		Service:     "google_calendar",
		Access:      "write",
		Description: "Create or modify Google Calendar events (mutations require confirmation)",
	},
	{
		Key:         ScopeDriveReadonly,
		URI:         "https://www.googleapis.com/auth/drive.readonly",
		Service:     "googledrive",
		Access:      "read",
		Description: "Search, inspect, download, and export Google Drive files",
	},
	{
		Key:         ScopeDriveFile,
		URI:         "https://www.googleapis.com/auth/drive.file",
		Service:     "googledrive",
		Access:      "write",
		Description: "Access and create per-file Google Drive items opened with this app",
	},
}

var (
	scopeByKey = buildScopeByKey()
	scopeByURI = buildScopeByURI()
)

func buildScopeByKey() map[string]ScopeInfo {
	out := make(map[string]ScopeInfo, len(scopeCatalog))
	for _, item := range scopeCatalog {
		out[item.Key] = item
	}
	return out
}

func buildScopeByURI() map[string]ScopeInfo {
	out := make(map[string]ScopeInfo, len(scopeCatalog))
	for _, item := range scopeCatalog {
		out[item.URI] = item
	}
	return out
}

// Catalog returns a copy of all selectable least-privilege Google OAuth scopes.
func Catalog() []ScopeInfo {
	return slices.Clone(scopeCatalog)
}

// DefaultScopes returns the minimal read-only scope set across Gmail, Google
// Calendar, and Google Drive.
func DefaultScopes() []string {
	return []string{ScopeGmailReadonly, ScopeCalendarReadonly, ScopeDriveReadonly}
}

// NormalizeScopes validates and deduplicates scope keys or full Google scope
// URIs, preserving catalog order. Unknown or overly broad scopes fail closed
// with ErrInvalidScope.
func NormalizeScopes(raw []string) ([]ScopeInfo, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: at least one scope must be selected", ErrInvalidScope)
	}
	selected := make(map[string]ScopeInfo, len(raw))
	for _, entry := range raw {
		trimmed := strings.TrimSpace(entry)
		if trimmed == "" {
			continue
		}
		info, ok := scopeByKey[trimmed]
		if !ok {
			info, ok = scopeByURI[trimmed]
		}
		if !ok {
			return nil, fmt.Errorf("%w: unsupported Google scope %q", ErrInvalidScope, trimmed)
		}
		selected[info.Key] = info
	}
	if len(selected) == 0 {
		return nil, fmt.Errorf("%w: at least one scope must be selected", ErrInvalidScope)
	}
	ordered := make([]ScopeInfo, 0, len(selected))
	for _, item := range scopeCatalog {
		if info, ok := selected[item.Key]; ok {
			ordered = append(ordered, info)
		}
	}
	return ordered, nil
}

// ScopeKeys extracts canonical scope keys from normalized scope descriptors.
func ScopeKeys(scopes []ScopeInfo) []string {
	keys := make([]string, 0, len(scopes))
	for _, item := range scopes {
		keys = append(keys, item.Key)
	}
	return keys
}

// ScopeURIs extracts full Google OAuth scope URIs from normalized descriptors.
func ScopeURIs(scopes []ScopeInfo) []string {
	uris := make([]string, 0, len(scopes))
	for _, item := range scopes {
		uris = append(uris, item.URI)
	}
	return uris
}

// ParseGrantedScopes converts a space-delimited Google OAuth scope string into
// canonical known scope keys. Unknown scopes returned by upstream are ignored.
func ParseGrantedScopes(raw string) []string {
	fields := strings.Fields(raw)
	seen := make(map[string]bool, len(fields))
	for _, field := range fields {
		if info, ok := scopeByURI[field]; ok {
			seen[info.Key] = true
		} else if info, ok := scopeByKey[field]; ok {
			seen[info.Key] = true
		}
	}
	out := make([]string, 0, len(seen))
	for _, item := range scopeCatalog {
		if seen[item.Key] {
			out = append(out, item.Key)
		}
	}
	return out
}

// ServicesFromScopes maps canonical scope keys to the ordered list of Google
// connector services they enable.
func ServicesFromScopes(keys []string) []string {
	serviceOrder := []string{"gmail", "google_calendar", "googledrive"}
	enabled := make(map[string]bool, len(serviceOrder))
	for _, key := range keys {
		if info, ok := scopeByKey[key]; ok {
			enabled[info.Service] = true
		}
	}
	out := make([]string, 0, len(enabled))
	for _, svc := range serviceOrder {
		if enabled[svc] {
			out = append(out, svc)
		}
	}
	return out
}
