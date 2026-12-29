package integration_test

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

const testRuntimeEpoch = "agent-epoch-a"

// A newly started Agent Service interrupts the Runs of the previous epoch and
// keeps queued Runs; the previous epoch can no longer write.
func TestAgentServiceEpochInterruptsRunningRunsAndKeepsQueuedRuns(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)
	running, err := env.service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: env.contextKey, Epoch: env.epoch,
		Inputs: []agentruntimestate.RuntimeInput{runtimeInput("epoch-running-input", "trusted_turn", "room:"+testRuntimeInboxRoom, "run")},
	})
	if err != nil {
		t.Fatalf("submit running Run: %v", err)
	}
	if claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, ClaimID: "claim-epoch-running",
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != running.RunID {
		t.Fatalf("claim running Run: result=%+v err=%v", claimed, err)
	}
	queued, err := env.service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: env.contextKey, Epoch: env.epoch,
		Inputs: []agentruntimestate.RuntimeInput{runtimeInput("epoch-queued-input", "trusted_turn", "", "queued")},
	})
	if err != nil {
		t.Fatalf("submit queued Run: %v", err)
	}
	// Non-chat agent_runtime wakes require explicit delivery_mode='steer' under
	// the #664 steer contract, and the Run it becomes keeps its place behind
	// older queued Runs.
	messageSteer := queueRuntimeSteerWakeMessage(t, env, "epoch-message-steer", "1")
	if messageSteer.Status != "steering" {
		t.Fatalf("queue Message steer: %+v", messageSteer)
	}
	var messageSteerIsChat bool
	if err := env.pool.QueryRow(t.Context(), `SELECT agent_runtime_input_is_chat(payload)
		FROM agent_runtime_inputs WHERE context_key=$1 AND input_id=$2`, env.contextKey, messageSteer.InputID).Scan(&messageSteerIsChat); err != nil || messageSteerIsChat {
		t.Fatalf("Message steer agent_runtime_input_is_chat=%v err=%v, want false", messageSteerIsChat, err)
	}
	acceptTrustedSteerGroup(t, env, running.RunID, "epoch-trusted-steer", "accept-epoch-trusted-steer")

	started, err := env.service.StartEpoch(t.Context(), "agent-epoch-b")
	if err != nil {
		t.Fatalf("start the next epoch: %v", err)
	}
	if !slices.Equal(started.InterruptedRunIDs, []string{running.RunID}) || !slices.Contains(started.WaitingContextKeys, env.contextKey) {
		t.Fatalf("epoch start=%+v", started)
	}
	interrupted, err := env.service.GetLocalRun(t.Context(), env.contextKey, running.RunID)
	var terminal struct {
		Type  string `json:"type"`
		Error string `json:"error"`
	}
	if err != nil || interrupted.Status != "failed" || json.Unmarshal(interrupted.Terminal, &terminal) != nil ||
		terminal.Error != "process_interrupted" {
		t.Fatalf("interrupted Run: run=%+v err=%v", interrupted, err)
	}
	stillQueued, err := env.service.GetLocalRun(t.Context(), env.contextKey, queued.RunID)
	if err != nil || stillQueued.Status != "queued" {
		t.Fatalf("queued Run after epoch start: run=%+v err=%v", stillQueued, err)
	}
	if outcome := runtimeSteerOutcome(t, env, "epoch-trusted-steer"); outcome != "uncertain" {
		t.Fatalf("trusted steer outcome=%q, want uncertain", outcome)
	}
	var messageRunID, messageRun string
	if err := env.pool.QueryRow(t.Context(), `SELECT run.run_id, run.status FROM agent_runtime_inputs input
		JOIN agent_local_runs run ON run.run_id=input.local_run_id
		WHERE input.context_key=$1 AND input.input_id=$2 AND input.status='handled'`, env.contextKey, messageSteer.InputID).Scan(&messageRunID, &messageRun); err != nil || messageRun != "queued" || messageRunID == queued.RunID {
		t.Fatalf("Message steer became Run id=%q status=%q err=%v, want distinct queued Run", messageRunID, messageRun, err)
	}

	stale := agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: env.contextKey, Epoch: env.epoch,
		Inputs: []agentruntimestate.RuntimeInput{runtimeInput("epoch-stale-input", "trusted_turn", "", "stale")},
	}
	if _, err := env.service.SubmitTrustedTurn(t.Context(), stale); !errors.Is(err, agentruntimestate.ErrFenced) {
		t.Fatalf("previous epoch write error=%v, want fenced", err)
	}
	stale.Epoch = "agent-epoch-b"
	if _, err := env.service.SubmitTrustedTurn(t.Context(), stale); err != nil {
		t.Fatalf("current epoch write: %v", err)
	}
	reclaimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ContextKey: env.contextKey, Epoch: "agent-epoch-b", ClaimID: "claim-epoch-b",
	})
	if err != nil || reclaimed.Run == nil || reclaimed.Run.RunID != queued.RunID {
		t.Fatalf("claim the kept queued Run: result=%+v err=%v", reclaimed, err)
	}
	queuedMessageRun, err := env.service.GetLocalRun(t.Context(), env.contextKey, messageRunID)
	if err != nil || queuedMessageRun.Status != "queued" {
		t.Fatalf("Message steer Run after claiming older queued Run: run=%+v err=%v, want queued", queuedMessageRun, err)
	}
	repeated, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ContextKey: env.contextKey, Epoch: "agent-epoch-b", ClaimID: "claim-epoch-b",
	})
	if err != nil || repeated.Run == nil || repeated.Run.RunID != queued.RunID || repeated.Run.AttemptCount != reclaimed.Run.AttemptCount {
		t.Fatalf("repeated claim: result=%+v err=%v", repeated, err)
	}
	other, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ContextKey: env.contextKey, Epoch: "agent-epoch-b", ClaimID: "claim-epoch-b-other",
	})
	if err != nil || other.Run != nil {
		t.Fatalf("second claim while a Run is running: result=%+v err=%v", other, err)
	}
}

func startRuntimeEpoch(t *testing.T, service *agentruntimestate.Service, epoch string) {
	t.Helper()
	if _, err := service.StartEpoch(t.Context(), epoch); err != nil {
		t.Fatalf("start Agent Service epoch %s: %v", epoch, err)
	}
}

// queueRuntimeSteerWakeMessage writes a non-chat hidden agent_runtime Message
// with explicit delivery_mode='steer' so it steers an active same-Inbox Run
// under the #664 steer boundary contract without gaining Meta chat priority.
func queueRuntimeSteerWakeMessage(t *testing.T, env runtimeStateTestEnv, messageID, sequence string) queuedRuntimeInboxInput {
	t.Helper()
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,human_waiting,delivery_mode)
		VALUES($1,'tenant_acme',$2,'actor_acme_alice','wake','[{"type":"text","content":"wake"}]'::jsonb,'agent_runtime',false,'steer')`,
		messageID, testRuntimeInboxRoom); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `SELECT queue_agent_inbox_notification($1,$2,'tenant_acme',$3,$4::bigint,true)`,
		env.contextKey, "room:"+testRuntimeInboxRoom, messageID, sequence); err != nil {
		t.Fatalf("queue steer wake %s: %v", messageID, err)
	}
	return queuedRuntimeInbox(t, env.pool, env.contextKey, messageID)
}

func runtimeSteerOutcome(t *testing.T, env runtimeStateTestEnv, inputID string) string {
	t.Helper()
	var outcome *string
	if err := env.pool.QueryRow(t.Context(), `SELECT steer_outcome FROM agent_runtime_inputs WHERE context_key=$1 AND input_id=$2`,
		env.contextKey, inputID).Scan(&outcome); err != nil {
		t.Fatalf("read steer outcome of %s: %v", inputID, err)
	}
	if outcome == nil {
		return ""
	}
	return *outcome
}
