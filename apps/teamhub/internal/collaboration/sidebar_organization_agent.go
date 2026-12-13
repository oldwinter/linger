package collaboration

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxSidebarSummaryRooms = 500
	sidebarRoomPageLimit   = 200
)

var (
	// ErrSidebarRoomNotAccessible reports a room ID that does not exist or is not accessible to the Sponsor in the Tenant.
	ErrSidebarRoomNotAccessible = errors.New("sidebar room is not accessible")
	// ErrSidebarAgentNotAccessible reports an agent ID that is not an active Sponsor-owned Agent with an open Direct Room.
	ErrSidebarAgentNotAccessible = errors.New("sidebar agent direct room is not accessible")
	// ErrSidebarGroupNotFound reports a custom sidebar group that does not exist.
	ErrSidebarGroupNotFound = errors.New("sidebar custom group was not found")
	// ErrSidebarGroupAlreadyExists reports a custom sidebar group ID that already exists.
	ErrSidebarGroupAlreadyExists = errors.New("sidebar custom group already exists")
	// ErrSidebarGroupNameAmbiguous reports multiple custom sidebar groups matching a non-ID name selector.
	ErrSidebarGroupNameAmbiguous = errors.New("sidebar custom group name is ambiguous")
	// ErrSidebarIdempotencyConflict reports an operation ID reused with different request parameters.
	ErrSidebarIdempotencyConflict = errors.New("sidebar operation idempotency conflict")
)

var builtinSidebarSectionKeys = map[string]struct{}{
	"pinned":  {},
	"running": {},
	"groups":  {},
	"agents":  {},
	"all":     {},
}

// SidebarRoomSummary describes one accessible sidebar Room for Agent inspection.
type SidebarRoomSummary struct {
	RoomID             string `json:"room_id"`
	Name               string `json:"name"`
	Kind               string `json:"kind"`
	DirectAgentActorID string `json:"direct_agent_actor_id,omitempty"`
	Pinned             bool   `json:"pinned"`
}

// SidebarOrganizationDetail bundles persisted sidebar organization state with
// resolved Sponsor-accessible Room metadata and mutation outcome fields.
type SidebarOrganizationDetail struct {
	State             httpapi.RoomSidebarOrganizationState `json:"state"`
	Rooms             []SidebarRoomSummary                 `json:"rooms"`
	AffectedSectionID string                               `json:"affected_section_id,omitempty"`
	ResolvedRoomIDs   []string                             `json:"resolved_room_ids,omitempty"`
	Replayed          bool                                 `json:"-"`
}

// SidebarAgentActor identifies the Sponsor scope and calling Agent principal for
// transactional sidebar mutations and idempotency receipts.
type SidebarAgentActor struct {
	Principal      *agentcredential.Principal
	TenantID       string
	SponsorAccount string
	SponsorActorID string
	OperationID    string
}

// SidebarGroupCreateInput configures atomic creation of a custom sidebar group.
type SidebarGroupCreateInput struct {
	ID        string
	Name      string
	RoomIDs   []string
	AgentIDs  []string
	Collapsed bool
}

// SidebarGroupRenameInput configures atomic renaming of a custom sidebar group.
type SidebarGroupRenameInput struct {
	Group string
	Name  string
}

// SidebarGroupDeleteInput configures container-only removal of a custom sidebar group.
type SidebarGroupDeleteInput struct {
	Group string
}

// SidebarGroupRoomsInput configures adding or removing rooms in a custom sidebar group.
type SidebarGroupRoomsInput struct {
	Group    string
	RoomIDs  []string
	AgentIDs []string
}

// SidebarSortInput configures sidebar sort mode and optional manual room ordering.
type SidebarSortInput struct {
	SortMode       httpapi.RoomSidebarSortMode
	HasManualOrder bool
	ManualRoomIDs  []string
	ManualAgentIDs []string
}

// SidebarCollapseInput configures collapsing or expanding a sidebar section.
type SidebarCollapseInput struct {
	Section   string
	Collapsed bool
}

// SidebarPinInput configures pinning, unpinning, or reordering pinned sidebar rooms.
type SidebarPinInput struct {
	RoomIDs   []string
	AgentIDs  []string
	Pinned    bool
	OrderOnly bool
}

// GetRoomSidebarOrganizationDetail returns the Sponsor's sidebar organization
// layout together with accessible sidebar Room summaries in one Tenant.
func (s *Service) GetRoomSidebarOrganizationDetail(
	ctx context.Context,
	accountID, tenantID string,
) (SidebarOrganizationDetail, error) {
	state, err := s.RoomSidebarOrganization(ctx, accountID, tenantID)
	if err != nil {
		return SidebarOrganizationDetail{}, err
	}
	rooms, err := listAccessibleSidebarRooms(ctx, s.queries, accountID, tenantID)
	if err != nil {
		return SidebarOrganizationDetail{}, err
	}
	return SidebarOrganizationDetail{
		State: state,
		Rooms: rooms,
	}, nil
}

// CreateSidebarCustomSection atomically creates a custom sidebar section, optionally
// assigning validated Rooms or Sponsor-owned Agents' Direct Rooms, while preserving
// all unrelated sections, pins, and ordering.
func (s *Service) CreateSidebarCustomSection(
	ctx context.Context,
	actor SidebarAgentActor,
	input SidebarGroupCreateInput,
) (SidebarOrganizationDetail, error) {
	name := strings.TrimSpace(input.Name)
	if !isValidSidebarCustomSectionName(name) {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	explicitID := strings.TrimSpace(input.ID)
	if explicitID != "" && (utf8.RuneCountInString(explicitID) > MaxSidebarSectionIDRunes || hasControlRune(explicitID)) {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}

	reqHash := sidebarOperationHash("sidebar.group.create", actor.TenantID, actor.SponsorAccount, map[string]any{
		"id":        explicitID,
		"name":      name,
		"room_ids":  input.RoomIDs,
		"agent_ids": input.AgentIDs,
		"collapsed": input.Collapsed,
	})

	return s.mutateSidebarOrganizationTx(
		ctx,
		actor,
		"sidebar.group.create",
		reqHash,
		func(ctx context.Context, queries *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error) {
			if len(org.CustomSections) >= MaxSidebarCustomSections {
				return "", nil, ErrInvalidSidebarOrganization
			}
			sectionID := explicitID
			if sectionID == "" {
				generated, err := generateSidebarSectionID(org.CustomSections)
				if err != nil {
					return "", nil, err
				}
				sectionID = generated
			} else if findCustomSectionByID(org.CustomSections, sectionID) >= 0 {
				return "", nil, ErrSidebarGroupAlreadyExists
			}

			resolvedRooms, err := resolveSidebarTargetRoomsTx(ctx, queries, actor, input.RoomIDs, input.AgentIDs)
			if err != nil {
				return "", nil, err
			}
			removeRoomsFromAllCustomSections(org, resolvedRooms)
			org.CustomSections = append(org.CustomSections, httpapi.RoomSidebarCustomSection{
				Id:      sectionID,
				Name:    name,
				RoomIds: resolvedRooms,
			})
			if input.Collapsed {
				if org.CollapsedSections == nil {
					org.CollapsedSections = map[string]bool{}
				}
				org.CollapsedSections["custom:"+sectionID] = true
			}
			return sectionID, resolvedRooms, nil
		},
	)
}

// RenameSidebarCustomSection atomically renames an existing custom sidebar section
// while preserving its ID, room memberships, collapsed state, and all other sections.
func (s *Service) RenameSidebarCustomSection(
	ctx context.Context,
	actor SidebarAgentActor,
	input SidebarGroupRenameInput,
) (SidebarOrganizationDetail, error) {
	group := strings.TrimSpace(input.Group)
	name := strings.TrimSpace(input.Name)
	if group == "" || hasControlRune(group) || !isValidSidebarCustomSectionName(name) {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	reqHash := sidebarOperationHash("sidebar.group.rename", actor.TenantID, actor.SponsorAccount, map[string]any{
		"group": group,
		"name":  name,
	})
	return s.mutateSidebarOrganizationTx(
		ctx,
		actor,
		"sidebar.group.rename",
		reqHash,
		func(_ context.Context, _ *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error) {
			idx, err := findCustomSectionIndex(org.CustomSections, group)
			if err != nil {
				return "", nil, err
			}
			org.CustomSections[idx].Name = name
			return org.CustomSections[idx].Id, nil, nil
		},
	)
}

// DeleteSidebarCustomSection removes only the custom sidebar section container and
// its collapsed marker; underlying Rooms are never deleted, archived, or left.
func (s *Service) DeleteSidebarCustomSection(
	ctx context.Context,
	actor SidebarAgentActor,
	input SidebarGroupDeleteInput,
) (SidebarOrganizationDetail, error) {
	group := strings.TrimSpace(input.Group)
	if group == "" || hasControlRune(group) {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	reqHash := sidebarOperationHash("sidebar.group.delete", actor.TenantID, actor.SponsorAccount, map[string]any{
		"group": group,
	})
	return s.mutateSidebarOrganizationTx(
		ctx,
		actor,
		"sidebar.group.delete",
		reqHash,
		func(_ context.Context, _ *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error) {
			idx, err := findCustomSectionIndex(org.CustomSections, group)
			if err != nil {
				return "", nil, err
			}
			removedID := org.CustomSections[idx].Id
			org.CustomSections = slices.Delete(org.CustomSections, idx, idx+1)
			delete(org.CollapsedSections, "custom:"+removedID)
			return removedID, nil, nil
		},
	)
}

// AddRoomsToSidebarCustomSection atomically moves validated Rooms and Sponsor-owned
// Agents' Direct Rooms into the named custom sidebar section.
func (s *Service) AddRoomsToSidebarCustomSection(
	ctx context.Context,
	actor SidebarAgentActor,
	input SidebarGroupRoomsInput,
) (SidebarOrganizationDetail, error) {
	group := strings.TrimSpace(input.Group)
	if group == "" || hasControlRune(group) || (len(input.RoomIDs) == 0 && len(input.AgentIDs) == 0) {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	reqHash := sidebarOperationHash("sidebar.group.add_rooms", actor.TenantID, actor.SponsorAccount, map[string]any{
		"group":     group,
		"room_ids":  input.RoomIDs,
		"agent_ids": input.AgentIDs,
	})
	return s.mutateSidebarOrganizationTx(
		ctx,
		actor,
		"sidebar.group.add_rooms",
		reqHash,
		func(ctx context.Context, queries *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error) {
			idx, err := findCustomSectionIndex(org.CustomSections, group)
			if err != nil {
				return "", nil, err
			}
			resolvedRooms, err := resolveSidebarTargetRoomsTx(ctx, queries, actor, input.RoomIDs, input.AgentIDs)
			if err != nil {
				return "", nil, err
			}
			if len(resolvedRooms) == 0 {
				return "", nil, ErrInvalidSidebarOrganization
			}
			targetID := org.CustomSections[idx].Id
			removeRoomsFromOtherCustomSections(org, targetID, resolvedRooms)
			existing := make(map[string]struct{}, len(org.CustomSections[idx].RoomIds))
			for _, id := range org.CustomSections[idx].RoomIds {
				existing[id] = struct{}{}
			}
			for _, roomID := range resolvedRooms {
				if _, present := existing[roomID]; present {
					continue
				}
				existing[roomID] = struct{}{}
				org.CustomSections[idx].RoomIds = append(org.CustomSections[idx].RoomIds, roomID)
			}
			return targetID, resolvedRooms, nil
		},
	)
}

// RemoveRoomsFromSidebarCustomSection atomically removes Rooms and Sponsor-owned
// Agents' Direct Rooms from a custom sidebar section without deleting the Rooms.
func (s *Service) RemoveRoomsFromSidebarCustomSection(
	ctx context.Context,
	actor SidebarAgentActor,
	input SidebarGroupRoomsInput,
) (SidebarOrganizationDetail, error) {
	group := strings.TrimSpace(input.Group)
	if group == "" || hasControlRune(group) || (len(input.RoomIDs) == 0 && len(input.AgentIDs) == 0) {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	reqHash := sidebarOperationHash("sidebar.group.remove_rooms", actor.TenantID, actor.SponsorAccount, map[string]any{
		"group":     group,
		"room_ids":  input.RoomIDs,
		"agent_ids": input.AgentIDs,
	})
	return s.mutateSidebarOrganizationTx(
		ctx,
		actor,
		"sidebar.group.remove_rooms",
		reqHash,
		func(ctx context.Context, queries *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error) {
			idx, err := findCustomSectionIndex(org.CustomSections, group)
			if err != nil {
				return "", nil, err
			}
			resolvedRooms, err := resolveSidebarTargetRoomsTx(ctx, queries, actor, input.RoomIDs, input.AgentIDs)
			if err != nil {
				return "", nil, err
			}
			if len(resolvedRooms) == 0 {
				return "", nil, ErrInvalidSidebarOrganization
			}
			removeSet := make(map[string]struct{}, len(resolvedRooms))
			for _, id := range resolvedRooms {
				removeSet[id] = struct{}{}
			}
			kept := make([]string, 0, len(org.CustomSections[idx].RoomIds))
			for _, id := range org.CustomSections[idx].RoomIds {
				if _, drop := removeSet[id]; !drop {
					kept = append(kept, id)
				}
			}
			org.CustomSections[idx].RoomIds = kept
			return org.CustomSections[idx].Id, resolvedRooms, nil
		},
	)
}

// SetSidebarSortMode atomically updates the sidebar sort mode and optionally sets
// validated manual room ordering while preserving all custom sections and pins.
func (s *Service) SetSidebarSortMode(
	ctx context.Context,
	actor SidebarAgentActor,
	input SidebarSortInput,
) (SidebarOrganizationDetail, error) {
	if !input.SortMode.Valid() {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	reqHash := sidebarOperationHash("sidebar.sort", actor.TenantID, actor.SponsorAccount, map[string]any{
		"sort_mode":        input.SortMode,
		"has_manual_order": input.HasManualOrder,
		"manual_room_ids":  input.ManualRoomIDs,
		"manual_agent_ids": input.ManualAgentIDs,
	})
	return s.mutateSidebarOrganizationTx(
		ctx,
		actor,
		"sidebar.sort",
		reqHash,
		func(ctx context.Context, queries *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error) {
			org.SortMode = input.SortMode
			var resolvedRooms []string
			if input.HasManualOrder {
				var err error
				resolvedRooms, err = resolveSidebarTargetRoomsTx(ctx, queries, actor, input.ManualRoomIDs, input.ManualAgentIDs)
				if err != nil {
					return "", nil, err
				}
				org.ManualOrder = resolvedRooms
			}
			return "", resolvedRooms, nil
		},
	)
}

// SetSidebarSectionCollapsed atomically collapses or expands one built-in or custom
// sidebar section while preserving all other organization settings.
func (s *Service) SetSidebarSectionCollapsed(
	ctx context.Context,
	actor SidebarAgentActor,
	input SidebarCollapseInput,
) (SidebarOrganizationDetail, error) {
	rawSection := strings.TrimSpace(input.Section)
	if rawSection == "" || utf8.RuneCountInString(rawSection) > MaxSidebarCollapsedKeyRunes || hasControlRune(rawSection) {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	reqHash := sidebarOperationHash("sidebar.collapse", actor.TenantID, actor.SponsorAccount, map[string]any{
		"section":   rawSection,
		"collapsed": input.Collapsed,
	})
	return s.mutateSidebarOrganizationTx(
		ctx,
		actor,
		"sidebar.collapse",
		reqHash,
		func(_ context.Context, _ *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error) {
			key, affectedID, err := resolveCollapseSectionKey(org.CustomSections, rawSection)
			if err != nil {
				return "", nil, err
			}
			if org.CollapsedSections == nil {
				org.CollapsedSections = map[string]bool{}
			}
			if input.Collapsed {
				org.CollapsedSections[key] = true
			} else {
				delete(org.CollapsedSections, key)
			}
			return affectedID, nil, nil
		},
	)
}

// SetSidebarRoomPins atomically pins, unpins, or reorders pinned Rooms and
// Sponsor-owned Agents' Direct Rooms across room_member_states and
// room_sidebar_organizations.pinned_order.
func (s *Service) SetSidebarRoomPins(
	ctx context.Context,
	actor SidebarAgentActor,
	input SidebarPinInput,
) (SidebarOrganizationDetail, error) {
	if len(input.RoomIDs) == 0 && len(input.AgentIDs) == 0 {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	reqHash := sidebarOperationHash("sidebar.pin", actor.TenantID, actor.SponsorAccount, map[string]any{
		"room_ids":   input.RoomIDs,
		"agent_ids":  input.AgentIDs,
		"pinned":     input.Pinned,
		"order_only": input.OrderOnly,
	})
	return s.mutateSidebarOrganizationTx(
		ctx,
		actor,
		"sidebar.pin",
		reqHash,
		func(ctx context.Context, queries *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error) {
			resolvedRooms, err := resolveSidebarTargetRoomsTx(ctx, queries, actor, input.RoomIDs, input.AgentIDs)
			if err != nil {
				return "", nil, err
			}
			if len(resolvedRooms) == 0 {
				return "", nil, ErrInvalidSidebarOrganization
			}
			if !input.OrderOnly {
				for _, roomID := range resolvedRooms {
					authority, authErr := queries.GetRoomReadStateAuthority(ctx, store.GetRoomReadStateAuthorityParams{
						ID:        roomID,
						AccountID: textValue(actor.SponsorAccount),
					})
					if errors.Is(authErr, pgx.ErrNoRows) || (authErr == nil && authority.TenantID != actor.TenantID) {
						return "", nil, ErrSidebarRoomNotAccessible
					}
					if authErr != nil {
						return "", nil, authErr
					}
					if _, pinErr := queries.SetRoomMemberPin(ctx, store.SetRoomMemberPinParams{
						RoomID:  roomID,
						ActorID: authority.ActorID,
						Pinned:  input.Pinned,
					}); pinErr != nil {
						return "", nil, pinErr
					}
					if invErr := realtime.Invalidate(ctx, queries, realtime.Invalidation{
						TenantID: authority.TenantID,
						Resource: realtime.InvalidateRoom,
						ID:       roomID,
						RoomSeq:  authority.NextRoomSeq,
					}); invErr != nil {
						return "", nil, invErr
					}
				}
			}

			targetSet := make(map[string]struct{}, len(resolvedRooms))
			for _, id := range resolvedRooms {
				targetSet[id] = struct{}{}
			}
			remaining := make([]string, 0, len(org.PinnedOrder))
			for _, existing := range org.PinnedOrder {
				if _, matched := targetSet[existing]; !matched {
					remaining = append(remaining, existing)
				}
			}
			if input.OrderOnly || input.Pinned {
				org.PinnedOrder = append(append([]string(nil), resolvedRooms...), remaining...)
			} else {
				org.PinnedOrder = remaining
			}
			return "", resolvedRooms, nil
		},
	)
}

func (s *Service) mutateSidebarOrganizationTx(
	ctx context.Context,
	actor SidebarAgentActor,
	opName string,
	reqHash []byte,
	mutate func(ctx context.Context, queries *store.Queries, org *httpapi.RoomSidebarOrganization) (string, []string, error),
) (SidebarOrganizationDetail, error) {
	if strings.TrimSpace(actor.TenantID) == "" ||
		strings.TrimSpace(actor.SponsorAccount) == "" ||
		strings.TrimSpace(actor.SponsorActorID) == "" {
		return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return SidebarOrganizationDetail{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	opID := strings.TrimSpace(actor.OperationID)
	if opID != "" && actor.Principal != nil {
		receipt, found, lookupErr := agentauth.LookupReceipt(ctx, tx, actor.Principal, opName, opID, reqHash)
		if errors.Is(lookupErr, agentauth.ErrReceiptConflict) {
			return SidebarOrganizationDetail{}, ErrSidebarIdempotencyConflict
		}
		if errors.Is(lookupErr, agentauth.ErrInvalid) {
			return SidebarOrganizationDetail{}, ErrInvalidSidebarOrganization
		}
		if lookupErr != nil {
			return SidebarOrganizationDetail{}, lookupErr
		}
		if found {
			var replayed SidebarOrganizationDetail
			if unmarshalErr := json.Unmarshal(receipt.Body, &replayed); unmarshalErr != nil {
				return SidebarOrganizationDetail{}, unmarshalErr
			}
			replayed.Replayed = true
			return replayed, nil
		}
	}

	queries := s.queries.WithTx(tx)
	if err := queries.AcquireAdvisoryTransactionLock(ctx, sidebarOrganizationLockKey(actor.TenantID, actor.SponsorAccount)); err != nil {
		return SidebarOrganizationDetail{}, err
	}

	org, err := readSidebarOrganizationInTx(ctx, queries, actor.SponsorAccount, actor.TenantID)
	if err != nil {
		return SidebarOrganizationDetail{}, err
	}

	affectedSectionID, resolvedRoomIDs, err := mutate(ctx, queries, &org)
	if err != nil {
		return SidebarOrganizationDetail{}, err
	}

	normalized, err := NormalizeSidebarOrganization(org)
	if err != nil {
		return SidebarOrganizationDetail{}, err
	}
	state, err := upsertSidebarOrganizationInTx(ctx, queries, actor.SponsorAccount, actor.TenantID, normalized)
	if err != nil {
		return SidebarOrganizationDetail{}, err
	}

	rooms, err := listAccessibleSidebarRooms(ctx, queries, actor.SponsorAccount, actor.TenantID)
	if err != nil {
		return SidebarOrganizationDetail{}, err
	}

	detail := SidebarOrganizationDetail{
		State:             state,
		Rooms:             rooms,
		AffectedSectionID: affectedSectionID,
		ResolvedRoomIDs:   resolvedRoomIDs,
	}

	if opID != "" && actor.Principal != nil {
		receiptBody, marshalErr := json.Marshal(detail)
		if marshalErr != nil {
			return SidebarOrganizationDetail{}, marshalErr
		}
		resourceID := affectedSectionID
		if resourceID == "" {
			resourceID = actor.TenantID
		}
		if saveErr := agentauth.SaveReceipt(ctx, tx, actor.Principal, opName, opID, reqHash, agentauth.Receipt{
			ResourceID: resourceID,
			Body:       receiptBody,
		}); saveErr != nil {
			return SidebarOrganizationDetail{}, saveErr
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return SidebarOrganizationDetail{}, err
	}
	return detail, nil
}

func readSidebarOrganizationInTx(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID string,
) (httpapi.RoomSidebarOrganization, error) {
	row, err := queries.GetRoomSidebarOrganization(ctx, store.GetRoomSidebarOrganizationParams{
		AccountID: accountID,
		TenantID:  tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return DefaultSidebarOrganization(), nil
	}
	if err != nil {
		return httpapi.RoomSidebarOrganization{}, err
	}
	var stored httpapi.RoomSidebarOrganization
	if err := json.Unmarshal(row.Organization, &stored); err != nil {
		return httpapi.RoomSidebarOrganization{}, err
	}
	normalized, normErr := NormalizeSidebarOrganization(stored)
	if normErr != nil {
		normalized = DefaultSidebarOrganization()
	}
	return normalized, nil
}

func resolveSidebarTargetRoomsTx(
	ctx context.Context,
	queries *store.Queries,
	actor SidebarAgentActor,
	roomIDs, agentIDs []string,
) ([]string, error) {
	resolved := make([]string, 0, len(roomIDs)+len(agentIDs))
	seen := make(map[string]struct{}, len(roomIDs)+len(agentIDs))

	appendValidatedRoom := func(roomID string) error {
		trimmed := strings.TrimSpace(roomID)
		if trimmed == "" || utf8.RuneCountInString(trimmed) > MaxSidebarRoomIDRunes || hasControlRune(trimmed) {
			return ErrInvalidSidebarOrganization
		}
		if _, dup := seen[trimmed]; dup {
			return nil
		}
		room, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
			ID:        trimmed,
			AccountID: textValue(actor.SponsorAccount),
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrSidebarRoomNotAccessible
		}
		if err != nil {
			return err
		}
		if room.TenantID != actor.TenantID || room.DeletionStartedAt.Valid || room.SideChatOfRoomID.Valid {
			return ErrSidebarRoomNotAccessible
		}
		seen[trimmed] = struct{}{}
		resolved = append(resolved, trimmed)
		return nil
	}

	for _, rawRoomID := range roomIDs {
		if err := appendValidatedRoom(rawRoomID); err != nil {
			return nil, err
		}
	}

	for _, rawAgentID := range agentIDs {
		agentID := strings.TrimSpace(rawAgentID)
		if agentID == "" || utf8.RuneCountInString(agentID) > MaxSidebarRoomIDRunes || hasControlRune(agentID) {
			return nil, ErrInvalidSidebarOrganization
		}
		directRoomID, err := resolveSponsorAgentDirectRoomTx(ctx, queries, actor, agentID)
		if err != nil {
			return nil, err
		}
		if err := appendValidatedRoom(directRoomID); err != nil {
			if errors.Is(err, ErrSidebarRoomNotAccessible) {
				return nil, ErrSidebarAgentNotAccessible
			}
			return nil, err
		}
	}
	return resolved, nil
}

func resolveSponsorAgentDirectRoomTx(
	ctx context.Context,
	queries *store.Queries,
	actor SidebarAgentActor,
	rawAgentID string,
) (string, error) {
	reg, err := queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
		ActorID:  rawAgentID,
		TenantID: actor.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		byExternal, extErr := queries.GetActiveAgentRegistrationByExternalID(ctx, textValue(rawAgentID))
		if errors.Is(extErr, pgx.ErrNoRows) || (extErr == nil && byExternal.TenantID != actor.TenantID) {
			return "", ErrSidebarAgentNotAccessible
		}
		if extErr != nil {
			return "", extErr
		}
		reg, err = queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
			ActorID:  byExternal.ActorID,
			TenantID: actor.TenantID,
		})
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrSidebarAgentNotAccessible
	}
	if err != nil {
		return "", err
	}
	if reg.Status != "active" {
		return "", ErrSidebarAgentNotAccessible
	}
	ownedBySponsor := reg.CreatedByActorID == actor.SponsorActorID ||
		(reg.RepresentedHumanActorID.Valid && reg.RepresentedHumanActorID.String == actor.SponsorActorID)
	if !ownedBySponsor {
		return "", ErrSidebarAgentNotAccessible
	}
	directParams := store.GetCurrentDirectRoomParams{
		TenantID:     actor.TenantID,
		HumanActorID: actor.SponsorActorID,
		AgentActorID: reg.ActorID,
	}
	roomID, err := queries.GetCurrentDirectRoom(ctx, directParams)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrSidebarAgentNotAccessible
	}
	if err != nil {
		return "", err
	}
	return roomID, nil
}

func listAccessibleSidebarRooms(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID string,
) ([]SidebarRoomSummary, error) {
	summaries := make([]SidebarRoomSummary, 0, 32)
	cursor := ""
	for len(summaries) < maxSidebarSummaryRooms {
		remaining := maxSidebarSummaryRooms - len(summaries)
		limit := min(remaining, sidebarRoomPageLimit)
		rows, err := queries.ListRoomsForTenantAccount(ctx, store.ListRoomsForTenantAccountParams{
			TenantID:  tenantID,
			AccountID: accountID,
			Cursor:    cursor,
			PageLimit: int32(limit),
		})
		if err != nil {
			return nil, err
		}
		if len(rows) == 0 {
			break
		}
		for _, row := range rows {
			kind := "group"
			if row.IsDirect {
				kind = "direct"
			} else if row.IsThread {
				kind = "thread"
			}
			name := strings.TrimSpace(row.Name)
			if name == "" && row.IsDirect {
				name = strings.TrimSpace(row.DirectPeerDisplayName)
			}
			summaries = append(summaries, SidebarRoomSummary{
				RoomID:             row.ID,
				Name:               name,
				Kind:               kind,
				DirectAgentActorID: strings.TrimSpace(row.DirectPeerID),
				Pinned:             row.PinnedAt.Valid,
			})
		}
		if len(rows) < limit {
			break
		}
		cursor = rows[len(rows)-1].ID
	}
	return summaries, nil
}

func findCustomSectionByID(sections []httpapi.RoomSidebarCustomSection, id string) int {
	for i := range sections {
		if sections[i].Id == id {
			return i
		}
	}
	return -1
}

func findCustomSectionIndex(sections []httpapi.RoomSidebarCustomSection, selector string) (int, error) {
	if idx := findCustomSectionByID(sections, selector); idx >= 0 {
		return idx, nil
	}
	matched := -1
	for i := range sections {
		if strings.EqualFold(sections[i].Name, selector) {
			if matched >= 0 {
				return -1, ErrSidebarGroupNameAmbiguous
			}
			matched = i
		}
	}
	if matched < 0 {
		return -1, ErrSidebarGroupNotFound
	}
	return matched, nil
}

func resolveCollapseSectionKey(sections []httpapi.RoomSidebarCustomSection, selector string) (string, string, error) {
	lower := strings.ToLower(selector)
	if _, ok := builtinSidebarSectionKeys[lower]; ok {
		return lower, "", nil
	}
	if customID, ok := strings.CutPrefix(selector, "custom:"); ok {
		if idx := findCustomSectionByID(sections, strings.TrimSpace(customID)); idx >= 0 {
			return "custom:" + sections[idx].Id, sections[idx].Id, nil
		}
		return "", "", ErrSidebarGroupNotFound
	}
	idx, err := findCustomSectionIndex(sections, selector)
	if err != nil {
		return "", "", err
	}
	return "custom:" + sections[idx].Id, sections[idx].Id, nil
}

func removeRoomsFromAllCustomSections(org *httpapi.RoomSidebarOrganization, roomIDs []string) {
	removeRoomsFromOtherCustomSections(org, "", roomIDs)
}

func removeRoomsFromOtherCustomSections(org *httpapi.RoomSidebarOrganization, keepSectionID string, roomIDs []string) {
	if len(roomIDs) == 0 {
		return
	}
	drop := make(map[string]struct{}, len(roomIDs))
	for _, id := range roomIDs {
		drop[id] = struct{}{}
	}
	for i := range org.CustomSections {
		if keepSectionID != "" && org.CustomSections[i].Id == keepSectionID {
			continue
		}
		kept := make([]string, 0, len(org.CustomSections[i].RoomIds))
		for _, id := range org.CustomSections[i].RoomIds {
			if _, ok := drop[id]; !ok {
				kept = append(kept, id)
			}
		}
		org.CustomSections[i].RoomIds = kept
	}
}

func generateSidebarSectionID(existing []httpapi.RoomSidebarCustomSection) (string, error) {
	var raw [8]byte
	for range 8 {
		if _, err := rand.Read(raw[:]); err != nil {
			return "", err
		}
		candidate := "sec_" + hex.EncodeToString(raw[:])
		if findCustomSectionByID(existing, candidate) < 0 {
			return candidate, nil
		}
	}
	return "", errors.New("could not allocate unique sidebar section id")
}

func sidebarOperationHash(opName, tenantID, accountID string, payload any) []byte {
	raw, _ := json.Marshal(map[string]any{
		"op":         opName,
		"tenant_id":  tenantID,
		"account_id": accountID,
		"payload":    payload,
	})
	sum := sha256.Sum256(raw)
	return sum[:]
}
