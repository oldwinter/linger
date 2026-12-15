package teambot

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pgutil"
)

func mapTeamBotPGError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "22021", "23514":
			return ErrInvalidInput
		}
	}
	return err
}

// PostgresRepository persists Enterprise Team Bots and strictly isolated private contexts in PostgreSQL.
type PostgresRepository struct {
	pool *pgxpool.Pool
}

// NewPostgresRepository creates a PostgreSQL-backed Team Bot repository.
func NewPostgresRepository(pool *pgxpool.Pool) *PostgresRepository {
	return &PostgresRepository{pool: pool}
}

func nullableText(v string) any {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	return v
}

func nonNilSlice(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

const selectBotColumns = `
SELECT b.id, b.tenant_id, b.org_id, COALESCE(b.source_agent_actor_id, ''),
       b.slug, b.display_name, b.description, b.visibility_scope, b.allowed_groups,
       b.shared_instructions, b.shared_skill_ids, b.shared_document_ids,
       b.enterprise_connector_ids, b.leak_guard_mode, b.knowledge_revision,
       b.status, b.created_by_account_id, COALESCE(b.updated_by_account_id, ''),
       b.created_at, b.updated_at,
       (SELECT count(*) FROM public.team_bot_shared_knowledge sk
         WHERE sk.tenant_id = b.tenant_id AND sk.team_bot_id = b.id)::int AS approved_knowledge_count,
       (SELECT count(*) FROM public.team_bot_knowledge_contributions kc
         WHERE kc.tenant_id = b.tenant_id AND kc.team_bot_id = b.id AND kc.status = 'pending_approval')::int AS pending_contribution_count
FROM public.team_bots b`

func scanBot(row pgx.Row) (TeamBot, error) {
	var b TeamBot
	err := row.Scan(
		&b.ID,
		&b.TenantID,
		&b.OrgID,
		&b.SourceAgentActorID,
		&b.Slug,
		&b.DisplayName,
		&b.Description,
		&b.VisibilityScope,
		&b.AllowedGroups,
		&b.SharedInstructions,
		&b.SharedSkillIDs,
		&b.SharedDocumentIDs,
		&b.EnterpriseConnectorIDs,
		&b.LeakGuardMode,
		&b.KnowledgeRevision,
		&b.Status,
		&b.CreatedByAccountID,
		&b.UpdatedByAccountID,
		&b.CreatedAt,
		&b.UpdatedAt,
		&b.ApprovedKnowledgeCount,
		&b.PendingContributionCount,
	)
	if err != nil {
		return TeamBot{}, err
	}
	b.AllowedGroups = nonNilSlice(b.AllowedGroups)
	b.SharedSkillIDs = nonNilSlice(b.SharedSkillIDs)
	b.SharedDocumentIDs = nonNilSlice(b.SharedDocumentIDs)
	b.EnterpriseConnectorIDs = nonNilSlice(b.EnterpriseConnectorIDs)
	return b, nil
}

// CreateBot executes CreateBot against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) CreateBot(ctx context.Context, bot TeamBot) error {
	_, err := r.pool.Exec(ctx, `
INSERT INTO public.team_bots (
    id, tenant_id, org_id, source_agent_actor_id, slug, display_name, description,
    visibility_scope, allowed_groups, shared_instructions, shared_skill_ids,
    shared_document_ids, enterprise_connector_ids, leak_guard_mode, knowledge_revision,
    status, created_by_account_id, updated_by_account_id, created_at, updated_at
) VALUES (
    $1, $2, $3, $4, $5, $6, $7,
    $8, $9, $10, $11,
    $12, $13, $14, $15,
    $16, $17, $18, $19, $20
)`,
		bot.ID, bot.TenantID, bot.OrgID, nullableText(bot.SourceAgentActorID), bot.Slug, bot.DisplayName, bot.Description,
		bot.VisibilityScope, nonNilSlice(bot.AllowedGroups), bot.SharedInstructions, nonNilSlice(bot.SharedSkillIDs),
		nonNilSlice(bot.SharedDocumentIDs), nonNilSlice(bot.EnterpriseConnectorIDs), bot.LeakGuardMode, bot.KnowledgeRevision,
		bot.Status, bot.CreatedByAccountID, nullableText(bot.UpdatedByAccountID), bot.CreatedAt, bot.UpdatedAt,
	)
	if err != nil {
		if pgutil.IsUniqueViolation(err, "") {
			return ErrConflict
		}
		return mapTeamBotPGError(err)
	}
	return nil
}

// GetBot executes GetBot against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) GetBot(ctx context.Context, tenantID, botID string) (TeamBot, bool, error) {
	b, err := scanBot(r.pool.QueryRow(ctx, selectBotColumns+` WHERE b.tenant_id = $1 AND b.id = $2`, tenantID, botID))
	if errors.Is(err, pgx.ErrNoRows) {
		return TeamBot{}, false, nil
	}
	if err != nil {
		return TeamBot{}, false, mapTeamBotPGError(err)
	}
	return b, true, nil
}

// GetBotBySourceAgent executes GetBotBySourceAgent against the PostgreSQL Team Bot repository.
// Archived bots remain eligible so an active source agent cannot bypass the anti-leak guard.
func (r *PostgresRepository) GetBotBySourceAgent(ctx context.Context, tenantID, sourceAgentActorID string) (TeamBot, bool, error) {
	if strings.TrimSpace(sourceAgentActorID) == "" {
		return TeamBot{}, false, nil
	}
	b, err := scanBot(r.pool.QueryRow(ctx,
		selectBotColumns+` WHERE b.tenant_id = $1 AND b.source_agent_actor_id = $2 ORDER BY (b.status = 'active') DESC, b.updated_at DESC, b.id DESC LIMIT 1`,
		tenantID, sourceAgentActorID,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return TeamBot{}, false, nil
	}
	if err != nil {
		return TeamBot{}, false, mapTeamBotPGError(err)
	}
	return b, true, nil
}

// ListBots executes ListBots against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListBots(ctx context.Context, tenantID string) ([]TeamBot, error) {
	rows, err := r.pool.Query(ctx, selectBotColumns+` WHERE b.tenant_id = $1 ORDER BY b.updated_at DESC, b.id DESC`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]TeamBot, 0)
	for rows.Next() {
		b, err := scanBot(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// UpdateBot executes UpdateBot against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) UpdateBot(ctx context.Context, bot TeamBot) error {
	tag, err := r.pool.Exec(ctx, `
UPDATE public.team_bots
SET source_agent_actor_id = $3,
    display_name = $4,
    description = $5,
    visibility_scope = $6,
    allowed_groups = $7,
    shared_instructions = $8,
    shared_skill_ids = $9,
    shared_document_ids = $10,
    enterprise_connector_ids = $11,
    leak_guard_mode = $12,
    knowledge_revision = $13,
    status = $14,
    updated_by_account_id = $15,
    updated_at = $16
WHERE tenant_id = $1 AND id = $2`,
		bot.TenantID, bot.ID, nullableText(bot.SourceAgentActorID), bot.DisplayName, bot.Description,
		bot.VisibilityScope, nonNilSlice(bot.AllowedGroups), bot.SharedInstructions,
		nonNilSlice(bot.SharedSkillIDs), nonNilSlice(bot.SharedDocumentIDs), nonNilSlice(bot.EnterpriseConnectorIDs),
		bot.LeakGuardMode, bot.KnowledgeRevision, bot.Status, nullableText(bot.UpdatedByAccountID), bot.UpdatedAt,
	)
	if err != nil {
		return mapTeamBotPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// GetOrCreatePrivateSession executes GetOrCreatePrivateSession against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) GetOrCreatePrivateSession(ctx context.Context, tenantID, botID, memberAccountID string) (PrivateSession, error) {
	now := time.Now().UTC()
	var s PrivateSession
	err := r.pool.QueryRow(ctx, `
INSERT INTO public.team_bot_private_sessions (id, team_bot_id, tenant_id, member_account_id, created_at, updated_at)
VALUES ($1, $2, $3, $4, $5, $5)
ON CONFLICT (team_bot_id, member_account_id)
DO UPDATE SET updated_at = GREATEST(public.team_bot_private_sessions.updated_at, EXCLUDED.updated_at)
RETURNING id, team_bot_id, tenant_id, member_account_id, created_at, updated_at`,
		newID("tbsess"), botID, tenantID, memberAccountID, now,
	).Scan(&s.ID, &s.TeamBotID, &s.TenantID, &s.MemberAccountID, &s.CreatedAt, &s.UpdatedAt)
	if err != nil {
		return PrivateSession{}, mapTeamBotPGError(err)
	}
	return s, nil
}

// GetPrivateSessionByID executes GetPrivateSessionByID against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) GetPrivateSessionByID(ctx context.Context, tenantID, botID, sessionID string) (PrivateSession, bool, error) {
	var s PrivateSession
	err := r.pool.QueryRow(ctx, `
SELECT id, team_bot_id, tenant_id, member_account_id, created_at, updated_at
FROM public.team_bot_private_sessions
WHERE tenant_id = $1 AND team_bot_id = $2 AND id = $3`,
		tenantID, botID, sessionID,
	).Scan(&s.ID, &s.TeamBotID, &s.TenantID, &s.MemberAccountID, &s.CreatedAt, &s.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return PrivateSession{}, false, nil
	}
	if err != nil {
		return PrivateSession{}, false, mapTeamBotPGError(err)
	}
	return s, true, nil
}

// CreatePrivateMessage executes CreatePrivateMessage against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) CreatePrivateMessage(ctx context.Context, msg PrivateMessage) error {
	_, err := r.pool.Exec(ctx, `
INSERT INTO public.team_bot_private_messages (
    id, session_id, team_bot_id, tenant_id, member_account_id, sender_role, body_sealed, created_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
		msg.ID, msg.SessionID, msg.TeamBotID, msg.TenantID, msg.MemberAccountID, msg.SenderRole, msg.BodySealed, msg.CreatedAt,
	)
	if err != nil {
		return err
	}
	_, _ = r.pool.Exec(ctx, `UPDATE public.team_bot_private_sessions SET updated_at = $2 WHERE id = $1`, msg.SessionID, msg.CreatedAt)
	return nil
}

// ListPrivateMessages executes ListPrivateMessages against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListPrivateMessages(ctx context.Context, tenantID, botID, memberAccountID string) ([]PrivateMessage, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, session_id, team_bot_id, tenant_id, member_account_id, sender_role, body_sealed, created_at
FROM public.team_bot_private_messages
WHERE tenant_id = $1 AND team_bot_id = $2 AND member_account_id = $3
ORDER BY created_at ASC, id ASC`,
		tenantID, botID, memberAccountID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]PrivateMessage, 0)
	for rows.Next() {
		var m PrivateMessage
		if err := rows.Scan(&m.ID, &m.SessionID, &m.TeamBotID, &m.TenantID, &m.MemberAccountID, &m.SenderRole, &m.BodySealed, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ListAllPrivateMessagesForLeakGuard executes ListAllPrivateMessagesForLeakGuard against the PostgreSQL Team Bot repository.
// Rows are partitioned per member and restricted to sender_role = 'member' so one high-volume
// member (and bot reply noise) cannot evict another colleague's private 1:1 context.
func (r *PostgresRepository) ListAllPrivateMessagesForLeakGuard(ctx context.Context, tenantID, botID string) ([]PrivateMessage, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, session_id, team_bot_id, tenant_id, member_account_id, sender_role, body_sealed, created_at
FROM (
    SELECT id, session_id, team_bot_id, tenant_id, member_account_id, sender_role, body_sealed, created_at,
           ROW_NUMBER() OVER (PARTITION BY member_account_id ORDER BY created_at DESC, id DESC) AS rn
    FROM public.team_bot_private_messages
    WHERE tenant_id = $1 AND team_bot_id = $2 AND sender_role = 'member'
) ranked
WHERE rn <= $3
ORDER BY created_at DESC, id DESC`,
		tenantID, botID, leakGuardPerMemberLimit,
	)
	if err != nil {
		return nil, mapTeamBotPGError(err)
	}
	defer rows.Close()

	out := make([]PrivateMessage, 0)
	for rows.Next() {
		var m PrivateMessage
		if err := rows.Scan(&m.ID, &m.SessionID, &m.TeamBotID, &m.TenantID, &m.MemberAccountID, &m.SenderRole, &m.BodySealed, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// UpsertPrivateMemory executes UpsertPrivateMemory against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) UpsertPrivateMemory(ctx context.Context, mem PrivateMemory) (PrivateMemory, error) {
	var out PrivateMemory
	err := r.pool.QueryRow(ctx, `
INSERT INTO public.team_bot_private_memories (
    id, team_bot_id, tenant_id, member_account_id, memory_key, content_sealed, created_at, updated_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (team_bot_id, member_account_id, memory_key)
DO UPDATE SET content_sealed = EXCLUDED.content_sealed, updated_at = EXCLUDED.updated_at
RETURNING id, team_bot_id, tenant_id, member_account_id, memory_key, content_sealed, created_at, updated_at`,
		mem.ID, mem.TeamBotID, mem.TenantID, mem.MemberAccountID, mem.MemoryKey, mem.ContentSealed, mem.CreatedAt, mem.UpdatedAt,
	).Scan(&out.ID, &out.TeamBotID, &out.TenantID, &out.MemberAccountID, &out.MemoryKey, &out.ContentSealed, &out.CreatedAt, &out.UpdatedAt)
	if err != nil {
		return PrivateMemory{}, mapTeamBotPGError(err)
	}
	return out, nil
}

// DeletePrivateMemory executes DeletePrivateMemory against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) DeletePrivateMemory(ctx context.Context, tenantID, botID, memberAccountID, memoryID string) error {
	tag, err := r.pool.Exec(ctx, `
DELETE FROM public.team_bot_private_memories
WHERE tenant_id = $1 AND team_bot_id = $2 AND member_account_id = $3 AND id = $4`,
		tenantID, botID, memberAccountID, memoryID,
	)
	if err != nil {
		return mapTeamBotPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ListPrivateMemories executes ListPrivateMemories against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListPrivateMemories(ctx context.Context, tenantID, botID, memberAccountID string) ([]PrivateMemory, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, team_bot_id, tenant_id, member_account_id, memory_key, content_sealed, created_at, updated_at
FROM public.team_bot_private_memories
WHERE tenant_id = $1 AND team_bot_id = $2 AND member_account_id = $3
ORDER BY updated_at DESC, id DESC`,
		tenantID, botID, memberAccountID,
	)
	if err != nil {
		return nil, mapTeamBotPGError(err)
	}
	defer rows.Close()

	out := make([]PrivateMemory, 0)
	for rows.Next() {
		var m PrivateMemory
		if err := rows.Scan(&m.ID, &m.TeamBotID, &m.TenantID, &m.MemberAccountID, &m.MemoryKey, &m.ContentSealed, &m.CreatedAt, &m.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ListAllPrivateMemoriesForLeakGuard executes ListAllPrivateMemoriesForLeakGuard against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListAllPrivateMemoriesForLeakGuard(ctx context.Context, tenantID, botID string) ([]PrivateMemory, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, team_bot_id, tenant_id, member_account_id, memory_key, content_sealed, created_at, updated_at
FROM (
    SELECT id, team_bot_id, tenant_id, member_account_id, memory_key, content_sealed, created_at, updated_at,
           ROW_NUMBER() OVER (PARTITION BY member_account_id ORDER BY updated_at DESC, id DESC) AS rn
    FROM public.team_bot_private_memories
    WHERE tenant_id = $1 AND team_bot_id = $2
) ranked
WHERE rn <= $3
ORDER BY updated_at DESC, id DESC`,
		tenantID, botID, leakGuardPerMemberLimit,
	)
	if err != nil {
		return nil, mapTeamBotPGError(err)
	}
	defer rows.Close()

	out := make([]PrivateMemory, 0)
	for rows.Next() {
		var m PrivateMemory
		if err := rows.Scan(&m.ID, &m.TeamBotID, &m.TenantID, &m.MemberAccountID, &m.MemoryKey, &m.ContentSealed, &m.CreatedAt, &m.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// UpsertPrivateConnector executes UpsertPrivateConnector against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) UpsertPrivateConnector(ctx context.Context, conn PrivateConnector) (PrivateConnector, error) {
	var out PrivateConnector
	err := r.pool.QueryRow(ctx, `
INSERT INTO public.team_bot_private_connectors (
    id, team_bot_id, tenant_id, member_account_id, connector_id, connector_label, scopes, created_at, updated_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
ON CONFLICT (team_bot_id, member_account_id, connector_id)
DO UPDATE SET connector_label = EXCLUDED.connector_label, scopes = EXCLUDED.scopes, updated_at = EXCLUDED.updated_at
RETURNING id, team_bot_id, tenant_id, member_account_id, connector_id, connector_label, scopes, created_at, updated_at`,
		conn.ID, conn.TeamBotID, conn.TenantID, conn.MemberAccountID, conn.ConnectorID, conn.ConnectorLabel, nonNilSlice(conn.Scopes), conn.CreatedAt, conn.UpdatedAt,
	).Scan(&out.ID, &out.TeamBotID, &out.TenantID, &out.MemberAccountID, &out.ConnectorID, &out.ConnectorLabel, &out.Scopes, &out.CreatedAt, &out.UpdatedAt)
	if err != nil {
		return PrivateConnector{}, mapTeamBotPGError(err)
	}
	out.Scopes = nonNilSlice(out.Scopes)
	return out, nil
}

// DeletePrivateConnector executes DeletePrivateConnector against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) DeletePrivateConnector(ctx context.Context, tenantID, botID, memberAccountID, connectorID string) error {
	tag, err := r.pool.Exec(ctx, `
DELETE FROM public.team_bot_private_connectors
WHERE tenant_id = $1 AND team_bot_id = $2 AND member_account_id = $3 AND (id = $4 OR connector_id = $4)`,
		tenantID, botID, memberAccountID, connectorID,
	)
	if err != nil {
		return mapTeamBotPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ListPrivateConnectors executes ListPrivateConnectors against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListPrivateConnectors(ctx context.Context, tenantID, botID, memberAccountID string) ([]PrivateConnector, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, team_bot_id, tenant_id, member_account_id, connector_id, connector_label, scopes, created_at, updated_at
FROM public.team_bot_private_connectors
WHERE tenant_id = $1 AND team_bot_id = $2 AND member_account_id = $3
ORDER BY connector_id ASC`,
		tenantID, botID, memberAccountID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]PrivateConnector, 0)
	for rows.Next() {
		var c PrivateConnector
		if err := rows.Scan(&c.ID, &c.TeamBotID, &c.TenantID, &c.MemberAccountID, &c.ConnectorID, &c.ConnectorLabel, &c.Scopes, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, err
		}
		c.Scopes = nonNilSlice(c.Scopes)
		out = append(out, c)
	}
	return out, rows.Err()
}

// ListAllPrivateConnectorsForLeakGuard executes ListAllPrivateConnectorsForLeakGuard against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListAllPrivateConnectorsForLeakGuard(ctx context.Context, tenantID, botID string) ([]PrivateConnector, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, team_bot_id, tenant_id, member_account_id, connector_id, connector_label, scopes, created_at, updated_at
FROM public.team_bot_private_connectors
WHERE tenant_id = $1 AND team_bot_id = $2`,
		tenantID, botID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]PrivateConnector, 0)
	for rows.Next() {
		var c PrivateConnector
		if err := rows.Scan(&c.ID, &c.TeamBotID, &c.TenantID, &c.MemberAccountID, &c.ConnectorID, &c.ConnectorLabel, &c.Scopes, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, err
		}
		c.Scopes = nonNilSlice(c.Scopes)
		out = append(out, c)
	}
	return out, rows.Err()
}

// CreateKnowledgeContribution executes CreateKnowledgeContribution against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) CreateKnowledgeContribution(ctx context.Context, c KnowledgeContribution) error {
	_, err := r.pool.Exec(ctx, `
INSERT INTO public.team_bot_knowledge_contributions (
    id, team_bot_id, tenant_id, contributor_account_id, title, summary, content_markdown,
    tags, status, privacy_precheck_passed, privacy_precheck_warnings,
    reviewed_by_account_id, review_note, reviewed_at, created_at, updated_at
) VALUES (
    $1, $2, $3, $4, $5, $6, $7,
    $8, $9, $10, $11,
    $12, $13, $14, $15, $16
)`,
		c.ID, c.TeamBotID, c.TenantID, c.ContributorAccountID, c.Title, c.Summary, c.ContentMarkdown,
		nonNilSlice(c.Tags), c.Status, c.PrivacyPrecheckPassed, nonNilSlice(c.PrivacyPrecheckWarnings),
		nullableText(c.ReviewedByAccountID), c.ReviewNote, c.ReviewedAt, c.CreatedAt, c.UpdatedAt,
	)
	return mapTeamBotPGError(err)
}

func scanContribution(row pgx.Row) (KnowledgeContribution, error) {
	var c KnowledgeContribution
	err := row.Scan(
		&c.ID, &c.TeamBotID, &c.TenantID, &c.ContributorAccountID, &c.Title, &c.Summary, &c.ContentMarkdown,
		&c.Tags, &c.Status, &c.PrivacyPrecheckPassed, &c.PrivacyPrecheckWarnings,
		&c.ReviewedByAccountID, &c.ReviewNote, &c.ReviewedAt, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		return KnowledgeContribution{}, err
	}
	c.Tags = nonNilSlice(c.Tags)
	c.PrivacyPrecheckWarnings = nonNilSlice(c.PrivacyPrecheckWarnings)
	return c, nil
}

// GetKnowledgeContribution executes GetKnowledgeContribution against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) GetKnowledgeContribution(ctx context.Context, tenantID, botID, contributionID string) (KnowledgeContribution, bool, error) {
	c, err := scanContribution(r.pool.QueryRow(ctx, `
SELECT id, team_bot_id, tenant_id, contributor_account_id, title, summary, content_markdown,
       tags, status, privacy_precheck_passed, privacy_precheck_warnings,
       COALESCE(reviewed_by_account_id, ''), review_note, reviewed_at, created_at, updated_at
FROM public.team_bot_knowledge_contributions
WHERE tenant_id = $1 AND team_bot_id = $2 AND id = $3`,
		tenantID, botID, contributionID,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return KnowledgeContribution{}, false, nil
	}
	if err != nil {
		return KnowledgeContribution{}, false, err
	}
	return c, true, nil
}

// ListKnowledgeContributions executes ListKnowledgeContributions against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListKnowledgeContributions(ctx context.Context, tenantID, botID string) ([]KnowledgeContribution, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, team_bot_id, tenant_id, contributor_account_id, title, summary, content_markdown,
       tags, status, privacy_precheck_passed, privacy_precheck_warnings,
       COALESCE(reviewed_by_account_id, ''), review_note, reviewed_at, created_at, updated_at
FROM public.team_bot_knowledge_contributions
WHERE tenant_id = $1 AND team_bot_id = $2
ORDER BY created_at DESC, id DESC`,
		tenantID, botID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]KnowledgeContribution, 0)
	for rows.Next() {
		c, err := scanContribution(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// UpdateKnowledgeContribution executes UpdateKnowledgeContribution against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) UpdateKnowledgeContribution(ctx context.Context, c KnowledgeContribution) error {
	tag, err := r.pool.Exec(ctx, `
UPDATE public.team_bot_knowledge_contributions
SET status = $4,
    reviewed_by_account_id = $5,
    review_note = $6,
    reviewed_at = $7,
    updated_at = $8
WHERE tenant_id = $1 AND team_bot_id = $2 AND id = $3`,
		c.TenantID, c.TeamBotID, c.ID, c.Status, nullableText(c.ReviewedByAccountID), c.ReviewNote, c.ReviewedAt, c.UpdatedAt,
	)
	if err != nil {
		return mapTeamBotPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ReviewKnowledgeContributionAtomic atomically transitions a pending contribution
// and optionally inserts the promoted shared knowledge row and increments knowledge_revision.
func (r *PostgresRepository) ReviewKnowledgeContributionAtomic(
	ctx context.Context,
	c KnowledgeContribution,
	shared *SharedKnowledge,
	actorAccountID string,
	now time.Time,
) (int64, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tag, err := tx.Exec(ctx, `
UPDATE public.team_bot_knowledge_contributions
SET status = $4,
    reviewed_by_account_id = $5,
    review_note = $6,
    reviewed_at = $7,
    updated_at = $8
WHERE tenant_id = $1 AND team_bot_id = $2 AND id = $3 AND status = 'pending_approval'`,
		c.TenantID, c.TeamBotID, c.ID, c.Status, nullableText(c.ReviewedByAccountID), c.ReviewNote, c.ReviewedAt, c.UpdatedAt,
	)
	if err != nil {
		return 0, mapTeamBotPGError(err)
	}
	if tag.RowsAffected() == 0 {
		var exists bool
		if err := tx.QueryRow(ctx, `
SELECT EXISTS (
    SELECT 1 FROM public.team_bot_knowledge_contributions
    WHERE tenant_id = $1 AND team_bot_id = $2 AND id = $3
)`, c.TenantID, c.TeamBotID, c.ID).Scan(&exists); err != nil {
			return 0, mapTeamBotPGError(err)
		}
		if exists {
			return 0, ErrConflict
		}
		return 0, ErrNotFound
	}

	var revision int64
	if shared != nil {
		var alreadyPromoted bool
		if err := tx.QueryRow(ctx, `
SELECT EXISTS (
    SELECT 1 FROM public.team_bot_shared_knowledge
    WHERE tenant_id = $1 AND team_bot_id = $2 AND source_contribution_id = $3
)`, shared.TenantID, shared.TeamBotID, shared.SourceContributionID).Scan(&alreadyPromoted); err != nil {
			return 0, mapTeamBotPGError(err)
		}
		if alreadyPromoted {
			return 0, ErrConflict
		}
		if _, err := tx.Exec(ctx, `
INSERT INTO public.team_bot_shared_knowledge (
    id, team_bot_id, tenant_id, source_contribution_id, title, summary, content_markdown,
    tags, approved_by_account_id, approved_at, created_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
			shared.ID, shared.TeamBotID, shared.TenantID, nullableText(shared.SourceContributionID),
			shared.Title, shared.Summary, shared.ContentMarkdown, nonNilSlice(shared.Tags),
			shared.ApprovedByAccountID, shared.ApprovedAt, shared.CreatedAt,
		); err != nil {
			if pgutil.IsUniqueViolation(err, "") {
				return 0, ErrConflict
			}
			return 0, mapTeamBotPGError(err)
		}
		if err := tx.QueryRow(ctx, `
UPDATE public.team_bots
SET knowledge_revision = knowledge_revision + 1,
    updated_by_account_id = $3,
    updated_at = $4
WHERE tenant_id = $1 AND id = $2
RETURNING knowledge_revision`,
			c.TenantID, c.TeamBotID, nullableText(actorAccountID), now,
		).Scan(&revision); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return 0, ErrNotFound
			}
			return 0, mapTeamBotPGError(err)
		}
	} else {
		if err := tx.QueryRow(ctx, `
SELECT knowledge_revision FROM public.team_bots WHERE tenant_id = $1 AND id = $2`,
			c.TenantID, c.TeamBotID,
		).Scan(&revision); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return 0, mapTeamBotPGError(err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, mapTeamBotPGError(err)
	}
	return revision, nil
}

// CreateSharedKnowledge executes CreateSharedKnowledge against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) CreateSharedKnowledge(ctx context.Context, k SharedKnowledge) error {
	_, err := r.pool.Exec(ctx, `
INSERT INTO public.team_bot_shared_knowledge (
    id, team_bot_id, tenant_id, source_contribution_id, title, summary, content_markdown,
    tags, approved_by_account_id, approved_at, created_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
		k.ID, k.TeamBotID, k.TenantID, nullableText(k.SourceContributionID), k.Title, k.Summary, k.ContentMarkdown,
		nonNilSlice(k.Tags), k.ApprovedByAccountID, k.ApprovedAt, k.CreatedAt,
	)
	return err
}

// ListSharedKnowledge executes ListSharedKnowledge against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListSharedKnowledge(ctx context.Context, tenantID, botID string) ([]SharedKnowledge, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, team_bot_id, tenant_id, COALESCE(source_contribution_id, ''), title, summary, content_markdown,
       tags, approved_by_account_id, approved_at, created_at
FROM public.team_bot_shared_knowledge
WHERE tenant_id = $1 AND team_bot_id = $2
ORDER BY approved_at DESC, id DESC`,
		tenantID, botID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]SharedKnowledge, 0)
	for rows.Next() {
		var k SharedKnowledge
		if err := rows.Scan(&k.ID, &k.TeamBotID, &k.TenantID, &k.SourceContributionID, &k.Title, &k.Summary, &k.ContentMarkdown,
			&k.Tags, &k.ApprovedByAccountID, &k.ApprovedAt, &k.CreatedAt); err != nil {
			return nil, err
		}
		k.Tags = nonNilSlice(k.Tags)
		out = append(out, k)
	}
	return out, rows.Err()
}

// RecordLeakAudit executes RecordLeakAudit against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) RecordLeakAudit(ctx context.Context, evt LeakAuditEvent) error {
	_, err := r.pool.Exec(ctx, `
INSERT INTO public.team_bot_leak_audit_events (
    id, team_bot_id, tenant_id, room_id, action, detector_kinds, match_count, protected_member_count, occurred_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		evt.ID, evt.TeamBotID, evt.TenantID, evt.RoomID, evt.Action, nonNilSlice(evt.DetectorKinds),
		evt.MatchCount, evt.ProtectedMemberCount, evt.OccurredAt,
	)
	return err
}

// ListLeakAudits executes ListLeakAudits against the PostgreSQL Team Bot repository.
func (r *PostgresRepository) ListLeakAudits(ctx context.Context, tenantID, botID string) ([]LeakAuditEvent, error) {
	rows, err := r.pool.Query(ctx, `
SELECT id, team_bot_id, tenant_id, room_id, action, detector_kinds, match_count, protected_member_count, occurred_at
FROM public.team_bot_leak_audit_events
WHERE tenant_id = $1 AND team_bot_id = $2
ORDER BY occurred_at DESC, id DESC LIMIT 200`,
		tenantID, botID,
	)
	if err != nil {
		return nil, mapTeamBotPGError(err)
	}
	defer rows.Close()

	out := make([]LeakAuditEvent, 0)
	for rows.Next() {
		var e LeakAuditEvent
		if err := rows.Scan(&e.ID, &e.TeamBotID, &e.TenantID, &e.RoomID, &e.Action, &e.DetectorKinds,
			&e.MatchCount, &e.ProtectedMemberCount, &e.OccurredAt); err != nil {
			return nil, err
		}
		e.DetectorKinds = nonNilSlice(e.DetectorKinds)
		out = append(out, e)
	}
	return out, rows.Err()
}
