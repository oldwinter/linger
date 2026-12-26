package app

import (
	"context"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/activitysummary"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxActivitySummaryBatchBodyBytes = 256 << 10
	maxActivitySummaryEntriesPerItem = 40
	// OpenAPI maxLength constraints (Unicode code points) from
	// contracts/openapi/components/activity-group-summary.yaml.
	maxActivitySummarySegmentKeyLen = 96
	maxActivitySummarySignatureLen  = 96
	maxActivitySummaryEntryIDLen    = 128
	maxActivitySummaryActorLen      = 80
	maxActivitySummaryActionLen     = 120
	maxActivitySummarySubjectLen    = 220
	maxActivitySummaryStatusLen     = 48
	maxActivitySummaryTargetLen     = 120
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
		rawSegKey := item.SegmentKey
		rawSig := stringValue(item.EntrySignature)
		segKey := strings.TrimSpace(rawSegKey)
		if !validActivitySummaryTextLength(rawSegKey, maxActivitySummarySegmentKeyLen) ||
			segKey == "" ||
			hasControlRune(segKey) ||
			!validActivitySummaryTextLength(rawSig, maxActivitySummarySignatureLen) ||
			hasControlRune(rawSig) ||
			len(item.Entries) == 0 ||
			len(item.Entries) > maxActivitySummaryEntriesPerItem {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid activity group summary item")
			return
		}
		entries := make([]activitysummary.Entry, 0, len(item.Entries))
		for _, e := range item.Entries {
			rawID := e.Id
			entryID := strings.TrimSpace(rawID)
			actor := stringValue(e.Actor)
			action := stringValue(e.Action)
			subject := stringValue(e.Subject)
			status := stringValue(e.Status)
			target := stringValue(e.Target)
			if !validActivitySummaryTextLength(rawID, maxActivitySummaryEntryIDLen) ||
				entryID == "" ||
				!validActivitySummaryEntryKind(e.Kind) ||
				!validActivitySummaryTextLength(actor, maxActivitySummaryActorLen) ||
				!validActivitySummaryTextLength(action, maxActivitySummaryActionLen) ||
				!validActivitySummaryTextLength(subject, maxActivitySummarySubjectLen) ||
				!validActivitySummaryTextLength(status, maxActivitySummaryStatusLen) ||
				!validActivitySummaryTextLength(target, maxActivitySummaryTargetLen) {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid activity group summary entry")
				return
			}
			sanitized := activitysummary.SanitizeEntry(activitysummary.Entry{
				ID:      entryID,
				Kind:    string(e.Kind),
				Actor:   actor,
				Action:  action,
				Subject: subject,
				Status:  status,
				Target:  target,
			})
			if sanitized.ID == "" || sanitized.Kind == "" {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid activity group summary entry")
				return
			}
			entries = append(entries, sanitized)
		}
		items = append(items, activitysummary.BatchItem{
			SegmentKey:     segKey,
			EntrySignature: strings.TrimSpace(rawSig),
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

func validActivitySummaryTextLength(raw string, maxRunes int) bool {
	if !utf8.ValidString(raw) {
		return false
	}
	return utf8.RuneCountInString(raw) <= maxRunes
}

func hasControlRune(raw string) bool {
	for _, r := range raw {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf) {
			return true
		}
	}
	return false
}
