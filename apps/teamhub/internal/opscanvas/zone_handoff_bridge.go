package opscanvas

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
)

type preparedZoneUpdate struct {
	zoneID       string
	current      ProjectZone
	nextTitle    *string
	nextColor    *string
	nextRefs     *[]ZoneWikiRef
	nextRoomIDs  *[]string
	nextAgentIDs *[]string
	removedRooms []string
	removedAgent []string
}

// GetOwnedZone reads and returns an owned Project Context Zone snapshot without
// mutating persisted state.
func (e *projectZoneEngine) GetOwnedZone(scope Scope, zoneID string) (ProjectZone, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !validEndpointRawID(zoneID) {
		return ProjectZone{}, fmt.Errorf("%w: invalid zoneId", ErrInvalidInput)
	}
	var found ProjectZone
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		found = state.Zones[idx].toDomain(scope.TenantID)
		return nil
	})
	if err != nil {
		return ProjectZone{}, err
	}
	return found, nil
}

// PrepareUpdate validates update fields, member visibility, sharedWikiRef
// authorization, zone ownership, and non-archived state without committing
// changes so callers can cancel pending handoffs before persisting the update.
func (e *projectZoneEngine) PrepareUpdate(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input UpdateProjectZoneInput,
	visibleNodes map[string]Node,
) (preparedZoneUpdate, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !validEndpointRawID(zoneID) {
		return preparedZoneUpdate{}, fmt.Errorf("%w: invalid zoneId", ErrInvalidInput)
	}
	if input.Title == nil && input.Color == nil && input.SharedWikiRefs == nil &&
		input.MemberRoomIDs == nil && input.MemberAgentIDs == nil {
		return preparedZoneUpdate{}, fmt.Errorf("%w: at least one field must be provided for zone update", ErrInvalidInput)
	}

	prep := preparedZoneUpdate{zoneID: zoneID}
	if input.Title != nil {
		v, err := validateZoneTitle(*input.Title)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextTitle = &v
	}
	if input.Color != nil {
		v, err := validateZoneColor(*input.Color)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextColor = &v
	}
	if input.MemberRoomIDs != nil {
		v, err := normalizeAndCheckZoneMembers(ZoneMemberKindRoom, *input.MemberRoomIDs, MaxZoneMemberRooms, visibleNodes)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextRoomIDs = &v
	}
	if input.MemberAgentIDs != nil {
		v, err := normalizeAndCheckZoneMembers(ZoneMemberKindAgent, *input.MemberAgentIDs, MaxZoneMemberAgents, visibleNodes)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextAgentIDs = &v
	}
	if input.SharedWikiRefs != nil {
		v, err := e.authorizeZoneWikiRefs(ctx, scope, *input.SharedWikiRefs)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextRefs = &v
	}

	cur, err := e.GetOwnedZone(scope, zoneID)
	if err != nil {
		return preparedZoneUpdate{}, err
	}
	if cur.IsArchived() {
		return preparedZoneUpdate{}, ErrZoneArchived
	}
	prep.current = cur
	if prep.nextRoomIDs != nil {
		prep.removedRooms = diffRemovedStrings(cur.MemberRoomIDs, *prep.nextRoomIDs)
	}
	if prep.nextAgentIDs != nil {
		prep.removedAgent = diffRemovedStrings(cur.MemberAgentIDs, *prep.nextAgentIDs)
	}
	return prep, nil
}

// ApplyUpdate commits a prepared zone update atomically under the
// tenant zone lock and returns the updated zone plus the exact room and agent
// member IDs removed by the committed write.
func (e *projectZoneEngine) ApplyUpdate(
	ctx context.Context,
	scope Scope,
	prep preparedZoneUpdate,
) (ProjectZone, []string, []string, error) {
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
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, prep.zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		z := &state.Zones[idx]
		if z.ArchivedAt != nil {
			return ErrZoneArchived
		}
		if prep.nextTitle != nil {
			z.Title = *prep.nextTitle
		}
		if prep.nextColor != nil {
			z.Color = *prep.nextColor
		}
		if prep.nextRefs != nil {
			z.SharedWikiRefs = *prep.nextRefs
		}
		if prep.nextRoomIDs != nil {
			removedRoomIDs = diffRemovedStrings(z.MemberRoomIDs, *prep.nextRoomIDs)
			z.MemberRoomIDs = *prep.nextRoomIDs
		}
		if prep.nextAgentIDs != nil {
			removedAgentIDs = diffRemovedStrings(z.MemberAgentIDs, *prep.nextAgentIDs)
			z.MemberAgentIDs = *prep.nextAgentIDs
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

// ActiveZoneBindingsForHandoff returns sorted per-zone bindings for every
// active non-archived Project Context Zone owned by accountID covering source
// or target, recording the exact matched room/agent IDs and current PauseEpoch.
func (e *projectZoneEngine) ActiveZoneBindingsForHandoff(
	tenantID, accountID string,
	source, target HandoffEndpoint,
) ([]persistedHandoffZoneBinding, error) {
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if e == nil || e.store == nil || tenantID == "" || accountID == "" {
		return nil, nil
	}
	srcNorm := source.Normalize()
	tgtNorm := target.Normalize()
	var bindings []persistedHandoffZoneBinding
	err := e.store.withZoneLock(tenantID, func() error {
		state, readErr := e.store.readZonesStateUnlocked(tenantID)
		if readErr != nil {
			return readErr
		}
		for _, z := range state.Zones {
			if z.ArchivedAt != nil || strings.TrimSpace(z.AccountID) != accountID {
				continue
			}
			var roomIDs, agentIDs []string
			for _, ep := range []HandoffEndpoint{srcNorm, tgtNorm} {
				if !zoneContainsEndpoint(z, ep) {
					continue
				}
				switch ep.Kind {
				case HandoffEndpointKindRoom:
					roomIDs = appendUnique(roomIDs, ep.ID)
				case HandoffEndpointKindAgent:
					agentIDs = appendUnique(agentIDs, ep.ID)
				}
			}
			if len(roomIDs) == 0 && len(agentIDs) == 0 {
				continue
			}
			sort.Strings(roomIDs)
			sort.Strings(agentIDs)
			bindings = append(bindings, persistedHandoffZoneBinding{
				ZoneID:     z.ZoneID,
				RoomIDs:    roomIDs,
				AgentIDs:   agentIDs,
				PauseEpoch: z.PauseEpoch,
			})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(bindings, func(i, j int) bool {
		return bindings[i].ZoneID < bindings[j].ZoneID
	})
	return bindings, nil
}

// ValidateHandoffZoneAttribution re-verifies before handoff dispatch or
// approval that every recorded zone binding is still active, unpaused, at the
// same PauseEpoch, owned by accountID, and still contains every bound member.
func (e *projectZoneEngine) ValidateHandoffZoneAttribution(
	tenantID, accountID string,
	bindings []persistedHandoffZoneBinding,
	source, target HandoffEndpoint,
) (invalidZoneID, reasonCode string, currentlyPaused bool, err error) {
	if len(bindings) == 0 {
		return "", "", false, nil
	}
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if e == nil || e.store == nil || tenantID == "" || accountID == "" {
		return strings.TrimSpace(bindings[0].ZoneID), "zone_deleted", false, nil
	}

	sorted := append([]persistedHandoffZoneBinding(nil), bindings...)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].ZoneID < sorted[j].ZoneID
	})
	srcNorm := source.Normalize()
	tgtNorm := target.Normalize()

	err = e.store.withZoneLock(tenantID, func() error {
		state, readErr := e.store.readZonesStateUnlocked(tenantID)
		if readErr != nil {
			return readErr
		}
		byID := make(map[string]persistedProjectZone, len(state.Zones))
		for _, z := range state.Zones {
			if strings.TrimSpace(z.AccountID) == accountID {
				byID[z.ZoneID] = z
			}
		}
		for _, b := range sorted {
			z, exists := byID[b.ZoneID]
			if !exists {
				invalidZoneID = b.ZoneID
				reasonCode = "zone_deleted"
				return nil
			}
			if z.ArchivedAt != nil {
				invalidZoneID = b.ZoneID
				reasonCode = "zone_archived"
				return nil
			}
			if z.Paused {
				invalidZoneID = b.ZoneID
				reasonCode = "zone_paused"
				currentlyPaused = true
				return nil
			}
			if z.PauseEpoch != b.PauseEpoch {
				invalidZoneID = b.ZoneID
				reasonCode = "zone_paused"
				currentlyPaused = false
				return nil
			}
			if len(b.RoomIDs) > 0 || len(b.AgentIDs) > 0 {
				for _, rid := range b.RoomIDs {
					if !containsString(z.MemberRoomIDs, rid) {
						invalidZoneID = b.ZoneID
						reasonCode = "zone_member_removed"
						return nil
					}
				}
				for _, aid := range b.AgentIDs {
					if !containsString(z.MemberAgentIDs, aid) {
						invalidZoneID = b.ZoneID
						reasonCode = "zone_member_removed"
						return nil
					}
				}
			} else if !zoneContainsEndpoint(z, srcNorm) && !zoneContainsEndpoint(z, tgtNorm) {
				invalidZoneID = b.ZoneID
				reasonCode = "zone_member_removed"
				return nil
			}
		}
		return nil
	})
	if err != nil {
		return "", "", false, err
	}
	return invalidZoneID, reasonCode, currentlyPaused, nil
}

// HasStalePausedZoneForLegacyRun reports whether any active zone owned by
// accountID touching source or target was paused at or after createdAt, so
// pre-upgrade unattributed runs cannot resurrect after a PauseZone + ResumeZone.
func (e *projectZoneEngine) HasStalePausedZoneForLegacyRun(
	tenantID, accountID string,
	createdAt time.Time,
	source, target HandoffEndpoint,
) (zoneID string, currentlyPaused bool, err error) {
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if e == nil || e.store == nil || tenantID == "" || accountID == "" {
		return "", false, nil
	}
	err = e.store.withZoneLock(tenantID, func() error {
		state, readErr := e.store.readZonesStateUnlocked(tenantID)
		if readErr != nil {
			return readErr
		}
		for _, z := range state.Zones {
			if z.ArchivedAt != nil || strings.TrimSpace(z.AccountID) != accountID {
				continue
			}
			if !zoneContainsEndpoint(z, source) && !zoneContainsEndpoint(z, target) {
				continue
			}
			if z.Paused {
				zoneID = z.ZoneID
				currentlyPaused = true
				return nil
			}
			pausedTs := z.LastPausedAt
			if pausedTs == nil {
				pausedTs = z.PausedAt
			}
			if z.PauseEpoch > 0 && (pausedTs == nil || !createdAt.After(*pausedTs)) {
				zoneID = z.ZoneID
				currentlyPaused = false
				return nil
			}
		}
		return nil
	})
	return zoneID, currentlyPaused, err
}

func summarizeZoneBindings(bindings []persistedHandoffZoneBinding) ([]string, map[string][]string) {
	if len(bindings) == 0 {
		return nil, nil
	}
	zoneIDs := make([]string, 0, len(bindings))
	members := make(map[string][]string, len(bindings))
	for _, b := range bindings {
		zoneIDs = append(zoneIDs, b.ZoneID)
		var canonical []string
		for _, rid := range b.RoomIDs {
			canonical = append(canonical, RoomNodeID(rid))
		}
		for _, aid := range b.AgentIDs {
			canonical = append(canonical, AgentNodeID(aid))
		}
		sort.Strings(canonical)
		if len(canonical) > 0 {
			members[b.ZoneID] = canonical
		}
	}
	return zoneIDs, members
}

func unionStrings(a, b []string) []string {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	combined := make([]string, 0, len(a)+len(b))
	combined = append(combined, a...)
	combined = append(combined, b...)
	return sortUnique(combined)
}

func (s *Service) updateZoneWithHandoffRevocation(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input UpdateProjectZoneInput,
	visible map[string]Node,
) (ProjectZone, error) {
	prep, err := s.zones.PrepareUpdate(ctx, scope, zoneID, input, visible)
	if err != nil {
		return ProjectZone{}, err
	}
	if len(prep.removedRooms) > 0 || len(prep.removedAgent) > 0 {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, prep.current.ZoneID, "zone_member_removed", prep.removedRooms, prep.removedAgent, nil,
		); err != nil {
			return ProjectZone{}, err
		}
	}
	updated, removedRooms, removedAgents, err := s.zones.ApplyUpdate(ctx, scope, prep)
	if err != nil {
		return ProjectZone{}, err
	}
	allRooms := unionStrings(prep.removedRooms, removedRooms)
	allAgents := unionStrings(prep.removedAgent, removedAgents)
	if len(allRooms) > 0 || len(allAgents) > 0 {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, updated.ZoneID, "zone_member_removed", allRooms, allAgents, nil,
		); err != nil {
			return ProjectZone{}, err
		}
	}
	return updated, nil
}

func (s *Service) deleteZoneWithHandoffRevocation(ctx context.Context, scope Scope, zoneID string) (DeleteProjectZoneResult, error) {
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return DeleteProjectZoneResult{}, err
	}
	if !cur.IsArchived() {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, cur.ZoneID, "zone_deleted", cur.MemberRoomIDs, cur.MemberAgentIDs, nil,
		); err != nil {
			return DeleteProjectZoneResult{}, err
		}
	}
	res, removed, err := s.zones.Delete(ctx, scope, zoneID)
	if err != nil {
		return DeleteProjectZoneResult{}, err
	}
	if !removed.IsArchived() {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, removed.ZoneID, "zone_deleted", removed.MemberRoomIDs, removed.MemberAgentIDs, nil,
		); err != nil {
			return DeleteProjectZoneResult{}, err
		}
	}
	return res, nil
}

func (s *Service) removeZoneMemberWithHandoffRevocation(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input ZoneMemberMutationInput,
) (ZoneMemberMutationResult, error) {
	memberID := strings.TrimSpace(input.ID)
	if !ValidZoneMemberKind(input.Kind) || !validEndpointRawID(memberID) {
		return ZoneMemberMutationResult{}, fmt.Errorf("%w: invalid zoneId or member target", ErrInvalidInput)
	}
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return ZoneMemberMutationResult{}, err
	}
	if cur.IsArchived() {
		return ZoneMemberMutationResult{}, ErrZoneArchived
	}
	var roomIDs, agentIDs []string
	var memberPresent bool
	switch input.Kind {
	case ZoneMemberKindRoom:
		roomIDs = []string{memberID}
		memberPresent = containsString(cur.MemberRoomIDs, memberID)
	case ZoneMemberKindAgent:
		agentIDs = []string{memberID}
		memberPresent = containsString(cur.MemberAgentIDs, memberID)
	}
	if memberPresent {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, cur.ZoneID, "zone_member_removed", roomIDs, agentIDs, nil,
		); err != nil {
			return ZoneMemberMutationResult{}, err
		}
	}
	res, err := s.zones.RemoveMember(ctx, scope, zoneID, input)
	if err != nil {
		return ZoneMemberMutationResult{}, err
	}
	if res.Changed {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, res.Zone.ZoneID, "zone_member_removed", roomIDs, agentIDs, nil,
		); err != nil {
			return ZoneMemberMutationResult{}, err
		}
	}
	return res, nil
}

func (s *Service) pauseZoneWithHandoffRevocation(ctx context.Context, scope Scope, zoneID string) (ProjectZonePauseResult, error) {
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	if cur.IsArchived() {
		return ProjectZonePauseResult{}, ErrZoneArchived
	}
	_, cancelledPre, _, err := s.handoff.CancelPendingForZone(
		ctx, scope, cur.ZoneID, cur.MemberRoomIDs, cur.MemberAgentIDs, nil,
	)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	zone, err := s.zones.SetPaused(ctx, scope, zoneID, true)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	matchedWires, cancelledPost, untouchedRunning, err := s.handoff.CancelPendingForZone(
		ctx, scope, zone.ZoneID, zone.MemberRoomIDs, zone.MemberAgentIDs,
		func(innerCtx context.Context, target HandoffEndpoint) (int, error) {
			return s.countLiveRunningForTarget(innerCtx, scope, target)
		},
	)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	pausedRoutines := 0
	if raw, loadErr := s.reader.LoadRawState(ctx, scope, s.now().UTC()); loadErr == nil {
		pausedRoutines = countEnabledRoutinesInZone(raw.Automations, scope.AccountID, zone.MemberRoomIDs, zone.MemberAgentIDs)
	}
	return ProjectZonePauseResult{
		Zone:                         zone,
		PausedHandoffWireCount:       matchedWires,
		CancelledPendingHandoffCount: cancelledPre + cancelledPost,
		PausedRoutineCount:           pausedRoutines,
		UntouchedRunningCount:        untouchedRunning,
	}, nil
}

func (s *Service) resumeZoneWithHandoffSweep(ctx context.Context, scope Scope, zoneID string) (ProjectZoneResumeResult, error) {
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return ProjectZoneResumeResult{}, err
	}
	if cur.IsArchived() {
		return ProjectZoneResumeResult{}, ErrZoneArchived
	}
	if cur.Paused || cur.PauseEpoch > 0 || cur.LastPausedAt != nil {
		effectiveEpoch := cur.PauseEpoch
		if cur.Paused && effectiveEpoch == 0 {
			effectiveEpoch = 1
		}
		if _, err := s.handoff.CancelStalePausedRunsForZone(
			ctx, scope, cur.ZoneID, effectiveEpoch, cur.LastPausedAt, cur.MemberRoomIDs, cur.MemberAgentIDs,
		); err != nil {
			return ProjectZoneResumeResult{}, err
		}
	}
	zone, err := s.zones.SetPaused(ctx, scope, zoneID, false)
	if err != nil {
		return ProjectZoneResumeResult{}, err
	}
	resumedWires, err := s.handoff.CountWiresForZone(scope, zone.MemberRoomIDs, zone.MemberAgentIDs)
	if err != nil {
		return ProjectZoneResumeResult{}, err
	}
	resumedRoutines := 0
	if raw, loadErr := s.reader.LoadRawState(ctx, scope, s.now().UTC()); loadErr == nil {
		resumedRoutines = countEnabledRoutinesInZone(raw.Automations, scope.AccountID, zone.MemberRoomIDs, zone.MemberAgentIDs)
	}
	return ProjectZoneResumeResult{
		Zone:                    zone,
		ResumedHandoffWireCount: resumedWires,
		ResumedRoutineCount:     resumedRoutines,
	}, nil
}

func (s *Service) archiveZoneWithHandoffRevocation(ctx context.Context, scope Scope, zoneID string) (ProjectZoneArchiveResult, error) {
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return ProjectZoneArchiveResult{}, err
	}
	if !cur.IsArchived() {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, cur.ZoneID, "zone_archived", cur.MemberRoomIDs, cur.MemberAgentIDs, nil,
		); err != nil {
			return ProjectZoneArchiveResult{}, err
		}
	}
	res, mutated, err := s.zones.Archive(ctx, scope, zoneID)
	if err != nil {
		return ProjectZoneArchiveResult{}, err
	}
	if mutated {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, res.Zone.ZoneID, "zone_archived", res.Zone.MemberRoomIDs, res.Zone.MemberAgentIDs, nil,
		); err != nil {
			return ProjectZoneArchiveResult{}, err
		}
	}
	return res, nil
}
