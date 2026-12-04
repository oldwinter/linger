// Package directgoogle implements TeamHub's Direct Google OAuth configuration,
// Composio coexistence metadata, and 4-tier server-side write guardrails
// (including strict Sponsor confirmation cards with SHA-256 draft locking).
package directgoogle

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// LoopbackRedirectPattern documents the ephemeral IPv4 loopback callback URL
// pattern used by local-daemon Direct Google OAuth flows.
const LoopbackRedirectPattern = "http://127.0.0.1:<port>/oauth2/callback"

// AuthMode constants distinguish local Direct Google OAuth from Composio-managed
// connections without mutating existing Composio accounts.
const (
	AuthModeDirectOAuth = httpapi.GoogleAuthModeDirectOAuth
	AuthModeComposio    = httpapi.GoogleAuthModeComposio
)

// Domain sentinel errors returned by Service and guardrail evaluators.
var (
	ErrInvalid        = errors.New("invalid Direct Google OAuth request")
	ErrForbidden      = errors.New("account does not belong to this Space")
	ErrStorageMissing = errors.New("secret encryption key is not configured on this deployment")
	ErrDraftChanged   = errors.New("draft changed after confirmation card was posted; send aborted")
	ErrDigestMismatch = errors.New("confirmed action digest does not match")
)

var availableScopes = []httpapi.GoogleDirectScopeDescriptor{
	{
		Key:         httpapi.GoogleDirectOAuthScopeGmailReadonly,
		Uri:         "https://www.googleapis.com/auth/gmail.readonly",
		Service:     httpapi.GoogleDirectServiceKeyGmail,
		Access:      httpapi.GoogleDirectScopeAccessRead,
		Description: "Read Gmail messages, threads, and profile metadata",
	},
	{
		Key:         httpapi.GoogleDirectOAuthScopeGmailCompose,
		Uri:         "https://www.googleapis.com/auth/gmail.compose",
		Service:     httpapi.GoogleDirectServiceKeyGmail,
		Access:      httpapi.GoogleDirectScopeAccessWrite,
		Description: "Create and update Gmail drafts (sending requires strict Sponsor confirmation)",
	},
	{
		Key:         httpapi.GoogleDirectOAuthScopeCalendarReadonly,
		Uri:         "https://www.googleapis.com/auth/calendar.readonly",
		Service:     httpapi.GoogleDirectServiceKeyGoogleCalendar,
		Access:      httpapi.GoogleDirectScopeAccessRead,
		Description: "Read Google Calendar calendars and events",
	},
	{
		Key:         httpapi.GoogleDirectOAuthScopeCalendarEvents,
		Uri:         "https://www.googleapis.com/auth/calendar.events",
		Service:     httpapi.GoogleDirectServiceKeyGoogleCalendar,
		Access:      httpapi.GoogleDirectScopeAccessWrite,
		Description: "Create or modify Google Calendar events (mutations require strict Sponsor confirmation)",
	},
	{
		Key:         httpapi.GoogleDirectOAuthScopeDriveReadonly,
		Uri:         "https://www.googleapis.com/auth/drive.readonly",
		Service:     httpapi.GoogleDirectServiceKeyGoogleDrive,
		Access:      httpapi.GoogleDirectScopeAccessRead,
		Description: "Search, inspect, download, and export Google Drive files",
	},
	{
		Key:         httpapi.GoogleDirectOAuthScopeDriveFile,
		Uri:         "https://www.googleapis.com/auth/drive.file",
		Service:     httpapi.GoogleDirectServiceKeyGoogleDrive,
		Access:      httpapi.GoogleDirectScopeAccessWrite,
		Description: "Create and access app-scoped Drive files (sharing requires strict Sponsor confirmation)",
	},
}

var scopeIndex = buildScopeIndex()

func buildScopeIndex() map[httpapi.GoogleDirectOAuthScope]httpapi.GoogleDirectScopeDescriptor {
	idx := make(map[httpapi.GoogleDirectOAuthScope]httpapi.GoogleDirectScopeDescriptor, len(availableScopes))
	for _, item := range availableScopes {
		idx[item.Key] = item
	}
	return idx
}

// AvailableScopes returns a copy of all selectable minimal Google OAuth scopes.
func AvailableScopes() []httpapi.GoogleDirectScopeDescriptor {
	return slices.Clone(availableScopes)
}

// NormalizeScopes validates and deduplicates scopes in canonical catalog order.
func NormalizeScopes(raw []httpapi.GoogleDirectOAuthScope) ([]httpapi.GoogleDirectOAuthScope, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: at least one least-privilege Google scope is required", ErrInvalid)
	}
	seen := make(map[httpapi.GoogleDirectOAuthScope]bool, len(raw))
	for _, scope := range raw {
		normalized := httpapi.GoogleDirectOAuthScope(strings.TrimSpace(string(scope)))
		if !normalized.Valid() {
			return nil, fmt.Errorf("%w: unsupported Google OAuth scope %q", ErrInvalid, string(scope))
		}
		seen[normalized] = true
	}
	ordered := make([]httpapi.GoogleDirectOAuthScope, 0, len(seen))
	for _, item := range availableScopes {
		if seen[item.Key] {
			ordered = append(ordered, item.Key)
		}
	}
	return ordered, nil
}

// BuildServiceStatuses computes coexistence status across Gmail, Google
// Calendar, and Google Drive given active Composio connections and local Direct
// Google OAuth state.
func BuildServiceStatuses(composioActive map[string]bool, directConnected bool, directScopes []httpapi.GoogleDirectOAuthScope, preferredMode httpapi.GoogleAuthMode) []httpapi.GoogleDirectServiceStatus {
	services := []httpapi.GoogleDirectServiceKey{
		httpapi.GoogleDirectServiceKeyGmail,
		httpapi.GoogleDirectServiceKeyGoogleCalendar,
		httpapi.GoogleDirectServiceKeyGoogleDrive,
	}
	scopesByService := make(map[httpapi.GoogleDirectServiceKey][]httpapi.GoogleDirectOAuthScope, len(services))
	for _, scope := range directScopes {
		if desc, ok := scopeIndex[scope]; ok {
			scopesByService[desc.Service] = append(scopesByService[desc.Service], scope)
		}
	}
	out := make([]httpapi.GoogleDirectServiceStatus, 0, len(services))
	for _, svc := range services {
		svcScopes := scopesByService[svc]
		if svcScopes == nil {
			svcScopes = []httpapi.GoogleDirectOAuthScope{}
		}
		composioOn := composioActive[string(svc)]
		directOn := directConnected && len(svcScopes) > 0
		effective := httpapi.GoogleServiceAuthModeNone
		switch {
		case directOn && composioOn:
			if preferredMode == AuthModeComposio {
				effective = httpapi.GoogleServiceAuthModeComposio
			} else {
				effective = httpapi.GoogleServiceAuthModeDirectOAuth
			}
		case directOn:
			effective = httpapi.GoogleServiceAuthModeDirectOAuth
		case composioOn:
			effective = httpapi.GoogleServiceAuthModeComposio
		}
		out = append(out, httpapi.GoogleDirectServiceStatus{
			Service:            svc,
			ComposioConnected:  composioOn,
			DirectOauthEnabled: directOn,
			EffectiveAuthMode:  effective,
			Scopes:             svcScopes,
		})
	}
	return out
}
