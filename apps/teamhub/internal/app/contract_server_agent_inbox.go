package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	agentInboxDecisionsReadOnlyNote = "Pending decisions are read-only for Agents and must be approved or denied by the Human in the UI."
	agentInboxMaxTerminalTailRunes  = 4000
)

type agentInboxService interface {
	GetInbox(ctx context.Context, accountID, tenantID string, includeSnoozed bool, limit int32) (needsyouinbox.Inbox, error)
	Snooze(ctx context.Context, accountID, tenantID, itemKind, itemID string, snoozedUntil time.Time) (needsyouinbox.SnoozeResult, error)
	Unsnooze(ctx context.Context, accountID, tenantID, itemKind, itemID string) (needsyouinbox.SnoozeResult, error)
}

func (a *App) inboxService() agentInboxService {
	if a.agentInbox != nil {
		return a.agentInbox
	}
	if a.needsYouInbox != nil {
		return a.needsYouInbox
	}
	return nil
}

func (a *App) authorizeSponsorScopedAction(c *gin.Context, action, domainLabel string) (agentauth.Authorization, bool) {
	auth, ok := a.authorizeCliFacadeAction(c, action)
	if !ok {
		return agentauth.Authorization{}, false
	}
	if auth.Principal == nil ||
		strings.TrimSpace(auth.TenantID) == "" ||
		strings.TrimSpace(auth.SponsorAccountID) == "" ||
		strings.TrimSpace(auth.SponsorActorID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, domainLabel+" requires an active Human Sponsor")
		return agentauth.Authorization{}, false
	}
	return auth, true
}

func (a *App) getAgentNeedsYouInbox(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "inbox_needs_you_list", "Needs You inbox")
	if !ok {
		return
	}
	includeSnoozed := false
	if raw := strings.TrimSpace(c.Query("include_snoozed")); raw != "" {
		parsed, err := strconv.ParseBool(raw)
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "include_snoozed must be a boolean")
			return
		}
		includeSnoozed = parsed
	}
	limit := int32(100)
	if raw := strings.TrimSpace(c.Query("limit")); raw != "" {
		parsed, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || parsed < 1 || parsed > 200 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be an integer between 1 and 200")
			return
		}
		limit = int32(parsed)
	}
	svc := a.inboxService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Needs You inbox service is unavailable")
		return
	}
	inbox, err := svc.GetInbox(c.Request.Context(), ownerAccountID, auth.TenantID, includeSnoozed, limit)
	if a.writeAgentInboxError(c, "read agent Needs You inbox", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentNeedsYouInbox(inbox))
}

func (a *App) snoozeAgentNeedsYouInboxItem(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "inbox_needs_you_snooze", "Needs You inbox")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentNeedsYouInboxSnoozeRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if !validAgentInboxItemKind(req.ItemKind) || strings.TrimSpace(req.ItemId) == "" || req.SnoozedUntil.IsZero() {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "item_kind, item_id, and snoozed_until are required")
		return
	}
	svc := a.inboxService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Needs You inbox service is unavailable")
		return
	}
	result, err := svc.Snooze(
		c.Request.Context(),
		ownerAccountID,
		auth.TenantID,
		string(req.ItemKind),
		strings.TrimSpace(req.ItemId),
		req.SnoozedUntil,
	)
	if a.writeAgentInboxError(c, "snooze agent Needs You inbox item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentNeedsYouInboxSnoozeResponse{
		ItemKind:     teamhubagentapi.AgentNeedsYouInboxItemKind(result.ItemKind),
		ItemId:       result.ItemID,
		Snoozed:      result.SnoozedUntil != nil,
		SnoozedUntil: result.SnoozedUntil,
	})
}

func (a *App) unsnoozeAgentNeedsYouInboxItem(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "inbox_needs_you_unsnooze", "Needs You inbox")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentNeedsYouInboxUnsnoozeRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if !validAgentInboxItemKind(req.ItemKind) || strings.TrimSpace(req.ItemId) == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "item_kind and item_id are required")
		return
	}
	svc := a.inboxService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Needs You inbox service is unavailable")
		return
	}
	result, err := svc.Unsnooze(
		c.Request.Context(),
		ownerAccountID,
		auth.TenantID,
		string(req.ItemKind),
		strings.TrimSpace(req.ItemId),
	)
	if a.writeAgentInboxError(c, "unsnooze agent Needs You inbox item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentNeedsYouInboxSnoozeResponse{
		ItemKind:     teamhubagentapi.AgentNeedsYouInboxItemKind(result.ItemKind),
		ItemId:       result.ItemID,
		Snoozed:      false,
		SnoozedUntil: result.SnoozedUntil,
	})
}

func validAgentInboxItemKind(kind teamhubagentapi.AgentNeedsYouInboxItemKind) bool {
	switch kind {
	case teamhubagentapi.AgentNeedsYouInboxItemKindDecision,
		teamhubagentapi.AgentNeedsYouInboxItemKindWorkItem,
		teamhubagentapi.AgentNeedsYouInboxItemKindHerdrTerminal,
		teamhubagentapi.AgentNeedsYouInboxItemKindTrackingItem:
		return true
	default:
		return false
	}
}

func (a *App) writeAgentInboxError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, needsyouinbox.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Needs You inbox item was not found")
	case errors.Is(err, needsyouinbox.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "Your Sponsor cannot act on this inbox item")
	case errors.Is(err, needsyouinbox.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Needs You inbox request is invalid")
	case errors.Is(err, needsyouinbox.ErrUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Needs You inbox service is unavailable")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Needs You inbox operation could not complete")
	}
	return true
}

type inboxCardSummary struct {
	Kind      string     `json:"kind"`
	Title     string     `json:"title"`
	Status    string     `json:"status"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	Requester *struct {
		DisplayName string `json:"display_name"`
	} `json:"requester,omitempty"`
	DecisionOwner *struct {
		DisplayName string `json:"display_name"`
	} `json:"decision_owner,omitempty"`
}

func projectAgentNeedsYouInbox(inbox needsyouinbox.Inbox) teamhubagentapi.AgentNeedsYouInboxResponse {
	decisions := make([]teamhubagentapi.AgentNeedsYouInboxDecisionItem, 0, len(inbox.Decisions))
	for _, entry := range inbox.Decisions {
		var card inboxCardSummary
		if len(entry.CardJSON) > 0 {
			_ = json.Unmarshal(entry.CardJSON, &card)
		}
		cardKind := strings.TrimSpace(card.Kind)
		if cardKind == "" {
			cardKind = "decision"
		}
		cardStatus := strings.TrimSpace(card.Status)
		if cardStatus == "" {
			cardStatus = "pending"
		}
		item := teamhubagentapi.AgentNeedsYouInboxDecisionItem{
			DecisionId:                entry.DecisionID,
			MessageId:                 entry.MessageID,
			RoomId:                    entry.RoomID,
			RoomName:                  truncateRunesStr(SanitizeAgentSensitiveText(entry.RoomName), 240),
			RoomKind:                  teamhubagentapi.AgentNeedsYouInboxRoomKind(entry.RoomKind),
			ParentRoomId:              entry.ParentRoomID,
			AlterEgoTaskId:            entry.AlterEgoTaskID,
			CreatedAt:                 entry.CreatedAt,
			SnoozedUntil:              entry.SnoozedUntil,
			Snoozed:                   entry.Snoozed,
			RoomMemberDecisionAllowed: entry.RoomMemberDecisionAllowed,
			CardKind:                  cardKind,
			CardTitle:                 truncateRunesStr(SanitizeAgentSensitiveText(card.Title), 300),
			CardStatus:                cardStatus,
			ExpiresAt:                 card.ExpiresAt,
		}
		if card.Requester != nil {
			item.RequesterName = sanitizedOptionalString(card.Requester.DisplayName, 120)
		}
		if card.DecisionOwner != nil {
			item.DeciderName = sanitizedOptionalString(card.DecisionOwner.DisplayName, 120)
		}
		decisions = append(decisions, item)
	}

	waitingItems := make([]teamhubagentapi.AgentNeedsYouInboxWorkItemEntry, 0, len(inbox.WaitingWorkItems))
	for _, entry := range inbox.WaitingWorkItems {
		pendingIDs := make([]string, len(entry.PendingDecisionIDs))
		copy(pendingIDs, entry.PendingDecisionIDs)
		var waitReason *string
		if entry.WorkItem.WaitReason != nil && strings.TrimSpace(*entry.WorkItem.WaitReason) != "" {
			clean := truncateRunesStr(SanitizeAgentSensitiveText(strings.TrimSpace(*entry.WorkItem.WaitReason)), 500)
			waitReason = &clean
		}
		var taskStatus *string
		if entry.WorkItem.TaskExecution != nil && strings.TrimSpace(entry.WorkItem.TaskExecution.Status) != "" {
			st := strings.TrimSpace(entry.WorkItem.TaskExecution.Status)
			taskStatus = &st
		}
		waitingItems = append(waitingItems, teamhubagentapi.AgentNeedsYouInboxWorkItemEntry{
			WorkItemId:         entry.WorkItem.ID,
			Number:             entry.WorkItem.Number,
			Kind:               entry.WorkItem.Kind,
			Title:              truncateRunesStr(SanitizeAgentSensitiveText(entry.WorkItem.Title), 240),
			State:              entry.WorkItem.State,
			Priority:           entry.WorkItem.Priority,
			OriginRoomId:       entry.WorkItem.OriginRoomID,
			OriginRoomName:     sanitizedOptionalStringPtr(entry.OriginRoomName, 240),
			WaitReason:         waitReason,
			TaskStatus:         taskStatus,
			NeedsApproval:      entry.NeedsApproval,
			PendingDecisionIds: pendingIDs,
			Snoozed:            entry.Snoozed,
			SnoozedUntil:       entry.WorkItem.SnoozedUntil,
			CreatedAt:          entry.WorkItem.CreatedAt,
			UpdatedAt:          entry.WorkItem.UpdatedAt,
		})
	}

	terminals := make([]teamhubagentapi.AgentNeedsYouInboxHerdrTerminalItem, 0, len(inbox.HerdrTerminals))
	for _, entry := range inbox.HerdrTerminals {
		terminals = append(terminals, teamhubagentapi.AgentNeedsYouInboxHerdrTerminalItem{
			Id:             entry.ID,
			ComputerId:     entry.ComputerID,
			ComputerName:   truncateRunesStr(SanitizeAgentSensitiveText(entry.ComputerName), 240),
			ComputerOnline: entry.ComputerOnline,
			Address:        truncateRunesStr(SanitizeAgentSensitiveText(entry.Address), 512),
			Machine:        sanitizedOptionalString(entry.Machine, 240),
			Turn:           entry.Turn,
			StatusMs:       entry.StatusMs,
			App:            sanitizedOptionalString(entry.App, 240),
			Name:           sanitizedOptionalString(entry.Name, 240),
			Cwd:            sanitizedOptionalString(entry.Cwd, 512),
			Title:          sanitizedOptionalString(entry.Title, 500),
			RoomId:         entry.RoomID,
			RoomName:       sanitizedOptionalStringPtr(entry.RoomName, 240),
			WorkItemId:     entry.WorkItemID,
			BlockKind:      sanitizedOptionalString(entry.BlockKind, 128),
			BlockReason:    sanitizedOptionalString(entry.BlockReason, 2000),
			Tail:           sanitizedOptionalString(entry.Tail, agentInboxMaxTerminalTailRunes),
			UpdatedAt:      entry.UpdatedAt,
			SnoozedUntil:   entry.SnoozedUntil,
			Snoozed:        entry.Snoozed,
		})
	}

	trackingItems := make([]teamhubagentapi.AgentNeedsYouInboxTrackingItem, 0, len(inbox.DueTrackingItems))
	for _, entry := range inbox.DueTrackingItems {
		trackingItems = append(trackingItems, teamhubagentapi.AgentNeedsYouInboxTrackingItem{
			Id:           entry.ID,
			Kind:         teamhubagentapi.AgentNeedsYouInboxTrackingItemKind(entry.Kind),
			Content:      truncateRunesStr(SanitizeAgentSensitiveText(entry.Content), 240),
			DueAt:        entry.DueAt,
			DueText:      sanitizedOptionalStringPtr(entry.DueText, 240),
			SourceRef:    truncateRunesStr(SanitizeAgentSensitiveText(entry.SourceRef), 2048),
			Overdue:      entry.Overdue,
			CreatedAt:    entry.CreatedAt,
			UpdatedAt:    entry.UpdatedAt,
			SnoozedUntil: entry.SnoozedUntil,
			Snoozed:      entry.Snoozed,
		})
	}

	return teamhubagentapi.AgentNeedsYouInboxResponse{
		GeneratedAt: inbox.GeneratedAt,
		Counts: teamhubagentapi.AgentNeedsYouInboxCounts{
			NeedsYou: inbox.Counts.NeedsYou,
			Waiting:  inbox.Counts.Waiting,
			Snoozed:  inbox.Counts.Snoozed,
		},
		Decisions:             decisions,
		WaitingWorkItems:      waitingItems,
		HerdrTerminals:        terminals,
		DueTrackingItems:      trackingItems,
		DecisionsReadOnlyNote: agentInboxDecisionsReadOnlyNote,
	}
}

func sanitizedOptionalString(raw string, maxRunes int) *string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	clean := truncateRunesStr(SanitizeAgentSensitiveText(trimmed), maxRunes)
	return &clean
}

func sanitizedOptionalStringPtr(raw *string, maxRunes int) *string {
	if raw == nil {
		return nil
	}
	return sanitizedOptionalString(*raw, maxRunes)
}

func truncateRunesStr(raw string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(raw)
	if len(runes) <= maxRunes {
		return raw
	}
	return string(runes[:maxRunes])
}
