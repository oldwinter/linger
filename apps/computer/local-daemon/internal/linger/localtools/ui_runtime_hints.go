package localtools

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

func (u *uiExecution) observeAppHint(ctx context.Context, callArgs, result json.RawMessage) {
	u.observeComputerAppHint(ctx, "", callArgs, result)
}

func (u *uiExecution) observeComputerAppHint(ctx context.Context, method string, callArgs, result json.RawMessage) {
	if strings.HasPrefix(u.lastLearnedTargetKey, "site:") {
		u.lastLearnedTargetKey = ""
	}
	if strings.HasPrefix(u.lastAppHintKey, "site:") {
		u.lastAppHintKey = ""
	}
	callPID, callWID, hasExplicitAppTarget, sharedHostPID := extractComputerTargetHintMeta(method, callArgs, result)
	resolver := u.appHintPIDLookup
	if resolver == nil {
		resolver = pidAppIdentity
	}
	canonicalID := extractCanonicalAppIDWithMethod(ctx, u.targetOS(), method, callArgs, result, resolver)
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

	if canonicalID != "" {
		u.observeTakeoverWorkspaceHints(canonicalID, windowTitle)
	}
	if !u.features.AppHints && !u.features.SiteHints {
		return
	}
	if canonicalID == "" {
		hasActiveApp := u.lastLearnedTargetKey != "" || u.lastAppHintKey != ""
		if hasActiveApp && !hasExplicitAppTarget {
			if u.lastHintPID == 0 && callPID > 0 && (u.lastHintWID == 0 || callWID == 0 || callWID == u.lastHintWID) {
				u.lastHintPID = callPID
			}
			if u.lastHintWID == 0 && callWID > 0 && (u.lastHintPID == 0 || callPID == 0 || callPID == u.lastHintPID) {
				u.lastHintWID = callWID
			}
		}
		pidMismatch := callPID > 0 && u.lastHintPID > 0 && callPID != u.lastHintPID
		widMismatch := callWID > 0 && u.lastHintWID > 0 && callWID != u.lastHintWID && (u.lastHintSharedHostPID || callPID == 0 || callPID != u.lastHintPID)
		if hasExplicitAppTarget || !hasActiveApp || pidMismatch || widMismatch {
			u.lastLearnedTargetKey = ""
			u.lastAppHintKey = ""
			u.lastHintPID = 0
			u.lastHintWID = 0
			u.lastHintSharedHostPID = false
		}
		return
	}
	if callPID > 0 {
		u.lastHintPID = callPID
	} else if hasExplicitAppTarget {
		u.lastHintPID = 0
	}
	if callWID > 0 {
		u.lastHintWID = callWID
	} else if hasExplicitAppTarget {
		u.lastHintWID = 0
	}
	u.lastHintSharedHostPID = sharedHostPID
	u.lastLearnedTargetKey = ""
	if u.features.SiteHints {
		if appTargetKey, ok := canonicalAppHintTarget(canonicalID); ok {
			u.lastLearnedTargetKey = appTargetKey
		}
	}
	var key, baseHint string
	var hasStatic bool
	if u.features.AppHints {
		key, baseHint, hasStatic = lookupAppHint(u.targetOS(), canonicalID)
	}
	learnedText := ""
	if u.features.SiteHints && u.manager != nil && u.lastLearnedTargetKey != "" {
		learnedText = u.manager.LearnedUIHintText(u.tenantID, u.ownerActorID, u.lastLearnedTargetKey)
	}
	if !hasStatic && learnedText == "" {
		u.lastAppHintKey = ""
		return
	}
	if key == "" {
		key = u.lastLearnedTargetKey
	}
	hint := combineBoundedUIHint(baseHint, learnedText)
	if hint == "" {
		u.lastAppHintKey = ""
		return
	}
	u.lastAppHintKey = key
	if u.injectedAppHints == nil {
		u.injectedAppHints = map[string]bool{}
	}
	if u.injectedAppHints[key] {
		return
	}
	u.injectedAppHints[key] = true
	u.pendingAppHints = append(u.pendingAppHints, hint)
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
