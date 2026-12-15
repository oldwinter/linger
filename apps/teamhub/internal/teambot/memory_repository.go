package teambot

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"
)

// MemoryRepository is an in-memory concurrency-safe Repository for unit tests and local runs.
type MemoryRepository struct {
	mu            sync.RWMutex
	bots          map[string]TeamBot
	sessions      map[string]PrivateSession
	messages      []PrivateMessage
	memories      map[string]PrivateMemory
	connectors    map[string]PrivateConnector
	contributions map[string]KnowledgeContribution
	shared        []SharedKnowledge
	leakAudits    []LeakAuditEvent
}

// NewMemoryRepository creates an empty in-memory Team Bot repository.
func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{
		bots:          make(map[string]TeamBot),
		sessions:      make(map[string]PrivateSession),
		memories:      make(map[string]PrivateMemory),
		connectors:    make(map[string]PrivateConnector),
		contributions: make(map[string]KnowledgeContribution),
	}
}

func cloneStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	return append([]string(nil), in...)
}

func cloneBot(b TeamBot) TeamBot {
	b.AllowedGroups = cloneStrings(b.AllowedGroups)
	b.SharedSkillIDs = cloneStrings(b.SharedSkillIDs)
	b.SharedDocumentIDs = cloneStrings(b.SharedDocumentIDs)
	b.EnterpriseConnectorIDs = cloneStrings(b.EnterpriseConnectorIDs)
	return b
}

func (r *MemoryRepository) populateBotCountsLocked(b *TeamBot) {
	approved := 0
	for _, k := range r.shared {
		if k.TenantID == b.TenantID && k.TeamBotID == b.ID {
			approved++
		}
	}
	pending := 0
	for _, c := range r.contributions {
		if c.TenantID == b.TenantID && c.TeamBotID == b.ID && c.Status == ContributionStatusPending {
			pending++
		}
	}
	b.ApprovedKnowledgeCount = approved
	b.PendingContributionCount = pending
}

// CreateBot executes CreateBot against the in-memory Team Bot repository.
func (r *MemoryRepository) CreateBot(_ context.Context, bot TeamBot) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, existing := range r.bots {
		if existing.TenantID == bot.TenantID && existing.Slug == bot.Slug {
			return ErrConflict
		}
	}
	r.bots[bot.ID] = cloneBot(bot)
	return nil
}

// GetBot executes GetBot against the in-memory Team Bot repository.
func (r *MemoryRepository) GetBot(_ context.Context, tenantID, botID string) (TeamBot, bool, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	b, ok := r.bots[botID]
	if !ok || b.TenantID != tenantID {
		return TeamBot{}, false, nil
	}
	out := cloneBot(b)
	r.populateBotCountsLocked(&out)
	return out, true, nil
}

// GetBotBySourceAgent executes GetBotBySourceAgent against the in-memory Team Bot repository.
// Archived bots remain eligible so an active source agent cannot bypass the anti-leak guard.
func (r *MemoryRepository) GetBotBySourceAgent(_ context.Context, tenantID, sourceAgentActorID string) (TeamBot, bool, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if strings.TrimSpace(sourceAgentActorID) == "" {
		return TeamBot{}, false, nil
	}
	var best TeamBot
	found := false
	for _, b := range r.bots {
		if b.TenantID != tenantID || b.SourceAgentActorID != sourceAgentActorID {
			continue
		}
		if !found ||
			(b.Status == StatusActive && best.Status != StatusActive) ||
			(b.Status == best.Status && (b.UpdatedAt.After(best.UpdatedAt) || (b.UpdatedAt.Equal(best.UpdatedAt) && b.ID > best.ID))) {
			best = b
			found = true
		}
	}
	if !found {
		return TeamBot{}, false, nil
	}
	out := cloneBot(best)
	r.populateBotCountsLocked(&out)
	return out, true, nil
}

// ListBots executes ListBots against the in-memory Team Bot repository.
func (r *MemoryRepository) ListBots(_ context.Context, tenantID string) ([]TeamBot, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]TeamBot, 0)
	for _, b := range r.bots {
		if b.TenantID != tenantID {
			continue
		}
		cp := cloneBot(b)
		r.populateBotCountsLocked(&cp)
		out = append(out, cp)
	}
	slices.SortFunc(out, func(a, b TeamBot) int {
		if a.UpdatedAt.After(b.UpdatedAt) {
			return -1
		}
		if a.UpdatedAt.Before(b.UpdatedAt) {
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
	return out, nil
}

// UpdateBot executes UpdateBot against the in-memory Team Bot repository.
func (r *MemoryRepository) UpdateBot(_ context.Context, bot TeamBot) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	existing, ok := r.bots[bot.ID]
	if !ok || existing.TenantID != bot.TenantID {
		return ErrNotFound
	}
	r.bots[bot.ID] = cloneBot(bot)
	return nil
}

// GetOrCreatePrivateSession executes GetOrCreatePrivateSession against the in-memory Team Bot repository.
func (r *MemoryRepository) GetOrCreatePrivateSession(_ context.Context, tenantID, botID, memberAccountID string) (PrivateSession, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, s := range r.sessions {
		if s.TenantID == tenantID && s.TeamBotID == botID && s.MemberAccountID == memberAccountID {
			return s, nil
		}
	}
	now := time.Now().UTC()
	sess := PrivateSession{
		ID:              newID("tbsess"),
		TeamBotID:       botID,
		TenantID:        tenantID,
		MemberAccountID: memberAccountID,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	r.sessions[sess.ID] = sess
	return sess, nil
}

// GetPrivateSessionByID executes GetPrivateSessionByID against the in-memory Team Bot repository.
func (r *MemoryRepository) GetPrivateSessionByID(_ context.Context, tenantID, botID, sessionID string) (PrivateSession, bool, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	s, ok := r.sessions[sessionID]
	if !ok || s.TenantID != tenantID || s.TeamBotID != botID {
		return PrivateSession{}, false, nil
	}
	return s, true, nil
}

// CreatePrivateMessage executes CreatePrivateMessage against the in-memory Team Bot repository.
func (r *MemoryRepository) CreatePrivateMessage(_ context.Context, msg PrivateMessage) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	cp := msg
	cp.BodySealed = append([]byte(nil), msg.BodySealed...)
	cp.Body = "" // Never persist plaintext in repository storage.
	r.messages = append(r.messages, cp)
	if sess, ok := r.sessions[msg.SessionID]; ok {
		sess.UpdatedAt = msg.CreatedAt
		r.sessions[msg.SessionID] = sess
	}
	return nil
}

// ListPrivateMessages executes ListPrivateMessages against the in-memory Team Bot repository.
func (r *MemoryRepository) ListPrivateMessages(_ context.Context, tenantID, botID, memberAccountID string) ([]PrivateMessage, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]PrivateMessage, 0)
	for _, m := range r.messages {
		if m.TenantID == tenantID && m.TeamBotID == botID && m.MemberAccountID == memberAccountID {
			cp := m
			cp.BodySealed = append([]byte(nil), m.BodySealed...)
			out = append(out, cp)
		}
	}
	slices.SortFunc(out, func(a, b PrivateMessage) int {
		if a.CreatedAt.Before(b.CreatedAt) {
			return -1
		}
		if a.CreatedAt.After(b.CreatedAt) {
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out, nil
}

// ListAllPrivateMessagesForLeakGuard executes ListAllPrivateMessagesForLeakGuard against the in-memory Team Bot repository.
func (r *MemoryRepository) ListAllPrivateMessagesForLeakGuard(_ context.Context, tenantID, botID string) ([]PrivateMessage, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	byMember := make(map[string][]PrivateMessage)
	for _, m := range r.messages {
		if m.TenantID == tenantID && m.TeamBotID == botID && m.SenderRole == "member" {
			cp := m
			cp.BodySealed = append([]byte(nil), m.BodySealed...)
			byMember[m.MemberAccountID] = append(byMember[m.MemberAccountID], cp)
		}
	}
	out := make([]PrivateMessage, 0)
	for _, list := range byMember {
		slices.SortFunc(list, func(a, b PrivateMessage) int {
			if a.CreatedAt.After(b.CreatedAt) {
				return -1
			}
			if a.CreatedAt.Before(b.CreatedAt) {
				return 1
			}
			return strings.Compare(b.ID, a.ID)
		})
		if len(list) > leakGuardPerMemberLimit {
			list = list[:leakGuardPerMemberLimit]
		}
		out = append(out, list...)
	}
	return out, nil
}

// UpsertPrivateMemory executes UpsertPrivateMemory against the in-memory Team Bot repository.
func (r *MemoryRepository) UpsertPrivateMemory(_ context.Context, mem PrivateMemory) (PrivateMemory, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, existing := range r.memories {
		if existing.TenantID == mem.TenantID &&
			existing.TeamBotID == mem.TeamBotID &&
			existing.MemberAccountID == mem.MemberAccountID &&
			existing.MemoryKey == mem.MemoryKey {
			existing.ContentSealed = append([]byte(nil), mem.ContentSealed...)
			existing.Content = ""
			existing.UpdatedAt = mem.UpdatedAt
			r.memories[id] = existing
			cp := existing
			cp.ContentSealed = append([]byte(nil), existing.ContentSealed...)
			return cp, nil
		}
	}
	cp := mem
	cp.ContentSealed = append([]byte(nil), mem.ContentSealed...)
	cp.Content = ""
	r.memories[cp.ID] = cp
	ret := cp
	ret.ContentSealed = append([]byte(nil), cp.ContentSealed...)
	return ret, nil
}

// DeletePrivateMemory executes DeletePrivateMemory against the in-memory Team Bot repository.
func (r *MemoryRepository) DeletePrivateMemory(_ context.Context, tenantID, botID, memberAccountID, memoryID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	existing, ok := r.memories[memoryID]
	if !ok || existing.TenantID != tenantID || existing.TeamBotID != botID || existing.MemberAccountID != memberAccountID {
		return ErrNotFound
	}
	delete(r.memories, memoryID)
	return nil
}

// ListPrivateMemories executes ListPrivateMemories against the in-memory Team Bot repository.
func (r *MemoryRepository) ListPrivateMemories(_ context.Context, tenantID, botID, memberAccountID string) ([]PrivateMemory, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]PrivateMemory, 0)
	for _, m := range r.memories {
		if m.TenantID == tenantID && m.TeamBotID == botID && m.MemberAccountID == memberAccountID {
			cp := m
			cp.ContentSealed = append([]byte(nil), m.ContentSealed...)
			out = append(out, cp)
		}
	}
	slices.SortFunc(out, func(a, b PrivateMemory) int {
		if a.UpdatedAt.After(b.UpdatedAt) {
			return -1
		}
		if a.UpdatedAt.Before(b.UpdatedAt) {
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
	return out, nil
}

// ListAllPrivateMemoriesForLeakGuard executes ListAllPrivateMemoriesForLeakGuard against the in-memory Team Bot repository.
func (r *MemoryRepository) ListAllPrivateMemoriesForLeakGuard(_ context.Context, tenantID, botID string) ([]PrivateMemory, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	byMember := make(map[string][]PrivateMemory)
	for _, m := range r.memories {
		if m.TenantID == tenantID && m.TeamBotID == botID {
			cp := m
			cp.ContentSealed = append([]byte(nil), m.ContentSealed...)
			byMember[m.MemberAccountID] = append(byMember[m.MemberAccountID], cp)
		}
	}
	out := make([]PrivateMemory, 0)
	for _, list := range byMember {
		slices.SortFunc(list, func(a, b PrivateMemory) int {
			if a.UpdatedAt.After(b.UpdatedAt) {
				return -1
			}
			if a.UpdatedAt.Before(b.UpdatedAt) {
				return 1
			}
			return strings.Compare(b.ID, a.ID)
		})
		if len(list) > leakGuardPerMemberLimit {
			list = list[:leakGuardPerMemberLimit]
		}
		out = append(out, list...)
	}
	return out, nil
}

// UpsertPrivateConnector executes UpsertPrivateConnector against the in-memory Team Bot repository.
func (r *MemoryRepository) UpsertPrivateConnector(_ context.Context, conn PrivateConnector) (PrivateConnector, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, existing := range r.connectors {
		if existing.TenantID == conn.TenantID &&
			existing.TeamBotID == conn.TeamBotID &&
			existing.MemberAccountID == conn.MemberAccountID &&
			existing.ConnectorID == conn.ConnectorID {
			existing.ConnectorLabel = conn.ConnectorLabel
			existing.Scopes = cloneStrings(conn.Scopes)
			existing.UpdatedAt = conn.UpdatedAt
			r.connectors[id] = existing
			cp := existing
			cp.Scopes = cloneStrings(existing.Scopes)
			return cp, nil
		}
	}
	cp := conn
	cp.Scopes = cloneStrings(conn.Scopes)
	r.connectors[cp.ID] = cp
	ret := cp
	ret.Scopes = cloneStrings(cp.Scopes)
	return ret, nil
}

// DeletePrivateConnector executes DeletePrivateConnector against the in-memory Team Bot repository.
func (r *MemoryRepository) DeletePrivateConnector(_ context.Context, tenantID, botID, memberAccountID, connectorID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, existing := range r.connectors {
		if existing.TenantID == tenantID &&
			existing.TeamBotID == botID &&
			existing.MemberAccountID == memberAccountID &&
			(existing.ID == connectorID || existing.ConnectorID == connectorID) {
			delete(r.connectors, id)
			return nil
		}
	}
	return ErrNotFound
}

// ListPrivateConnectors executes ListPrivateConnectors against the in-memory Team Bot repository.
func (r *MemoryRepository) ListPrivateConnectors(_ context.Context, tenantID, botID, memberAccountID string) ([]PrivateConnector, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]PrivateConnector, 0)
	for _, c := range r.connectors {
		if c.TenantID == tenantID && c.TeamBotID == botID && c.MemberAccountID == memberAccountID {
			cp := c
			cp.Scopes = cloneStrings(c.Scopes)
			out = append(out, cp)
		}
	}
	slices.SortFunc(out, func(a, b PrivateConnector) int {
		return strings.Compare(a.ConnectorID, b.ConnectorID)
	})
	return out, nil
}

// ListAllPrivateConnectorsForLeakGuard executes ListAllPrivateConnectorsForLeakGuard against the in-memory Team Bot repository.
func (r *MemoryRepository) ListAllPrivateConnectorsForLeakGuard(_ context.Context, tenantID, botID string) ([]PrivateConnector, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]PrivateConnector, 0)
	for _, c := range r.connectors {
		if c.TenantID == tenantID && c.TeamBotID == botID {
			cp := c
			cp.Scopes = cloneStrings(c.Scopes)
			out = append(out, cp)
		}
	}
	return out, nil
}

// CreateKnowledgeContribution executes CreateKnowledgeContribution against the in-memory Team Bot repository.
func (r *MemoryRepository) CreateKnowledgeContribution(_ context.Context, c KnowledgeContribution) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	cp := c
	cp.Tags = cloneStrings(c.Tags)
	cp.PrivacyPrecheckWarnings = cloneStrings(c.PrivacyPrecheckWarnings)
	r.contributions[cp.ID] = cp
	return nil
}

// GetKnowledgeContribution executes GetKnowledgeContribution against the in-memory Team Bot repository.
func (r *MemoryRepository) GetKnowledgeContribution(_ context.Context, tenantID, botID, contributionID string) (KnowledgeContribution, bool, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	c, ok := r.contributions[contributionID]
	if !ok || c.TenantID != tenantID || c.TeamBotID != botID {
		return KnowledgeContribution{}, false, nil
	}
	cp := c
	cp.Tags = cloneStrings(c.Tags)
	cp.PrivacyPrecheckWarnings = cloneStrings(c.PrivacyPrecheckWarnings)
	return cp, true, nil
}

// ListKnowledgeContributions executes ListKnowledgeContributions against the in-memory Team Bot repository.
func (r *MemoryRepository) ListKnowledgeContributions(_ context.Context, tenantID, botID string) ([]KnowledgeContribution, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]KnowledgeContribution, 0)
	for _, c := range r.contributions {
		if c.TenantID == tenantID && c.TeamBotID == botID {
			cp := c
			cp.Tags = cloneStrings(c.Tags)
			cp.PrivacyPrecheckWarnings = cloneStrings(c.PrivacyPrecheckWarnings)
			out = append(out, cp)
		}
	}
	slices.SortFunc(out, func(a, b KnowledgeContribution) int {
		if a.CreatedAt.After(b.CreatedAt) {
			return -1
		}
		if a.CreatedAt.Before(b.CreatedAt) {
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
	return out, nil
}

// UpdateKnowledgeContribution executes UpdateKnowledgeContribution against the in-memory Team Bot repository.
func (r *MemoryRepository) UpdateKnowledgeContribution(_ context.Context, c KnowledgeContribution) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	existing, ok := r.contributions[c.ID]
	if !ok || existing.TenantID != c.TenantID || existing.TeamBotID != c.TeamBotID {
		return ErrNotFound
	}
	cp := c
	cp.Tags = cloneStrings(c.Tags)
	cp.PrivacyPrecheckWarnings = cloneStrings(c.PrivacyPrecheckWarnings)
	r.contributions[cp.ID] = cp
	return nil
}

// ReviewKnowledgeContributionAtomic atomically transitions a pending contribution
// and optionally promotes it into shared knowledge while incrementing knowledge_revision.
func (r *MemoryRepository) ReviewKnowledgeContributionAtomic(
	_ context.Context,
	c KnowledgeContribution,
	shared *SharedKnowledge,
	actorAccountID string,
	now time.Time,
) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	existing, ok := r.contributions[c.ID]
	if !ok || existing.TenantID != c.TenantID || existing.TeamBotID != c.TeamBotID {
		return 0, ErrNotFound
	}
	if existing.Status != ContributionStatusPending {
		return 0, ErrConflict
	}
	cp := c
	cp.Tags = cloneStrings(c.Tags)
	cp.PrivacyPrecheckWarnings = cloneStrings(c.PrivacyPrecheckWarnings)
	r.contributions[cp.ID] = cp

	bot, ok := r.bots[c.TeamBotID]
	if !ok || bot.TenantID != c.TenantID {
		return 0, ErrNotFound
	}
	if shared != nil {
		for _, prev := range r.shared {
			if prev.TenantID == shared.TenantID && prev.TeamBotID == shared.TeamBotID && prev.SourceContributionID == shared.SourceContributionID && shared.SourceContributionID != "" {
				return 0, ErrConflict
			}
		}
		sc := *shared
		sc.Tags = cloneStrings(shared.Tags)
		r.shared = append(r.shared, sc)
		bot.KnowledgeRevision++
		bot.UpdatedByAccountID = actorAccountID
		bot.UpdatedAt = now
		r.bots[bot.ID] = bot
	}
	return bot.KnowledgeRevision, nil
}

// CreateSharedKnowledge executes CreateSharedKnowledge against the in-memory Team Bot repository.
func (r *MemoryRepository) CreateSharedKnowledge(_ context.Context, k SharedKnowledge) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	cp := k
	cp.Tags = cloneStrings(k.Tags)
	r.shared = append(r.shared, cp)
	return nil
}

// ListSharedKnowledge executes ListSharedKnowledge against the in-memory Team Bot repository.
func (r *MemoryRepository) ListSharedKnowledge(_ context.Context, tenantID, botID string) ([]SharedKnowledge, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]SharedKnowledge, 0)
	for _, k := range r.shared {
		if k.TenantID == tenantID && k.TeamBotID == botID {
			cp := k
			cp.Tags = cloneStrings(k.Tags)
			out = append(out, cp)
		}
	}
	slices.SortFunc(out, func(a, b SharedKnowledge) int {
		if a.ApprovedAt.After(b.ApprovedAt) {
			return -1
		}
		if a.ApprovedAt.Before(b.ApprovedAt) {
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
	return out, nil
}

// RecordLeakAudit executes RecordLeakAudit against the in-memory Team Bot repository.
func (r *MemoryRepository) RecordLeakAudit(_ context.Context, evt LeakAuditEvent) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	cp := evt
	cp.DetectorKinds = cloneStrings(evt.DetectorKinds)
	r.leakAudits = append(r.leakAudits, cp)
	return nil
}

// ListLeakAudits executes ListLeakAudits against the in-memory Team Bot repository.
func (r *MemoryRepository) ListLeakAudits(_ context.Context, tenantID, botID string) ([]LeakAuditEvent, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]LeakAuditEvent, 0)
	for _, e := range r.leakAudits {
		if e.TenantID == tenantID && e.TeamBotID == botID {
			cp := e
			cp.DetectorKinds = cloneStrings(e.DetectorKinds)
			out = append(out, cp)
		}
	}
	slices.SortFunc(out, func(a, b LeakAuditEvent) int {
		if a.OccurredAt.After(b.OccurredAt) {
			return -1
		}
		if a.OccurredAt.Before(b.OccurredAt) {
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
	return out, nil
}
