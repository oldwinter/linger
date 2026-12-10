package studio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/subscriptionpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/teammd"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	snapshotRunsPerAgentLimit = 12
	snapshotWorkItemsLimit    = 150
	snapshotHandoffsLimit     = 48
	timelapseWorkItemsLimit   = 300
	timelapseActivitiesLimit  = 600
	timelapseJournalsLimit    = 500
	timelapseRunsLimit        = 600
	timelapseSuggestionsLimit = 300
	lookAroundSweepMergeGap   = 60 * time.Second
)

// Service loads authorized tenant state using batched zero-N+1 PostgreSQL
// queries and projects Live Studio snapshots and zero-LLM overnight timelapses.
type Service struct {
	pool     *pgxpool.Pool
	needsYou *needsyouinbox.Service
	logger   *slog.Logger
	now      func() time.Time
}

// New constructs a Live Studio projection service backed by pool.
func New(pool *pgxpool.Pool, needsYou *needsyouinbox.Service, logger *slog.Logger) *Service {
	return &Service{
		pool:     pool,
		needsYou: needsYou,
		logger:   logger,
		now:      func() time.Time { return time.Now().UTC() },
	}
}

// Snapshot builds the live seven-state studio snapshot for the signed-in Human
// in tenantID using batched queries with strict tenant and room visibility
// boundaries.
func (s *Service) Snapshot(
	ctx context.Context,
	accountID, tenantID, humanActorID string,
) (httpapi.LiveStudioSnapshotResponse, error) {
	now := s.currentTime()
	if s == nil || s.pool == nil {
		return BuildSnapshot(SnapshotInput{Now: now}), nil
	}

	agentsRes, err := s.loadVisibleAgents(ctx, accountID, tenantID, humanActorID)
	if err != nil {
		return httpapi.LiveStudioSnapshotResponse{}, err
	}
	if len(agentsRes.agents) == 0 {
		return BuildSnapshot(SnapshotInput{Now: now}), nil
	}

	roomsCtx, err := s.loadVisibleRooms(ctx, tenantID, humanActorID)
	if err != nil {
		s.warn("studio.snapshot_rooms_failed", "tenant_id", tenantID, "error", err)
	}

	var (
		workItems         []WorkItemSignal
		needsYouSignals   []NeedsYouSignal
		runs              []RunSignal
		compactions       []CompactionSignal
		lookAroundSignals []LookAroundSignal
		quotaSignals      []QuotaWaitSignal
		handoffs          []HandoffSignal
		wg                sync.WaitGroup
	)

	wg.Add(6)
	go func() {
		defer wg.Done()
		var wiErr error
		workItems, wiErr = s.loadSnapshotWorkItems(ctx, tenantID, humanActorID, agentsRes.lookAroundAgentIDs, roomsCtx.visibleRoomSet, now)
		if wiErr != nil {
			s.warn("studio.snapshot_work_items_failed", "tenant_id", tenantID, "error", wiErr)
		}
		workItemAgents := make(map[string][]string, len(workItems))
		for _, wi := range workItems {
			workItemAgents[wi.ID] = workItemVisibleAgents(wi, agentsRes.visibleAgentSet)
		}
		if s.needsYou != nil {
			inbox, inboxErr := s.needsYou.GetInbox(ctx, accountID, tenantID, false, 100)
			if inboxErr != nil {
				if !errors.Is(inboxErr, needsyouinbox.ErrUnavailable) && !errors.Is(inboxErr, needsyouinbox.ErrNotFound) {
					s.warn("studio.snapshot_needs_you_failed", "tenant_id", tenantID, "error", inboxErr)
				}
			} else {
				needsYouSignals = NeedsYouSignalsFromInbox(
					inbox,
					agentsRes.visibleAgentSet,
					roomsCtx.visibleRoomSet,
					roomsCtx.directRoomAgents,
					workItemAgents,
				)
			}
		}
	}()
	go func() {
		defer wg.Done()
		var runErr error
		runs, runErr = s.loadSnapshotRuns(ctx, tenantID, humanActorID, agentsRes.agentIDs, roomsCtx.visibleRoomIDs, agentsRes.lookAroundAgentIDs, now)
		if runErr != nil {
			s.warn("studio.snapshot_runs_failed", "tenant_id", tenantID, "error", runErr)
		}
	}()
	go func() {
		defer wg.Done()
		var compErr error
		compactions, compErr = s.loadRecentCompactions(ctx, tenantID, humanActorID, agentsRes.agentIDs, roomsCtx.visibleRoomIDs, agentsRes.lookAroundAgentIDs, now)
		if compErr != nil {
			s.warn("studio.snapshot_compactions_failed", "tenant_id", tenantID, "error", compErr)
		}
	}()
	go func() {
		defer wg.Done()
		var laErr error
		lookAroundSignals, laErr = s.loadLookAroundConfigs(ctx, tenantID, agentsRes.lookAroundAgentIDs)
		if laErr != nil {
			s.warn("studio.snapshot_look_around_failed", "tenant_id", tenantID, "error", laErr)
		}
	}()
	go func() {
		defer wg.Done()
		var quotaErr error
		quotaSignals, quotaErr = s.loadSubscriptionPoolQuotaWaits(ctx, tenantID, humanActorID, agentsRes.agents, agentsRes.computerIDs, now)
		if quotaErr != nil {
			s.warn("studio.snapshot_subscription_pool_failed", "tenant_id", tenantID, "error", quotaErr)
		}
	}()
	go func() {
		defer wg.Done()
		var handoffErr error
		handoffs, handoffErr = s.loadRecentHandoffs(ctx, tenantID, agentsRes.agentIDs, roomsCtx.visibleRoomIDs, roomsCtx.visibleRoomSet, now)
		if handoffErr != nil {
			s.warn("studio.snapshot_handoffs_failed", "tenant_id", tenantID, "error", handoffErr)
		}
	}()
	wg.Wait()

	return BuildSnapshot(SnapshotInput{
		Now:            now,
		Agents:         agentsRes.agents,
		NeedsYou:       needsYouSignals,
		Runs:           runs,
		Compactions:    compactions,
		QuotaWaits:     quotaSignals,
		LookAround:     lookAroundSignals,
		WorkItems:      workItems,
		TeamProtocols:  roomsCtx.teamProtocols,
		RecentHandoffs: handoffs,
	}), nil
}

// Timelapse builds a zero-LLM chronological replay over [windowStart, windowEnd]
// from authorized WorkItems, activities, deterministic journals, runs, and
// Look Around sweeps.
func (s *Service) Timelapse(
	ctx context.Context,
	accountID, tenantID, humanActorID string,
	windowStart, windowEnd time.Time,
	redact bool,
) (httpapi.LiveStudioTimelapseResponse, error) {
	now := s.currentTime()
	if s == nil || s.pool == nil {
		return BuildTimelapse(TimelapseInput{
			WindowStart: windowStart,
			WindowEnd:   windowEnd,
			Now:         now,
			Redact:      redact,
		}), nil
	}

	agentsRes, err := s.loadVisibleAgents(ctx, accountID, tenantID, humanActorID)
	if err != nil {
		return httpapi.LiveStudioTimelapseResponse{}, err
	}
	if len(agentsRes.agents) == 0 {
		return BuildTimelapse(TimelapseInput{
			WindowStart: windowStart,
			WindowEnd:   windowEnd,
			Now:         now,
			Redact:      redact,
		}), nil
	}

	roomsCtx, err := s.loadVisibleRooms(ctx, tenantID, humanActorID)
	if err != nil {
		s.warn("studio.timelapse_rooms_failed", "tenant_id", tenantID, "error", err)
	}

	var (
		workItems        []WorkItemSignal
		activities       []WorkItemActivitySignal
		journals         []JournalEntrySignal
		runs             []RunSignal
		lookAroundEvents []LookAroundEventSignal
		wg               sync.WaitGroup
	)

	wg.Add(5)
	go func() {
		defer wg.Done()
		var wiErr error
		workItems, wiErr = s.loadTimelapseWorkItems(ctx, tenantID, humanActorID, agentsRes.lookAroundAgentIDs, agentsRes.agentMgmtIDs, roomsCtx.visibleRoomSet, windowStart, windowEnd)
		if wiErr != nil {
			s.warn("studio.timelapse_work_items_failed", "tenant_id", tenantID, "error", wiErr)
		}
	}()
	go func() {
		defer wg.Done()
		var actErr error
		activities, actErr = s.loadTimelapseActivities(ctx, tenantID, humanActorID, agentsRes.lookAroundAgentIDs, roomsCtx.visibleRoomIDs, roomsCtx.visibleRoomSet, windowStart, windowEnd)
		if actErr != nil {
			s.warn("studio.timelapse_activities_failed", "tenant_id", tenantID, "error", actErr)
		}
	}()
	go func() {
		defer wg.Done()
		var jErr error
		journals, jErr = s.loadTimelapseJournals(ctx, tenantID, humanActorID, agentsRes.lookAroundAgentIDs, agentsRes.agentMgmtIDs, agentsRes.actorByMgmtID, windowStart, windowEnd)
		if jErr != nil {
			s.warn("studio.timelapse_journals_failed", "tenant_id", tenantID, "error", jErr)
		}
	}()
	go func() {
		defer wg.Done()
		var runErr error
		runs, runErr = s.loadTimelapseRuns(ctx, tenantID, humanActorID, agentsRes.agentIDs, roomsCtx.visibleRoomIDs, agentsRes.lookAroundAgentIDs, windowStart, windowEnd)
		if runErr != nil {
			s.warn("studio.timelapse_runs_failed", "tenant_id", tenantID, "error", runErr)
		}
	}()
	go func() {
		defer wg.Done()
		var laErr error
		lookAroundEvents, laErr = s.loadTimelapseLookAroundEvents(ctx, tenantID, agentsRes.lookAroundAgentIDs, windowStart, windowEnd)
		if laErr != nil {
			s.warn("studio.timelapse_look_around_failed", "tenant_id", tenantID, "error", laErr)
		}
	}()
	wg.Wait()

	return BuildTimelapse(TimelapseInput{
		WindowStart:      windowStart,
		WindowEnd:        windowEnd,
		Now:              now,
		Redact:           redact,
		Agents:           agentsRes.agents,
		WorkItems:        workItems,
		Activities:       activities,
		JournalEntries:   journals,
		Runs:             runs,
		LookAroundEvents: lookAroundEvents,
		LocalSavingsUSD:  0,
	}), nil
}

// NeedsYouSignalsFromInbox extracts agent-scoped Needs You signals from an
// already-authorized Needs You inbox, keeping pure quota_reset waits out of
// needs_you so they surface accurately as waiting_quota.
func NeedsYouSignalsFromInbox(
	inbox needsyouinbox.Inbox,
	visibleAgents map[string]struct{},
	visibleRooms map[string]struct{},
	directRoomAgents map[string]string,
	workItemAgents map[string][]string,
) []NeedsYouSignal {
	signals := make([]NeedsYouSignal, 0)

	// 1. Open pending decisions.
	for _, decision := range inbox.Decisions {
		if decision.Snoozed {
			continue
		}
		var card httpapi.DecisionRequestedMessageCard
		_ = json.Unmarshal(decision.CardJSON, &card)

		agentID := strings.TrimSpace(card.Requester.Id)
		if _, ok := visibleAgents[agentID]; !ok {
			if directAgent, exists := directRoomAgents[decision.RoomID]; exists {
				if _, ok := visibleAgents[directAgent]; ok {
					agentID = directAgent
				} else {
					agentID = ""
				}
			} else {
				agentID = ""
			}
		}
		if agentID == "" {
			continue
		}

		roomID := ""
		if visibleRooms == nil {
			roomID = decision.RoomID
		} else if _, ok := visibleRooms[decision.RoomID]; ok {
			roomID = decision.RoomID
		}

		workItemID := ""
		if decision.AlterEgoTaskID != nil {
			workItemID = strings.TrimSpace(*decision.AlterEgoTaskID)
		}

		label := nonEmptyOr(card.Title, nonEmptyOr(card.Intent, "Needs your approval"))
		signals = append(signals, NeedsYouSignal{
			AgentActorID:  agentID,
			DecisionID:    decision.DecisionID,
			RoomID:        roomID,
			WorkItemID:    workItemID,
			ActivityLabel: label,
			OccurredAt:    decision.CreatedAt.UTC(),
		})
	}

	// 2. Waiting WorkItems that require human action (excluding pure quota_reset waits).
	for _, entry := range inbox.WaitingWorkItems {
		if entry.Snoozed {
			continue
		}
		wi := entry.WorkItem
		waitingApproval := entry.NeedsApproval ||
			len(entry.PendingDecisionIDs) > 0 ||
			(wi.TaskExecution != nil && wi.TaskExecution.Status == "waiting_for_approval")
		if !waitingApproval {
			wakeSource := derefString(wi.WakeSource)
			waitReason := derefString(wi.WaitReason)
			if isQuotaWaitReason(wakeSource, waitReason) ||
				(wi.TaskExecution != nil && wi.TaskExecution.ReasonCode == taskexecution.QuotaStopReasonCode) {
				continue
			}
		}

		agentIDs := make([]string, 0, len(wi.Assignees))
		for _, assignee := range wi.Assignees {
			if _, ok := visibleAgents[assignee.Actor.ID]; ok {
				agentIDs = append(agentIDs, assignee.Actor.ID)
			}
		}
		if len(agentIDs) == 0 {
			if _, ok := visibleAgents[wi.UpdatedBy.ID]; ok {
				agentIDs = append(agentIDs, wi.UpdatedBy.ID)
			}
		}
		if len(agentIDs) == 0 {
			continue
		}

		decisionID := ""
		if len(entry.PendingDecisionIDs) > 0 {
			decisionID = entry.PendingDecisionIDs[0]
		}
		roomID := visibleRoomOrEmpty(derefString(wi.OriginRoomID), visibleRooms)
		if roomID == "" {
			roomID = visibleRoomOrEmpty(derefString(wi.WorkRoomID), visibleRooms)
		}
		label := nonEmptyOr(derefString(wi.WaitReason), wi.Title)
		for _, agentID := range agentIDs {
			signals = append(signals, NeedsYouSignal{
				AgentActorID:  agentID,
				DecisionID:    decisionID,
				RoomID:        roomID,
				WorkItemID:    wi.ID,
				ActivityLabel: label,
				OccurredAt:    wi.UpdatedAt.UTC(),
			})
		}
	}

	// 3. Blocked herdr-core terminals tied to a visible agent's WorkItem or Direct Room.
	for _, term := range inbox.HerdrTerminals {
		if term.Snoozed {
			continue
		}
		var targetAgents []string
		if term.WorkItemID != nil && *term.WorkItemID != "" {
			targetAgents = append(targetAgents, workItemAgents[*term.WorkItemID]...)
		}
		if len(targetAgents) == 0 && term.RoomID != nil && *term.RoomID != "" {
			if directAgent, ok := directRoomAgents[*term.RoomID]; ok {
				if _, visible := visibleAgents[directAgent]; visible {
					targetAgents = append(targetAgents, directAgent)
				}
			}
		}
		if len(targetAgents) == 0 {
			continue
		}
		roomID := visibleRoomOrEmpty(derefString(term.RoomID), visibleRooms)
		workItemID := derefString(term.WorkItemID)
		label := nonEmptyOr(term.BlockReason, nonEmptyOr(term.Title, "Blocked terminal waiting for input"))
		for _, agentID := range targetAgents {
			signals = append(signals, NeedsYouSignal{
				AgentActorID:  agentID,
				RoomID:        roomID,
				WorkItemID:    workItemID,
				ActivityLabel: label,
				OccurredAt:    term.UpdatedAt.UTC(),
			})
		}
	}

	return signals
}

type visibleRoomsContext struct {
	visibleRoomIDs   []string
	visibleRoomSet   map[string]struct{}
	directRoomAgents map[string]string
	teamProtocols    []TeamProtocolRoom
}

func (s *Service) currentTime() time.Time {
	if s != nil && s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

func (s *Service) warn(msg string, args ...any) {
	if s != nil && s.logger != nil {
		s.logger.Warn(msg, args...)
	}
}

type visibleAgentsResult struct {
	agents             []AgentProfile
	agentIDs           []string
	visibleAgentSet    map[string]struct{}
	lookAroundAgentIDs []string
	agentMgmtIDs       []string
	actorByMgmtID      map[string]string
	computerIDs        []string
}

// workItemVisibilitySQL returns a SQL predicate enforcing multi-human tenant
// visibility on work_items alias wiAlias:
//  1. Never visible if linked to another human's direct room.
//  2. If linked to an origin room (or thread), caller must be an active member
//     of the effective room via active_room_members.
//  3. Else if linked to a work room, caller must be an active member of it.
//  4. Else (no room links), caller must have created it, be assigned, or own /
//     be authorized for an assigned or creator agent (matching
//     AuthorizeAgentLookAroundRead).
func workItemVisibilitySQL(wiAlias, humanParam, authAgentsParam string) string {
	return fmt.Sprintf(`
  NOT EXISTS (
      SELECT 1
      FROM work_item_room_links l
      JOIN rooms r ON r.id = l.room_id
      WHERE l.work_item_id = %[1]s.id
        AND r.direct_human_actor_id IS NOT NULL
        AND r.direct_human_actor_id <> %[2]s
  )
  AND (
      EXISTS (
          SELECT 1
          FROM work_item_room_links origin_link
          JOIN rooms origin_room
            ON origin_room.id = origin_link.room_id
           AND origin_room.deleted_at IS NULL
          LEFT JOIN rooms parent_room
            ON parent_room.id = origin_room.parent_room_id
           AND parent_room.deleted_at IS NULL
          JOIN active_room_members membership
            ON membership.room_id = COALESCE(parent_room.id, origin_room.id)
           AND membership.actor_id = %[2]s
          WHERE origin_link.work_item_id = %[1]s.id
            AND origin_link.link_type = 'origin'
      )
      OR (
          NOT EXISTS (
              SELECT 1
              FROM work_item_room_links origin_link
              WHERE origin_link.work_item_id = %[1]s.id
                AND origin_link.link_type = 'origin'
          )
          AND (
              EXISTS (
                  SELECT 1
                  FROM work_item_room_links work_link
                  JOIN rooms work_room
                    ON work_room.id = work_link.room_id
                   AND work_room.deleted_at IS NULL
                  LEFT JOIN rooms parent_room
                    ON parent_room.id = work_room.parent_room_id
                   AND parent_room.deleted_at IS NULL
                  JOIN active_room_members membership
                    ON membership.room_id = COALESCE(parent_room.id, work_room.id)
                   AND membership.actor_id = %[2]s
                  WHERE work_link.work_item_id = %[1]s.id
                    AND work_link.link_type = 'work'
              )
              OR (
                  NOT EXISTS (
                      SELECT 1
                      FROM work_item_room_links any_link
                      WHERE any_link.work_item_id = %[1]s.id
                  )
                  AND (
                      %[1]s.created_by_actor_id = %[2]s
                      OR %[1]s.created_by_actor_id = ANY(%[3]s::text[])
                      OR EXISTS (
                          SELECT 1
                          FROM work_item_assignments assignment
                          WHERE assignment.work_item_id = %[1]s.id
                            AND (
                                assignment.actor_id = %[2]s
                                OR assignment.actor_id = ANY(%[3]s::text[])
                            )
                      )
                  )
              )
          )
      )
  )`, wiAlias, humanParam, authAgentsParam)
}

func (s *Service) loadVisibleAgents(
	ctx context.Context,
	accountID, tenantID, humanActorID string,
) (visibleAgentsResult, error) {
	// look_around_authorized mirrors AuthorizeAgentLookAroundRead in
	// internal/store/queries/look_around.sql so shared-room visibility never
	// exposes another human's private Agent Look Around config or suggestions.
	const query = `
SELECT registration.actor_id,
       coalesce(registration.agent_management_id, '')::text AS agent_management_id,
       agent.display_name,
       coalesce(registration.avatar_key, '')::text AS avatar_key,
       coalesce(registration.description, '')::text AS description,
       registration.agent_type,
       coalesce(registration.computer_id, '')::text AS computer_id,
       coalesce(registration.local_runtime_type, '')::text AS local_runtime_type,
       registration.updated_at,
       (
           registration.agent_type IN ('general', 'anotherme')
           AND (
               registration.created_by_actor_id = caller.id
               OR registration.user_artifact_owner_actor_id = caller.id
               OR (registration.agent_type = 'anotherme' AND registration.represented_human_actor_id = caller.id)
               OR (registration.agent_type = 'general' AND registration.visibility_scope = 'workspace')
           )
       )::boolean AS look_around_authorized
FROM agent_registrations registration
JOIN actors agent
  ON agent.id = registration.actor_id
 AND agent.tenant_id = registration.tenant_id
JOIN actors caller
  ON caller.tenant_id = registration.tenant_id
 AND caller.id = $3
 AND caller.account_id = $2
 AND caller.kind = 'human'
WHERE registration.tenant_id = $1
  AND registration.status = 'active'
  AND (
      registration.visibility_scope = 'workspace'
      OR registration.created_by_actor_id = caller.id
      OR (registration.agent_type = 'anotherme' AND registration.represented_human_actor_id = caller.id)
      OR EXISTS (
          SELECT 1
          FROM active_room_members caller_membership
          JOIN active_room_members agent_membership
            ON agent_membership.room_id = caller_membership.room_id
           AND agent_membership.actor_id = registration.actor_id
          WHERE caller_membership.actor_id = caller.id
      )
  )
ORDER BY registration.created_at ASC, registration.actor_id ASC
LIMIT 200`

	rows, err := s.pool.Query(ctx, query, tenantID, accountID, humanActorID)
	if err != nil {
		return visibleAgentsResult{}, err
	}
	defer rows.Close()

	res := visibleAgentsResult{
		agents:             make([]AgentProfile, 0),
		agentIDs:           make([]string, 0),
		visibleAgentSet:    make(map[string]struct{}),
		lookAroundAgentIDs: make([]string, 0),
		agentMgmtIDs:       make([]string, 0),
		actorByMgmtID:      make(map[string]string),
	}
	computerIDSet := make(map[string]struct{})
	for rows.Next() {
		var profile AgentProfile
		var updatedAt pgtype.Timestamptz
		var lookAroundAuthorized bool
		if err := rows.Scan(
			&profile.ActorID,
			&profile.AgentManagementID,
			&profile.DisplayName,
			&profile.AvatarKey,
			&profile.Description,
			&profile.AgentType,
			&profile.ComputerID,
			&profile.LocalRuntimeType,
			&updatedAt,
			&lookAroundAuthorized,
		); err != nil {
			return visibleAgentsResult{}, err
		}
		if updatedAt.Valid {
			profile.UpdatedAt = updatedAt.Time.UTC()
		}
		res.agents = append(res.agents, profile)
		res.agentIDs = append(res.agentIDs, profile.ActorID)
		res.visibleAgentSet[profile.ActorID] = struct{}{}
		if lookAroundAuthorized {
			res.lookAroundAgentIDs = append(res.lookAroundAgentIDs, profile.ActorID)
		}
		if profile.AgentManagementID != "" {
			res.agentMgmtIDs = append(res.agentMgmtIDs, profile.AgentManagementID)
			res.actorByMgmtID[profile.AgentManagementID] = profile.ActorID
		}
		if profile.ComputerID != "" {
			computerIDSet[profile.ComputerID] = struct{}{}
		}
	}
	res.computerIDs = mapKeys(computerIDSet)
	return res, rows.Err()
}

func (s *Service) loadVisibleRooms(
	ctx context.Context,
	tenantID, humanActorID string,
) (visibleRoomsContext, error) {
	result := visibleRoomsContext{
		visibleRoomIDs:   make([]string, 0),
		visibleRoomSet:   make(map[string]struct{}),
		directRoomAgents: make(map[string]string),
		teamProtocols:    make([]TeamProtocolRoom, 0),
	}

	const query = `
SELECT r.id,
       coalesce(r.direct_agent_actor_id, '')::text AS direct_agent_actor_id,
       r.team_md_document,
       r.team_md_updated_at
FROM rooms r
JOIN rooms access_room
  ON access_room.id = COALESCE(r.parent_room_id, r.id)
 AND access_room.deleted_at IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.actor_id = $2
WHERE r.tenant_id = $1
  AND r.deleted_at IS NULL`

	rows, err := s.pool.Query(ctx, query, tenantID, humanActorID)
	if err != nil {
		return result, err
	}
	defer rows.Close()

	for rows.Next() {
		var roomID, directAgentID string
		var teamDocBytes []byte
		var teamUpdatedAt pgtype.Timestamptz
		if err := rows.Scan(&roomID, &directAgentID, &teamDocBytes, &teamUpdatedAt); err != nil {
			return result, err
		}
		result.visibleRoomIDs = append(result.visibleRoomIDs, roomID)
		result.visibleRoomSet[roomID] = struct{}{}
		if directAgentID != "" {
			result.directRoomAgents[roomID] = directAgentID
		}
		if len(teamDocBytes) > 0 {
			var doc teammd.Document
			if err := json.Unmarshal(teamDocBytes, &doc); err == nil {
				var ts *time.Time
				if teamUpdatedAt.Valid {
					utc := teamUpdatedAt.Time.UTC()
					ts = &utc
				}
				result.teamProtocols = append(result.teamProtocols, TeamProtocolRoom{
					RoomID:    roomID,
					Document:  doc,
					UpdatedAt: ts,
				})
			}
		}
	}
	return result, rows.Err()
}

func (s *Service) loadSnapshotWorkItems(
	ctx context.Context,
	tenantID, humanActorID string,
	authorizedAgentIDs []string,
	visibleRooms map[string]struct{},
	now time.Time,
) ([]WorkItemSignal, error) {
	recentResolvedCutoff := now.Add(-2 * time.Minute)
	query := `
SELECT wi.id,
       wi.number,
       wi.title,
       wi.state,
       coalesce(wi.resolution, '')::text AS resolution,
       coalesce(wi.wait_reason, '')::text AS wait_reason,
       coalesce(wi.wake_source, '')::text AS wake_source,
       coalesce(wi.updated_by_actor_id, '')::text AS updated_by_actor_id,
       coalesce(wi.task_execution_status, '')::text AS task_execution_status,
       coalesce(wi.task_execution_reason_code, '')::text AS task_execution_reason_code,
       wi.task_execution_updated_at,
       wi.external_links,
       wi.created_at,
       wi.updated_at,
       coalesce(
           (SELECT array_agg(a.actor_id ORDER BY a.assigned_at ASC, a.actor_id ASC)
            FROM work_item_assignments a
            WHERE a.work_item_id = wi.id),
           '{}'::text[]
       ) AS assignee_actor_ids,
       coalesce(
           (SELECT l.room_id FROM work_item_room_links l
            WHERE l.work_item_id = wi.id AND l.link_type = 'origin'
            LIMIT 1),
           ''
       )::text AS origin_room_id,
       coalesce(
           (SELECT l.room_id FROM work_item_room_links l
            WHERE l.work_item_id = wi.id AND l.link_type = 'work'
            LIMIT 1),
           ''
       )::text AS work_room_id
FROM work_items wi
WHERE wi.tenant_id = $1
  AND wi.archived_at IS NULL
  AND (
      wi.state IN ('open', 'in_progress', 'waiting')
      OR (wi.state = 'resolved' AND wi.updated_at >= $3)
  )
  AND ` + workItemVisibilitySQL("wi", "$2", "$5") + `
ORDER BY wi.updated_at DESC, wi.id DESC
LIMIT $4`

	rows, err := s.pool.Query(ctx, query, tenantID, humanActorID, recentResolvedCutoff, snapshotWorkItemsLimit, nonNilStrings(authorizedAgentIDs))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return scanWorkItemSignals(rows, visibleRooms)
}

func (s *Service) loadTimelapseWorkItems(
	ctx context.Context,
	tenantID, humanActorID string,
	authorizedAgentIDs, agentMgmtIDs []string,
	visibleRooms map[string]struct{},
	windowStart, windowEnd time.Time,
) ([]WorkItemSignal, error) {
	monthKeys := monthKeysInRange(windowStart, windowEnd)
	query := `
WITH candidate_ids AS (
    SELECT wi.id
    FROM work_items wi
    WHERE wi.tenant_id = $1
      AND wi.archived_at IS NULL
      AND wi.updated_at >= $3
      AND (
          wi.updated_at <= $4
          OR (wi.created_at >= $3 AND wi.created_at <= $4)
          OR (wi.task_execution_updated_at IS NOT NULL AND wi.task_execution_updated_at >= $3 AND wi.task_execution_updated_at <= $4)
      )
    UNION
    SELECT act.work_item_id AS id
    FROM work_item_activities act
    WHERE act.tenant_id = $1
      AND act.occurred_at >= $3
      AND act.occurred_at <= $4
    UNION
    SELECT j.work_item_id AS id
    FROM agent_memory_journal_entries j
    WHERE j.agent_id = ANY($7::text[])
      AND j.month_key = ANY($8::text[])
      AND j.occurred_at >= $3
      AND j.occurred_at <= $4
)
SELECT wi.id,
       wi.number,
       wi.title,
       wi.state,
       coalesce(wi.resolution, '')::text AS resolution,
       coalesce(wi.wait_reason, '')::text AS wait_reason,
       coalesce(wi.wake_source, '')::text AS wake_source,
       coalesce(wi.updated_by_actor_id, '')::text AS updated_by_actor_id,
       coalesce(wi.task_execution_status, '')::text AS task_execution_status,
       coalesce(wi.task_execution_reason_code, '')::text AS task_execution_reason_code,
       wi.task_execution_updated_at,
       wi.external_links,
       wi.created_at,
       wi.updated_at,
       coalesce(
           (SELECT array_agg(a.actor_id ORDER BY a.assigned_at ASC, a.actor_id ASC)
            FROM work_item_assignments a
            WHERE a.work_item_id = wi.id),
           '{}'::text[]
       ) AS assignee_actor_ids,
       coalesce(
           (SELECT l.room_id FROM work_item_room_links l
            WHERE l.work_item_id = wi.id AND l.link_type = 'origin'
            LIMIT 1),
           ''
       )::text AS origin_room_id,
       coalesce(
           (SELECT l.room_id FROM work_item_room_links l
            WHERE l.work_item_id = wi.id AND l.link_type = 'work'
            LIMIT 1),
           ''
       )::text AS work_room_id
FROM candidate_ids c
JOIN work_items wi ON wi.id = c.id
WHERE wi.tenant_id = $1
  AND wi.archived_at IS NULL
  AND ` + workItemVisibilitySQL("wi", "$2", "$6") + `
ORDER BY wi.updated_at DESC, wi.id DESC
LIMIT $5`

	rows, err := s.pool.Query(
		ctx,
		query,
		tenantID,
		humanActorID,
		windowStart,
		windowEnd,
		timelapseWorkItemsLimit,
		nonNilStrings(authorizedAgentIDs),
		nonNilStrings(agentMgmtIDs),
		monthKeys,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return scanWorkItemSignals(rows, visibleRooms)
}

type rowScanner interface {
	Next() bool
	Scan(dest ...any) error
	Err() error
}

func scanWorkItemSignals(rows rowScanner, visibleRooms map[string]struct{}) ([]WorkItemSignal, error) {
	items := make([]WorkItemSignal, 0)
	for rows.Next() {
		var sig WorkItemSignal
		var execUpdatedAt, createdAt, updatedAt pgtype.Timestamptz
		var externalLinksRaw []byte
		var originRoomID, workRoomID string
		if err := rows.Scan(
			&sig.ID,
			&sig.Number,
			&sig.Title,
			&sig.State,
			&sig.Resolution,
			&sig.WaitReason,
			&sig.WakeSource,
			&sig.UpdatedByActorID,
			&sig.TaskExecutionStatus,
			&sig.TaskExecutionReasonCode,
			&execUpdatedAt,
			&externalLinksRaw,
			&createdAt,
			&updatedAt,
			&sig.AssigneeActorIDs,
			&originRoomID,
			&workRoomID,
		); err != nil {
			return nil, err
		}
		if execUpdatedAt.Valid {
			utc := execUpdatedAt.Time.UTC()
			sig.TaskExecutionUpdatedAt = &utc
		}
		if createdAt.Valid {
			sig.CreatedAt = createdAt.Time.UTC()
		}
		if updatedAt.Valid {
			sig.UpdatedAt = updatedAt.Time.UTC()
		}
		sig.ExternalLinks = workitem.DecodeExternalLinks(externalLinksRaw)
		sig.OriginRoomID = visibleRoomOrEmpty(originRoomID, visibleRooms)
		sig.WorkRoomID = visibleRoomOrEmpty(workRoomID, visibleRooms)
		items = append(items, sig)
	}
	return items, rows.Err()
}

func (s *Service) loadSnapshotRuns(
	ctx context.Context,
	tenantID, humanActorID string,
	agentIDs, visibleRoomIDs, authorizedAgentIDs []string,
	now time.Time,
) ([]RunSignal, error) {
	if len(agentIDs) == 0 {
		return nil, nil
	}
	cutoff := now.Add(-ErrorSignalRecencyWindow)
	query := `
WITH visible_contexts AS (
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id
    FROM agent_execution_contexts context
    WHERE context.tenant_id = $1
      AND context.agent_actor_id = ANY($2::text[])
),
candidate_runs AS (
    SELECT run.run_id,
           context.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.usage,
           run.started_at,
           run.finished_at,
           run.created_at,
           run.updated_at
    FROM visible_contexts context
    JOIN agent_local_runs run
      ON run.context_key = context.context_key
    WHERE run.status IN ('running', 'queued')
    UNION ALL
    SELECT run.run_id,
           context.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.usage,
           run.started_at,
           run.finished_at,
           run.created_at,
           run.updated_at
    FROM visible_contexts context
    JOIN agent_local_runs run
      ON run.context_key = context.context_key
    WHERE run.finished_at IS NOT NULL
      AND run.finished_at >= $5
),
ranked_runs AS (
    SELECT c.run_id,
           c.agent_actor_id,
           c.effective_room_id,
           c.task_id,
           c.status,
           c.visibility_title,
           c.terminal,
           c.usage,
           c.started_at,
           c.finished_at,
           c.created_at,
           c.updated_at,
           ROW_NUMBER() OVER (
               PARTITION BY c.agent_actor_id
               ORDER BY COALESCE(c.finished_at, c.updated_at, c.created_at) DESC, c.run_id DESC
           ) AS rn
    FROM candidate_runs c
    WHERE (
        (c.effective_room_id <> '' AND c.effective_room_id = ANY($3::text[]))
        OR (
            c.effective_room_id = ''
            AND (
                (c.task_id = '' AND c.agent_actor_id = ANY($7::text[]))
                OR (
                    c.task_id <> ''
                    AND EXISTS (
                        SELECT 1
                        FROM work_items wi
                        WHERE wi.id = c.task_id
                          AND wi.tenant_id = $1
                          AND wi.archived_at IS NULL
                          AND ` + workItemVisibilitySQL("wi", "$4", "$7") + `
                    )
                )
            )
        )
    )
      AND (
        c.status <> 'failed'
        OR c.task_id = ''
        OR NOT EXISTS (
            SELECT 1
            FROM work_items wi_closed
            WHERE wi_closed.id = c.task_id
              AND wi_closed.tenant_id = $1
              AND (wi_closed.state = 'resolved' OR wi_closed.archived_at IS NOT NULL)
        )
    )
)
SELECT run_id, agent_actor_id, effective_room_id, task_id, status,
       CASE WHEN status = 'running' THEN agent_local_run_replied(run_id)::boolean ELSE false END AS replied,
       visibility_title, terminal, usage, started_at, finished_at, created_at, updated_at
FROM ranked_runs
WHERE rn <= $6
ORDER BY agent_actor_id ASC, rn ASC`

	rows, err := s.pool.Query(
		ctx,
		query,
		tenantID,
		agentIDs,
		nonNilStrings(visibleRoomIDs),
		humanActorID,
		cutoff,
		snapshotRunsPerAgentLimit,
		nonNilStrings(authorizedAgentIDs),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return scanRunSignals(rows)
}

func (s *Service) loadTimelapseRuns(
	ctx context.Context,
	tenantID, humanActorID string,
	agentIDs, visibleRoomIDs, authorizedAgentIDs []string,
	windowStart, windowEnd time.Time,
) ([]RunSignal, error) {
	if len(agentIDs) == 0 {
		return nil, nil
	}
	query := `
WITH visible_contexts AS (
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id
    FROM agent_execution_contexts context
    WHERE context.tenant_id = $1
      AND context.agent_actor_id = ANY($2::text[])
),
candidate_runs AS (
    SELECT run.run_id,
           context.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.usage,
           run.started_at,
           run.finished_at,
           run.created_at,
           run.updated_at
    FROM visible_contexts context
    JOIN agent_local_runs run
      ON run.context_key = context.context_key
    WHERE run.finished_at IS NOT NULL
      AND run.finished_at >= $5
      AND (
          (run.started_at IS NOT NULL AND run.started_at <= $6)
          OR (run.started_at IS NULL AND run.created_at <= $6)
      )
    UNION ALL
    SELECT run.run_id,
           context.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.usage,
           run.started_at,
           run.finished_at,
           run.created_at,
           run.updated_at
    FROM visible_contexts context
    JOIN agent_local_runs run
      ON run.context_key = context.context_key
    WHERE run.finished_at IS NULL
      AND run.updated_at >= $5
      AND (
          (run.started_at IS NOT NULL AND run.started_at <= $6)
          OR (run.started_at IS NULL AND run.created_at <= $6)
      )
)
SELECT c.run_id,
       c.agent_actor_id,
       c.effective_room_id,
       c.task_id,
       c.status,
       false::boolean AS replied,
       c.visibility_title,
       c.terminal,
       c.usage,
       c.started_at,
       c.finished_at,
       c.created_at,
       c.updated_at
FROM candidate_runs c
WHERE (
    (c.effective_room_id <> '' AND c.effective_room_id = ANY($3::text[]))
    OR (
        c.effective_room_id = ''
        AND (
            (c.task_id = '' AND c.agent_actor_id = ANY($8::text[]))
            OR (
                c.task_id <> ''
                AND EXISTS (
                    SELECT 1
                    FROM work_items wi
                    WHERE wi.id = c.task_id
                      AND wi.tenant_id = $1
                      AND wi.archived_at IS NULL
                      AND ` + workItemVisibilitySQL("wi", "$4", "$8") + `
                )
            )
        )
    )
)
ORDER BY COALESCE(c.finished_at, c.updated_at, c.created_at) ASC, c.run_id ASC
LIMIT $7`

	rows, err := s.pool.Query(
		ctx,
		query,
		tenantID,
		agentIDs,
		nonNilStrings(visibleRoomIDs),
		humanActorID,
		windowStart,
		windowEnd,
		timelapseRunsLimit,
		nonNilStrings(authorizedAgentIDs),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return scanRunSignals(rows)
}

type runTerminalPayload struct {
	Type    string `json:"type"`
	Reason  string `json:"reason"`
	Error   string `json:"error"`
	Failure *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"failure"`
}

func scanRunSignals(rows rowScanner) ([]RunSignal, error) {
	runs := make([]RunSignal, 0)
	for rows.Next() {
		var sig RunSignal
		var terminalRaw, usageRaw []byte
		var startedAt, finishedAt, createdAt, updatedAt pgtype.Timestamptz
		if err := rows.Scan(
			&sig.RunID,
			&sig.AgentActorID,
			&sig.RoomID,
			&sig.WorkItemID,
			&sig.Status,
			&sig.Replied,
			&sig.VisibilityTitle,
			&terminalRaw,
			&usageRaw,
			&startedAt,
			&finishedAt,
			&createdAt,
			&updatedAt,
		); err != nil {
			return nil, err
		}
		if startedAt.Valid {
			utc := startedAt.Time.UTC()
			sig.StartedAt = &utc
		}
		if finishedAt.Valid {
			utc := finishedAt.Time.UTC()
			sig.FinishedAt = &utc
		}
		if createdAt.Valid {
			sig.CreatedAt = createdAt.Time.UTC()
		}
		if updatedAt.Valid {
			sig.UpdatedAt = updatedAt.Time.UTC()
		}
		sig.ErrorMessage, sig.QuotaRateLimited = parseRunTerminal(terminalRaw)
		sig.CompactionCount = parseRunUsageCompactions(usageRaw)
		runs = append(runs, sig)
	}
	return runs, rows.Err()
}

func parseRunTerminal(raw []byte) (string, bool) {
	if len(raw) == 0 {
		return "", false
	}
	var payload runTerminalPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return "", false
	}
	msg := strings.TrimSpace(payload.Error)
	if payload.Failure != nil && strings.TrimSpace(payload.Failure.Message) != "" {
		msg = strings.TrimSpace(payload.Failure.Message)
	}
	if msg == "" {
		msg = strings.TrimSpace(payload.Reason)
	}
	lowerMsg := strings.ToLower(msg)
	lowerReason := strings.ToLower(strings.TrimSpace(payload.Reason))
	lowerCode := ""
	if payload.Failure != nil {
		lowerCode = strings.ToLower(strings.TrimSpace(payload.Failure.Code))
	}
	quotaLimited := lowerReason == taskexecution.QuotaStopReasonCode ||
		strings.Contains(lowerCode, "rate_limit") ||
		strings.Contains(lowerCode, "quota") ||
		strings.Contains(lowerMsg, "quota") ||
		strings.Contains(lowerMsg, "rate_limit") ||
		strings.Contains(lowerMsg, "rate limit")
	return msg, quotaLimited
}

func parseRunUsageCompactions(raw []byte) int64 {
	if len(raw) == 0 {
		return 0
	}
	var byOperation map[string][]agentruntimestate.RunUsage
	if err := json.Unmarshal(raw, &byOperation); err != nil {
		return 0
	}
	var total int64
	for _, entries := range byOperation {
		for _, usage := range entries {
			if usage.CompactionCount != nil && *usage.CompactionCount > 0 {
				total += *usage.CompactionCount
			}
		}
	}
	return total
}

func (s *Service) loadRecentCompactions(
	ctx context.Context,
	tenantID, humanActorID string,
	agentIDs, visibleRoomIDs, authorizedAgentIDs []string,
	now time.Time,
) ([]CompactionSignal, error) {
	if len(agentIDs) == 0 {
		return nil, nil
	}
	cutoff := now.Add(-CompactingTTL * 2)
	query := `
SELECT context.agent_actor_id,
       context.compaction_state,
       context.updated_at
FROM agent_execution_contexts context
WHERE context.tenant_id = $1
  AND context.agent_actor_id = ANY($2::text[])
  AND context.terminal_reason IS NULL
  AND context.compaction_state IS NOT NULL
  AND context.updated_at >= $5
  AND (
      (context.room_id IS NOT NULL AND context.room_id = ANY($3::text[]))
      OR (
          context.room_id IS NULL
          AND (
              (context.task_id IS NULL AND context.agent_actor_id = ANY($6::text[]))
              OR (
                  context.task_id IS NOT NULL
                  AND EXISTS (
                      SELECT 1
                      FROM work_items wi
                      WHERE wi.id = context.task_id
                        AND wi.tenant_id = $1
                        AND wi.archived_at IS NULL
                        AND ` + workItemVisibilitySQL("wi", "$4", "$6") + `
                  )
              )
          )
      )
  )`

	rows, err := s.pool.Query(
		ctx,
		query,
		tenantID,
		agentIDs,
		nonNilStrings(visibleRoomIDs),
		humanActorID,
		cutoff,
		nonNilStrings(authorizedAgentIDs),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]CompactionSignal, 0)
	for rows.Next() {
		var agentActorID string
		var rawState []byte
		var updatedAt pgtype.Timestamptz
		if err := rows.Scan(&agentActorID, &rawState, &updatedAt); err != nil {
			return nil, err
		}
		var state agentruntimestate.CompactionState
		if err := json.Unmarshal(rawState, &state); err != nil {
			continue
		}
		occurredAt := updatedAt.Time.UTC()
		if state.LastRunAtMs != nil && *state.LastRunAtMs > 0 {
			candidate := time.UnixMilli(*state.LastRunAtMs).UTC()
			if candidate.After(occurredAt) {
				occurredAt = candidate
			}
		}
		out = append(out, CompactionSignal{
			AgentActorID:  agentActorID,
			NoticePending: state.NoticePending,
			OccurredAt:    occurredAt,
		})
	}
	return out, rows.Err()
}

func (s *Service) loadLookAroundConfigs(
	ctx context.Context,
	tenantID string,
	agentIDs []string,
) ([]LookAroundSignal, error) {
	if len(agentIDs) == 0 {
		return nil, nil
	}
	const query = `
SELECT agent_actor_id, last_status, last_run_at, consecutive_failures, updated_at
FROM agent_look_around_configs
WHERE tenant_id = $1
  AND agent_actor_id = ANY($2::text[])`

	rows, err := s.pool.Query(ctx, query, tenantID, agentIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]LookAroundSignal, 0)
	for rows.Next() {
		var sig LookAroundSignal
		var lastRunAt, updatedAt pgtype.Timestamptz
		if err := rows.Scan(&sig.AgentActorID, &sig.LastStatus, &lastRunAt, &sig.ConsecutiveFailures, &updatedAt); err != nil {
			return nil, err
		}
		if lastRunAt.Valid {
			utc := lastRunAt.Time.UTC()
			sig.LastRunAt = &utc
		}
		if updatedAt.Valid {
			sig.UpdatedAt = updatedAt.Time.UTC()
		}
		out = append(out, sig)
	}
	return out, rows.Err()
}

func (s *Service) loadSubscriptionPoolQuotaWaits(
	ctx context.Context,
	tenantID, humanActorID string,
	agents []AgentProfile,
	computerIDs []string,
	now time.Time,
) ([]QuotaWaitSignal, error) {
	if len(computerIDs) == 0 {
		return nil, nil
	}
	const query = `
SELECT s.computer_id, s.runtime, s.status, s.cooldown_until, s.window_reset_at, s.updated_at
FROM local_computer_subscription_accounts s
JOIN local_computers lc
  ON lc.computer_id = s.computer_id
 AND lc.owner_tenant_id = $1
 AND lc.owner_actor_id = $2
 AND lc.status <> 'removed'
WHERE s.tenant_id = $1
  AND s.owner_actor_id = $2
  AND s.computer_id = ANY($3::text[])
  AND s.enabled = true`

	rows, err := s.pool.Query(ctx, query, tenantID, humanActorID, computerIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	type poolBucket struct {
		readyCount       int
		rateLimitedCount int
		earliestResetAt  *time.Time
		latestUpdatedAt  time.Time
	}
	buckets := make(map[string]*poolBucket)
	for rows.Next() {
		var computerID, runtime, status string
		var cooldownUntil, windowResetAt, updatedAt pgtype.Timestamptz
		if err := rows.Scan(&computerID, &runtime, &status, &cooldownUntil, &windowResetAt, &updatedAt); err != nil {
			return nil, err
		}
		key := computerID + "|" + strings.ToLower(strings.TrimSpace(runtime))
		b, ok := buckets[key]
		if !ok {
			b = &poolBucket{}
			buckets[key] = b
		}
		if updatedAt.Valid && updatedAt.Time.After(b.latestUpdatedAt) {
			b.latestUpdatedAt = updatedAt.Time.UTC()
		}
		effectiveStatus := status
		if status == subscriptionpool.StatusRateLimited && cooldownUntil.Valid && !cooldownUntil.Time.After(now) {
			effectiveStatus = subscriptionpool.StatusReady
		}
		switch effectiveStatus {
		case subscriptionpool.StatusReady:
			b.readyCount++
		case subscriptionpool.StatusRateLimited:
			b.rateLimitedCount++
			var resetCandidate *time.Time
			if cooldownUntil.Valid {
				utc := cooldownUntil.Time.UTC()
				resetCandidate = &utc
			} else if windowResetAt.Valid {
				utc := windowResetAt.Time.UTC()
				resetCandidate = &utc
			}
			b.earliestResetAt = pickEarlierResetAt(b.earliestResetAt, resetCandidate, now)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	out := make([]QuotaWaitSignal, 0)
	for _, agent := range agents {
		if agent.ComputerID == "" || agent.LocalRuntimeType == "" {
			continue
		}
		key := agent.ComputerID + "|" + strings.ToLower(strings.TrimSpace(agent.LocalRuntimeType))
		b, ok := buckets[key]
		if !ok || b.readyCount > 0 || b.rateLimitedCount == 0 {
			continue
		}
		if b.earliestResetAt != nil && !b.earliestResetAt.After(now) {
			continue
		}
		out = append(out, QuotaWaitSignal{
			AgentActorID: agent.ActorID,
			ResetAt:      b.earliestResetAt,
			Reason:       "Waiting for subscription quota reset",
			OccurredAt:   b.latestUpdatedAt,
		})
	}
	return out, nil
}

func (s *Service) loadRecentHandoffs(
	ctx context.Context,
	tenantID string,
	agentIDs, visibleRoomIDs []string,
	visibleRoomSet map[string]struct{},
	now time.Time,
) ([]HandoffSignal, error) {
	if len(agentIDs) == 0 || len(visibleRoomIDs) == 0 {
		return nil, nil
	}
	cutoff := now.Add(-RecentHandoffWindow)
	const query = `
SELECT act.actor_id,
       coalesce(act.target_actor_id, '')::text AS target_actor_id,
       coalesce(
           NULLIF(act.room_id, ''),
           (SELECT l.room_id FROM work_item_room_links l WHERE l.work_item_id = act.work_item_id AND l.link_type = 'origin' LIMIT 1),
           (SELECT l.room_id FROM work_item_room_links l WHERE l.work_item_id = act.work_item_id AND l.link_type = 'work' LIMIT 1),
           ''
       )::text AS effective_room_id,
       coalesce(wi.title, '')::text AS title,
       act.occurred_at
FROM work_item_activities act
JOIN work_items wi
  ON wi.id = act.work_item_id
 AND wi.tenant_id = act.tenant_id
 AND wi.archived_at IS NULL
WHERE act.tenant_id = $1
  AND act.kind = 'assignment_added'
  AND act.occurred_at >= $2
  AND act.actor_id = ANY($3::text[])
  AND act.target_actor_id = ANY($3::text[])
  AND act.actor_id <> act.target_actor_id
ORDER BY act.occurred_at DESC, act.id DESC
LIMIT $4`

	rows, err := s.pool.Query(ctx, query, tenantID, cutoff, agentIDs, snapshotHandoffsLimit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]HandoffSignal, 0)
	for rows.Next() {
		var sig HandoffSignal
		var roomID string
		var occurredAt pgtype.Timestamptz
		if err := rows.Scan(&sig.FromActorID, &sig.ToActorID, &roomID, &sig.Label, &occurredAt); err != nil {
			return nil, err
		}
		roomID = visibleRoomOrEmpty(roomID, visibleRoomSet)
		if roomID == "" {
			continue
		}
		sig.RoomID = roomID
		if occurredAt.Valid {
			sig.OccurredAt = occurredAt.Time.UTC()
		}
		out = append(out, sig)
	}
	return out, rows.Err()
}

func (s *Service) loadTimelapseActivities(
	ctx context.Context,
	tenantID, humanActorID string,
	authorizedAgentIDs, visibleRoomIDs []string,
	visibleRooms map[string]struct{},
	windowStart, windowEnd time.Time,
) ([]WorkItemActivitySignal, error) {
	query := `
SELECT act.id,
       act.work_item_id,
       wi.title,
       act.kind,
       act.actor_id,
       coalesce(act.target_actor_id, '')::text AS target_actor_id,
       coalesce(act.from_state, '')::text AS from_state,
       coalesce(act.to_state, '')::text AS to_state,
       coalesce(act.room_id, '')::text AS room_id,
       coalesce(wi.wait_reason, '')::text AS wait_reason,
       coalesce(wi.wake_source, '')::text AS wake_source,
       act.occurred_at
FROM work_item_activities act
JOIN work_items wi
  ON wi.id = act.work_item_id
 AND wi.tenant_id = act.tenant_id
 AND wi.archived_at IS NULL
WHERE act.tenant_id = $1
  AND act.occurred_at >= $3
  AND act.occurred_at <= $4
  AND act.kind IN ('created', 'state_transitioned', 'assignment_added')
  AND (
      act.room_id IS NULL
      OR act.room_id = ''
      OR act.room_id = ANY($6::text[])
  )
  AND ` + workItemVisibilitySQL("wi", "$2", "$7") + `
ORDER BY act.occurred_at ASC, act.id ASC
LIMIT $5`

	rows, err := s.pool.Query(
		ctx,
		query,
		tenantID,
		humanActorID,
		windowStart,
		windowEnd,
		timelapseActivitiesLimit,
		nonNilStrings(visibleRoomIDs),
		nonNilStrings(authorizedAgentIDs),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]WorkItemActivitySignal, 0)
	for rows.Next() {
		var sig WorkItemActivitySignal
		var occurredAt pgtype.Timestamptz
		if err := rows.Scan(
			&sig.ID,
			&sig.WorkItemID,
			&sig.WorkItemTitle,
			&sig.Kind,
			&sig.ActorID,
			&sig.TargetActorID,
			&sig.FromState,
			&sig.ToState,
			&sig.RoomID,
			&sig.WaitReason,
			&sig.WakeSource,
			&occurredAt,
		); err != nil {
			return nil, err
		}
		sig.RoomID = visibleRoomOrEmpty(sig.RoomID, visibleRooms)
		if occurredAt.Valid {
			sig.OccurredAt = occurredAt.Time.UTC()
		}
		out = append(out, sig)
	}
	return out, rows.Err()
}

func (s *Service) loadTimelapseJournals(
	ctx context.Context,
	tenantID, humanActorID string,
	authorizedAgentIDs, agentMgmtIDs []string,
	actorByMgmtID map[string]string,
	windowStart, windowEnd time.Time,
) ([]JournalEntrySignal, error) {
	if len(agentMgmtIDs) == 0 {
		return nil, nil
	}
	monthKeys := monthKeysInRange(windowStart, windowEnd)
	query := `
SELECT j.id,
       j.agent_id,
       j.work_item_id,
       j.entry_line,
       j.occurred_at
FROM agent_memory_journal_entries j
WHERE j.agent_id = ANY($1::text[])
  AND j.month_key = ANY($7::text[])
  AND j.occurred_at >= $4
  AND j.occurred_at <= $5
  AND EXISTS (
      SELECT 1
      FROM work_items wi
      WHERE wi.id = j.work_item_id
        AND wi.tenant_id = $2
        AND wi.archived_at IS NULL
        AND ` + workItemVisibilitySQL("wi", "$3", "$8") + `
  )
ORDER BY j.occurred_at ASC, j.id ASC
LIMIT $6`

	rows, err := s.pool.Query(
		ctx,
		query,
		agentMgmtIDs,
		tenantID,
		humanActorID,
		windowStart,
		windowEnd,
		timelapseJournalsLimit,
		monthKeys,
		nonNilStrings(authorizedAgentIDs),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]JournalEntrySignal, 0)
	for rows.Next() {
		var id, agentMgmtID, workItemID, entryLine string
		var occurredAt pgtype.Timestamptz
		if err := rows.Scan(&id, &agentMgmtID, &workItemID, &entryLine, &occurredAt); err != nil {
			return nil, err
		}
		actorID, ok := actorByMgmtID[agentMgmtID]
		if !ok {
			continue
		}
		sig := JournalEntrySignal{
			ID:           id,
			AgentActorID: actorID,
			WorkItemID:   workItemID,
			EntryLine:    entryLine,
		}
		if occurredAt.Valid {
			sig.OccurredAt = occurredAt.Time.UTC()
		}
		out = append(out, sig)
	}
	return out, rows.Err()
}

func (s *Service) loadTimelapseLookAroundEvents(
	ctx context.Context,
	tenantID string,
	agentIDs []string,
	windowStart, windowEnd time.Time,
) ([]LookAroundEventSignal, error) {
	if len(agentIDs) == 0 {
		return nil, nil
	}

	// 1. Persisted Look Around sweep timestamps.
	const configQuery = `
SELECT agent_actor_id, last_run_at, last_status
FROM agent_look_around_configs
WHERE tenant_id = $1
  AND agent_actor_id = ANY($2::text[])
  AND last_run_at IS NOT NULL
  AND last_run_at >= $3
  AND last_run_at <= $4`

	events := make([]LookAroundEventSignal, 0)
	sweepIndexByAgent := make(map[string]int)

	cfgRows, err := s.pool.Query(ctx, configQuery, tenantID, agentIDs, windowStart, windowEnd)
	if err != nil {
		return nil, err
	}
	defer cfgRows.Close()
	for cfgRows.Next() {
		var agentActorID, lastStatus string
		var lastRunAt pgtype.Timestamptz
		if err := cfgRows.Scan(&agentActorID, &lastRunAt, &lastStatus); err != nil {
			return nil, err
		}
		if !lastRunAt.Valid || lastStatus == "failed" || lastStatus == "auto_disabled" {
			continue
		}
		ts := lastRunAt.Time.UTC()
		sweepIndexByAgent[agentActorID] = len(events)
		events = append(events, LookAroundEventSignal{
			ID:           "sweep:" + agentActorID + ":" + ts.Format(time.RFC3339),
			AgentActorID: agentActorID,
			Title:        "Completed Look Around sweep",
			OccurredAt:   ts,
		})
	}
	if err := cfgRows.Err(); err != nil {
		return nil, err
	}

	// 2. Suggestions created during Look Around sweeps in the window; cluster
	// suggestions within 60s of the same agent's sweep so each sweep counts once.
	const suggestionQuery = `
SELECT id, agent_actor_id, title, created_at
FROM agent_suggestions
WHERE tenant_id = $1
  AND agent_actor_id = ANY($2::text[])
  AND created_at >= $3
  AND created_at <= $4
ORDER BY agent_actor_id ASC, created_at ASC, id ASC
LIMIT $5`

	suggRows, err := s.pool.Query(ctx, suggestionQuery, tenantID, agentIDs, windowStart, windowEnd, timelapseSuggestionsLimit)
	if err != nil {
		return nil, err
	}
	defer suggRows.Close()

	lastSweepByAgent := make(map[string]time.Time)
	for agentID, idx := range sweepIndexByAgent {
		lastSweepByAgent[agentID] = events[idx].OccurredAt
	}

	for suggRows.Next() {
		var id, agentActorID, title string
		var createdAt pgtype.Timestamptz
		if err := suggRows.Scan(&id, &agentActorID, &title, &createdAt); err != nil {
			return nil, err
		}
		if !createdAt.Valid {
			continue
		}
		ts := createdAt.Time.UTC()
		if prevTS, exists := lastSweepByAgent[agentActorID]; exists {
			delta := ts.Sub(prevTS)
			if delta < 0 {
				delta = -delta
			}
			if delta <= lookAroundSweepMergeGap {
				if idx, ok := sweepIndexByAgent[agentActorID]; ok && events[idx].Title == "Completed Look Around sweep" && strings.TrimSpace(title) != "" {
					events[idx].Title = title
				}
				continue
			}
		}
		lastSweepByAgent[agentActorID] = ts
		sweepIndexByAgent[agentActorID] = len(events)
		events = append(events, LookAroundEventSignal{
			ID:           "sugg:" + id,
			AgentActorID: agentActorID,
			Title:        title,
			OccurredAt:   ts,
		})
	}
	if err := suggRows.Err(); err != nil {
		return nil, err
	}

	return events, nil
}

func visibleRoomOrEmpty(roomID string, visibleRooms map[string]struct{}) string {
	trimmed := strings.TrimSpace(roomID)
	if trimmed == "" {
		return ""
	}
	if visibleRooms == nil {
		return trimmed
	}
	if _, ok := visibleRooms[trimmed]; ok {
		return trimmed
	}
	return ""
}

func derefString(ptr *string) string {
	if ptr == nil {
		return ""
	}
	return strings.TrimSpace(*ptr)
}

func mapKeys(set map[string]struct{}) []string {
	if len(set) == 0 {
		return nil
	}
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	return keys
}

func nonNilStrings(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

// monthKeysInRange returns every YYYY-MM partition key overlapping
// [windowStart-24h, windowEnd+24h] in UTC so queries can use the leading
// (agent_id, month_key) composite index safely across timezone boundaries.
func monthKeysInRange(windowStart, windowEnd time.Time) []string {
	start := windowStart.UTC().Add(-24 * time.Hour)
	end := windowEnd.UTC().Add(24 * time.Hour)
	if end.Before(start) {
		end = start
	}
	cur := time.Date(start.Year(), start.Month(), 1, 0, 0, 0, 0, time.UTC)
	limit := time.Date(end.Year(), end.Month(), 1, 0, 0, 0, 0, time.UTC)
	keys := make([]string, 0, 3)
	for !cur.After(limit) {
		keys = append(keys, cur.Format("2006-01"))
		cur = cur.AddDate(0, 1, 0)
	}
	return keys
}
