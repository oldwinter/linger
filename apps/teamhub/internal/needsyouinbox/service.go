// Package needsyouinbox aggregates actionable decisions, waiting Work Items,
// and blocked herdr-core terminals for a signed-in Human within one Tenant.
package needsyouinbox

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	"golang.org/x/sync/singleflight"
)

const (
	// ItemKindDecision identifies a pending Typed Card decision item.
	ItemKindDecision = "decision"
	// ItemKindWorkItem identifies a waiting Work Item or waiting-for-approval Task.
	ItemKindWorkItem = "work_item"
	// ItemKindHerdrTerminal identifies a blocked herdr-core terminal alert.
	ItemKindHerdrTerminal = "herdr_terminal"

	defaultInboxLimit                int32 = 100
	maxInboxLimit                    int32 = 200
	maxItemIDRunes                         = 320
	maxSnoozeHorizon                       = 365 * 24 * time.Hour
	localComputerOnlineLimit               = 60 * time.Second
	needsYouInboxSingleflightTimeout       = 30 * time.Second
)

var (
	// ErrNotFound reports that the Tenant, actor, or target inbox item is unavailable.
	ErrNotFound = errors.New("needs-you inbox resource not found")
	// ErrForbidden reports that the caller is not permitted to act on the target item.
	ErrForbidden = errors.New("needs-you inbox action forbidden")
	// ErrInvalid reports malformed query or snooze parameters.
	ErrInvalid = errors.New("invalid needs-you inbox request")
	// ErrUnavailable reports that required backend dependencies are not initialized.
	ErrUnavailable = errors.New("needs-you inbox service unavailable")
)

// Counts summarizes active unsnoozed and snoozed inbox items for one Human in one Tenant.
type Counts struct {
	NeedsYou int
	Waiting  int
	Snoozed  int
}

// DecisionItem represents one open Typed Card decision the caller may decide.
type DecisionItem struct {
	DecisionID                string
	MessageID                 string
	RoomID                    string
	RoomName                  string
	RoomKind                  string
	ParentRoomID              *string
	AlterEgoTaskID            *string
	CreatedAt                 time.Time
	SnoozedUntil              *time.Time
	Snoozed                   bool
	RoomMemberDecisionAllowed bool
	CardJSON                  json.RawMessage
}

// WorkItemEntry represents one waiting Work Item or waiting-for-approval delegated Task.
type WorkItemEntry struct {
	WorkItem           workitem.Item
	OriginRoomName     *string
	NeedsApproval      bool
	PendingDecisionIDs []string
	Snoozed            bool
}

// HerdrTerminalItem represents one blocked herdr-core terminal on the caller's Local Computer.
type HerdrTerminalItem struct {
	ID             string
	ComputerID     string
	ComputerName   string
	ComputerOnline bool
	Address        string
	Machine        string
	Turn           int64
	StatusMs       int64
	App            string
	Name           string
	Cwd            string
	Title          string
	RoomID         *string
	RoomName       *string
	WorkItemID     *string
	BlockKind      string
	BlockReason    string
	Tail           string
	UpdatedAt      time.Time
	SnoozedUntil   *time.Time
	Snoozed        bool
}

// Inbox is the unified Needs You / Waiting snapshot for one Human in one Tenant.
type Inbox struct {
	GeneratedAt      time.Time
	Counts           Counts
	Decisions        []DecisionItem
	WaitingWorkItems []WorkItemEntry
	HerdrTerminals   []HerdrTerminalItem
	DueTrackingItems []TrackingItemEntry
}

// SnoozeResult reports the persisted snooze deadline (or cleared state) of one inbox item.
type SnoozeResult struct {
	ItemKind     string
	ItemID       string
	SnoozedUntil *time.Time
}

// Service aggregates and updates a Human's Needs You / Waiting orchestration inbox.
type Service struct {
	pool        *pgxpool.Pool
	typedCards  *typedcard.Service
	now         func() time.Time
	inboxFlight singleflight.Group
	loadFn      func(ctx context.Context, accountID, tenantID string, includeSnoozed bool, limit int32) (Inbox, error)
}

// New constructs a Needs You inbox service backed by PostgreSQL and Typed Card hydration.
func New(pool *pgxpool.Pool, typedCards *typedcard.Service) *Service {
	return &Service{
		pool:       pool,
		typedCards: typedCards,
		now:        time.Now,
	}
}

// GetInbox returns open decisions, waiting Work Items, and blocked herdr-core terminals
// authorized for the signed-in Human in the requested Tenant. Concurrent polls
// with identical Tenant, Account, and query parameters share one in-flight read
// using a detached bounded context so canceling the first caller does not fail
// coalesced peers.
func (s *Service) GetInbox(
	ctx context.Context,
	accountID, tenantID string,
	includeSnoozed bool,
	limit int32,
) (Inbox, error) {
	if s == nil || (s.loadFn == nil && (s.pool == nil || s.typedCards == nil)) {
		return Inbox{}, ErrUnavailable
	}
	if limit == 0 {
		limit = defaultInboxLimit
	}
	if limit < 1 || limit > maxInboxLimit {
		return Inbox{}, ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return Inbox{}, err
	}
	key := fmt.Sprintf("%s\x00%s\x00%t\x00%d", tenantID, accountID, includeSnoozed, limit)
	ch := s.inboxFlight.DoChan(key, func() (any, error) {
		flightCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), needsYouInboxSingleflightTimeout)
		defer cancel()
		if s.loadFn != nil {
			return s.loadFn(flightCtx, accountID, tenantID, includeSnoozed, limit)
		}
		return s.loadInbox(flightCtx, accountID, tenantID, includeSnoozed, limit)
	})
	select {
	case <-ctx.Done():
		return Inbox{}, ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return Inbox{}, res.Err
		}
		return cloneInbox(res.Val.(Inbox)), nil
	}
}

func (s *Service) loadInbox(
	ctx context.Context,
	accountID, tenantID string,
	includeSnoozed bool,
	limit int32,
) (Inbox, error) {
	now := s.now().UTC()
	queries := store.New(s.pool)
	actor, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: pgtype.Text{String: accountID, Valid: accountID != ""},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Inbox{}, ErrNotFound
	}
	if err != nil {
		return Inbox{}, err
	}

	nowTS := pgtype.Timestamptz{Time: now, Valid: true}
	dueBeforeTS := pgtype.Timestamptz{Time: now.Add(dueTrackingItemHorizon), Valid: true}
	countsRow, err := queries.CountNeedsYouInboxForHuman(ctx, store.CountNeedsYouInboxForHumanParams{
		CallerActorID: actor.ID,
		TenantID:      tenantID,
		Now:           nowTS,
		DueBefore:     dueBeforeTS,
	})
	if err != nil {
		return Inbox{}, err
	}
	decisionRows, err := queries.ListOpenInboxDecisionsForHuman(ctx, store.ListOpenInboxDecisionsForHumanParams{
		CallerActorID:  actor.ID,
		TenantID:       tenantID,
		Now:            nowTS,
		IncludeSnoozed: includeSnoozed,
		PageLimit:      limit,
	})
	if err != nil {
		return Inbox{}, err
	}
	workItemRows, err := queries.ListWaitingWorkItemsForHuman(ctx, store.ListWaitingWorkItemsForHumanParams{
		CallerActorID:  actor.ID,
		TenantID:       tenantID,
		IncludeSnoozed: includeSnoozed,
		Now:            nowTS,
		PageLimit:      limit,
	})
	if err != nil {
		return Inbox{}, err
	}
	terminalRows, err := queries.ListHerdrCoreTerminalAlertsForHuman(ctx, store.ListHerdrCoreTerminalAlertsForHumanParams{
		CallerActorID:  actor.ID,
		TenantID:       tenantID,
		IncludeSnoozed: includeSnoozed,
		Now:            nowTS,
		PageLimit:      limit,
	})
	if err != nil {
		return Inbox{}, err
	}
	trackingRows, err := listDueTrackingItemsForHumanWithRevision(
		ctx,
		s.pool,
		actor.ID,
		tenantID,
		dueBeforeTS,
		nowTS,
		includeSnoozed,
		limit,
	)
	if err != nil {
		return Inbox{}, err
	}

	messageIDs := make([]string, 0, len(decisionRows))
	seenMessages := make(map[string]struct{}, len(decisionRows))
	for _, row := range decisionRows {
		if _, exists := seenMessages[row.MessageID]; exists {
			continue
		}
		seenMessages[row.MessageID] = struct{}{}
		messageIDs = append(messageIDs, row.MessageID)
	}
	var cardsByMessage map[string]json.RawMessage
	if len(messageIDs) > 0 {
		cardsByMessage, err = s.typedCards.HydrateCards(ctx, messageIDs)
		if err != nil {
			return Inbox{}, err
		}
	}

	var loadedWorkItems []workitem.Item
	if len(workItemRows) > 0 {
		storeWorkItems := make([]store.WorkItem, len(workItemRows))
		for i, row := range workItemRows {
			storeWorkItems[i] = store.WorkItem(row)
		}
		loadedWorkItems, err = workitem.LoadItems(ctx, queries, storeWorkItems)
		if err != nil {
			return Inbox{}, err
		}
	}

	taskIDs := make([]string, 0, len(loadedWorkItems))
	roomIDs := make([]string, 0, len(loadedWorkItems)+len(terminalRows))
	seenRooms := make(map[string]struct{}, len(loadedWorkItems)+len(terminalRows))
	for _, item := range loadedWorkItems {
		if item.Kind == "task" {
			taskIDs = append(taskIDs, item.ID)
		}
		if item.OriginRoomID != nil && *item.OriginRoomID != "" {
			if _, ok := seenRooms[*item.OriginRoomID]; !ok {
				seenRooms[*item.OriginRoomID] = struct{}{}
				roomIDs = append(roomIDs, *item.OriginRoomID)
			}
		}
	}
	for _, alert := range terminalRows {
		if alert.RoomID != "" {
			if _, ok := seenRooms[alert.RoomID]; !ok {
				seenRooms[alert.RoomID] = struct{}{}
				roomIDs = append(roomIDs, alert.RoomID)
			}
		}
	}

	pendingDecisionsByTask := map[string][]string{}
	if len(taskIDs) > 0 {
		rows, listErr := queries.ListOpenDecisionIDsByAlterEgoTasks(ctx, store.ListOpenDecisionIDsByAlterEgoTasksParams{
			CallerActorID: actor.ID,
			TenantID:      tenantID,
			TaskIds:       taskIDs,
			Now:           nowTS,
		})
		if listErr != nil {
			return Inbox{}, listErr
		}
		for _, row := range rows {
			if len(pendingDecisionsByTask[row.TaskID]) < 50 {
				pendingDecisionsByTask[row.TaskID] = append(pendingDecisionsByTask[row.TaskID], row.DecisionID)
			}
		}
	}

	roomNames := map[string]string{}
	if len(roomIDs) > 0 {
		rows, listErr := queries.ListInboxRoomDisplayNames(ctx, store.ListInboxRoomDisplayNamesParams{
			CallerActorID: actor.ID,
			TenantID:      tenantID,
			RoomIds:       roomIDs,
		})
		if listErr != nil {
			return Inbox{}, listErr
		}
		for _, row := range rows {
			roomNames[row.ID] = resolveRoomDisplayName(row.RoomKind, row.Name, row.DirectPeerName)
		}
	}

	counts := Counts{
		NeedsYou: int(countsRow.ActiveDecisions + countsRow.ActiveTerminals + countsRow.ActiveTrackingItems),
		Waiting:  int(countsRow.ActiveWorkItems),
		Snoozed:  int(countsRow.SnoozedDecisions + countsRow.SnoozedWorkItems + countsRow.SnoozedTerminals + countsRow.SnoozedTrackingItems),
	}
	decisions := make([]DecisionItem, 0, len(decisionRows))
	for _, row := range decisionRows {
		cardJSON, ok := cardsByMessage[row.MessageID]
		if !ok {
			continue
		}
		snoozedUntil, snoozed := evaluateSnooze(row.SnoozedUntil, now)
		if !includeSnoozed && snoozed {
			continue
		}
		var parentRoomID *string
		if row.ParentRoomID.Valid && row.ParentRoomID.String != "" {
			value := row.ParentRoomID.String
			parentRoomID = &value
		}
		var alterEgoTaskID *string
		if row.AlterEgoTaskID != "" {
			value := row.AlterEgoTaskID
			alterEgoTaskID = &value
		}
		decisions = append(decisions, DecisionItem{
			DecisionID:                row.DecisionID,
			MessageID:                 row.MessageID,
			RoomID:                    row.RoomID,
			RoomName:                  resolveRoomDisplayName(row.RoomKind, row.RoomName, row.DirectPeerName),
			RoomKind:                  row.RoomKind,
			ParentRoomID:              parentRoomID,
			AlterEgoTaskID:            alterEgoTaskID,
			CreatedAt:                 row.CreatedAt.Time,
			SnoozedUntil:              snoozedUntil,
			Snoozed:                   snoozed,
			RoomMemberDecisionAllowed: row.RoomMemberDecisionAllowed,
			CardJSON:                  cardJSON,
		})
	}

	waitingItems := make([]WorkItemEntry, 0, len(loadedWorkItems))
	for _, item := range loadedWorkItems {
		snoozed := item.SnoozedUntil != nil && item.SnoozedUntil.After(now)
		if !snoozed {
			item.SnoozedUntil = nil
		}
		if !includeSnoozed && snoozed {
			continue
		}
		var originRoomName *string
		if item.OriginRoomID != nil {
			if name := strings.TrimSpace(roomNames[*item.OriginRoomID]); name != "" {
				originRoomName = &name
			}
		}
		decisionIDs := pendingDecisionsByTask[item.ID]
		if decisionIDs == nil {
			decisionIDs = []string{}
		}
		waitingItems = append(waitingItems, WorkItemEntry{
			WorkItem:           item,
			OriginRoomName:     originRoomName,
			NeedsApproval:      item.TaskExecution != nil && item.TaskExecution.Status == "waiting_for_approval",
			PendingDecisionIDs: decisionIDs,
			Snoozed:            snoozed,
		})
	}

	terminals := make([]HerdrTerminalItem, 0, len(terminalRows))
	for _, row := range terminalRows {
		snoozedUntil, snoozed := evaluateSnooze(row.SnoozedUntil, now)
		if !includeSnoozed && snoozed {
			continue
		}
		var roomID *string
		var roomName *string
		if row.RoomID != "" {
			id := row.RoomID
			roomID = &id
			if name := strings.TrimSpace(roomNames[id]); name != "" {
				roomName = &name
			}
		}
		var workItemID *string
		if row.WorkItemID != "" {
			id := row.WorkItemID
			workItemID = &id
		}
		terminals = append(terminals, HerdrTerminalItem{
			ID:             row.ComputerID + "/" + row.Address,
			ComputerID:     row.ComputerID,
			ComputerName:   row.ComputerName,
			ComputerOnline: computerOnline(row.ComputerStatus, row.ComputerLastSeenAt, now),
			Address:        row.Address,
			Machine:        row.Machine,
			Turn:           row.Turn,
			StatusMs:       row.StatusMs,
			App:            row.App,
			Name:           row.Name,
			Cwd:            row.Cwd,
			Title:          row.Title,
			RoomID:         roomID,
			RoomName:       roomName,
			WorkItemID:     workItemID,
			BlockKind:      row.BlockKind,
			BlockReason:    row.BlockReason,
			Tail:           row.Tail,
			UpdatedAt:      row.UpdatedAt.Time,
			SnoozedUntil:   snoozedUntil,
			Snoozed:        snoozed,
		})
	}

	dueTrackingItems := buildTrackingItemEntries(trackingRows, now, includeSnoozed)

	return Inbox{
		GeneratedAt:      now,
		Counts:           counts,
		Decisions:        decisions,
		WaitingWorkItems: waitingItems,
		HerdrTerminals:   terminals,
		DueTrackingItems: dueTrackingItems,
	}, nil
}

func cloneInbox(in Inbox) Inbox {
	out := Inbox{
		GeneratedAt:      in.GeneratedAt,
		Counts:           in.Counts,
		Decisions:        make([]DecisionItem, len(in.Decisions)),
		WaitingWorkItems: make([]WorkItemEntry, len(in.WaitingWorkItems)),
		HerdrTerminals:   make([]HerdrTerminalItem, len(in.HerdrTerminals)),
		DueTrackingItems: make([]TrackingItemEntry, len(in.DueTrackingItems)),
	}
	for i, d := range in.Decisions {
		cloned := d
		cloned.ParentRoomID = clonePtr(d.ParentRoomID)
		cloned.AlterEgoTaskID = clonePtr(d.AlterEgoTaskID)
		cloned.SnoozedUntil = clonePtr(d.SnoozedUntil)
		cloned.CardJSON = slices.Clone(d.CardJSON)
		out.Decisions[i] = cloned
	}
	for i, w := range in.WaitingWorkItems {
		cloned := w
		cloned.WorkItem = cloneWorkItem(w.WorkItem)
		cloned.OriginRoomName = clonePtr(w.OriginRoomName)
		cloned.PendingDecisionIDs = slices.Clone(w.PendingDecisionIDs)
		out.WaitingWorkItems[i] = cloned
	}
	for i, term := range in.HerdrTerminals {
		cloned := term
		cloned.RoomID = clonePtr(term.RoomID)
		cloned.RoomName = clonePtr(term.RoomName)
		cloned.WorkItemID = clonePtr(term.WorkItemID)
		cloned.SnoozedUntil = clonePtr(term.SnoozedUntil)
		out.HerdrTerminals[i] = cloned
	}
	for i, ti := range in.DueTrackingItems {
		cloned := ti
		cloned.DueText = clonePtr(ti.DueText)
		cloned.SnoozedUntil = clonePtr(ti.SnoozedUntil)
		out.DueTrackingItems[i] = cloned
	}
	return out
}

func cloneWorkItem(in workitem.Item) workitem.Item {
	out := in
	out.ReferencedActors = slices.Clone(in.ReferencedActors)
	out.Resolution = clonePtr(in.Resolution)
	out.WaitReason = clonePtr(in.WaitReason)
	out.WakeSource = clonePtr(in.WakeSource)
	out.SnoozedUntil = clonePtr(in.SnoozedUntil)
	out.ExternalLinks = slices.Clone(in.ExternalLinks)
	out.ParentWorkItemID = clonePtr(in.ParentWorkItemID)
	if in.ParentWorkItem != nil {
		parent := *in.ParentWorkItem
		parent.Resolution = clonePtr(in.ParentWorkItem.Resolution)
		out.ParentWorkItem = &parent
	}
	if in.ChildWorkItems != nil {
		children := make([]workitem.HierarchyRef, len(in.ChildWorkItems))
		for i, c := range in.ChildWorkItems {
			c.Resolution = clonePtr(c.Resolution)
			children[i] = c
		}
		out.ChildWorkItems = children
	}
	out.Deliverables = slices.Clone(in.Deliverables)
	if in.ActiveAutomations != nil {
		autos := make([]workitem.ActiveAutomationSummary, len(in.ActiveAutomations))
		for i, a := range in.ActiveAutomations {
			a.NextRunAt = clonePtr(a.NextRunAt)
			a.LastFireStatus = clonePtr(a.LastFireStatus)
			autos[i] = a
		}
		out.ActiveAutomations = autos
	}
	out.WaitingWatchdogNotifiedAt = clonePtr(in.WaitingWatchdogNotifiedAt)
	out.Assignees = slices.Clone(in.Assignees)
	out.ExplicitAccessGrants = slices.Clone(in.ExplicitAccessGrants)
	out.OriginRoomID = clonePtr(in.OriginRoomID)
	out.OriginRoomName = clonePtr(in.OriginRoomName)
	out.OriginMessageID = clonePtr(in.OriginMessageID)
	out.WorkRoomID = clonePtr(in.WorkRoomID)
	out.AssignedExternally = clonePtr(in.AssignedExternally)
	out.TaskExecution = clonePtr(in.TaskExecution)
	out.Mandate = clonePtr(in.Mandate)
	out.GoalID = clonePtr(in.GoalID)
	out.GoalTitle = clonePtr(in.GoalTitle)
	out.ArchivedAt = clonePtr(in.ArchivedAt)
	return out
}

func clonePtr[T any](in *T) *T {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

// Snooze defers an authorized decision, waiting Work Item, or blocked herdr-core
// terminal alert until snoozedUntil.
func (s *Service) Snooze(
	ctx context.Context,
	accountID, tenantID, itemKind, itemID string,
	snoozedUntil time.Time,
) (SnoozeResult, error) {
	if s == nil || s.pool == nil {
		return SnoozeResult{}, ErrUnavailable
	}
	itemKind = strings.TrimSpace(itemKind)
	itemID = strings.TrimSpace(itemID)
	now := s.now().UTC()
	until := snoozedUntil.UTC()
	if !validItemKind(itemKind) || itemID == "" || utf8.RuneCountInString(itemID) > maxItemIDRunes ||
		until.IsZero() || !until.After(now) || until.After(now.Add(maxSnoozeHorizon)) {
		return SnoozeResult{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return SnoozeResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	actor, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: pgtype.Text{String: accountID, Valid: accountID != ""},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return SnoozeResult{}, ErrNotFound
	}
	if err != nil {
		return SnoozeResult{}, err
	}
	if err := authorizeInboxItem(ctx, queries, tenantID, actor.ID, itemKind, itemID); err != nil {
		return SnoozeResult{}, err
	}
	if err := queries.UpsertNeedsYouInboxSnooze(ctx, store.UpsertNeedsYouInboxSnoozeParams{
		TenantID:     tenantID,
		ActorID:      actor.ID,
		ItemKind:     itemKind,
		ItemID:       itemID,
		SnoozedUntil: pgtype.Timestamptz{Time: until, Valid: true},
	}); err != nil {
		return SnoozeResult{}, err
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: tenantID,
		Resource: realtime.InvalidateWorkItems,
		ID:       tenantID,
	}); err != nil {
		return SnoozeResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return SnoozeResult{}, err
	}
	return SnoozeResult{
		ItemKind:     itemKind,
		ItemID:       itemID,
		SnoozedUntil: &until,
	}, nil
}

// Unsnooze clears the snooze deadline on an authorized inbox item immediately.
func (s *Service) Unsnooze(
	ctx context.Context,
	accountID, tenantID, itemKind, itemID string,
) (SnoozeResult, error) {
	if s == nil || s.pool == nil {
		return SnoozeResult{}, ErrUnavailable
	}
	itemKind = strings.TrimSpace(itemKind)
	itemID = strings.TrimSpace(itemID)
	if !validItemKind(itemKind) || itemID == "" || utf8.RuneCountInString(itemID) > maxItemIDRunes {
		return SnoozeResult{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return SnoozeResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	actor, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: pgtype.Text{String: accountID, Valid: accountID != ""},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return SnoozeResult{}, ErrNotFound
	}
	if err != nil {
		return SnoozeResult{}, err
	}
	if err := authorizeInboxItem(ctx, queries, tenantID, actor.ID, itemKind, itemID); err != nil {
		return SnoozeResult{}, err
	}
	if err := queries.DeleteNeedsYouInboxSnooze(ctx, store.DeleteNeedsYouInboxSnoozeParams{
		TenantID: tenantID,
		ActorID:  actor.ID,
		ItemKind: itemKind,
		ItemID:   itemID,
	}); err != nil {
		return SnoozeResult{}, err
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: tenantID,
		Resource: realtime.InvalidateWorkItems,
		ID:       tenantID,
	}); err != nil {
		return SnoozeResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return SnoozeResult{}, err
	}
	return SnoozeResult{
		ItemKind: itemKind,
		ItemID:   itemID,
	}, nil
}

// ClearHerdrCoreTerminalAlert removes a blocked terminal alert after an owner
// interacts with or stops the terminal, and broadcasts a herdr-core invalidation.
func (s *Service) ClearHerdrCoreTerminalAlert(ctx context.Context, tenantID, computerID, address string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	address = strings.TrimSpace(address)
	if computerID == "" || address == "" {
		return nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if err := queries.DeleteHerdrCoreTerminalAlert(ctx, store.DeleteHerdrCoreTerminalAlertParams{
		ComputerID: computerID,
		Address:    address,
	}); err != nil {
		return err
	}
	if tenantID != "" {
		if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
			TenantID: tenantID,
			Resource: realtime.InvalidateHerdrCore,
			ID:       computerID,
		}); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func authorizeInboxItem(
	ctx context.Context,
	queries *store.Queries,
	tenantID, actorID, itemKind, itemID string,
) error {
	switch itemKind {
	case ItemKindDecision:
		access, err := queries.GetInboxDecisionAccess(ctx, store.GetInboxDecisionAccessParams{
			CallerActorID: actorID,
			TenantID:      tenantID,
			DecisionID:    itemID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if !access.CanDecide {
			return ErrForbidden
		}
		return nil
	case ItemKindWorkItem:
		_, err := queries.CheckInboxWorkItemAccess(ctx, store.CheckInboxWorkItemAccessParams{
			TenantID:      tenantID,
			WorkItemID:    itemID,
			CallerActorID: actorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return err
	case ItemKindHerdrTerminal:
		computerID, address, ok := parseHerdrTerminalItemID(itemID)
		if !ok {
			return ErrNotFound
		}
		_, err := queries.CheckInboxHerdrTerminalAccess(ctx, store.CheckInboxHerdrTerminalAccessParams{
			ComputerID:    computerID,
			Address:       address,
			TenantID:      tenantID,
			CallerActorID: actorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return err
	case ItemKindTrackingItem:
		_, err := queries.CheckInboxTrackingItemAccess(ctx, store.CheckInboxTrackingItemAccessParams{
			TenantID:       tenantID,
			CallerActorID:  actorID,
			TrackingItemID: itemID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return err
	default:
		return ErrInvalid
	}
}

func validItemKind(kind string) bool {
	return kind == ItemKindDecision || kind == ItemKindWorkItem || kind == ItemKindHerdrTerminal || kind == ItemKindTrackingItem
}

func parseHerdrTerminalItemID(itemID string) (computerID, address string, ok bool) {
	computerID, address, ok = strings.Cut(itemID, "/")
	if !ok || computerID == "" || address == "" ||
		strings.TrimSpace(computerID) != computerID ||
		strings.TrimSpace(address) != address {
		return "", "", false
	}
	return computerID, address, true
}

func evaluateSnooze(value pgtype.Timestamptz, now time.Time) (*time.Time, bool) {
	if !value.Valid {
		return nil, false
	}
	t := value.Time.UTC()
	if !t.After(now) {
		return nil, false
	}
	return &t, true
}

func resolveRoomDisplayName(kind, roomName, directPeerName string) string {
	if kind == "direct" && strings.TrimSpace(directPeerName) != "" {
		return strings.TrimSpace(directPeerName)
	}
	if trimmed := strings.TrimSpace(roomName); trimmed != "" {
		return trimmed
	}
	return "Room"
}

func computerOnline(status string, lastSeen pgtype.Timestamptz, now time.Time) bool {
	if status != "online" || !lastSeen.Valid {
		return false
	}
	return now.Sub(lastSeen.Time) <= localComputerOnlineLimit
}
