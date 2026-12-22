package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getNeedsYouInbox(c *gin.Context) {
	params := contractParams[httpapi.GetNeedsYouInboxParams](c)
	includeSnoozed := false
	if params.IncludeSnoozed != nil {
		includeSnoozed = *params.IncludeSnoozed
	}
	limit := int32(100)
	if params.Limit != nil {
		limit = int32(*params.Limit)
	}
	inbox, err := a.needsYouInbox.GetInbox(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		includeSnoozed,
		limit,
	)
	if a.writeNeedsYouInboxError(c, "read Needs You inbox", err) {
		return
	}
	decisions := make([]httpapi.NeedsYouInboxDecisionItem, 0, len(inbox.Decisions))
	for _, entry := range inbox.Decisions {
		var card httpapi.DecisionRequestedMessageCard
		if err := json.Unmarshal(entry.CardJSON, &card); err != nil {
			a.internalError(c, "decode Needs You inbox decision card", err)
			return
		}
		decisions = append(decisions, httpapi.NeedsYouInboxDecisionItem{
			DecisionId:                entry.DecisionID,
			MessageId:                 entry.MessageID,
			RoomId:                    entry.RoomID,
			RoomName:                  entry.RoomName,
			RoomKind:                  httpapi.NeedsYouInboxRoomKind(entry.RoomKind),
			ParentRoomId:              entry.ParentRoomID,
			AlterEgoTaskId:            entry.AlterEgoTaskID,
			CreatedAt:                 entry.CreatedAt,
			SnoozedUntil:              entry.SnoozedUntil,
			Snoozed:                   entry.Snoozed,
			RoomMemberDecisionAllowed: entry.RoomMemberDecisionAllowed,
			Card:                      card,
		})
	}
	waitingItems := make([]httpapi.NeedsYouInboxWorkItemEntry, 0, len(inbox.WaitingWorkItems))
	for _, entry := range inbox.WaitingWorkItems {
		waitingItems = append(waitingItems, httpapi.NeedsYouInboxWorkItemEntry{
			WorkItem:           workItemModel(entry.WorkItem),
			OriginRoomName:     entry.OriginRoomName,
			NeedsApproval:      entry.NeedsApproval,
			PendingDecisionIds: entry.PendingDecisionIDs,
			Snoozed:            entry.Snoozed,
		})
	}
	terminals := make([]httpapi.NeedsYouInboxHerdrTerminalItem, 0, len(inbox.HerdrTerminals))
	for _, entry := range inbox.HerdrTerminals {
		terminals = append(terminals, httpapi.NeedsYouInboxHerdrTerminalItem{
			Id:             entry.ID,
			ComputerId:     entry.ComputerID,
			ComputerName:   entry.ComputerName,
			ComputerOnline: entry.ComputerOnline,
			Address:        entry.Address,
			Machine:        optionalNonEmptyString(entry.Machine),
			Turn:           entry.Turn,
			StatusMs:       entry.StatusMs,
			App:            optionalNonEmptyString(entry.App),
			Name:           optionalNonEmptyString(entry.Name),
			Cwd:            optionalNonEmptyString(entry.Cwd),
			Title:          optionalNonEmptyString(entry.Title),
			RoomId:         entry.RoomID,
			RoomName:       entry.RoomName,
			WorkItemId:     entry.WorkItemID,
			BlockKind:      optionalNonEmptyString(entry.BlockKind),
			BlockReason:    optionalNonEmptyString(entry.BlockReason),
			Tail:           optionalNonEmptyString(entry.Tail),
			UpdatedAt:      entry.UpdatedAt,
			SnoozedUntil:   entry.SnoozedUntil,
			Snoozed:        entry.Snoozed,
		})
	}
	trackingItems := needsYouInboxTrackingItems(inbox.DueTrackingItems)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.NeedsYouInboxResponse{
		GeneratedAt: inbox.GeneratedAt,
		Counts: httpapi.NeedsYouInboxCounts{
			NeedsYou: inbox.Counts.NeedsYou,
			Waiting:  inbox.Counts.Waiting,
			Snoozed:  inbox.Counts.Snoozed,
		},
		Decisions:        decisions,
		WaitingWorkItems: waitingItems,
		HerdrTerminals:   terminals,
		DueTrackingItems: &trackingItems,
	})
}

func (a *App) snoozeNeedsYouInboxItem(c *gin.Context) {
	var request httpapi.NeedsYouInboxSnoozeRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Needs You snooze request is invalid")
		return
	}
	result, err := a.needsYouInbox.Snooze(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		string(request.ItemKind),
		request.ItemId,
		request.SnoozedUntil,
	)
	if a.writeNeedsYouInboxError(c, "snooze Needs You inbox item", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.NeedsYouInboxSnoozeResponse{
		ItemKind:     httpapi.NeedsYouInboxItemKind(result.ItemKind),
		ItemId:       result.ItemID,
		SnoozedUntil: result.SnoozedUntil,
	})
}

func (a *App) unsnoozeNeedsYouInboxItem(c *gin.Context) {
	var request httpapi.NeedsYouInboxUnsnoozeRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Needs You unsnooze request is invalid")
		return
	}
	result, err := a.needsYouInbox.Unsnooze(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		string(request.ItemKind),
		request.ItemId,
	)
	if a.writeNeedsYouInboxError(c, "unsnooze Needs You inbox item", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.NeedsYouInboxSnoozeResponse{
		ItemKind:     httpapi.NeedsYouInboxItemKind(result.ItemKind),
		ItemId:       result.ItemID,
		SnoozedUntil: result.SnoozedUntil,
	})
}

func (a *App) writeNeedsYouInboxError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, needsyouinbox.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "resource was not found")
	case errors.Is(err, needsyouinbox.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "the signed-in Human cannot act on this inbox item")
	case errors.Is(err, needsyouinbox.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Needs You inbox request is invalid")
	case errors.Is(err, needsyouinbox.ErrUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Needs You inbox is unavailable")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func optionalNonEmptyString(value string) *string {
	if value == "" {
		return nil
	}
	v := value
	return &v
}

func needsYouInboxTrackingItems(entries []needsyouinbox.TrackingItemEntry) []httpapi.NeedsYouInboxTrackingItem {
	trackingItems := make([]httpapi.NeedsYouInboxTrackingItem, 0, len(entries))
	for _, entry := range entries {
		rev := entry.Revision
		if rev < 1 {
			rev = 1
		}
		trackingItems = append(trackingItems, httpapi.NeedsYouInboxTrackingItem{
			Id:           entry.ID,
			Kind:         httpapi.NeedsYouInboxTrackingItemKind(entry.Kind),
			Content:      entry.Content,
			DueAt:        entry.DueAt,
			DueText:      entry.DueText,
			SourceRef:    entry.SourceRef,
			Revision:     &rev,
			Overdue:      entry.Overdue,
			CreatedAt:    entry.CreatedAt,
			UpdatedAt:    entry.UpdatedAt,
			SnoozedUntil: entry.SnoozedUntil,
			Snoozed:      entry.Snoozed,
		})
	}
	return trackingItems
}
