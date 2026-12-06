package agentcredential

import (
	"context"
	"time"
)

const cleanupBatchSize = 100

// DeleteExpired removes unused credentials that can no longer authenticate in
// bounded batches: expired or revoked ones, those of a placement the Agent left
// and those of a deleted Agent. Credentials that
// explain retained business receipts remain as audit evidence, never as valid
// authentication. SKIP LOCKED avoids disturbing in-flight business transactions.
func (s *Service) DeleteExpired(ctx context.Context) (int64, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	cutoff, hasCustomClock := s.customClockNow(ctx)
	runTokenCutoff := cutoff
	if !hasCustomClock {
		runTokenCutoff = time.Now().UTC()
	}

	var total int64
	drain := func(step func(context.Context) (int64, error)) error {
		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			deleted, err := step(ctx)
			total += deleted
			if err != nil {
				return err
			}
			if deleted < cleanupBatchSize {
				return nil
			}
		}
	}

	// Drain expired access credentials via agent_access_credentials_expires_idx,
	// then orphaned/moved placement credentials via a single Hash Anti Join.
	if err := drain(func(ctx context.Context) (int64, error) {
		if hasCustomClock {
			return s.deleteExpiredAccessCredentialsAtBatch(ctx, cutoff)
		}
		return s.deleteExpiredAccessCredentialsNowBatch(ctx)
	}); err != nil {
		return total, err
	}
	if err := drain(s.deleteOrphanedAccessCredentialsBatch); err != nil {
		return total, err
	}

	// Drain expired Run Tokens via agent_run_tokens_expires_idx using a
	// parameterized cutoff timestamp, then revoked Run Tokens in issued_at order
	// via agent_run_tokens_revoked_issued_idx.
	if err := drain(func(ctx context.Context) (int64, error) {
		return s.deleteExpiredRunTokensBatch(ctx, runTokenCutoff)
	}); err != nil {
		return total, err
	}
	if err := drain(s.deleteRevokedRunTokensBatch); err != nil {
		return total, err
	}
	return total, nil
}

func (s *Service) deleteExpiredRunTokensBatch(ctx context.Context, now time.Time) (int64, error) {
	result, err := s.pool.Exec(ctx, `DELETE FROM agent_run_tokens WHERE jti IN (
 SELECT rt.jti FROM agent_run_tokens rt
 WHERE rt.expires_at <= $1
   AND NOT EXISTS(SELECT 1 FROM command_replays receipt WHERE receipt.credential_id = rt.jti)
 ORDER BY rt.issued_at LIMIT 100 FOR UPDATE OF rt SKIP LOCKED
 )`, now.UTC())
	if err != nil {
		return 0, err
	}
	return result.RowsAffected(), nil
}

func (s *Service) deleteRevokedRunTokensBatch(ctx context.Context) (int64, error) {
	result, err := s.pool.Exec(ctx, `DELETE FROM agent_run_tokens WHERE jti IN (
 SELECT rt.jti FROM agent_run_tokens rt
 WHERE rt.revoked_at IS NOT NULL
   AND NOT EXISTS(SELECT 1 FROM command_replays receipt WHERE receipt.credential_id = rt.jti)
 ORDER BY rt.issued_at LIMIT 100 FOR UPDATE OF rt SKIP LOCKED
 )`)
	if err != nil {
		return 0, err
	}
	return result.RowsAffected(), nil
}

func (s *Service) deleteExpiredAccessCredentialsNowBatch(ctx context.Context) (int64, error) {
	result, err := s.pool.Exec(ctx, `DELETE FROM agent_access_credentials WHERE id IN (
 SELECT credential.id FROM agent_access_credentials credential
 WHERE credential.expires_at <= now()
   AND NOT EXISTS(SELECT 1 FROM command_replays receipt WHERE receipt.credential_id = credential.id)
 ORDER BY credential.created_at LIMIT 100 FOR UPDATE OF credential SKIP LOCKED
 )`)
	if err != nil {
		return 0, err
	}
	return result.RowsAffected(), nil
}

func (s *Service) deleteExpiredAccessCredentialsAtBatch(ctx context.Context, now time.Time) (int64, error) {
	result, err := s.pool.Exec(ctx, `DELETE FROM agent_access_credentials WHERE id IN (
 SELECT credential.id FROM agent_access_credentials credential
 WHERE credential.expires_at <= $1
   AND NOT EXISTS(SELECT 1 FROM command_replays receipt WHERE receipt.credential_id = credential.id)
 ORDER BY credential.created_at LIMIT 100 FOR UPDATE OF credential SKIP LOCKED
 )`, now.UTC())
	if err != nil {
		return 0, err
	}
	return result.RowsAffected(), nil
}

func (s *Service) deleteOrphanedAccessCredentialsBatch(ctx context.Context) (int64, error) {
	result, err := s.pool.Exec(ctx, `DELETE FROM agent_access_credentials WHERE id IN (
 SELECT credential.id FROM agent_access_credentials credential
 WHERE NOT EXISTS(SELECT 1 FROM agent_registrations registration
   WHERE registration.actor_id = credential.agent_actor_id
     AND registration.tenant_id = credential.tenant_id
     AND registration.agent_management_id = credential.agent_management_id
     AND registration.status = 'active'
     AND (credential.assignment_revision IS NULL OR credential.assignment_revision = registration.assignment_revision))
   AND NOT EXISTS(SELECT 1 FROM command_replays receipt WHERE receipt.credential_id = credential.id)
 ORDER BY credential.created_at LIMIT 100 FOR UPDATE OF credential SKIP LOCKED
 )`)
	if err != nil {
		return 0, err
	}
	return result.RowsAffected(), nil
}
