// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package document

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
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

// GalleryItemState captures the live visibility and optimistic-concurrency
// state version of one accessible raster conversation-attachment image version.
type GalleryItemState struct {
	DocumentVersionID string
	DocumentID        string
	Filename          string
	Hidden            bool
	StateVersion      string
}

// GalleryRestoreAllPlan captures the exact deterministic set of accessible
// non-trashed hidden gallery image versions and its state version token.
type GalleryRestoreAllPlan struct {
	TargetVersionIDs []string
	HiddenCount      int
	StateVersion     string
}

// GalleryClearPlan captures the exact deterministic set of visible gallery
// image versions matching a clear scope and its state version token.
type GalleryClearPlan struct {
	TargetVersionIDs []string
	VisibleCount     int
	RoomName         string
	StateVersion     string
}

// HideAgentGalleryItemInput specifies an atomic, idempotent Agent API soft-hide.
type HideAgentGalleryItemInput struct {
	AccountID            string
	TenantID             string
	DocumentVersionID    string
	ExpectedStateVersion string
	OperationID          string
}

// HideAgentGalleryItemResult reports the committed outcome of an Agent API soft-hide.
type HideAgentGalleryItemResult struct {
	DocumentVersionID string `json:"document_version_id"`
	Hidden            bool   `json:"hidden"`
}

// RestoreAgentGalleryItemInput specifies an atomic, idempotent Agent API restore.
type RestoreAgentGalleryItemInput struct {
	AccountID            string
	TenantID             string
	DocumentVersionID    string
	ExpectedStateVersion string
	OperationID          string
}

// RestoreAllAgentGalleryInput specifies an atomic, idempotent Agent API restore-all.
type RestoreAllAgentGalleryInput struct {
	AccountID            string
	TenantID             string
	ExpectedStateVersion string
	OperationID          string
}

// ClearAgentGalleryInput specifies an atomic version-checked Agent API clear.
type ClearAgentGalleryInput struct {
	AccountID            string
	TenantID             string
	Origin               GalleryOriginFilter
	RoomID               string
	ExpectedStateVersion string
}

// GalleryItemStateVersion computes a deterministic 128-bit state version token
// for one owner-scoped Library Gallery image item and its visibility state.
func GalleryItemStateVersion(accountID, tenantID, documentVersionID string, hidden bool) string {
	state := "visible"
	if hidden {
		state = "hidden"
	}
	payload := fmt.Sprintf(
		"galitemv1\x00%s\x00%s\x00%s\x00%s",
		strings.TrimSpace(accountID),
		strings.TrimSpace(tenantID),
		strings.TrimSpace(documentVersionID),
		state,
	)
	sum := sha256.Sum256([]byte(payload))
	return "galitemv1:" + hex.EncodeToString(sum[:16])
}

// GalleryRestoreAllStateVersion computes a deterministic 128-bit state version
// token covering the owner, Tenant, and the entire sorted target ID set.
func GalleryRestoreAllStateVersion(accountID, tenantID string, versionIDs []string) string {
	sorted := sortedUniqueStrings(versionIDs)
	var b strings.Builder
	b.WriteString("galrav1\x00")
	b.WriteString(strings.TrimSpace(accountID))
	b.WriteByte('\x00')
	b.WriteString(strings.TrimSpace(tenantID))
	b.WriteByte('\x00')
	b.WriteString(strconv.Itoa(len(sorted)))
	for _, id := range sorted {
		b.WriteByte('\x00')
		b.WriteString(id)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return "galrav1:" + hex.EncodeToString(sum[:16])
}

// GalleryClearStateVersion computes a deterministic 128-bit state version token
// covering the owner, Tenant, origin/room filter, and the entire sorted target ID set.
func GalleryClearStateVersion(
	accountID, tenantID string,
	origin GalleryOriginFilter,
	roomID string,
	versionIDs []string,
) string {
	sorted := sortedUniqueStrings(versionIDs)
	var b strings.Builder
	b.WriteString("galv1\x00")
	b.WriteString(strings.TrimSpace(accountID))
	b.WriteByte('\x00')
	b.WriteString(strings.TrimSpace(tenantID))
	b.WriteByte('\x00')
	b.WriteString(strings.TrimSpace(string(origin)))
	b.WriteByte('\x00')
	b.WriteString(strings.TrimSpace(roomID))
	b.WriteByte('\x00')
	b.WriteString(strconv.Itoa(len(sorted)))
	for _, id := range sorted {
		b.WriteByte('\x00')
		b.WriteString(id)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return "galv1:" + hex.EncodeToString(sum[:16])
}

func sortedUniqueStrings(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	out := make([]string, len(values))
	copy(out, values)
	slices.Sort(out)
	return slices.Compact(out)
}

func matchesGalleryStateVersion(expected, current string) bool {
	return expected != "" && current != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(current)) == 1
}

func galleryMutationLockKey(tenantID, accountID string) string {
	return "gallery-mutation|" + tenantID + "|" + accountID
}

// GalleryAgentIdempotencyOperation returns the shared idempotency operation
// namespace used by both Tier B gallery writes and Tier C gallery.clear
// confirmation cards for one Tenant so cross-tier operation_id reuse conflicts
// fail closed with HTTP 409 idempotency_conflict.
func GalleryAgentIdempotencyOperation(tenantID string) string {
	return "agentGallery:" + tenantID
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

const maxUnhashedGalleryFilterKeyBytes = 192

func galleryFilterKeyV2(tenantID string, origin GalleryOriginFilter, roomID, query string, hiddenOnly *bool) (string, error) {
	raw, err := galleryFilterKey(tenantID, origin, roomID, query, hiddenOnly)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(raw))
	return "gf2:" + hex.EncodeToString(sum[:16]), nil
}

func galleryPageCursor(input ListGalleryInput, origin GalleryOriginFilter, query string) (string, *cursorState, error) {
	// Keep short visible-page cursors byte-identical for rolling upgrades with
	// older servers, while hashing long/multibyte filters (such as 200-rune CJK
	// queries) into a bounded gf2 digest so encoded cursors always stay well
	// within the 1024-byte API/CLI limit.
	var mode *bool
	if input.HiddenOnly {
		mode = &input.HiddenOnly
	}
	legacyKey, err := galleryFilterKey(input.TenantID, origin, input.RoomID, query, mode)
	if err != nil {
		return "", nil, err
	}
	compactKey, err := galleryFilterKeyV2(input.TenantID, origin, input.RoomID, query, mode)
	if err != nil {
		return "", nil, err
	}
	encodeKey := legacyKey
	if len(legacyKey) > maxUnhashedGalleryFilterKeyBytes {
		encodeKey = compactKey
	}
	if input.Cursor == "" {
		return encodeKey, nil, nil
	}

	candidates := []string{encodeKey}
	if encodeKey != compactKey {
		candidates = append(candidates, compactKey)
	}
	if encodeKey != legacyKey {
		candidates = append(candidates, legacyKey)
	}
	if !input.HiddenOnly {
		explicit, keyErr := galleryFilterKey(input.TenantID, origin, input.RoomID, query, &input.HiddenOnly)
		if keyErr != nil {
			return "", nil, keyErr
		}
		candidates = append(candidates, explicit)
	}
	var (
		cursor *cursorState
		decErr error
	)
	for _, key := range candidates {
		cursor, decErr = decodeCursor(input.Cursor, "gallery", input.AccountID, key)
		if decErr == nil {
			return encodeKey, cursor, nil
		}
		if !errors.Is(decErr, ErrInvalidInput) {
			return "", nil, decErr
		}
	}
	return encodeKey, nil, decErr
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
	if err := q.AcquireAdvisoryTransactionLock(ctx, galleryMutationLockKey(input.TenantID, input.AccountID)); err != nil {
		return err
	}
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}

	if _, err := q.GetLibraryGalleryItemState(ctx, store.GetLibraryGalleryItemStateParams{
		AccountID:         input.AccountID,
		ActorID:           actorID,
		DocumentVersionID: input.DocumentVersionID,
		TenantID:          input.TenantID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	} else if err != nil {
		return err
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
	if err := q.AcquireAdvisoryTransactionLock(ctx, galleryMutationLockKey(input.TenantID, input.AccountID)); err != nil {
		return ClearGalleryResult{}, err
	}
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
	if err := q.AcquireAdvisoryTransactionLock(ctx, galleryMutationLockKey(input.TenantID, input.AccountID)); err != nil {
		return RestoreGalleryItemResult{}, err
	}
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

// RestoreAllGallery removes per-account soft-hide tombstones only for currently
// accessible, non-trashed gallery images in one Tenant (preserving tombstones
// for trashed or inaccessible documents) and returns the exact count deleted.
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
	if err := q.AcquireAdvisoryTransactionLock(ctx, galleryMutationLockKey(input.TenantID, input.AccountID)); err != nil {
		return RestoreAllGalleryResult{}, err
	}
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

// InspectGalleryItem performs an indexed, owner-scoped lookup for one eligible
// raster conversation-attachment image version and returns its visibility and
// state version token without scanning gallery pages.
func (s *Service) InspectGalleryItem(ctx context.Context, accountID, tenantID, documentVersionID string) (GalleryItemState, error) {
	if s == nil || s.pool == nil ||
		accountID == "" || invalidDocumentText(accountID) ||
		!validOpaqueID(tenantID) || !validOpaqueID(documentVersionID) {
		return GalleryItemState{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return GalleryItemState{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: accountID,
		TenantID:  tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return GalleryItemState{}, ErrNotFound
	}
	if err != nil {
		return GalleryItemState{}, err
	}

	row, err := q.GetLibraryGalleryItemState(ctx, store.GetLibraryGalleryItemStateParams{
		AccountID:         accountID,
		ActorID:           actorID,
		TenantID:          tenantID,
		DocumentVersionID: documentVersionID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return GalleryItemState{}, ErrNotFound
	}
	if err != nil {
		return GalleryItemState{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return GalleryItemState{}, err
	}
	return GalleryItemState{
		DocumentVersionID: row.DocumentVersionID,
		DocumentID:        row.DocumentID,
		Filename:          row.Filename,
		Hidden:            row.IsHidden,
		StateVersion:      GalleryItemStateVersion(accountID, tenantID, row.DocumentVersionID, row.IsHidden),
	}, nil
}

// HideAgentGalleryItem atomically verifies item eligibility and optional
// expected_state_version, applies soft-hide, and persists transactional
// operation_id replay state inside a single database transaction.
func (s *Service) HideAgentGalleryItem(ctx context.Context, input HideAgentGalleryItemInput) (HideAgentGalleryItemResult, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) || !validOpaqueID(input.DocumentVersionID) ||
		invalidDocumentText(input.OperationID) || invalidDocumentText(input.ExpectedStateVersion) {
		return HideAgentGalleryItemResult{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return HideAgentGalleryItemResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	idemKey := idempotency.AccountKey(input.AccountID, GalleryAgentIdempotencyOperation(input.TenantID), input.OperationID)
	reqHash := idempotency.HashRequest(struct {
		Action               string `json:"action"`
		TenantID             string `json:"tenant_id"`
		DocumentVersionID    string `json:"document_version_id"`
		ExpectedStateVersion string `json:"expected_state_version,omitempty"`
	}{
		Action:               "hide",
		TenantID:             input.TenantID,
		DocumentVersionID:    input.DocumentVersionID,
		ExpectedStateVersion: input.ExpectedStateVersion,
	})
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return HideAgentGalleryItemResult{}, err
	}
	q := store.New(tx)
	if _, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return HideAgentGalleryItemResult{}, ErrNotFound
	} else if err != nil {
		return HideAgentGalleryItemResult{}, err
	}
	if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
		return HideAgentGalleryItemResult{}, ErrIdempotencyConflict
	} else if err != nil {
		return HideAgentGalleryItemResult{}, err
	} else if found {
		var saved HideAgentGalleryItemResult
		if err := json.Unmarshal(replay.Body, &saved); err != nil {
			return HideAgentGalleryItemResult{}, fmt.Errorf("decode gallery hide replay: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return HideAgentGalleryItemResult{}, err
		}
		return saved, nil
	}

	if err := q.AcquireAdvisoryTransactionLock(ctx, galleryMutationLockKey(input.TenantID, input.AccountID)); err != nil {
		return HideAgentGalleryItemResult{}, err
	}
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return HideAgentGalleryItemResult{}, ErrNotFound
	}
	if err != nil {
		return HideAgentGalleryItemResult{}, err
	}

	row, err := q.GetLibraryGalleryItemState(ctx, store.GetLibraryGalleryItemStateParams{
		AccountID:         input.AccountID,
		ActorID:           actorID,
		TenantID:          input.TenantID,
		DocumentVersionID: input.DocumentVersionID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return HideAgentGalleryItemResult{}, ErrNotFound
	}
	if err != nil {
		return HideAgentGalleryItemResult{}, err
	}

	currentVersion := GalleryItemStateVersion(input.AccountID, input.TenantID, row.DocumentVersionID, row.IsHidden)
	if input.ExpectedStateVersion != "" && !matchesGalleryStateVersion(input.ExpectedStateVersion, currentVersion) {
		return HideAgentGalleryItemResult{}, ErrVersionConflict
	}

	if !row.IsHidden {
		if s.testHooks.beforeGalleryAgentDML != nil {
			s.testHooks.beforeGalleryAgentDML(ctx, "hide")
		}
		hidden, err := q.HideLibraryGalleryItemsByID(ctx, store.HideLibraryGalleryItemsByIDParams{
			AccountID:          input.AccountID,
			TenantID:           input.TenantID,
			DocumentVersionIds: []string{row.DocumentVersionID},
		})
		if err != nil {
			return HideAgentGalleryItemResult{}, err
		}
		if hidden != 1 {
			return HideAgentGalleryItemResult{}, ErrVersionConflict
		}
	}

	res := HideAgentGalleryItemResult{
		DocumentVersionID: row.DocumentVersionID,
		Hidden:            true,
	}
	body, err := json.Marshal(res)
	if err != nil {
		return HideAgentGalleryItemResult{}, err
	}
	if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
		ResourceID: row.DocumentVersionID,
		Status:     http.StatusOK,
		Body:       body,
	}); err != nil {
		return HideAgentGalleryItemResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return HideAgentGalleryItemResult{}, err
	}
	return res, nil
}

// RestoreAgentGalleryItem atomically verifies item eligibility and optional
// expected_state_version, removes a soft-hide tombstone if present, and
// persists transactional operation_id replay state inside a single transaction.
func (s *Service) RestoreAgentGalleryItem(ctx context.Context, input RestoreAgentGalleryItemInput) (RestoreGalleryItemResult, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) || !validOpaqueID(input.DocumentVersionID) ||
		invalidDocumentText(input.OperationID) || invalidDocumentText(input.ExpectedStateVersion) {
		return RestoreGalleryItemResult{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return RestoreGalleryItemResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	idemKey := idempotency.AccountKey(input.AccountID, GalleryAgentIdempotencyOperation(input.TenantID), input.OperationID)
	reqHash := idempotency.HashRequest(struct {
		Action               string `json:"action"`
		TenantID             string `json:"tenant_id"`
		DocumentVersionID    string `json:"document_version_id"`
		ExpectedStateVersion string `json:"expected_state_version,omitempty"`
	}{
		Action:               "restore",
		TenantID:             input.TenantID,
		DocumentVersionID:    input.DocumentVersionID,
		ExpectedStateVersion: input.ExpectedStateVersion,
	})
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return RestoreGalleryItemResult{}, err
	}
	q := store.New(tx)
	if _, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return RestoreGalleryItemResult{}, ErrNotFound
	} else if err != nil {
		return RestoreGalleryItemResult{}, err
	}
	if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
		return RestoreGalleryItemResult{}, ErrIdempotencyConflict
	} else if err != nil {
		return RestoreGalleryItemResult{}, err
	} else if found {
		var saved struct {
			DocumentVersionID string `json:"document_version_id"`
			Restored          bool   `json:"restored"`
		}
		if err := json.Unmarshal(replay.Body, &saved); err != nil {
			return RestoreGalleryItemResult{}, fmt.Errorf("decode gallery restore replay: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return RestoreGalleryItemResult{}, err
		}
		return RestoreGalleryItemResult{
			DocumentVersionID: saved.DocumentVersionID,
			Restored:          saved.Restored,
		}, nil
	}

	if err := q.AcquireAdvisoryTransactionLock(ctx, galleryMutationLockKey(input.TenantID, input.AccountID)); err != nil {
		return RestoreGalleryItemResult{}, err
	}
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

	row, err := q.GetLibraryGalleryItemState(ctx, store.GetLibraryGalleryItemStateParams{
		AccountID:         input.AccountID,
		ActorID:           actorID,
		TenantID:          input.TenantID,
		DocumentVersionID: input.DocumentVersionID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return RestoreGalleryItemResult{}, ErrNotFound
	}
	if err != nil {
		return RestoreGalleryItemResult{}, err
	}

	currentVersion := GalleryItemStateVersion(input.AccountID, input.TenantID, row.DocumentVersionID, row.IsHidden)
	if input.ExpectedStateVersion != "" && !matchesGalleryStateVersion(input.ExpectedStateVersion, currentVersion) {
		return RestoreGalleryItemResult{}, ErrVersionConflict
	}

	restored := false
	if row.IsHidden {
		if s.testHooks.beforeGalleryAgentDML != nil {
			s.testHooks.beforeGalleryAgentDML(ctx, "restore")
		}
		restoredRows, err := q.RestoreLibraryGalleryItem(ctx, store.RestoreLibraryGalleryItemParams{
			AccountID:         input.AccountID,
			TenantID:          input.TenantID,
			DocumentVersionID: row.DocumentVersionID,
		})
		if err != nil {
			return RestoreGalleryItemResult{}, err
		}
		if restoredRows != 1 {
			return RestoreGalleryItemResult{}, ErrVersionConflict
		}
		restored = true
	}

	res := RestoreGalleryItemResult{
		DocumentVersionID: row.DocumentVersionID,
		Restored:          restored,
	}
	body, err := json.Marshal(struct {
		DocumentVersionID string `json:"document_version_id"`
		Restored          bool   `json:"restored"`
	}{
		DocumentVersionID: res.DocumentVersionID,
		Restored:          res.Restored,
	})
	if err != nil {
		return RestoreGalleryItemResult{}, err
	}
	if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
		ResourceID: row.DocumentVersionID,
		Status:     http.StatusOK,
		Body:       body,
	}); err != nil {
		return RestoreGalleryItemResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return RestoreGalleryItemResult{}, err
	}
	return res, nil
}

// PlanRestoreAllGallery snapshots the exact accessible non-trashed hidden
// gallery image version IDs and computes the full-set state version token.
func (s *Service) PlanRestoreAllGallery(ctx context.Context, accountID, tenantID string) (GalleryRestoreAllPlan, error) {
	if s == nil || s.pool == nil ||
		accountID == "" || invalidDocumentText(accountID) ||
		!validOpaqueID(tenantID) {
		return GalleryRestoreAllPlan{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return GalleryRestoreAllPlan{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: accountID,
		TenantID:  tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return GalleryRestoreAllPlan{}, ErrNotFound
	}
	if err != nil {
		return GalleryRestoreAllPlan{}, err
	}

	ids, err := q.ListRestorableLibraryGalleryVersionIDs(ctx, store.ListRestorableLibraryGalleryVersionIDsParams{
		AccountID: accountID,
		TenantID:  tenantID,
		ActorID:   actorID,
	})
	if err != nil {
		return GalleryRestoreAllPlan{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return GalleryRestoreAllPlan{}, err
	}
	return GalleryRestoreAllPlan{
		TargetVersionIDs: ids,
		HiddenCount:      len(ids),
		StateVersion:     GalleryRestoreAllStateVersion(accountID, tenantID, ids),
	}, nil
}

// RestoreAllAgentGallery atomically computes the exact accessible non-trashed
// hidden target set, checks optional expected_state_version, deletes only those
// exact tombstones (preserving trashed-document markers), and saves
// transactional operation_id replay state inside a single transaction.
func (s *Service) RestoreAllAgentGallery(ctx context.Context, input RestoreAllAgentGalleryInput) (RestoreAllGalleryResult, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) ||
		invalidDocumentText(input.OperationID) || invalidDocumentText(input.ExpectedStateVersion) {
		return RestoreAllGalleryResult{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return RestoreAllGalleryResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	idemKey := idempotency.AccountKey(input.AccountID, GalleryAgentIdempotencyOperation(input.TenantID), input.OperationID)
	reqHash := idempotency.HashRequest(struct {
		Action               string `json:"action"`
		TenantID             string `json:"tenant_id"`
		ExpectedStateVersion string `json:"expected_state_version,omitempty"`
	}{
		Action:               "restore_all",
		TenantID:             input.TenantID,
		ExpectedStateVersion: input.ExpectedStateVersion,
	})
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return RestoreAllGalleryResult{}, err
	}
	q := store.New(tx)
	if _, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return RestoreAllGalleryResult{}, ErrNotFound
	} else if err != nil {
		return RestoreAllGalleryResult{}, err
	}
	if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
		return RestoreAllGalleryResult{}, ErrIdempotencyConflict
	} else if err != nil {
		return RestoreAllGalleryResult{}, err
	} else if found {
		var saved struct {
			RestoredCount int `json:"restored_count"`
		}
		if err := json.Unmarshal(replay.Body, &saved); err != nil {
			return RestoreAllGalleryResult{}, fmt.Errorf("decode gallery restore-all replay: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return RestoreAllGalleryResult{}, err
		}
		return RestoreAllGalleryResult{RestoredCount: saved.RestoredCount}, nil
	}

	if err := q.AcquireAdvisoryTransactionLock(ctx, galleryMutationLockKey(input.TenantID, input.AccountID)); err != nil {
		return RestoreAllGalleryResult{}, err
	}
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

	ids, err := q.ListRestorableLibraryGalleryVersionIDs(ctx, store.ListRestorableLibraryGalleryVersionIDsParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
		ActorID:   actorID,
	})
	if err != nil {
		return RestoreAllGalleryResult{}, err
	}
	currentVersion := GalleryRestoreAllStateVersion(input.AccountID, input.TenantID, ids)
	if input.ExpectedStateVersion != "" && !matchesGalleryStateVersion(input.ExpectedStateVersion, currentVersion) {
		return RestoreAllGalleryResult{}, ErrVersionConflict
	}

	var restored int64
	if len(ids) > 0 {
		if s.testHooks.beforeGalleryAgentDML != nil {
			s.testHooks.beforeGalleryAgentDML(ctx, "restore_all")
		}
		restored, err = q.RestoreLibraryGalleryItemsByID(ctx, store.RestoreLibraryGalleryItemsByIDParams{
			AccountID:          input.AccountID,
			TenantID:           input.TenantID,
			DocumentVersionIds: ids,
		})
		if err != nil {
			return RestoreAllGalleryResult{}, err
		}
		if restored != int64(len(ids)) {
			return RestoreAllGalleryResult{}, ErrVersionConflict
		}
	}

	res := RestoreAllGalleryResult{RestoredCount: int(restored)}
	body, err := json.Marshal(struct {
		RestoredCount int `json:"restored_count"`
	}{
		RestoredCount: res.RestoredCount,
	})
	if err != nil {
		return RestoreAllGalleryResult{}, err
	}
	if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
		ResourceID: input.TenantID,
		Status:     http.StatusOK,
		Body:       body,
	}); err != nil {
		return RestoreAllGalleryResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return RestoreAllGalleryResult{}, err
	}
	return res, nil
}

// PlanClearGallery snapshots the exact ordered target image version IDs
// matching the clear scope and computes the full-set state version token.
func (s *Service) PlanClearGallery(ctx context.Context, input ClearGalleryInput) (GalleryClearPlan, error) {
	origin, ok := normalizeGalleryOriginFilter(input.Origin)
	if !ok || s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) ||
		(input.RoomID != "" && !validOpaqueID(input.RoomID)) {
		return GalleryClearPlan{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return GalleryClearPlan{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	actorID, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return GalleryClearPlan{}, ErrNotFound
	}
	if err != nil {
		return GalleryClearPlan{}, err
	}

	ids, err := q.ListClearableLibraryGalleryVersionIDs(ctx, store.ListClearableLibraryGalleryVersionIDsParams{
		AccountID:    input.AccountID,
		TenantID:     input.TenantID,
		ActorID:      actorID,
		RoomIDFilter: input.RoomID,
		OriginFilter: string(origin),
	})
	if err != nil {
		return GalleryClearPlan{}, err
	}

	var roomName string
	if input.RoomID != "" {
		name, roomErr := q.GetLibraryGalleryAccessibleRoomName(ctx, store.GetLibraryGalleryAccessibleRoomNameParams{
			ActorID:  actorID,
			RoomID:   input.RoomID,
			TenantID: input.TenantID,
		})
		if roomErr != nil && !errors.Is(roomErr, pgx.ErrNoRows) {
			return GalleryClearPlan{}, roomErr
		}
		if roomErr == nil {
			roomName = name
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return GalleryClearPlan{}, err
	}
	return GalleryClearPlan{
		TargetVersionIDs: ids,
		VisibleCount:     len(ids),
		RoomName:         roomName,
		StateVersion:     GalleryClearStateVersion(input.AccountID, input.TenantID, origin, input.RoomID, ids),
	}, nil
}

// ClearAgentGallery atomically re-computes the exact eligible target ID set,
// enforces expected_state_version inside the locked transaction, and soft-hides
// strictly those exact approved image versions so concurrently arriving images
// can never be hidden without approval.
func (s *Service) ClearAgentGallery(ctx context.Context, input ClearAgentGalleryInput) (ClearGalleryResult, error) {
	origin, ok := normalizeGalleryOriginFilter(input.Origin)
	if !ok || s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) ||
		(input.RoomID != "" && !validOpaqueID(input.RoomID)) ||
		invalidDocumentText(input.ExpectedStateVersion) {
		return ClearGalleryResult{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return ClearGalleryResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	q := store.New(tx)
	if err := q.AcquireAdvisoryTransactionLock(ctx, galleryMutationLockKey(input.TenantID, input.AccountID)); err != nil {
		return ClearGalleryResult{}, err
	}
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

	ids, err := q.ListClearableLibraryGalleryVersionIDs(ctx, store.ListClearableLibraryGalleryVersionIDsParams{
		AccountID:    input.AccountID,
		TenantID:     input.TenantID,
		ActorID:      actorID,
		RoomIDFilter: input.RoomID,
		OriginFilter: string(origin),
	})
	if err != nil {
		return ClearGalleryResult{}, err
	}
	if len(ids) == 0 {
		return ClearGalleryResult{}, ErrVersionConflict
	}
	currentVersion := GalleryClearStateVersion(input.AccountID, input.TenantID, origin, input.RoomID, ids)
	if !matchesGalleryStateVersion(input.ExpectedStateVersion, currentVersion) {
		return ClearGalleryResult{}, ErrVersionConflict
	}

	if s.testHooks.beforeGalleryAgentDML != nil {
		s.testHooks.beforeGalleryAgentDML(ctx, "clear")
	}
	hidden, err := q.HideLibraryGalleryItemsByID(ctx, store.HideLibraryGalleryItemsByIDParams{
		AccountID:          input.AccountID,
		TenantID:           input.TenantID,
		DocumentVersionIds: ids,
	})
	if err != nil {
		return ClearGalleryResult{}, err
	}
	if hidden != int64(len(ids)) {
		return ClearGalleryResult{}, ErrVersionConflict
	}

	if err := tx.Commit(ctx); err != nil {
		return ClearGalleryResult{}, err
	}
	return ClearGalleryResult{HiddenCount: int(hidden)}, nil
}
