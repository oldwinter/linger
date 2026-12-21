package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	// MaxSidebarOrganizationBodyBytes limits PUT /sidebar-organization JSON payloads to 64 KiB.
	MaxSidebarOrganizationBodyBytes = 64 << 10
	// MaxSidebarCustomSections bounds the number of user-defined sidebar sections per account and tenant.
	MaxSidebarCustomSections = 50
	// MaxSidebarCustomSectionNameRunes bounds a custom section display name in Unicode code points.
	MaxSidebarCustomSectionNameRunes = 48
	// MaxSidebarSectionIDRunes bounds a custom section identifier in Unicode code points.
	MaxSidebarSectionIDRunes = 64
	// MaxSidebarRoomIDRunes bounds room identifiers stored in order lists and custom sections.
	MaxSidebarRoomIDRunes = 128
	// MaxSidebarCollapsedKeyRunes bounds collapsed section map keys (including "custom:<id>").
	MaxSidebarCollapsedKeyRunes = 128
	// MaxSidebarOrderItems bounds each room ordering list after deduplication.
	MaxSidebarOrderItems = 500
	// MaxSidebarSectionRoomIDs bounds rooms assigned to a single custom section after deduplication.
	MaxSidebarSectionRoomIDs = 500
	// MaxSidebarCollapsedSections bounds the number of collapsed section markers persisted.
	MaxSidebarCollapsedSections = 100
)

// ErrInvalidSidebarOrganization reports a sidebar organization payload that fails validation.
var ErrInvalidSidebarOrganization = errors.New("sidebar organization is invalid")

// DefaultSidebarOrganization returns the canonical empty sidebar organization layout.
func DefaultSidebarOrganization() httpapi.RoomSidebarOrganization {
	return httpapi.RoomSidebarOrganization{
		SortMode:          httpapi.RoomSidebarSortModeDefault,
		PinnedOrder:       []string{},
		ManualOrder:       []string{},
		CustomSections:    []httpapi.RoomSidebarCustomSection{},
		CollapsedSections: map[string]bool{},
	}
}

// NormalizeSidebarOrganization validates and canonicalizes a sidebar organization payload.
// Invalid sort modes, excessive custom section counts, empty or overlong section names/IDs,
// duplicate section IDs, control characters, and overlong identifiers fail closed with
// ErrInvalidSidebarOrganization. Order lists and section room memberships are trimmed,
// deduplicated (each room belongs to at most one custom section), and capped; collapsed
// markers retain only true entries up to MaxSidebarCollapsedSections.
func NormalizeSidebarOrganization(raw httpapi.RoomSidebarOrganization) (httpapi.RoomSidebarOrganization, error) {
	if !raw.SortMode.Valid() {
		return httpapi.RoomSidebarOrganization{}, ErrInvalidSidebarOrganization
	}
	if len(raw.CustomSections) > MaxSidebarCustomSections {
		return httpapi.RoomSidebarOrganization{}, ErrInvalidSidebarOrganization
	}

	pinnedOrder, err := normalizeSidebarRoomIDList(raw.PinnedOrder, MaxSidebarOrderItems)
	if err != nil {
		return httpapi.RoomSidebarOrganization{}, err
	}
	manualOrder, err := normalizeSidebarRoomIDList(raw.ManualOrder, MaxSidebarOrderItems)
	if err != nil {
		return httpapi.RoomSidebarOrganization{}, err
	}

	customSections := make([]httpapi.RoomSidebarCustomSection, 0, len(raw.CustomSections))
	seenSectionIDs := make(map[string]struct{}, len(raw.CustomSections))
	assignedRoomIDs := make(map[string]struct{})
	for _, candidate := range raw.CustomSections {
		id := strings.TrimSpace(candidate.Id)
		if id == "" || utf8.RuneCountInString(id) > MaxSidebarSectionIDRunes || hasControlRune(id) {
			return httpapi.RoomSidebarOrganization{}, ErrInvalidSidebarOrganization
		}
		if _, dup := seenSectionIDs[id]; dup {
			return httpapi.RoomSidebarOrganization{}, ErrInvalidSidebarOrganization
		}
		seenSectionIDs[id] = struct{}{}

		name := strings.TrimSpace(candidate.Name)
		if !isValidSidebarCustomSectionName(name) {
			return httpapi.RoomSidebarOrganization{}, ErrInvalidSidebarOrganization
		}

		roomIDs := make([]string, 0, min(len(candidate.RoomIds), MaxSidebarSectionRoomIDs))
		for _, item := range candidate.RoomIds {
			roomID := strings.TrimSpace(item)
			if roomID == "" {
				continue
			}
			if utf8.RuneCountInString(roomID) > MaxSidebarRoomIDRunes || hasControlRune(roomID) {
				return httpapi.RoomSidebarOrganization{}, ErrInvalidSidebarOrganization
			}
			if _, assigned := assignedRoomIDs[roomID]; assigned {
				continue
			}
			if len(roomIDs) >= MaxSidebarSectionRoomIDs {
				break
			}
			assignedRoomIDs[roomID] = struct{}{}
			roomIDs = append(roomIDs, roomID)
		}

		customSections = append(customSections, httpapi.RoomSidebarCustomSection{
			Id:      id,
			Name:    name,
			RoomIds: roomIDs,
		})
	}

	collapsedKeys := make([]string, 0, len(raw.CollapsedSections))
	seenCollapsed := make(map[string]struct{}, len(raw.CollapsedSections))
	for rawKey, collapsed := range raw.CollapsedSections {
		if !collapsed {
			continue
		}
		key := strings.TrimSpace(rawKey)
		if key == "" {
			continue
		}
		if utf8.RuneCountInString(key) > MaxSidebarCollapsedKeyRunes || hasControlRune(key) {
			return httpapi.RoomSidebarOrganization{}, ErrInvalidSidebarOrganization
		}
		if _, dup := seenCollapsed[key]; dup {
			continue
		}
		seenCollapsed[key] = struct{}{}
		collapsedKeys = append(collapsedKeys, key)
	}
	if len(collapsedKeys) > MaxSidebarCollapsedSections {
		sort.Strings(collapsedKeys)
		collapsedKeys = collapsedKeys[:MaxSidebarCollapsedSections]
	}
	collapsedSections := make(map[string]bool, len(collapsedKeys))
	for _, key := range collapsedKeys {
		collapsedSections[key] = true
	}

	return httpapi.RoomSidebarOrganization{
		SortMode:          raw.SortMode,
		PinnedOrder:       pinnedOrder,
		ManualOrder:       manualOrder,
		CustomSections:    customSections,
		CollapsedSections: collapsedSections,
	}, nil
}

// RoomSidebarOrganization reads the caller's sidebar organization preferences for one Tenant,
// returning the default layout with a nil UpdatedAt when no preferences have been saved yet.
func (s *Service) RoomSidebarOrganization(ctx context.Context, accountID, tenantID string) (httpapi.RoomSidebarOrganizationState, error) {
	row, err := s.queries.GetRoomSidebarOrganization(ctx, store.GetRoomSidebarOrganizationParams{
		AccountID: accountID,
		TenantID:  tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.RoomSidebarOrganizationState{
			Organization: DefaultSidebarOrganization(),
		}, nil
	}
	if err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}

	var stored httpapi.RoomSidebarOrganization
	if err := json.Unmarshal(row.Organization, &stored); err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	normalized, err := NormalizeSidebarOrganization(stored)
	if err != nil {
		normalized = DefaultSidebarOrganization()
	}

	state := httpapi.RoomSidebarOrganizationState{
		Organization: normalized,
	}
	if row.UpdatedAt.Valid {
		updatedAt := row.UpdatedAt.Time.UTC()
		state.UpdatedAt = &updatedAt
	}
	return state, nil
}

// PutRoomSidebarOrganization validates, normalizes, and upserts the caller's sidebar
// organization preferences for one Tenant, emitting a realtime invalidation hint so
// open Desktop/Web clients refresh immediately.
func (s *Service) PutRoomSidebarOrganization(
	ctx context.Context,
	accountID, tenantID string,
	input httpapi.RoomSidebarOrganization,
) (httpapi.RoomSidebarOrganizationState, error) {
	normalized, err := NormalizeSidebarOrganization(input)
	if err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	queries := s.queries.WithTx(tx)
	if err := queries.AcquireAdvisoryTransactionLock(ctx, sidebarOrganizationLockKey(tenantID, accountID)); err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	state, err := upsertSidebarOrganizationInTx(ctx, queries, accountID, tenantID, normalized)
	if err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	return state, nil
}

func upsertSidebarOrganizationInTx(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID string,
	normalized httpapi.RoomSidebarOrganization,
) (httpapi.RoomSidebarOrganizationState, error) {
	encoded, err := json.Marshal(normalized)
	if err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	row, err := queries.UpsertRoomSidebarOrganization(ctx, store.UpsertRoomSidebarOrganizationParams{
		AccountID:    accountID,
		TenantID:     tenantID,
		Organization: encoded,
	})
	if err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: tenantID,
		Resource: realtime.InvalidateSidebarOrganization,
		ID:       tenantID,
	}); err != nil {
		return httpapi.RoomSidebarOrganizationState{}, err
	}
	state := httpapi.RoomSidebarOrganizationState{
		Organization: normalized,
	}
	if row.UpdatedAt.Valid {
		updatedAt := row.UpdatedAt.Time.UTC()
		state.UpdatedAt = &updatedAt
	}
	return state, nil
}

func isValidSidebarCustomSectionName(name string) bool {
	return name != "" && utf8.RuneCountInString(name) <= MaxSidebarCustomSectionNameRunes && !hasControlRune(name)
}

func sidebarOrganizationLockKey(tenantID, accountID string) string {
	return "sidebar-org|" + tenantID + "|" + accountID
}

func normalizeSidebarRoomIDList(raw []string, maxItems int) ([]string, error) {
	result := make([]string, 0, min(len(raw), maxItems))
	seen := make(map[string]struct{}, min(len(raw), maxItems))
	for _, item := range raw {
		roomID := strings.TrimSpace(item)
		if roomID == "" {
			continue
		}
		if utf8.RuneCountInString(roomID) > MaxSidebarRoomIDRunes || hasControlRune(roomID) {
			return nil, ErrInvalidSidebarOrganization
		}
		if _, dup := seen[roomID]; dup {
			continue
		}
		if len(result) >= maxItems {
			break
		}
		seen[roomID] = struct{}{}
		result = append(result, roomID)
	}
	return result, nil
}

func hasControlRune(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}
