package teambot

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

const (
	privateMessagesTable = "team_bot_private_messages"
	privateMemoriesTable = "team_bot_private_memories"
)

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,62}$`)

// OrgRegexRulesProvider optionally fetches Enterprise organization DLP regex rules.
type OrgRegexRulesProvider func(ctx context.Context, tenantID, orgID string) []policy.RegexRule

// PrivateReplyGenerator optionally generates a Team Bot 1:1 reply using ONLY shared
// bot assets plus the owning member's private context.
type PrivateReplyGenerator func(
	ctx context.Context,
	bot TeamBot,
	shared []SharedKnowledge,
	memories []PrivateMemory,
	connectors []PrivateConnector,
	history []PrivateMessage,
	userBody string,
) (string, error)

// ServiceOptions configures a Team Bot Service.
type ServiceOptions struct {
	Repo             Repository
	Keys             *MemberKeyDeriver
	Audit            AuditRecorder
	OrgRegexProvider OrgRegexRulesProvider
	ReplyGenerator   PrivateReplyGenerator
	Now              func() time.Time
}

// Service implements Enterprise Shared Team Bots with strict two-layer isolation,
// public-channel anti-leak enforcement, and admin-approved knowledge promotion.
type Service struct {
	repo             Repository
	keys             *MemberKeyDeriver
	audit            AuditRecorder
	orgRegexProvider OrgRegexRulesProvider
	replyGenerator   PrivateReplyGenerator
	now              func() time.Time
}

// NewService creates a Team Bot service.
func NewService(opts ServiceOptions) (*Service, error) {
	if opts.Repo == nil {
		return nil, fmt.Errorf("teambot repository is required")
	}
	if opts.Keys == nil {
		return nil, ErrSecretBoxUnavailable
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	return &Service{
		repo:             opts.Repo,
		keys:             opts.Keys,
		audit:            opts.Audit,
		orgRegexProvider: opts.OrgRegexProvider,
		replyGenerator:   opts.ReplyGenerator,
		now:              nowFn,
	}, nil
}

// PublishBotInput configures publishing a specialist role assistant as a shared Team Bot.
type PublishBotInput struct {
	SourceAgentActorID     string
	Slug                   string
	DisplayName            string
	Description            string
	VisibilityScope        string
	AllowedGroups          []string
	SharedInstructions     string
	SharedSkillIDs         []string
	SharedDocumentIDs      []string
	EnterpriseConnectorIDs []string
	LeakGuardMode          string
}

// UpdateBotInput updates shared Team Bot configuration (admin only).
type UpdateBotInput struct {
	DisplayName            *string
	Description            *string
	VisibilityScope        *string
	AllowedGroups          *[]string
	SharedInstructions     *string
	SharedSkillIDs         *[]string
	SharedDocumentIDs      *[]string
	EnterpriseConnectorIDs *[]string
	LeakGuardMode          *string
	Status                 *string
}

// SendPrivateMessageResult returns both the stored member message and the bot reply.
type SendPrivateMessageResult struct {
	SessionID     string
	MemberMessage PrivateMessage
	BotReply      PrivateMessage
}

// UpsertPrivateMemoryInput stores a personal preference memory for the calling member.
type UpsertPrivateMemoryInput struct {
	MemoryKey string
	Content   string
}

// UpsertPrivateConnectorInput binds a personal connector strictly to the calling member.
type UpsertPrivateConnectorInput struct {
	ConnectorID    string
	ConnectorLabel string
	Scopes         []string
}

// CheckPublicChannelInput validates a candidate multi-user Room utterance.
type CheckPublicChannelInput struct {
	RoomID            string
	CandidateBody     string
	RoomContextBodies []string
}

// SubmitContributionInput submits reusable workflow knowledge for admin review.
type SubmitContributionInput struct {
	Title           string
	Summary         string
	ContentMarkdown string
	Tags            []string
}

// ReviewContributionInput records an admin's approval or rejection of a contribution.
type ReviewContributionInput struct {
	Decision              string
	EditedContentMarkdown string
	ReviewNote            string
}

// KnowledgeListResult pairs approved shared knowledge with review queue entries.
type KnowledgeListResult struct {
	SharedKnowledge []SharedKnowledge
	Contributions   []KnowledgeContribution
}

// PublishBot publishes a specialist assistant as a shared Team Bot (admin-only).
func (s *Service) PublishBot(ctx context.Context, caller CallerContext, in PublishBotInput) (TeamBot, error) {
	if err := validateCaller(caller); err != nil {
		return TeamBot{}, err
	}
	if !caller.CanManage() || caller.IsAuditor() {
		return TeamBot{}, ErrForbidden
	}
	if err := validateTeamBotStrings(
		in.SourceAgentActorID, in.Slug, in.DisplayName, in.Description,
		in.VisibilityScope, in.SharedInstructions, in.LeakGuardMode,
	); err != nil {
		return TeamBot{}, err
	}
	if err := validateTeamBotStringLists(
		in.AllowedGroups, in.SharedSkillIDs, in.SharedDocumentIDs, in.EnterpriseConnectorIDs,
	); err != nil {
		return TeamBot{}, err
	}
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if !slugPattern.MatchString(slug) {
		return TeamBot{}, fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9_-]{1,62}$", ErrInvalidInput)
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" || utf8.RuneCountInString(displayName) > 120 {
		return TeamBot{}, fmt.Errorf("%w: display_name is required (1..120 chars)", ErrInvalidInput)
	}
	description := strings.TrimSpace(in.Description)
	if utf8.RuneCountInString(description) > 1000 {
		return TeamBot{}, fmt.Errorf("%w: description must be at most 1000 chars", ErrInvalidInput)
	}
	instructions := strings.TrimSpace(in.SharedInstructions)
	if instructions == "" || utf8.RuneCountInString(instructions) > 50000 {
		return TeamBot{}, fmt.Errorf("%w: shared_instructions is required", ErrInvalidInput)
	}
	scope := normalizeVisibility(in.VisibilityScope)
	if scope == "" {
		return TeamBot{}, fmt.Errorf("%w: invalid visibility_scope", ErrInvalidInput)
	}
	allowedGroups := normalizeStringList(in.AllowedGroups, true)
	if scope == VisibilityGroups && len(allowedGroups) == 0 {
		return TeamBot{}, fmt.Errorf("%w: allowed_groups must not be empty when visibility_scope is groups", ErrInvalidInput)
	}
	leakMode := strings.TrimSpace(in.LeakGuardMode)
	if leakMode == "" {
		leakMode = LeakGuardStrictBlock
	}
	if leakMode != LeakGuardStrictBlock && leakMode != LeakGuardRedactAndAudit {
		return TeamBot{}, fmt.Errorf("%w: invalid leak_guard_mode", ErrInvalidInput)
	}

	now := s.now()
	bot := TeamBot{
		ID:                     newID("tbot"),
		TenantID:               caller.TenantID,
		OrgID:                  strings.TrimSpace(caller.OrgID),
		SourceAgentActorID:     strings.TrimSpace(in.SourceAgentActorID),
		Slug:                   slug,
		DisplayName:            displayName,
		Description:            description,
		VisibilityScope:        scope,
		AllowedGroups:          allowedGroups,
		SharedInstructions:     instructions,
		SharedSkillIDs:         normalizeStringList(in.SharedSkillIDs, false),
		SharedDocumentIDs:      normalizeStringList(in.SharedDocumentIDs, false),
		EnterpriseConnectorIDs: normalizeStringList(in.EnterpriseConnectorIDs, false),
		LeakGuardMode:          leakMode,
		KnowledgeRevision:      1,
		Status:                 StatusActive,
		CreatedByAccountID:     caller.AccountID,
		UpdatedByAccountID:     caller.AccountID,
		CreatedAt:              now,
		UpdatedAt:              now,
	}
	if err := s.repo.CreateBot(ctx, bot); err != nil {
		return TeamBot{}, err
	}
	s.emitAudit(ctx, AuditEvent{
		OrgID:      bot.OrgID,
		TenantID:   bot.TenantID,
		Category:   "rbac",
		Action:     "team_bot.published",
		Outcome:    "success",
		Severity:   "info",
		Caller:     caller,
		TargetType: "team_bot",
		TargetID:   bot.ID,
		Metadata: map[string]any{
			"slug":             bot.Slug,
			"visibility_scope": bot.VisibilityScope,
			"allowed_groups":   bot.AllowedGroups,
			"leak_guard_mode":  bot.LeakGuardMode,
		},
	})
	return bot, nil
}

// UpdateBot updates shared Team Bot configuration (admin-only).
func (s *Service) UpdateBot(ctx context.Context, caller CallerContext, botID string, in UpdateBotInput) (TeamBot, error) {
	if err := validateCaller(caller); err != nil {
		return TeamBot{}, err
	}
	if !caller.CanManage() || caller.IsAuditor() {
		return TeamBot{}, ErrForbidden
	}
	if err := validateTeamBotStrings(botID); err != nil {
		return TeamBot{}, err
	}
	if err := validateTeamBotPtrStrings(in.DisplayName, in.Description, in.VisibilityScope, in.SharedInstructions, in.LeakGuardMode, in.Status); err != nil {
		return TeamBot{}, err
	}
	if err := validateTeamBotPtrStringLists(in.AllowedGroups, in.SharedSkillIDs, in.SharedDocumentIDs, in.EnterpriseConnectorIDs); err != nil {
		return TeamBot{}, err
	}
	bot, ok, err := s.repo.GetBot(ctx, caller.TenantID, botID)
	if err != nil {
		return TeamBot{}, err
	}
	if !ok {
		return TeamBot{}, ErrNotFound
	}
	if in.DisplayName != nil {
		v := strings.TrimSpace(*in.DisplayName)
		if v == "" || len([]rune(v)) > 120 {
			return TeamBot{}, fmt.Errorf("%w: display_name must be 1..120 chars", ErrInvalidInput)
		}
		bot.DisplayName = v
	}
	if in.Description != nil {
		v := strings.TrimSpace(*in.Description)
		if len([]rune(v)) > 1000 {
			return TeamBot{}, fmt.Errorf("%w: description too long", ErrInvalidInput)
		}
		bot.Description = v
	}
	if in.VisibilityScope != nil {
		v := normalizeVisibility(*in.VisibilityScope)
		if v == "" {
			return TeamBot{}, fmt.Errorf("%w: invalid visibility_scope", ErrInvalidInput)
		}
		bot.VisibilityScope = v
	}
	if in.AllowedGroups != nil {
		bot.AllowedGroups = normalizeStringList(*in.AllowedGroups, true)
	}
	if bot.VisibilityScope == VisibilityGroups && len(bot.AllowedGroups) == 0 {
		return TeamBot{}, fmt.Errorf("%w: allowed_groups required for groups visibility", ErrInvalidInput)
	}
	if in.SharedInstructions != nil {
		v := strings.TrimSpace(*in.SharedInstructions)
		if v == "" || len([]rune(v)) > 50000 {
			return TeamBot{}, fmt.Errorf("%w: shared_instructions required", ErrInvalidInput)
		}
		bot.SharedInstructions = v
	}
	if in.SharedSkillIDs != nil {
		bot.SharedSkillIDs = normalizeStringList(*in.SharedSkillIDs, false)
	}
	if in.SharedDocumentIDs != nil {
		bot.SharedDocumentIDs = normalizeStringList(*in.SharedDocumentIDs, false)
	}
	if in.EnterpriseConnectorIDs != nil {
		bot.EnterpriseConnectorIDs = normalizeStringList(*in.EnterpriseConnectorIDs, false)
	}
	if in.LeakGuardMode != nil {
		v := strings.TrimSpace(*in.LeakGuardMode)
		if v != LeakGuardStrictBlock && v != LeakGuardRedactAndAudit {
			return TeamBot{}, fmt.Errorf("%w: invalid leak_guard_mode", ErrInvalidInput)
		}
		bot.LeakGuardMode = v
	}
	if in.Status != nil {
		v := strings.TrimSpace(*in.Status)
		if v != StatusActive && v != StatusArchived {
			return TeamBot{}, fmt.Errorf("%w: invalid status", ErrInvalidInput)
		}
		bot.Status = v
	}
	bot.UpdatedByAccountID = caller.AccountID
	bot.UpdatedAt = s.now()
	if err := s.repo.UpdateBot(ctx, bot); err != nil {
		return TeamBot{}, err
	}
	s.emitAudit(ctx, AuditEvent{
		OrgID:      bot.OrgID,
		TenantID:   bot.TenantID,
		Category:   "rbac",
		Action:     "team_bot.updated",
		Outcome:    "success",
		Severity:   "info",
		Caller:     caller,
		TargetType: "team_bot",
		TargetID:   bot.ID,
		Metadata: map[string]any{
			"visibility_scope": bot.VisibilityScope,
			"leak_guard_mode":  bot.LeakGuardMode,
			"status":           bot.Status,
		},
	})
	return bot, nil
}

// ListBots lists Team Bots visible to the authenticated caller under RBAC.
func (s *Service) ListBots(ctx context.Context, caller CallerContext) ([]TeamBot, error) {
	if err := validateCaller(caller); err != nil {
		return nil, err
	}
	all, err := s.repo.ListBots(ctx, caller.TenantID)
	if err != nil {
		return nil, err
	}
	out := make([]TeamBot, 0, len(all))
	for _, b := range all {
		if canViewBot(caller, b) {
			out = append(out, b)
		}
	}
	return out, nil
}

// GetBot returns one shared Team Bot record if visible to the caller.
func (s *Service) GetBot(ctx context.Context, caller CallerContext, botID string) (TeamBot, error) {
	if err := validateCaller(caller); err != nil {
		return TeamBot{}, err
	}
	if err := validateTeamBotStrings(botID); err != nil {
		return TeamBot{}, err
	}
	bot, ok, err := s.repo.GetBot(ctx, caller.TenantID, botID)
	if err != nil {
		return TeamBot{}, err
	}
	if !ok {
		return TeamBot{}, ErrNotFound
	}
	if !canViewBot(caller, bot) {
		return TeamBot{}, ErrForbidden
	}
	return bot, nil
}

// GetPrivateSession returns the calling member's strictly private 1:1 session,
// encrypted-at-rest messages, preference memories, and personal connectors.
// Auditors are strictly denied. No caller can ever inspect another member's private context.
func (s *Service) GetPrivateSession(ctx context.Context, caller CallerContext, botID string) (PrivateSessionView, error) {
	bot, err := s.requirePrivateBotAccess(ctx, caller, botID)
	if err != nil {
		return PrivateSessionView{}, err
	}
	sess, err := s.repo.GetOrCreatePrivateSession(ctx, caller.TenantID, bot.ID, caller.AccountID)
	if err != nil {
		return PrivateSessionView{}, err
	}
	return s.hydratePrivateSession(ctx, caller, bot, sess)
}

// GetPrivateSessionByID enforces hard ownership verification when a session ID
// is looked up directly: even Bot creators, Owners, Admins, Security Admins, and
// Auditors are strictly rejected if they do not own the session.
func (s *Service) GetPrivateSessionByID(ctx context.Context, caller CallerContext, botID, sessionID string) (PrivateSessionView, error) {
	if err := validateCaller(caller); err != nil {
		return PrivateSessionView{}, err
	}
	if err := validateTeamBotStrings(botID, sessionID); err != nil {
		return PrivateSessionView{}, err
	}
	if caller.IsAuditor() {
		s.recordPrivateAccessDenied(ctx, caller, botID, sessionID, "auditor_blocked")
		return PrivateSessionView{}, ErrPrivateContextIsolated
	}
	bot, ok, err := s.repo.GetBot(ctx, caller.TenantID, botID)
	if err != nil {
		return PrivateSessionView{}, err
	}
	if !ok {
		return PrivateSessionView{}, ErrNotFound
	}
	sess, ok, err := s.repo.GetPrivateSessionByID(ctx, caller.TenantID, botID, sessionID)
	if err != nil {
		return PrivateSessionView{}, err
	}
	if !ok {
		return PrivateSessionView{}, ErrNotFound
	}
	if sess.MemberAccountID != caller.AccountID {
		s.recordPrivateAccessDenied(ctx, caller, botID, sessionID, "cross_member_or_admin_blocked")
		return PrivateSessionView{}, ErrPrivateContextIsolated
	}
	if !canViewBot(caller, bot) {
		return PrivateSessionView{}, ErrForbidden
	}
	return s.hydratePrivateSession(ctx, caller, bot, sess)
}

// SendPrivateMessage appends an encrypted 1:1 message strictly to the calling
// member's private session and produces an isolated bot reply.
func (s *Service) SendPrivateMessage(ctx context.Context, caller CallerContext, botID, body string) (SendPrivateMessageResult, error) {
	bot, err := s.requirePrivateBotAccess(ctx, caller, botID)
	if err != nil {
		return SendPrivateMessageResult{}, err
	}
	if err := validateTeamBotStrings(body); err != nil {
		return SendPrivateMessageResult{}, err
	}
	trimmed := strings.TrimSpace(body)
	if trimmed == "" || len([]rune(trimmed)) > 32000 {
		return SendPrivateMessageResult{}, fmt.Errorf("%w: message body must be 1..32000 chars", ErrInvalidInput)
	}
	sess, err := s.repo.GetOrCreatePrivateSession(ctx, caller.TenantID, bot.ID, caller.AccountID)
	if err != nil {
		return SendPrivateMessageResult{}, err
	}
	now := s.now()
	memberMsgID := newID("tbmsg")
	sealedMember, err := s.keys.SealPrivateText(caller.TenantID, bot.ID, caller.AccountID, privateMessagesTable, memberMsgID, "body", trimmed)
	if err != nil {
		return SendPrivateMessageResult{}, err
	}
	memberMsg := PrivateMessage{
		ID:              memberMsgID,
		SessionID:       sess.ID,
		TeamBotID:       bot.ID,
		TenantID:        caller.TenantID,
		MemberAccountID: caller.AccountID,
		SenderRole:      "member",
		BodySealed:      sealedMember,
		Body:            trimmed,
		CreatedAt:       now,
	}
	if err := s.repo.CreatePrivateMessage(ctx, memberMsg); err != nil {
		return SendPrivateMessageResult{}, err
	}

	// Build reply strictly from Layer 1 (shared) + THIS caller's Layer 2 (private).
	shared, _ := s.repo.ListSharedKnowledge(ctx, caller.TenantID, bot.ID)
	view, _ := s.hydratePrivateSession(ctx, caller, bot, sess)

	replyText := ""
	if s.replyGenerator != nil {
		gen, genErr := s.replyGenerator(ctx, bot, shared, view.Memories, view.Connectors, view.Messages, trimmed)
		if genErr == nil && strings.TrimSpace(gen) != "" {
			replyText = strings.TrimSpace(gen)
		}
	}
	if replyText == "" {
		replyText = buildDefaultPrivateReply(bot, shared, view.Memories, view.Connectors)
	}

	replyTime := s.now()
	if !replyTime.After(now) {
		replyTime = now.Add(time.Millisecond)
	}
	botMsgID := newID("tbmsg")
	sealedBot, err := s.keys.SealPrivateText(caller.TenantID, bot.ID, caller.AccountID, privateMessagesTable, botMsgID, "body", replyText)
	if err != nil {
		return SendPrivateMessageResult{}, err
	}
	botMsg := PrivateMessage{
		ID:              botMsgID,
		SessionID:       sess.ID,
		TeamBotID:       bot.ID,
		TenantID:        caller.TenantID,
		MemberAccountID: caller.AccountID,
		SenderRole:      "bot",
		BodySealed:      sealedBot,
		Body:            replyText,
		CreatedAt:       replyTime,
	}
	if err := s.repo.CreatePrivateMessage(ctx, botMsg); err != nil {
		return SendPrivateMessageResult{}, err
	}
	return SendPrivateMessageResult{
		SessionID:     sess.ID,
		MemberMessage: memberMsg,
		BotReply:      botMsg,
	}, nil
}

// UpsertPrivateMemory encrypts and stores a personal preference memory strictly for the calling member.
func (s *Service) UpsertPrivateMemory(ctx context.Context, caller CallerContext, botID string, in UpsertPrivateMemoryInput) (PrivateMemory, error) {
	bot, err := s.requirePrivateBotAccess(ctx, caller, botID)
	if err != nil {
		return PrivateMemory{}, err
	}
	if err := validateTeamBotStrings(in.MemoryKey, in.Content); err != nil {
		return PrivateMemory{}, err
	}
	memKey := strings.TrimSpace(in.MemoryKey)
	content := strings.TrimSpace(in.Content)
	if memKey == "" || len([]rune(memKey)) > 120 || content == "" || len([]rune(content)) > 8000 {
		return PrivateMemory{}, fmt.Errorf("%w: valid memory_key and content are required", ErrInvalidInput)
	}
	now := s.now()
	sealed, err := s.keys.SealPrivateText(caller.TenantID, bot.ID, caller.AccountID, privateMemoriesTable, memoryAADEntity(memKey), "content", content)
	if err != nil {
		return PrivateMemory{}, err
	}
	stored, err := s.repo.UpsertPrivateMemory(ctx, PrivateMemory{
		ID:              newID("tbmem"),
		TeamBotID:       bot.ID,
		TenantID:        caller.TenantID,
		MemberAccountID: caller.AccountID,
		MemoryKey:       memKey,
		ContentSealed:   sealed,
		CreatedAt:       now,
		UpdatedAt:       now,
	})
	if err != nil {
		return PrivateMemory{}, err
	}
	stored.Content = content
	return stored, nil
}

// DeletePrivateMemory removes a personal preference memory strictly owned by the calling member.
func (s *Service) DeletePrivateMemory(ctx context.Context, caller CallerContext, botID, memoryID string) error {
	bot, err := s.requirePrivateBotAccess(ctx, caller, botID)
	if err != nil {
		return err
	}
	if err := validateTeamBotStrings(memoryID); err != nil {
		return err
	}
	return s.repo.DeletePrivateMemory(ctx, caller.TenantID, bot.ID, caller.AccountID, strings.TrimSpace(memoryID))
}

// UpsertPrivateConnector binds a personal connector strictly to the calling member's 1:1 sessions.
func (s *Service) UpsertPrivateConnector(ctx context.Context, caller CallerContext, botID string, in UpsertPrivateConnectorInput) (PrivateConnector, error) {
	bot, err := s.requirePrivateBotAccess(ctx, caller, botID)
	if err != nil {
		return PrivateConnector{}, err
	}
	if err := validateTeamBotStrings(in.ConnectorID, in.ConnectorLabel); err != nil {
		return PrivateConnector{}, err
	}
	if err := validateTeamBotStringLists(in.Scopes); err != nil {
		return PrivateConnector{}, err
	}
	connID := strings.TrimSpace(in.ConnectorID)
	label := strings.TrimSpace(in.ConnectorLabel)
	if connID == "" || len([]rune(connID)) > 128 || label == "" || len([]rune(label)) > 120 {
		return PrivateConnector{}, fmt.Errorf("%w: connector_id and connector_label are required", ErrInvalidInput)
	}
	now := s.now()
	return s.repo.UpsertPrivateConnector(ctx, PrivateConnector{
		ID:              newID("tbconn"),
		TeamBotID:       bot.ID,
		TenantID:        caller.TenantID,
		MemberAccountID: caller.AccountID,
		ConnectorID:     connID,
		ConnectorLabel:  label,
		Scopes:          normalizeStringList(in.Scopes, false),
		CreatedAt:       now,
		UpdatedAt:       now,
	})
}

// DeletePrivateConnector unbinds a personal connector strictly owned by the calling member.
func (s *Service) DeletePrivateConnector(ctx context.Context, caller CallerContext, botID, connectorID string) error {
	bot, err := s.requirePrivateBotAccess(ctx, caller, botID)
	if err != nil {
		return err
	}
	if err := validateTeamBotStrings(connectorID); err != nil {
		return err
	}
	return s.repo.DeletePrivateConnector(ctx, caller.TenantID, bot.ID, caller.AccountID, strings.TrimSpace(connectorID))
}

// CheckPublicChannelMessage evaluates a candidate public Room/channel utterance
// against every member's encrypted 1:1 chats, private preference memories, personal
// connectors, built-in secrets, and Enterprise DLP regex rules.
// Restricted to organization admins; live cross-member leak protection runs inside
// agentsendmessage.Service.Send via CheckAgentPublicRoomMessage.
// Private member snippets and identities NEVER leave this function or appear in logs.
func (s *Service) CheckPublicChannelMessage(ctx context.Context, caller CallerContext, botID string, in CheckPublicChannelInput) (PublicChannelCheckResult, error) {
	if err := validateCaller(caller); err != nil {
		return PublicChannelCheckResult{}, err
	}
	if !caller.CanManage() || caller.IsAuditor() {
		return PublicChannelCheckResult{}, ErrForbidden
	}
	if err := validateTeamBotStrings(botID, in.RoomID, in.CandidateBody); err != nil {
		return PublicChannelCheckResult{}, err
	}
	if err := validateTeamBotStringLists(in.RoomContextBodies); err != nil {
		return PublicChannelCheckResult{}, err
	}
	bot, ok, err := s.repo.GetBot(ctx, caller.TenantID, botID)
	if err != nil {
		return PublicChannelCheckResult{}, err
	}
	if !ok {
		return PublicChannelCheckResult{}, ErrNotFound
	}
	if !canViewBot(caller, bot) {
		return PublicChannelCheckResult{}, ErrForbidden
	}
	res, evt, err := s.evaluatePublicChannel(ctx, bot, in)
	if err != nil {
		return PublicChannelCheckResult{}, err
	}
	if evt != nil {
		if err := s.repo.RecordLeakAudit(ctx, *evt); err != nil {
			return PublicChannelCheckResult{}, fmt.Errorf("record team bot leak audit: %w", err)
		}
		s.emitPublicChannelLeakAudit(ctx, bot, caller, *evt)
	}
	return res, nil
}

// CheckAgentPublicRoomMessage is hooked directly into TeamHub's Agent Send Message
// pipeline so any live Team Bot utterance in a multi-user Room runs the
// Public-Channel Anti-Leak Guard automatically before message delivery.
func (s *Service) CheckAgentPublicRoomMessage(
	ctx context.Context,
	tenantID, agentActorID, roomID, candidateBody string,
) (sanitizedBody string, modified bool, err error) {
	if s == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(agentActorID) == "" {
		return candidateBody, false, nil
	}
	if err := validateTeamBotStrings(tenantID, agentActorID); err != nil {
		return "", false, err
	}
	bot, ok, lookupErr := s.repo.GetBotBySourceAgent(ctx, tenantID, agentActorID)
	if lookupErr != nil {
		return "", false, lookupErr
	}
	if !ok {
		return candidateBody, false, nil
	}
	caller := CallerContext{
		TenantID: tenantID,
		OrgID:    bot.OrgID,
		ActorID:  agentActorID,
		OrgRole:  RoleMember,
	}
	res, evt, checkErr := s.evaluatePublicChannel(ctx, bot, CheckPublicChannelInput{
		RoomID:        roomID,
		CandidateBody: candidateBody,
	})
	if checkErr != nil {
		return "", false, checkErr
	}
	if evt != nil {
		if auditErr := s.repo.RecordLeakAudit(ctx, *evt); auditErr != nil {
			return "", false, fmt.Errorf("record team bot leak audit: %w", auditErr)
		}
		s.emitPublicChannelLeakAudit(ctx, bot, caller, *evt)
	}
	if !res.Allowed {
		return "", false, ErrPublicChannelLeakBlocked
	}
	if res.Action == LeakActionRedacted {
		return res.SanitizedBody, true, nil
	}
	return candidateBody, false, nil
}

func (s *Service) evaluatePublicChannel(
	ctx context.Context,
	bot TeamBot,
	in CheckPublicChannelInput,
) (PublicChannelCheckResult, *LeakAuditEvent, error) {
	roomID := strings.TrimSpace(in.RoomID)
	if len([]rune(roomID)) > 128 || !utf8.ValidString(roomID) || strings.ContainsRune(roomID, 0) {
		return PublicChannelCheckResult{}, nil, fmt.Errorf("%w: room_id must be valid UTF-8 of at most 128 characters", ErrInvalidInput)
	}
	if strings.TrimSpace(in.CandidateBody) == "" || len([]rune(in.CandidateBody)) > 50000 ||
		!utf8.ValidString(in.CandidateBody) || strings.ContainsRune(in.CandidateBody, 0) {
		return PublicChannelCheckResult{}, nil, fmt.Errorf("%w: candidate_body is required", ErrInvalidInput)
	}
	corpora, err := s.loadAllPrivateCorporaForGuard(ctx, bot.TenantID, bot.ID)
	if err != nil {
		return PublicChannelCheckResult{}, nil, err
	}
	shared, err := s.repo.ListSharedKnowledge(ctx, bot.TenantID, bot.ID)
	if err != nil {
		return PublicChannelCheckResult{}, nil, err
	}
	approvedTexts := make([]string, 0, len(shared)+1)
	approvedTexts = append(approvedTexts, bot.SharedInstructions)
	for _, k := range shared {
		approvedTexts = append(approvedTexts, k.Title+"\n"+k.Summary+"\n"+k.ContentMarkdown)
	}
	var orgRules []policy.RegexRule
	if s.orgRegexProvider != nil {
		orgRules = s.orgRegexProvider(ctx, bot.TenantID, bot.OrgID)
	}

	res := EvaluatePublicChannelLeak(LeakGuardInput{
		CandidateBody:      in.CandidateBody,
		Mode:               bot.LeakGuardMode,
		RoomContextBodies:  in.RoomContextBodies,
		ApprovedSharedText: approvedTexts,
		PrivateCorpora:     corpora,
		OrgRegexRules:      orgRules,
	})

	if res.Action == LeakActionBlocked || res.Action == LeakActionRedacted {
		evt := &LeakAuditEvent{
			ID:                   newID("tbleak"),
			TeamBotID:            bot.ID,
			TenantID:             bot.TenantID,
			RoomID:               roomID,
			Action:               res.Action,
			DetectorKinds:        res.DetectorKinds,
			MatchCount:           res.MatchCount,
			ProtectedMemberCount: res.ProtectedMemberCount,
			OccurredAt:           s.now(),
		}
		return res, evt, nil
	}
	return res, nil, nil
}

func (s *Service) emitPublicChannelLeakAudit(ctx context.Context, bot TeamBot, caller CallerContext, evt LeakAuditEvent) {
	s.emitAudit(ctx, AuditEvent{
		OrgID:      bot.OrgID,
		TenantID:   bot.TenantID,
		Category:   "policy",
		Action:     "team_bot.public_channel_leak_prevented",
		Outcome:    "blocked",
		Severity:   "warn",
		Caller:     caller,
		TargetType: "team_bot",
		TargetID:   bot.ID,
		Metadata: map[string]any{
			"room_id":                evt.RoomID,
			"action":                 evt.Action,
			"detector_kinds":         evt.DetectorKinds,
			"match_count":            evt.MatchCount,
			"protected_member_count": evt.ProtectedMemberCount,
		},
	})
}

// ListKnowledge lists admin-approved shared team knowledge and review queue contributions.
func (s *Service) ListKnowledge(ctx context.Context, caller CallerContext, botID string) (KnowledgeListResult, error) {
	bot, err := s.GetBot(ctx, caller, botID)
	if err != nil {
		return KnowledgeListResult{}, err
	}
	shared, err := s.repo.ListSharedKnowledge(ctx, caller.TenantID, bot.ID)
	if err != nil {
		return KnowledgeListResult{}, err
	}
	allContribs, err := s.repo.ListKnowledgeContributions(ctx, caller.TenantID, bot.ID)
	if err != nil {
		return KnowledgeListResult{}, err
	}
	visibleContribs := make([]KnowledgeContribution, 0, len(allContribs))
	for _, c := range allContribs {
		if caller.IsAuditor() {
			if !c.PrivacyPrecheckPassed || c.Status != ContributionStatusApproved {
				c.ContentMarkdown = "[REDACTED_PENDING_PRIVACY_REVIEW]"
				c.Summary = ""
			}
			visibleContribs = append(visibleContribs, c)
			continue
		}
		if caller.CanManage() || c.ContributorAccountID == caller.AccountID || c.Status == ContributionStatusApproved {
			visibleContribs = append(visibleContribs, c)
		}
	}
	return KnowledgeListResult{
		SharedKnowledge: shared,
		Contributions:   visibleContribs,
	}, nil
}

// SubmitKnowledgeContribution submits a member's generalized workflow experience
// into pending_approval; it NEVER becomes shared knowledge without admin approval.
func (s *Service) SubmitKnowledgeContribution(ctx context.Context, caller CallerContext, botID string, in SubmitContributionInput) (KnowledgeContribution, error) {
	bot, err := s.requirePrivateBotAccess(ctx, caller, botID)
	if err != nil {
		return KnowledgeContribution{}, err
	}
	if err := validateTeamBotStrings(in.Title, in.Summary, in.ContentMarkdown); err != nil {
		return KnowledgeContribution{}, err
	}
	if err := validateTeamBotStringLists(in.Tags); err != nil {
		return KnowledgeContribution{}, err
	}
	title := strings.TrimSpace(in.Title)
	content := strings.TrimSpace(in.ContentMarkdown)
	summary := strings.TrimSpace(in.Summary)
	if title == "" || len([]rune(title)) > 160 || content == "" || len([]rune(content)) > 32000 || len([]rune(summary)) > 500 {
		return KnowledgeContribution{}, fmt.Errorf("%w: title and content_markdown are required", ErrInvalidInput)
	}

	// Precheck strictly against THIS contributor's own private context + org DLP rules
	// (never exposing other members' private context through precheck side channels).
	ownCorpus, err := s.loadMemberPrivateCorpus(ctx, bot.TenantID, bot.ID, caller.AccountID)
	if err != nil {
		return KnowledgeContribution{}, err
	}
	var orgRules []policy.RegexRule
	if s.orgRegexProvider != nil {
		orgRules = s.orgRegexProvider(ctx, bot.TenantID, bot.OrgID)
	}
	passed, warnings := PrecheckKnowledgeContribution(content, []MemberPrivateCorpus{ownCorpus}, orgRules)

	now := s.now()
	contrib := KnowledgeContribution{
		ID:                      newID("tbkc"),
		TeamBotID:               bot.ID,
		TenantID:                bot.TenantID,
		ContributorAccountID:    caller.AccountID,
		Title:                   title,
		Summary:                 summary,
		ContentMarkdown:         content,
		Tags:                    normalizeStringList(in.Tags, true),
		Status:                  ContributionStatusPending,
		PrivacyPrecheckPassed:   passed,
		PrivacyPrecheckWarnings: warnings,
		CreatedAt:               now,
		UpdatedAt:               now,
	}
	if err := s.repo.CreateKnowledgeContribution(ctx, contrib); err != nil {
		return KnowledgeContribution{}, err
	}
	s.emitAudit(ctx, AuditEvent{
		OrgID:      bot.OrgID,
		TenantID:   bot.TenantID,
		Category:   "policy",
		Action:     "team_bot.knowledge_submitted",
		Outcome:    "success",
		Severity:   "info",
		Caller:     caller,
		TargetType: "team_bot_knowledge_contribution",
		TargetID:   contrib.ID,
		Metadata: map[string]any{
			"team_bot_id":             bot.ID,
			"privacy_precheck_passed": passed,
			"warning_count":           len(warnings),
		},
	})
	return contrib, nil
}

// ReviewKnowledgeContribution approves (promoting into shared team knowledge and
// bumping knowledge_revision) or rejects a pending contribution. Strictly admin-only.
func (s *Service) ReviewKnowledgeContribution(
	ctx context.Context,
	caller CallerContext,
	botID, contributionID string,
	in ReviewContributionInput,
) (KnowledgeContribution, *SharedKnowledge, error) {
	if err := validateCaller(caller); err != nil {
		return KnowledgeContribution{}, nil, err
	}
	if !caller.CanManage() || caller.IsAuditor() {
		return KnowledgeContribution{}, nil, ErrForbidden
	}
	if err := validateTeamBotStrings(botID, contributionID, in.Decision, in.EditedContentMarkdown, in.ReviewNote); err != nil {
		return KnowledgeContribution{}, nil, err
	}
	bot, ok, err := s.repo.GetBot(ctx, caller.TenantID, botID)
	if err != nil {
		return KnowledgeContribution{}, nil, err
	}
	if !ok {
		return KnowledgeContribution{}, nil, ErrNotFound
	}
	contrib, ok, err := s.repo.GetKnowledgeContribution(ctx, caller.TenantID, bot.ID, contributionID)
	if err != nil {
		return KnowledgeContribution{}, nil, err
	}
	if !ok {
		return KnowledgeContribution{}, nil, ErrNotFound
	}
	if contrib.Status != ContributionStatusPending {
		return KnowledgeContribution{}, nil, fmt.Errorf("%w: contribution is already %s", ErrConflict, contrib.Status)
	}
	decision := strings.ToLower(strings.TrimSpace(in.Decision))
	if decision != "approve" && decision != "reject" {
		return KnowledgeContribution{}, nil, fmt.Errorf("%w: decision must be approve or reject", ErrInvalidInput)
	}
	reviewNote := strings.TrimSpace(in.ReviewNote)
	if len([]rune(reviewNote)) > 500 {
		return KnowledgeContribution{}, nil, fmt.Errorf("%w: review_note too long", ErrInvalidInput)
	}

	now := s.now()
	contrib.ReviewedByAccountID = caller.AccountID
	contrib.ReviewNote = reviewNote
	contrib.ReviewedAt = &now
	contrib.UpdatedAt = now

	var promoted *SharedKnowledge
	if decision == "approve" {
		finalMarkdown := contrib.ContentMarkdown
		if edited := strings.TrimSpace(in.EditedContentMarkdown); edited != "" {
			if len([]rune(edited)) > 32000 {
				return KnowledgeContribution{}, nil, fmt.Errorf("%w: edited_content_markdown too long", ErrInvalidInput)
			}
			finalMarkdown = edited
		}
		contrib.Status = ContributionStatusApproved
		entry := SharedKnowledge{
			ID:                   newID("tbsk"),
			TeamBotID:            bot.ID,
			TenantID:             bot.TenantID,
			SourceContributionID: contrib.ID,
			Title:                contrib.Title,
			Summary:              contrib.Summary,
			ContentMarkdown:      finalMarkdown,
			Tags:                 contrib.Tags,
			ApprovedByAccountID:  caller.AccountID,
			ApprovedAt:           now,
			CreatedAt:            now,
		}
		promoted = &entry
	} else {
		contrib.Status = ContributionStatusRejected
	}

	newRev, err := s.repo.ReviewKnowledgeContributionAtomic(ctx, contrib, promoted, caller.AccountID, now)
	if err != nil {
		return KnowledgeContribution{}, nil, err
	}
	if newRev > 0 {
		bot.KnowledgeRevision = newRev
	}

	s.emitAudit(ctx, AuditEvent{
		OrgID:      bot.OrgID,
		TenantID:   bot.TenantID,
		Category:   "policy",
		Action:     "team_bot.knowledge_" + decision + "d",
		Outcome:    "success",
		Severity:   "info",
		Caller:     caller,
		TargetType: "team_bot_knowledge_contribution",
		TargetID:   contrib.ID,
		Metadata: map[string]any{
			"team_bot_id":        bot.ID,
			"decision":           decision,
			"knowledge_revision": bot.KnowledgeRevision,
		},
	})
	return contrib, promoted, nil
}

// ListLeakAudits returns zero-plaintext public-channel leak prevention telemetry
// strictly to admins and read-only auditors.
func (s *Service) ListLeakAudits(ctx context.Context, caller CallerContext, botID string) ([]LeakAuditEvent, error) {
	if err := validateCaller(caller); err != nil {
		return nil, err
	}
	if !caller.CanManage() && !caller.IsAuditor() {
		return nil, ErrForbidden
	}
	if err := validateTeamBotStrings(botID); err != nil {
		return nil, err
	}
	if _, ok, err := s.repo.GetBot(ctx, caller.TenantID, botID); err != nil {
		return nil, err
	} else if !ok {
		return nil, ErrNotFound
	}
	return s.repo.ListLeakAudits(ctx, caller.TenantID, botID)
}

func (s *Service) requirePrivateBotAccess(ctx context.Context, caller CallerContext, botID string) (TeamBot, error) {
	if err := validateCaller(caller); err != nil {
		return TeamBot{}, err
	}
	if err := validateTeamBotStrings(botID); err != nil {
		return TeamBot{}, err
	}
	if caller.IsAuditor() {
		s.recordPrivateAccessDenied(ctx, caller, botID, "", "auditor_blocked")
		return TeamBot{}, ErrPrivateContextIsolated
	}
	bot, ok, err := s.repo.GetBot(ctx, caller.TenantID, botID)
	if err != nil {
		return TeamBot{}, err
	}
	if !ok {
		return TeamBot{}, ErrNotFound
	}
	if !canViewBot(caller, bot) {
		return TeamBot{}, ErrForbidden
	}
	if bot.Status != StatusActive {
		return TeamBot{}, ErrBotArchived
	}
	return bot, nil
}

func (s *Service) hydratePrivateSession(ctx context.Context, caller CallerContext, bot TeamBot, sess PrivateSession) (PrivateSessionView, error) {
	rawMsgs, err := s.repo.ListPrivateMessages(ctx, caller.TenantID, bot.ID, caller.AccountID)
	if err != nil {
		return PrivateSessionView{}, err
	}
	msgs := make([]PrivateMessage, 0, len(rawMsgs))
	for _, m := range rawMsgs {
		plain, openErr := s.keys.OpenPrivateText(caller.TenantID, bot.ID, caller.AccountID, privateMessagesTable, m.ID, "body", m.BodySealed)
		if openErr != nil {
			return PrivateSessionView{}, ErrPrivateContextIsolated
		}
		m.Body = plain
		m.BodySealed = nil
		msgs = append(msgs, m)
	}

	rawMems, err := s.repo.ListPrivateMemories(ctx, caller.TenantID, bot.ID, caller.AccountID)
	if err != nil {
		return PrivateSessionView{}, err
	}
	mems := make([]PrivateMemory, 0, len(rawMems))
	for _, m := range rawMems {
		plain, openErr := s.keys.OpenPrivateText(caller.TenantID, bot.ID, caller.AccountID, privateMemoriesTable, memoryAADEntity(m.MemoryKey), "content", m.ContentSealed)
		if openErr != nil {
			return PrivateSessionView{}, ErrPrivateContextIsolated
		}
		m.Content = plain
		m.ContentSealed = nil
		mems = append(mems, m)
	}

	conns, err := s.repo.ListPrivateConnectors(ctx, caller.TenantID, bot.ID, caller.AccountID)
	if err != nil {
		return PrivateSessionView{}, err
	}
	return PrivateSessionView{
		SessionID:          sess.ID,
		TeamBotID:          bot.ID,
		EncryptedAtRest:    true,
		AdminAccessBlocked: true,
		Messages:           msgs,
		Memories:           mems,
		Connectors:         conns,
	}, nil
}

func (s *Service) loadAllPrivateCorporaForGuard(ctx context.Context, tenantID, botID string) ([]MemberPrivateCorpus, error) {
	msgs, err := s.repo.ListAllPrivateMessagesForLeakGuard(ctx, tenantID, botID)
	if err != nil {
		return nil, err
	}
	mems, err := s.repo.ListAllPrivateMemoriesForLeakGuard(ctx, tenantID, botID)
	if err != nil {
		return nil, err
	}
	conns, err := s.repo.ListAllPrivateConnectorsForLeakGuard(ctx, tenantID, botID)
	if err != nil {
		return nil, err
	}
	byMember := map[string]*MemberPrivateCorpus{}
	ensure := func(memberID string) *MemberPrivateCorpus {
		c, ok := byMember[memberID]
		if !ok {
			c = &MemberPrivateCorpus{MemberAccountID: memberID}
			byMember[memberID] = c
		}
		return c
	}
	for _, m := range msgs {
		if m.SenderRole != "member" {
			continue
		}
		plain, openErr := s.keys.OpenPrivateText(tenantID, botID, m.MemberAccountID, privateMessagesTable, m.ID, "body", m.BodySealed)
		if openErr != nil {
			continue
		}
		ensure(m.MemberAccountID).ChatBodies = append(ensure(m.MemberAccountID).ChatBodies, plain)
	}
	for _, m := range mems {
		plain, openErr := s.keys.OpenPrivateText(tenantID, botID, m.MemberAccountID, privateMemoriesTable, memoryAADEntity(m.MemoryKey), "content", m.ContentSealed)
		if openErr != nil {
			continue
		}
		ensure(m.MemberAccountID).Memories = append(ensure(m.MemberAccountID).Memories, plain)
	}
	for _, c := range conns {
		entry := ensure(c.MemberAccountID)
		entry.ConnectorIDs = append(entry.ConnectorIDs, c.ConnectorID)
		entry.ConnectorLabels = append(entry.ConnectorLabels, c.ConnectorLabel)
	}
	out := make([]MemberPrivateCorpus, 0, len(byMember))
	for _, corpus := range byMember {
		out = append(out, *corpus)
	}
	return out, nil
}

func (s *Service) loadMemberPrivateCorpus(ctx context.Context, tenantID, botID, memberAccountID string) (MemberPrivateCorpus, error) {
	corpus := MemberPrivateCorpus{MemberAccountID: memberAccountID}
	msgs, err := s.repo.ListPrivateMessages(ctx, tenantID, botID, memberAccountID)
	if err != nil {
		return corpus, err
	}
	for _, m := range msgs {
		if m.SenderRole != "member" {
			continue
		}
		plain, openErr := s.keys.OpenPrivateText(tenantID, botID, memberAccountID, privateMessagesTable, m.ID, "body", m.BodySealed)
		if openErr == nil {
			corpus.ChatBodies = append(corpus.ChatBodies, plain)
		}
	}
	mems, err := s.repo.ListPrivateMemories(ctx, tenantID, botID, memberAccountID)
	if err != nil {
		return corpus, err
	}
	for _, m := range mems {
		plain, openErr := s.keys.OpenPrivateText(tenantID, botID, memberAccountID, privateMemoriesTable, memoryAADEntity(m.MemoryKey), "content", m.ContentSealed)
		if openErr == nil {
			corpus.Memories = append(corpus.Memories, plain)
		}
	}
	conns, err := s.repo.ListPrivateConnectors(ctx, tenantID, botID, memberAccountID)
	if err != nil {
		return corpus, err
	}
	for _, c := range conns {
		corpus.ConnectorIDs = append(corpus.ConnectorIDs, c.ConnectorID)
		corpus.ConnectorLabels = append(corpus.ConnectorLabels, c.ConnectorLabel)
	}
	return corpus, nil
}

func (s *Service) recordPrivateAccessDenied(ctx context.Context, caller CallerContext, botID, sessionID, reason string) {
	s.emitAudit(ctx, AuditEvent{
		OrgID:      caller.OrgID,
		TenantID:   caller.TenantID,
		Category:   "rbac",
		Action:     "team_bot.private_context_access_denied",
		Outcome:    "denied",
		Severity:   "warn",
		Caller:     caller,
		TargetType: "team_bot_private_session",
		TargetID:   sessionID,
		Metadata: map[string]any{
			"team_bot_id": botID,
			"reason":      reason,
			"caller_role": caller.OrgRole,
		},
	})
}

func (s *Service) emitAudit(ctx context.Context, evt AuditEvent) {
	if s.audit != nil {
		s.audit(ctx, evt)
	}
}

func canViewBot(caller CallerContext, bot TeamBot) bool {
	if caller.CanManage() || caller.IsAuditor() {
		return true
	}
	if bot.Status != StatusActive {
		return false
	}
	if bot.VisibilityScope == VisibilityOrganization {
		return true
	}
	if bot.VisibilityScope == VisibilityGroups {
		for _, allowed := range bot.AllowedGroups {
			for _, g := range caller.Groups {
				if strings.EqualFold(strings.TrimSpace(allowed), strings.TrimSpace(g)) {
					return true
				}
			}
		}
	}
	return false
}

func validateCaller(c CallerContext) error {
	if strings.TrimSpace(c.TenantID) == "" || strings.TrimSpace(c.AccountID) == "" {
		return ErrInvalidInput
	}
	if err := validateTeamBotStrings(c.TenantID, c.OrgID, c.AccountID, c.ActorID, c.Email, c.OrgRole); err != nil {
		return err
	}
	return validateTeamBotStringLists(c.Groups)
}

func validateTeamBotStrings(values ...string) error {
	for _, v := range values {
		if !utf8.ValidString(v) || strings.ContainsRune(v, 0) {
			return fmt.Errorf("%w: text must be valid UTF-8 without NUL bytes", ErrInvalidInput)
		}
	}
	return nil
}

func validateTeamBotPtrStrings(values ...*string) error {
	for _, v := range values {
		if v == nil {
			continue
		}
		if err := validateTeamBotStrings(*v); err != nil {
			return err
		}
	}
	return nil
}

func validateTeamBotStringLists(lists ...[]string) error {
	for _, list := range lists {
		if err := validateTeamBotStrings(list...); err != nil {
			return err
		}
	}
	return nil
}

func validateTeamBotPtrStringLists(lists ...*[]string) error {
	for _, list := range lists {
		if list == nil {
			continue
		}
		if err := validateTeamBotStrings(*list...); err != nil {
			return err
		}
	}
	return nil
}

func normalizeVisibility(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case VisibilityOrganization:
		return VisibilityOrganization
	case VisibilityGroups:
		return VisibilityGroups
	default:
		return ""
	}
}

func normalizeStringList(items []string, lower bool) []string {
	if len(items) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(items))
	out := make([]string, 0, len(items))
	for _, raw := range items {
		v := strings.TrimSpace(raw)
		if lower {
			v = strings.ToLower(v)
		}
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	slices.Sort(out)
	return out
}

func memoryAADEntity(memoryKey string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(memoryKey)))
	return "memkey_" + hex.EncodeToString(sum[:16])
}

func buildDefaultPrivateReply(bot TeamBot, shared []SharedKnowledge, memories []PrivateMemory, connectors []PrivateConnector) string {
	return fmt.Sprintf(
		"[%s · Private 1:1 Session] Received using shared team role instructions (knowledge rev %d, %d approved shared procedures, %d enterprise connectors) combined strictly with your personal context (%d private preference memories, %d personal connectors). This conversation is encrypted at rest under your member-scoped key and invisible to other members, Bot creators, and admins.",
		bot.DisplayName,
		bot.KnowledgeRevision,
		len(shared),
		len(bot.EnterpriseConnectorIDs),
		len(memories),
		len(connectors),
	)
}

func newID(prefix string) string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}
