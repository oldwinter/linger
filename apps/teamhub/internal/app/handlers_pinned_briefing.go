package app

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func fromPublicBriefing(b *httpapi.CommuteBriefing) *pinnedwidget.Briefing {
	if b == nil {
		return nil
	}
	return &pinnedwidget.Briefing{Days: b.Days, Seconds: b.Seconds, RoomIDs: b.RoomIds}
}

func briefingOutline(lines []string) httpapi.PinnedBriefingResponse {
	outline := make([]string, 0, len(lines))
	for _, line := range lines {
		// Aim for one short spoken chapter per slot, in either supported script.
		limit := 190
		for _, r := range line {
			if unicode.Is(unicode.Han, r) {
				limit = 60
				break
			}
		}
		if text := sanitizeBriefingText(line, limit); text != "" {
			outline = append(outline, text)
		}
	}
	raw, _ := json.Marshal(outline)
	return httpapi.PinnedBriefingResponse{Outline: outline, OutlineId: fmt.Sprintf("%x", sha256.Sum256(raw))}
}

func (a *App) renderPinnedBriefing(c *gin.Context) {
	setPinnedWidgetSecurityHeaders(c)
	tenant, owner, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	var req httpapi.PinnedBriefingRequest
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8192), &req, "invalid briefing") != nil || req.ExpectedUpdatedAt.IsZero() || (req.AudioIndex != nil && (req.Preview != nil || req.OutlineId == nil || *req.AudioIndex < 0)) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid briefing settings or confirmation")
		return
	}
	ctx := c.Request.Context()
	load := func() (httpapi.PinnedBriefingResponse, bool) {
		lines, err := a.pinnedWidgets.Outline(ctx, tenant, owner, c.Param("widgetId"), req.ExpectedUpdatedAt, fromPublicBriefing(req.Preview))
		if a.writePinnedWidgetError(c, "read pinned briefing", err) {
			return httpapi.PinnedBriefingResponse{}, false
		}
		result := briefingOutline(lines)
		if req.OutlineId != nil && *req.OutlineId != result.OutlineId {
			a.writePinnedWidgetError(c, "check outline", pinnedwidget.ErrConflict)
			return httpapi.PinnedBriefingResponse{}, false
		}
		return result, true
	}
	result, ok := load()
	if !ok {
		return
	}
	if req.AudioIndex != nil {
		if *req.AudioIndex >= len(result.Outline) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Chapter not in outline")
			return
		}
		if !a.requireLocalAiLabHostOwner(c) {
			return
		}
		// Bot FM speaks one bounded excerpt without writing the general-purpose
		// latest-briefing cache, which would outlive Room access.
		payload, err := a.fetchNodeServicesJSON(ctx, http.MethodPost, "/v1/voice-companion/dj/speak", map[string]any{
			"event_kind": "briefing_excerpt", "summary": result.Outline[*req.AudioIndex],
		}, 65*time.Second)
		audio, _ := payload["audio_base64"].(string)
		if err != nil || audio == "" || payload["content_type"] != "audio/wav" {
			a.writeError(c, http.StatusServiceUnavailable, "LOCAL_TTS_UNAVAILABLE", "Local speech is unavailable")
			return
		}
		if _, ok := load(); !ok {
			return
		}
		result.AudioBase64 = &audio
	}
	c.JSON(http.StatusOK, result)
}
