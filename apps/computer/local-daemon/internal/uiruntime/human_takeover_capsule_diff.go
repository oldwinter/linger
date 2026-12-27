package uiruntime

import (
	"fmt"
	"slices"
	"strings"
	"time"
)

func (c *HumanTakeoverController) pruneAwaitingFreshObsLocked(nowMono time.Duration) {
	for opID, slot := range c.awaitingFreshObs {
		if slot == nil || nowMono >= slot.expiresMono {
			delete(c.awaitingFreshObs, opID)
		}
	}
}

func (c *HumanTakeoverController) clearAwaitingFreshObsLocked(opID, pauseID string) {
	if slot := c.awaitingFreshObs[opID]; slot != nil && slot.pauseID == pauseID {
		delete(c.awaitingFreshObs, opID)
	}
}

func (c *HumanTakeoverController) pruneExpiredCapsulesLocked(nowMono time.Duration) {
	if c.pendingCapsule != nil && nowMono >= c.pendingCapsule.expiresMono {
		c.pendingCapsule.dismissed = true
		c.pendingCapsule = nil
	}
	for rid, rec := range c.roomPendingCapsules {
		if rec == nil || nowMono >= rec.expiresMono {
			if rec != nil {
				rec.dismissed = true
			}
			delete(c.roomPendingCapsules, rid)
		}
	}
}

func (c *HumanTakeoverController) findPendingCapsuleLocked(capsuleID, roomID string) *pendingCapsuleRecord {
	if roomID != "" {
		if rec := c.roomPendingCapsules[roomID]; rec != nil && rec.capsule.CapsuleID == capsuleID {
			return rec
		}
		if c.pendingCapsule != nil &&
			c.pendingCapsule.capsule.CapsuleID == capsuleID &&
			c.pendingCapsule.capsule.RoomID == roomID {
			return c.pendingCapsule
		}
		// Never cross room boundaries when a room_id is explicitly specified.
		return nil
	}
	if c.pendingCapsule != nil && c.pendingCapsule.capsule.CapsuleID == capsuleID {
		return c.pendingCapsule
	}
	for _, rec := range c.roomPendingCapsules {
		if rec != nil && rec.capsule.CapsuleID == capsuleID {
			return rec
		}
	}
	return nil
}

func (c *HumanTakeoverController) clearPendingCapsuleLocked(capsuleID, roomID string) bool {
	cleared := false
	if c.pendingCapsule != nil && (capsuleID == "" || c.pendingCapsule.capsule.CapsuleID == capsuleID) &&
		(roomID == "" || c.pendingCapsule.capsule.RoomID == roomID) {
		c.pendingCapsule.dismissed = true
		c.pendingCapsule = nil
		cleared = true
	}
	if roomID != "" {
		if rec := c.roomPendingCapsules[roomID]; rec != nil && (capsuleID == "" || rec.capsule.CapsuleID == capsuleID) {
			rec.dismissed = true
			delete(c.roomPendingCapsules, roomID)
			cleared = true
		}
	} else if capsuleID != "" {
		for rid, rec := range c.roomPendingCapsules {
			if rec != nil && rec.capsule.CapsuleID == capsuleID {
				rec.dismissed = true
				delete(c.roomPendingCapsules, rid)
				cleared = true
			}
		}
	} else {
		for rid, rec := range c.roomPendingCapsules {
			if rec != nil {
				rec.dismissed = true
			}
			delete(c.roomPendingCapsules, rid)
			cleared = true
		}
	}
	return cleared
}

func (c *HumanTakeoverController) capsuleTripsPrivacyLocked(capsule TakeoverHintCapsule, rules []PrivacyExclusionRule) bool {
	if matchesPrivacyExclusionRules(capsule.AppBundleID, capsule.AppName, capsule.WindowTitlePattern, "", rules) {
		return true
	}
	if matchesPrivacyExclusionText(capsule.Summary, rules) {
		return true
	}
	return evaluateTakeoverSummaryTextPrivacy(capsule.Summary).Sensitive
}

func buildTakeoverSummaryRequest(
	before TakeoverBoundarySnapshot,
	hasBefore bool,
	after TakeoverBoundarySnapshot,
) (TakeoverSummaryRequest, bool) {
	bundleID := strings.ToLower(strings.TrimSpace(after.AppBundleID))
	if bundleID == "" {
		bundleID = strings.ToLower(strings.TrimSpace(before.AppBundleID))
	}
	appName := strings.TrimSpace(after.AppName)
	if appName == "" {
		appName = strings.TrimSpace(before.AppName)
	}
	if bundleID == "" {
		return TakeoverSummaryRequest{}, false
	}

	windowAfter := strings.TrimSpace(after.WindowTitle)
	windowBefore := strings.TrimSpace(before.WindowTitle)
	windowPattern := deriveWindowTitlePattern(windowBefore, windowAfter)

	beforeMap := indexAXElements(before.Elements)
	afterMap := indexAXElements(after.Elements)

	var added, removed, changed []string
	if hasBefore && len(after.Elements) > 0 {
		for key, afterDesc := range afterMap {
			beforeDesc, existed := beforeMap[key]
			if !existed {
				added = append(added, afterDesc)
			} else if beforeDesc != afterDesc {
				changed = append(changed, afterDesc)
			}
		}
		for key, beforeDesc := range beforeMap {
			if _, still := afterMap[key]; !still {
				removed = append(removed, beforeDesc)
			}
		}
		slices.Sort(added)
		slices.Sort(removed)
		slices.Sort(changed)
	}

	// If before and after have identical window title and identical element
	// trees, there is no meaningful workaround to summarize.
	if hasBefore && windowBefore == windowAfter && len(added) == 0 && len(removed) == 0 && len(changed) == 0 {
		return TakeoverSummaryRequest{}, false
	}

	return TakeoverSummaryRequest{
		AppBundleID:        bundleID,
		AppName:            appName,
		WindowTitleBefore:  windowBefore,
		WindowTitleAfter:   windowAfter,
		WindowTitlePattern: windowPattern,
		AddedElements:      capStrings(added, 6),
		RemovedElements:    capStrings(removed, 4),
		ChangedElements:    capStrings(changed, 6),
		MaxRunes:           MaxCUAHintRunes,
	}, true
}

// SummarizeTakeoverDiffDeterministic produces a concise (<= 40 runes) human-
// readable workaround hint from a privacy-cleared structural AX diff without
// any network calls.
func SummarizeTakeoverDiffDeterministic(req TakeoverSummaryRequest) string {
	app := req.AppName
	if app == "" {
		app = req.AppBundleID
	}
	limit := req.MaxRunes
	if limit <= 0 || limit > MaxCUAHintRunes {
		limit = MaxCUAHintRunes
	}
	var raw string
	switch {
	case len(req.ChangedElements) > 0:
		raw = fmt.Sprintf("In %s: set %s", app, req.ChangedElements[0])
	case len(req.AddedElements) > 0 && len(req.RemovedElements) > 0:
		added := stripElementStateSuffix(req.AddedElements[0])
		removed := stripElementStateSuffix(req.RemovedElements[0])
		compact := fmt.Sprintf("%s: %s -> %s", app, removed, added)
		if len([]rune(compact)) <= limit {
			raw = compact
		} else {
			raw = fmt.Sprintf("%s: %s", app, added)
		}
	case len(req.AddedElements) > 0:
		raw = fmt.Sprintf("In %s: opened %s", app, req.AddedElements[0])
	case len(req.RemovedElements) > 0:
		raw = fmt.Sprintf("In %s: dismissed %s", app, req.RemovedElements[0])
	case req.WindowTitleAfter != "" && req.WindowTitleAfter != req.WindowTitleBefore:
		raw = fmt.Sprintf("In %s: switched to %s", app, req.WindowTitleAfter)
	case req.WindowTitleAfter != "":
		raw = fmt.Sprintf("In %s (%s): manual UI step", app, req.WindowTitleAfter)
	default:
		raw = fmt.Sprintf("In %s: manual UI workaround", app)
	}
	return truncateRunes(sanitizeTakeoverInlineText(raw, limit*2), limit)
}

func stripElementStateSuffix(desc string) string {
	if idx := strings.LastIndex(desc, " ("); idx > 0 && strings.HasSuffix(desc, ")") {
		return strings.TrimSpace(desc[:idx])
	}
	return strings.TrimSpace(desc)
}

func deriveWindowTitlePattern(before, after string) string {
	target := after
	if target == "" {
		target = before
	}
	target = sanitizeTakeoverInlineText(target, 96)
	if target == "" {
		return ""
	}
	// Strip volatile suffixes like " - Page 3" or trailing timestamps if the
	// prefix is stable across before/after.
	if before != "" && after != "" && before != after {
		prefix := commonPrefixRunes(before, after)
		prefix = strings.TrimRight(prefix, " -\u2014|:/")
		if len([]rune(prefix)) >= 4 {
			return prefix + "*"
		}
	}
	return target
}

func commonPrefixRunes(a, b string) string {
	ra := []rune(a)
	rb := []rune(b)
	n := min(len(ra), len(rb))
	i := 0
	for i < n && ra[i] == rb[i] {
		i++
	}
	return string(ra[:i])
}

func indexAXElements(elements []TakeoverAXElementSummary) map[string]string {
	out := make(map[string]string, len(elements))
	for _, el := range elements {
		if el.IsSecure || isSecureAXRole(el.Role) {
			continue
		}
		name := el.Title
		if name == "" {
			name = el.Label
		}
		if name == "" {
			continue
		}
		key := strings.ToLower(el.Role) + "|" + strings.ToLower(name)
		desc := name
		if el.State != "" {
			desc = name + " (" + el.State + ")"
		}
		out[key] = desc
	}
	return out
}

func capStrings(items []string, limit int) []string {
	if len(items) <= limit {
		return items
	}
	return items[:limit]
}
