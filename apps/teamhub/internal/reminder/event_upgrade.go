package reminder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func cadenceFromSnapshot(snap eventupgrade.CadenceSnapshot) Cadence {
	tz := strings.TrimSpace(snap.Timezone)
	if tz == "" {
		tz = "UTC"
	}
	return Cadence{
		Kind:            snap.Kind,
		Timezone:        tz,
		Hour:            snap.Hour,
		Minute:          snap.Minute,
		Weekdays:        append([]string(nil), snap.Weekdays...),
		IntervalMinutes: snap.IntervalMinutes,
		CronExpression:  snap.CronExpression,
		RunAt:           snap.RunAt,
	}
}

func snapshotFromCadence(c Cadence) eventupgrade.CadenceSnapshot {
	return eventupgrade.CadenceSnapshot{
		Kind:            c.Kind,
		Timezone:        routineTimezone(c),
		Hour:            c.Hour,
		Minute:          c.Minute,
		Weekdays:        append([]string(nil), c.Weekdays...),
		IntervalMinutes: c.IntervalMinutes,
		CronExpression:  c.CronExpression,
		RunAt:           c.RunAt,
	}
}

func snapshotFromReminder(r Reminder) eventupgrade.RoutineSnapshot {
	precheck := ""
	if r.PrecheckCommand != nil {
		precheck = *r.PrecheckCommand
	}
	return eventupgrade.RoutineSnapshot{
		ID:                    r.ID,
		Name:                  r.Name,
		Instruction:           StripWatchPRState(r.Instruction),
		PrecheckCommand:       precheck,
		Cadence:               snapshotFromCadence(r.Cadence),
		Enabled:               r.Enabled,
		IsListener:            r.Listener != nil,
		EventUpgradeDismissed: r.EventUpgradeDismissedAt != nil,
	}
}

func loadOwnerConnectedSources(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
) (eventupgrade.ConnectedSources, error) {
	if queries == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" {
		return eventupgrade.ConnectedSources{}, nil
	}
	var sources eventupgrade.ConnectedSources

	extRows, err := queries.ListOwnerExternalConnectionsForEventAdvisor(ctx, store.ListOwnerExternalConnectionsForEventAdvisorParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return eventupgrade.ConnectedSources{}, err
	}
	sources.ExternalApps = make([]eventupgrade.ConnectedExternalApp, 0, len(extRows))
	for _, row := range extRows {
		sources.ExternalApps = append(sources.ExternalApps, eventupgrade.ConnectedExternalApp{
			ID:              row.ID,
			Provider:        row.Provider,
			Status:          row.Status,
			IdentityLabel:   row.IdentityLabel,
			RemoteTeamName:  row.RemoteTeamName,
			StatusErrorCode: row.StatusErrorCode,
			ReauthErrorCode: row.ReauthorizationErrorCode,
		})
	}

	whRows, err := queries.ListOwnerWebhookEndpointsForEventAdvisor(ctx, store.ListOwnerWebhookEndpointsForEventAdvisorParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return eventupgrade.ConnectedSources{}, err
	}
	sources.Webhooks = make([]eventupgrade.ConnectedWebhook, 0, len(whRows))
	for _, row := range whRows {
		sources.Webhooks = append(sources.Webhooks, eventupgrade.ConnectedWebhook{
			ID:      row.ID,
			Name:    row.Name,
			Adapter: row.Adapter,
			Enabled: row.Enabled,
		})
	}

	imRows, err := queries.ListOwnerIMChannelBindingsForEventAdvisor(ctx, store.ListOwnerIMChannelBindingsForEventAdvisorParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return eventupgrade.ConnectedSources{}, err
	}
	sources.IMChannels = make([]eventupgrade.ConnectedIMChannel, 0, len(imRows))
	for _, row := range imRows {
		sources.IMChannels = append(sources.IMChannels, eventupgrade.ConnectedIMChannel{
			ID:               row.ID,
			Provider:         row.Provider,
			Enabled:          row.Enabled,
			RuntimeStatus:    row.RuntimeStatus,
			RuntimeErrorCode: row.RuntimeErrorCode,
		})
	}
	return sources, nil
}

func resolveAdvisorOwnerActorID(ctx context.Context, queries *store.Queries, tenantID, actorID string) string {
	if queries == nil || tenantID == "" || actorID == "" {
		return ""
	}
	actorParams := store.GetActorParams{ID: actorID, TenantID: tenantID}
	actor, err := queries.GetActor(ctx, actorParams)
	if err != nil {
		return ""
	}
	switch actor.Kind {
	case "human":
		return actor.ID
	case "agent":
		sponsor, err := queries.ResolveReminderAgentSponsor(ctx, store.ResolveReminderAgentSponsorParams{TenantID: tenantID, AgentActorID: actorID})
		if err == nil {
			return sponsor.SponsorHumanActorID
		}
	}
	return ""
}

func (s *Service) enrichRemindersWithUpgradeAdvice(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	items []Reminder,
) {
	if len(items) == 0 || queries == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" {
		return
	}
	sources, err := loadOwnerConnectedSources(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return
	}
	for i := range items {
		if suggestion := eventupgrade.Analyze(snapshotFromReminder(items[i]), sources); suggestion != nil {
			items[i].EventUpgradeSuggestion = suggestion
		}
	}
}

func (s *Service) enrichSingleReminderWithUpgradeAdvice(
	ctx context.Context,
	queries *store.Queries,
	tenantID, actorID string,
	item *Reminder,
) {
	if item == nil || queries == nil {
		return
	}
	ownerActorID := resolveAdvisorOwnerActorID(ctx, queries, tenantID, actorID)
	if ownerActorID == "" {
		return
	}
	sources, err := loadOwnerConnectedSources(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return
	}
	item.EventUpgradeSuggestion = eventupgrade.Analyze(snapshotFromReminder(*item), sources)
}

type upgradeRollback struct {
	eventupgrade.RollbackRecord
	PrecheckCommand *string `json:"precheck_command,omitempty"`
}

// Provider names and webhook slugs identify connections, not event subjects.
func persistentUpgradeRules(suggestion *eventupgrade.Suggestion, sources eventupgrade.ConnectedSources) ([]EventRule, error) {
	d := suggestion.RecommendedEventRule
	rule := EventRule{Source: d.Source, Event: d.Event, Subject: d.Subject, In: d.In, WebhookID: d.WebhookID}
	if suggestion.WaitEventSource == "webhook" {
		rule.Subject = ""
		for _, wh := range sources.Webhooks {
			if !wh.Enabled {
				continue
			}
			key := "hook:" + eventupgrade.NormalizeWebhookNameKey(wh.Name)
			if key == "hook:" {
				key = "adapter:" + nonEmptyReason(strings.ToLower(wh.Adapter), "standard")
			}
			if key == suggestion.WaitEventKey && nonEmptyReason(wh.Name, wh.Adapter) == suggestion.MatchedTarget {
				if rule.WebhookID != "" && rule.WebhookID != wh.ID {
					return nil, ErrNoEventUpgradeAvailable
				}
				rule.WebhookID = wh.ID
			}
		}
		if rule.WebhookID == "" {
			return nil, ErrNoEventUpgradeAvailable
		}
	}
	return NormalizeEventRules([]EventRule{rule})
}

func validateUpgradeTargetTx(ctx context.Context, queries *store.Queries, authority Authority, current store.RoomReminder, expectedRevision int64) error {
	if authErr := guardEventListenerAgentMutationTx(ctx, queries, authority); authErr != nil {
		return authErr
	}
	if len(current.Trigger) > 0 {
		return ErrAppListener
	}
	if _, watch := ParseWatchPRState(current.Instruction); watch {
		return ErrForbidden
	}
	if isOwnedOnceWaitRoutine(current) {
		if _, authErr := authorizeOwnedOnceWaitOwnerTx(ctx, queries, authority, current); authErr != nil {
			return authErr
		}
	}
	if current.Revision != expectedRevision {
		return ErrConflict
	}
	return nil
}

// ApplyEventUpgrade atomically switches an eligible polling Automation to its
// advised real-time event trigger while preserving instruction, timezone,
// quiet_when_unchanged, fail_loud_on_missing_source, and saving a rollback
// snapshot of the previous schedule.
func (s *Service) ApplyEventUpgrade(
	ctx context.Context,
	caller Caller,
	routineID string,
	expectedRevision int64,
) (Result, error) {
	if expectedRevision < 1 {
		return Result{}, ErrInvalid
	}
	return s.routineWrite(ctx, caller, "applyEventUpgrade:"+routineID, routineID, "", nil, func(
		ctx context.Context,
		tx pgx.Tx,
		queries *store.Queries,
		authority Authority,
		current store.RoomReminder,
	) (Result, error) {
		if authority.Archived {
			return Result{}, ErrRoomArchived
		}
		if authErr := guardInternalQuotaResetMutationTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if authErr := authorizeProtectedRoutineUpdateTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if authErr := authorizeEventListenerOwnerTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if err := validateUpgradeTargetTx(ctx, queries, authority, current, expectedRevision); err != nil {
			return Result{}, err
		}
		upgradeOwnerID, err := resolveRequiredEventOwnerTx(ctx, queries, authority)
		if err != nil {
			return Result{}, err
		}
		if err := verifyEventCreatorMatchesOwnerTx(ctx, queries, authority.TenantID, current.CreatedByActorID, upgradeOwnerID); err != nil {
			return Result{}, err
		}
		sources, err := loadOwnerConnectedSources(ctx, queries, authority.TenantID, upgradeOwnerID)
		if err != nil {
			return Result{}, err
		}
		currentModel := reminderFromRecord(current)
		suggestion := eventupgrade.Analyze(snapshotFromReminder(currentModel), sources)
		if suggestion == nil {
			return Result{}, ErrNoEventUpgradeAvailable
		}
		now := s.currentTime()
		rules, err := persistentUpgradeRules(suggestion, sources)
		if err != nil {
			return Result{}, err
		}
		rollback := upgradeRollback{
			PrecheckCommand: currentModel.PrecheckCommand,
			RollbackRecord: eventupgrade.RollbackRecord{
				PreviousCadence: snapshotFromCadence(currentModel.Cadence),
				UpgradedAt:      now,
				ReasonCode:      suggestion.ReasonCode,
				SourceLabel:     suggestion.SourceLabel,
				MatchedTarget:   suggestion.MatchedTarget,
			},
		}
		rollbackJSON, err := json.Marshal(rollback)
		if err != nil {
			return Result{}, err
		}
		record, err := queries.ApplyRoomReminderEventUpgrade(ctx, store.ApplyRoomReminderEventUpgradeParams{
			EventRules:        marshalEventRulesOrNil(rules),
			EventOwnerActorID: upgradeOwnerID,
			RollbackCadence:   rollbackJSON,
			ID:                current.ID,
			TenantID:          authority.TenantID,
			RoomID:            authority.RoomID,
			ExpectedRevision:  current.Revision,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return Result{}, ErrConflict
		}
		if err != nil {
			return Result{}, err
		}
		return changed(ctx, queries, authority, record, "updated", http.StatusOK)
	})
}

// DismissEventUpgrade records that the owner chose to keep the current polling
// schedule and suppresses future upgrade prompts for this Automation.
func (s *Service) DismissEventUpgrade(
	ctx context.Context,
	caller Caller,
	routineID string,
	expectedRevision int64,
) (Result, error) {
	if expectedRevision < 1 {
		return Result{}, ErrInvalid
	}
	return s.routineWrite(ctx, caller, "dismissEventUpgrade:"+routineID, routineID, "", nil, func(
		ctx context.Context,
		tx pgx.Tx,
		queries *store.Queries,
		authority Authority,
		current store.RoomReminder,
	) (Result, error) {
		if authority.Archived {
			return Result{}, ErrRoomArchived
		}
		if authErr := guardInternalQuotaResetMutationTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if authErr := authorizeProtectedRoutineUpdateTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if authErr := authorizeEventListenerOwnerTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if err := validateUpgradeTargetTx(ctx, queries, authority, current, expectedRevision); err != nil {
			return Result{}, err
		}
		if authErr := authorizeCadenceKindChangeTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		record, err := queries.DismissRoomReminderEventUpgrade(ctx, store.DismissRoomReminderEventUpgradeParams{
			ID:               current.ID,
			TenantID:         authority.TenantID,
			RoomID:           authority.RoomID,
			ExpectedRevision: current.Revision,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return Result{}, ErrConflict
		}
		if err != nil {
			return Result{}, err
		}
		return changed(ctx, queries, authority, record, "updated", http.StatusOK)
	})
}

// RollbackEventUpgrade atomically restores a previously upgraded Automation back
// to its saved polling cadence while preserving prompt, timezone, and quiet policy.
func (s *Service) RollbackEventUpgrade(
	ctx context.Context,
	caller Caller,
	routineID string,
	expectedRevision int64,
) (Result, error) {
	if expectedRevision < 1 {
		return Result{}, ErrInvalid
	}
	return s.routineWrite(ctx, caller, "rollbackEventUpgrade:"+routineID, routineID, "", nil, func(
		ctx context.Context,
		tx pgx.Tx,
		queries *store.Queries,
		authority Authority,
		current store.RoomReminder,
	) (Result, error) {
		if authority.Archived {
			return Result{}, ErrRoomArchived
		}
		if authErr := guardInternalQuotaResetMutationTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if authErr := authorizeProtectedRoutineUpdateTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if authErr := authorizeEventListenerOwnerTx(ctx, queries, authority, current); authErr != nil {
			return Result{}, authErr
		}
		if err := validateUpgradeTargetTx(ctx, queries, authority, current, expectedRevision); err != nil {
			return Result{}, err
		}
		if len(current.EventUpgradeRollbackCadence) == 0 {
			return Result{}, ErrNoEventUpgradeRollback
		}
		var rollback upgradeRollback
		if err := json.Unmarshal(current.EventUpgradeRollbackCadence, &rollback); err != nil || rollback.PreviousCadence.Kind == "" {
			return Result{}, ErrNoEventUpgradeRollback
		}
		restored, err := validateCadence(cadenceFromSnapshot(rollback.PreviousCadence))
		if err != nil {
			return Result{}, err
		}
		next, err := upcomingRun(restored, current.Enabled, s.currentTime())
		if err != nil {
			return Result{}, err
		}
		record, err := queries.RollbackRoomReminderEventUpgrade(ctx, store.RollbackRoomReminderEventUpgradeParams{
			CadenceKind:      restored.Kind,
			PrecheckCommand:  optionalText(rollback.PrecheckCommand),
			Timezone:         routineTimezone(restored),
			Hour:             optionalInt4(restored.Hour),
			Minute:           optionalInt4(restored.Minute),
			Weekdays:         restored.Weekdays,
			IntervalMinutes:  optionalInt4(restored.IntervalMinutes),
			RunAt:            optionalTimestamptz(restored.RunAt),
			CronExpression:   optionalNonEmptyText(restored.CronExpression),
			NextRunAt:        optionalTimestamptz(next),
			ID:               current.ID,
			TenantID:         authority.TenantID,
			RoomID:           authority.RoomID,
			ExpectedRevision: current.Revision,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return Result{}, ErrConflict
		}
		if err != nil {
			return Result{}, err
		}
		if err := scheduleTx(ctx, tx, record.ID, next); err != nil {
			return Result{}, err
		}
		res, err := changed(ctx, queries, authority, record, "updated", http.StatusOK)
		if err == nil && !authority.ExternalNonOwner {
			s.enrichSingleReminderWithUpgradeAdvice(
				ctx,
				queries,
				authority.TenantID,
				authority.ActorID,
				&res.Value,
			)
		}
		return res, err
	})
}

func claimIdempotency(ctx context.Context, tx pgx.Tx, actorID, routineID, invocationID string, requestHash []byte) (idempotency.Key, *RoutineRun, error) {
	key := idempotency.AgentKey(actorID, "reportRoutineSourceFailure:"+routineID, agentauth.IdempotencyKey("report_routine_source_failure", invocationID))
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return key, nil, err
	}
	stored, found, err := idempotency.Lookup(ctx, tx, key, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return key, nil, ErrIdempotencyConflict
	}
	if err != nil || !found {
		return key, nil, err
	}
	var run RoutineRun
	if err := json.Unmarshal(stored.Body, &run); err != nil {
		return key, nil, err
	}
	return key, &run, nil
}

// ReportSourceFailure records a structured missing/disconnected/failed external
// data source outcome on an in-flight or newly logged RoutineRun and updates the
// Routine's last_fire_status to failed_missing_source.
func (s *Service) ReportSourceFailure(
	ctx context.Context,
	authority Authority,
	routineID, source, reason, invocationID string, requestHash []byte,
) (RoutineRun, error) {
	routineID = strings.TrimSpace(routineID)
	source = strings.TrimSpace(source)
	reason = strings.TrimSpace(reason)
	if !isValidRoutineID(routineID) || source == "" || reason == "" || strings.TrimSpace(invocationID) == "" {
		return RoutineRun{}, ErrInvalid
	}
	if authority.Archived {
		return RoutineRun{}, ErrRoomArchived
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return RoutineRun{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	record, err := queries.LockRoomReminder(ctx, store.LockRoomReminderParams{
		ID:       routineID,
		TenantID: authority.TenantID,
		RoomID:   authority.RoomID,
	})
	if err != nil {
		return RoutineRun{}, notFound(err)
	}
	if authErr := guardInternalQuotaResetMutationTx(ctx, queries, authority, record); authErr != nil {
		return RoutineRun{}, authErr
	}
	// A bound executor can report a failure without gaining edit privileges.
	// Other callers need protected-update rights and, for bound routines,
	// must be the creator or the authorized template sponsor.
	bound := record.MentionActorID.Valid && record.MentionActorID.String != ""
	if authority.ExternalNonOwner {
		return RoutineRun{}, ErrForbidden
	}
	if !bound || authority.ActorID != record.MentionActorID.String {
		if err := authorizeProtectedRoutineUpdateTx(ctx, queries, authority, record); err != nil {
			return RoutineRun{}, err
		}
		if bound && authority.ActorID != record.CreatedByActorID && !record.TemplateRoutineKey.Valid {
			return RoutineRun{}, ErrForbidden
		}
	}
	if record.CadenceKind.String == "event_listener" {
		if authErr := guardEventListenerAgentMutationTx(ctx, queries, authority); authErr != nil {
			return RoutineRun{}, authErr
		}
		if authErr := authorizeEventListenerOwnerTx(ctx, queries, authority, record); authErr != nil {
			return RoutineRun{}, authErr
		}
	}
	if isOwnedOnceWaitRoutine(record) {
		if _, authErr := authorizeOwnedOnceWaitOwnerTx(ctx, queries, authority, record); authErr != nil {
			return RoutineRun{}, authErr
		}
	}
	key, replay, err := claimIdempotency(ctx, tx, authority.ActorID, routineID, invocationID, requestHash)
	if err != nil {
		return RoutineRun{}, err
	}
	if replay != nil {
		return *replay, nil
	}
	now := s.currentTime()
	detail := formatFireDetail(fmt.Sprintf("source %q failed: %s", source, reason))
	var settled store.RoutineRun
	running, runErr := queries.GetLatestRunningRoutineRun(ctx, store.GetLatestRunningRoutineRunParams{
		RoutineID: record.ID,
		TenantID:  record.TenantID,
		RoomID:    record.RoomID,
	})
	if runErr == nil {
		settled, err = queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
			Status:       RunStatusFailedMissingSource,
			FinishedAt:   requiredTimestamptz(now),
			Summary:      detail,
			ErrorMessage: SanitizeRunText(detail, maxRunErrorRunes),
			ID:           running.ID,
			RoutineID:    record.ID,
			TenantID:     record.TenantID,
		})
		if err != nil {
			return RoutineRun{}, err
		}
	} else if errors.Is(runErr, pgx.ErrNoRows) {
		settled, err = recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:       record,
			TriggerKind:  scheduledTriggerKind(record),
			Status:       RunStatusFailedMissingSource,
			StartedAt:    now,
			FinishedAt:   &now,
			Summary:      detail,
			ErrorMessage: detail,
		})
		if err != nil {
			return RoutineRun{}, err
		}
	} else {
		return RoutineRun{}, runErr
	}
	if err := recordMissingSourceOutcomeTx(ctx, queries, &record, detail, now); err != nil {
		return RoutineRun{}, err
	}
	_, err = appendChanged(ctx, queries, authority, record.ID, "updated", record.Revision)
	if err != nil {
		return RoutineRun{}, err
	}
	run := routineRunFromRecord(settled)
	body, err := json.Marshal(run)
	if err != nil {
		return RoutineRun{}, err
	}
	if err := idempotency.Save(ctx, tx, key, requestHash, idempotency.Record{ResourceID: run.ID, Status: http.StatusOK, Body: body}); err != nil {
		return RoutineRun{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return RoutineRun{}, err
	}
	return run, nil
}

// ReportSourceFailureForTargetAgent records a missing-source failure for a
// Routine living in a Sponsor-owned Specialist Agent's Direct Room.
func (s *Service) ReportSourceFailureForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID, source, reason, invocationID string, requestHash []byte,
) (RoutineRun, error) {
	targetID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return RoutineRun{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return RoutineRun{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	direct, err := resolveCrossAgentTargetDirectRoomReadTx(ctx, tx, queries, auth, targetID)
	if err != nil {
		return RoutineRun{}, err
	}
	_ = tx.Rollback(ctx)
	return s.ReportSourceFailure(ctx, Authority{
		TenantID:         auth.TenantID,
		RoomID:           direct.ID,
		ActorID:          auth.AgentActorID,
		Archived:         direct.ArchivedAt.Valid,
		Principal:        auth.Principal,
		IsTaskContext:    auth.ParticipantTaskID != "" || auth.Target.Kind == "task",
		ExternalNonOwner: auth.ExternalAttribution.ExternalNonOwner,
	}, routineID, source, reason, invocationID, requestHash)
}

type boundSourceIssue struct {
	sourceLabel   string
	reason        string
	reconnectHint string
}

type boundSourceRef struct{ source, key string }

func boundSourceRefs(record store.RoomReminder) []boundSourceRef {
	if record.CadenceKind.String != "event_listener" {
		source := strings.ToLower(strings.TrimSpace(record.WaitEventSource.String))
		if source == "" || source == QuotaWaitEventSource {
			return nil
		}
		return []boundSourceRef{{source: source, key: strings.ToLower(strings.TrimSpace(record.WaitEventKey.String))}}
	}
	var refs []boundSourceRef
	for _, rule := range unmarshalEventRules(record.EventRules) {
		switch rule.Source {
		case "webhook":
			if rule.WebhookID != "" {
				refs = append(refs, boundSourceRef{"webhook", "id:" + strings.ToLower(rule.WebhookID)})
			}
		case "github", "linear":
			refs = append(refs, boundSourceRef{source: rule.Source})
		case "slack", "gmail", "outlook", "feishu_mail", "calendar":
			refs = append(refs, boundSourceRef{"channel", rule.Source})
		}
	}
	return refs
}

// checkBoundSourceHealthTx performs a conservative structured health check only
// for explicitly bound sources so fail_loud_on_missing_source never fires false
// positives on local/CLI-only automations.
func checkBoundSourceHealthTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
) (*boundSourceIssue, error) {
	if !record.FailLoudOnMissingSource {
		return nil, nil
	}
	refs := boundSourceRefs(record)
	if len(refs) == 0 {
		return nil, nil
	}
	ownerActorID, err := resolveExistingEventOwnedRoutineOwnerTx(ctx, queries, record.TenantID, record)
	if err != nil {
		return nil, err
	}
	sources, err := loadOwnerConnectedSources(ctx, queries, record.TenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	const missing = "connected source was removed or disconnected"
bindings:
	for _, ref := range refs {
		source, key := ref.source, ref.key
		switch source {
		case "channel":
			reason, hint := missing, "Settings > Channels"
			for _, ch := range sources.IMChannels {
				if !strings.EqualFold(ch.Provider, key) {
					continue
				}
				if ch.IsConnected() && !ch.IsBroken() {
					continue bindings
				}
				reason = nonEmptyReason(ch.RuntimeErrorCode, "channel status is "+ch.RuntimeStatus)
			}
			for _, app := range sources.ExternalApps {
				provider := strings.ToLower(strings.TrimSpace(app.Provider))
				if provider == "gcal" {
					provider = "google_calendar"
				}
				if provider != key && !(key == "calendar" && (provider == "google_calendar" || provider == "outlook_calendar")) {
					continue
				}
				if app.IsActive() && !app.IsBroken() {
					continue bindings
				}
				reason = nonEmptyReason(app.ReauthErrorCode, nonEmptyReason(app.StatusErrorCode, "connection status is "+app.Status))
				hint = "Settings > Connected Apps"
			}
			return &boundSourceIssue{sourceLabel: key, reason: reason, reconnectHint: hint}, nil
		case "webhook":
			if !strings.HasPrefix(key, "hook:") && !strings.HasPrefix(key, "id:") && !strings.HasPrefix(key, "adapter:") {
				continue bindings
			}
			reason := missing
			for _, wh := range sources.Webhooks {
				if key != "hook:"+eventupgrade.NormalizeWebhookNameKey(wh.Name) && key != "id:"+strings.ToLower(wh.ID) && key != "adapter:"+nonEmptyReason(strings.ToLower(wh.Adapter), "standard") {
					continue
				}
				if wh.Enabled {
					continue bindings
				}
				reason = "webhook endpoint is disabled"
			}
			return &boundSourceIssue{sourceLabel: "Webhook", reason: reason, reconnectHint: "Automations > Webhooks"}, nil
		case "github", "linear":
			reason := missing
			for _, app := range sources.ExternalApps {
				if !strings.EqualFold(app.Provider, source) {
					continue
				}
				if app.IsActive() && !app.IsBroken() {
					continue bindings
				}
				reason = nonEmptyReason(app.ReauthErrorCode, nonEmptyReason(app.StatusErrorCode, "connection status is "+app.Status))
			}
			return &boundSourceIssue{sourceLabel: source, reason: reason, reconnectHint: "Settings > Connected Apps"}, nil
		}
	}
	return nil, nil
}

func recordMissingSourceOutcomeTx(ctx context.Context, queries *store.Queries, record *store.RoomReminder, detail string, now time.Time) error {
	record.LastFireStatus = optionalNonEmptyText(RunStatusFailedMissingSource)
	record.LastFireAt = requiredTimestamptz(now)
	record.LastFireDetail = detail
	outcome := store.RecordRoomReminderFireOutcomeParams{
		ID: record.ID, LastFireStatus: RunStatusFailedMissingSource, LastFireAt: record.LastFireAt, LastFireDetail: detail,
	}
	return queries.RecordRoomReminderFireOutcome(ctx, outcome)
}

func recordMissingSourceTx(ctx context.Context, queries *store.Queries, record *store.RoomReminder, issue *boundSourceIssue, triggerKind string, now time.Time) (string, error) {
	detail := formatFireDetail(fmt.Sprintf("source %q unavailable: %s", issue.sourceLabel, issue.reason))
	if err := recordMissingSourceOutcomeTx(ctx, queries, record, detail, now); err != nil {
		return "", err
	}
	alertID, err := postMissingSourceAlertTx(ctx, queries, *record, issue.sourceLabel, issue.reason, issue.reconnectHint)
	if err != nil {
		return "", err
	}
	_, err = recordRoutineRunTx(ctx, queries, routineRunInsert{
		Record: *record, TriggerKind: triggerKind, Status: RunStatusFailedMissingSource, StartedAt: now, FinishedAt: &now,
		Summary: detail, ErrorMessage: detail, MessageID: alertID,
	})
	return alertID, err
}

func nonEmptyReason(primary, fallback string) string {
	if trimmed := strings.TrimSpace(primary); trimmed != "" {
		return trimmed
	}
	return strings.TrimSpace(fallback)
}

// postMissingSourceAlertTx posts a concise visible Room alert without waking
// Agents (SuppressMentionSignals=true) so broken sources never stay silent or
// trigger infinite Agent loops.
func postMissingSourceAlertTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
	sourceLabel, reason, reconnectHint string,
) (string, error) {
	creator, err := loadReminderCreator(ctx, queries, record)
	if err != nil {
		return "", err
	}
	body := fmt.Sprintf(
		"[Automation %q — source disconnected] Could not read %s (%s). Stale cached data was NOT reused. Reconnect or inspect the source in %s.",
		record.Name,
		strings.TrimSpace(sourceLabel),
		strings.TrimSpace(reason),
		nonEmptyReason(reconnectHint, "Settings > Connected Apps"),
	)
	content, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "text", Content: body},
	})
	if err != nil {
		return "", err
	}
	created, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
		TenantID:               record.TenantID,
		RoomID:                 record.RoomID,
		Author:                 creator,
		Content:                content,
		Kind:                   "conversation",
		SuppressMentionSignals: true,
	})
	if err != nil {
		return "", err
	}
	return created.Message.ID, nil
}

// quietAndSourceContractDirective builds the explicit runtime contract lines
// injected when an Automation fires for an Agent.
func quietAndSourceContractDirective(record store.RoomReminder) string {
	var b strings.Builder
	if record.QuietWhenUnchanged {
		b.WriteString("[Quiet mode enabled: if there are no new changes and no owner action is needed, stay completely quiet and do NOT send any Room message or filler update; TeamHub will automatically record this run as skipped_quiet with last_quiet_run_at.]\n")
	} else {
		b.WriteString("[Quiet mode disabled: always report the result of this check to the Room even if nothing changed.]\n")
	}
	if record.FailLoudOnMissingSource {
		b.WriteString(fmt.Sprintf(
			"[Missing-source guard enabled: if any external data source is disconnected, credentials expired, unauthorized, or fails to fetch, NEVER silently reuse stale cached data or stay quiet. You MUST explicitly alert the owner in this Room naming the failed source, the exact error, and the reconnect entry (Settings > Connected Apps, Automations > Webhooks, or Settings > Channels), and run `teamhub automation report-source-failure %s --source <source> --reason <detail>`.]\n",
			record.ID,
		))
	}
	return b.String()
}

// SweepEventUpgradeCandidates scans active polling Automations and returns the
// IDs of Routines that currently qualify for a Schedule-to-Event upgrade against
// their owner's live connected sources.
func (s *Service) SweepEventUpgradeCandidates(ctx context.Context, limit int32) ([]Reminder, error) {
	if limit <= 0 || limit > 200 {
		limit = 100
	}
	queries := store.New(s.pool)
	records, err := queries.ListActivePollingRemindersForSweep(ctx, limit)
	if err != nil {
		return nil, err
	}
	sourcesCache := make(map[string]eventupgrade.ConnectedSources)
	eligible := make([]Reminder, 0)
	for _, record := range records {
		ownerActorID := resolveAdvisorOwnerActorID(ctx, queries, record.TenantID, record.CreatedByActorID)
		if ownerActorID == "" {
			continue
		}
		cacheKey := record.TenantID + ":" + ownerActorID
		sources, ok := sourcesCache[cacheKey]
		if !ok {
			loaded, loadErr := loadOwnerConnectedSources(ctx, queries, record.TenantID, ownerActorID)
			if loadErr != nil {
				continue
			}
			sources = loaded
			sourcesCache[cacheKey] = sources
		}
		model := reminderFromRecord(record)
		if suggestion := eventupgrade.Analyze(snapshotFromReminder(model), sources); suggestion != nil {
			model.EventUpgradeSuggestion = suggestion
			eligible = append(eligible, model)
		}
	}
	return eligible, nil
}
