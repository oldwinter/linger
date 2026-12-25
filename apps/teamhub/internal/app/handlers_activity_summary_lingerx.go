package app

import (
	"context"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/activitysummary"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxActivitySummaryBatchBodyBytes = 256 << 10
	maxActivitySummaryEntriesPerItem = 40
)

type activitySummaryRoomAuthorizer interface {
	AuthorizedRoom(ctx context.Context, accountID, roomID string) (store.Room, error)
}

func (a *App) batchActivityGroupSummaries(c *gin.Context) {
	a.serveBatchActivityGroupSummaries(c, a.collaboration, a.activitySummaries)
}

func (a *App) serveBatchActivityGroupSummaries(
	c *gin.Context,
	rooms activitySummaryRoomAuthorizer,
	svc activitySummaryService,
) {
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")

	principal := currentPrincipal(c)
	roomID := strings.TrimSpace(c.Param("roomId"))
	if roomID == "" || rooms == nil {
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
		return
	}
	room, err := rooms.AuthorizedRoom(c.Request.Context(), principal.Session.AccountID, roomID)
	if a.notFoundOrError(c, "authorize Room for activity group summaries", err) {
		return
	}
	ownerActorID, ok := a.spaceHuman(c, room.TenantID)
	if !ok {
		return
	}

	var req httpapi.ActivityGroupSummaryBatchRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxActivitySummaryBatchBodyBytes), &req, "expected one activity summary batch request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid activity group summary batch request")
		return
	}
	if len(req.Items) > activitysummary.MaxRequestItems {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "At most 100 activity groups are allowed per batch")
		return
	}

	items := make([]activitysummary.BatchItem, 0, len(req.Items))
	for _, item := range req.Items {
		segKey := strings.TrimSpace(item.SegmentKey)
		if segKey == "" || len(segKey) > 96 || len(item.Entries) == 0 || len(item.Entries) > maxActivitySummaryEntriesPerItem {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid activity group summary item")
			return
		}
		entries := make([]activitysummary.Entry, 0, len(item.Entries))
		for _, e := range item.Entries {
			entryID := strings.TrimSpace(e.Id)
			if entryID == "" || len(entryID) > 128 || !validActivitySummaryEntryKind(e.Kind) {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid activity group summary entry")
				return
			}
			entries = append(entries, activitysummary.Entry{
				ID:      entryID,
				Kind:    string(e.Kind),
				Actor:   stringValue(e.Actor),
				Action:  stringValue(e.Action),
				Subject: stringValue(e.Subject),
				Status:  stringValue(e.Status),
				Target:  stringValue(e.Target),
			})
		}
		items = append(items, activitysummary.BatchItem{
			SegmentKey:     segKey,
			EntrySignature: stringValue(item.EntrySignature),
			Entries:        entries,
		})
	}

	if svc == nil {
		c.JSON(http.StatusOK, httpapi.ActivityGroupSummaryBatchResponse{
			Summaries: map[string]httpapi.ActivityGroupSummaryValue{},
			Pending:   []string{},
		})
		return
	}

	readOnly := req.ReadOnly != nil && *req.ReadOnly
	out, err := svc.Batch(c.Request.Context(), activitysummary.BatchInput{
		TenantID:     room.TenantID,
		RoomID:       room.ID,
		OwnerActorID: ownerActorID,
		ReadOnly:     readOnly,
		Items:        items,
	})
	if err != nil {
		a.internalError(c, "batch activity group summaries", err)
		return
	}

	summaries := make(map[string]httpapi.ActivityGroupSummaryValue, len(out.Summaries))
	for k, v := range out.Summaries {
		val := httpapi.ActivityGroupSummaryValue{
			Zh: v.Zh,
			En: v.En,
		}
		if v.Model != "" {
			model := v.Model
			val.Model = &model
		}
		summaries[k] = val
	}
	pending := out.Pending
	if pending == nil {
		pending = []string{}
	}
	c.JSON(http.StatusOK, httpapi.ActivityGroupSummaryBatchResponse{
		Summaries: summaries,
		Pending:   pending,
	})
}

func validActivitySummaryEntryKind(kind httpapi.ActivityGroupSummaryEntryKind) bool {
	switch kind {
	case httpapi.ActivityGroupSummaryEntryKindAgentComm,
		httpapi.ActivityGroupSummaryEntryKindAgentDispatch,
		httpapi.ActivityGroupSummaryEntryKindAgentProgress,
		httpapi.ActivityGroupSummaryEntryKindRoomNotice,
		httpapi.ActivityGroupSummaryEntryKindSettledCard,
		httpapi.ActivityGroupSummaryEntryKindBackgroundTask,
		httpapi.ActivityGroupSummaryEntryKindWorkItem,
		httpapi.ActivityGroupSummaryEntryKindMemoryUpdate:
		return true
	default:
		return false
	}
}
