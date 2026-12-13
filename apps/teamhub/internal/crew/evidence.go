package crew

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// HelperRecord summarizes one Sponsor-owned General Agent for diagnosis and validation.
type HelperRecord struct {
	ActorID     string
	DisplayName string
	Description string
	Status      string
	AvatarKey   string
}

// FeedbackMemory captures prior user feedback and revision context passed to Another Me.
type FeedbackMemory struct {
	FeedbackID      string
	RevisionID      string
	Outcome         string
	Note            string
	TemplateKind    string
	ScenarioKeys    []string
	RevisionSummary string
	CreatedAt       time.Time
}

// SuppressionMemory captures remembered user snoozes or permanent dismissals per matter.
type SuppressionMemory struct {
	MatterKey           string
	Scope               string
	EvidenceFingerprint string
	Reason              string
	UntilAt             *time.Time
}

// EvidenceBundle holds minimal, private, structured work records for one owner.
// It never scans chat message prose, attachments, personal wiki, or memory text.
type EvidenceBundle struct {
	TenantID            string
	OwnerActorID        string
	WindowDays          int
	ExtractedAt         time.Time
	ActiveHelpers       map[string]HelperRecord
	ArchivedHelpers     map[string]HelperRecord
	Items               []httpapi.CrewEvidenceItem
	ByID                map[string]httpapi.CrewEvidenceItem
	Feedback            []FeedbackMemory
	Suppressions        []SuppressionMemory
	BaselineMetrics     httpapi.CrewWindowMetrics
	EvidenceFingerprint string
}

// ExtractEvidence collects minimal structured private work records for (tenantID, ownerActorID).
func ExtractEvidence(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	windowDays int,
	now time.Time,
) (EvidenceBundle, error) {
	if windowDays < MinWindowDays || windowDays > MaxWindowDays {
		windowDays = DefaultWindowDays
	}
	now = now.UTC()
	since := now.Add(-time.Duration(windowDays) * 24 * time.Hour)
	sinceDate := pgtype.Date{Time: since, Valid: true}
	sinceTS := pgtype.Timestamptz{Time: since, Valid: true}

	helpers, err := queries.ListOwnerCrewHelpers(ctx, store.ListOwnerCrewHelpersParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}
	activeHelpers := make(map[string]HelperRecord, len(helpers))
	archivedHelpers := make(map[string]HelperRecord)
	helperNames := make(map[string]string, len(helpers))
	for _, row := range helpers {
		rec := HelperRecord{
			ActorID:     row.ActorID,
			DisplayName: row.DisplayName,
			Description: row.Description,
			Status:      row.Status,
			AvatarKey:   row.AvatarKey.String,
		}
		helperNames[row.ActorID] = row.DisplayName
		if row.Status == "active" {
			activeHelpers[row.ActorID] = rec
		} else {
			archivedHelpers[row.ActorID] = rec
		}
	}

	workItems, err := queries.ListCrewEvidenceWorkItems(ctx, store.ListCrewEvidenceWorkItemsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Since:        sinceTS,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}
	activities, err := queries.ListCrewEvidenceWorkItemActivities(ctx, store.ListCrewEvidenceWorkItemActivitiesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Since:        sinceTS,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}
	handoffs, err := queries.ListCrewEvidenceRoomHandoffs(ctx, store.ListCrewEvidenceRoomHandoffsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Since:        sinceTS,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}
	routines, err := queries.ListCrewEvidenceRoutineMetadata(ctx, store.ListCrewEvidenceRoutineMetadataParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}
	usageRows, err := queries.ListCrewEvidenceUsageSummary(ctx, store.ListCrewEvidenceUsageSummaryParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		SinceDay:     sinceDate,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}
	observations, err := queries.ListCrewTaskObservationsByOwnerSince(ctx, store.ListCrewTaskObservationsByOwnerSinceParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Since:        sinceTS,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}
	feedbackRows, err := queries.ListRecentCrewFeedbackByOwner(ctx, store.ListRecentCrewFeedbackByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}
	suppressionRows, err := queries.ListCrewSuppressionsByOwner(ctx, store.ListCrewSuppressionsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return EvidenceBundle{}, err
	}

	items := make([]httpapi.CrewEvidenceItem, 0, 24)
	baseline := httpapi.CrewWindowMetrics{WindowDays: windowDays}

	// 1. Work item outcomes and multi-helper sequential handoff patterns.
	var workItemDigest, reassignedDigest, handoffPairDigest string
	items, baseline, workItemDigest, reassignedDigest, handoffPairDigest = appendWorkItemEvidenceWithIdentity(items, baseline, workItems, activities, helperNames, windowDays)
	// 2. Room handoff evidence.
	items, baseline = appendRoomHandoffEvidence(items, baseline, handoffs, helperNames, windowDays)
	roomHandoffIDs := make([]string, 0, len(handoffs))
	for _, row := range handoffs {
		roomHandoffIDs = append(roomHandoffIDs, row.ID)
	}
	// 3. Routine overlap metadata (counts only; never reads routine instructions).
	items, baseline = appendRoutineEvidence(items, baseline, routines, helperNames, windowDays)
	// 4. Structured usage summary per Helper.
	items = appendUsageEvidence(items, usageRows, helperNames, windowDays)
	// 5. Post-apply task observations.
	items, baseline = appendObservationEvidence(items, baseline, observations, windowDays)
	observationIDs := make([]string, 0, len(observations))
	for _, obs := range observations {
		observationIDs = append(observationIDs, obs.ID)
	}
	// 6. Explicit user feedback.
	feedback := make([]FeedbackMemory, 0, len(feedbackRows))
	for _, row := range feedbackRows {
		fb := FeedbackMemory{
			FeedbackID:      row.ID,
			RevisionID:      row.RevisionID,
			Outcome:         row.Outcome,
			Note:            row.Note,
			TemplateKind:    row.TemplateKind,
			ScenarioKeys:    append([]string{}, row.ScenarioKeys...),
			RevisionSummary: row.RevisionSummary,
			CreatedAt:       row.CreatedAt.Time.UTC(),
		}
		feedback = append(feedback, fb)
		occurred := fb.CreatedAt
		items = append(items, httpapi.CrewEvidenceItem{
			EvidenceId:     "ev_fb_" + row.ID,
			Kind:           httpapi.CrewEvidenceUserFeedback,
			WindowDays:     windowDays,
			OccurredAt:     &occurred,
			HelperActorIds: []string{},
			Summary:        clipRunes(fmt.Sprintf("User feedback (%s) on %s revision: %s", row.Outcome, row.TemplateKind, row.RevisionSummary), 280),
		})
	}

	suppressions := make([]SuppressionMemory, 0, len(suppressionRows))
	for _, row := range suppressionRows {
		mem := SuppressionMemory{
			MatterKey:           row.MatterKey,
			Scope:               row.Scope,
			EvidenceFingerprint: row.EvidenceFingerprint,
			Reason:              row.Reason,
		}
		if row.UntilAt.Valid {
			t := row.UntilAt.Time.UTC()
			mem.UntilAt = &t
		}
		suppressions = append(suppressions, mem)
	}

	if len(items) > 30 {
		items = items[:30]
	}
	byID := make(map[string]httpapi.CrewEvidenceItem, len(items))
	for _, item := range items {
		byID[item.EvidenceId] = item
	}

	return EvidenceBundle{
		TenantID:        tenantID,
		OwnerActorID:    ownerActorID,
		WindowDays:      windowDays,
		ExtractedAt:     now,
		ActiveHelpers:   activeHelpers,
		ArchivedHelpers: archivedHelpers,
		Items:           items,
		ByID:            byID,
		Feedback:        feedback,
		Suppressions:    suppressions,
		BaselineMetrics: baseline,
		EvidenceFingerprint: computeEvidenceFingerprint(
			items,
			workItemDigest,
			reassignedDigest,
			handoffPairDigest,
			digestIDSet(roomHandoffIDs),
			digestIDSet(observationIDs),
		),
	}, nil
}

func appendWorkItemEvidence(
	items []httpapi.CrewEvidenceItem,
	baseline httpapi.CrewWindowMetrics,
	workItems []store.ListCrewEvidenceWorkItemsRow,
	activities []store.ListCrewEvidenceWorkItemActivitiesRow,
	helperNames map[string]string,
	windowDays int,
) ([]httpapi.CrewEvidenceItem, httpapi.CrewWindowMetrics) {
	outItems, outBase, _, _, _ := appendWorkItemEvidenceWithIdentity(items, baseline, workItems, activities, helperNames, windowDays)
	return outItems, outBase
}

func appendWorkItemEvidenceWithIdentity(
	items []httpapi.CrewEvidenceItem,
	baseline httpapi.CrewWindowMetrics,
	workItems []store.ListCrewEvidenceWorkItemsRow,
	activities []store.ListCrewEvidenceWorkItemActivitiesRow,
	helperNames map[string]string,
	windowDays int,
) ([]httpapi.CrewEvidenceItem, httpapi.CrewWindowMetrics, string, string, string) {
	type outcomeAgg struct {
		total     int
		completed int
		failed    int
		open      int
		latest    time.Time
	}
	perHelper := make(map[string]*outcomeAgg)
	pairHandoffs := make(map[string]int)
	type reassignAgg struct {
		helpers      []string
		count        int
		latest       time.Time
		sampleTitles []string
	}
	reassignedBySet := make(map[string]*reassignAgg)
	participatingWorkItemIDs := make([]string, 0, len(workItems))
	reassignedIdentityKeys := make([]string, 0, len(workItems))
	handoffIdentityKeys := make([]string, 0, len(workItems))

	// Sort work-item assignment activities chronologically per work item so we detect ONLY
	// genuine ordered transfers on the same work item (never unrelated adjacent tasks or
	// simultaneous parallel multi-assignee work items).
	type assignAct struct {
		kind       string
		actorID    string
		occurredAt time.Time
		id         string
	}
	actsByWI := make(map[string][]assignAct)
	for _, act := range activities {
		if (act.Kind != "assignment_added" && act.Kind != "assignment_removed") || act.TargetActorID == "" {
			continue
		}
		if _, isHelper := helperNames[act.TargetActorID]; !isHelper {
			continue
		}
		actsByWI[act.WorkItemID] = append(actsByWI[act.WorkItemID], assignAct{
			kind:       act.Kind,
			actorID:    act.TargetActorID,
			occurredAt: act.OccurredAt.Time.UTC(),
			id:         act.ID,
		})
	}
	for wiID := range actsByWI {
		list := actsByWI[wiID]
		sort.Slice(list, func(i, j int) bool {
			if !list[i].occurredAt.Equal(list[j].occurredAt) {
				return list[i].occurredAt.Before(list[j].occurredAt)
			}
			if list[i].kind != list[j].kind {
				return list[i].kind == "assignment_removed"
			}
			return list[i].id < list[j].id
		})
		actsByWI[wiID] = list
	}

	ordered := append([]store.ListCrewEvidenceWorkItemsRow{}, workItems...)
	sort.Slice(ordered, func(i, j int) bool {
		return ordered[i].CreatedAt.Time.Before(ordered[j].CreatedAt.Time)
	})

	for _, wi := range ordered {
		if len(wi.AssigneeActorIds) == 0 {
			continue
		}
		baseline.ComparableTaskCount++
		participatingWorkItemIDs = append(participatingWorkItemIDs, wi.ID)
		for _, actorID := range wi.AssigneeActorIds {
			agg := perHelper[actorID]
			if agg == nil {
				agg = &outcomeAgg{}
				perHelper[actorID] = agg
			}
			agg.total++
			if wi.State == "resolved" {
				if wi.Resolution == "failed" {
					agg.failed++
				} else {
					agg.completed++
				}
			} else {
				agg.open++
			}
			if wi.UpdatedAt.Time.After(agg.latest) {
				agg.latest = wi.UpdatedAt.Time.UTC()
			}
		}

		wiActs := actsByWI[wi.ID]
		if len(wiActs) == 0 {
			continue
		}
		// Track real exit-and-takeover transfers only; staggered co-assignment where earlier
		// helpers remain assigned is parallel collaboration, not a reassignment or handoff.
		firstActKind := make(map[string]string, len(wiActs))
		for _, act := range wiActs {
			if _, seen := firstActKind[act.actorID]; !seen {
				firstActKind[act.actorID] = act.kind
			}
		}
		active := make(map[string]time.Time)
		for _, curID := range wi.AssigneeActorIds {
			if firstActKind[curID] != "assignment_added" {
				active[curID] = wi.CreatedAt.Time.UTC()
			}
		}
		for actorID, kind := range firstActKind {
			if kind == "assignment_removed" {
				active[actorID] = wi.CreatedAt.Time.UTC()
			}
		}

		type departedHelper struct {
			actorID    string
			occurredAt time.Time
		}
		var pendingDeparted []departedHelper
		reassignedHelpers := make([]string, 0, len(wiActs)+1)
		transfersRecorded := 0
		for _, act := range wiActs {
			switch act.kind {
			case "assignment_removed":
				removedJoinedAt, wasActive := active[act.actorID]
				delete(active, act.actorID)
				if !wasActive {
					removedJoinedAt = wi.CreatedAt.Time.UTC()
				}
				// Add-then-remove takeover: if a distinct helper joined after the departed helper
				// and remains active, record the handoff transfer (departed -> newest takeover).
				takeoverID := ""
				var takeoverAt time.Time
				for candidateID, joinedAt := range active {
					if candidateID == act.actorID {
						continue
					}
					if joinedAt.After(removedJoinedAt) &&
						(takeoverID == "" || joinedAt.After(takeoverAt) || (joinedAt.Equal(takeoverAt) && candidateID < takeoverID)) {
						takeoverID = candidateID
						takeoverAt = joinedAt
					}
				}
				if takeoverID != "" {
					pairKey := act.actorID + "->" + takeoverID
					pairHandoffs[pairKey]++
					handoffIdentityKeys = append(handoffIdentityKeys, pairKey+":"+wi.ID)
					baseline.ManualHandoffCount++
					transfersRecorded++
					reassignedHelpers = append(reassignedHelpers, act.actorID, takeoverID)
				} else {
					pendingDeparted = append(pendingDeparted, departedHelper{actorID: act.actorID, occurredAt: act.occurredAt})
				}
			case "assignment_added":
				// If a previously departed helper rejoins the work item, cancel its own open
				// departure so a later collaborator joining does not fabricate a handoff from it.
				filtered := pendingDeparted[:0]
				for _, dep := range pendingDeparted {
					if dep.actorID != act.actorID {
						filtered = append(filtered, dep)
					}
				}
				pendingDeparted = filtered
				// Remove-then-add takeover: consume the most recent distinct still-absent departure.
				matchedIdx := -1
				for idx := len(pendingDeparted) - 1; idx >= 0; idx-- {
					candID := pendingDeparted[idx].actorID
					if _, stillActive := active[candID]; candID != act.actorID && !stillActive {
						matchedIdx = idx
						break
					}
				}
				if matchedIdx >= 0 {
					fromID := pendingDeparted[matchedIdx].actorID
					pendingDeparted = append(pendingDeparted[:matchedIdx], pendingDeparted[matchedIdx+1:]...)
					pairKey := fromID + "->" + act.actorID
					pairHandoffs[pairKey]++
					handoffIdentityKeys = append(handoffIdentityKeys, pairKey+":"+wi.ID)
					baseline.ManualHandoffCount++
					transfersRecorded++
					reassignedHelpers = append(reassignedHelpers, fromID, act.actorID)
				}
				active[act.actorID] = act.occurredAt
			}
		}
		if assigned := uniqueStrings(reassignedHelpers); transfersRecorded > 0 && len(assigned) >= 2 {
			baseline.ReassignmentCount++
			canonical := append([]string{}, assigned...)
			sort.Strings(canonical)
			setKey := strings.Join(canonical, ",")
			reassignedIdentityKeys = append(reassignedIdentityKeys, setKey+":"+wi.ID)
			agg := reassignedBySet[setKey]
			if agg == nil {
				agg = &reassignAgg{helpers: canonical}
				reassignedBySet[setKey] = agg
			}
			agg.count++
			if updated := wi.UpdatedAt.Time.UTC(); updated.After(agg.latest) {
				agg.latest = updated
			}
			if title := clipRunes(wi.Title, 60); title != "" && len(agg.sampleTitles) < 3 {
				dupTitle := false
				for _, existing := range agg.sampleTitles {
					if existing == title {
						dupTitle = true
						break
					}
				}
				if !dupTitle {
					agg.sampleTitles = append(agg.sampleTitles, title)
				}
			}
		}
	}

	reassignKeys := make([]string, 0, len(reassignedBySet))
	for k := range reassignedBySet {
		reassignKeys = append(reassignKeys, k)
	}
	sort.Strings(reassignKeys)
	for _, rk := range reassignKeys {
		agg := reassignedBySet[rk]
		occurred := agg.latest
		count := agg.count
		denom := max(baseline.ComparableTaskCount, count)
		items = append(items, httpapi.CrewEvidenceItem{
			EvidenceId:     "ev_wi_reassign_" + shortDigest(rk),
			Kind:           httpapi.CrewEvidenceWorkItemReassignment,
			WindowDays:     windowDays,
			OccurredAt:     &occurred,
			HelperActorIds: agg.helpers,
			Numerator:      &count,
			Denominator:    &denom,
			Summary:        formatReassignmentSummary(count, agg.sampleTitles, agg.helpers, helperNames),
		})
	}

	pairKeys := make([]string, 0, len(pairHandoffs))
	for k := range pairHandoffs {
		pairKeys = append(pairKeys, k)
	}
	sort.Strings(pairKeys)
	for _, pk := range pairKeys {
		count := pairHandoffs[pk]
		parts := strings.Split(pk, "->")
		if len(parts) != 2 {
			continue
		}
		denom := max(baseline.ComparableTaskCount, count)
		items = append(items, httpapi.CrewEvidenceItem{
			EvidenceId:     "ev_ho_pair_" + shortDigest(pk),
			Kind:           httpapi.CrewEvidenceManualHandoffPattern,
			WindowDays:     windowDays,
			HelperActorIds: []string{parts[0], parts[1]},
			Numerator:      &count,
			Denominator:    &denom,
			Summary:        clipRunes(fmt.Sprintf("%d of %d tasks in the last %d days involved sequential transfer from %s to %s", count, denom, windowDays, helperLabel(parts[0], helperNames), helperLabel(parts[1], helperNames)), 280),
		})
	}

	helperIDs := make([]string, 0, len(perHelper))
	for id := range perHelper {
		helperIDs = append(helperIDs, id)
	}
	sort.Strings(helperIDs)
	for _, actorID := range helperIDs {
		agg := perHelper[actorID]
		occurred := agg.latest
		num := agg.completed
		denom := agg.total
		items = append(items, httpapi.CrewEvidenceItem{
			EvidenceId:     "ev_wi_outcome_" + actorID,
			Kind:           httpapi.CrewEvidenceWorkItemOutcome,
			WindowDays:     windowDays,
			OccurredAt:     &occurred,
			HelperActorIds: []string{actorID},
			Numerator:      &num,
			Denominator:    &denom,
			Summary:        clipRunes(fmt.Sprintf("%s handled %d tasks (%d completed, %d open, %d failed) over %d days", helperLabel(actorID, helperNames), agg.total, agg.completed, agg.open, agg.failed, windowDays), 280),
		})
	}
	return items, baseline, digestIDSet(participatingWorkItemIDs), digestIDSet(reassignedIdentityKeys), digestIDSet(handoffIdentityKeys)
}

func appendRoomHandoffEvidence(
	items []httpapi.CrewEvidenceItem,
	baseline httpapi.CrewWindowMetrics,
	handoffs []store.ListCrewEvidenceRoomHandoffsRow,
	helperNames map[string]string,
	windowDays int,
) ([]httpapi.CrewEvidenceItem, httpapi.CrewWindowMetrics) {
	byAgent := make(map[string]int)
	latest := make(map[string]time.Time)
	for _, row := range handoffs {
		byAgent[row.AgentActorID]++
		baseline.ManualHandoffCount++
		if row.CreatedAt.Time.After(latest[row.AgentActorID]) {
			latest[row.AgentActorID] = row.CreatedAt.Time.UTC()
		}
	}
	ids := make([]string, 0, len(byAgent))
	for id := range byAgent {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		count := byAgent[id]
		occ := latest[id]
		items = append(items, httpapi.CrewEvidenceItem{
			EvidenceId:     "ev_rh_" + id,
			Kind:           httpapi.CrewEvidenceRoomHandoff,
			WindowDays:     windowDays,
			OccurredAt:     &occ,
			HelperActorIds: []string{id},
			Numerator:      &count,
			Summary:        clipRunes(fmt.Sprintf("%d explicit handoffs routed through %s in the last %d days", count, helperLabel(id, helperNames), windowDays), 280),
		})
	}
	return items, baseline
}

func appendRoutineEvidence(
	items []httpapi.CrewEvidenceItem,
	baseline httpapi.CrewWindowMetrics,
	routines []store.ListCrewEvidenceRoutineMetadataRow,
	helperNames map[string]string,
	windowDays int,
) ([]httpapi.CrewEvidenceItem, httpapi.CrewWindowMetrics) {
	enabledByHelper := make(map[string]int)
	for _, row := range routines {
		if !row.Enabled || row.MentionActorID == "" {
			continue
		}
		if _, ok := helperNames[row.MentionActorID]; !ok {
			continue
		}
		enabledByHelper[row.MentionActorID]++
	}
	ids := make([]string, 0, len(enabledByHelper))
	for id := range enabledByHelper {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		count := enabledByHelper[id]
		if count >= 2 {
			baseline.RepeatReminderCount += count - 1
			items = append(items, httpapi.CrewEvidenceItem{
				EvidenceId:     "ev_rem_" + id,
				Kind:           httpapi.CrewEvidenceRoutineOverlap,
				WindowDays:     windowDays,
				HelperActorIds: []string{id},
				Numerator:      &count,
				Summary:        clipRunes(fmt.Sprintf("%s currently has %d enabled recurring reminders (existing reminders stay unchanged during crew updates)", helperLabel(id, helperNames), count), 280),
			})
		}
	}
	return items, baseline
}

func appendUsageEvidence(
	items []httpapi.CrewEvidenceItem,
	usageRows []store.ListCrewEvidenceUsageSummaryRow,
	helperNames map[string]string,
	windowDays int,
) []httpapi.CrewEvidenceItem {
	for _, row := range usageRows {
		if row.RunCount <= 0 {
			continue
		}
		num := int(row.SucceededCount)
		denom := int(row.RunCount)
		items = append(items, httpapi.CrewEvidenceItem{
			EvidenceId:     "ev_usage_" + row.AgentActorID,
			Kind:           httpapi.CrewEvidenceAgentUsageSummary,
			WindowDays:     windowDays,
			HelperActorIds: []string{row.AgentActorID},
			Numerator:      &num,
			Denominator:    &denom,
			Summary:        clipRunes(fmt.Sprintf("%s ran %d times (%d succeeded, %d failed) over the last %d days", helperLabel(row.AgentActorID, helperNames), row.RunCount, row.SucceededCount, row.FailedCount, windowDays), 280),
		})
	}
	return items
}

func appendObservationEvidence(
	items []httpapi.CrewEvidenceItem,
	baseline httpapi.CrewWindowMetrics,
	observations []store.CrewTaskObservation,
	windowDays int,
) ([]httpapi.CrewEvidenceItem, httpapi.CrewWindowMetrics) {
	type obsAgg struct {
		total          int
		manualHandoffs int
		reassigned     int
		repeatRem      int
		helpers        map[string]struct{}
		latest         time.Time
	}
	byScenario := make(map[string]*obsAgg)
	for _, obs := range observations {
		agg := byScenario[obs.ScenarioKey]
		if agg == nil {
			agg = &obsAgg{helpers: make(map[string]struct{})}
			byScenario[obs.ScenarioKey] = agg
		}
		agg.total++
		if obs.ManualHandoffNeeded {
			agg.manualHandoffs++
		}
		if obs.Reassigned {
			agg.reassigned++
		}
		agg.repeatRem += int(obs.RepeatReminderCount)
		agg.helpers[obs.DispatchedActorID] = struct{}{}
		if obs.UpdatedAt.Time.After(agg.latest) {
			agg.latest = obs.UpdatedAt.Time.UTC()
		}
	}
	keys := make([]string, 0, len(byScenario))
	for k := range byScenario {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, key := range keys {
		agg := byScenario[key]
		helpers := make([]string, 0, len(agg.helpers))
		for h := range agg.helpers {
			helpers = append(helpers, h)
		}
		sort.Strings(helpers)
		occ := agg.latest
		num := agg.manualHandoffs
		denom := agg.total
		items = append(items, httpapi.CrewEvidenceItem{
			EvidenceId:     "ev_obs_" + shortDigest(key),
			Kind:           httpapi.CrewEvidenceTaskObservation,
			WindowDays:     windowDays,
			OccurredAt:     &occ,
			HelperActorIds: helpers,
			Numerator:      &num,
			Denominator:    &denom,
			Summary:        clipRunes(fmt.Sprintf("Scenario %q recorded %d tasks (%d manual handoffs, %d reassignments, %d repeat reminders)", key, agg.total, agg.manualHandoffs, agg.reassigned, agg.repeatRem), 280),
		})
	}
	return items, baseline
}

func computeEvidenceFingerprint(items []httpapi.CrewEvidenceItem, identityDigests ...string) string {
	type canon struct {
		ID          string   `json:"id"`
		Kind        string   `json:"kind"`
		Helpers     []string `json:"helpers"`
		Numerator   *int     `json:"n,omitempty"`
		Denominator *int     `json:"d,omitempty"`
	}
	rows := make([]canon, 0, len(items))
	for _, item := range items {
		helpers := append([]string{}, item.HelperActorIds...)
		sort.Strings(helpers)
		rows = append(rows, canon{
			ID:          item.EvidenceId,
			Kind:        string(item.Kind),
			Helpers:     helpers,
			Numerator:   item.Numerator,
			Denominator: item.Denominator,
		})
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].ID < rows[j].ID })
	hasDigest := false
	for _, d := range identityDigests {
		if d != "" {
			hasDigest = true
			break
		}
	}
	var encoded []byte
	if hasDigest {
		encoded, _ = json.Marshal(struct {
			Rows    []canon  `json:"rows"`
			Digests []string `json:"digests"`
		}{Rows: rows, Digests: identityDigests})
	} else {
		encoded, _ = json.Marshal(rows)
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:16])
}

func digestIDSet(ids []string) string {
	uniq := uniqueStrings(ids)
	if len(uniq) == 0 {
		return ""
	}
	sort.Strings(uniq)
	return shortDigest(strings.Join(uniq, "\x00"))
}

func helperLabel(actorID string, names map[string]string) string {
	if name := strings.TrimSpace(names[actorID]); name != "" {
		return name
	}
	return actorID
}

func joinHelperNames(ids []string, names map[string]string) string {
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		out = append(out, helperLabel(id, names))
	}
	return strings.Join(out, ", ")
}

func formatReassignmentSummary(count int, sampleTitles, helpers []string, helperNames map[string]string) string {
	names := joinHelperNames(helpers, helperNames)
	if count == 1 {
		if len(sampleTitles) > 0 {
			return clipRunes(fmt.Sprintf("Task %q was reassigned across %d helpers (%s)", sampleTitles[0], len(helpers), names), 280)
		}
		return clipRunes(fmt.Sprintf("1 task was reassigned across %d helpers (%s)", len(helpers), names), 280)
	}
	if len(sampleTitles) > 0 {
		quoted := make([]string, 0, len(sampleTitles))
		for _, t := range sampleTitles {
			quoted = append(quoted, fmt.Sprintf("%q", t))
		}
		return clipRunes(fmt.Sprintf("%d tasks (e.g., %s) were reassigned across %d helpers (%s)", count, strings.Join(quoted, ", "), len(helpers), names), 280)
	}
	return clipRunes(fmt.Sprintf("%d tasks were reassigned across %d helpers (%s)", count, len(helpers), names), 280)
}

func shortDigest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:8])
}

func uniqueStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, v := range in {
		v = strings.TrimSpace(v)
		if v == "" {
			continue
		}
		if _, exists := seen[v]; exists {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func clipRunes(value string, maxRunes int) string {
	trimmed := strings.TrimSpace(value)
	runes := []rune(trimmed)
	if len(runes) <= maxRunes {
		return trimmed
	}
	if maxRunes <= 1 {
		return string(runes[:maxRunes])
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "…"
}
