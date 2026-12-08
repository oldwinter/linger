package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/juryverdict"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type juryVerdictMessageCreator func(
	ctx context.Context,
	accountID, roomID string,
	request httpapi.MessageCreateRequest,
	content collaboration.MessageContent,
	key string,
) (idempotency.Result, error)

var createJuryVerdictMessage = func(a *App) juryVerdictMessageCreator {
	if a.collaboration == nil {
		return nil
	}
	return a.collaboration.CreateMessage
}

func (a *App) getLocalArenaGuard(c *gin.Context) {
	if !a.requireLocalAiLabHostOwner(c) {
		return
	}
	a.proxyNodeServicesPath(c, "/v0/local-arena", "/internal/v1/local-arena", localAiControlTimeout)
}

func (a *App) postRoomJuryVerdict(c *gin.Context) {
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var req httpapi.PostRoomJuryVerdictRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, juryverdict.MaxRequestBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Jury verdict payload exceeds maximum size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Jury verdict request body is invalid")
		return
	}
	format := httpapi.HtmlCard
	if req.Format != nil {
		switch *req.Format {
		case httpapi.HtmlCard, httpapi.TextSummary:
			format = *req.Format
		default:
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "format must be html_card or text_summary")
			return
		}
	}
	card, err := juryverdict.Validate(req.VerdictCard)
	if err != nil {
		if errors.Is(err, juryverdict.ErrSensitiveVerdict) {
			a.writeError(c, http.StatusUnprocessableEntity, "SENSITIVE_VERDICT_BLOCKED", "Verdict payload contains potential secrets and was blocked")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	plainSummary := juryverdict.RenderPlainSummary(card)
	renderedHTML := ""
	fragmentStub := ""
	if format == httpapi.HtmlCard {
		renderedHTML, err = juryverdict.RenderCollapsedHTMLCard(card)
		if err != nil {
			a.internalError(c, "render jury verdict card", err)
			return
		}
		fragmentStub = "\n[Jury Verdict Card: " + card.DebateId + "]"
	}
	msgReq, content, err := collaboration.NewServerHTMLCardMessageContent(plainSummary, fragmentStub, renderedHTML)
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Failed to construct jury verdict message")
		return
	}
	creator := createJuryVerdictMessage(a)
	if creator == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Collaboration service is unavailable")
		return
	}
	result, err := creator(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("roomId"), msgReq, content, "jury_verdict:"+key)
	switch {
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeError(c, http.StatusForbidden, "ROOM_LEFT", "Rejoin this Room before sending messages.")
		return
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "room was not found")
		return
	case errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "idempotency key was used with different input")
		return
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive):
		a.writeError(c, http.StatusConflict, "DIRECT_ROOM_PEER_INACTIVE", "the Direct Room Agent is unavailable")
		return
	case err != nil:
		a.internalError(c, "commit jury verdict message", err)
		return
	}
	var committed httpapi.Message
	if err := json.Unmarshal(result.Body, &committed); err != nil {
		a.internalError(c, "decode committed jury verdict message", err)
		return
	}
	if result.Replay {
		c.Header("Idempotent-Replay", "true")
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	status := result.Status
	if status == 0 {
		status = http.StatusCreated
	}
	c.JSON(status, httpapi.PostRoomJuryVerdictResponse{
		Message:     committed,
		VerdictCard: card,
		Format:      format,
	})
}
