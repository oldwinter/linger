// Package retention deletes working data past its retention period in
// bounded batches. Business content (Messages, Room Events,
// Documents, Wiki, recordings) is never deleted by age.
package retention

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// BatchSize bounds one statement. A rule repeats until a batch comes back short,
// so one hourly run clears a backlog in bounded transactions.
const BatchSize = 1000

// MaxBatchesPerRule caps how many consecutive full batches a single rule may
// execute during one Sweep pass so a high-churn or misbehaving table cannot
// loop indefinitely or starve subsequent retention rules.
const MaxBatchesPerRule = 1000

const defaultBatchTimeout = 30 * time.Second

// Rule removes expired rows or references from Table and reports the number affected.
type Rule struct {
	Table  string
	Delete func(queries *store.Queries, ctx context.Context, limit int32) (int64, error)
}

// Core is the retention table of the features every process runs; an
// optional feature adds its own rules when it registers.
var Core = []Rule{
	{"paired_phones", (*store.Queries).DetachExpiredPhoneSessions},
	{"auth_sessions", (*store.Queries).DeleteExpiredAuthSessions},
	{"document_events", (*store.Queries).DeleteExpiredDocumentEvents},
	{"routine_event_deliveries", (*store.Queries).DeleteExpiredRoutineEventDeliveries},
	{"room_reminders", (*store.Queries).DeleteFinishedOneShotRoutines},
	{"agent_memories", (*store.Queries).DeleteRevokedAgentMemories},
	{"webhook_deliveries", (*store.Queries).DeleteExpiredWebhookDeliveries},
	{"agent_memory_revisions", (*store.Queries).DeleteExpiredAgentMemoryRevisions},
}

// Voice expires voice working data; a recording and everything it owns stay.
var Voice = []Rule{
	{"voice_transcript_segments", (*store.Queries).DeleteExpiredVoiceTranscriptSegments},
	{"voice_sessions", (*store.Queries).DeleteExpiredVoiceSessions},
	{"voice_transcript_uncertainties", (*store.Queries).DeleteSettledVoiceTranscriptUncertainties},
}

// Sweep runs every rule to completion. A failing rule does not stop the
// others; the next hourly run retries it.
func Sweep(ctx context.Context, pool *pgxpool.Pool, rules []Rule) error {
	return sweepWithConfig(ctx, pool, rules, BatchSize, MaxBatchesPerRule, defaultBatchTimeout)
}

func sweepWithConfig(
	ctx context.Context,
	pool *pgxpool.Pool,
	rules []Rule,
	batchSize int32,
	maxBatches int,
	batchTimeout time.Duration,
) error {
	if ctx == nil {
		return errors.New("retention: nil context")
	}
	if batchSize <= 0 {
		return fmt.Errorf("retention: invalid batch size %d", batchSize)
	}
	if maxBatches <= 0 {
		return fmt.Errorf("retention: invalid max batches %d", maxBatches)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	queries := store.New(pool)
	var failures []error
	for _, rule := range rules {
		if err := ctx.Err(); err != nil {
			failures = append(failures, err)
			break
		}
		if rule.Delete == nil {
			failures = append(failures, fmt.Errorf("retention %s: nil delete handler", rule.Table))
			continue
		}
		for batch := 0; batch < maxBatches; batch++ {
			if err := ctx.Err(); err != nil {
				failures = append(failures, err)
				return errors.Join(failures...)
			}
			deleted, err := runRetentionBatch(ctx, queries, rule, batchSize, batchTimeout)
			if err != nil {
				failures = append(failures, fmt.Errorf("retention %s: %w", rule.Table, err))
				if ctx.Err() != nil {
					return errors.Join(failures...)
				}
				break
			}
			if deleted < 0 {
				failures = append(failures, fmt.Errorf("retention %s: negative deleted row count %d", rule.Table, deleted))
				break
			}
			if deleted < int64(batchSize) {
				break
			}
		}
	}
	return errors.Join(failures...)
}

func runRetentionBatch(
	ctx context.Context,
	queries *store.Queries,
	rule Rule,
	batchSize int32,
	batchTimeout time.Duration,
) (deleted int64, err error) {
	batchCtx := ctx
	var cancel context.CancelFunc
	if batchTimeout > 0 {
		batchCtx, cancel = context.WithTimeout(ctx, batchTimeout)
		defer cancel()
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			deleted = 0
			err = fmt.Errorf("panic: %v", recovered)
		}
	}()
	return rule.Delete(queries, batchCtx, batchSize)
}

// Sweeper runs one set of rules over a pool.
type Sweeper struct {
	pool  *pgxpool.Pool
	rules []Rule
}

// NewSweeper builds the Sweeper of rules.
func NewSweeper(pool *pgxpool.Pool, rules []Rule) *Sweeper {
	return &Sweeper{pool: pool, rules: slices.Clone(rules)}
}

// Sweep runs the Sweeper's rules; see Sweep.
func (s *Sweeper) Sweep(ctx context.Context) error {
	if s == nil {
		return errors.New("retention: nil sweeper")
	}
	return Sweep(ctx, s.pool, s.rules)
}
