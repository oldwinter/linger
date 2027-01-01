package app

import (
	"context"
	"encoding/base64"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const herdrCoreMaxImageBytes = 8 << 20 // 8 MiB independent image decode cap

var (
	herdrCoreImageNameRe = regexp.MustCompile(`^[0-9a-f]{32}\.(png|jpg|jpeg|webp|gif)$`)
	herdrCoreToolIDRe    = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
)

func (a *App) getHerdrCoreTerminalConversation(c *gin.Context) {
	var params httpapi.GetHerdrCoreTerminalConversationParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address query parameter is required")
		return
	}
	args := map[string]any{
		"address": strings.TrimSpace(params.Address),
	}
	if params.Before != nil {
		if *params.Before < 0 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "before must be >= 0")
			return
		}
		args["before"] = *params.Before
	}
	if params.Since != nil {
		if *params.Since < 0 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "since must be >= 0")
			return
		}
		args["since"] = *params.Since
	}
	limit := 60
	if params.Limit != nil {
		if *params.Limit < 1 || *params.Limit > 200 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "limit must be between 1 and 200")
			return
		}
		limit = *params.Limit
	}
	args["limit"] = limit

	result, ok := a.callOwnerHerdrCore(c, "conversation", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) getHerdrCoreTerminalSubagentConversation(c *gin.Context) {
	var params httpapi.GetHerdrCoreTerminalSubagentConversationParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Address) == "" || strings.TrimSpace(params.ToolId) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address and tool_id query parameters are required")
		return
	}
	toolID := strings.TrimSpace(params.ToolId)
	if !herdrCoreToolIDRe.MatchString(toolID) || strings.Contains(toolID, "..") {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "tool_id is invalid")
		return
	}
	args := map[string]any{
		"address": strings.TrimSpace(params.Address),
		"tool_id": toolID,
	}
	if params.Before != nil {
		if *params.Before < 0 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "before must be >= 0")
			return
		}
		args["before"] = *params.Before
	}
	limit := 60
	if params.Limit != nil {
		if *params.Limit < 1 || *params.Limit > 200 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "limit must be between 1 and 200")
			return
		}
		limit = *params.Limit
	}
	args["limit"] = limit

	result, ok := a.callOwnerHerdrCore(c, "conversation_subagent", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) streamHerdrCoreTerminalConversation(c *gin.Context) {
	var params httpapi.StreamHerdrCoreTerminalConversationParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address query parameter is required")
		return
	}
	var fromOffset int64
	if params.From != nil {
		if *params.From < 0 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "from must be >= 0")
			return
		}
		fromOffset = *params.From
	}
	tenant, owner, computer, ok := a.herdrCoreComputerOwner(c)
	if !ok {
		return
	}
	a.serveHerdrCoreStream(c, HerdrCoreAttachTokenClaims{
		V:            1,
		Conversation: true,
		FromOffset:   fromOffset,
		Observe:      true,
		Address:      strings.TrimSpace(params.Address),
		Cols:         1,
		Rows:         1,
		SessionID:    ids.New("hcc"),
		TenantID:     tenant,
		OwnerActorID: owner,
		ComputerID:   computer,
		Exp:          time.Now().Add(herdrCoreAttachTokenTTL).Unix(),
	})
}

func (a *App) forwardHerdrCoreConversationStream(ctx context.Context, c *gin.Context, conn *websocket.Conn, opts wsProxyOptions) {
	token, account := opts.sessionRevoked.Channels()
	checks, stopChecks := opts.sessionTicks()
	defer stopChecks()
	var timer *time.Timer
	var expiry <-chan time.Time
	if !opts.sessionExpiresAt.IsZero() {
		timer = time.NewTimer(time.Until(opts.sessionExpiresAt))
		defer timer.Stop()
		expiry = timer.C
	}
	writer, ok := a.newSSEWriter(c)
	if !ok {
		a.writeError(c, http.StatusServiceUnavailable, "HERDR_CORE_UNAVAILABLE", "Streaming is unavailable")
		return
	}
	defer writer.Close()
	frames := make(chan herdrCoreEventFrame)
	readCtx, stop := context.WithCancel(ctx)
	defer stop()
	conn.SetReadLimit(herdrCoreMaxWSFrameBytes)
	go func() {
		defer close(frames)
		for {
			var frame herdrCoreEventFrame
			_ = conn.SetReadDeadline(time.Now().Add(40 * time.Second))
			if err := conn.ReadJSON(&frame); err != nil {
				return
			}
			select {
			case frames <- frame:
			case <-readCtx.Done():
				return
			}
		}
	}()
	started := false
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-token:
			if !ok || ev.Kind == realtime.SessionRevokedKind {
				if opts.checkSession == nil || !opts.validateSession(ctx, timer) {
					return
				}
			}
		case ev, ok := <-account:
			if !ok || ev.Kind == realtime.SessionRevokedKind {
				if opts.checkSession == nil || !opts.validateSession(ctx, timer) {
					return
				}
			}
		case <-expiry:
			if opts.checkSession == nil || !opts.validateSession(ctx, timer) {
				return
			}
		case <-checks:
			if !opts.validateSession(ctx, timer) {
				return
			}
		case frame, open := <-frames:
			if !started {
				if !open || !isHerdrCoreConversationEventType(frame.Type) {
					switch frame.Code {
					case "INVALID_ARGUMENTS", "UNSUPPORTED", "HERDR_CORE_UNSUPPORTED":
						a.writeError(c, http.StatusNotImplemented, "HERDR_CORE_UNSUPPORTED", "Computer does not support conversation streaming")
					default:
						a.writeError(c, http.StatusServiceUnavailable, "HERDR_CORE_UNAVAILABLE", "Conversation stream unavailable")
					}
					return
				}
				c.Header("Content-Type", "text/event-stream")
				c.Header("Cache-Control", "no-store, no-transform")
				c.Header("X-Accel-Buffering", "no")
				started = true
			}
			if !open || !isHerdrCoreConversationEventType(frame.Type) {
				return
			}
			data := frame.Data
			if len(data) == 0 {
				data = []byte("{}")
			}
			if !writer.writeEvent(frame.Type, "", data) {
				return
			}
		}
	}
}

func isHerdrCoreConversationEventType(typ string) bool {
	switch typ {
	case "items", "todos", "queued", "settings", "subagents", "session_changed", "tick":
		return true
	default:
		return false
	}
}

func (a *App) getHerdrCoreImage(c *gin.Context) {
	name := strings.TrimSpace(c.Param("name"))
	if !herdrCoreImageNameRe.MatchString(name) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Image name must match ^[0-9a-f]{32}\\.(png|jpg|jpeg|webp|gif)$")
		return
	}
	result, ok := a.callOwnerHerdrCore(c, "image", map[string]any{"name": name}, 0)
	if !ok {
		return
	}
	mime, _ := result["mime"].(string)
	b64, _ := result["data_base64"].(string)
	if !isAllowedHerdrCoreImageMIME(mime) || b64 == "" {
		a.writeError(c, http.StatusBadGateway, "HERDR_CORE_ERROR", "Computer returned invalid image payload")
		return
	}
	if herdrCoreBase64ExceedsMaxImage(b64) {
		a.writeError(c, http.StatusBadGateway, "HERDR_CORE_ERROR", "Computer returned oversized image payload")
		return
	}
	decoded, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(decoded) == 0 {
		a.writeError(c, http.StatusBadGateway, "HERDR_CORE_ERROR", "Computer returned malformed image data")
		return
	}
	if len(decoded) > herdrCoreMaxImageBytes {
		a.writeError(c, http.StatusBadGateway, "HERDR_CORE_ERROR", "Computer returned oversized image payload")
		return
	}
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Cache-Control", "private, max-age=3600")
	c.Data(http.StatusOK, mime, decoded)
}

func herdrCoreBase64ExceedsMaxImage(raw string) bool {
	if len(raw) > base64.StdEncoding.EncodedLen(herdrCoreMaxImageBytes) {
		return true
	}
	decodedLen := base64.StdEncoding.DecodedLen(len(raw))
	if strings.HasSuffix(raw, "==") {
		decodedLen -= 2
	} else if strings.HasSuffix(raw, "=") {
		decodedLen--
	}
	return decodedLen > herdrCoreMaxImageBytes
}

func isAllowedHerdrCoreImageMIME(mime string) bool {
	switch mime {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
		return true
	default:
		return false
	}
}
