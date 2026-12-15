package teambot

import (
	"context"
	"time"
)

const leakGuardPerMemberLimit = 200

// Repository persists Enterprise Team Bots, strictly private per-member contexts,
// knowledge contributions, approved shared knowledge, and zero-plaintext leak audits.
type Repository interface {
	CreateBot(ctx context.Context, bot TeamBot) error
	GetBot(ctx context.Context, tenantID, botID string) (TeamBot, bool, error)
	GetBotBySourceAgent(ctx context.Context, tenantID, sourceAgentActorID string) (TeamBot, bool, error)
	ListBots(ctx context.Context, tenantID string) ([]TeamBot, error)
	UpdateBot(ctx context.Context, bot TeamBot) error

	GetOrCreatePrivateSession(ctx context.Context, tenantID, botID, memberAccountID string) (PrivateSession, error)
	GetPrivateSessionByID(ctx context.Context, tenantID, botID, sessionID string) (PrivateSession, bool, error)
	CreatePrivateMessage(ctx context.Context, msg PrivateMessage) error
	ListPrivateMessages(ctx context.Context, tenantID, botID, memberAccountID string) ([]PrivateMessage, error)
	// ListAllPrivateMessagesForLeakGuard is strictly internal to the Public-Channel
	// Anti-Leak Guard and MUST NEVER be exposed via any admin, auditor, or API read path.
	ListAllPrivateMessagesForLeakGuard(ctx context.Context, tenantID, botID string) ([]PrivateMessage, error)

	UpsertPrivateMemory(ctx context.Context, mem PrivateMemory) (PrivateMemory, error)
	DeletePrivateMemory(ctx context.Context, tenantID, botID, memberAccountID, memoryID string) error
	ListPrivateMemories(ctx context.Context, tenantID, botID, memberAccountID string) ([]PrivateMemory, error)
	ListAllPrivateMemoriesForLeakGuard(ctx context.Context, tenantID, botID string) ([]PrivateMemory, error)

	UpsertPrivateConnector(ctx context.Context, conn PrivateConnector) (PrivateConnector, error)
	DeletePrivateConnector(ctx context.Context, tenantID, botID, memberAccountID, connectorID string) error
	ListPrivateConnectors(ctx context.Context, tenantID, botID, memberAccountID string) ([]PrivateConnector, error)
	ListAllPrivateConnectorsForLeakGuard(ctx context.Context, tenantID, botID string) ([]PrivateConnector, error)

	CreateKnowledgeContribution(ctx context.Context, c KnowledgeContribution) error
	GetKnowledgeContribution(ctx context.Context, tenantID, botID, contributionID string) (KnowledgeContribution, bool, error)
	ListKnowledgeContributions(ctx context.Context, tenantID, botID string) ([]KnowledgeContribution, error)
	UpdateKnowledgeContribution(ctx context.Context, c KnowledgeContribution) error
	// ReviewKnowledgeContributionAtomic atomically transitions a pending_approval
	// contribution to approved/rejected and (when shared != nil) inserts the shared
	// knowledge row and increments team_bots.knowledge_revision in one transaction.
	ReviewKnowledgeContributionAtomic(ctx context.Context, c KnowledgeContribution, shared *SharedKnowledge, actorAccountID string, now time.Time) (int64, error)

	CreateSharedKnowledge(ctx context.Context, k SharedKnowledge) error
	ListSharedKnowledge(ctx context.Context, tenantID, botID string) ([]SharedKnowledge, error)

	RecordLeakAudit(ctx context.Context, evt LeakAuditEvent) error
	ListLeakAudits(ctx context.Context, tenantID, botID string) ([]LeakAuditEvent, error)
}
