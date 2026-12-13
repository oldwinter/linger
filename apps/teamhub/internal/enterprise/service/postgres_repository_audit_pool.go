package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// AppendAuditEvent serializes SHA-256 hash-chain insertion for tenantID using
// pg_advisory_xact_lock(hashtextextended('enterprise-audit|' || tenant_id, 0)).
func (r *PostgresRepository) AppendAuditEvent(ctx context.Context, in AppendAuditInput) (AuditEventRecord, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return AuditEventRecord{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	rec, err := appendAuditEventTx(ctx, q, in)
	if err != nil {
		return AuditEventRecord{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return AuditEventRecord{}, err
	}
	return rec, nil
}

func appendAuditEventTx(ctx context.Context, q *store.Queries, in AppendAuditInput) (AuditEventRecord, error) {
	if err := q.AcquireAdvisoryTransactionLock(ctx, auditLockKey(in.TenantID)); err != nil {
		return AuditEventRecord{}, mapPGError(err)
	}

	var (
		nextSeq  int64 = 1
		prevHash       = license.GenesisEventHash
	)
	latest, err := q.GetLatestEnterpriseAuditEvent(ctx, in.OrgID)
	if err == nil {
		nextSeq = latest.ChainSeq + 1
		prevHash = latest.EventHash
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return AuditEventRecord{}, mapPGError(err)
	}

	occurredAt := in.OccurredAt.UTC().Truncate(time.Microsecond)
	if occurredAt.IsZero() {
		occurredAt = time.Now().UTC().Truncate(time.Microsecond)
	}
	eventID := idgen.New("audit")
	severity := in.Severity
	if severity == "" {
		severity = "info"
	}
	metaRaw := MarshalJSONObject(in.Metadata)

	hashInput := license.AuditEventRecord{
		ID:             eventID,
		OrgID:          in.OrgID,
		TenantID:       in.TenantID,
		ChainSeq:       nextSeq,
		OccurredAt:     occurredAt,
		Category:       in.Category,
		Action:         in.Action,
		Outcome:        in.Outcome,
		Severity:       severity,
		ActorAccountID: in.Actor.AccountID,
		ActorActorID:   in.Actor.ActorID,
		ActorEmail:     in.Actor.Email,
		ActorRole:      in.Actor.Role,
		TargetType:     in.TargetType,
		TargetID:       in.TargetID,
		RequestID:      in.Actor.RequestID,
		ClientIP:       in.Actor.ClientIP,
		UserAgent:      in.Actor.UserAgent,
		Metadata:       json.RawMessage(metaRaw),
		PrevHash:       prevHash,
	}
	eventHash, err := license.ComputeAuditEventHash(hashInput)
	if err != nil {
		return AuditEventRecord{}, err
	}

	row, err := q.AppendEnterpriseAuditEvent(ctx, store.AppendEnterpriseAuditEventParams{
		ID:             eventID,
		OrgID:          in.OrgID,
		TenantID:       in.TenantID,
		ChainSeq:       nextSeq,
		OccurredAt:     toPGTimestamptz(occurredAt),
		Category:       in.Category,
		Action:         in.Action,
		Outcome:        in.Outcome,
		Severity:       severity,
		ActorAccountID: toPGText(in.Actor.AccountID),
		ActorActorID:   toPGText(in.Actor.ActorID),
		ActorEmail:     in.Actor.Email,
		ActorRole:      in.Actor.Role,
		TargetType:     in.TargetType,
		TargetID:       in.TargetID,
		RequestID:      in.Actor.RequestID,
		ClientIp:       in.Actor.ClientIP,
		UserAgent:      in.Actor.UserAgent,
		MetadataJson:   metaRaw,
		PrevHash:       prevHash,
		EventHash:      eventHash,
	})
	if err != nil {
		return AuditEventRecord{}, mapPGError(err)
	}
	return auditEventFromStore(row), nil
}

// ListAuditEvents lists audit events in reverse chain_seq order.
func (r *PostgresRepository) ListAuditEvents(ctx context.Context, orgID string, filter AuditListFilter) ([]AuditEventRecord, error) {
	rows, err := r.queries.ListEnterpriseAuditEvents(ctx, store.ListEnterpriseAuditEventsParams{
		OrgID:                orgID,
		CategoryFilter:       filter.Category,
		ActionFilter:         filter.Action,
		OutcomeFilter:        filter.Outcome,
		ActorAccountIDFilter: filter.ActorAccountID,
		BeforeSeq:            filter.BeforeSeq,
		PageLimit:            int32(filter.Limit),
	})
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]AuditEventRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, auditEventFromStore(row))
	}
	return out, nil
}

// ListAuditEventsRange lists contiguous audit events in ascending chain_seq order.
func (r *PostgresRepository) ListAuditEventsRange(ctx context.Context, orgID string, fromSeq, toSeq int64, maxRows int) ([]AuditEventRecord, error) {
	rows, err := r.queries.ListEnterpriseAuditEventsRange(ctx, store.ListEnterpriseAuditEventsRangeParams{
		OrgID:   orgID,
		FromSeq: fromSeq,
		ToSeq:   toSeq,
		MaxRows: int32(maxRows),
	})
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]AuditEventRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, auditEventFromStore(row))
	}
	return out, nil
}

// CountAuditEvents returns the total number of audit events recorded for orgID.
func (r *PostgresRepository) CountAuditEvents(ctx context.Context, orgID string) (int64, error) {
	count, err := r.queries.CountEnterpriseAuditEvents(ctx, orgID)
	return count, mapPGError(err)
}

// AggregateAgentUsage aggregates local and cloud token counts from agent_usage_buckets.
func (r *PostgresRepository) AggregateAgentUsage(ctx context.Context, tenantID string, from, to time.Time) (AgentUsageTotals, error) {
	var totals AgentUsageTotals
	err := r.pool.QueryRow(ctx, `
		SELECT COALESCE(SUM(local_tokens), 0)::bigint,
		       COALESCE(SUM(cloud_tokens), 0)::bigint
		FROM agent_usage_buckets
		WHERE tenant_id = $1
		  AND ($2::date IS NULL OR bucket_day >= $2::date)
		  AND ($3::date IS NULL OR bucket_day <= $3::date)`,
		tenantID, toPGDate(from), toPGDate(to),
	).Scan(&totals.LocalTokens, &totals.CloudTokens)
	if err != nil {
		return AgentUsageTotals{}, mapPGError(err)
	}
	return totals, nil
}

// AggregateInferenceUsage aggregates shared inference pool tokens from enterprise_inference_usage_daily.
func (r *PostgresRepository) AggregateInferenceUsage(ctx context.Context, orgID string, from, to time.Time) (InferenceUsageTotals, error) {
	var totals InferenceUsageTotals
	err := r.pool.QueryRow(ctx, `
		SELECT COALESCE(SUM(request_count), 0)::bigint,
		       COALESCE(SUM(error_count), 0)::bigint,
		       COALESCE(SUM(prompt_tokens), 0)::bigint,
		       COALESCE(SUM(completion_tokens), 0)::bigint,
		       COALESCE(SUM(total_tokens), 0)::bigint
		FROM enterprise_inference_usage_daily
		WHERE org_id = $1
		  AND ($2::date IS NULL OR usage_date >= $2::date)
		  AND ($3::date IS NULL OR usage_date <= $3::date)`,
		orgID, toPGDate(from), toPGDate(to),
	).Scan(&totals.RequestCount, &totals.ErrorCount, &totals.PromptTokens, &totals.CompletionTokens, &totals.TotalTokens)
	if err != nil {
		return InferenceUsageTotals{}, mapPGError(err)
	}
	return totals, nil
}

// ListInferenceNodes returns all registered inference pool nodes for orgID.
func (r *PostgresRepository) ListInferenceNodes(ctx context.Context, orgID string) ([]InferenceNode, error) {
	rows, err := r.queries.ListEnterpriseInferenceNodes(ctx, orgID)
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]InferenceNode, 0, len(rows))
	for _, row := range rows {
		out = append(out, inferenceNodeFromStore(row))
	}
	return out, nil
}

// ListActiveInferenceNodes returns active, non-unhealthy nodes for orgID.
func (r *PostgresRepository) ListActiveInferenceNodes(ctx context.Context, orgID string) ([]InferenceNode, error) {
	rows, err := r.queries.ListActiveEnterpriseInferenceNodes(ctx, orgID)
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]InferenceNode, 0, len(rows))
	for _, row := range rows {
		out = append(out, inferenceNodeFromStore(row))
	}
	return out, nil
}

// GetInferenceNode loads a single inference node.
func (r *PostgresRepository) GetInferenceNode(ctx context.Context, orgID, nodeID string) (InferenceNode, error) {
	row, err := r.queries.GetEnterpriseInferenceNode(ctx, store.GetEnterpriseInferenceNodeParams{
		OrgID: orgID,
		ID:    nodeID,
	})
	if err != nil {
		return InferenceNode{}, mapPGError(err)
	}
	return inferenceNodeFromStore(row), nil
}

// CreateInferenceNode inserts a new inference node.
func (r *PostgresRepository) CreateInferenceNode(ctx context.Context, node InferenceNode) (InferenceNode, error) {
	row, err := r.queries.CreateEnterpriseInferenceNode(ctx, store.CreateEnterpriseInferenceNodeParams{
		ID:                 node.ID,
		OrgID:              node.OrgID,
		TenantID:           node.TenantID,
		Name:               node.Name,
		EndpointUrl:        node.EndpointURL,
		ProviderKind:       node.ProviderKind,
		ApiKeyEncrypted:    node.APIKeyEncrypted,
		Models:             nonNilStrings(node.Models),
		Weight:             int32(node.Weight),
		MaxConcurrency:     int32(node.MaxConcurrency),
		Status:             node.Status,
		HardwareInfoJson:   MarshalJSONObject(node.HardwareInfo),
		CreatedByAccountID: toPGText(node.CreatedByAccount),
	})
	if err != nil {
		return InferenceNode{}, mapPGError(err)
	}
	return inferenceNodeFromStore(row), nil
}

// UpdateInferenceNode updates an existing inference node.
func (r *PostgresRepository) UpdateInferenceNode(ctx context.Context, node InferenceNode) (InferenceNode, error) {
	row, err := r.queries.UpdateEnterpriseInferenceNode(ctx, store.UpdateEnterpriseInferenceNodeParams{
		OrgID:            node.OrgID,
		ID:               node.ID,
		Name:             node.Name,
		EndpointUrl:      node.EndpointURL,
		ProviderKind:     node.ProviderKind,
		ApiKeyEncrypted:  node.APIKeyEncrypted,
		Models:           nonNilStrings(node.Models),
		Weight:           int32(node.Weight),
		MaxConcurrency:   int32(node.MaxConcurrency),
		Status:           node.Status,
		HardwareInfoJson: MarshalJSONObject(node.HardwareInfo),
	})
	if err != nil {
		return InferenceNode{}, mapPGError(err)
	}
	return inferenceNodeFromStore(row), nil
}

// UpdateInferenceNodeHealth updates node health status and probe latency.
func (r *PostgresRepository) UpdateInferenceNodeHealth(ctx context.Context, orgID, nodeID, healthStatus string, latencyMs *int, lastErr string) error {
	_, err := r.queries.UpdateEnterpriseInferenceNodeHealth(ctx, store.UpdateEnterpriseInferenceNodeHealthParams{
		OrgID:         orgID,
		ID:            nodeID,
		HealthStatus:  healthStatus,
		LastLatencyMs: toPGInt4Ptr(latencyMs),
		LastError:     lastErr,
	})
	return mapPGError(err)
}

// DeleteInferenceNode removes a node from orgID.
func (r *PostgresRepository) DeleteInferenceNode(ctx context.Context, orgID, nodeID string) (bool, error) {
	affected, err := r.queries.DeleteEnterpriseInferenceNode(ctx, store.DeleteEnterpriseInferenceNodeParams{
		OrgID: orgID,
		ID:    nodeID,
	})
	return affected > 0, mapPGError(err)
}

// CountInferenceNodes returns the registered node count for orgID.
func (r *PostgresRepository) CountInferenceNodes(ctx context.Context, orgID string) (int, error) {
	count, err := r.queries.CountEnterpriseInferenceNodes(ctx, orgID)
	return int(count), mapPGError(err)
}

// ListInferenceQuotas returns all inference quota rules for orgID.
func (r *PostgresRepository) ListInferenceQuotas(ctx context.Context, orgID string) ([]InferenceQuota, error) {
	rows, err := r.queries.ListEnterpriseInferenceQuotas(ctx, orgID)
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]InferenceQuota, 0, len(rows))
	for _, row := range rows {
		out = append(out, inferenceQuotaFromStore(row))
	}
	return out, nil
}

// UpsertInferenceQuota creates or updates a quota rule.
func (r *PostgresRepository) UpsertInferenceQuota(ctx context.Context, quota InferenceQuota) (InferenceQuota, error) {
	row, err := r.queries.UpsertEnterpriseInferenceQuota(ctx, store.UpsertEnterpriseInferenceQuotaParams{
		ID:                    quota.ID,
		OrgID:                 quota.OrgID,
		TenantID:              quota.TenantID,
		ScopeType:             quota.ScopeType,
		ScopeID:               quota.ScopeID,
		DailyTokenLimit:       quota.DailyTokenLimit,
		MonthlyTokenLimit:     quota.MonthlyTokenLimit,
		DailyRequestLimit:     int32(quota.DailyRequestLimit),
		MaxConcurrentRequests: int32(quota.MaxConcurrentRequests),
		AllowedModels:         nonNilStrings(quota.AllowedModels),
		Enabled:               quota.Enabled,
		UpdatedByAccountID:    toPGText(quota.UpdatedByAccountID),
	})
	if err != nil {
		return InferenceQuota{}, mapPGError(err)
	}
	return inferenceQuotaFromStore(row), nil
}

// DeleteInferenceQuota deletes a quota rule by ID.
func (r *PostgresRepository) DeleteInferenceQuota(ctx context.Context, orgID, quotaID string) (bool, error) {
	affected, err := r.queries.DeleteEnterpriseInferenceQuota(ctx, store.DeleteEnterpriseInferenceQuotaParams{
		OrgID: orgID,
		ID:    quotaID,
	})
	return affected > 0, mapPGError(err)
}

// CreateInferenceToken stores a hashed inference pool bearer token.
func (r *PostgresRepository) CreateInferenceToken(ctx context.Context, tok InferenceToken, tokenHash []byte) (InferenceToken, error) {
	row, err := r.queries.CreateEnterpriseInferenceToken(ctx, store.CreateEnterpriseInferenceTokenParams{
		ID:                 tok.ID,
		OrgID:              tok.OrgID,
		TenantID:           tok.TenantID,
		AccountID:          tok.AccountID,
		Label:              tok.Label,
		TokenPrefix:        tok.TokenPrefix,
		TokenHash:          tokenHash,
		AllowedModels:      nonNilStrings(tok.AllowedModels),
		ExpiresAt:          toPGTimestamptzPtr(tok.ExpiresAt),
		CreatedByAccountID: tok.CreatedByAccountID,
	})
	if err != nil {
		return InferenceToken{}, mapPGError(err)
	}
	return inferenceTokenFromFields(
		row.ID, row.OrgID, row.TenantID, row.AccountID, row.Label, row.TokenPrefix,
		row.AllowedModels, row.ExpiresAt, row.LastUsedAt, row.RevokedAt,
		row.RevokedByAccountID, row.RevokedReason, row.CreatedByAccountID, row.CreatedAt,
	), nil
}

// GetInferenceTokenByHash loads an active, unexpired inference token by SHA-256 hash.
func (r *PostgresRepository) GetInferenceTokenByHash(ctx context.Context, tokenHash []byte) (InferenceToken, error) {
	row, err := r.queries.GetEnterpriseInferenceTokenByHash(ctx, tokenHash)
	if err != nil {
		return InferenceToken{}, mapPGError(err)
	}
	return inferenceTokenFromFields(
		row.ID, row.OrgID, row.TenantID, row.AccountID, row.Label, row.TokenPrefix,
		row.AllowedModels, row.ExpiresAt, row.LastUsedAt, row.RevokedAt,
		row.RevokedByAccountID, row.RevokedReason, row.CreatedByAccountID, row.CreatedAt,
	), nil
}

// GetInferenceTokenByID loads an inference token by orgID and tokenID.
func (r *PostgresRepository) GetInferenceTokenByID(ctx context.Context, orgID, tokenID string) (InferenceToken, error) {
	row, err := r.queries.GetEnterpriseInferenceTokenByID(ctx, store.GetEnterpriseInferenceTokenByIDParams{
		OrgID: orgID,
		ID:    tokenID,
	})
	if err != nil {
		return InferenceToken{}, mapPGError(err)
	}
	return inferenceTokenFromFields(
		row.ID, row.OrgID, row.TenantID, row.AccountID, row.Label, row.TokenPrefix,
		row.AllowedModels, row.ExpiresAt, row.LastUsedAt, row.RevokedAt,
		row.RevokedByAccountID, row.RevokedReason, row.CreatedByAccountID, row.CreatedAt,
	), nil
}

// ListInferenceTokens lists inference tokens for orgID with optional account filter.
func (r *PostgresRepository) ListInferenceTokens(ctx context.Context, orgID, accountIDFilter string) ([]InferenceToken, error) {
	rows, err := r.queries.ListEnterpriseInferenceTokens(ctx, store.ListEnterpriseInferenceTokensParams{
		OrgID:           orgID,
		AccountIDFilter: accountIDFilter,
	})
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]InferenceToken, 0, len(rows))
	for _, row := range rows {
		out = append(out, inferenceTokenFromFields(
			row.ID, row.OrgID, row.TenantID, row.AccountID, row.Label, row.TokenPrefix,
			row.AllowedModels, row.ExpiresAt, row.LastUsedAt, row.RevokedAt,
			row.RevokedByAccountID, row.RevokedReason, row.CreatedByAccountID, row.CreatedAt,
		))
	}
	return out, nil
}

// TouchInferenceTokenUsed updates last_used_at for tokenID.
func (r *PostgresRepository) TouchInferenceTokenUsed(ctx context.Context, tokenID string) error {
	return mapPGError(r.queries.TouchEnterpriseInferenceTokenUsed(ctx, tokenID))
}

// RevokeInferenceToken marks an inference token revoked.
func (r *PostgresRepository) RevokeInferenceToken(ctx context.Context, orgID, tokenID, revokedByAccountID, reason string) (bool, error) {
	affected, err := r.queries.RevokeEnterpriseInferenceToken(ctx, store.RevokeEnterpriseInferenceTokenParams{
		OrgID:              orgID,
		ID:                 tokenID,
		RevokedByAccountID: toPGText(revokedByAccountID),
		RevokedReason:      toPGText(reason),
	})
	return affected > 0, mapPGError(err)
}

// AddInferenceUsageDaily increments daily inference usage counters.
func (r *PostgresRepository) AddInferenceUsageDaily(ctx context.Context, rec InferenceUsageDaily) (InferenceUsageDaily, error) {
	row, err := r.queries.AddEnterpriseInferenceUsageDaily(ctx, store.AddEnterpriseInferenceUsageDailyParams{
		OrgID:            rec.OrgID,
		TenantID:         rec.TenantID,
		UsageDate:        toPGDate(rec.UsageDate),
		AccountID:        rec.AccountID,
		NodeID:           rec.NodeID,
		Model:            rec.Model,
		RequestCount:     rec.RequestCount,
		ErrorCount:       rec.ErrorCount,
		PromptTokens:     rec.PromptTokens,
		CompletionTokens: rec.CompletionTokens,
		TotalTokens:      rec.TotalTokens,
		TotalLatencyMs:   rec.TotalLatencyMs,
	})
	if err != nil {
		return InferenceUsageDaily{}, mapPGError(err)
	}
	return inferenceUsageFromStore(row), nil
}

// GetInferenceUsageDailyForAccount returns one account's totals for a UTC day.
func (r *PostgresRepository) GetInferenceUsageDailyForAccount(ctx context.Context, orgID, accountID string, day time.Time) (InferenceUsageTotals, error) {
	row, err := r.queries.GetEnterpriseInferenceUsageDailyForAccount(ctx, store.GetEnterpriseInferenceUsageDailyForAccountParams{
		OrgID:     orgID,
		AccountID: accountID,
		UsageDate: toPGDate(day),
	})
	if err != nil {
		return InferenceUsageTotals{}, mapPGError(err)
	}
	return InferenceUsageTotals{
		RequestCount:     row.RequestCount,
		ErrorCount:       row.ErrorCount,
		PromptTokens:     row.PromptTokens,
		CompletionTokens: row.CompletionTokens,
		TotalTokens:      row.TotalTokens,
	}, nil
}

// GetInferenceUsageRangeForAccount returns one account's totals across a UTC date range.
func (r *PostgresRepository) GetInferenceUsageRangeForAccount(ctx context.Context, orgID, accountID string, from, to time.Time) (InferenceUsageTotals, error) {
	row, err := r.queries.GetEnterpriseInferenceUsageRangeForAccount(ctx, store.GetEnterpriseInferenceUsageRangeForAccountParams{
		OrgID:       orgID,
		AccountID:   accountID,
		UsageDate:   toPGDate(from),
		UsageDate_2: toPGDate(to),
	})
	if err != nil {
		return InferenceUsageTotals{}, mapPGError(err)
	}
	return InferenceUsageTotals{
		RequestCount:     row.RequestCount,
		ErrorCount:       row.ErrorCount,
		PromptTokens:     row.PromptTokens,
		CompletionTokens: row.CompletionTokens,
		TotalTokens:      row.TotalTokens,
	}, nil
}

// ListInferenceUsageDaily queries daily inference usage aggregates with filters.
func (r *PostgresRepository) ListInferenceUsageDaily(ctx context.Context, orgID string, from, to time.Time, accountID, nodeID, model string, limit int) ([]InferenceUsageDaily, error) {
	rows, err := r.queries.ListEnterpriseInferenceUsageDaily(ctx, store.ListEnterpriseInferenceUsageDailyParams{
		OrgID:           orgID,
		FromDate:        toPGDate(from),
		ToDate:          toPGDate(to),
		AccountIDFilter: accountID,
		NodeIDFilter:    nodeID,
		ModelFilter:     model,
		PageLimit:       int32(limit),
	})
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]InferenceUsageDaily, 0, len(rows))
	for _, row := range rows {
		out = append(out, inferenceUsageFromStore(row))
	}
	return out, nil
}

func ensureEnterpriseAccountAndActorTx(ctx context.Context, tx pgx.Tx, tenantID, rawEmail, displayName, passwordHash string) (accountID, actorID string, err error) {
	email := normalizeEmail(rawEmail)
	if email == "" {
		return "", "", fmt.Errorf("%w: email is required", ErrInvalidInput)
	}
	now := time.Now().UTC()
	err = tx.QueryRow(ctx, `SELECT id FROM accounts WHERE lower(email) = lower($1)`, email).Scan(&accountID)
	if errors.Is(err, pgx.ErrNoRows) {
		accountID = idgen.New("account")
		if _, insErr := tx.Exec(ctx, `INSERT INTO accounts(id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)`,
			accountID, email, passwordHash, now); insErr != nil {
			return "", "", mapPGError(insErr)
		}
	} else if err != nil {
		return "", "", mapPGError(err)
	}

	err = tx.QueryRow(ctx, `SELECT id FROM actors WHERE tenant_id = $1 AND account_id = $2 AND kind = 'human' LIMIT 1`, tenantID, accountID).Scan(&actorID)
	if errors.Is(err, pgx.ErrNoRows) {
		actorID = idgen.New("actor")
		name := strings.TrimSpace(displayName)
		if name == "" {
			if at := strings.IndexByte(email, '@'); at > 0 {
				name = email[:at]
			} else {
				name = email
			}
		}
		if len([]rune(name)) > 80 {
			name = string([]rune(name)[:80])
		}
		if _, insErr := tx.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id, created_at) VALUES ($1, $2, 'human', $3, $4, $5)`,
			actorID, tenantID, name, accountID, now); insErr != nil {
			return "", "", mapPGError(insErr)
		}
	} else if err != nil {
		return "", "", mapPGError(err)
	}
	return accountID, actorID, nil
}

func scanJoinedMember(row pgx.Row) (Member, error) {
	var (
		id, orgID, tenantID, accountID, email, role, status, dept, offReason string
		actorID, ssoProviderID, ssoSubject, invitedBy, offBy                 pgtype.Text
		seatOccupied                                                         bool
		joinedAt, offAt, createdAt, updatedAt                                pgtype.Timestamptz
	)
	if err := row.Scan(
		&id, &orgID, &tenantID, &accountID, &actorID, &email,
		&role, &status, &seatOccupied, &ssoProviderID, &ssoSubject,
		&dept, &invitedBy, &joinedAt, &offAt,
		&offBy, &offReason, &createdAt, &updatedAt,
	); err != nil {
		return Member{}, mapPGError(err)
	}
	return memberFromJoinRow(
		id, orgID, tenantID, accountID, actorID, email,
		role, status, seatOccupied, ssoProviderID, ssoSubject,
		dept, invitedBy, joinedAt, offAt, offBy, offReason, createdAt, updatedAt,
	), nil
}

func orgFromStore(row store.EnterpriseOrganization) Organization {
	return Organization{
		ID:                    row.ID,
		TenantID:              row.TenantID,
		Slug:                  row.Slug,
		DisplayName:           row.DisplayName,
		DeploymentFingerprint: row.DeploymentFingerprint,
		Status:                row.Status,
		CreatedAt:             row.CreatedAt.Time.UTC(),
		UpdatedAt:             row.UpdatedAt.Time.UTC(),
	}
}

func memberFromJoinRow(
	id, orgID, tenantID, accountID string,
	actorID pgtype.Text,
	email, role, status string,
	seatOccupied bool,
	ssoProviderID, ssoSubject pgtype.Text,
	department string,
	invitedBy pgtype.Text,
	joinedAt, offboardedAt pgtype.Timestamptz,
	offboardedBy pgtype.Text,
	offboardReason string,
	createdAt, updatedAt pgtype.Timestamptz,
) Member {
	return Member{
		ID:                    id,
		OrgID:                 orgID,
		TenantID:              tenantID,
		AccountID:             accountID,
		ActorID:               actorID.String,
		Email:                 email,
		Role:                  role,
		Status:                status,
		SeatOccupied:          seatOccupied,
		SSOProviderID:         ssoProviderID.String,
		SSOSubject:            ssoSubject.String,
		Department:            department,
		InvitedByAccountID:    invitedBy.String,
		JoinedAt:              fromPGTimestamptzPtr(joinedAt),
		OffboardedAt:          fromPGTimestamptzPtr(offboardedAt),
		OffboardedByAccountID: offboardedBy.String,
		OffboardReason:        offboardReason,
		CreatedAt:             createdAt.Time.UTC(),
		UpdatedAt:             updatedAt.Time.UTC(),
	}
}

func invitationFromFields(
	id, orgID, tenantID, email, role, status, invitedBy string,
	acceptedBy pgtype.Text,
	expiresAt, acceptedAt, revokedAt, createdAt pgtype.Timestamptz,
) Invitation {
	return Invitation{
		ID:                  id,
		OrgID:               orgID,
		TenantID:            tenantID,
		Email:               email,
		Role:                role,
		Status:              status,
		InvitedByAccountID:  invitedBy,
		AcceptedByAccountID: acceptedBy.String,
		ExpiresAt:           expiresAt.Time.UTC(),
		AcceptedAt:          fromPGTimestamptzPtr(acceptedAt),
		RevokedAt:           fromPGTimestamptzPtr(revokedAt),
		CreatedAt:           createdAt.Time.UTC(),
	}
}

func licenseRecordFromStore(row store.EnterpriseLicense) LicenseRecord {
	var modules license.Modules
	_ = json.Unmarshal(row.ModulesJson, &modules)
	return LicenseRecord{
		ID:                    row.ID,
		OrgID:                 row.OrgID,
		LicenseID:             row.LicenseID,
		EnvelopeVersion:       row.EnvelopeVersion,
		KeyID:                 row.KeyID,
		CustomerName:          row.CustomerName,
		CustomerOrgID:         row.CustomerOrgID,
		Edition:               row.Edition,
		SeatCap:               int(row.SeatCap),
		MaxInferenceNodes:     int(row.MaxInferenceNodes),
		IssuedAt:              row.IssuedAt.Time.UTC(),
		NotBefore:             row.NotBefore.Time.UTC(),
		ExpiresAt:             row.ExpiresAt.Time.UTC(),
		GracePeriodDays:       int(row.GracePeriodDays),
		Modules:               modules,
		DeploymentFingerprint: row.DeploymentFingerprint,
		EnvelopeJSON:          row.EnvelopeJson,
		PayloadSHA256:         row.PayloadSha256,
		InstalledByAccountID:  row.InstalledByAccountID.String,
		InstalledAt:           row.InstalledAt.Time.UTC(),
		RevokedAt:             fromPGTimestamptzPtr(row.RevokedAt),
	}
}

func licenseStateFromStore(row store.EnterpriseLicenseState) LicenseState {
	var modules license.Modules
	_ = json.Unmarshal(row.EffectiveModulesJson, &modules)
	return LicenseState{
		OrgID:                      row.OrgID,
		ActiveLicenseID:            row.ActiveLicenseID.String,
		Status:                     row.Status,
		EffectiveEdition:           row.EffectiveEdition,
		EffectiveSeatCap:           int(row.EffectiveSeatCap),
		EffectiveMaxInferenceNodes: int(row.EffectiveMaxInferenceNodes),
		EffectiveModules:           modules,
		HighWaterMarkAt:            row.HighWaterMarkAt.Time.UTC(),
		ClockRollbackDetectedAt:    fromPGTimestamptzPtr(row.ClockRollbackDetectedAt),
		ClockRollbackSeconds:       row.ClockRollbackSeconds,
		LastEvaluatedAt:            row.LastEvaluatedAt.Time.UTC(),
		UpdatedAt:                  row.UpdatedAt.Time.UTC(),
	}
}

func ssoProviderFromStore(row store.EnterpriseSsoProvider) SSOProvider {
	roleMapping := map[string]string{}
	_ = json.Unmarshal(row.RoleMappingJson, &roleMapping)
	if roleMapping == nil {
		roleMapping = map[string]string{}
	}
	return SSOProvider{
		ID:                     row.ID,
		OrgID:                  row.OrgID,
		TenantID:               row.TenantID,
		Slug:                   row.Slug,
		DisplayName:            row.DisplayName,
		Protocol:               row.Protocol,
		Enabled:                row.Enabled,
		IssuerURL:              row.IssuerUrl,
		AuthorizationEndpoint:  row.AuthorizationEndpoint,
		TokenEndpoint:          row.TokenEndpoint,
		UserinfoEndpoint:       row.UserinfoEndpoint,
		JWKSUri:                row.JwksUri,
		ClientID:               row.ClientID,
		ClientSecretEncrypted:  row.ClientSecretEncrypted,
		HasClientSecret:        strings.TrimSpace(row.ClientSecretEncrypted) != "",
		Scopes:                 cloneStrings(row.Scopes),
		AllowedEmailDomains:    cloneStrings(row.AllowedEmailDomains),
		DefaultRole:            row.DefaultRole,
		RoleClaimName:          row.RoleClaimName,
		RoleMapping:            roleMapping,
		JITProvisioningEnabled: row.JitProvisioningEnabled,
		EnforceSSOOnly:         row.EnforceSsoOnly,
		ExtraConfig:            UnmarshalJSONObject(row.ExtraConfigJson),
		CreatedByAccountID:     row.CreatedByAccountID.String,
		CreatedAt:              row.CreatedAt.Time.UTC(),
		UpdatedAt:              row.UpdatedAt.Time.UTC(),
	}
}

func oidcStateFromStore(row store.EnterpriseOidcState) OIDCState {
	return OIDCState{
		StateHash:             row.StateHash,
		OrgID:                 row.OrgID,
		ProviderID:            row.ProviderID,
		Nonce:                 row.Nonce,
		PKCEVerifierEncrypted: row.PkceVerifierEncrypted,
		RedirectURI:           row.RedirectUri,
		PostLoginPath:         row.PostLoginPath,
		ClientIP:              row.ClientIp,
		ExpiresAt:             row.ExpiresAt.Time.UTC(),
		ConsumedAt:            fromPGTimestamptzPtr(row.ConsumedAt),
		CreatedAt:             row.CreatedAt.Time.UTC(),
	}
}

func securityPolicyFromStore(row store.EnterpriseSecurityPolicy) SecurityPolicy {
	return SecurityPolicy{
		OrgID:                     row.OrgID,
		TenantID:                  row.TenantID,
		PolicyVersion:             row.PolicyVersion,
		AirgapZeroEgress:          row.AirgapZeroEgress,
		BlockPublicCloudModels:    row.BlockPublicCloudModels,
		AllowedModelProviders:     cloneStrings(row.AllowedModelProviders),
		AllowedEgressCIDRs:        cloneStrings(row.AllowedEgressCidrs),
		AllowExternalMCP:          row.AllowExternalMcp,
		AllowedMCPServers:         cloneStrings(row.AllowedMcpServers),
		AllowWebSearch:            row.AllowWebSearch,
		AllowMobileRelay:          row.AllowMobileRelay,
		AllowSkillExternalInstall: row.AllowSkillExternalInstall,
		RequireSSOLogin:           row.RequireSsoLogin,
		MaxSessionTTLHours:        int(row.MaxSessionTtlHours),
		AuditRetentionDays:        int(row.AuditRetentionDays),
		DLPRedactSecrets:          row.DlpRedactSecrets,
		CustomRules:               UnmarshalJSONObject(row.CustomRulesJson),
		LockedFields:              cloneStrings(row.LockedFields),
		UpdatedByAccountID:        row.UpdatedByAccountID.String,
		CreatedAt:                 row.CreatedAt.Time.UTC(),
		UpdatedAt:                 row.UpdatedAt.Time.UTC(),
	}
}

func auditEventFromStore(row store.EnterpriseAuditEvent) AuditEventRecord {
	return AuditEventRecord{
		ID:             row.ID,
		OrgID:          row.OrgID,
		TenantID:       row.TenantID,
		ChainSeq:       row.ChainSeq,
		OccurredAt:     row.OccurredAt.Time.UTC(),
		Category:       row.Category,
		Action:         row.Action,
		Outcome:        row.Outcome,
		Severity:       row.Severity,
		ActorAccountID: row.ActorAccountID.String,
		ActorActorID:   row.ActorActorID.String,
		ActorEmail:     row.ActorEmail,
		ActorRole:      row.ActorRole,
		TargetType:     row.TargetType,
		TargetID:       row.TargetID,
		RequestID:      row.RequestID,
		ClientIP:       row.ClientIp,
		UserAgent:      row.UserAgent,
		Metadata:       UnmarshalJSONObject(row.MetadataJson),
		PrevHash:       row.PrevHash,
		EventHash:      row.EventHash,
	}
}

func inferenceNodeFromStore(row store.EnterpriseInferenceNode) InferenceNode {
	return InferenceNode{
		ID:                row.ID,
		OrgID:             row.OrgID,
		TenantID:          row.TenantID,
		Name:              row.Name,
		EndpointURL:       row.EndpointUrl,
		ProviderKind:      row.ProviderKind,
		APIKeyEncrypted:   row.ApiKeyEncrypted,
		HasAPIKey:         strings.TrimSpace(row.ApiKeyEncrypted) != "",
		Models:            cloneStrings(row.Models),
		Weight:            int(row.Weight),
		MaxConcurrency:    int(row.MaxConcurrency),
		Status:            row.Status,
		HealthStatus:      row.HealthStatus,
		LastHealthCheckAt: fromPGTimestamptzPtr(row.LastHealthCheckAt),
		LastLatencyMs:     fromPGInt4Ptr(row.LastLatencyMs),
		LastError:         row.LastError,
		HardwareInfo:      UnmarshalJSONObject(row.HardwareInfoJson),
		CreatedByAccount:  row.CreatedByAccountID.String,
		CreatedAt:         row.CreatedAt.Time.UTC(),
		UpdatedAt:         row.UpdatedAt.Time.UTC(),
	}
}

func inferenceQuotaFromStore(row store.EnterpriseInferenceQuota) InferenceQuota {
	return InferenceQuota{
		ID:                    row.ID,
		OrgID:                 row.OrgID,
		TenantID:              row.TenantID,
		ScopeType:             row.ScopeType,
		ScopeID:               row.ScopeID,
		DailyTokenLimit:       row.DailyTokenLimit,
		MonthlyTokenLimit:     row.MonthlyTokenLimit,
		DailyRequestLimit:     int(row.DailyRequestLimit),
		MaxConcurrentRequests: int(row.MaxConcurrentRequests),
		AllowedModels:         cloneStrings(row.AllowedModels),
		Enabled:               row.Enabled,
		UpdatedByAccountID:    row.UpdatedByAccountID.String,
		CreatedAt:             row.CreatedAt.Time.UTC(),
		UpdatedAt:             row.UpdatedAt.Time.UTC(),
	}
}

func inferenceTokenFromFields(
	id, orgID, tenantID, accountID, label, tokenPrefix string,
	allowedModels []string,
	expiresAt, lastUsedAt, revokedAt pgtype.Timestamptz,
	revokedBy, revokedReason pgtype.Text,
	createdBy string,
	createdAt pgtype.Timestamptz,
) InferenceToken {
	return InferenceToken{
		ID:                 id,
		OrgID:              orgID,
		TenantID:           tenantID,
		AccountID:          accountID,
		Label:              label,
		TokenPrefix:        tokenPrefix,
		AllowedModels:      cloneStrings(allowedModels),
		ExpiresAt:          fromPGTimestamptzPtr(expiresAt),
		LastUsedAt:         fromPGTimestamptzPtr(lastUsedAt),
		RevokedAt:          fromPGTimestamptzPtr(revokedAt),
		RevokedByAccountID: revokedBy.String,
		RevokedReason:      revokedReason.String,
		CreatedByAccountID: createdBy,
		CreatedAt:          createdAt.Time.UTC(),
	}
}

func inferenceUsageFromStore(row store.EnterpriseInferenceUsageDaily) InferenceUsageDaily {
	return InferenceUsageDaily{
		OrgID:            row.OrgID,
		TenantID:         row.TenantID,
		UsageDate:        row.UsageDate.Time.UTC(),
		AccountID:        row.AccountID,
		NodeID:           row.NodeID,
		Model:            row.Model,
		RequestCount:     row.RequestCount,
		ErrorCount:       row.ErrorCount,
		PromptTokens:     row.PromptTokens,
		CompletionTokens: row.CompletionTokens,
		TotalTokens:      row.TotalTokens,
		TotalLatencyMs:   row.TotalLatencyMs,
		UpdatedAt:        row.UpdatedAt.Time.UTC(),
	}
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func nonNilStringMap(m map[string]string) map[string]string {
	if m == nil {
		return map[string]string{}
	}
	return m
}

func sanitizeOrgSlug(raw, tenantID string) string {
	candidate := strings.ToLower(strings.TrimSpace(raw))
	if candidate == "" {
		candidate = "org-" + strings.ToLower(strings.TrimSpace(tenantID))
	}
	var b strings.Builder
	for _, r := range candidate {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	slug := strings.Trim(b.String(), "-_")
	if len(slug) < 2 {
		slug = "org-default"
	}
	if len(slug) > 63 {
		slug = slug[:63]
	}
	if slug[0] == '-' || slug[0] == '_' {
		slug = "o" + slug[1:]
	}
	return slug
}
