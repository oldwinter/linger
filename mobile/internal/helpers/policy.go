package helpers

import (
	"errors"
	"net/http"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
)

var (
	// ErrHelperArchived indicates an operation was rejected because the helper is archived.
	ErrHelperArchived = errors.New("helpers: helper is archived")
	// ErrRunningWorkRequiresChoice indicates archiving cannot silently interrupt active work.
	ErrRunningWorkRequiresChoice = errors.New("helpers: running work cannot be silently interrupted")
	// ErrHandoffTargetNotPermitted indicates the selected handoff target is missing, archived, or unpermitted.
	ErrHandoffTargetNotPermitted = errors.New("helpers: handoff target is not permitted")
	// ErrNoConfirmedLessons indicates lesson reuse requires at least one user-confirmed lesson.
	ErrNoConfirmedLessons = errors.New("helpers: at least one confirmed lesson is required")
)

// BuildArchiveImpact computes the exact user-visible impact before archiving a
// helper. In-flight work can never be silently interrupted: when RunningCount > 0,
// CanArchiveImmediately is false and the caller must show explicit dispositions.
func BuildArchiveImpact(h Helper) ArchiveImpact {
	runningItems := make([]string, 0)
	incompleteGoals := make([]string, 0)
	for _, g := range h.Goals {
		if g.IsRunning() {
			title := strings.TrimSpace(g.Title)
			if title == "" {
				title = g.ID
			}
			runningItems = append(runningItems, title)
		}
		if !g.IsCompleted() {
			title := strings.TrimSpace(g.Title)
			if title == "" {
				title = g.ID
			}
			incompleteGoals = append(incompleteGoals, title)
		}
	}

	runningCount := h.RunningCount
	if len(runningItems) > runningCount {
		runningCount = len(runningItems)
	}

	incompleteCount := len(incompleteGoals)
	if h.ActiveGoalCount > incompleteCount {
		incompleteCount = h.ActiveGoalCount
	}

	pendingDecisions := h.PendingDecisionCount
	if len(h.PendingDecisions) > pendingDecisions {
		pendingDecisions = len(h.PendingDecisions)
	}

	activeReminders := make([]string, 0)
	for _, r := range h.Reminders {
		if r.Enabled {
			label := strings.TrimSpace(r.ScheduleSummary)
			if label == "" {
				label = strings.TrimSpace(r.Name)
			}
			if label != "" {
				activeReminders = append(activeReminders, label)
			}
		}
	}
	activeReminderCount := h.ActiveReminderCount
	if len(activeReminders) > activeReminderCount {
		activeReminderCount = len(activeReminders)
	}

	collabCount := 0
	for _, rm := range h.CollaborationRooms {
		if !rm.IsPrimaryDM {
			collabCount++
		}
	}

	canImmediate := runningCount == 0
	dispositions := make([]ArchiveDisposition, 0, 3)
	if !canImmediate {
		dispositions = append(dispositions,
			ArchiveDisposition{ID: "wait", LabelKey: "helpers.archive.disposition.wait"},
			ArchiveDisposition{ID: "stop_and_archive", LabelKey: "helpers.archive.disposition.stop_and_archive", Destructive: true},
		)
	} else if activeReminderCount > 0 {
		dispositions = append(dispositions,
			ArchiveDisposition{ID: "pause_reminders_and_archive", LabelKey: "helpers.archive.disposition.pause_reminders_and_archive"},
		)
	} else if incompleteCount > 0 || pendingDecisions > 0 {
		dispositions = append(dispositions,
			ArchiveDisposition{ID: "archive_keep_drafts", LabelKey: "helpers.archive.disposition.archive_keep_drafts"},
		)
	} else {
		dispositions = append(dispositions,
			ArchiveDisposition{ID: "archive", LabelKey: "helpers.archive.disposition.archive"},
		)
	}

	return ArchiveImpact{
		HelperID:               h.ID,
		HelperName:             h.Name,
		Kind:                   h.Kind,
		RunningCount:           runningCount,
		RunningItems:           runningItems,
		IncompleteGoalCount:    incompleteCount,
		IncompleteGoals:        incompleteGoals,
		PendingDecisionCount:   pendingDecisions,
		ActiveReminderCount:    activeReminderCount,
		ActiveReminders:        activeReminders,
		CollaborationRoomCount: collabCount,
		CanArchiveImmediately:  canImmediate,
		Dispositions:           dispositions,
	}
}

// ValidateArchiveDisposition enforces that archiving cannot proceed silently
// when running work exists.
func ValidateArchiveDisposition(impact ArchiveImpact, disposition string) error {
	if impact.CanArchiveImmediately {
		return nil
	}
	switch strings.TrimSpace(disposition) {
	case "stop_and_archive":
		return nil
	default:
		return ErrRunningWorkRequiresChoice
	}
}

// BuildCompletionHandoff creates a goal-completion preview with candidate items
// explicitly defaulting to Selected=false and targets strictly filtered to
// active, permitted helpers (excluding self and archived helpers).
func BuildCompletionHandoff(
	h Helper,
	goal Goal,
	allHelpers []Helper,
	permittedTargetIDs map[string]bool,
) CompletionHandoffPreview {
	recap := strings.TrimSpace(goal.Summary)
	if recap == "" {
		recap = strings.TrimSpace(goal.DoneCriteria)
	}
	if recap == "" {
		recap = strings.TrimSpace(goal.Description)
	}
	if recap == "" {
		recap = strings.TrimSpace(goal.Title)
	}

	items := make([]HandoffCandidateItem, 0, len(goal.Lessons)+len(goal.ResultItems)+1)
	seen := map[string]bool{}
	addCandidate := func(id, title, detail, sourceKind string) {
		detail = strings.TrimSpace(detail)
		if detail == "" || seen[detail] {
			return
		}
		seen[detail] = true
		items = append(items, HandoffCandidateItem{
			ID:         id,
			Title:      strings.TrimSpace(title),
			Detail:     detail,
			SourceKind: sourceKind,
			Selected:   false, // Always unchecked by default.
		})
	}
	for i, lesson := range goal.Lessons {
		addCandidate(
			"lesson_"+itoa(i+1),
			goal.Title,
			lesson,
			"lesson",
		)
	}
	for i, res := range goal.ResultItems {
		addCandidate(
			"result_"+itoa(i+1),
			goal.Title,
			res,
			"summary",
		)
	}
	if len(items) == 0 && recap != "" {
		addCandidate("recap_1", goal.Title, recap, "summary")
	}

	targets := make([]HandoffTarget, 0)
	for _, cand := range allHelpers {
		if cand.ID == "" || cand.ID == h.ID || cand.IsArchived() {
			continue
		}
		if permittedTargetIDs != nil && !permittedTargetIDs[cand.ID] {
			continue
		}
		targets = append(targets, HandoffTarget{
			HelperID:  cand.ID,
			Name:      cand.Name,
			Kind:      cand.Kind,
			Permitted: true,
		})
	}

	canComplete := !h.IsArchived() && !goal.IsRunning() && strings.TrimSpace(goal.PendingDecisionID) == ""
	blockedReason := ""
	switch {
	case h.IsArchived():
		blockedReason = "helper_archived"
	case goal.IsRunning():
		blockedReason = "goal_running"
	case strings.TrimSpace(goal.PendingDecisionID) != "":
		blockedReason = "decision_pending"
	}

	return CompletionHandoffPreview{
		HelperID:        h.ID,
		GoalID:          goal.ID,
		GoalTitle:       goal.Title,
		Recap:           recap,
		CanComplete:     canComplete,
		BlockedReason:   blockedReason,
		Items:           items,
		Targets:         targets,
		StaysActiveNote: true,
	}
}

// ValidateHandoffSelection checks that any explicitly chosen handoff items go
// strictly to an active, permitted target. When selectedIDs is empty, no handoff
// is performed and nil target is returned cleanly.
func ValidateHandoffSelection(
	preview CompletionHandoffPreview,
	selectedIDs []string,
	targetHelperID string,
) ([]HandoffCandidateItem, *HandoffTarget, error) {
	if len(selectedIDs) == 0 {
		return nil, nil, nil
	}
	wanted := make(map[string]bool, len(selectedIDs))
	for _, id := range selectedIDs {
		trimmed := strings.TrimSpace(id)
		if trimmed != "" {
			wanted[trimmed] = true
		}
	}
	if len(wanted) == 0 {
		return nil, nil, nil
	}
	chosen := make([]HandoffCandidateItem, 0, len(wanted))
	for _, item := range preview.Items {
		if wanted[item.ID] {
			cp := item
			cp.Selected = true
			chosen = append(chosen, cp)
		}
	}
	if len(chosen) == 0 {
		return nil, nil, nil
	}
	targetID := strings.TrimSpace(targetHelperID)
	for i := range preview.Targets {
		if preview.Targets[i].HelperID == targetID && preview.Targets[i].Permitted {
			t := preview.Targets[i]
			return chosen, &t, nil
		}
	}
	return nil, nil, ErrHandoffTargetNotPermitted
}

// BuildReuseDraft constructs a sanitized new-goal draft carrying ONLY the
// user-confirmed lessons — never past chat history, permissions, or reminders.
func BuildReuseDraft(source Helper, confirmedLessons []string) (ReuseGoalDraft, error) {
	cleaned := make([]string, 0, len(confirmedLessons))
	seen := map[string]bool{}
	for _, l := range confirmedLessons {
		t := strings.TrimSpace(l)
		if t == "" || seen[t] {
			continue
		}
		seen[t] = true
		cleaned = append(cleaned, t)
	}
	if len(cleaned) == 0 {
		return ReuseGoalDraft{}, ErrNoConfirmedLessons
	}
	return ReuseGoalDraft{
		SourceHelperID:      source.ID,
		SourceHelperName:    source.Name,
		ConfirmedLessons:    cleaned,
		IncludeChatHistory:  false,
		CarryPermissions:    false,
		AutoEnableReminders: false,
	}, nil
}

// SafeRestoreOptions always returns restore options that never backfill missed
// runs and never auto-enable paused reminders.
func SafeRestoreOptions() RestoreOptions {
	return RestoreOptions{
		BackfillMissedRuns:  false,
		AutoEnableReminders: false,
	}
}

// ClassifyArchivedRejection reports whether a local archive flag or a structured
// server error indicates that an offline outbox write targeted an archived helper
// or room and must be quarantined (never retried, never replayed on restore).
func ClassifyArchivedRejection(err error, targetArchived bool) (bool, string) {
	if targetArchived {
		return true, "helper_archived"
	}
	if err == nil {
		return false, ""
	}
	if errors.Is(err, ErrHelperArchived) {
		return true, "helper_archived"
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		code := strings.ToUpper(strings.TrimSpace(apiErr.Code))
		switch code {
		case "HELPER_ARCHIVED", "AGENT_ARCHIVED", "DIRECT_ROOM_PEER_INACTIVE":
			return true, "helper_archived"
		case "ROOM_ARCHIVED", "ROOM_READ_ONLY":
			return true, "room_archived"
		}
		if apiErr.StatusCode == http.StatusConflict || apiErr.StatusCode == http.StatusGone {
			if strings.Contains(code, "ARCHIVE") {
				return true, "helper_archived"
			}
		}
	}
	return false, ""
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	pos := len(buf)
	for n > 0 {
		pos--
		buf[pos] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[pos:])
}
