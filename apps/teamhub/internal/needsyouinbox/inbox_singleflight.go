package needsyouinbox

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

const needsYouInboxSingleflightTimeout = 30 * time.Second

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
