// Package agentregistry owns Agent registrations: creation, update, profile
// changes, avatars, deletion, starter Agents and Skill bindings.
//
// An Agent registration is a TeamHub row: creation, update, move and deletion
// each commit in one transaction, and Agent Service reads the row when it next
// runs the Agent. The Computer the Agent is placed on does not need to be
// online; the Agent waits for it.
package agentregistry

import (
	"context"
	"log/slog"
	"regexp"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

// localComputerIDPattern matches Local Computer and workspace grant IDs.
var localComputerIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)

// HelperWorkItemService provides the Work Item commands Helper workflows reuse.
type HelperWorkItemService interface {
	CreateForHuman(ctx context.Context, accountID, tenantID, key string, input workitem.CreateInput) (workitem.Result[workitem.Item], error)
	TransitionForHuman(ctx context.Context, accountID, workItemID, key string, input workitem.TransitionInput) (workitem.Result[workitem.Item], error)
	UpdateForHuman(ctx context.Context, accountID, workItemID, key string, input workitem.UpdateInput) (workitem.Result[workitem.Item], error)
	CreateCommentForHuman(ctx context.Context, accountID, workItemID, key string, input workitem.CommentInput) (workitem.Result[workitem.Comment], error)
}

// ZoneKnowledgeSource represents a read-only Project Context Zone reference
// dynamically mounted onto an Agent while it belongs to an active zone.
type ZoneKnowledgeSource struct {
	ID              string
	SourceKind      string // "document" or "wiki_page"
	Title           string
	DocumentID      string
	WikiPageKey     string
	ProvenanceLabel string
	Excerpt         string
}

// ZoneContextProvider resolves live read-only Project Context Zone references
// dynamically mounted onto an Agent strictly for accountID. Removing an Agent
// from a zone or archiving/deleting the zone immediately excludes those
// references with zero residue.
type ZoneContextProvider func(ctx context.Context, tenantID, accountID, agentActorID string) ([]ZoneKnowledgeSource, error)

// Service runs Agent registration commands and reads.
type Service struct {
	pool                         *pgxpool.Pool
	queries                      *store.Queries
	artifacts                    artifactstore.ObjectStore
	collaboration                *collaboration.Service
	agentManagement              roomagent.AgentManagement
	workItems                    HelperWorkItemService
	logger                       *slog.Logger
	anotherMeState               anotherMePlacementState
	zoneContextMu                sync.RWMutex
	zoneContextProvider          ZoneContextProvider
	agentSharedRoomCheck         func(ctx context.Context, tenantID, agentActorID, ownerActorID string) (bool, error)
	skillPublishUploader         func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error)
	skillPublishReplayLookup     func(ctx context.Context, tenantID, agentActorID, decisionID, packageSHA256 string) ([]byte, string, bool, error)
	stagedObjectRefChecker       func(ctx context.Context, decisionID, objectKey string) (bool, error)
	stagedCleanupTimeout         time.Duration
	maxSkillCleanupFenceAccounts int
}

// SetZoneContextProvider attaches a live read-only Project Context Zone
// provider projected into AgentIdentity knowledge sources.
func (s *Service) SetZoneContextProvider(provider ZoneContextProvider) {
	if s == nil {
		return
	}
	s.zoneContextMu.Lock()
	s.zoneContextProvider = provider
	s.zoneContextMu.Unlock()
}

func (s *Service) getZoneContextProvider() ZoneContextProvider {
	if s == nil {
		return nil
	}
	s.zoneContextMu.RLock()
	defer s.zoneContextMu.RUnlock()
	return s.zoneContextProvider
}

// HasZoneContextProvider reports whether a live ZoneContextProvider is configured.
func (s *Service) HasZoneContextProvider() bool {
	return s.getZoneContextProvider() != nil
}

// New builds the Service. agentManagement may be nil when no Agent Service
// is configured; registration changes then wake nothing.
func New(pool *pgxpool.Pool, artifacts artifactstore.ObjectStore, rooms *collaboration.Service, agentManagement roomagent.AgentManagement, logger *slog.Logger) *Service {
	return &Service{
		pool: pool, queries: store.New(pool), artifacts: artifacts,
		collaboration: rooms, agentManagement: agentManagement, logger: logger,
	}
}

// SetWorkItemService attaches the Work Item service used by Helper goal
// completion, handoffs, and conversation-to-helper reuse workflows.
func (s *Service) SetWorkItemService(workItems HelperWorkItemService) {
	s.workItems = workItems
}

func textValue(value string) pgtype.Text {
	return pgtype.Text{String: value, Valid: value != ""}
}

func optionalText(value *string) pgtype.Text {
	if value == nil {
		return pgtype.Text{}
	}
	return textValue(*value)
}
