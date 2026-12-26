// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package app

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) listLibraryGalleryImages(c *gin.Context) {
	params := contractParams[httpapi.ListLibraryGalleryImagesParams](c)
	limit := document.DefaultGalleryPageLimit
	if params.Limit != nil {
		limit = *params.Limit
	}
	cursor := ""
	if params.Cursor != nil {
		cursor = *params.Cursor
	}
	origin := document.GalleryOriginAll
	if params.Origin != nil {
		origin = document.GalleryOriginFilter(*params.Origin)
	}
	roomID := ""
	if params.RoomId != nil {
		roomID = *params.RoomId
	}
	query := ""
	if params.Q != nil {
		query = *params.Q
	}
	hiddenOnly := false
	if params.HiddenOnly != nil {
		hiddenOnly = *params.HiddenOnly
	}
	page, err := a.documents.ListGallery(c.Request.Context(), document.ListGalleryInput{
		AccountID:  currentPrincipal(c).Session.AccountID,
		TenantID:   c.Param("tenantId"),
		Origin:     origin,
		RoomID:     roomID,
		Query:      query,
		HiddenOnly: hiddenOnly,
		Cursor:     cursor,
		Limit:      limit,
	})
	if a.writeUnifiedDocumentError(c, "list Library Gallery images", err) {
		return
	}
	items := make([]httpapi.LibraryGalleryItem, 0, len(page.Items))
	for _, item := range page.Items {
		var parentRoomID *httpapi.Id
		if item.ParentRoomID != "" {
			parentID := item.ParentRoomID
			parentRoomID = &parentID
		}
		items = append(items, httpapi.LibraryGalleryItem{
			DocumentVersionId: item.DocumentVersionID,
			DocumentId:        item.DocumentID,
			MessageId:         item.MessageID,
			RoomId:            item.RoomID,
			RoomName:          item.RoomName,
			ParentRoomId:      parentRoomID,
			Filename:          item.Filename,
			MediaType:         item.MediaType,
			SizeBytes:         item.SizeBytes,
			Sha256:            item.SHA256,
			ImageWidth:        item.ImageWidth,
			ImageHeight:       item.ImageHeight,
			Origin:            httpapi.LibraryGalleryItemOrigin(item.Origin),
			Author:            unifiedDocumentActorModel(item.Author),
			CreatedAt:         item.CreatedAt,
		})
	}
	rooms := make([]httpapi.LibraryGalleryRoomSummary, 0, len(page.Rooms))
	for _, room := range page.Rooms {
		rooms = append(rooms, httpapi.LibraryGalleryRoomSummary{
			Id:         room.ID,
			Name:       room.Name,
			ImageCount: room.ImageCount,
		})
	}
	hiddenCount := page.HiddenCount
	c.JSON(http.StatusOK, httpapi.LibraryGalleryPage{
		Items:       items,
		TotalCount:  page.TotalCount,
		HiddenCount: &hiddenCount,
		Rooms:       rooms,
		Page:        documentPageMeta(page.NextCursor, page.HasMore),
	})
}

func (a *App) hideLibraryGalleryImage(c *gin.Context) {
	err := a.documents.HideGalleryItem(c.Request.Context(), document.HideGalleryItemInput{
		AccountID:         currentPrincipal(c).Session.AccountID,
		TenantID:          c.Param("tenantId"),
		DocumentVersionID: c.Param("documentVersionId"),
	})
	if a.writeUnifiedDocumentError(c, "hide Library Gallery image", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) restoreLibraryGalleryImage(c *gin.Context) {
	result, err := a.documents.RestoreGalleryItem(c.Request.Context(), document.RestoreGalleryItemInput{
		AccountID:         currentPrincipal(c).Session.AccountID,
		TenantID:          c.Param("tenantId"),
		DocumentVersionID: c.Param("documentVersionId"),
	})
	if a.writeUnifiedDocumentError(c, "restore Library Gallery image", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.LibraryGalleryRestoreResult{
		DocumentVersionId: result.DocumentVersionID,
		Restored:          result.Restored,
	})
}

func (a *App) restoreAllLibraryGalleryImages(c *gin.Context) {
	result, err := a.documents.RestoreAllGallery(c.Request.Context(), document.RestoreAllGalleryInput{
		AccountID: currentPrincipal(c).Session.AccountID,
		TenantID:  c.Param("tenantId"),
	})
	if a.writeUnifiedDocumentError(c, "restore all Library Gallery images", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.LibraryGalleryRestoreAllResult{
		RestoredCount: result.RestoredCount,
	})
}

func (a *App) clearLibraryGalleryImages(c *gin.Context) {
	var (
		origin = document.GalleryOriginAll
		roomID string
	)
	if c.Request.Body != nil {
		bodyBytes, err := io.ReadAll(io.LimitReader(c.Request.Body, (1<<16)+1))
		if err != nil || len(bodyBytes) > 1<<16 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Gallery clear input is invalid")
			return
		}
		if len(bytes.TrimSpace(bodyBytes)) > 0 {
			var raw map[string]json.RawMessage
			decoder := json.NewDecoder(bytes.NewReader(bodyBytes))
			if err := decoder.Decode(&raw); err != nil || raw == nil {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Gallery clear input is invalid")
				return
			}
			var trailing any
			if err := decoder.Decode(&trailing); err != io.EOF {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Gallery clear input is invalid")
				return
			}
			for key := range raw {
				if key != "origin" && key != "room_id" {
					a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Gallery clear input contains an unknown field")
					return
				}
			}
			if rawOrigin, hasOrigin := raw["origin"]; hasOrigin {
				if bytes.Equal(bytes.TrimSpace(rawOrigin), []byte("null")) {
					a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Gallery clear input is invalid")
					return
				}
				var parsedOrigin string
				if err := json.Unmarshal(rawOrigin, &parsedOrigin); err != nil {
					a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Gallery clear input is invalid")
					return
				}
				origin = document.GalleryOriginFilter(parsedOrigin)
			}
			if rawRoomID, hasRoomID := raw["room_id"]; hasRoomID {
				if bytes.Equal(bytes.TrimSpace(rawRoomID), []byte("null")) {
					a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Gallery clear input is invalid")
					return
				}
				if err := json.Unmarshal(rawRoomID, &roomID); err != nil || roomID == "" {
					a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Gallery clear input is invalid")
					return
				}
			}
		}
	}

	result, err := a.documents.ClearGallery(c.Request.Context(), document.ClearGalleryInput{
		AccountID: currentPrincipal(c).Session.AccountID,
		TenantID:  c.Param("tenantId"),
		Origin:    origin,
		RoomID:    roomID,
	})
	if a.writeUnifiedDocumentError(c, "clear Library Gallery images", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.LibraryGalleryClearResult{
		HiddenCount: result.HiddenCount,
	})
}
