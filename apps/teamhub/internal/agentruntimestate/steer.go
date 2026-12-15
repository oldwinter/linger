package agentruntimestate

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func (s *Service) EnqueueSteer(ctx context.Context, input EnqueueSteerInput) (EnqueueSteerResult, error) {
	if strings.TrimSpace(input.GroupID) == "" || len(input.GroupID) > 256 {
		return EnqueueSteerResult{}, ErrInvalid
	}
	var settledTenantID, settledActorID string
	result, err := executeEpochTx(ctx, s, input.Epoch, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (EnqueueSteerResult, error) {
		hint, err := queries.ListAgentRuntimeSteerInputsAuthorityHint(ctx, store.ListAgentRuntimeSteerInputsAuthorityHintParams{ContextKey: input.ContextKey, SteerGroupID: input.GroupID})
		if err != nil {
			return EnqueueSteerResult{}, err
		}
		contextRow, authority, err := lockRuntimeInputsContext(ctx, queries, input.ContextKey, runtimeInputsForAuthority(hint), false)
		if err != nil {
			return EnqueueSteerResult{}, err
		}
		rows, err := queries.LockAgentRuntimeSteerInputs(ctx, store.LockAgentRuntimeSteerInputsParams{
			ContextKey: input.ContextKey, SteerGroupID: input.GroupID,
		})
		if err != nil {
			return EnqueueSteerResult{}, err
		}
		if len(rows) == 0 {
			// A repeated enqueue finds the Run its first attempt queued.
			runID, err := queries.GetAgentSteerGroupRun(ctx, store.GetAgentSteerGroupRunParams{ContextKey: input.ContextKey, SteerGroupID: input.GroupID})
			if isNoRows(err) {
				return EnqueueSteerResult{}, ErrNotFound
			}
			if err != nil {
				return EnqueueSteerResult{}, err
			}
			return EnqueueSteerResult{RunID: runID}, nil
		}
		if !sameRuntimeInputAuthority(hint, rows) {
			return EnqueueSteerResult{}, ErrConflict
		}
		runID, err := enqueueSteerRows(ctx, queries, input.ContextKey, input.GroupID, rows, authority.memberRooms)
		if err != nil {
			return EnqueueSteerResult{}, err
		}
		// A Run the follow-up was assigned to announced it was working on it.
		// Moving the follow-up to a new Run may leave that Run replied again,
		// and it may add no event before it stops, so announce it now.
		assigned := map[string]bool{}
		for _, row := range rows {
			if !row.LocalRunID.Valid || assigned[row.LocalRunID.String] {
				continue
			}
			assigned[row.LocalRunID.String] = true
			log, err := openRunStatusLog(ctx, queries, row.LocalRunID.String)
			if err != nil {
				return EnqueueSteerResult{}, err
			}
			if log != nil && !log.stopped() {
				if err := log.publish(ctx, queries); err != nil {
					return EnqueueSteerResult{}, err
				}
			}
		}
		if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, input.ContextKey); err != nil {
			return EnqueueSteerResult{}, err
		}
		settledTenantID, settledActorID = contextRow.TenantID, contextRow.AgentActorID
		return EnqueueSteerResult{RunID: runID}, nil
	})
	if err == nil && settledActorID != "" {
		s.notifyAgentLocalWorkSettled(ctx, settledTenantID, settledActorID)
	}
	return result, err
}

func (s *Service) AssignSteerRun(ctx context.Context, input AssignSteerRunInput) error {
	if strings.TrimSpace(input.GroupID) == "" || strings.TrimSpace(input.RunID) == "" {
		return ErrInvalid
	}
	_, err := executeEpochTx(ctx, s, input.Epoch, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (bool, error) {
		hint, err := queries.ListAgentRuntimeSteerInputsAuthorityHint(ctx, store.ListAgentRuntimeSteerInputsAuthorityHintParams{
			ContextKey: input.ContextKey, SteerGroupID: input.GroupID,
		})
		if err != nil {
			return false, err
		}
		contextRow, authority, err := lockRuntimeInputsContext(ctx, queries, input.ContextKey, runtimeInputsForAuthority(hint), false)
		if err != nil {
			return false, err
		}
		run, err := queries.GetAgentLocalRun(ctx, store.GetAgentLocalRunParams{
			ContextKey: input.ContextKey, RunID: input.RunID,
		})
		if isNoRows(err) {
			return false, ErrNotFound
		}
		if err != nil {
			return false, err
		}
		if run.Status != "running" {
			return false, ErrConflict
		}
		if run.Epoch.String != input.Epoch {
			return false, ErrFenced
		}
		rows, err := queries.LockAgentRuntimeSteerInputs(ctx, store.LockAgentRuntimeSteerInputsParams{
			ContextKey: input.ContextKey, SteerGroupID: input.GroupID,
		})
		if err != nil {
			return false, err
		}
		if len(rows) == 0 {
			return false, ErrNotFound
		}
		if !sameRuntimeInputAuthority(hint, rows) {
			return false, ErrConflict
		}
		if err := verifySteerAssignmentBoundary(ctx, queries, contextRow, run, rows); err != nil {
			return false, err
		}
		ordinal, err := queries.NextAgentLocalRunSteerOrdinal(ctx, input.RunID)
		if err != nil {
			return false, err
		}
		for _, row := range rows {
			if row.LocalRunID.Valid && row.LocalRunID.String != input.RunID {
				return false, ErrConflict
			}
			changed, err := queries.AssignAgentRuntimeSteerInput(ctx, store.AssignAgentRuntimeSteerInputParams{
				LocalRunID: input.RunID, ContextKey: input.ContextKey,
				InputID: row.InputID, SteerGroupID: input.GroupID,
			})
			if err != nil {
				return false, err
			}
			if changed != 1 {
				return false, ErrConflict
			}
			inserted, err := queries.InsertAgentLocalRunSteerInput(ctx, store.InsertAgentLocalRunSteerInputParams{
				RunID: input.RunID, ContextKey: input.ContextKey, InputID: row.InputID, Ordinal: ordinal,
			})
			if err != nil {
				return false, err
			}
			if inserted == 1 {
				ordinal++
			}
		}
		if err := queries.LockAgentLocalRunForVisibility(ctx, input.RunID); err != nil {
			return false, err
		}
		if err := applySteerRunVisibility(ctx, queries, contextRow, input.RunID, rows, authority.memberRooms); err != nil {
			return false, err
		}
		// A follow-up newer than the Run's reply takes that reply back, but
		// the Run may add no event before it replies again. Announcing the
		// status now lets the Room show its Agent working on the follow-up.
		log, err := openRunStatusLog(ctx, queries, input.RunID)
		if err != nil {
			return false, err
		}
		if log != nil && !log.stopped() {
			if err := log.publish(ctx, queries); err != nil {
				return false, err
			}
		}
		if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, input.ContextKey); err != nil {
			return false, err
		}
		return true, nil
	})
	return err
}

func (s *Service) CompleteSteer(ctx context.Context, input CompleteSteerInput) error {
	if strings.TrimSpace(input.GroupID) == "" || strings.TrimSpace(input.RunID) == "" ||
		(input.Outcome != "applied" && input.Outcome != "uncertain") {
		return ErrInvalid
	}
	var settledTenantID, settledActorID string
	_, err := executeEpochTx(ctx, s, input.Epoch, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (bool, error) {
		contextRow, err := lockContext(ctx, queries, input.ContextKey)
		if err != nil {
			return false, err
		}
		rows, err := queries.LockAgentRuntimeSteerInputs(ctx, store.LockAgentRuntimeSteerInputsParams{
			ContextKey: input.ContextKey, SteerGroupID: input.GroupID,
		})
		if err != nil {
			return false, err
		}
		if len(rows) == 0 {
			// A repeated completion finds its steers settled on the same Run.
			runID, err := queries.GetAgentSteerGroupRun(ctx, store.GetAgentSteerGroupRunParams{ContextKey: input.ContextKey, SteerGroupID: input.GroupID})
			if isNoRows(err) {
				return false, ErrNotFound
			}
			if err != nil {
				return false, err
			}
			if runID != input.RunID {
				return false, ErrConflict
			}
			return true, nil
		}
		selection, _ := canonicalJSON(map[string]any{"selected": "steer", "effective": input.Outcome})
		for _, row := range rows {
			if !row.LocalRunID.Valid || row.LocalRunID.String != input.RunID {
				return false, ErrConflict
			}
			changed, err := queries.CompleteAgentRuntimeSteerInput(ctx, store.CompleteAgentRuntimeSteerInputParams{
				SelectionResult: selection, SteerOutcome: optionalText(input.Outcome),
				LocalRunID: input.RunID, ContextKey: input.ContextKey,
				InputID: row.InputID, SteerGroupID: input.GroupID,
			})
			if err != nil {
				return false, err
			}
			if changed != 1 {
				return false, ErrConflict
			}
		}
		if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, input.ContextKey); err != nil {
			return false, err
		}
		settledTenantID, settledActorID = contextRow.TenantID, contextRow.AgentActorID
		return true, nil
	})
	if err == nil && settledActorID != "" {
		s.notifyAgentLocalWorkSettled(ctx, settledTenantID, settledActorID)
	}
	return err
}

// RedeliverUnconfirmedRunInputs places a finished Run's uncertain follow-ups
// again for the same Context and returns how many were placed. The Context
// lock serializes concurrent resends, and the database function places each
// follow-up at most once, so a repeated call places nothing. A Context whose
// Agent left the Room takes no input and reports zero.
func (s *Service) RedeliverUnconfirmedRunInputs(ctx context.Context, runID string) (int, error) {
	if strings.TrimSpace(runID) == "" {
		return 0, ErrInvalid
	}
	return executeTx(ctx, s, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (int, error) {
		contextKey, err := queries.GetAgentLocalRunContextKey(ctx, runID)
		if isNoRows(err) {
			return 0, ErrNotFound
		}
		if err != nil {
			return 0, err
		}
		if _, err := lockContext(ctx, queries, contextKey); err != nil {
			if errors.Is(err, ErrFenced) {
				return 0, nil
			}
			return 0, err
		}
		run, err := queries.GetAgentLocalRun(ctx, store.GetAgentLocalRunParams{ContextKey: contextKey, RunID: runID})
		if err != nil {
			return 0, err
		}
		if run.Status == "queued" || run.Status == "running" {
			return 0, nil
		}
		inputIDs, err := queries.ListUnconfirmedAgentRuntimeRunInputs(ctx, runID)
		if err != nil {
			return 0, err
		}
		redelivered := 0
		for _, inputID := range inputIDs {
			placed, err := queries.RedeliverAgentRuntimeInput(ctx, store.RedeliverAgentRuntimeInputParams{ContextKey: contextKey, InputID: inputID})
			if err != nil {
				return 0, err
			}
			if placed != "" {
				redelivered++
			}
		}
		if redelivered > 0 {
			if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, contextKey); err != nil {
				return 0, err
			}
		}
		return redelivered, nil
	})
}

// HasClaimableRun reports whether the Context can claim a queued Run.
func (s *Service) HasClaimableRun(ctx context.Context, contextKey string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, ErrInvalid
	}
	if _, err := DecodeContextKey(contextKey); err != nil {
		return false, ErrInvalid
	}
	return store.New(s.pool).HasClaimableAgentRun(ctx, contextKey)
}

// NextClaimableRun returns the next claimable queued Run for contextKey, if any.
func (s *Service) NextClaimableRun(ctx context.Context, contextKey string) (*QueuedRunPreview, error) {
	if s == nil || s.pool == nil {
		return nil, ErrInvalid
	}
	if _, err := DecodeContextKey(contextKey); err != nil {
		return nil, ErrInvalid
	}
	queries := store.New(s.pool)
	runID, err := queries.NextClaimableAgentLocalRunID(ctx, contextKey)
	if isNoRows(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	inputs, err := queries.ListAgentLocalRunInputs(ctx, runID)
	if err != nil {
		return nil, err
	}
	provenance, err := runtimeStatusProvenance(inputs)
	if err != nil {
		return nil, err
	}
	sourceIDs := provenance.SourceInboxIDs
	if sourceIDs == nil {
		sourceIDs = []string{}
	}
	return &QueuedRunPreview{RunID: runID, InitialSourceIDs: sourceIDs}, nil
}

func enqueueSteerRows(
	ctx context.Context,
	queries *store.Queries,
	contextKey string,
	groupID string,
	rows []store.AgentRuntimeInput,
	memberRooms map[string]bool,
) (string, error) {
	runID := ids.Prefixed("local-run-")
	if _, err := queries.CreateAgentLocalRun(ctx, store.CreateAgentLocalRunParams{
		RunID: runID, ContextKey: contextKey,
	}); err != nil {
		return "", err
	}
	selection, _ := canonicalJSON(map[string]any{"selected": "steer", "effective": "enqueue"})
	for index, row := range rows {
		if _, err := queries.DeleteAgentLocalRunInputByMessage(ctx, store.DeleteAgentLocalRunInputByMessageParams{
			ContextKey: contextKey, InputID: row.InputID,
		}); err != nil {
			return "", err
		}
		changed, err := queries.CompleteAgentRuntimeSteerInput(ctx, store.CompleteAgentRuntimeSteerInputParams{
			SelectionResult: selection, LocalRunID: runID, ContextKey: contextKey,
			InputID: row.InputID, SteerGroupID: groupID,
		})
		if err != nil {
			return "", err
		}
		if changed != 1 {
			return "", ErrConflict
		}
		if err := insertRunInput(ctx, queries, runID, contextKey, row.InputID, "initial", int64(index)); err != nil {
			return "", err
		}
	}
	if err := projectQueuedRun(ctx, queries, contextKey, runID, memberRooms); err != nil {
		return "", err
	}
	return runID, nil
}

func verifySteerAssignmentBoundary(
	ctx context.Context,
	queries *store.Queries,
	contextRow contextRecord,
	run store.AgentLocalRun,
	rows []store.AgentRuntimeInput,
) error {
	runTaint := agentcredential.ParseExternalTaintJSON(run.ExternalTaint)
	contextTaintRaw, err := queries.GetAgentContextActiveExternalTaint(ctx, contextRow.ContextKey)
	if err != nil && !isNoRows(err) {
		return err
	}
	contextTaint := agentcredential.ParseExternalTaintJSON(contextTaintRaw)
	if contextTaint.Tainted {
		if !runTaint.Tainted {
			return ErrConflict
		}
		if contextTaint.LinkID != "" && runTaint.LinkID != contextTaint.LinkID {
			return ErrConflict
		}
	}

	if rejectErr := rejectExternalLocalRunTx(ctx, queries, contextRow.TenantID, run.RunID); rejectErr != nil {
		return rejectErr
	}
	steerMsgIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		steerMsgIDs = append(steerMsgIDs, extractRuntimeInputMessageIDs(row.SourceMessageID.String, row.Payload)...)
	}
	if len(steerMsgIDs) > 0 {
		extRows, err := listExternalDeliveryRunsForMessagesTx(ctx, queries, contextRow.TenantID, steerMsgIDs)
		if err != nil {
			return err
		}
		if len(extRows) > 0 {
			return ErrConflict
		}
	}

	for _, row := range rows {
		if !steerPayloadAllowed(row.Payload) {
			return ErrConflict
		}
		var selection struct {
			TargetRunID  string `json:"target_run_id"`
			SteerActorID string `json:"steer_actor_id"`
		}
		if len(row.SelectionResult) > 0 && json.Unmarshal(row.SelectionResult, &selection) == nil {
			if targetRunID := strings.TrimSpace(selection.TargetRunID); targetRunID != "" && targetRunID != run.RunID {
				return ErrConflict
			}
		}
		if row.SourceKind == "inbox" {
			var payload struct {
				SourceInboxIDs       []string `json:"sourceInboxIds"`
				AcceptedNotification *struct {
					InboxID  string `json:"inboxId"`
					Messages []struct {
						MessageKind   string `json:"messageKind"`
						AuthorActorID string `json:"authorActorId"`
					} `json:"messages"`
				} `json:"acceptedNotification"`
			}
			_ = json.Unmarshal(row.Payload, &payload)
			inboxID := strings.TrimSpace(row.SourceInboxID.String)
			if inboxID == "" && len(payload.SourceInboxIDs) > 0 {
				inboxID = strings.TrimSpace(payload.SourceInboxIDs[0])
			}
			if inboxID == "" && payload.AcceptedNotification != nil {
				inboxID = strings.TrimSpace(payload.AcceptedNotification.InboxID)
			}
			if inboxID != "" {
				matches, err := queries.DoesAgentLocalRunMatchInbox(ctx, store.DoesAgentLocalRunMatchInboxParams{
					RunID:   run.RunID,
					InboxID: inboxID,
				})
				if err != nil {
					return err
				}
				if !matches {
					return ErrConflict
				}
			}
			if !strings.HasPrefix(inboxID, "taskmeta:") {
				var (
					isConversation bool
					steerActorID   = strings.TrimSpace(selection.SteerActorID)
				)
				if payload.AcceptedNotification != nil {
					for _, msg := range payload.AcceptedNotification.Messages {
						if msg.MessageKind == "conversation" {
							isConversation = true
							if steerActorID == "" {
								steerActorID = strings.TrimSpace(msg.AuthorActorID)
							}
						}
					}
				}
				if row.SourceMessageID.Valid && row.SourceMessageID.String != "" {
					safety, err := queries.GetMessageSteerSafety(ctx, store.GetMessageSteerSafetyParams{
						MessageID: row.SourceMessageID.String,
						TenantID:  contextRow.TenantID,
					})
					if err != nil && !isNoRows(err) {
						return err
					}
					if err == nil {
						if safety.ExternalNonOwner || safety.ExternalTrigger {
							return ErrConflict
						}
						switch safety.MessageKind {
						case "conversation":
							if safety.DeliveryMode != "steer" {
								return ErrConflict
							}
							isConversation = true
							if steerActorID == "" {
								steerActorID = strings.TrimSpace(safety.AuthorActorID)
							}
						case "agent_runtime":
							if !safety.HumanWaiting && safety.DeliveryMode != "steer" {
								return ErrConflict
							}
						case "task_terminal_notice":
							// Task terminal notices retain immediate steering semantics.
						default:
							if safety.DeliveryMode != "steer" {
								return ErrConflict
							}
						}
					}
				}
				if isConversation {
					if steerActorID == "" {
						return ErrConflict
					}
					allowed, err := queries.CanAgentActorSteerRun(ctx, store.CanAgentActorSteerRunParams{
						TenantID:   contextRow.TenantID,
						ContextKey: contextRow.ContextKey,
						RunID:      run.RunID,
						ActorID:    steerActorID,
					})
					if err != nil {
						return err
					}
					if !allowed {
						return ErrConflict
					}
				}
			}
		}
	}
	return nil
}

func messageOriginAllowsSteer(messageKind, deliveryMode string, humanWaiting, externalTrigger, externalNonOwner bool) bool {
	if externalNonOwner || externalTrigger || deliveryMode == "queue" {
		return false
	}
	switch messageKind {
	case "conversation":
		return deliveryMode == "steer"
	case "agent_runtime":
		return humanWaiting || deliveryMode == "steer"
	case "task_terminal_notice":
		return true
	default:
		return deliveryMode == "steer"
	}
}

func steerPayloadAllowed(raw []byte) bool {
	var payload struct {
		MessageKind          string `json:"messageKind"`
		HumanWaiting         bool   `json:"humanWaiting"`
		ExternalTrigger      bool   `json:"externalTrigger"`
		ExternalNonOwner     bool   `json:"externalNonOwner"`
		DeliveryMode         string `json:"deliveryMode"`
		AcceptedNotification *struct {
			InboxID  string `json:"inboxId"`
			Messages []struct {
				MessageKind      string `json:"messageKind"`
				DeliveryMode     string `json:"deliveryMode"`
				HumanWaiting     bool   `json:"humanWaiting"`
				ExternalTrigger  bool   `json:"externalTrigger"`
				ExternalNonOwner bool   `json:"externalNonOwner"`
			} `json:"messages"`
		} `json:"acceptedNotification"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return false
	}
	if payload.ExternalNonOwner || payload.ExternalTrigger || payload.DeliveryMode == "queue" {
		return false
	}
	if payload.AcceptedNotification == nil {
		if payload.MessageKind != "" {
			return messageOriginAllowsSteer(
				payload.MessageKind,
				payload.DeliveryMode,
				payload.HumanWaiting,
				payload.ExternalTrigger,
				payload.ExternalNonOwner,
			)
		}
		return true
	}
	isTaskCallback := strings.HasPrefix(payload.AcceptedNotification.InboxID, "taskmeta:")
	for _, msg := range payload.AcceptedNotification.Messages {
		if msg.ExternalNonOwner || msg.ExternalTrigger || msg.DeliveryMode == "queue" {
			return false
		}
		if isTaskCallback {
			continue
		}
		if !messageOriginAllowsSteer(
			msg.MessageKind,
			msg.DeliveryMode,
			msg.HumanWaiting,
			msg.ExternalTrigger,
			msg.ExternalNonOwner,
		) {
			return false
		}
	}
	return true
}

func trustedInboxSteerGroup(rows []store.AgentRuntimeInput) (bool, error) {
	trusted := false
	for index, row := range rows {
		var selection struct {
			Selected string `json:"selected"`
		}
		if json.Unmarshal(row.SelectionResult, &selection) != nil || selection.Selected == "" {
			return false, ErrConflict
		}
		current := selection.Selected == "trusted_inbox_notification"
		if index > 0 && current != trusted {
			return false, ErrConflict
		}
		trusted = current
	}
	return trusted, nil
}

func applySteerRunVisibility(
	ctx context.Context,
	queries *store.Queries,
	contextRow contextRecord,
	runID string,
	rows []store.AgentRuntimeInput,
	memberRooms map[string]bool,
) error {
	if contextRow.ContextKind != "meta" {
		return nil
	}
	inputIDs := make([]string, 0, len(rows))
	sources := make([]string, 0, len(rows))
	seenSources := map[string]struct{}{}
	addSource := func(inboxID string) {
		if strings.TrimSpace(inboxID) == "" {
			return
		}
		if _, exists := seenSources[inboxID]; !exists {
			seenSources[inboxID] = struct{}{}
			sources = append(sources, inboxID)
		}
	}
	for _, row := range rows {
		inputIDs = append(inputIDs, row.InputID)
		if row.SourceInboxID.Valid && row.SourceInboxID.String != "" {
			addSource(row.SourceInboxID.String)
		} else {
			var payload struct {
				SourceInboxIDs []string `json:"sourceInboxIds"`
			}
			if json.Unmarshal(row.Payload, &payload) == nil {
				for _, inboxID := range payload.SourceInboxIDs {
					addSource(inboxID)
				}
			}
		}
	}
	derived, err := resolveInputsVisibility(ctx, queries, contextRow, inputIDs)
	if err != nil {
		return err
	}
	targetKind := derived.Kind
	if targetKind == "starting" {
		targetKind = "foreground"
	}
	roomID, memberRoomID, publishable, err := resolveRuntimeStatusRoom(ctx, queries, contextRow, sources)
	if err != nil {
		return err
	}
	if !publishable || !memberRooms[memberRoomID] {
		roomID = ""
	}
	if _, err := queries.SetAgentRunVisibility(ctx, store.SetAgentRunVisibilityParams{
		RunID:           runID,
		RoomID:          optionalText(roomID),
		VisibilityKind:  optionalText(targetKind),
		VisibilityTitle: optionalText(derived.Title),
	}); err != nil {
		return err
	}
	return nil
}

// ListMessageSteers returns the steers a Message transaction queued for this
// Context that the Agent Service has not settled, in input order.
func (s *Service) ListMessageSteers(ctx context.Context, contextKey string) ([]StoredRuntimeInput, error) {
	if s == nil || s.pool == nil {
		return nil, ErrInvalid
	}
	if _, err := DecodeContextKey(contextKey); err != nil {
		return nil, ErrInvalid
	}
	rows, err := store.New(s.pool).ListAgentContextMessageSteers(ctx, contextKey)
	if err != nil {
		return nil, err
	}
	steers := make([]StoredRuntimeInput, 0, len(rows))
	for _, row := range rows {
		steer, err := storedInputFromRow(row)
		if err != nil {
			return nil, err
		}
		steers = append(steers, steer)
	}
	return steers, nil
}

// ListWaitingContexts names the Contexts whose queued Run or Message steer
// has waited long enough that its wake hint may have been lost.
func (s *Service) ListWaitingContexts(ctx context.Context) ([]string, error) {
	if s == nil || s.pool == nil {
		return nil, ErrInvalid
	}
	keys, err := store.New(s.pool).ListAgentContextsWithWaitingRuns(ctx)
	if err != nil {
		return nil, err
	}
	return keys, nil
}
