// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package document

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// DefaultGalleryPageLimit is the default number of images returned per page.
	DefaultGalleryPageLimit = 30
	// MaxGalleryPageLimit caps page size on gallery queries.
	MaxGalleryPageLimit = 100
	// MaxGalleryQueryRunes caps search query length.
	MaxGalleryQueryRunes = 200
)

// GalleryOriginFilter restricts gallery queries by image origin.
type GalleryOriginFilter string

// Supported GalleryOriginFilter values.
const (
	GalleryOriginAll       GalleryOriginFilter = "all"
	GalleryOriginGenerated GalleryOriginFilter = "generated"
	GalleryOriginUploaded  GalleryOriginFilter = "uploaded"
)

// GalleryItemOrigin classifies whether an image originated from an Agent or a Human upload.
type GalleryItemOrigin string

// Supported GalleryItemOrigin values.
const (
	GalleryItemOriginGenerated GalleryItemOrigin = "generated"
	GalleryItemOriginUploaded  GalleryItemOrigin = "uploaded"
)

// GalleryRoomSummary describes a source Room with visible gallery images.
type GalleryRoomSummary struct {
	ID         string
	Name       string
	ImageCount int
}

// GalleryItem represents one deduplicated raster image attachment visible in a Tenant's gallery.
type GalleryItem struct {
	DocumentVersionID string
	DocumentID        string
	MessageID         string
	RoomID            string
	RoomName          string
	ParentRoomID      string
	Filename          string
	MediaType         string
	SizeBytes         int64
	SHA256            string
	ImageWidth        *int
	ImageHeight       *int
	Origin            GalleryItemOrigin
	Author            Actor
	CreatedAt         time.Time
}

// ListGalleryInput specifies filtering and cursor pagination for the Library Image Gallery.
type ListGalleryInput struct {
	AccountID  string
	TenantID   string
	Origin     GalleryOriginFilter
	RoomID     string
	Query      string
	HiddenOnly bool
	Cursor     string
	Limit      int
}

// GalleryPage holds a cursor-paginated slice of gallery images, total count, hidden count, and available source Rooms.
type GalleryPage struct {
	Items       []GalleryItem
	TotalCount  int
	HiddenCount int
	Rooms       []GalleryRoomSummary
	NextCursor  string
	HasMore     bool
}

// HideGalleryItemInput identifies one image version to soft-hide from the caller's gallery.
type HideGalleryItemInput struct {
	AccountID         string
	TenantID          string
	DocumentVersionID string
}

// RestoreGalleryItemInput identifies one soft-hidden image version to restore to the caller's gallery.
type RestoreGalleryItemInput struct {
	AccountID         string
	TenantID          string
	DocumentVersionID string
}

// RestoreGalleryItemResult reports whether one gallery image version was unhidden.
type RestoreGalleryItemResult struct {
	DocumentVersionID string
	Restored          bool
}

// RestoreAllGalleryInput identifies the caller and Tenant for restoring all soft-hidden gallery images.
type RestoreAllGalleryInput struct {
	AccountID string
	TenantID  string
}

// RestoreAllGalleryResult reports how many currently accessible gallery images were restored.
type RestoreAllGalleryResult struct {
	RestoredCount int
}

// ClearGalleryInput specifies optional scope filters when clearing visible gallery items.
type ClearGalleryInput struct {
	AccountID string
	TenantID  string
	Origin    GalleryOriginFilter
	RoomID    string
}

// ClearGalleryResult reports how many gallery items were newly soft-hidden.
type ClearGalleryResult struct {
	HiddenCount int
}

func normalizeGalleryOriginFilter(value GalleryOriginFilter) (GalleryOriginFilter, bool) {
	switch value {
	case "", GalleryOriginAll:
		return GalleryOriginAll, true
	case GalleryOriginGenerated:
		return GalleryOriginGenerated, true
	case GalleryOriginUploaded:
		return GalleryOriginUploaded, true
	default:
		return "", false
	}
}

func normalizeGallerySearchPattern(raw string) (trimmed string, pattern string, ok bool) {
	if strings.ContainsRune(raw, '\x00') {
		return "", "", false
	}
	trimmed = strings.TrimSpace(raw)
	if utf8.RuneCountInString(trimmed) > MaxGalleryQueryRunes {
		return "", "", false
	}
	if trimmed == "" {
		return "", "", true
	}
	var b strings.Builder
	b.Grow(len(trimmed) + 4)
	b.WriteByte('%')
	for _, r := range trimmed {
		switch r {
		case '\\', '%', '_':
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	b.WriteByte('%')
	return trimmed, b.String(), true
}

func galleryFilterKey(tenantID string, origin GalleryOriginFilter, roomID, query string, hiddenOnly *bool) (string, error) {
	payload := struct {
		TenantID   string              `json:"tenant_id"`
		Origin     GalleryOriginFilter `json:"origin"`
		RoomID     string              `json:"room_id"`
		Query      string              `json:"query"`
		HiddenOnly *bool               `json:"hidden_only,omitempty"`
	}{
		TenantID:   tenantID,
		Origin:     origin,
		RoomID:     roomID,
		Query:      query,
		HiddenOnly: hiddenOnly,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("encode gallery filter: %w", err)
	}
	return string(encoded), nil
}

func galleryPageCursor(input ListGalleryInput, origin GalleryOriginFilter, query string) (string, *cursorState, error) {
	// Keep visible-page cursors readable by servers predating hidden_only.
	var mode *bool
	if input.HiddenOnly {
		mode = &input.HiddenOnly
	}
	key, err := galleryFilterKey(input.TenantID, origin, input.RoomID, query, mode)
	if err != nil {
		return "", nil, err
	}
	cursor, err := decodeCursor(input.Cursor, "gallery", input.AccountID, key)
	if !input.HiddenOnly && errors.Is(err, ErrInvalidInput) {
		// The first restore-capable servers wrote an explicit false instead.
		explicit, keyErr := galleryFilterKey(input.TenantID, origin, input.RoomID, query, &input.HiddenOnly)
		if keyErr != nil {
			return "", nil, keyErr
		}
		cursor, err = decodeCursor(input.Cursor, "gallery", input.AccountID, explicit)
	}
	return key, cursor, err
}

// ListGallery returns cross-conversation raster images accessible to the caller
// in the given Tenant, filtered by soft-hide state and excluding SVGs.
func (s *Service) ListGallery(ctx context.Context, input ListGalleryInput) (GalleryPage, error) {
	origin, ok := normalizeGalleryOriginFilter(input.Origin)
	if !ok || s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) ||
		(input.RoomID != "" && !validOpaqueID(input.RoomID)) ||
		strings.ContainsRune(input.Cursor, '\x00') ||
		input.Limit < 1 || input.Limit > MaxGalleryPageLimit {
		return GalleryPage{}, ErrInvalidInput
	}
	trimmedQuery, searchPattern, ok := normalizeGallerySearchPattern(input.Query)
	if !ok {
		return GalleryPage{}, ErrInvalidInput
	}
	filterKey, cursor, err := galleryPageCursor(input, origin, trimmedQuery)
	if err != nil {
		return GalleryPage{}, err
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return GalleryPage{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return GalleryPage{}, ErrNotFound
	}
	if err != nil {
		return GalleryPage{}, err
	}

	includeRooms := input.RoomID == "" && searchPattern == ""
	listParams := store.ListLibraryGalleryImagesParams{
		PageLimit:     int32(input.Limit + 1),
		ActorID:       actorID,
		AccountID:     input.AccountID,
		TenantID:      input.TenantID,
		HiddenOnly:    input.HiddenOnly,
		RoomIDFilter:  input.RoomID,
		OriginFilter:  string(origin),
		SearchPattern: searchPattern,
		IncludeRooms:  includeRooms,
	}
	if cursor != nil {
		listParams.HasCursor = true
		listParams.CursorCreatedAt = pgtype.Timestamptz{Time: cursor.Updated, Valid: true}
		listParams.CursorVersionID = cursor.ID
	}

	rows, err := q.ListLibraryGalleryImages(ctx, listParams)
	if err != nil {
		return GalleryPage{}, err
	}

	var totalCount int64
	var roomRows []store.ListLibraryGalleryRoomsRow
	if len(rows) > 0 {
		totalCount = rows[0].TotalCount
		if includeRooms {
			if err := json.Unmarshal(rows[0].RoomsJson, &roomRows); err != nil {
				return GalleryPage{}, fmt.Errorf("decode gallery rooms: %w", err)
			}
		}
	} else if cursor != nil {
		totalCount, err = q.CountLibraryGalleryImages(ctx, store.CountLibraryGalleryImagesParams{
			ActorID:       actorID,
			AccountID:     input.AccountID,
			TenantID:      input.TenantID,
			HiddenOnly:    input.HiddenOnly,
			RoomIDFilter:  input.RoomID,
			OriginFilter:  string(origin),
			SearchPattern: searchPattern,
		})
		if err != nil {
			return GalleryPage{}, err
		}
	}

	if !includeRooms || (len(rows) == 0 && cursor != nil) {
		roomRows, err = q.ListLibraryGalleryRooms(ctx, store.ListLibraryGalleryRoomsParams{
			ActorID:      actorID,
			AccountID:    input.AccountID,
			TenantID:     input.TenantID,
			HiddenOnly:   input.HiddenOnly,
			OriginFilter: string(origin),
		})
		if err != nil {
			return GalleryPage{}, err
		}
	}

	var hiddenCount int64
	if input.HiddenOnly && origin == GalleryOriginAll && input.RoomID == "" && searchPattern == "" {
		hiddenCount = totalCount
	} else {
		hiddenCount, err = q.CountLibraryGalleryHiddenImages(ctx, store.CountLibraryGalleryHiddenImagesParams{
			AccountID: input.AccountID,
			TenantID:  input.TenantID,
			ActorID:   actorID,
		})
		if err != nil {
			return GalleryPage{}, err
		}
	}

	page := GalleryPage{
		Items:       make([]GalleryItem, 0, min(len(rows), input.Limit)),
		TotalCount:  int(totalCount),
		HiddenCount: int(hiddenCount),
		Rooms:       make([]GalleryRoomSummary, 0, len(roomRows)),
	}
	if len(rows) > input.Limit {
		page.HasMore = true
		rows = rows[:input.Limit]
	}
	for _, row := range rows {
		var widthPtr, heightPtr *int
		if row.ImageWidth.Valid && row.ImageWidth.Int32 > 0 {
			w := int(row.ImageWidth.Int32)
			widthPtr = &w
		}
		if row.ImageHeight.Valid && row.ImageHeight.Int32 > 0 {
			h := int(row.ImageHeight.Int32)
			heightPtr = &h
		}
		itemOrigin := GalleryItemOriginUploaded
		if row.Origin == string(GalleryItemOriginGenerated) {
			itemOrigin = GalleryItemOriginGenerated
		}
		page.Items = append(page.Items, GalleryItem{
			DocumentVersionID: row.DocumentVersionID,
			DocumentID:        row.DocumentID,
			MessageID:         row.MessageID,
			RoomID:            row.RoomID,
			RoomName:          row.RoomName,
			ParentRoomID:      row.ParentRoomID,
			Filename:          row.Filename,
			MediaType:         row.MediaType,
			SizeBytes:         row.SizeBytes,
			SHA256:            row.Sha256,
			ImageWidth:        widthPtr,
			ImageHeight:       heightPtr,
			Origin:            itemOrigin,
			Author: Actor{
				ID:          row.AuthorActorID,
				TenantID:    input.TenantID,
				Kind:        row.AuthorActorKind,
				DisplayName: row.AuthorDisplayName,
			},
			CreatedAt: row.CreatedAt.Time.UTC(),
		})
	}
	for _, roomRow := range roomRows {
		page.Rooms = append(page.Rooms, GalleryRoomSummary{
			ID:         roomRow.RoomID,
			Name:       roomRow.RoomName,
			ImageCount: int(roomRow.ImageCount),
		})
	}
	if page.HasMore && len(page.Items) > 0 {
		last := page.Items[len(page.Items)-1]
		page.NextCursor, err = encodeCursor(cursorState{
			Kind:          "gallery",
			PrincipalHash: principalHash(input.AccountID),
			Filter:        filterKey,
			Updated:       last.CreatedAt,
			ID:            last.DocumentVersionID,
		})
		if err != nil {
			return GalleryPage{}, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return GalleryPage{}, err
	}
	return page, nil
}

// HideGalleryItem records a per-account soft-hide tombstone for one image
// version so it disappears from the gallery without altering source messages.
func (s *Service) HideGalleryItem(ctx context.Context, input HideGalleryItemInput) error {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) || !validOpaqueID(input.DocumentVersionID) {
		return ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	if _, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	} else if err != nil {
		return err
	}

	canHide, err := q.CanHideGalleryDocumentVersion(ctx, store.CanHideGalleryDocumentVersionParams{
		AccountID:         input.AccountID,
		DocumentVersionID: input.DocumentVersionID,
		TenantID:          input.TenantID,
	})
	if err != nil {
		return err
	}
	if !canHide {
		return ErrNotFound
	}

	if err := q.HideLibraryGalleryItem(ctx, store.HideLibraryGalleryItemParams{
		AccountID:         input.AccountID,
		TenantID:          input.TenantID,
		DocumentVersionID: input.DocumentVersionID,
	}); err != nil {
		return err
	}

	return tx.Commit(ctx)
}

// ClearGallery soft-hides all currently visible gallery images matching the
// optional origin and room filters without modifying source conversations.
func (s *Service) ClearGallery(ctx context.Context, input ClearGalleryInput) (ClearGalleryResult, error) {
	origin, ok := normalizeGalleryOriginFilter(input.Origin)
	if !ok || s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) ||
		(input.RoomID != "" && !validOpaqueID(input.RoomID)) {
		return ClearGalleryResult{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return ClearGalleryResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ClearGalleryResult{}, ErrNotFound
	}
	if err != nil {
		return ClearGalleryResult{}, err
	}

	hidden, err := q.ClearLibraryGalleryItems(ctx, store.ClearLibraryGalleryItemsParams{
		AccountID:    input.AccountID,
		TenantID:     input.TenantID,
		ActorID:      actorID,
		RoomIDFilter: input.RoomID,
		OriginFilter: string(origin),
	})
	if err != nil {
		return ClearGalleryResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return ClearGalleryResult{}, err
	}
	return ClearGalleryResult{HiddenCount: int(hidden)}, nil
}

// RestoreGalleryItem removes a per-account soft-hide tombstone for one accessible
// raster image version so it reappears in the caller's gallery.
func (s *Service) RestoreGalleryItem(ctx context.Context, input RestoreGalleryItemInput) (RestoreGalleryItemResult, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) || !validOpaqueID(input.DocumentVersionID) {
		return RestoreGalleryItemResult{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return RestoreGalleryItemResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return RestoreGalleryItemResult{}, ErrNotFound
	}
	if err != nil {
		return RestoreGalleryItemResult{}, err
	}

	canRestore, err := q.CanRestoreGalleryDocumentVersion(ctx, store.CanRestoreGalleryDocumentVersionParams{
		AccountID:         input.AccountID,
		DocumentVersionID: input.DocumentVersionID,
		TenantID:          input.TenantID,
		ActorID:           actorID,
	})
	if err != nil {
		return RestoreGalleryItemResult{}, err
	}
	if !canRestore {
		return RestoreGalleryItemResult{}, ErrNotFound
	}

	restoredRows, err := q.RestoreLibraryGalleryItem(ctx, store.RestoreLibraryGalleryItemParams{
		AccountID:         input.AccountID,
		TenantID:          input.TenantID,
		DocumentVersionID: input.DocumentVersionID,
	})
	if err != nil {
		return RestoreGalleryItemResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return RestoreGalleryItemResult{}, err
	}
	return RestoreGalleryItemResult{
		DocumentVersionID: input.DocumentVersionID,
		Restored:          restoredRows > 0,
	}, nil
}

// RestoreAllGallery removes all per-account soft-hide tombstones in one Tenant
// and returns the count of currently accessible gallery images restored.
func (s *Service) RestoreAllGallery(ctx context.Context, input RestoreAllGalleryInput) (RestoreAllGalleryResult, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) {
		return RestoreAllGalleryResult{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return RestoreAllGalleryResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return RestoreAllGalleryResult{}, ErrNotFound
	}
	if err != nil {
		return RestoreAllGalleryResult{}, err
	}

	restored, err := q.RestoreAllLibraryGalleryItems(ctx, store.RestoreAllLibraryGalleryItemsParams{
		TenantID:  input.TenantID,
		AccountID: input.AccountID,
		ActorID:   actorID,
	})
	if err != nil {
		return RestoreAllGalleryResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return RestoreAllGalleryResult{}, err
	}
	return RestoreAllGalleryResult{RestoredCount: int(restored)}, nil
}
