package app

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func (a *App) listRoomEvents(c *gin.Context) {
	after, limit, ok := parseEventPage(c)
	if !ok {
		a.writeError(c, http.StatusBadRequest, "INVALID_PAGE", "invalid event pagination parameters")
		return
	}
	page, err := a.collaboration.ListRoomEvents(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("roomId"), after, limit)
	if a.notFoundOrError(c, "get event watermark", err) {
		return
	}
	c.JSON(http.StatusOK, page)
}

func (a *App) activeStreamSession(ctx context.Context, digest []byte) (store.GetActiveSessionRow, error) {
	var (
		session      store.GetActiveSessionRow
		err          error
		persistClamp bool
	)
	if a.streamSessionChecker != nil {
		session, err = a.streamSessionChecker(ctx, digest)
	} else {
		persistClamp = true
		session, err = a.sessions.Active(ctx, digest)
	}
	if err != nil {
		return store.GetActiveSessionRow{}, err
	}
	session, alive, err := a.enforceEnterpriseSessionLifetime(ctx, digest, session, persistClamp)
	if err != nil {
		return store.GetActiveSessionRow{}, err
	}
	if !alive {
		return store.GetActiveSessionRow{}, pgx.ErrNoRows
	}
	return session, nil
}

func (a *App) ensureStreamSession(c *gin.Context, writer *sseWriter, digest []byte) bool {
	code, err := a.streamSessionInvalidationCode(c.Request.Context(), digest)
	if err != nil {
		// A client that hangs up or shuts down during the lookup surfaces here
		// too; that is a normal disconnect, not an operational failure worth a line.
		if c.Request.Context().Err() == nil && (a.streamsDone == nil || a.streamsDone.Err() == nil) {
			a.logger.Error("stream_session.lookup_failed", "error", err)
		}
		return false
	}
	if code == "" {
		return true
	}
	writeSessionInvalidated(writer, code)
	return false
}

// A renewal can outlive the deadline captured when this connection opened, and
// a tightened enterprise policy can pull the deadline closer.
func (a *App) resetStreamSessionExpiry(c *gin.Context, writer *sseWriter, digest []byte, timer *time.Timer) bool {
	session, code, err := a.validateStreamSession(c.Request.Context(), digest)
	if err != nil {
		if c.Request.Context().Err() == nil && (a.streamsDone == nil || a.streamsDone.Err() == nil) {
			a.logger.Error("stream_session.lookup_failed", "error", err)
		}
		return false
	}
	if code != "" {
		writeSessionInvalidated(writer, code)
		return false
	}
	if session.ExpiresAt.Valid {
		timer.Reset(max(time.Millisecond, time.Until(session.ExpiresAt.Time)))
	}
	return true
}

func writeSessionInvalidated(writer *sseWriter, code string) {
	_ = writer.writeEvent("session.expired", "", map[string]string{
		"code":    code,
		"message": "session expired",
	})
}

func parseAfter(c *gin.Context) (int64, bool) {
	raw := c.DefaultQuery("after", "0")
	value, err := strconv.ParseInt(raw, 10, 64)
	return value, err == nil && value >= 0
}

func parseEventPage(c *gin.Context) (int64, int32, bool) {
	after, ok := parseAfter(c)
	if !ok {
		return 0, 0, false
	}
	limit := int32(50)
	if raw := c.Query("limit"); raw != "" {
		value, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || value < 1 || value > 200 {
			return 0, 0, false
		}
		limit = int32(value)
	}
	return after, limit, true
}
