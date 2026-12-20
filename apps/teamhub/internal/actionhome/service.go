// Package actionhome aggregates actionable one-click verb cards for the
// signed-in Human across Needs You, Look Around, external connectors, and due
// follow-ups, and persists per-Human proactive category mute preferences.
package actionhome

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Feed pagination bounds for Today's Action Desk responses.
const (
	DefaultLimit = 20
	MaxLimit     = 50

	maxMuteRulesPerOwner = 100
	maxMuteRuleKeyLen    = 120
	maxMuteFileBytes     = 256 * 1024
	maxMuteCategoryRunes = 80
	maxMuteLabelRunes    = 160
	maxFactRunes         = 360
	dueHorizon           = 24 * time.Hour
)

// Sentinel errors returned by Service methods and mapped to HTTP error envelopes.
var (
	ErrInvalid     = errors.New("invalid action-home request")
	ErrNotFound    = errors.New("action-home resource not found")
	ErrConflict    = errors.New("action-home resource conflict")
	ErrUnavailable = errors.New("action-home service unavailable")

	ruleKeyPattern        = regexp.MustCompile(`^[a-z0-9_.-]{1,120}$`)
	unixLocalPathPattern  = regexp.MustCompile(`/(?:Users|home|var|tmp|opt|etc|private|Applications|Library)(?:/[^\s,;'"()\[\]]+)+`)
	winLocalPathPattern   = regexp.MustCompile(`\b[A-Za-z]:\\[^\s,;'"()\[\]]+`)
	whitespaceCollapsePat = regexp.MustCompile(`\s+`)
)

// Owner scopes every Action Home read and mute preference to one Human in one Tenant.
type Owner struct {
	TenantID string
	ActorID  string
}

// Config configures the Action Home domain service.
type Config struct {
	StorageRoot string
	Logger      *slog.Logger
	Now         func() time.Time
}

// SourcesInput carries pre-fetched domain slices for one Human in one Tenant.
type SourcesInput struct {
	NeedsYou            needsyouinbox.Inbox
	LookAroundItems     []lookaround.HumanOpenSuggestion
	ExternalConnections []externalsource.Connection
	ExternalApps        []externalsource.ExternalApp
	WorkItems           []workitem.Item
	TrackingItems       []reminder.TrackingItem
}

// TrackingBackend abstracts reminder.TrackingService for deterministic unit tests.
type TrackingBackend interface {
	List(ctx context.Context, owner reminder.TrackingOwner, cursor string, limit int, includeClosed bool) (reminder.TrackingPage, error)
	Done(ctx context.Context, owner reminder.TrackingOwner, version reminder.TrackingVersion) (reminder.TrackingItem, error)
	Apply(ctx context.Context, owner reminder.TrackingOwner, changes reminder.TrackingChanges) (reminder.TrackingResult, error)
}

// Service builds Action Home feeds and manages per-Human proactive mute rules.
type Service struct {
	storageRoot string
	logger      *slog.Logger
	now         func() time.Time

	mu     sync.Mutex
	memory map[string][]httpapi.ActionHomeMuteRule
}

// New creates an Action Home domain service.
func New(cfg Config) *Service {
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		storageRoot: strings.TrimSpace(cfg.StorageRoot),
		logger:      logger,
		now:         nowFn,
		memory:      map[string][]httpapi.ActionHomeMuteRule{},
	}
}

// ListMutes returns all persisted proactive mute rules for owner, newest first.
func (s *Service) ListMutes(owner Owner) ([]httpapi.ActionHomeMuteRule, error) {
	if s == nil {
		return nil, ErrUnavailable
	}
	if err := validateOwner(owner); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rules, err := s.loadMutesLocked(owner)
	if err != nil {
		return nil, err
	}
	return cloneAndSortMutes(rules), nil
}

// UpsertMute persists a "don't remind me about this type" preference.
func (s *Service) UpsertMute(owner Owner, req httpapi.ActionHomeMuteCreateRequest) (httpapi.ActionHomeMuteRule, []httpapi.ActionHomeMuteRule, error) {
	if s == nil {
		return httpapi.ActionHomeMuteRule{}, nil, ErrUnavailable
	}
	if err := validateOwner(owner); err != nil {
		return httpapi.ActionHomeMuteRule{}, nil, err
	}
	ruleKey := strings.TrimSpace(req.RuleKey)
	if !isValidMuteRuleKey(ruleKey) {
		return httpapi.ActionHomeMuteRule{}, nil, ErrInvalid
	}
	if !validSource(req.Source) {
		return httpapi.ActionHomeMuteRule{}, nil, ErrInvalid
	}
	category := strings.TrimSpace(req.Category)
	if category == "" || hasInvalidText(category) || utf8.RuneCountInString(category) > maxMuteCategoryRunes {
		return httpapi.ActionHomeMuteRule{}, nil, ErrInvalid
	}
	label := ""
	if req.Label != nil {
		label = sanitizeFact(*req.Label, maxMuteLabelRunes)
	}
	if label == "" {
		label = defaultMuteLabel(req.Source, category)
	}
	if hasInvalidText(label) {
		return httpapi.ActionHomeMuteRule{}, nil, ErrInvalid
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	existing, err := s.loadMutesLocked(owner)
	if err != nil {
		return httpapi.ActionHomeMuteRule{}, nil, err
	}
	now := s.now().UTC()
	rule := httpapi.ActionHomeMuteRule{
		RuleKey:  ruleKey,
		Source:   req.Source,
		Category: category,
		Label:    label,
		MutedAt:  now,
	}
	updated := make([]httpapi.ActionHomeMuteRule, 0, len(existing)+1)
	updated = append(updated, rule)
	for _, entry := range existing {
		if entry.RuleKey == ruleKey {
			continue
		}
		updated = append(updated, entry)
	}
	updated = cloneAndSortMutes(updated)
	if len(updated) > maxMuteRulesPerOwner {
		updated = updated[:maxMuteRulesPerOwner]
	}
	if err := s.saveMutesLocked(owner, updated); err != nil {
		return httpapi.ActionHomeMuteRule{}, nil, err
	}
	return rule, updated, nil
}

// DeleteMute removes one proactive mute rule so reminders of that category resume.
func (s *Service) DeleteMute(owner Owner, ruleKey string) ([]httpapi.ActionHomeMuteRule, error) {
	if s == nil {
		return nil, ErrUnavailable
	}
	if err := validateOwner(owner); err != nil {
		return nil, err
	}
	ruleKey = strings.TrimSpace(ruleKey)
	if !isValidMuteRuleKey(ruleKey) {
		return nil, ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	existing, err := s.loadMutesLocked(owner)
	if err != nil {
		return nil, err
	}
	updated := make([]httpapi.ActionHomeMuteRule, 0, len(existing))
	for _, entry := range existing {
		if entry.RuleKey == ruleKey {
			continue
		}
		updated = append(updated, entry)
	}
	updated = cloneAndSortMutes(updated)
	if err := s.saveMutesLocked(owner, updated); err != nil {
		return nil, err
	}
	return updated, nil
}

// BuildFeed aggregates all 4 sources into prioritized verb-action cards and
// filters out categories muted by the signed-in Human.
func (s *Service) BuildFeed(owner Owner, input SourcesInput, limit int) (httpapi.ActionHomeFeedResponse, error) {
	if s == nil {
		return httpapi.ActionHomeFeedResponse{}, ErrUnavailable
	}
	if err := validateOwner(owner); err != nil {
		return httpapi.ActionHomeFeedResponse{}, err
	}
	if limit <= 0 {
		limit = DefaultLimit
	}
	if limit > MaxLimit {
		limit = MaxLimit
	}
	now := s.now().UTC()
	mutedRules, err := s.ListMutes(owner)
	if err != nil {
		return httpapi.ActionHomeFeedResponse{}, err
	}
	mutedSet := make(map[string]struct{}, len(mutedRules))
	for _, rule := range mutedRules {
		mutedSet[rule.RuleKey] = struct{}{}
	}

	candidates := make([]httpapi.ActionHomeItem, 0, 24)
	seenWorkItems := map[string]struct{}{}
	seenTrackingItems := map[string]struct{}{}

	// 1. Needs You: open decisions + waiting work items not already covered by a decision.
	for _, decision := range input.NeedsYou.Decisions {
		if decision.Snoozed {
			continue
		}
		item, ok := buildDecisionActionItem(decision)
		if !ok {
			continue
		}
		candidates = append(candidates, item)
		if decision.AlterEgoTaskID != nil && *decision.AlterEgoTaskID != "" {
			seenWorkItems[*decision.AlterEgoTaskID] = struct{}{}
		}
	}
	for _, entry := range input.NeedsYou.WaitingWorkItems {
		if entry.Snoozed || entry.WorkItem.ArchivedAt != nil || entry.WorkItem.State == "resolved" {
			continue
		}
		if _, already := seenWorkItems[entry.WorkItem.ID]; already {
			continue
		}
		if len(entry.PendingDecisionIDs) > 0 {
			seenWorkItems[entry.WorkItem.ID] = struct{}{}
			continue
		}
		seenWorkItems[entry.WorkItem.ID] = struct{}{}
		candidates = append(candidates, buildWaitingWorkItemActionItem(entry))
	}

	// 2. Look Around: proactive findings across active readable Agents.
	for _, finding := range input.LookAroundItems {
		if item, ok := buildLookAroundActionItem(finding); ok {
			candidates = append(candidates, item)
		}
	}

	// 3. External connector alerts: expired, failed, or unconfirmed connections.
	appMetaByKey := make(map[string]externalsource.ExternalApp, len(input.ExternalApps))
	for _, app := range input.ExternalApps {
		appMetaByKey[app.Key] = app
	}
	for _, conn := range input.ExternalConnections {
		if item, ok := buildConnectorAlertActionItem(conn, appMetaByKey[conn.Provider]); ok {
			candidates = append(candidates, item)
		}
	}

	// 4. Due / ready-to-wrap-up follow-ups: tracking items + human-assigned active work items.
	trackingByID := make(map[string]reminder.TrackingItem, len(input.TrackingItems))
	for _, item := range input.TrackingItems {
		trackingByID[item.ID] = item
	}
	for _, entry := range input.NeedsYou.DueTrackingItems {
		if entry.Snoozed {
			continue
		}
		if full, ok := trackingByID[entry.ID]; ok {
			if full.Status != "open" {
				continue
			}
			seenTrackingItems[entry.ID] = struct{}{}
			revision := full.Revision
			if revision < 1 {
				revision = entry.Revision
			}
			if revision < 1 {
				revision = 1
			}
			candidates = append(candidates, buildDueTrackingActionItem(entry, revision))
			continue
		}
		seenTrackingItems[entry.ID] = struct{}{}
		revision := entry.Revision
		if revision < 1 {
			revision = 1
		}
		candidates = append(candidates, buildDueTrackingActionItem(entry, revision))
	}
	for _, item := range input.TrackingItems {
		if item.Status != "open" || item.DueAt == nil {
			continue
		}
		if _, seen := seenTrackingItems[item.ID]; seen {
			continue
		}
		dueAt := item.DueAt.UTC()
		if dueAt.After(now.Add(dueHorizon)) {
			continue
		}
		seenTrackingItems[item.ID] = struct{}{}
		rev := item.Revision
		if rev < 1 {
			rev = 1
		}
		entry := needsyouinbox.TrackingItemEntry{
			ID:        item.ID,
			Kind:      item.Kind,
			Content:   item.Content,
			DueAt:     dueAt,
			DueText:   item.DueText,
			SourceRef: item.SourceRef,
			Revision:  rev,
			Overdue:   !dueAt.After(now),
			CreatedAt: item.CreatedAt.UTC(),
			UpdatedAt: item.UpdatedAt.UTC(),
		}
		candidates = append(candidates, buildDueTrackingActionItem(entry, rev))
	}
	for _, item := range input.WorkItems {
		if item.ArchivedAt != nil {
			continue
		}
		if item.SnoozedUntil != nil && item.SnoozedUntil.After(now) {
			continue
		}
		if item.State != "open" && item.State != "in_progress" {
			continue
		}
		if _, seen := seenWorkItems[item.ID]; seen {
			continue
		}
		if !isWorkItemAssignedToHuman(item, owner.ActorID) {
			continue
		}
		seenWorkItems[item.ID] = struct{}{}
		candidates = append(candidates, buildWrapUpWorkItemActionItem(item))
	}

	// Filter muted proactive cards while keeping explicit non-mutable approvals visible.
	filtered := make([]httpapi.ActionHomeItem, 0, len(candidates))
	counts := httpapi.ActionHomeCounts{
		Muted: len(mutedRules),
	}
	for _, item := range candidates {
		if item.CanMute && item.MuteKey != nil {
			if _, muted := mutedSet[*item.MuteKey]; muted {
				continue
			}
		}
		filtered = append(filtered, item)
		counts.Total++
		switch item.Source {
		case httpapi.ActionHomeSourceNeedsYou:
			counts.NeedsYou++
		case httpapi.ActionHomeSourceLookAround:
			counts.LookAround++
		case httpapi.ActionHomeSourceConnectorAlert:
			counts.ConnectorAlert++
		case httpapi.ActionHomeSourceDueFollowup:
			counts.DueFollowup++
		}
	}

	sortActionHomeItems(filtered)
	if len(filtered) > limit {
		filtered = filtered[:limit]
	}

	return httpapi.ActionHomeFeedResponse{
		GeneratedAt: now,
		Counts:      counts,
		Items:       filtered,
		MutedRules:  mutedRules,
	}, nil
}

// ActOnTrackingItem completes, reschedules, or reopens one Human-owned tracking item.
func (s *Service) ActOnTrackingItem(
	ctx context.Context,
	tracking TrackingBackend,
	owner Owner,
	trackingItemID string,
	req httpapi.ActionHomeTrackingActionRequest,
) (httpapi.ActionHomeTrackingActionResponse, error) {
	if s == nil || tracking == nil {
		return httpapi.ActionHomeTrackingActionResponse{}, ErrUnavailable
	}
	if err := validateOwner(owner); err != nil {
		return httpapi.ActionHomeTrackingActionResponse{}, err
	}
	trackingItemID = strings.TrimSpace(trackingItemID)
	if trackingItemID == "" || hasInvalidText(trackingItemID) || req.ExpectedRevision < 1 {
		return httpapi.ActionHomeTrackingActionResponse{}, ErrInvalid
	}
	tOwner := reminder.TrackingOwner{TenantID: owner.TenantID, ActorID: owner.ActorID}

	switch req.Action {
	case httpapi.ActionHomeTrackingActionKindComplete:
		item, err := tracking.Done(ctx, tOwner, reminder.TrackingVersion{
			ID:               trackingItemID,
			ExpectedRevision: req.ExpectedRevision,
		})
		if err != nil {
			return httpapi.ActionHomeTrackingActionResponse{}, mapTrackingError(ctx, tracking, tOwner, trackingItemID, err)
		}
		return httpapi.ActionHomeTrackingActionResponse{
			TrackingItemId: item.ID,
			Status:         item.Status,
			DueAt:          item.DueAt,
			Revision:       item.Revision,
		}, nil

	case httpapi.ActionHomeTrackingActionKindReschedule, httpapi.ActionHomeTrackingActionKindReopen:
		if req.Action == httpapi.ActionHomeTrackingActionKindReschedule && (req.DueAt == nil || req.DueAt.IsZero()) {
			return httpapi.ActionHomeTrackingActionResponse{}, ErrInvalid
		}
		current, found, err := findTrackingItem(ctx, tracking, tOwner, trackingItemID)
		if err != nil {
			return httpapi.ActionHomeTrackingActionResponse{}, err
		}
		if !found {
			return httpapi.ActionHomeTrackingActionResponse{}, ErrNotFound
		}
		if current.Revision != req.ExpectedRevision {
			return httpapi.ActionHomeTrackingActionResponse{}, ErrConflict
		}
		nextStatus := "open"
		nextDueAt := current.DueAt
		nextDueText := current.DueText
		if req.Action == httpapi.ActionHomeTrackingActionKindReschedule || (req.DueAt != nil && !req.DueAt.IsZero()) {
			dueUTC := req.DueAt.UTC()
			nextDueAt = &dueUTC
			nextDueText = nil
		}
		update := reminder.TrackingUpdate{
			TrackingFields: reminder.TrackingFields{
				Kind:           current.Kind,
				Content:        current.Content,
				DueAt:          nextDueAt,
				DueText:        nextDueText,
				SourceRef:      current.SourceRef,
				SourceDate:     current.SourceDate,
				SourceTimezone: current.SourceTimezone,
			},
			TrackingVersion: reminder.TrackingVersion{
				ID:               current.ID,
				ExpectedRevision: req.ExpectedRevision,
			},
			Status: nextStatus,
		}
		result, err := tracking.Apply(ctx, tOwner, reminder.TrackingChanges{
			Update: []reminder.TrackingUpdate{update},
		})
		if err != nil {
			if errors.Is(err, reminder.ErrTrackingConflict) {
				return httpapi.ActionHomeTrackingActionResponse{}, ErrConflict
			}
			if errors.Is(err, reminder.ErrTrackingInvalid) {
				return httpapi.ActionHomeTrackingActionResponse{}, ErrInvalid
			}
			return httpapi.ActionHomeTrackingActionResponse{}, err
		}
		if len(result.Items) == 0 {
			return httpapi.ActionHomeTrackingActionResponse{}, ErrNotFound
		}
		updated := result.Items[0]
		return httpapi.ActionHomeTrackingActionResponse{
			TrackingItemId: updated.ID,
			Status:         updated.Status,
			DueAt:          updated.DueAt,
			Revision:       updated.Revision,
		}, nil

	default:
		return httpapi.ActionHomeTrackingActionResponse{}, ErrInvalid
	}
}

func mapTrackingError(ctx context.Context, tracking TrackingBackend, owner reminder.TrackingOwner, itemID string, err error) error {
	if errors.Is(err, reminder.ErrTrackingInvalid) {
		return ErrInvalid
	}
	if errors.Is(err, reminder.ErrTrackingConflict) {
		return ErrConflict
	}
	if errors.Is(err, reminder.ErrTrackingNotFound) {
		// Done returns ErrTrackingNotFound when either missing OR revision mismatched.
		if _, found, lookupErr := findTrackingItem(ctx, tracking, owner, itemID); lookupErr == nil && found {
			return ErrConflict
		}
		return ErrNotFound
	}
	return err
}

func findTrackingItem(ctx context.Context, tracking TrackingBackend, owner reminder.TrackingOwner, itemID string) (reminder.TrackingItem, bool, error) {
	cursor := ""
	for pageNum := 0; pageNum < 10; pageNum++ {
		page, err := tracking.List(ctx, owner, cursor, 200, true)
		if err != nil {
			return reminder.TrackingItem{}, false, err
		}
		for _, item := range page.Items {
			if item.ID == itemID {
				return item, true, nil
			}
		}
		if page.NextCursor == "" {
			break
		}
		cursor = page.NextCursor
	}
	return reminder.TrackingItem{}, false, nil
}

func buildDecisionActionItem(decision needsyouinbox.DecisionItem) (httpapi.ActionHomeItem, bool) {
	var card httpapi.DecisionRequestedMessageCard
	if err := json.Unmarshal(decision.CardJSON, &card); err != nil {
		return httpapi.ActionHomeItem{}, false
	}
	kind := string(card.Kind)
	var verbKind httpapi.ActionHomeVerbKind
	var canQuickApprove bool
	category := "decision_" + sanitizeKeySegment(kind)
	priority := httpapi.ActionHomePriorityHigh

	switch kind {
	case "connector_write":
		priority = httpapi.ActionHomePriorityUrgent
		canQuickApprove = true
		if card.ConnectorWrite != nil && (card.ConnectorWrite.Kind == httpapi.ConnectorConfirmationKindMessage || card.ConnectorWrite.Message != nil) {
			verbKind = httpapi.ActionHomeVerbKindSendDraft
			category = "decision_email"
		} else {
			verbKind = httpapi.ActionHomeVerbKindApprove
		}
	case "runtime_permission":
		priority = httpapi.ActionHomePriorityUrgent
		verbKind = httpapi.ActionHomeVerbKindApprove
		canQuickApprove = true
	case "agent_change", "room_creation", "external_access_request":
		verbKind = httpapi.ActionHomeVerbKindApprove
		canQuickApprove = true
	case "cli_action_confirmation":
		priority = httpapi.ActionHomePriorityUrgent
		verbKind = httpapi.ActionHomeVerbKindReview
		canQuickApprove = false
	default:
		verbKind = httpapi.ActionHomeVerbKindReview
		canQuickApprove = false
	}
	if canQuickApprove && decisionCardRequiresExplicitReview(decision.CardJSON) {
		canQuickApprove = false
		verbKind = httpapi.ActionHomeVerbKindReview
	}

	fact := sanitizeFact(card.Title, maxFactRunes)
	if fact == "" {
		fact = "Waiting for your approval"
	}
	contextLabel := strings.TrimSpace(card.Requester.DisplayName)
	if contextLabel == "" {
		contextLabel = strings.TrimSpace(decision.RoomName)
	}
	var secondary *httpapi.ActionHomeVerbKind
	if canQuickApprove {
		reviewVerb := httpapi.ActionHomeVerbKindReview
		secondary = &reviewVerb
	}
	version := card.Version
	if version < 1 {
		version = 1
	}

	return httpapi.ActionHomeItem{
		Id:                "decision:" + decision.DecisionID,
		Source:            httpapi.ActionHomeSourceNeedsYou,
		Category:          category,
		Priority:          priority,
		VerbKind:          verbKind,
		SecondaryVerbKind: secondary,
		Fact:              fact,
		ContextLabel:      optionalString(contextLabel),
		CreatedAt:         decision.CreatedAt.UTC(),
		CanMute:           false,
		Decision: &httpapi.ActionHomeDecisionTarget{
			DecisionId:      decision.DecisionID,
			MessageId:       decision.MessageID,
			RoomId:          decision.RoomID,
			RoomName:        nonEmptyOr(decision.RoomName, "Chat"),
			Kind:            kind,
			ExpectedVersion: version,
			CanQuickApprove: canQuickApprove,
		},
	}, true
}

func buildWaitingWorkItemActionItem(entry needsyouinbox.WorkItemEntry) httpapi.ActionHomeItem {
	item := entry.WorkItem
	fact := sanitizeFact(item.Title, maxFactRunes)
	if item.WaitReason != nil && strings.TrimSpace(*item.WaitReason) != "" {
		reason := sanitizeFact(*item.WaitReason, 160)
		if reason != "" {
			fact = sanitizeFact(fact+" — "+reason, maxFactRunes)
		}
	}
	if fact == "" {
		fact = "Follow-up item waiting on you"
	}
	contextLabel := ""
	if entry.OriginRoomName != nil {
		contextLabel = strings.TrimSpace(*entry.OriginRoomName)
	}
	muteKey := "needs_you.waiting_work_item"
	muteLabel := "Waiting follow-ups"
	canResume := canResumeWorkItemInActionHome(item, entry.NeedsApproval)
	canResolve := canResolveWorkItemInActionHome(item, entry.NeedsApproval)
	verbKind := httpapi.ActionHomeVerbKindReview
	var secondary *httpapi.ActionHomeVerbKind
	if canResume {
		verbKind = httpapi.ActionHomeVerbKindResume
		if canResolve {
			archiveVerb := httpapi.ActionHomeVerbKindArchiveDone
			secondary = &archiveVerb
		} else {
			reviewVerb := httpapi.ActionHomeVerbKindReview
			secondary = &reviewVerb
		}
	} else if canResolve {
		archiveVerb := httpapi.ActionHomeVerbKindArchiveDone
		secondary = &archiveVerb
	}
	var number *int
	if item.Number > 0 {
		n := int(item.Number)
		number = &n
	}
	version := item.Version
	if version < 1 {
		version = 1
	}

	return httpapi.ActionHomeItem{
		Id:                "waiting:" + item.ID,
		Source:            httpapi.ActionHomeSourceNeedsYou,
		Category:          "waiting_work_item",
		Priority:          httpapi.ActionHomePriorityHigh,
		VerbKind:          verbKind,
		SecondaryVerbKind: secondary,
		Fact:              fact,
		ContextLabel:      optionalString(contextLabel),
		CreatedAt:         item.UpdatedAt.UTC(),
		CanMute:           true,
		MuteKey:           &muteKey,
		MuteLabel:         &muteLabel,
		WorkItem: &httpapi.ActionHomeWorkItemTarget{
			WorkItemId: item.ID,
			Number:     number,
			Version:    version,
			State:      item.State,
			RoomId:     item.OriginRoomID,
			RoomName:   entry.OriginRoomName,
		},
	}
}

func buildLookAroundActionItem(finding lookaround.HumanOpenSuggestion) (httpapi.ActionHomeItem, bool) {
	s := finding.Suggestion
	if strings.TrimSpace(s.Id) == "" || strings.TrimSpace(s.AgentActorId) == "" {
		return httpapi.ActionHomeItem{}, false
	}
	category := sanitizeKeySegment(string(s.Category))
	if category == "" {
		category = "general"
	}
	var verbKind httpapi.ActionHomeVerbKind
	switch category {
	case "code_health", "stale_branch":
		verbKind = httpapi.ActionHomeVerbKindOrganize
	case "ci_failure", "general":
		verbKind = httpapi.ActionHomeVerbKindNewAutomation
	default:
		verbKind = httpapi.ActionHomeVerbKindFollowUp
	}
	priority := httpapi.ActionHomePriorityNormal
	if s.Priority == httpapi.LookAroundSuggestionPriorityUrgent || s.Priority == httpapi.LookAroundSuggestionPriorityHigh {
		priority = httpapi.ActionHomePriorityHigh
	}
	fact := sanitizeFact(s.Title, maxFactRunes)
	if fact == "" {
		fact = sanitizeFact(s.Summary, maxFactRunes)
	}
	if fact == "" {
		return httpapi.ActionHomeItem{}, false
	}
	muteKey := "look_around." + category
	muteLabel := defaultMuteLabel(httpapi.ActionHomeSourceLookAround, category)
	agentName := strings.TrimSpace(finding.AgentDisplayName)
	var sourceURL *string
	if s.SourceUrl != nil && isSafeExternalURL(*s.SourceUrl) {
		cleanURL := strings.TrimSpace(*s.SourceUrl)
		sourceURL = &cleanURL
	}

	return httpapi.ActionHomeItem{
		Id:           "look_around:" + s.Id,
		Source:       httpapi.ActionHomeSourceLookAround,
		Category:     category,
		Priority:     priority,
		VerbKind:     verbKind,
		Fact:         fact,
		ContextLabel: optionalString(agentName),
		CreatedAt:    s.UpdatedAt.UTC(),
		CanMute:      true,
		MuteKey:      &muteKey,
		MuteLabel:    &muteLabel,
		LookAround: &httpapi.ActionHomeLookAroundTarget{
			AgentActorId:     s.AgentActorId,
			AgentDisplayName: agentName,
			SuggestionId:     s.Id,
			Category:         category,
			SourceUrl:        sourceURL,
		},
	}, true
}

func buildConnectorAlertActionItem(conn externalsource.Connection, app externalsource.ExternalApp) (httpapi.ActionHomeItem, bool) {
	if conn.StatusErrorCode == "duplicate_remote_principal" {
		return httpapi.ActionHomeItem{}, false
	}
	needsAttention := conn.Status == "expired" || conn.Status == "failed"
	unconfirmed := conn.Status == "pending" && strings.TrimSpace(conn.StatusErrorCode) != ""
	if !needsAttention && !unconfirmed {
		return httpapi.ActionHomeItem{}, false
	}
	provider := sanitizeKeySegment(conn.Provider)
	if provider == "" {
		provider = "connector"
	}
	displayName := strings.TrimSpace(app.DisplayName)
	if displayName == "" {
		displayName = humanizeToken(conn.Provider)
	}
	priority := httpapi.ActionHomePriorityHigh
	if unconfirmed {
		priority = httpapi.ActionHomePriorityNormal
	}
	fact := displayName
	if strings.TrimSpace(conn.IdentityLabel) != "" {
		fact = fmt.Sprintf("%s (%s)", displayName, sanitizeFact(conn.IdentityLabel, 120))
	}
	muteKey := "connector_alert." + provider
	muteLabel := displayName
	revision := conn.Revision
	if revision < 1 {
		revision = 1
	}

	return httpapi.ActionHomeItem{
		Id:           "connector:" + conn.ID,
		Source:       httpapi.ActionHomeSourceConnectorAlert,
		Category:     "connector_" + sanitizeKeySegment(conn.Status),
		Priority:     priority,
		VerbKind:     httpapi.ActionHomeVerbKindReconnect,
		Fact:         sanitizeFact(fact, maxFactRunes),
		ContextLabel: optionalString(displayName),
		CreatedAt:    conn.UpdatedAt.UTC(),
		CanMute:      true,
		MuteKey:      &muteKey,
		MuteLabel:    &muteLabel,
		Connector: &httpapi.ActionHomeConnectorTarget{
			ConnectionId:            conn.ID,
			Revision:                revision,
			Provider:                conn.Provider,
			DisplayName:             displayName,
			AccountLabel:            optionalString(strings.TrimSpace(conn.IdentityLabel)),
			Status:                  conn.Status,
			SupportsReauthorization: app.SupportsReauthorization,
		},
	}, true
}

func buildDueTrackingActionItem(entry needsyouinbox.TrackingItemEntry, revision int64) httpapi.ActionHomeItem {
	kind := sanitizeKeySegment(entry.Kind)
	if kind == "" {
		kind = "todo"
	}
	verbKind := httpapi.ActionHomeVerbKindArchiveDone
	secondary := httpapi.ActionHomeVerbKindUpdateSchedule
	if kind == "meeting" {
		verbKind = httpapi.ActionHomeVerbKindUpdateSchedule
		secondary = httpapi.ActionHomeVerbKindArchiveDone
	}
	priority := httpapi.ActionHomePriorityNormal
	if entry.Overdue {
		priority = httpapi.ActionHomePriorityHigh
	}
	dueAt := entry.DueAt.UTC()
	overdue := entry.Overdue
	muteKey := "due_followup.tracking_" + kind
	muteLabel := defaultMuteLabel(httpapi.ActionHomeSourceDueFollowup, "tracking_"+kind)
	if revision < 1 {
		revision = 1
	}

	return httpapi.ActionHomeItem{
		Id:                "tracking:" + entry.ID,
		Source:            httpapi.ActionHomeSourceDueFollowup,
		Category:          "tracking_" + kind,
		Priority:          priority,
		VerbKind:          verbKind,
		SecondaryVerbKind: &secondary,
		Fact:              sanitizeFact(entry.Content, maxFactRunes),
		DueAt:             &dueAt,
		Overdue:           &overdue,
		CreatedAt:         entry.UpdatedAt.UTC(),
		CanMute:           true,
		MuteKey:           &muteKey,
		MuteLabel:         &muteLabel,
		TrackingItem: &httpapi.ActionHomeTrackingItemTarget{
			TrackingItemId: entry.ID,
			Kind:           kind,
			Revision:       revision,
			DueAt:          &dueAt,
			SourceRef:      optionalString(strings.TrimSpace(entry.SourceRef)),
		},
	}
}

func buildWrapUpWorkItemActionItem(item workitem.Item) httpapi.ActionHomeItem {
	priority := httpapi.ActionHomePriorityNormal
	if item.Priority == "urgent" || item.Priority == "high" {
		priority = httpapi.ActionHomePriorityHigh
	}
	verbKind := httpapi.ActionHomeVerbKindReview
	var secondary *httpapi.ActionHomeVerbKind
	if canResolveWorkItemInActionHome(item, false) {
		verbKind = httpapi.ActionHomeVerbKindArchiveDone
		reviewVerb := httpapi.ActionHomeVerbKindReview
		secondary = &reviewVerb
	}
	muteKey := "due_followup.work_item_wrapup"
	muteLabel := defaultMuteLabel(httpapi.ActionHomeSourceDueFollowup, "work_item_wrapup")
	var number *int
	if item.Number > 0 {
		n := int(item.Number)
		number = &n
	}
	version := item.Version
	if version < 1 {
		version = 1
	}
	contextLabel := ""
	if item.OriginRoomName != nil {
		contextLabel = strings.TrimSpace(*item.OriginRoomName)
	}

	return httpapi.ActionHomeItem{
		Id:                "followup_work_item:" + item.ID,
		Source:            httpapi.ActionHomeSourceDueFollowup,
		Category:          "work_item_wrapup",
		Priority:          priority,
		VerbKind:          verbKind,
		SecondaryVerbKind: secondary,
		Fact:              sanitizeFact(item.Title, maxFactRunes),
		ContextLabel:      optionalString(contextLabel),
		CreatedAt:         item.UpdatedAt.UTC(),
		CanMute:           true,
		MuteKey:           &muteKey,
		MuteLabel:         &muteLabel,
		WorkItem: &httpapi.ActionHomeWorkItemTarget{
			WorkItemId: item.ID,
			Number:     number,
			Version:    version,
			State:      item.State,
			RoomId:     item.OriginRoomID,
			RoomName:   item.OriginRoomName,
		},
	}
}

func hasUnresolvedChildWorkItems(item workitem.Item) bool {
	for _, child := range item.ChildWorkItems {
		if child.State != "resolved" {
			return true
		}
	}
	return false
}

// canResumeWorkItemInActionHome reports whether POST /v0/work-items/{id}/transitions
// with state="in_progress" is permitted for a Human from item's current state.
// Delegated managed Tasks (TaskExecution != nil) reject manual waiting->in_progress
// transitions with 409 WORK_ITEM_CONFLICT because their runtime owns execution.
func canResumeWorkItemInActionHome(item workitem.Item, needsApproval bool) bool {
	return item.State == "waiting" && item.TaskExecution == nil && !needsApproval
}

// canResolveWorkItemInActionHome reports whether POST /v0/work-items/{id}/transitions
// with state="resolved" is permitted without hitting a guaranteed Close Guard or
// active managed-task conflict.
func canResolveWorkItemInActionHome(item workitem.Item, needsApproval bool) bool {
	if needsApproval || hasUnresolvedChildWorkItems(item) {
		return false
	}
	if item.TaskExecution != nil {
		switch item.TaskExecution.Status {
		case "idle", "failed", "canceled":
		default:
			return false
		}
		return item.State == "in_progress" || item.State == "waiting"
	}
	return item.State == "open" || item.State == "in_progress" || item.State == "waiting"
}

func isWorkItemAssignedToHuman(item workitem.Item, humanActorID string) bool {
	if humanActorID == "" {
		return false
	}
	for _, assignee := range item.Assignees {
		if assignee.Actor.ID == humanActorID {
			return true
		}
	}
	return false
}

func sortActionHomeItems(items []httpapi.ActionHomeItem) {
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		if sourceRank(a.Source) != sourceRank(b.Source) {
			return sourceRank(a.Source) < sourceRank(b.Source)
		}
		aOverdue := a.Overdue != nil && *a.Overdue
		bOverdue := b.Overdue != nil && *b.Overdue
		if aOverdue != bOverdue {
			return aOverdue
		}
		if !a.CreatedAt.Equal(b.CreatedAt) {
			return a.CreatedAt.After(b.CreatedAt)
		}
		return a.Id < b.Id
	})
}

func prioRank(p httpapi.ActionHomePriority) int {
	switch p {
	case httpapi.ActionHomePriorityUrgent:
		return 0
	case httpapi.ActionHomePriorityHigh:
		return 1
	default:
		return 2
	}
}

func sourceRank(src httpapi.ActionHomeSource) int {
	switch src {
	case httpapi.ActionHomeSourceNeedsYou:
		return 0
	case httpapi.ActionHomeSourceConnectorAlert:
		return 1
	case httpapi.ActionHomeSourceDueFollowup:
		return 2
	default:
		return 3
	}
}

func (s *Service) ownerStorageKey(owner Owner) string {
	return owner.TenantID + "\x00" + owner.ActorID
}

func ownerHashSegment(scope, raw string) string {
	sum := sha256.Sum256([]byte(scope + "\x00" + raw))
	return hex.EncodeToString(sum[:])
}

func isValidMuteRuleKey(key string) bool {
	if !ruleKeyPattern.MatchString(key) {
		return false
	}
	if key == "." || key == ".." || strings.Contains(key, "..") || strings.HasPrefix(key, ".") {
		return false
	}
	return true
}

func decisionCardRequiresExplicitReview(cardJSON []byte) bool {
	var meta struct {
		PayloadDigest         string `json:"payload_digest"`
		ExpectedPayloadDigest string `json:"expected_payload_digest"`
		ConnectorWrite        *struct {
			PayloadDigest string `json:"payload_digest"`
			Autonomy      *struct {
				RiskTier             string `json:"risk_tier"`
				IrreversibleBoundary string `json:"irreversible_boundary"`
				EnterpriseLocked     bool   `json:"enterprise_locked"`
			} `json:"autonomy"`
		} `json:"connector_write"`
		RuntimePermission *struct {
			PayloadDigest string `json:"payload_digest"`
			Autonomy      *struct {
				RiskTier             string `json:"risk_tier"`
				IrreversibleBoundary string `json:"irreversible_boundary"`
				EnterpriseLocked     bool   `json:"enterprise_locked"`
			} `json:"autonomy"`
		} `json:"runtime_permission"`
		ExternalAccessRequest *struct {
			PayloadDigest string `json:"payload_digest"`
		} `json:"external_access_request"`
	}
	if json.Unmarshal(cardJSON, &meta) != nil {
		return true
	}
	if strings.TrimSpace(meta.PayloadDigest) != "" || strings.TrimSpace(meta.ExpectedPayloadDigest) != "" {
		return true
	}
	if meta.ConnectorWrite != nil {
		if strings.TrimSpace(meta.ConnectorWrite.PayloadDigest) != "" {
			return true
		}
		if a := meta.ConnectorWrite.Autonomy; a != nil {
			if strings.TrimSpace(a.IrreversibleBoundary) != "" || a.EnterpriseLocked ||
				strings.EqualFold(strings.TrimSpace(a.RiskTier), "irreversible") {
				return true
			}
		}
	}
	if meta.RuntimePermission != nil {
		if strings.TrimSpace(meta.RuntimePermission.PayloadDigest) != "" {
			return true
		}
		if a := meta.RuntimePermission.Autonomy; a != nil {
			tier := strings.ToLower(strings.TrimSpace(a.RiskTier))
			if strings.TrimSpace(a.IrreversibleBoundary) != "" || a.EnterpriseLocked ||
				tier == "irreversible" || tier == "high" {
				return true
			}
		}
	}
	if meta.ExternalAccessRequest != nil && strings.TrimSpace(meta.ExternalAccessRequest.PayloadDigest) != "" {
		return true
	}
	return false
}

func (s *Service) ownerMuteRelativePath(owner Owner) (string, string, error) {
	if err := validateOwner(owner); err != nil {
		return "", "", err
	}
	tenantDir := ownerHashSegment("tenant", owner.TenantID)
	fileName := ownerHashSegment("actor", owner.ActorID) + ".json"
	return tenantDir, filepath.Join(tenantDir, fileName), nil
}

type muteFilePayload struct {
	Version int                          `json:"version"`
	Items   []httpapi.ActionHomeMuteRule `json:"items"`
}

func (s *Service) loadMutesLocked(owner Owner) ([]httpapi.ActionHomeMuteRule, error) {
	if s.storageRoot == "" {
		return cloneAndSortMutes(s.memory[s.ownerStorageKey(owner)]), nil
	}
	_, relPath, err := s.ownerMuteRelativePath(owner)
	if err != nil {
		return nil, err
	}
	rootInfo, statErr := os.Lstat(s.storageRoot)
	if errors.Is(statErr, os.ErrNotExist) {
		return []httpapi.ActionHomeMuteRule{}, nil
	}
	if statErr != nil {
		return nil, statErr
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return nil, ErrInvalid
	}
	root, err := os.OpenRoot(s.storageRoot)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	info, err := root.Lstat(relPath)
	if errors.Is(err, os.ErrNotExist) {
		return []httpapi.ActionHomeMuteRule{}, nil
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, ErrInvalid
	}
	f, err := root.Open(relPath)
	if err != nil {
		return nil, err
	}
	raw, readErr := io.ReadAll(io.LimitReader(f, maxMuteFileBytes+1))
	_ = f.Close()
	if readErr != nil {
		return nil, readErr
	}
	if len(raw) > maxMuteFileBytes {
		return nil, ErrInvalid
	}
	var payload muteFilePayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		// Corrupted local preference file recovers cleanly instead of locking out Action Home.
		s.logger.Warn("action_home.mute_file_corrupt", "error", err)
		return []httpapi.ActionHomeMuteRule{}, nil
	}
	return cloneAndSortMutes(payload.Items), nil
}

func (s *Service) saveMutesLocked(owner Owner, rules []httpapi.ActionHomeMuteRule) error {
	sorted := cloneAndSortMutes(rules)
	if s.storageRoot == "" {
		s.memory[s.ownerStorageKey(owner)] = sorted
		return nil
	}
	tenantDir, relPath, err := s.ownerMuteRelativePath(owner)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.storageRoot, 0o700); err != nil {
		return err
	}
	rootInfo, err := os.Lstat(s.storageRoot)
	if err != nil {
		return err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return ErrInvalid
	}
	root, err := os.OpenRoot(s.storageRoot)
	if err != nil {
		return err
	}
	defer root.Close()

	if mkErr := root.Mkdir(tenantDir, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
		return mkErr
	}
	dirInfo, err := root.Lstat(tenantDir)
	if err != nil {
		return err
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return ErrInvalid
	}
	if targetStat, statErr := root.Lstat(relPath); statErr == nil {
		if targetStat.Mode()&os.ModeSymlink != 0 || !targetStat.Mode().IsRegular() {
			return ErrInvalid
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}

	encoded, err := json.MarshalIndent(muteFilePayload{Version: 1, Items: sorted}, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Join(filepath.Clean(s.storageRoot), tenantDir)
	tmpFile, err := os.CreateTemp(dir, ".mutes-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmpFile.Write(encoded); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	target := filepath.Join(filepath.Clean(s.storageRoot), relPath)
	if err := os.Rename(tmpPath, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func cloneAndSortMutes(in []httpapi.ActionHomeMuteRule) []httpapi.ActionHomeMuteRule {
	out := make([]httpapi.ActionHomeMuteRule, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, entry := range in {
		key := strings.TrimSpace(entry.RuleKey)
		if key == "" {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		entry.RuleKey = key
		out = append(out, entry)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].MutedAt.Equal(out[j].MutedAt) {
			return out[i].MutedAt.After(out[j].MutedAt)
		}
		return out[i].RuleKey < out[j].RuleKey
	})
	return out
}

func validateOwner(owner Owner) error {
	if strings.TrimSpace(owner.TenantID) == "" || strings.TrimSpace(owner.ActorID) == "" {
		return ErrInvalid
	}
	if hasInvalidText(owner.TenantID) || hasInvalidText(owner.ActorID) {
		return ErrInvalid
	}
	return nil
}

func validSource(src httpapi.ActionHomeSource) bool {
	switch src {
	case httpapi.ActionHomeSourceNeedsYou,
		httpapi.ActionHomeSourceLookAround,
		httpapi.ActionHomeSourceConnectorAlert,
		httpapi.ActionHomeSourceDueFollowup:
		return true
	default:
		return false
	}
}

func sanitizeKeySegment(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else if r == ' ' || r == '.' || r == ':' {
			b.WriteByte('_')
		}
	}
	return strings.Trim(b.String(), "_")
}

func sanitizeFact(raw string, maxRunes int) string {
	cleaned := unixLocalPathPattern.ReplaceAllString(raw, "local file")
	cleaned = winLocalPathPattern.ReplaceAllString(cleaned, "local file")
	cleaned = strings.ReplaceAll(cleaned, "\x00", "")
	cleaned = whitespaceCollapsePat.ReplaceAllString(strings.TrimSpace(cleaned), " ")
	if maxRunes > 0 && utf8.RuneCountInString(cleaned) > maxRunes {
		runes := []rune(cleaned)
		cleaned = strings.TrimSpace(string(runes[:maxRunes-1])) + "…"
	}
	return cleaned
}

func hasInvalidText(s string) bool {
	return !utf8.ValidString(s) || strings.ContainsRune(s, '\x00')
}

func isSafeExternalURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return strings.HasPrefix(trimmed, "https://") || strings.HasPrefix(trimmed, "http://")
}

func optionalString(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

func nonEmptyOr(val, fallback string) string {
	if trimmed := strings.TrimSpace(val); trimmed != "" {
		return trimmed
	}
	return fallback
}

func humanizeToken(raw string) string {
	parts := strings.Fields(strings.NewReplacer("_", " ", "-", " ").Replace(strings.TrimSpace(raw)))
	for i, part := range parts {
		if len(part) > 0 {
			parts[i] = strings.ToUpper(part[:1]) + part[1:]
		}
	}
	return strings.Join(parts, " ")
}

func defaultMuteLabel(source httpapi.ActionHomeSource, category string) string {
	switch source {
	case httpapi.ActionHomeSourceLookAround:
		switch category {
		case "code_health", "stale_branch":
			return "Cleanup tips"
		case "channel_followup":
			return "Missed reply reminders"
		case "issue_triage", "pr_review":
			return "Review reminders"
		case "ci_failure":
			return "Checkup alerts"
		default:
			return "Proactive suggestions"
		}
	case httpapi.ActionHomeSourceConnectorAlert:
		return "App connection alerts"
	case httpapi.ActionHomeSourceDueFollowup:
		switch category {
		case "tracking_meeting":
			return "Schedule follow-ups"
		case "tracking_todo", "tracking_question":
			return "Due reminders"
		default:
			return "Wrap-up reminders"
		}
	default:
		return "Waiting reminders"
	}
}
