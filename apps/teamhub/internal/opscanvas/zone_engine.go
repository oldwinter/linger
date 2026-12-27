package opscanvas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

type projectZoneEngine struct {
	store     *sidecarStore
	resolver  ZoneContextResolver
	publisher EventPublisher
	logger    *slog.Logger
	now       func() time.Time
}

func newProjectZoneEngine(
	store *sidecarStore,
	resolver ZoneContextResolver,
	publisher EventPublisher,
	logger *slog.Logger,
	now func() time.Time,
) *projectZoneEngine {
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &projectZoneEngine{
		store:     store,
		resolver:  resolver,
		publisher: publisher,
		logger:    logger,
		now:       now,
	}
}

func (e *projectZoneEngine) publishUpdate(ctx context.Context, tenantID string) {
	if e != nil && e.publisher != nil && strings.TrimSpace(tenantID) != "" {
		e.publisher(ctx, tenantID)
	}
}

// ListZonesForAccount lists Project Context Zones owned by scope.AccountID in scope.TenantID.
func (e *projectZoneEngine) ListZonesForAccount(scope Scope, includeArchived bool) ([]ProjectZone, error) {
	var out []ProjectZone
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		out = make([]ProjectZone, 0, len(state.Zones))
		for _, z := range state.Zones {
			if z.AccountID != scope.AccountID {
				continue
			}
			if !includeArchived && z.ArchivedAt != nil {
				continue
			}
			out = append(out, z.toDomain(scope.TenantID))
		}
		sortProjectZones(out)
		return nil
	})
	return out, err
}

// Create validates title, color, caller visibility of member rooms/agents, and
// same-tenant read/ownership authorization of all sharedWikiRefs before
// persisting a new Project Context Zone (or replaying by operationId).
func (e *projectZoneEngine) Create(
	ctx context.Context,
	scope Scope,
	input CreateProjectZoneInput,
	visibleNodes map[string]Node,
) (ProjectZoneCreateResult, error) {
	opID := strings.TrimSpace(input.OperationID)
	if opID != "" && (len(opID) > MaxOperationIDLength || !operationIDPattern.MatchString(opID)) {
		return ProjectZoneCreateResult{}, fmt.Errorf("%w: operationId must match ^[A-Za-z0-9][A-Za-z0-9._:-]*$ (max %d chars)", ErrInvalidInput, MaxOperationIDLength)
	}
	title, err := validateZoneTitle(input.Title)
	if err != nil {
		return ProjectZoneCreateResult{}, err
	}
	color, err := validateZoneColor(input.Color)
	if err != nil {
		return ProjectZoneCreateResult{}, err
	}
	roomIDs, err := normalizeAndCheckZoneMembers(ZoneMemberKindRoom, input.MemberRoomIDs, MaxZoneMemberRooms, visibleNodes)
	if err != nil {
		return ProjectZoneCreateResult{}, err
	}
	agentIDs, err := normalizeAndCheckZoneMembers(ZoneMemberKindAgent, input.MemberAgentIDs, MaxZoneMemberAgents, visibleNodes)
	if err != nil {
		return ProjectZoneCreateResult{}, err
	}
	refs, err := e.authorizeZoneWikiRefs(ctx, scope, input.SharedWikiRefs)
	if err != nil {
		return ProjectZoneCreateResult{}, err
	}

	var result ProjectZoneCreateResult
	err = e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()

		if opID != "" {
			for _, existing := range state.Zones {
				if existing.AccountID == scope.AccountID && existing.OperationID == opID {
					if !sameZoneCreatePayload(existing, title, color, refs, roomIDs, agentIDs) {
						return fmt.Errorf("%w: operationId %q was already used for a different project zone", ErrIdempotencyConflict, opID)
					}
					result = ProjectZoneCreateResult{
						Zone:             existing.toDomain(scope.TenantID),
						IdempotentReplay: true,
					}
					return nil
				}
			}
		}

		activeTenantCount := 0
		activeAccountCount := 0
		for _, z := range state.Zones {
			if z.ArchivedAt == nil {
				activeTenantCount++
				if z.AccountID == scope.AccountID {
					activeAccountCount++
				}
			}
		}
		if activeAccountCount >= MaxProjectZonesPerAccount {
			return fmt.Errorf("%w: account has reached %d active project zones", ErrZoneLimitExceeded, MaxProjectZonesPerAccount)
		}
		if activeTenantCount >= MaxProjectZonesPerTenant {
			return fmt.Errorf("%w: tenant has reached %d active project zones", ErrZoneLimitExceeded, MaxProjectZonesPerTenant)
		}

		zone := persistedProjectZone{
			ZoneID:         newRandomHexID("pzone"),
			AccountID:      scope.AccountID,
			HumanActorID:   scope.HumanActorID,
			OperationID:    opID,
			Title:          title,
			Color:          color,
			SharedWikiRefs: refs,
			MemberRoomIDs:  roomIDs,
			MemberAgentIDs: agentIDs,
			Paused:         false,
			CreatedAt:      now,
			UpdatedAt:      now,
		}
		state.Zones = append(state.Zones, zone)
		if err := e.store.writeZonesStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		result = ProjectZoneCreateResult{
			Zone:             zone.toDomain(scope.TenantID),
			IdempotentReplay: false,
		}
		return nil
	})
	if err != nil {
		return ProjectZoneCreateResult{}, err
	}
	if !result.IdempotentReplay {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return result, nil
}

// Update atomically updates metadata, sharedWikiRefs, or member lists on an
// active non-archived Project Context Zone owned by scope.AccountID and
// returns any room or agent member IDs removed by the update.
func (e *projectZoneEngine) Update(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input UpdateProjectZoneInput,
	visibleNodes map[string]Node,
) (ProjectZone, []string, []string, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !validEndpointRawID(zoneID) {
		return ProjectZone{}, nil, nil, fmt.Errorf("%w: invalid zoneId", ErrInvalidInput)
	}
	if input.Title == nil && input.Color == nil && input.SharedWikiRefs == nil &&
		input.MemberRoomIDs == nil && input.MemberAgentIDs == nil {
		return ProjectZone{}, nil, nil, fmt.Errorf("%w: at least one field must be provided for zone update", ErrInvalidInput)
	}

	var (
		nextTitle    *string
		nextColor    *string
		nextRefs     *[]ZoneWikiRef
		nextRoomIDs  *[]string
		nextAgentIDs *[]string
	)
	if input.Title != nil {
		v, err := validateZoneTitle(*input.Title)
		if err != nil {
			return ProjectZone{}, nil, nil, err
		}
		nextTitle = &v
	}
	if input.Color != nil {
		v, err := validateZoneColor(*input.Color)
		if err != nil {
			return ProjectZone{}, nil, nil, err
		}
		nextColor = &v
	}
	if input.MemberRoomIDs != nil {
		v, err := normalizeAndCheckZoneMembers(ZoneMemberKindRoom, *input.MemberRoomIDs, MaxZoneMemberRooms, visibleNodes)
		if err != nil {
			return ProjectZone{}, nil, nil, err
		}
		nextRoomIDs = &v
	}
	if input.MemberAgentIDs != nil {
		v, err := normalizeAndCheckZoneMembers(ZoneMemberKindAgent, *input.MemberAgentIDs, MaxZoneMemberAgents, visibleNodes)
		if err != nil {
			return ProjectZone{}, nil, nil, err
		}
		nextAgentIDs = &v
	}
	if input.SharedWikiRefs != nil {
		v, err := e.authorizeZoneWikiRefs(ctx, scope, *input.SharedWikiRefs)
		if err != nil {
			return ProjectZone{}, nil, nil, err
		}
		nextRefs = &v
	}

	var (
		updated         ProjectZone
		removedRoomIDs  []string
		removedAgentIDs []string
	)
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		z := &state.Zones[idx]
		if z.ArchivedAt != nil {
			return ErrZoneArchived
		}
		if nextTitle != nil {
			z.Title = *nextTitle
		}
		if nextColor != nil {
			z.Color = *nextColor
		}
		if nextRefs != nil {
			z.SharedWikiRefs = *nextRefs
		}
		if nextRoomIDs != nil {
			removedRoomIDs = diffRemovedStrings(z.MemberRoomIDs, *nextRoomIDs)
			z.MemberRoomIDs = *nextRoomIDs
		}
		if nextAgentIDs != nil {
			removedAgentIDs = diffRemovedStrings(z.MemberAgentIDs, *nextAgentIDs)
			z.MemberAgentIDs = *nextAgentIDs
		}
		z.UpdatedAt = e.now().UTC()
		if err := e.store.writeZonesStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		updated = z.toDomain(scope.TenantID)
		return nil
	})
	if err != nil {
		return ProjectZone{}, nil, nil, err
	}
	e.publishUpdate(ctx, scope.TenantID)
	return updated, removedRoomIDs, removedAgentIDs, nil
}

// Delete removes a Project Context Zone owned by scope.AccountID, immediately
// revoking all shared context slots contributed by the zone while preserving
// 100% of underlying rooms, messages, agents, and memory records. It also
// returns the deleted zone snapshot so callers can cancel pending handoffs.
func (e *projectZoneEngine) Delete(ctx context.Context, scope Scope, zoneID string) (DeleteProjectZoneResult, ProjectZone, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !validEndpointRawID(zoneID) {
		return DeleteProjectZoneResult{}, ProjectZone{}, fmt.Errorf("%w: invalid zoneId", ErrInvalidInput)
	}
	var (
		res     DeleteProjectZoneResult
		removed ProjectZone
	)
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		target := state.Zones[idx]
		removed = target.toDomain(scope.TenantID)
		revokedMembers := 0
		revokedSlots := 0
		if target.ArchivedAt == nil {
			revokedMembers = len(target.MemberRoomIDs) + len(target.MemberAgentIDs)
			revokedSlots = revokedMembers * effectiveZoneRefsPerMember(len(target.SharedWikiRefs))
		}
		state.Zones = append(state.Zones[:idx], state.Zones[idx+1:]...)
		if err := e.store.writeZonesStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		res = DeleteProjectZoneResult{
			ZoneID:             zoneID,
			Deleted:            true,
			RevokedMemberCount: revokedMembers,
			RevokedSlotCount:   revokedSlots,
		}
		return nil
	})
	if err != nil {
		return DeleteProjectZoneResult{}, ProjectZone{}, err
	}
	e.publishUpdate(ctx, scope.TenantID)
	return res, removed, nil
}

// AddMember drags a visible Room or Agent into an active non-archived zone,
// dynamically mounting the zone's read-only sharedWikiRefs for that member.
func (e *projectZoneEngine) AddMember(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input ZoneMemberMutationInput,
	visibleNodes map[string]Node,
) (ZoneMemberMutationResult, error) {
	zoneID = strings.TrimSpace(zoneID)
	memberID := strings.TrimSpace(input.ID)
	if !validEndpointRawID(zoneID) || !ValidZoneMemberKind(input.Kind) || !validEndpointRawID(memberID) {
		return ZoneMemberMutationResult{}, fmt.Errorf("%w: invalid zoneId or member target", ErrInvalidInput)
	}
	if !isZoneMemberVisible(visibleNodes, input.Kind, memberID) {
		return ZoneMemberMutationResult{}, fmt.Errorf("%w: %s:%s", ErrNodeNotFound, input.Kind, memberID)
	}

	var res ZoneMemberMutationResult
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		z := &state.Zones[idx]
		if z.ArchivedAt != nil {
			return ErrZoneArchived
		}
		changed := false
		switch input.Kind {
		case ZoneMemberKindRoom:
			if !containsString(z.MemberRoomIDs, memberID) {
				if len(z.MemberRoomIDs) >= MaxZoneMemberRooms {
					return fmt.Errorf("%w: zone room member limit (%d) exceeded", ErrInvalidInput, MaxZoneMemberRooms)
				}
				z.MemberRoomIDs = sortUnique(append(z.MemberRoomIDs, memberID))
				changed = true
			}
		case ZoneMemberKindAgent:
			if !containsString(z.MemberAgentIDs, memberID) {
				if len(z.MemberAgentIDs) >= MaxZoneMemberAgents {
					return fmt.Errorf("%w: zone agent member limit (%d) exceeded", ErrInvalidInput, MaxZoneMemberAgents)
				}
				z.MemberAgentIDs = sortUnique(append(z.MemberAgentIDs, memberID))
				changed = true
			}
		}
		if changed {
			z.UpdatedAt = e.now().UTC()
			if err := e.store.writeZonesStateUnlocked(scope.TenantID, state); err != nil {
				return err
			}
		}
		res = ZoneMemberMutationResult{
			Zone:            z.toDomain(scope.TenantID),
			Changed:         changed,
			MountedRefCount: effectiveZoneRefsPerMember(len(z.SharedWikiRefs)),
			RevokedRefCount: 0,
		}
		return nil
	})
	if err != nil {
		return ZoneMemberMutationResult{}, err
	}
	if res.Changed {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return res, nil
}

// RemoveMember drags a Room or Agent out of a zone and IMMEDIATELY revokes
// all context slots contributed by this zone (zero residue, cross-zone isolated).
func (e *projectZoneEngine) RemoveMember(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input ZoneMemberMutationInput,
) (ZoneMemberMutationResult, error) {
	zoneID = strings.TrimSpace(zoneID)
	memberID := strings.TrimSpace(input.ID)
	if !validEndpointRawID(zoneID) || !ValidZoneMemberKind(input.Kind) || !validEndpointRawID(memberID) {
		return ZoneMemberMutationResult{}, fmt.Errorf("%w: invalid zoneId or member target", ErrInvalidInput)
	}

	var res ZoneMemberMutationResult
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		z := &state.Zones[idx]
		if z.ArchivedAt != nil {
			return ErrZoneArchived
		}
		changed := false
		switch input.Kind {
		case ZoneMemberKindRoom:
			filtered, removed := removeString(z.MemberRoomIDs, memberID)
			if removed {
				z.MemberRoomIDs = filtered
				changed = true
			}
		case ZoneMemberKindAgent:
			filtered, removed := removeString(z.MemberAgentIDs, memberID)
			if removed {
				z.MemberAgentIDs = filtered
				changed = true
			}
		}
		revoked := 0
		if changed {
			revoked = effectiveZoneRefsPerMember(len(z.SharedWikiRefs))
			z.UpdatedAt = e.now().UTC()
			if err := e.store.writeZonesStateUnlocked(scope.TenantID, state); err != nil {
				return err
			}
		}
		res = ZoneMemberMutationResult{
			Zone:            z.toDomain(scope.TenantID),
			Changed:         changed,
			MountedRefCount: 0,
			RevokedRefCount: revoked,
		}
		return nil
	})
	if err != nil {
		return ZoneMemberMutationResult{}, err
	}
	if res.Changed {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return res, nil
}

// SetPaused transitions an active zone's paused state and returns the updated zone.
func (e *projectZoneEngine) SetPaused(ctx context.Context, scope Scope, zoneID string, paused bool) (ProjectZone, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !validEndpointRawID(zoneID) {
		return ProjectZone{}, fmt.Errorf("%w: invalid zoneId", ErrInvalidInput)
	}
	var updated ProjectZone
	var mutated bool
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		z := &state.Zones[idx]
		if z.ArchivedAt != nil {
			return ErrZoneArchived
		}
		now := e.now().UTC()
		if z.Paused != paused {
			z.Paused = paused
			if paused {
				z.PausedAt = &now
			} else {
				z.PausedAt = nil
			}
			z.UpdatedAt = now
			mutated = true
			if err := e.store.writeZonesStateUnlocked(scope.TenantID, state); err != nil {
				return err
			}
		}
		updated = z.toDomain(scope.TenantID)
		return nil
	})
	if err != nil {
		return ProjectZone{}, err
	}
	if mutated {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return updated, nil
}

// Archive non-destructively archives a zone: sets archivedAt, clears active
// pause state so archived zones never trap routines or wires in an unresumable
// paused state, immediately revokes 100% of mounted context slots, and
// preserves 100% of underlying rooms, messages, agents, work items, and memory.
func (e *projectZoneEngine) Archive(ctx context.Context, scope Scope, zoneID string) (ProjectZoneArchiveResult, bool, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !validEndpointRawID(zoneID) {
		return ProjectZoneArchiveResult{}, false, fmt.Errorf("%w: invalid zoneId", ErrInvalidInput)
	}
	var res ProjectZoneArchiveResult
	var mutated bool
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		z := &state.Zones[idx]
		revokedMembers := 0
		revokedSlots := 0
		if z.ArchivedAt == nil {
			now := e.now().UTC()
			revokedMembers = len(z.MemberRoomIDs) + len(z.MemberAgentIDs)
			revokedSlots = revokedMembers * effectiveZoneRefsPerMember(len(z.SharedWikiRefs))
			z.ArchivedAt = &now
			z.Paused = false
			z.PausedAt = nil
			z.UpdatedAt = now
			mutated = true
			if err := e.store.writeZonesStateUnlocked(scope.TenantID, state); err != nil {
				return err
			}
		}
		res = ProjectZoneArchiveResult{
			Zone:                z.toDomain(scope.TenantID),
			Archived:            true,
			RevokedMemberCount:  revokedMembers,
			RevokedSlotCount:    revokedSlots,
			PreservedRoomCount:  len(z.MemberRoomIDs),
			PreservedAgentCount: len(z.MemberAgentIDs),
		}
		return nil
	})
	if err != nil {
		return ProjectZoneArchiveResult{}, false, err
	}
	if mutated {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return res, mutated, nil
}

// IsHandoffPausedByZone reports whether a handoff wire owned by accountID with
// (source, target) touches any active paused Project Context Zone owned by the
// same accountID. Empty accountID never matches any zone.
func (e *projectZoneEngine) IsHandoffPausedByZone(tenantID, accountID string, source, target HandoffEndpoint) (bool, string) {
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if e == nil || e.store == nil || tenantID == "" || accountID == "" {
		return false, ""
	}
	var (
		paused bool
		zoneID string
	)
	if err := e.store.withZoneLock(tenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(tenantID)
		if err != nil {
			return err
		}
		for _, z := range state.Zones {
			if z.ArchivedAt != nil || !z.Paused || z.AccountID != accountID {
				continue
			}
			if zoneContainsEndpoint(z, source) || zoneContainsEndpoint(z, target) {
				paused = true
				zoneID = z.ZoneID
				return nil
			}
		}
		return nil
	}); err != nil {
		e.logger.Warn("ops_canvas.zone_pause_check_failed",
			"tenant_id", tenantID,
			"account_id", accountID,
			"check", "handoff",
			"error", err,
		)
	}
	return paused, zoneID
}

// IsRoutinePausedByZone reports whether a scheduled or event-driven Room Routine
// owned by ownerAccountID and bound to (roomID, agentActorID) inside tenantID
// belongs to any active paused Project Context Zone owned by ownerAccountID.
// When ownerAccountID is empty (no human owner), it never matches any zone.
func (e *projectZoneEngine) IsRoutinePausedByZone(ctx context.Context, tenantID, ownerAccountID, roomID, agentActorID string) (bool, string) {
	tenantID = strings.TrimSpace(tenantID)
	ownerAccountID = strings.TrimSpace(ownerAccountID)
	roomID = strings.TrimSpace(roomID)
	agentActorID = strings.TrimSpace(agentActorID)
	if e == nil || e.store == nil || tenantID == "" || ownerAccountID == "" || (roomID == "" && agentActorID == "") {
		return false, ""
	}
	var (
		paused bool
		reason string
	)
	if err := e.store.withZoneLock(tenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(tenantID)
		if err != nil {
			return err
		}
		for _, z := range state.Zones {
			if z.ArchivedAt != nil || !z.Paused || z.AccountID != ownerAccountID {
				continue
			}
			if (roomID != "" && containsString(z.MemberRoomIDs, roomID)) ||
				(agentActorID != "" && containsString(z.MemberAgentIDs, agentActorID)) {
				paused = true
				reason = fmt.Sprintf("paused by project context zone %s", z.ZoneID)
				return nil
			}
		}
		return nil
	}); err != nil {
		e.logger.WarnContext(ctx, "ops_canvas.zone_pause_check_failed",
			"tenant_id", tenantID,
			"account_id", ownerAccountID,
			"check", "routine",
			"error", err,
		)
	}
	return paused, reason
}

// ResolveMountedContext dynamically resolves all live read-only Project Context
// Zone slots currently mounted on (kind, targetID) for active non-archived zones
// owned by callerScope.AccountID inside callerScope.TenantID.
// It fails closed (0 slots, 0 bytes) whenever TenantID or AccountID is empty,
// and authorizes every sharedWikiRef strictly under callerScope rather than any
// persisted zone owner metadata.
func (e *projectZoneEngine) ResolveMountedContext(
	ctx context.Context,
	callerScope Scope,
	kind ZoneMemberKind,
	targetID string,
) (MountedContextResult, error) {
	tenantID := strings.TrimSpace(callerScope.TenantID)
	accountID := strings.TrimSpace(callerScope.AccountID)
	humanActorID := strings.TrimSpace(callerScope.HumanActorID)
	targetID = strings.TrimSpace(targetID)
	out := MountedContextResult{
		TargetKind:           kind,
		TargetID:             targetID,
		ActiveZoneIDs:        []string{},
		MountedSlots:         []MountedContextSlot{},
		RenderedContextBlock: "",
		RenderedByteCount:    0,
	}
	if e == nil || e.store == nil || tenantID == "" || accountID == "" || !ValidZoneMemberKind(kind) || targetID == "" {
		return out, nil
	}

	var matchedZones []persistedProjectZone
	if err := e.store.withZoneLock(tenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(tenantID)
		if err != nil {
			return err
		}
		for _, z := range state.Zones {
			// Archived zones contribute 0 slots / 0 bytes (immediate hard revoke).
			if z.ArchivedAt != nil {
				continue
			}
			if strings.TrimSpace(z.AccountID) != accountID {
				continue
			}
			if !zoneContainsMember(z, kind, targetID) {
				continue
			}
			matchedZones = append(matchedZones, z)
		}
		return nil
	}); err != nil {
		return MountedContextResult{}, err
	}

	if len(matchedZones) == 0 {
		return out, nil
	}

	sort.Slice(matchedZones, func(i, j int) bool {
		if !matchedZones[i].CreatedAt.Equal(matchedZones[j].CreatedAt) {
			return matchedZones[i].CreatedAt.Before(matchedZones[j].CreatedAt)
		}
		return matchedZones[i].ZoneID < matchedZones[j].ZoneID
	})

	authScope := Scope{
		AccountID:    accountID,
		TenantID:     tenantID,
		HumanActorID: humanActorID,
	}
	activeZoneIDs := make([]string, 0, len(matchedZones))
	slots := make([]MountedContextSlot, 0)
	seenSlotKeys := make(map[string]struct{})

	for _, z := range matchedZones {
		activeZoneIDs = append(activeZoneIDs, z.ZoneID)
		for _, ref := range z.SharedWikiRefs {
			if len(slots) >= MaxZoneMountedSlots {
				break
			}
			dedupKey := z.ZoneID + "\x00" + ref.RefID
			if _, dup := seenSlotKeys[dedupKey]; dup {
				continue
			}
			seenSlotKeys[dedupKey] = struct{}{}

			if e.resolver == nil {
				// Fail closed when no live authorization resolver is configured.
				continue
			}
			loaded, ok, err := e.resolver.LoadAuthorizedWikiRefContent(ctx, authScope, ref)
			if err != nil {
				e.logger.WarnContext(ctx, "ops_canvas.zone_ref_load_failed",
					"tenant_id", tenantID,
					"account_id", accountID,
					"zone_id", z.ZoneID,
					"ref_id", ref.RefID,
					"error", err,
				)
				continue
			}
			if !ok {
				// Fail-closed: if authorization was revoked or doc deleted, emit 0 bytes.
				continue
			}
			resolvedRef := loaded.Ref
			excerpt := ""
			if trimmed := strings.TrimSpace(loaded.Content); trimmed != "" {
				excerpt = SanitizeMultiline(trimmed, MaxZoneExcerptRunes)
			}
			resolvedRef.ReadOnly = true
			title := SanitizeSingleLine(resolvedRef.Title, MaxTitleRunes)
			if title == "" {
				title = resolvedRef.RefID
			}
			slot := MountedContextSlot{
				SlotID:          deterministicZoneSlotID(z.ZoneID, resolvedRef.RefID),
				ZoneID:          z.ZoneID,
				ZoneTitle:       SanitizeSingleLine(z.Title, MaxZoneTitleRunes),
				RefID:           resolvedRef.RefID,
				Kind:            resolvedRef.Kind,
				DocumentID:      resolvedRef.DocumentID,
				WikiPageKey:     resolvedRef.WikiPageKey,
				Title:           title,
				ProvenanceLabel: SanitizeSingleLine("ops-canvas-zone:"+z.ZoneID+":"+z.Title, 200),
				Excerpt:         excerpt,
				ReadOnly:        true,
			}
			slots = append(slots, slot)
		}
	}

	rendered := renderMountedZoneContextBlock(slots)
	out.ActiveZoneIDs = activeZoneIDs
	out.MountedSlots = slots
	out.RenderedContextBlock = rendered
	out.RenderedByteCount = len(rendered)
	return out, nil
}

func (e *projectZoneEngine) authorizeZoneWikiRefs(ctx context.Context, scope Scope, inputs []ZoneWikiRefInput) ([]ZoneWikiRef, error) {
	if len(inputs) > MaxZoneSharedWikiRefs {
		return nil, fmt.Errorf("%w: sharedWikiRefs exceeds maximum of %d", ErrInvalidInput, MaxZoneSharedWikiRefs)
	}
	if len(inputs) == 0 {
		return []ZoneWikiRef{}, nil
	}
	out := make([]ZoneWikiRef, 0, len(inputs))
	seen := make(map[string]struct{}, len(inputs))
	for _, raw := range inputs {
		kind := ZoneWikiRefKind(strings.TrimSpace(string(raw.Kind)))
		if !ValidZoneWikiRefKind(kind) {
			return nil, fmt.Errorf("%w: sharedWikiRefs kind must be document or wiki_page", ErrInvalidInput)
		}
		normInput := ZoneWikiRefInput{
			Kind:        kind,
			DocumentID:  strings.TrimSpace(raw.DocumentID),
			WikiPageKey: strings.TrimSpace(raw.WikiPageKey),
		}
		switch kind {
		case ZoneWikiRefKindDocument:
			if normInput.DocumentID == "" || normInput.WikiPageKey != "" || !validEndpointRawID(normInput.DocumentID) {
				return nil, fmt.Errorf("%w: document ref requires valid documentId and no wikiPageKey", ErrInvalidInput)
			}
		case ZoneWikiRefKindWikiPage:
			if normInput.WikiPageKey == "" || normInput.DocumentID != "" {
				return nil, fmt.Errorf("%w: wiki_page ref requires valid wikiPageKey and no documentId", ErrInvalidInput)
			}
			canonicalKey, err := validateZoneWikiPageKey(normInput.WikiPageKey)
			if err != nil {
				return nil, err
			}
			normInput.WikiPageKey = canonicalKey
		}

		var resolved ZoneWikiRef
		if e.resolver != nil {
			var err error
			resolved, err = e.resolver.AuthorizeWikiRef(ctx, scope, normInput)
			if err != nil {
				return nil, err
			}
		} else {
			return nil, fmt.Errorf("%w: zone context resolver is not configured", ErrUnavailable)
		}
		resolved.ReadOnly = true
		if _, dup := seen[resolved.RefID]; dup {
			continue
		}
		seen[resolved.RefID] = struct{}{}
		out = append(out, resolved)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].RefID < out[j].RefID
	})
	return out, nil
}

func validateZoneTitle(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("%w: zone title must be valid UTF-8", ErrInvalidInput)
	}
	clean := SanitizeSingleLine(raw, MaxZoneTitleRunes)
	if clean == "" {
		return "", fmt.Errorf("%w: zone title is required", ErrInvalidInput)
	}
	return clean, nil
}

func validateZoneColor(raw string) (string, error) {
	color := strings.TrimSpace(raw)
	if color != "" && !canvasColorPattern.MatchString(color) {
		return "", fmt.Errorf("%w: invalid zone color %q", ErrInvalidInput, color)
	}
	return color, nil
}

func normalizeAndCheckZoneMembers(kind ZoneMemberKind, rawIDs []string, maxCount int, visibleNodes map[string]Node) ([]string, error) {
	if len(rawIDs) > maxCount {
		return nil, fmt.Errorf("%w: zone %s members exceed maximum of %d", ErrInvalidInput, kind, maxCount)
	}
	if len(rawIDs) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(rawIDs))
	out := make([]string, 0, len(rawIDs))
	for _, raw := range rawIDs {
		id := strings.TrimSpace(raw)
		if !validEndpointRawID(id) {
			return nil, fmt.Errorf("%w: invalid zone %s member id", ErrInvalidInput, kind)
		}
		if _, dup := seen[id]; dup {
			continue
		}
		if !isZoneMemberVisible(visibleNodes, kind, id) {
			return nil, fmt.Errorf("%w: %s:%s", ErrNodeNotFound, kind, id)
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	sort.Strings(out)
	return out, nil
}

func isZoneMemberVisible(visibleNodes map[string]Node, kind ZoneMemberKind, id string) bool {
	if visibleNodes == nil {
		return false
	}
	switch kind {
	case ZoneMemberKindRoom:
		if _, ok := visibleNodes[RoomNodeID(id)]; ok {
			return true
		}
		_, ok := visibleNodes[SideChatNodeID(id)]
		return ok
	case ZoneMemberKindAgent:
		_, ok := visibleNodes[AgentNodeID(id)]
		return ok
	default:
		return false
	}
}

func findOwnedZoneIndex(zones []persistedProjectZone, accountID, zoneID string) int {
	for i := range zones {
		if zones[i].ZoneID == zoneID && zones[i].AccountID == accountID {
			return i
		}
	}
	return -1
}

func zoneContainsMember(z persistedProjectZone, kind ZoneMemberKind, id string) bool {
	switch kind {
	case ZoneMemberKindRoom:
		return containsString(z.MemberRoomIDs, id)
	case ZoneMemberKindAgent:
		return containsString(z.MemberAgentIDs, id)
	default:
		return false
	}
}

func zoneContainsEndpoint(z persistedProjectZone, ep HandoffEndpoint) bool {
	norm := ep.Normalize()
	switch norm.Kind {
	case HandoffEndpointKindRoom:
		return containsString(z.MemberRoomIDs, norm.ID)
	case HandoffEndpointKindAgent:
		return containsString(z.MemberAgentIDs, norm.ID)
	default:
		return false
	}
}

func sameZoneCreatePayload(z persistedProjectZone, title, color string, refs []ZoneWikiRef, rooms, agents []string) bool {
	if z.Title != title || z.Color != color {
		return false
	}
	if len(z.SharedWikiRefs) != len(refs) || len(z.MemberRoomIDs) != len(rooms) || len(z.MemberAgentIDs) != len(agents) {
		return false
	}
	for i := range refs {
		if z.SharedWikiRefs[i].RefID != refs[i].RefID {
			return false
		}
	}
	for i := range rooms {
		if z.MemberRoomIDs[i] != rooms[i] {
			return false
		}
	}
	for i := range agents {
		if z.MemberAgentIDs[i] != agents[i] {
			return false
		}
	}
	return true
}

func removeString(items []string, target string) ([]string, bool) {
	out := make([]string, 0, len(items))
	removed := false
	for _, item := range items {
		if item == target {
			removed = true
			continue
		}
		out = append(out, item)
	}
	return out, removed
}

func diffRemovedStrings(before, after []string) []string {
	if len(before) == 0 {
		return nil
	}
	afterSet := make(map[string]struct{}, len(after))
	for _, item := range after {
		afterSet[item] = struct{}{}
	}
	var removed []string
	for _, item := range before {
		if _, kept := afterSet[item]; !kept {
			removed = append(removed, item)
		}
	}
	return removed
}

func sortProjectZones(zones []ProjectZone) {
	sort.Slice(zones, func(i, j int) bool {
		if zones[i].IsArchived() != zones[j].IsArchived() {
			return !zones[i].IsArchived()
		}
		if !zones[i].CreatedAt.Equal(zones[j].CreatedAt) {
			return zones[i].CreatedAt.Before(zones[j].CreatedAt)
		}
		return zones[i].ZoneID < zones[j].ZoneID
	})
}

func deterministicZoneSlotID(zoneID, refID string) string {
	sum := sha256.Sum256([]byte(zoneID + "\x00" + refID))
	return "pzone_ctx_" + hex.EncodeToString(sum[:8])
}

func renderMountedZoneContextBlock(slots []MountedContextSlot) string {
	if len(slots) == 0 {
		return ""
	}
	header := "---\n## Mounted Project Context Zone References (Read-Only)\n" +
		"Read-only project references dynamically mounted from active Ops Canvas zones; revoked immediately on drag-out or archive."
	var b strings.Builder
	b.WriteString(header)
	usedRunes := utf8.RuneCountInString(header)
	for _, slot := range slots {
		entryHeader := fmt.Sprintf("\n\n### [%s] %s (`%s`)\n", slot.ZoneTitle, slot.Title, slot.RefID)
		entryHeaderRunes := utf8.RuneCountInString(entryHeader)
		if usedRunes+entryHeaderRunes >= MaxZoneRenderedContextRunes {
			break
		}
		b.WriteString(entryHeader)
		usedRunes += entryHeaderRunes
		if slot.Excerpt != "" {
			remaining := MaxZoneRenderedContextRunes - usedRunes
			if remaining > 40 {
				excerpt := slot.Excerpt
				if utf8.RuneCountInString(excerpt) > remaining {
					excerpt = truncateRunes(excerpt, remaining)
				}
				b.WriteString(excerpt)
				usedRunes += utf8.RuneCountInString(excerpt)
			}
		}
	}
	return b.String()
}
