package agentruntimestate

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ErrSteerForbidden reports that the caller lacks authority to interrupt or
// steer the active running Run serving the target Inbox.
var ErrSteerForbidden = errors.New("caller is not authorized to steer the active run")

// QueuedMessageSteerResult reports the outcome of promoting an unclaimed queued
// Room or Thread Message into steering on active running Runs.
type QueuedMessageSteerResult struct {
	Status       string
	SteeredCount int
}

// QueuedMessageCancelResult reports the outcome of canceling an unclaimed
// queued Room or Thread Message before an Agent claims it.
type QueuedMessageCancelResult struct {
	Status        string
	CanceledCount int
}

// PromoteQueuedRoomMessageToSteer moves unclaimed queued inbox inputs for
// messageID into status='steering' for every Meta Context that currently has a
// taint-compatible active running Run on the exact same Inbox that
// callerActorID is authorized to steer (Room Owner, Direct Room human, Agent
// Sponsor, or active Run trigger author). Any queued Local Run left with zero
// remaining inputs is silently canceled with status_room_id cleared so no
// spurious canceled banner appears in the Room timeline.
func (s *Service) PromoteQueuedRoomMessageToSteer(ctx context.Context, tenantID, roomID, callerActorID, messageID string) (QueuedMessageSteerResult, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(roomID) == "" ||
		strings.TrimSpace(callerActorID) == "" || strings.TrimSpace(messageID) == "" {
		return QueuedMessageSteerResult{}, ErrInvalid
	}
	return executeTx(ctx, s, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (QueuedMessageSteerResult, error) {
		contextKeys, err := queries.ListAgentContextKeysForRoomMessage(ctx, store.ListAgentContextKeysForRoomMessageParams{
			MessageID: messageID,
			TenantID:  tenantID,
		})
		if err != nil {
			return QueuedMessageSteerResult{}, err
		}
		if len(contextKeys) == 0 {
			return QueuedMessageSteerResult{Status: "not_queued"}, nil
		}

		steeredCount := 0
		sawForbidden := false
		sawNotRunning := false
		sawClaimed := false
		for _, contextKey := range contextKeys {
			if _, err := lockContext(ctx, queries, contextKey); err != nil {
				if errors.Is(err, ErrNotFound) || errors.Is(err, ErrFenced) {
					continue
				}
				return QueuedMessageSteerResult{}, err
			}
			inputs, err := queries.ListAgentRuntimeInputsForMessageInContext(ctx, store.ListAgentRuntimeInputsForMessageInContextParams{
				ContextKey: contextKey,
				MessageID:  messageID,
			})
			if err != nil {
				return QueuedMessageSteerResult{}, err
			}
			touchedQueuedRuns := make(map[string]struct{})
			contextChanged := false
			for _, input := range inputs {
				if isQueuedPromotableInput(input) {
					if strings.TrimSpace(input.SourceInboxID) == "" {
						sawNotRunning = true
						continue
					}
					activeRun, err := queries.GetActiveRunningRunForInboxSteer(ctx, store.GetActiveRunningRunForInboxSteerParams{
						TenantID:   tenantID,
						ActorID:    callerActorID,
						ContextKey: contextKey,
						InboxID:    input.SourceInboxID,
					})
					if isNoRows(err) {
						sawNotRunning = true
						continue
					}
					if err != nil {
						return QueuedMessageSteerResult{}, err
					}
					if !activeRun.ActorAllowed {
						sawForbidden = true
						continue
					}
					if !activeRun.TaintCompatible {
						sawNotRunning = true
						continue
					}
					changed, err := queries.PromoteQueuedInboxInputToSteer(ctx, store.PromoteQueuedInboxInputToSteerParams{
						SteerGroupID: ids.Prefixed("steer-"),
						TargetRunID:  activeRun.RunID,
						SteerActorID: callerActorID,
						ContextKey:   contextKey,
						InputID:      input.InputID,
					})
					if err != nil {
						return QueuedMessageSteerResult{}, err
					}
					if changed > 0 {
						if _, err := queries.DeleteAgentLocalRunInputByMessage(ctx, store.DeleteAgentLocalRunInputByMessageParams{
							ContextKey: contextKey,
							InputID:    input.InputID,
						}); err != nil {
							return QueuedMessageSteerResult{}, err
						}
						touchedQueuedRuns[input.LinkedRunID] = struct{}{}
						contextChanged = true
						steeredCount += int(changed)
					}
					continue
				}
				if isClaimedInput(input) {
					sawClaimed = true
				}
			}
			if err := cancelEmptyQueuedRuns(ctx, queries, contextKey, touchedQueuedRuns, nil, "promoted_to_steer"); err != nil {
				return QueuedMessageSteerResult{}, err
			}
			if contextChanged {
				if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, contextKey); err != nil {
					return QueuedMessageSteerResult{}, err
				}
				if err := queries.PublishAgentInboxWake(ctx, store.PublishAgentInboxWakeParams{
					Kind:       "run.steered",
					ContextKey: contextKey,
				}); err != nil {
					return QueuedMessageSteerResult{}, err
				}
			}
		}

		if steeredCount > 0 {
			if err := queries.SetMessageDeliveryModeSteer(ctx, store.SetMessageDeliveryModeSteerParams{
				MessageID: messageID,
				RoomID:    roomID,
				TenantID:  tenantID,
			}); err != nil {
				return QueuedMessageSteerResult{}, err
			}
			if err := queries.PublishRoomRunStatusInvalidation(ctx, store.PublishRoomRunStatusInvalidationParams{
				TenantID: tenantID,
				RoomID:   roomID,
			}); err != nil {
				return QueuedMessageSteerResult{}, err
			}
			return QueuedMessageSteerResult{Status: "steered", SteeredCount: steeredCount}, nil
		}
		if sawForbidden {
			return QueuedMessageSteerResult{}, ErrSteerForbidden
		}
		if sawNotRunning {
			return QueuedMessageSteerResult{Status: "not_running"}, nil
		}
		if sawClaimed {
			return QueuedMessageSteerResult{Status: "already_claimed"}, nil
		}
		return QueuedMessageSteerResult{Status: "not_queued"}, nil
	})
}

// CancelQueuedRoomMessage withdraws unclaimed queued inbox inputs for messageID
// across every target Meta Context, records room_agent_message_cancellations so
// the message is never re-queued or claimed for those Agents, and silently
// cancels any queued Local Run left empty without disturbing other queued
// Messages or any active running Run.
func (s *Service) CancelQueuedRoomMessage(ctx context.Context, tenantID, roomID, messageID string) (QueuedMessageCancelResult, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(roomID) == "" || strings.TrimSpace(messageID) == "" {
		return QueuedMessageCancelResult{}, ErrInvalid
	}
	return executeTx(ctx, s, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (QueuedMessageCancelResult, error) {
		contextKeys, err := queries.ListAgentContextKeysForRoomMessage(ctx, store.ListAgentContextKeysForRoomMessageParams{
			MessageID: messageID,
			TenantID:  tenantID,
		})
		if err != nil {
			return QueuedMessageCancelResult{}, err
		}
		if len(contextKeys) == 0 {
			return QueuedMessageCancelResult{Status: "not_queued"}, nil
		}

		canceledCount := 0
		sawClaimed := false
		for _, contextKey := range contextKeys {
			ctxRow, err := lockContext(ctx, queries, contextKey)
			if err != nil {
				if errors.Is(err, ErrNotFound) || errors.Is(err, ErrFenced) {
					continue
				}
				return QueuedMessageCancelResult{}, err
			}
			inputs, err := queries.ListAgentRuntimeInputsForMessageInContext(ctx, store.ListAgentRuntimeInputsForMessageInContextParams{
				ContextKey: contextKey,
				MessageID:  messageID,
			})
			if err != nil {
				return QueuedMessageCancelResult{}, err
			}
			touchedQueuedRuns := make(map[string]struct{})
			capturedMsgIDsByRun := make(map[string][]string)
			contextChanged := false
			for _, input := range inputs {
				if isQueuedPromotableInput(input) {
					changed, err := queries.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
						ContextKey: contextKey,
						InputID:    input.InputID,
					})
					if err != nil {
						return QueuedMessageCancelResult{}, err
					}
					if changed > 0 {
						// Capture linked initial message IDs BEFORE deleting the
						// agent_local_run_inputs row so unclaimed routine_runs
						// (which only have message_id and NULL run_session_id)
						// still settle when the emptied queued LocalRun cancels.
						if _, alreadyCaptured := capturedMsgIDsByRun[input.LinkedRunID]; !alreadyCaptured {
							capturedMsgIDsByRun[input.LinkedRunID] = collectInitialMessageIDsForRun(ctx, queries, input.LinkedRunID, messageID)
						} else {
							capturedMsgIDsByRun[input.LinkedRunID] = append(capturedMsgIDsByRun[input.LinkedRunID], messageID)
						}
						if _, err := queries.DeleteAgentLocalRunInputByMessage(ctx, store.DeleteAgentLocalRunInputByMessageParams{
							ContextKey: contextKey,
							InputID:    input.InputID,
						}); err != nil {
							return QueuedMessageCancelResult{}, err
						}
						if err := queries.InsertRoomAgentMessageCancellation(ctx, store.InsertRoomAgentMessageCancellationParams{
							TenantID:     tenantID,
							RoomID:       roomID,
							AgentActorID: ctxRow.AgentActorID,
							MessageID:    messageID,
						}); err != nil {
							return QueuedMessageCancelResult{}, err
						}
						touchedQueuedRuns[input.LinkedRunID] = struct{}{}
						contextChanged = true
						canceledCount += int(changed)
					}
					continue
				}
				if isClaimedInput(input) {
					sawClaimed = true
				}
			}
			if err := cancelEmptyQueuedRuns(ctx, queries, contextKey, touchedQueuedRuns, capturedMsgIDsByRun, "queued_message_canceled"); err != nil {
				return QueuedMessageCancelResult{}, err
			}
			if contextChanged {
				if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, contextKey); err != nil {
					return QueuedMessageCancelResult{}, err
				}
			}
		}

		if canceledCount > 0 {
			if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{TenantID: tenantID, RoomIds: []string{roomID}}); err != nil {
				return QueuedMessageCancelResult{}, err
			}
			if err := queries.RemoveWithdrawnMessageReferences(ctx, store.RemoveWithdrawnMessageReferencesParams{TenantID: tenantID, RoomID: roomID, MessageID: messageID}); err != nil {
				return QueuedMessageCancelResult{}, err
			}
			if !sawClaimed {
				// Even if sibling inputs kept a shared queued LocalRun alive,
				// messageID itself was withdrawn across every context and will
				// never run, so settle any running routine_runs bound to it.
				if err := completeCanceledRoutineRunsForMessagesTx(ctx, queries, tenantID, "queued_message_canceled", []string{messageID}); err != nil {
					return QueuedMessageCancelResult{}, err
				}
			}
			if err := queries.PublishRoomRunStatusInvalidation(ctx, store.PublishRoomRunStatusInvalidationParams{
				TenantID: tenantID,
				RoomID:   roomID,
			}); err != nil {
				return QueuedMessageCancelResult{}, err
			}
			return QueuedMessageCancelResult{Status: "canceled", CanceledCount: canceledCount}, nil
		}
		if sawClaimed {
			return QueuedMessageCancelResult{Status: "already_claimed"}, nil
		}
		return QueuedMessageCancelResult{Status: "not_queued"}, nil
	})
}

func collectInitialMessageIDsForRun(ctx context.Context, queries *store.Queries, runID, fallbackMessageID string) []string {
	out := make([]string, 0, 4)
	if fallbackMessageID != "" {
		out = append(out, fallbackMessageID)
	}
	if runID == "" {
		return out
	}
	rows, err := queries.ListAgentLocalRunInputs(ctx, runID)
	if err != nil {
		return out
	}
	initial := make([]StoredRuntimeInput, 0, len(rows))
	for _, row := range rows {
		if row.RunRelation != "initial" {
			continue
		}
		if converted, convErr := storedInputFromRunRow(row); convErr == nil {
			initial = append(initial, converted)
		}
	}
	out = append(out, runInputMessageIDs(initial)...)
	return out
}

func isQueuedPromotableInput(input store.ListAgentRuntimeInputsForMessageInContextRow) bool {
	return input.InputStatus == "handled" &&
		input.LinkedRunID != "" &&
		input.LinkedRunStatus == "queued" &&
		!input.LinkedRunCancellationRequested
}

func isClaimedInput(input store.ListAgentRuntimeInputsForMessageInContextRow) bool {
	return input.InputStatus == "steering" ||
		input.LinkedRunStatus == "running" ||
		(input.LinkedRunID != "" && input.LinkedRunStatus != "queued")
}

func cancelEmptyQueuedRuns(
	ctx context.Context,
	queries *store.Queries,
	contextKey string,
	runIDs map[string]struct{},
	capturedMsgIDsByRun map[string][]string,
	reason string,
) error {
	if len(runIDs) == 0 {
		return nil
	}
	terminal, err := json.Marshal(map[string]string{
		"type":   "canceled",
		"reason": reason,
	})
	if err != nil {
		return err
	}
	for runID := range runIDs {
		remaining, err := queries.CountAgentLocalRunInputs(ctx, runID)
		if err != nil {
			return err
		}
		if remaining > 0 {
			continue
		}
		changed, err := queries.CancelEmptyQueuedAgentLocalRunSilently(ctx, store.CancelEmptyQueuedAgentLocalRunSilentlyParams{
			Terminal:   terminal,
			RunID:      runID,
			ContextKey: contextKey,
		})
		if err != nil {
			return err
		}
		if changed > 0 {
			contextRow, ctxErr := queries.GetAgentExecutionContext(ctx, contextKey)
			if ctxErr != nil {
				return ctxErr
			}
			var captured []string
			if capturedMsgIDsByRun != nil {
				captured = capturedMsgIDsByRun[runID]
			}
			if _, err := completeRoutineRunsForTerminalLocalRunTx(ctx, queries, contextRow.TenantID, contextRow.ContextKey, runID, "canceled", terminal, captured...); err != nil {
				return err
			}
		}
	}
	return nil
}
