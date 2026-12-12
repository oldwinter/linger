package lookaround

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxSuggestionsPerRun caps how many new suggestions a single Look Around
	// sweep run may record.
	MaxSuggestionsPerRun = 5
	// MaxSuggestionTitleRunes enforces concise, scannable suggestion titles.
	MaxSuggestionTitleRunes = 80
	// MaxSuggestionWhyRunes enforces tight rationale ("why it matters") text.
	MaxSuggestionWhyRunes = 400

	// OpenFeedbackWindow includes still-open suggestions from the last 3 days.
	OpenFeedbackWindow = 3 * 24 * time.Hour
	// PromotedFeedbackWindow includes owner-started suggestions from the last 14 days.
	PromotedFeedbackWindow = 14 * 24 * time.Hour
	// DismissedFeedbackWindow suppresses dismissed suggestions for 30 days.
	DismissedFeedbackWindow = 30 * 24 * time.Hour
)

var (
	githubPRPathPattern    = regexp.MustCompile(`(?i)^/([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)/pulls?/(\d+)(?:/.*)?$`)
	githubIssuePathPattern = regexp.MustCompile(`(?i)^/([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)/issues/(\d+)(?:/.*)?$`)
	githubRunPathPattern   = regexp.MustCompile(`(?i)^/([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)/actions/runs/(\d+)(?:/.*)?$`)
	linearIssuePathPattern = regexp.MustCompile(`(?i)^/([A-Za-z0-9._-]+)/issue/([A-Za-z0-9]+-\d+)(?:/.*)?$`)
)

// SweepFeedbackItem summarizes one historical suggestion passed into the
// Stage-1 sweep prompt so the model avoids repetition and learns owner taste.
type SweepFeedbackItem struct {
	Title     string `json:"title"`
	DedupeKey string `json:"dedupe_key"`
	Category  string `json:"category,omitempty"`
	Priority  string `json:"priority,omitempty"`
	SourceURL string `json:"source_url,omitempty"`
}

// SweepFeedbackContext carries the 3-window historical suggestion memory
// injected into Stage-1 Look Around sweep prompts.
type SweepFeedbackContext struct {
	Open3d       []SweepFeedbackItem
	Promoted14d  []SweepFeedbackItem
	Dismissed30d []SweepFeedbackItem
}

// CanonicalLinkDedupeKey normalizes GitHub PR/Issue/Run URLs, Linear issue URLs,
// and general http(s) URLs into a stable `link:<host>/<canonical-path>` key.
func CanonicalLinkDedupeKey(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	scheme := strings.ToLower(strings.TrimSpace(parsed.Scheme))
	if scheme != "http" && scheme != "https" {
		return ""
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return ""
	}
	cleanPath := "/" + strings.Trim(parsed.Path, "/")
	if host == "github.com" || host == "www.github.com" {
		host = "github.com"
		if m := githubPRPathPattern.FindStringSubmatch(cleanPath); len(m) == 4 {
			return truncateRunes(fmt.Sprintf("link:github.com/%s/%s/pull/%s", strings.ToLower(m[1]), strings.ToLower(m[2]), m[3]), 200)
		}
		if m := githubIssuePathPattern.FindStringSubmatch(cleanPath); len(m) == 4 {
			return truncateRunes(fmt.Sprintf("link:github.com/%s/%s/issues/%s", strings.ToLower(m[1]), strings.ToLower(m[2]), m[3]), 200)
		}
		if m := githubRunPathPattern.FindStringSubmatch(cleanPath); len(m) == 4 {
			return truncateRunes(fmt.Sprintf("link:github.com/%s/%s/actions/runs/%s", strings.ToLower(m[1]), strings.ToLower(m[2]), m[3]), 200)
		}
	}
	if host == "linear.app" || host == "www.linear.app" {
		host = "linear.app"
		if m := linearIssuePathPattern.FindStringSubmatch(cleanPath); len(m) == 3 {
			return truncateRunes(fmt.Sprintf("link:linear.app/%s/issue/%s", strings.ToLower(m[1]), strings.ToLower(m[2])), 200)
		}
	}
	trimmedPath := strings.ToLower(strings.Trim(parsed.Path, "/"))
	if trimmedPath == "" {
		return truncateRunes("link:"+host, 200)
	}
	return truncateRunes("link:"+host+"/"+trimmedPath, 200)
}

// CanonicalTitleDedupeKey collapses whitespace and lowercases a suggestion title
// into a deterministic `title:<normalized>` fallback dedupe key.
func CanonicalTitleDedupeKey(title string) string {
	collapsed := strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(title)), " "))
	if collapsed == "" {
		return ""
	}
	return truncateRunes("title:"+collapsed, 200)
}

// CanonicalDedupeKey computes the canonical URL-based dedupe key when sourceURL
// is present, falling back to the normalized title dedupe key.
func CanonicalDedupeKey(title, sourceURL string) string {
	if linkKey := CanonicalLinkDedupeKey(sourceURL); linkKey != "" {
		return linkKey
	}
	return CanonicalTitleDedupeKey(title)
}

// ScanSuggestionForSecrets scans all user-visible fields of a Look Around
// suggestion using Linger's shared multi-pattern and high-entropy secret
// scanner. Any detection rejects the suggestion without logging raw secrets.
func ScanSuggestionForSecrets(title, summary, rationale, dedupeKey, sourceURL string) error {
	fields := []struct {
		name  string
		value string
	}{
		{name: "title", value: title},
		{name: "summary", value: summary},
		{name: "rationale", value: rationale},
		{name: "dedupe_key", value: dedupeKey},
		{name: "source_url", value: sourceURL},
	}
	for _, field := range fields {
		if strings.TrimSpace(field.value) == "" {
			continue
		}
		findings := agentpackage.ScanContent(field.name, field.value)
		if len(findings) > 0 {
			return fmt.Errorf(
				"%w: suggestion %s rejected because it appears to contain a secret or credential (%s)",
				ErrInvalid,
				field.name,
				findings[0].Rule,
			)
		}
	}
	return nil
}

func loadSweepFeedbackContext(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
	now time.Time,
) (SweepFeedbackContext, []string, error) {
	rows, err := queries.ListAgentSuggestionFeedbackWindow(ctx, store.ListAgentSuggestionFeedbackWindowParams{
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		OpenSince:      pgtype.Timestamptz{Time: now.Add(-OpenFeedbackWindow), Valid: true},
		PromotedSince:  pgtype.Timestamptz{Time: now.Add(-PromotedFeedbackWindow), Valid: true},
		DismissedSince: pgtype.Timestamptz{Time: now.Add(-DismissedFeedbackWindow), Valid: true},
	})
	if err != nil {
		return SweepFeedbackContext{}, nil, err
	}

	var feedback SweepFeedbackContext
	dismissedKeys := make([]string, 0)
	seenDismissed := make(map[string]struct{})
	for _, row := range rows {
		item := SweepFeedbackItem{
			Title:     sanitizeSinglePromptLine(row.Title, MaxSuggestionTitleRunes),
			DedupeKey: sanitizeSinglePromptLine(row.DedupeKey, 200),
			Category:  sanitizeSinglePromptLine(row.Category, 40),
			Priority:  sanitizeSinglePromptLine(row.Priority, 20),
		}
		if row.SourceUrl.Valid && strings.TrimSpace(row.SourceUrl.String) != "" {
			item.SourceURL = sanitizeSinglePromptLine(row.SourceUrl.String, 200)
		}
		switch row.Status {
		case "open":
			feedback.Open3d = append(feedback.Open3d, item)
		case "promoted":
			feedback.Promoted14d = append(feedback.Promoted14d, item)
		case "dismissed":
			feedback.Dismissed30d = append(feedback.Dismissed30d, item)
			if key := strings.TrimSpace(row.DedupeKey); key != "" {
				if _, exists := seenDismissed[key]; !exists {
					seenDismissed[key] = struct{}{}
					dismissedKeys = append(dismissedKeys, key)
				}
			}
		}
	}
	return feedback, dismissedKeys, nil
}

func loadSweepFeedbackAndDismissedKeys(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
	now time.Time,
) (SweepFeedbackContext, []string, error) {
	feedback, feedbackDismissed, err := loadSweepFeedbackContext(ctx, queries, tenantID, agentActorID, now)
	if err != nil {
		return SweepFeedbackContext{}, nil, err
	}
	allDismissed, err := loadDismissedDedupeKeys(ctx, queries, tenantID, agentActorID)
	if err != nil {
		return SweepFeedbackContext{}, nil, err
	}
	seen := make(map[string]struct{}, len(allDismissed)+len(feedbackDismissed))
	merged := make([]string, 0, len(allDismissed)+len(feedbackDismissed))
	for _, key := range append(allDismissed, feedbackDismissed...) {
		trimmed := strings.TrimSpace(key)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		merged = append(merged, trimmed)
	}
	return feedback, merged, nil
}

type canonicalMatchResult struct {
	matchedDismissed bool
	matchedActiveID  string
}

func findCanonicalSuggestionMatch(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
	normalized normalizedSuggestion,
	now time.Time,
) (canonicalMatchResult, error) {
	incomingLinkKey := CanonicalLinkDedupeKey(normalized.SourceURL)
	incomingTitleKey := CanonicalTitleDedupeKey(normalized.Title)
	if incomingLinkKey == "" && incomingTitleKey == "" {
		return canonicalMatchResult{}, nil
	}

	rows, err := queries.ListAgentSuggestionsForCanonicalDedupe(ctx, store.ListAgentSuggestionsForCanonicalDedupeParams{
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		DismissedSince: pgtype.Timestamptz{Time: now.Add(-DismissedFeedbackWindow), Valid: true},
	})
	if err != nil {
		return canonicalMatchResult{}, err
	}

	var matchedActiveID string
	for _, row := range rows {
		existingURL := ""
		if row.SourceUrl.Valid {
			existingURL = row.SourceUrl.String
		}
		existingLinkKey := CanonicalLinkDedupeKey(existingURL)
		existingTitleKey := CanonicalTitleDedupeKey(row.Title)

		var matched bool
		switch {
		case incomingLinkKey != "" && existingLinkKey != "":
			matched = incomingLinkKey == existingLinkKey
		case incomingLinkKey != "" && existingLinkKey == "":
			matched = row.DedupeKey == incomingLinkKey
		case incomingLinkKey == "" && existingLinkKey != "":
			matched = normalized.DedupeKey == existingLinkKey
		default:
			matched = incomingTitleKey != "" && incomingTitleKey == existingTitleKey
		}
		if !matched {
			continue
		}
		if row.Status == "dismissed" {
			return canonicalMatchResult{matchedDismissed: true}, nil
		}
		if (row.Status == "open" || row.Status == "snoozed") && matchedActiveID == "" {
			matchedActiveID = row.ID
		}
	}
	return canonicalMatchResult{matchedActiveID: matchedActiveID}, nil
}

func isPerRunSuggestionCapReached(
	ctx context.Context,
	queries *store.Queries,
	cfgRow store.AgentLookAroundConfig,
	tenantID, agentActorID string,
) (bool, int32, error) {
	if cfgRow.LastStatus != "running" || !cfgRow.LastRunAt.Valid {
		return false, 0, nil
	}
	runCreated, err := queries.CountAgentSuggestionsCreatedSince(ctx, store.CountAgentSuggestionsCreatedSinceParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		Since:        cfgRow.LastRunAt,
	})
	if err != nil {
		return false, 0, err
	}
	return int(runCreated) >= MaxSuggestionsPerRun, runCreated, nil
}

func sanitizeSinglePromptLine(raw string, maxRunes int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == '\u2028' || r == '\u2029' {
			return ' '
		}
		return r
	}, raw)
	cleaned = strings.Join(strings.Fields(strings.TrimSpace(cleaned)), " ")
	if maxRunes > 0 && utf8.RuneCountInString(cleaned) > maxRunes {
		return truncateRunes(cleaned, maxRunes)
	}
	return cleaned
}

// AutoDisableNotice describes one circuit-breaker trip at MaxConsecutiveFailures.
type AutoDisableNotice struct {
	TenantID            string
	AgentActorID        string
	ConsecutiveFailures int32
	Reason              string
	LastError           string
}

// AutoDisableNotifier delivers an owner-visible notification when Look Around
// automatically disables itself after repeated consecutive real failures.
type AutoDisableNotifier func(ctx context.Context, notice AutoDisableNotice) error

func (s *Service) notifyOwnerAutoDisabled(ctx context.Context, notice AutoDisableNotice) {
	if s == nil {
		return
	}
	s.mu.RLock()
	notifier := s.autoDisableNotifier
	s.mu.RUnlock()

	notifyCtx, cancel := recordStatusContext(ctx)
	defer cancel()

	var err error
	if notifier != nil {
		err = notifier(notifyCtx, notice)
	} else if s.pool != nil {
		err = s.postAutoDisableDirectRoomNotice(notifyCtx, notice)
	}
	if err != nil {
		s.logger.Warn("look_around.auto_disable_notice_failed",
			"tenant_id", notice.TenantID,
			"agent_actor_id", notice.AgentActorID,
			"error", err,
		)
	}
}

func (s *Service) postAutoDisableDirectRoomNotice(ctx context.Context, notice AutoDisableNotice) error {
	if s.pool == nil {
		return nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	reg, err := queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
		ActorID:  notice.AgentActorID,
		TenantID: notice.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	ownerActorID := reg.CreatedByActorID
	if reg.RepresentedHumanActorID.Valid && strings.TrimSpace(reg.RepresentedHumanActorID.String) != "" {
		ownerActorID = strings.TrimSpace(reg.RepresentedHumanActorID.String)
	}
	if strings.TrimSpace(ownerActorID) == "" {
		return nil
	}

	directRoom, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID:     notice.TenantID,
		HumanActorID: ownerActorID,
		AgentActorID: notice.AgentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if directRoom.DeletedAt.Valid || directRoom.DeletionStartedAt.Valid || directRoom.ArchivedAt.Valid {
		return nil
	}
	agentActor, err := queries.GetActor(ctx, store.GetActorParams{
		ID:       notice.AgentActorID,
		TenantID: notice.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}

	safeErr := sanitizeSinglePromptLine(notice.LastError, 240)
	if len(agentpackage.ScanContent("last_error", safeErr)) > 0 {
		safeErr = "[redacted error details]"
	}
	body := fmt.Sprintf(
		"Look Around sweeps were automatically paused after %d consecutive failures. Fix the underlying issue and re-enable Look Around in Agent settings to resume.",
		notice.ConsecutiveFailures,
	)
	if safeErr != "" {
		body += " Last error: " + safeErr
	}

	content, err := messagecreation.Normalize([]messagecreation.Segment{{
		Type:    "text",
		Content: body,
	}})
	if err != nil {
		return err
	}
	if _, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
		TenantID:               notice.TenantID,
		RoomID:                 directRoom.ID,
		Author:                 agentActor,
		Content:                content,
		Kind:                   "conversation",
		Validated:              true,
		SuppressMentionSignals: true,
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
