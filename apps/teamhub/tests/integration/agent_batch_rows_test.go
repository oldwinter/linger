package integration_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
)

func TestBatchRowClaimSurvivesRestartAndRevocation(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _ := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	ctx := t.Context()
	const owner, agent = "account_alice", "actor_acme_official"
	newService := func() *agentregistry.Service { return agentregistry.New(env.pool, nil, nil, nil, nil) }
	service := newService()
	revision, err := service.BatchRevision(ctx, owner, acmeTenant, agent)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.BatchRevision(ctx, "account_bob", acmeTenant, agent); err == nil {
		t.Fatal("non-Sponsor read a table")
	}
	claim := func(rev int64, key string) error {
		instructions, err := newService().ClaimBatchRow(ctx, owner, acmeTenant, agent, key, rev, "local", "sample")
		if err == nil && !strings.Contains(instructions, "@official") {
			return errors.New("missing Agent identity")
		}
		return err
	}
	const attempt = "41e48758-dd89-42a9-ba1b-0879854cbcc6.1.1"
	if err := claim(revision+1, attempt); !errors.Is(err, agentregistry.ErrAgentConfigurationConflict) {
		t.Fatalf("stale configuration: %v", err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- claim(revision, attempt) }()
	}
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil || !errors.Is(second, idempotency.ErrConflict) {
		t.Fatalf("expected one winner, got %v and %v", first, second)
	}
	if err := claim(revision, attempt); !errors.Is(err, idempotency.ErrConflict) {
		t.Fatalf("replay after restart: %v", err)
	}
	var count, size int
	if err := env.pool.QueryRow(ctx, `SELECT count(*),coalesce(sum(octet_length(response_body)),0) FROM command_replays WHERE operation='claim_batch_row'`).Scan(&count, &size); err != nil || count != 1 || size != 0 {
		t.Fatalf("claim rows=%d payload=%d err=%v", count, size, err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_registrations SET status='revoked' WHERE actor_id=$1`, agent); err != nil {
		t.Fatal(err)
	}
	if err := claim(revision, "41e48758-dd89-42a9-ba1b-0879854cbcc6.2.1"); !errors.Is(err, agentregistry.ErrHelperNotFound) {
		t.Fatalf("revoked Agent claim: %v", err)
	}
}
