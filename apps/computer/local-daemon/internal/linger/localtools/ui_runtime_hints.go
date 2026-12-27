package localtools

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

func (u *uiExecution) observeAppHint(ctx context.Context, callArgs, result json.RawMessage) {
	resolver := u.appHintPIDLookup
	if resolver == nil {
		resolver = pidAppIdentity
	}
	canonicalID := extractCanonicalAppID(ctx, u.targetOS(), callArgs, result, resolver)
	parsed := parseObservedToolCallPayload(callArgs, result)
	windowTitle := parsed.title

	// Record a lightweight read-only boundary summary for #44 human takeover
	// synthesis (0 keystrokes, 0 clipboard, secure fields stripped) in a single
	// streaming pass that computes one precomputed privacy verdict and a bounded
	// display slice reused by all downstream consumers.
	if u.manager != nil && (canonicalID != "" || windowTitle != "") {
		opID := ""
		if u.humanTakeoverOp != nil {
			opID = strings.TrimSpace(u.humanTakeoverOp.humanTakeoverOpID())
		}
		if opID != "" {
			var exclusions []uiruntime.PrivacyExclusionRule
			if u.humanTakeover != nil {
				exclusions = u.humanTakeover.EffectivePrivacyExclusions()
			}
			boundary := buildObservedTakeoverBoundaryFromBody(
				uiruntime.TakeoverBoundarySnapshot{
					AppBundleID:      canonicalID,
					AppName:          parsed.appName,
					WindowTitle:      windowTitle,
					IsSecureFocused:  parsed.isSecureFocused,
					HasSecureElement: parsed.isSecureFocused,
					IsPrivateWindow:  parsed.isPrivate,
					BrowserURL:       parsed.browserURL,
				},
				parsed.body,
				exclusions,
			)
			u.manager.storeObservedTakeoverBoundary(opID, boundary)
			if u.humanTakeover != nil {
				u.humanTakeover.CompleteTakeoverCapsuleWithObservation(opID, boundary)
			}
		}
	}

	if canonicalID == "" {
		return
	}

	// 1. Canonical built-in OS app hints (existing lazy hint mechanism).
	if u.features.AppHints {
		if key, hint, ok := lookupAppHint(u.targetOS(), canonicalID); ok {
			u.lastAppHintKey = key
			if u.injectedAppHints == nil {
				u.injectedAppHints = map[string]bool{}
			}
			if !u.injectedAppHints[key] {
				u.injectedAppHints[key] = true
				u.pendingAppHints = append(u.pendingAppHints, hint)
			}
		}
	}

	// 2. User-confirmed #44 workspace CUA takeover workaround hints
	// (.linger-cua-hints.json, max 3 per matching window, prompt-isolated).
	u.observeTakeoverWorkspaceHints(canonicalID, windowTitle)
}

func (u *uiExecution) observeTakeoverWorkspaceHints(canonicalID, windowTitle string) {
	// Guide replay follows the active window even when it has no new hints.
	u.lastTakeoverHintBundle = canonicalID
	u.lastTakeoverHintWindow = windowTitle
	wsDir := strings.TrimSpace(u.takeoverHintsWorkspaceDir)
	if wsDir == "" || canonicalID == "" {
		return
	}
	normBundle := strings.ToLower(strings.TrimSpace(canonicalID))
	normWin := strings.ToLower(strings.TrimSpace(windowTitle))
	windowKey := normBundle + "|" + normWin

	if u.injectedTakeoverHints == nil {
		u.injectedTakeoverHints = map[string]bool{}
	}
	if u.injectedTakeoverHints[windowKey] {
		return
	}

	var exclusions []uiruntime.PrivacyExclusionRule
	if u.humanTakeover != nil {
		exclusions = u.humanTakeover.EffectivePrivacyExclusions()
	}
	store := uiruntime.NewCUAHintsStore(wsDir)
	matched := store.MatchForWindow(canonicalID, windowTitle, exclusions, uiruntime.MaxInjectedCUAHints, true)
	if len(matched) == 0 {
		return
	}
	formatted := uiruntime.FormatCUAHintsForPrompt(canonicalID, windowTitle, matched)
	if formatted == "" {
		return
	}
	u.injectedTakeoverHints[windowKey] = true
	u.pendingTakeoverHints = append(u.pendingTakeoverHints, formatted)
}

func (u *uiExecution) reloadTakeoverWorkspaceHintsAfterGuide() string {
	wsDir := strings.TrimSpace(u.takeoverHintsWorkspaceDir)
	if wsDir == "" || u.lastTakeoverHintBundle == "" {
		return ""
	}
	var exclusions []uiruntime.PrivacyExclusionRule
	if u.humanTakeover != nil {
		exclusions = u.humanTakeover.EffectivePrivacyExclusions()
	}
	store := uiruntime.NewCUAHintsStore(wsDir)
	matched := store.MatchForWindow(u.lastTakeoverHintBundle, u.lastTakeoverHintWindow, exclusions, uiruntime.MaxInjectedCUAHints, false)
	if len(matched) == 0 {
		return ""
	}
	formatted := uiruntime.FormatCUAHintsForPrompt(u.lastTakeoverHintBundle, u.lastTakeoverHintWindow, matched)
	if formatted != "" {
		key := strings.ToLower(strings.TrimSpace(u.lastTakeoverHintBundle)) + "|" + strings.ToLower(strings.TrimSpace(u.lastTakeoverHintWindow))
		u.injectedTakeoverHints = map[string]bool{key: true}
	}
	return formatted
}
