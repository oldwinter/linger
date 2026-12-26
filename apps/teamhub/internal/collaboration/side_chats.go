package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	defaultSideChatTitle       = "Side Chat"
	defaultGroupSideChatTitle  = "New thread"
	defaultBtwSideCabinTitle   = "/btw Side Cabin"
	sideChatForkedCardTitle    = "Forked from main chat"
	sideChatAutoTitleMaxRunes  = 40
	sideChatForkExcerptRunes   = 1800
	sideChatRecapMaxRunes      = 10000
	sideChatRecapAutoMaxRunes  = 1400
	sideChatRecapFetchMessages = 12
	sideChatMaxInitialPrompt   = 50000
)

var (
	// ErrSideChatParentNotDirect reports a standard Side Chat request targeting
	// a Room that is not a top-level 1:1 Direct Room, or a nested/thread parent.
	ErrSideChatParentNotDirect = errors.New("side chats require a 1:1 Direct Room")
	// ErrSideChatForkMessageNotFound reports a forked_from_message_id that is
	// not a visible conversation Message in the parent Room.
	ErrSideChatForkMessageNotFound = errors.New("forked source Message was not found")
	// ErrSideChatNotIdle protects work that appeared after an archive preview.
	ErrSideChatNotIdle = errors.New("side chat is no longer idle")
	// ErrSideChatInvalidInput reports malformed Side Chat request fields.
	ErrSideChatInvalidInput = errors.New("side chat request is invalid")
	// ErrSideChatEmpty reports a recap request without custom summary on a Side
	// Chat that has no substantive conversation Messages yet.
	ErrSideChatEmpty = errors.New("side chat has no messages to summarize")
	// ErrSideChatTargetAgentNotFound reports a requested target_agent_actor_id
	// that is not an authorized active Agent for this /btw Side Cabin.
	ErrSideChatTargetAgentNotFound = errors.New("target Agent was not found")
	// ErrSideChatTargetAgentUnavailable reports a group Room /btw request with
	// no active Agent member and no active Another Me available for the caller.
	ErrSideChatTargetAgentUnavailable = errors.New("no active Agent is available for /btw Side Cabin")
	// ErrSideChatWorkItemNotFound reports a work_item_id that does not exist or
	// is not accessible to the caller in the Side Chat's Tenant.
	ErrSideChatWorkItemNotFound = errors.New("bound Work Item was not found")
	// ErrSideChatWorkItemAlreadyBound reports a Work Item that already owns a
	// conflicting work_item_room_links binding.
	ErrSideChatWorkItemAlreadyBound = errors.New("Work Item is already bound to a dedicated Room")
)

type sideChatSummaryRow struct {
	ID                       string
	TenantID                 string
	SideChatOfRoomID         string
	SideChatKind             string
	MemoryExcluded           bool
	MuteNotifications        bool
	Title                    string
	ForkedFromMessageID      string
	BoundWorkItemID          string
	QuickAskEphemeral        bool
	ReasoningEffortOverride  string
	SubsessionOrigin         string
	CreatedAt                pgtype.Timestamptz
	UpdatedAt                pgtype.Timestamptz
	ArchivedAt               pgtype.Timestamptz
	IsRunning                bool
	UnreadMessageCount       int64
	LatestMessagePresent     bool
	LatestMessageID          string
	LatestMessageRoomSeq     int64
	LatestMessageRawMessage  string
	LatestMessageCreatedAt   pgtype.Timestamptz
	LatestMessageAuthorID    string
	LatestMessageAuthorKind  string
	LatestMessageAuthorTitle string
}

func isValidReasoningEffortOverride(value string) bool {
	if len(value) == 0 || len(value) > 20 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		isAlphaNum := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if i == 0 {
			if !isAlphaNum {
				return false
			}
			continue
		}
		if !isAlphaNum && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func normalizeSideChatEphemeralFilter(filter string) (string, error) {
	switch strings.TrimSpace(filter) {
	case "", string(httpapi.Exclude):
		return string(httpapi.Exclude), nil
	case string(httpapi.Only):
		return string(httpapi.Only), nil
	case string(httpapi.Include):
		return string(httpapi.Include), nil
	default:
		return "", ErrSideChatInvalidInput
	}
}

func sideChatSummaryModel(row sideChatSummaryRow) httpapi.SideChatSummary {
	runState := httpapi.SideChatRunStateIdle
	if row.IsRunning {
		runState = httpapi.SideChatRunStateRunning
	}
	kind := httpapi.SideChatKind(row.SideChatKind)
	if kind == "" {
		kind = httpapi.Standard
	}
	memoryExcluded := row.MemoryExcluded
	muteNotifications := row.MuteNotifications
	unread := row.UnreadMessageCount
	if muteNotifications {
		unread = 0
	}
	model := httpapi.SideChatSummary{
		Id:                 row.ID,
		TenantId:           row.TenantID,
		SideChatOfRoomId:   row.SideChatOfRoomID,
		SideChatKind:       &kind,
		MemoryExcluded:     &memoryExcluded,
		MuteNotifications:  &muteNotifications,
		Title:              row.Title,
		RunState:           runState,
		UnreadMessageCount: unread,
		CreatedAt:          row.CreatedAt.Time,
		UpdatedAt:          row.UpdatedAt.Time,
	}
	if row.ForkedFromMessageID != "" {
		forked := row.ForkedFromMessageID
		model.ForkedFromMessageId = &forked
	}
	if row.BoundWorkItemID != "" {
		boundID := row.BoundWorkItemID
		model.BoundWorkItemId = &boundID
	}
	if row.QuickAskEphemeral {
		ephemeral := true
		model.Ephemeral = &ephemeral
	}
	if row.ReasoningEffortOverride != "" {
		effort := row.ReasoningEffortOverride
		model.ReasoningEffortOverride = &effort
	}
	if origin := httpapi.SubsessionOrigin(strings.TrimSpace(row.SubsessionOrigin)); origin.Valid() {
		model.SubsessionOrigin = &origin
	}
	if row.ArchivedAt.Valid {
		archived := row.ArchivedAt.Time
		model.ArchivedAt = &archived
	}
	if row.LatestMessagePresent {
		model.LatestMessage = &httpapi.LatestMessageSummary{
			Id:         row.LatestMessageID,
			RoomSeq:    row.LatestMessageRoomSeq,
			RawMessage: row.LatestMessageRawMessage,
			CreatedAt:  row.LatestMessageCreatedAt.Time,
			Author: httpapi.ActorRef{
				Id:          row.LatestMessageAuthorID,
				TenantId:    row.TenantID,
				Kind:        httpapi.ActorKind(row.LatestMessageAuthorKind),
				DisplayName: row.LatestMessageAuthorTitle,
			},
		}
	}
	return model
}

func sideChatSummaryFromListRow(row store.ListSideChatsForDirectRoomRow) httpapi.SideChatSummary {
	return sideChatSummaryModel(sideChatSummaryRow{
		ID:                       row.ID,
		TenantID:                 row.TenantID,
		SideChatOfRoomID:         row.SideChatOfRoomID,
		SideChatKind:             row.SideChatKind,
		MemoryExcluded:           row.MemoryExcluded,
		MuteNotifications:        row.MuteNotifications,
		Title:                    row.Title,
		ForkedFromMessageID:      row.ForkedFromMessageID,
		BoundWorkItemID:          row.BoundWorkItemID,
		QuickAskEphemeral:        row.QuickAskEphemeral,
		ReasoningEffortOverride:  row.ReasoningEffortOverride,
		SubsessionOrigin:         row.SubsessionOrigin,
		CreatedAt:                row.CreatedAt,
		UpdatedAt:                row.UpdatedAt,
		ArchivedAt:               row.ArchivedAt,
		IsRunning:                row.IsRunning,
		UnreadMessageCount:       row.UnreadMessageCount,
		LatestMessagePresent:     row.LatestMessagePresent,
		LatestMessageID:          row.LatestMessageID,
		LatestMessageRoomSeq:     row.LatestMessageRoomSeq,
		LatestMessageRawMessage:  row.LatestMessageRawMessage,
		LatestMessageCreatedAt:   row.LatestMessageCreatedAt,
		LatestMessageAuthorID:    row.LatestMessageAuthorID,
		LatestMessageAuthorKind:  row.LatestMessageAuthorKind,
		LatestMessageAuthorTitle: row.LatestMessageAuthorDisplayName,
	})
}

func sideChatSummaryFromTenantListRow(row store.ListSideChatsForTenantAccountRow) httpapi.SideChatSummary {
	return sideChatSummaryModel(sideChatSummaryRow{
		ID:                       row.ID,
		TenantID:                 row.TenantID,
		SideChatOfRoomID:         row.SideChatOfRoomID,
		SideChatKind:             row.SideChatKind,
		MemoryExcluded:           row.MemoryExcluded,
		MuteNotifications:        row.MuteNotifications,
		Title:                    row.Title,
		ForkedFromMessageID:      row.ForkedFromMessageID,
		BoundWorkItemID:          row.BoundWorkItemID,
		QuickAskEphemeral:        row.QuickAskEphemeral,
		ReasoningEffortOverride:  row.ReasoningEffortOverride,
		SubsessionOrigin:         row.SubsessionOrigin,
		CreatedAt:                row.CreatedAt,
		UpdatedAt:                row.UpdatedAt,
		ArchivedAt:               row.ArchivedAt,
		IsRunning:                row.IsRunning,
		UnreadMessageCount:       row.UnreadMessageCount,
		LatestMessagePresent:     row.LatestMessagePresent,
		LatestMessageID:          row.LatestMessageID,
		LatestMessageRoomSeq:     row.LatestMessageRoomSeq,
		LatestMessageRawMessage:  row.LatestMessageRawMessage,
		LatestMessageCreatedAt:   row.LatestMessageCreatedAt,
		LatestMessageAuthorID:    row.LatestMessageAuthorID,
		LatestMessageAuthorKind:  row.LatestMessageAuthorKind,
		LatestMessageAuthorTitle: row.LatestMessageAuthorDisplayName,
	})
}

func sideChatSummaryFromGetRow(row store.GetSideChatSummaryForAccountRow) httpapi.SideChatSummary {
	return sideChatSummaryModel(sideChatSummaryRow{
		ID:                       row.ID,
		TenantID:                 row.TenantID,
		SideChatOfRoomID:         row.SideChatOfRoomID,
		SideChatKind:             row.SideChatKind,
		MemoryExcluded:           row.MemoryExcluded,
		MuteNotifications:        row.MuteNotifications,
		Title:                    row.Title,
		ForkedFromMessageID:      row.ForkedFromMessageID,
		BoundWorkItemID:          row.BoundWorkItemID,
		QuickAskEphemeral:        row.QuickAskEphemeral,
		ReasoningEffortOverride:  row.ReasoningEffortOverride,
		SubsessionOrigin:         row.SubsessionOrigin,
		CreatedAt:                row.CreatedAt,
		UpdatedAt:                row.UpdatedAt,
		ArchivedAt:               row.ArchivedAt,
		IsRunning:                row.IsRunning,
		UnreadMessageCount:       row.UnreadMessageCount,
		LatestMessagePresent:     row.LatestMessagePresent,
		LatestMessageID:          row.LatestMessageID,
		LatestMessageRoomSeq:     row.LatestMessageRoomSeq,
		LatestMessageRawMessage:  row.LatestMessageRawMessage,
		LatestMessageCreatedAt:   row.LatestMessageCreatedAt,
		LatestMessageAuthorID:    row.LatestMessageAuthorID,
		LatestMessageAuthorKind:  row.LatestMessageAuthorKind,
		LatestMessageAuthorTitle: row.LatestMessageAuthorDisplayName,
	})
}

// deriveSideChatTitle creates a concise, single-line title from message text.
func deriveSideChatTitle(raw string) string {
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		cleaned := strings.Join(strings.Fields(strings.TrimLeft(strings.TrimSpace(line), "#>-* ")), " ")
		if cleaned == "" {
			continue
		}
		return truncateRunes(cleaned, sideChatAutoTitleMaxRunes)
	}
	return ""
}

func truncateRunes(value string, maxRunes int) string {
	if maxRunes < 2 {
		return ""
	}
	runes := []rune(value)
	if len(runes) <= maxRunes {
		return value
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "…"
}

func formatForkedContextCard(authorName, body string) string {
	trimmedAuthor := strings.TrimSpace(authorName)
	if trimmedAuthor == "" {
		trimmedAuthor = "Main chat"
	}
	excerpt := truncateRunes(strings.TrimSpace(body), sideChatForkExcerptRunes)
	if excerpt == "" {
		return fmt.Sprintf("Continued from a message by %s in the main chat.", trimmedAuthor)
	}
	quotedLines := strings.Split(strings.ReplaceAll(excerpt, "\r\n", "\n"), "\n")
	for index, line := range quotedLines {
		quotedLines[index] = "> " + line
	}
	return fmt.Sprintf("**%s** in main chat:\n\n%s", trimmedAuthor, strings.Join(quotedLines, "\n"))
}

func formatRecapCardTitle(sideChatTitle string) string {
	singleLine := strings.Join(strings.Fields(sideChatTitle), " ")
	if singleLine == "" {
		singleLine = defaultSideChatTitle
	}
	return truncateRunes("Side Chat recap: "+singleLine, roomcreation.MaxNameRunes)
}

func sideChatLinkMarkdown(tenantID, sideChatID, title string) string {
	safeTitle := strings.NewReplacer("[", "(", "]", ")", "\n", " ", "\r", " ").Replace(strings.TrimSpace(title))
	if safeTitle == "" {
		safeTitle = defaultSideChatTitle
	}
	return fmt.Sprintf("Source Side Chat: [%s](/t/%s/rooms/%s/chat)", safeTitle, tenantID, sideChatID)
}

// buildSideChatRecapBody extracts the recap text for a Side Chat.
// For stealth /btw cabins (Leak 5 defense), it NEVER appends sideChatLinkMarkdown
// or leaks the private /btw title or room deep link into the parent Room.
func buildSideChatRecapBody(sideChat store.Room, customSummary string, recentDesc []store.ListRecentSideChatMessagesForRecapRow) (string, error) {
	isBtw := sideChat.SideChatKind == string(httpapi.Btw)
	appendLink := func(text string) string {
		if isBtw {
			return text
		}
		return text + "\n\n" + sideChatLinkMarkdown(sideChat.TenantID, sideChat.ID, sideChat.Name)
	}
	if trimmed := strings.TrimSpace(customSummary); trimmed != "" {
		return appendLink(trimmed), nil
	}
	substantive := make([]store.ListRecentSideChatMessagesForRecapRow, 0, len(recentDesc))
	for _, row := range recentDesc {
		if row.CardTitle.Valid && row.CardTitle.String == sideChatForkedCardTitle {
			continue
		}
		if strings.TrimSpace(row.Body) == "" {
			continue
		}
		substantive = append(substantive, row)
	}
	if len(substantive) == 0 {
		return "", ErrSideChatEmpty
	}
	// Prefer the Agent's latest reply as the key takeaway; fall back to the
	// most recent messages in chronological order when the Agent has not replied.
	for _, row := range substantive {
		if row.AuthorKind == "agent" {
			return appendLink(truncateRunes(strings.TrimSpace(row.Body), sideChatRecapAutoMaxRunes)), nil
		}
	}
	window := substantive
	if len(window) > 3 {
		window = window[:3]
	}
	slices.Reverse(window)
	lines := make([]string, 0, len(window))
	for _, row := range window {
		author := strings.TrimSpace(row.AuthorDisplayName)
		if author == "" {
			author = row.AuthorKind
		}
		lines = append(lines, fmt.Sprintf("- **%s**: %s", author, truncateRunes(strings.Join(strings.Fields(row.Body), " "), 360)))
	}
	return appendLink(truncateRunes(strings.Join(lines, "\n"), sideChatRecapAutoMaxRunes)), nil
}

func isDirectParentRoom(room store.Room) bool {
	return room.DirectHumanActorID.Valid && room.DirectAgentActorID.Valid &&
		!room.ParentRoomID.Valid && !room.SideChatOfRoomID.Valid
}

func authorizeSideChatParentRoom(ctx context.Context, queries *store.Queries, accountID, roomID string) (store.Room, store.Actor, bool, error) {
	parent, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, store.Actor{}, false, err
	}
	if parent.DeletionStartedAt.Valid {
		return store.Room{}, store.Actor{}, false, pgx.ErrNoRows
	}
	if parent.ParentRoomID.Valid || parent.SideChatOfRoomID.Valid {
		return store.Room{}, store.Actor{}, false, ErrSideChatParentNotDirect
	}
	human, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: parent.TenantID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, store.Actor{}, false, internal("load Side Chat caller", err)
	}
	return parent, human, isDirectParentRoom(parent), nil
}

func resolveBtwTargetAgent(
	ctx context.Context,
	queries *store.Queries,
	accountID string,
	parent store.Room,
	human store.Actor,
	isDirect bool,
	requestedAgentID string,
) (store.Actor, error) {
	if isDirect {
		peer, err := queries.GetDirectRoomPeerForAccount(ctx, store.GetDirectRoomPeerForAccountParams{
			RoomID: parent.ID, AccountID: accountID,
		})
		if err != nil {
			return store.Actor{}, err
		}
		if requestedAgentID == "" || requestedAgentID == peer.ID {
			if !peer.Active {
				return store.Actor{}, ErrDirectRoomPeerInactive
			}
			return store.Actor{
				ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind,
				DisplayName: peer.DisplayName, AccountID: peer.AccountID,
				Handle: peer.Handle, CreatedAt: peer.CreatedAt,
			}, nil
		}
		// Allow explicitly targeting the caller's own active Another Me from a Direct Room.
		anotherMe, anotherErr := queries.GetCallerActiveAnotherMeForSideChat(ctx, store.GetCallerActiveAnotherMeForSideChatParams{
			TenantID: parent.TenantID, HumanActorID: human.ID,
		})
		if anotherErr == nil && anotherMe.ID == requestedAgentID {
			return store.Actor{
				ID: anotherMe.ID, TenantID: anotherMe.TenantID, Kind: anotherMe.Kind,
				DisplayName: anotherMe.DisplayName, AccountID: anotherMe.AccountID,
				Handle: anotherMe.Handle, CreatedAt: anotherMe.CreatedAt,
			}, nil
		}
		if anotherErr != nil && !errors.Is(anotherErr, pgx.ErrNoRows) {
			return store.Actor{}, internal("resolve caller Another Me for /btw", anotherErr)
		}
		return store.Actor{}, ErrSideChatTargetAgentNotFound
	}

	// Group / Collaboration Room target resolution.
	roomAgents, err := queries.ListActiveRoomAgentsForSideChat(ctx, store.ListActiveRoomAgentsForSideChatParams{
		RoomID: parent.ID, TenantID: parent.TenantID,
	})
	if err != nil {
		return store.Actor{}, internal("list parent Room Agents for /btw", err)
	}
	if requestedAgentID != "" {
		for _, candidate := range roomAgents {
			if candidate.ID == requestedAgentID {
				return store.Actor{
					ID: candidate.ID, TenantID: candidate.TenantID, Kind: candidate.Kind,
					DisplayName: candidate.DisplayName, AccountID: candidate.AccountID,
					Handle: candidate.Handle, CreatedAt: candidate.CreatedAt,
				}, nil
			}
		}
		anotherMe, anotherErr := queries.GetCallerActiveAnotherMeForSideChat(ctx, store.GetCallerActiveAnotherMeForSideChatParams{
			TenantID: parent.TenantID, HumanActorID: human.ID,
		})
		if anotherErr == nil && anotherMe.ID == requestedAgentID {
			return store.Actor{
				ID: anotherMe.ID, TenantID: anotherMe.TenantID, Kind: anotherMe.Kind,
				DisplayName: anotherMe.DisplayName, AccountID: anotherMe.AccountID,
				Handle: anotherMe.Handle, CreatedAt: anotherMe.CreatedAt,
			}, nil
		}
		if anotherErr != nil && !errors.Is(anotherErr, pgx.ErrNoRows) {
			return store.Actor{}, internal("resolve caller Another Me for /btw", anotherErr)
		}
		return store.Actor{}, ErrSideChatTargetAgentNotFound
	}

	if len(roomAgents) == 1 {
		sole := roomAgents[0]
		return store.Actor{
			ID: sole.ID, TenantID: sole.TenantID, Kind: sole.Kind,
			DisplayName: sole.DisplayName, AccountID: sole.AccountID,
			Handle: sole.Handle, CreatedAt: sole.CreatedAt,
		}, nil
	}
	anotherMe, anotherErr := queries.GetCallerActiveAnotherMeForSideChat(ctx, store.GetCallerActiveAnotherMeForSideChatParams{
		TenantID: parent.TenantID, HumanActorID: human.ID,
	})
	if anotherErr == nil {
		return store.Actor{
			ID: anotherMe.ID, TenantID: anotherMe.TenantID, Kind: anotherMe.Kind,
			DisplayName: anotherMe.DisplayName, AccountID: anotherMe.AccountID,
			Handle: anotherMe.Handle, CreatedAt: anotherMe.CreatedAt,
		}, nil
	}
	if !errors.Is(anotherErr, pgx.ErrNoRows) {
		return store.Actor{}, internal("resolve caller Another Me for /btw", anotherErr)
	}
	if len(roomAgents) > 0 {
		first := roomAgents[0]
		return store.Actor{
			ID: first.ID, TenantID: first.TenantID, Kind: first.Kind,
			DisplayName: first.DisplayName, AccountID: first.AccountID,
			Handle: first.Handle, CreatedAt: first.CreatedAt,
		}, nil
	}
	return store.Actor{}, ErrSideChatTargetAgentUnavailable
}

// ListSideChats lists the calling Human's visible Side Chats or /btw Side Cabins
// attached to roomID. Both 1:1 Direct Rooms and top-level non-Channel Group Rooms
// support standard Side Chats; /btw cabins stay strictly owner-isolated.
func (s *Service) ListSideChats(ctx context.Context, accountID, roomID string, includeArchived bool, ephemeralFilter, kindFilter string) (httpapi.SideChatList, error) {
	normalizedEphemeral, err := normalizeSideChatEphemeralFilter(ephemeralFilter)
	if err != nil {
		return httpapi.SideChatList{}, err
	}
	kindFilter = strings.TrimSpace(kindFilter)
	if kindFilter != "" && kindFilter != string(httpapi.Standard) && kindFilter != string(httpapi.Btw) {
		return httpapi.SideChatList{}, ErrSideChatInvalidInput
	}
	parent, _, _, err := authorizeSideChatParentRoom(ctx, s.queries, accountID, roomID)
	if err != nil {
		return httpapi.SideChatList{}, err
	}
	if kindFilter == string(httpapi.Standard) && parent.ChannelKind.Valid {
		return httpapi.SideChatList{}, ErrSideChatParentNotDirect
	}
	rows, err := s.queries.ListSideChatsForDirectRoom(ctx, store.ListSideChatsForDirectRoomParams{
		ParentRoomID:    roomID,
		AccountID:       accountID,
		SideChatKind:    kindFilter,
		IncludeArchived: includeArchived,
		EphemeralFilter: normalizedEphemeral,
	})
	if err != nil {
		return httpapi.SideChatList{}, internal("list Side Chats", err)
	}
	items := make([]httpapi.SideChatSummary, 0, len(rows))
	for _, row := range rows {
		items = append(items, sideChatSummaryFromListRow(row))
	}
	return httpapi.SideChatList{Items: items}, nil
}

// ListTenantSideChats lists the calling Human's standard Side Chats across all Direct
// and Group Rooms in a Tenant (stealth /btw cabins are always excluded).
func (s *Service) ListTenantSideChats(ctx context.Context, accountID, tenantID string, includeArchived bool, ephemeralFilter string) (httpapi.SideChatList, error) {
	normalizedEphemeral, err := normalizeSideChatEphemeralFilter(ephemeralFilter)
	if err != nil {
		return httpapi.SideChatList{}, err
	}
	rows, err := s.queries.ListSideChatsForTenantAccount(ctx, store.ListSideChatsForTenantAccountParams{
		TenantID:        tenantID,
		AccountID:       accountID,
		IncludeArchived: includeArchived,
		EphemeralFilter: normalizedEphemeral,
	})
	if err != nil {
		return httpapi.SideChatList{}, internal("list tenant Side Chats", err)
	}
	items := make([]httpapi.SideChatSummary, 0, len(rows))
	for _, row := range rows {
		items = append(items, sideChatSummaryFromTenantListRow(row))
	}
	return httpapi.SideChatList{Items: items}, nil
}

func (s *Service) createSideChat(ctx context.Context, accountID, creatorAgentActorID, roomID string, request httpapi.SideChatCreateRequest, operationID string) (httpapi.SideChatSummary, error) {
	opToken := strings.TrimSpace(operationID)
	if len(opToken) > 128 {
		return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
	}
	sideChatKind := string(httpapi.Standard)
	if request.Kind != nil {
		rawKind := strings.TrimSpace(string(*request.Kind))
		if rawKind != string(httpapi.Standard) && rawKind != string(httpapi.Btw) {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		sideChatKind = rawKind
	}
	isBtw := sideChatKind == string(httpapi.Btw)

	requestedTargetAgentID := ""
	if request.TargetAgentActorId != nil {
		requestedTargetAgentID = strings.TrimSpace(*request.TargetAgentActorId)
		if requestedTargetAgentID == "" {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		if !isBtw {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
	}

	explicitTitle := ""
	if request.Title != nil {
		explicitTitle = strings.TrimSpace(*request.Title)
		if explicitTitle == "" || utf8.RuneCountInString(explicitTitle) > roomcreation.MaxNameRunes {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
	}
	initialPrompt := ""
	if request.InitialPrompt != nil {
		initialPrompt = strings.TrimSpace(*request.InitialPrompt)
		if initialPrompt == "" || utf8.RuneCountInString(initialPrompt) > sideChatMaxInitialPrompt {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
	}
	forkedMessageID := ""
	if request.ForkedFromMessageId != nil {
		forkedMessageID = strings.TrimSpace(*request.ForkedFromMessageId)
		if forkedMessageID == "" {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
	}
	boundWorkItemID := ""
	if request.WorkItemId != nil {
		boundWorkItemID = strings.TrimSpace(*request.WorkItemId)
		if boundWorkItemID == "" || isBtw {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
	}
	ephemeral := request.Ephemeral != nil && *request.Ephemeral
	if isBtw && ephemeral {
		return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
	}
	branch := request.BranchRequestId != nil
	var key idempotency.Key
	if branch {
		token := strings.TrimSpace(*request.BranchRequestId)
		if token == "" || len(token) > 128 || isBtw || ephemeral || boundWorkItemID != "" ||
			initialPrompt != "" || explicitTitle == "" || forkedMessageID == "" {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		key = idempotency.AccountKey(accountID, "createChatBranch", token)
	}
	opKey := idempotency.AccountKey(accountID, "createSideChat", opToken)
	var hash []byte
	if branch || opToken != "" {
		hash = idempotency.HashRequest(struct {
			RoomID  string
			Request httpapi.SideChatCreateRequest
		}{roomID, request})
	}
	var reasoningEffortOverride pgtype.Text
	if request.ReasoningEffortOverride != nil {
		trimmedEffort := strings.TrimSpace(*request.ReasoningEffortOverride)
		if !isValidReasoningEffortOverride(trimmedEffort) {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		reasoningEffortOverride = pgtype.Text{String: trimmedEffort, Valid: true}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	if replayed, found, replayErr := lookupSideChatCreateOperationReplay(ctx, tx, opKey, hash); replayErr != nil {
		return httpapi.SideChatSummary{}, replayErr
	} else if found {
		return replayed, nil
	}

	var (
		parent         store.Room
		human          store.Actor
		agent          store.Actor
		isDirect       bool
		isGroupStd     bool
		memberActorIDs []string
		activeAgents   []store.Actor
	)
	if !isBtw {
		parent, human, isDirect, err = authorizeSideChatParentRoom(ctx, queries, accountID, roomID)
		if err != nil {
			return httpapi.SideChatSummary{}, err
		}
		if parent.ChannelKind.Valid {
			return httpapi.SideChatSummary{}, ErrSideChatParentNotDirect
		}
		if isDirect {
			peer, peerErr := queries.GetDirectRoomPeerForAccount(ctx, store.GetDirectRoomPeerForAccountParams{
				RoomID: parent.ID, AccountID: accountID,
			})
			if peerErr != nil {
				return httpapi.SideChatSummary{}, peerErr
			}
			if !peer.Active {
				return httpapi.SideChatSummary{}, ErrDirectRoomPeerInactive
			}
			agent = store.Actor{
				ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind,
				DisplayName: peer.DisplayName, AccountID: peer.AccountID,
				Handle: peer.Handle, CreatedAt: peer.CreatedAt,
			}
			memberActorIDs = []string{agent.ID}
			activeAgents = []store.Actor{agent}
		} else {
			if branch {
				return httpapi.SideChatSummary{}, ErrSideChatParentNotDirect
			}
			isGroupStd = true
			if err := roomcreation.LockMembership(ctx, queries, parent.ID); err != nil {
				return httpapi.SideChatSummary{}, err
			}
			// Re-verify parent visibility, participation, and archive state under the membership lock.
			parent, human, _, err = authorizeSideChatParentRoom(ctx, queries, accountID, roomID)
			if err != nil {
				return httpapi.SideChatSummary{}, err
			}
			if !roomParticipationAllowed(ctx, queries, accountID, parent.ID) {
				return httpapi.SideChatSummary{}, ErrRoomParticipationLeft
			}
			if parent.ArchivedAt.Valid {
				return httpapi.SideChatSummary{}, ErrRoomArchived
			}
			parentMembers, membersErr := queries.ListActiveRoomMembersForGroupSideChat(ctx, store.ListActiveRoomMembersForGroupSideChatParams{
				RoomID: parent.ID, TenantID: parent.TenantID,
			})
			if membersErr != nil {
				return httpapi.SideChatSummary{}, internal("list parent Group Room members for Side Chat", membersErr)
			}
			for _, member := range parentMembers {
				if member.ID != human.ID {
					memberActorIDs = append(memberActorIDs, member.ID)
				}
				if member.Kind == "agent" {
					activeAgents = append(activeAgents, store.Actor{
						ID: member.ID, TenantID: member.TenantID, Kind: member.Kind,
						DisplayName: member.DisplayName, AccountID: member.AccountID,
						Handle: member.Handle, CreatedAt: member.CreatedAt,
					})
				}
			}
		}
	} else {
		parent, human, isDirect, err = authorizeSideChatParentRoom(ctx, queries, accountID, roomID)
		if err != nil {
			return httpapi.SideChatSummary{}, err
		}
		if !roomParticipationAllowed(ctx, queries, accountID, parent.ID) {
			return httpapi.SideChatSummary{}, ErrRoomParticipationLeft
		}
		if parent.ArchivedAt.Valid {
			return httpapi.SideChatSummary{}, ErrRoomArchived
		}
		agent, err = resolveBtwTargetAgent(ctx, queries, accountID, parent, human, isDirect, requestedTargetAgentID)
		if err != nil {
			return httpapi.SideChatSummary{}, err
		}
		memberActorIDs = []string{agent.ID}
		activeAgents = []store.Actor{agent}
	}

	if branch {
		if err := idempotency.Lock(ctx, tx, key); err != nil {
			return httpapi.SideChatSummary{}, err
		}
		if !roomParticipationAllowed(ctx, queries, accountID, parent.ID) || parent.ArchivedAt.Valid {
			return httpapi.SideChatSummary{}, pgx.ErrNoRows
		}
	}

	var forkedSource *store.GetMessageForAccountRow
	if forkedMessageID != "" {
		source, msgErr := queries.GetMessageForAccount(ctx, store.GetMessageForAccountParams{
			ID: forkedMessageID, RoomID: parent.ID, AccountID: textValue(accountID),
		})
		if errors.Is(msgErr, pgx.ErrNoRows) {
			return httpapi.SideChatSummary{}, ErrSideChatForkMessageNotFound
		}
		if msgErr != nil {
			return httpapi.SideChatSummary{}, internal("load forked origin Message", msgErr)
		}
		if source.MessageKind != "conversation" || (branch && (!source.RoomSeq.Valid ||
			source.CardContextMessageID.Valid || (source.AuthorActorID != human.ID && source.AuthorActorID != agent.ID))) {
			return httpapi.SideChatSummary{}, ErrSideChatForkMessageNotFound
		}
		forkedSource = &source
	}
	if branch {
		replay, found, err := idempotency.Lookup(ctx, tx, key, hash)
		if err != nil {
			return httpapi.SideChatSummary{}, err
		}
		if found {
			row, err := queries.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
				SideChatID: replay.ResourceID, ParentRoomID: parent.ID, AccountID: accountID,
			})
			if err != nil {
				return httpapi.SideChatSummary{}, err
			}
			summary := sideChatSummaryFromGetRow(row)
			if err := saveSideChatCreateOperationReplay(ctx, tx, opKey, hash, summary); err != nil {
				return httpapi.SideChatSummary{}, err
			}
			if opToken != "" {
				if err := tx.Commit(ctx); err != nil {
					return httpapi.SideChatSummary{}, internal("commit Side Chat branch replay", err)
				}
			}
			return summary, nil
		}
	}

	agentIDs := make([]string, 0, len(activeAgents))
	for _, activeAgent := range activeAgents {
		agentIDs = append(agentIDs, activeAgent.ID)
	}
	roomCreator := human
	excludeCreatorFromMembers := false
	lockAgentIDs := append([]string(nil), agentIDs...)
	if trimmedCreatorAgentID := strings.TrimSpace(creatorAgentActorID); trimmedCreatorAgentID != "" {
		creatorActor, creatorErr := queries.GetActor(ctx, store.GetActorParams{
			ID:       trimmedCreatorAgentID,
			TenantID: parent.TenantID,
		})
		if creatorErr != nil {
			return httpapi.SideChatSummary{}, internal("load Side Chat Agent creator", creatorErr)
		}
		if creatorActor.Kind != "agent" {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		roomCreator = creatorActor
		lockAgentIDs = append(lockAgentIDs, creatorActor.ID)
		if idx := slices.Index(memberActorIDs, creatorActor.ID); idx >= 0 {
			memberActorIDs = slices.Delete(slices.Clone(memberActorIDs), idx, idx+1)
		} else {
			excludeCreatorFromMembers = true
		}
	}
	if err := tenantmembership.LockAgents(ctx, queries, lockAgentIDs...); err != nil {
		return httpapi.SideChatSummary{}, internal("lock Side Chat Agents", err)
	}

	title := defaultSideChatTitle
	if isBtw {
		title = defaultBtwSideCabinTitle
	} else if isGroupStd {
		title = defaultGroupSideChatTitle
	}
	autoTitle := true
	switch {
	case explicitTitle != "":
		title, autoTitle = explicitTitle, false
	case initialPrompt != "":
		if derived := deriveSideChatTitle(initialPrompt); derived != "" {
			title, autoTitle = derived, false
		}
	case forkedSource != nil:
		if derived := deriveSideChatTitle(forkedSource.Body); derived != "" {
			title, autoTitle = derived, false
		}
	}

	created, err := roomcreation.Create(ctx, queries, roomcreation.Spec{
		TenantID:                  parent.TenantID,
		Name:                      title,
		Creator:                   roomCreator,
		Owner:                     human,
		MemberActorIDs:            memberActorIDs,
		AgentsAuthorized:          true,
		SuppressAgentMetaContexts: true,
		ExcludeCreatorFromMembers: excludeCreatorFromMembers,
	})
	if err != nil {
		return httpapi.SideChatSummary{}, internal("create Side Chat Room", err)
	}

	var forkedIDParam pgtype.Text
	if forkedSource != nil {
		forkedIDParam = pgtype.Text{String: forkedSource.ID, Valid: true}
	}
	// Server ALWAYS forces memory_excluded=true, mute_notifications=true, and
	// owner_human_actor_id=caller for kind="btw" (zero client trust).
	if _, err := queries.MarkSideChatRoom(ctx, store.MarkSideChatRoomParams{
		RoomID:                  created.Room.ID,
		TenantID:                parent.TenantID,
		SideChatOfRoomID:        parent.ID,
		SideChatKind:            sideChatKind,
		OwnerHumanActorID:       human.ID,
		MemoryExcluded:          isBtw || branch,
		MuteNotifications:       isBtw,
		ForkedFromMessageID:     forkedIDParam,
		AutoTitle:               autoTitle,
		QuickAskEphemeral:       ephemeral,
		ReasoningEffortOverride: reasoningEffortOverride,
	}); err != nil {
		return httpapi.SideChatSummary{}, internal("mark Side Chat Room", err)
	}

	if boundWorkItemID != "" {
		if err := bindSideChatToWorkItemInTx(ctx, queries, accountID, parent.TenantID, human.ID, created.Room.ID, boundWorkItemID); err != nil {
			return httpapi.SideChatSummary{}, err
		}
	}

	// Materialize the independent meta:<agent_id>:room:<side_chat_id> Context
	// ONLY after MarkSideChatRoom so room_kind is stamped safely ('direct' for
	// Direct Room side chats, 'collaboration' for Group Room side chats and /btw cabins).
	slices.Sort(agentIDs)
	for _, agentID := range agentIDs {
		if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, agentID); err != nil {
			return httpapi.SideChatSummary{}, internal("materialize Side Chat Meta Context", err)
		}
	}

	// Named branches carry only a pointer. Legacy Side Chats keep their single quote.
	if forkedSource != nil && !branch {
		cardBody := formatForkedContextCard(forkedSource.AuthorDisplayName, forkedSource.Body)
		content, normErr := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: cardBody}})
		if normErr != nil {
			return httpapi.SideChatSummary{}, internal("normalize forked context card", normErr)
		}
		cardAuthor := agent
		if isGroupStd {
			cardAuthor = human
		}
		posted, postErr := messagecreation.Create(ctx, queries, messagecreation.Draft{
			TenantID:               parent.TenantID,
			RoomID:                 created.Room.ID,
			Author:                 cardAuthor,
			Content:                content,
			CardTitle:              sideChatForkedCardTitle,
			Validated:              true,
			Mentions:               []store.Actor{},
			SuppressMentionSignals: isGroupStd,
		})
		if postErr != nil {
			return httpapi.SideChatSummary{}, internal("publish forked context card", postErr)
		}
		if _, err := queries.AdvanceRoomMemberReadState(ctx, store.AdvanceRoomMemberReadStateParams{
			RoomID: created.Room.ID, ActorID: human.ID, ReadThroughRoomSeq: posted.RoomSeq,
		}); err != nil {
			return httpapi.SideChatSummary{}, internal("advance Side Chat read state", err)
		}
	}

	if initialPrompt != "" {
		promptContent, normErr := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: initialPrompt}})
		if normErr != nil {
			return httpapi.SideChatSummary{}, internal("normalize Side Chat initial prompt", normErr)
		}
		promptMentions := []store.Actor{}
		promptMentionEveryone := false
		if isGroupStd && TextHasEveryoneMention(initialPrompt) {
			promptMentionEveryone = true
			promptMentions = activeAgents
		}
		if _, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
			TenantID:        parent.TenantID,
			RoomID:          created.Room.ID,
			Author:          human,
			Content:         promptContent,
			Validated:       true,
			Mentions:        promptMentions,
			MentionEveryone: promptMentionEveryone,
		}); err != nil {
			return httpapi.SideChatSummary{}, internal("publish Side Chat initial prompt", err)
		}
	}

	summaryRow, err := queries.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
		SideChatID:   created.Room.ID,
		ParentRoomID: parent.ID,
		AccountID:    accountID,
	})
	if err != nil {
		return httpapi.SideChatSummary{}, internal("load created Side Chat summary", err)
	}
	summary := sideChatSummaryFromGetRow(summaryRow)
	if branch {
		if err := idempotency.Save(ctx, tx, key, hash, idempotency.Record{
			ResourceID: created.Room.ID, Status: http.StatusCreated, Body: []byte("{}"),
		}); err != nil {
			return httpapi.SideChatSummary{}, err
		}
	}
	if err := saveSideChatCreateOperationReplay(ctx, tx, opKey, hash, summary); err != nil {
		return httpapi.SideChatSummary{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.SideChatSummary{}, internal("commit Side Chat creation", err)
	}
	return summary, nil
}

// Serialize with Room Event writers before taking a fresh read-committed
// snapshot. A read performed before waiting on the Room row can miss a message.
func requireIdleSideChat(ctx context.Context, queries *store.Queries, accountID, tenantID, parentID, sideChatID string) error {
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: tenantID, RoomIds: []string{sideChatID},
	}); err != nil {
		return err
	}
	row, err := queries.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
		AccountID: accountID, ParentRoomID: parentID, SideChatID: sideChatID,
	})
	if err != nil {
		return err
	}
	if row.ArchivedAt.Valid || row.SideChatKind != string(httpapi.Standard) || row.QuickAskEphemeral || row.IsRunning || row.UnreadMessageCount != 0 {
		return ErrSideChatNotIdle
	}
	activity, err := tenantRoomActivity(ctx, queries, accountID, tenantID)
	if err != nil {
		return err
	}
	if slices.Contains(activity.RunningRoomIds, sideChatID) || slices.Contains(activity.FailedRoomIds, sideChatID) {
		return ErrSideChatNotIdle
	}
	for _, task := range *activity.RunningTasks {
		if task.OriginRoomId == sideChatID || (task.AssigneeRoomId != nil && *task.AssigneeRoomId == sideChatID) {
			return ErrSideChatNotIdle
		}
	}
	return nil
}

func (s *Service) updateSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatUpdateRequest, operationID string) (httpapi.SideChatSummary, error) {
	promote := false
	if request.Promote != nil {
		if !*request.Promote {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		promote = true
	}
	clearEffort := false
	if request.ClearReasoningEffortOverride != nil {
		if !*request.ClearReasoningEffortOverride {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		clearEffort = true
	}
	setEffort := false
	nextEffort := ""
	if request.ReasoningEffortOverride != nil {
		trimmedEffort := strings.TrimSpace(*request.ReasoningEffortOverride)
		if !isValidReasoningEffortOverride(trimmedEffort) {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		setEffort = true
		nextEffort = trimmedEffort
	}
	if setEffort && (promote || clearEffort) {
		return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
	}
	if promote && request.Archived != nil && *request.Archived {
		return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
	}
	// Keep conditional archive distinct from archived=true. Older servers must
	// never interpret an unsupported precondition as a manual archive.
	archiveIfIdle := request.ArchiveIfIdle != nil
	hasUpdate := request.Title != nil || request.Archived != nil || promote || setEffort || clearEffort
	if archiveIfIdle {
		if !*request.ArchiveIfIdle || hasUpdate {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
	} else if !hasUpdate {
		return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
	}
	nextTitle := ""
	setTitle := false
	if request.Title != nil {
		nextTitle = strings.TrimSpace(*request.Title)
		if nextTitle == "" || utf8.RuneCountInString(nextTitle) > roomcreation.MaxNameRunes {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
		setTitle = true
	}
	setArchived := archiveIfIdle || request.Archived != nil
	archivedValue := archiveIfIdle || (request.Archived != nil && *request.Archived)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	key := idempotency.AccountKey(accountID, "updateSideChat", operationID)
	hash := idempotency.HashRequest(struct {
		RoomID, SideChatID string
		Request            httpapi.SideChatUpdateRequest
	}{roomID, sideChatID, request})
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return httpapi.SideChatSummary{}, err
	}
	if replay, found, err := idempotency.Lookup(ctx, tx, key, hash); err != nil {
		return httpapi.SideChatSummary{}, err
	} else if found {
		var summary httpapi.SideChatSummary
		if err := json.Unmarshal(replay.Body, &summary); err != nil {
			return httpapi.SideChatSummary{}, internal("decode Side Chat update replay", err)
		}
		return summary, nil
	}

	parent, human, _, err := authorizeSideChatParentRoom(ctx, queries, accountID, roomID)
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	sideChat, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: sideChatID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	if !sideChat.SideChatOfRoomID.Valid || sideChat.SideChatOfRoomID.String != parent.ID || sideChat.DeletionStartedAt.Valid {
		return httpapi.SideChatSummary{}, pgx.ErrNoRows
	}
	if sideChat.SideChatKind == string(httpapi.Btw) {
		if sideChat.OwnerHumanActorID.String != human.ID {
			return httpapi.SideChatSummary{}, pgx.ErrNoRows
		}
		if promote {
			return httpapi.SideChatSummary{}, ErrSideChatInvalidInput
		}
	} else if parent.ChannelKind.Valid {
		return httpapi.SideChatSummary{}, ErrSideChatParentNotDirect
	}
	if parent.ArchivedAt.Valid && ((setArchived && !archivedValue) || promote) {
		return httpapi.SideChatSummary{}, ErrRoomArchived
	}

	if err := roomcreation.LockMembership(ctx, queries, sideChatID); err != nil {
		return httpapi.SideChatSummary{}, err
	}
	if archiveIfIdle {
		if err := requireIdleSideChat(ctx, queries, accountID, parent.TenantID, parent.ID, sideChatID); err != nil {
			return httpapi.SideChatSummary{}, err
		}
	}
	updated, err := queries.UpdateSideChatRoom(ctx, store.UpdateSideChatRoomParams{
		SideChatID:                   sideChatID,
		ParentRoomID:                 parent.ID,
		SetTitle:                     setTitle,
		Title:                        nextTitle,
		Promote:                      promote,
		ClearReasoningEffortOverride: clearEffort,
		SetReasoningEffortOverride:   setEffort,
		ReasoningEffortOverride:      nextEffort,
		SetArchived:                  setArchived,
		Archived:                     archivedValue,
		ArchivedByActorID:            human.ID,
		CallerActorID:                human.ID,
	})
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	roomProjection, err := projectSideChatRoomModel(ctx, queries, updated, accountID)
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	if _, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID:   updated.TenantID,
		RoomID:     updated.ID,
		EventType:  "room.updated",
		ActorID:    human.ID,
		ResourceID: updated.ID,
		Payload:    map[string]any{"kind": "room.updated", "room": roomProjection},
	}); err != nil {
		return httpapi.SideChatSummary{}, internal("append Side Chat updated event", err)
	}
	summaryRow, err := queries.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
		SideChatID:   updated.ID,
		ParentRoomID: parent.ID,
		AccountID:    accountID,
	})
	if err != nil {
		return httpapi.SideChatSummary{}, internal("load updated Side Chat summary", err)
	}
	summary := sideChatSummaryFromGetRow(summaryRow)
	replayBody, err := json.Marshal(summary)
	if err != nil {
		return httpapi.SideChatSummary{}, internal("encode Side Chat update replay", err)
	}
	if err := idempotency.Save(ctx, tx, key, hash, idempotency.Record{ResourceID: updated.ID, Status: http.StatusOK, Body: replayBody}); err != nil {
		return httpapi.SideChatSummary{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.SideChatSummary{}, internal("commit Side Chat update", err)
	}
	return summary, nil
}

func (s *Service) deleteSideChat(ctx context.Context, accountID, roomID, sideChatID, operationID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	key := idempotency.AccountKey(accountID, "deleteSideChat", operationID)
	hash := idempotency.HashRequest(struct{ RoomID, SideChatID string }{roomID, sideChatID})
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return err
	}
	if _, found, err := idempotency.Lookup(ctx, tx, key, hash); err != nil {
		return err
	} else if found {
		return nil
	}

	sideChat, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: sideChatID, AccountID: textValue(accountID),
	})
	if err != nil {
		return err
	}
	if !sideChat.SideChatOfRoomID.Valid || sideChat.SideChatOfRoomID.String != roomID || sideChat.DeletionStartedAt.Valid {
		return pgx.ErrNoRows
	}
	human, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: sideChat.TenantID, AccountID: textValue(accountID),
	})
	if err != nil {
		return internal("load Side Chat deleter", err)
	}
	if sideChat.SideChatKind != string(httpapi.Btw) {
		return ErrDirectRoomImmutable
	}
	if sideChat.OwnerHumanActorID.String != human.ID {
		return pgx.ErrNoRows
	}
	if err := s.DeleteRoomInTx(ctx, tx, accountID, sideChat.ID); err != nil {
		return err
	}
	if err := idempotency.Save(ctx, tx, key, hash, idempotency.Record{ResourceID: sideChat.ID, Status: http.StatusNoContent, Body: []byte(`{"deleted":true}`)}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Service) recapSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatRecapRequest, operationID string) (httpapi.SideChatRecapResult, error) {
	customSummary := ""
	if request.Summary != nil {
		customSummary = strings.TrimSpace(*request.Summary)
		if customSummary == "" || utf8.RuneCountInString(customSummary) > sideChatRecapMaxRunes {
			return httpapi.SideChatRecapResult{}, ErrSideChatInvalidInput
		}
	}
	wantSteer := request.Steer != nil && *request.Steer

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.SideChatRecapResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	key := idempotency.AccountKey(accountID, "recapSideChat", operationID)
	hash := idempotency.HashRequest(struct {
		RoomID, SideChatID string
		Request            httpapi.SideChatRecapRequest
	}{roomID, sideChatID, request})
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return httpapi.SideChatRecapResult{}, err
	}
	if replay, found, err := idempotency.Lookup(ctx, tx, key, hash); err != nil {
		return httpapi.SideChatRecapResult{}, err
	} else if found {
		var result httpapi.SideChatRecapResult
		if err := json.Unmarshal(replay.Body, &result); err != nil {
			return httpapi.SideChatRecapResult{}, internal("decode Side Chat recap replay", err)
		}
		return result, nil
	}

	// Revocation on parent removal: caller MUST still be an active, participating
	// member of the parent Room to Recap or Steer into it.
	parent, human, isDirect, err := authorizeSideChatParentRoom(ctx, queries, accountID, roomID)
	if err != nil {
		return httpapi.SideChatRecapResult{}, err
	}
	if !roomParticipationAllowed(ctx, queries, accountID, parent.ID) {
		return httpapi.SideChatRecapResult{}, ErrRoomParticipationLeft
	}
	if parent.ArchivedAt.Valid {
		return httpapi.SideChatRecapResult{}, ErrRoomArchived
	}

	sideChat, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: sideChatID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.SideChatRecapResult{}, err
	}
	if !sideChat.SideChatOfRoomID.Valid || sideChat.SideChatOfRoomID.String != parent.ID || sideChat.DeletionStartedAt.Valid {
		return httpapi.SideChatRecapResult{}, pgx.ErrNoRows
	}
	isBtw := sideChat.SideChatKind == string(httpapi.Btw)
	isGroupStd := !isBtw && !isDirect
	if isBtw {
		if sideChat.OwnerHumanActorID.String != human.ID {
			return httpapi.SideChatRecapResult{}, pgx.ErrNoRows
		}
	} else if parent.ChannelKind.Valid {
		return httpapi.SideChatRecapResult{}, ErrSideChatParentNotDirect
	}
	if isGroupStd && wantSteer {
		return httpapi.SideChatRecapResult{}, ErrSideChatInvalidInput
	}

	var (
		peer  store.GetSideChatDirectPeerForAccountRow
		agent store.Actor
	)
	if !isGroupStd {
		peer, err = queries.GetSideChatDirectPeerForAccount(ctx, store.GetSideChatDirectPeerForAccountParams{
			RoomID: sideChat.ID, AccountID: accountID,
		})
		if err != nil {
			return httpapi.SideChatRecapResult{}, err
		}
		if (!isBtw || isDirect) && !peer.Active {
			return httpapi.SideChatRecapResult{}, ErrDirectRoomPeerInactive
		}
		agent = store.Actor{
			ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind,
			DisplayName: peer.DisplayName, AccountID: peer.AccountID,
			Handle: peer.Handle, CreatedAt: peer.CreatedAt,
		}
	}

	// Lock both rooms in canonical ID order before writing any events.
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: parent.TenantID, RoomIds: []string{parent.ID, sideChat.ID},
	}); err != nil {
		return httpapi.SideChatRecapResult{}, internal("lock Side Chat recap rooms", err)
	}

	var recent []store.ListRecentSideChatMessagesForRecapRow
	if customSummary == "" {
		recent, err = queries.ListRecentSideChatMessagesForRecap(ctx, store.ListRecentSideChatMessagesForRecapParams{
			SideChatID: sideChat.ID, MessageLimit: sideChatRecapFetchMessages,
		})
		if err != nil {
			return httpapi.SideChatRecapResult{}, internal("load Side Chat messages for recap", err)
		}
	}
	recapBody, err := buildSideChatRecapBody(sideChat, customSummary, recent)
	if err != nil {
		return httpapi.SideChatRecapResult{}, err
	}

	var (
		posted            messagecreation.Result
		postedAuthor      store.Actor
		cardTitle         string
		steered           *bool
		downgradedToQueue *bool
		localRunID        *string
	)

	if !isBtw && !wantSteer {
		// Preserve legacy standard Direct Room recap card behavior, and post a
		// Human-authored recap card for standard Group Room Side Chats without
		// waking Agents.
		recapContent, normErr := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: recapBody}})
		if normErr != nil {
			return httpapi.SideChatRecapResult{}, internal("normalize Side Chat recap", normErr)
		}
		cardTitle = formatRecapCardTitle(sideChat.Name)
		postedAuthor = agent
		if isGroupStd {
			postedAuthor = human
		}
		posted, err = messagecreation.Create(ctx, queries, messagecreation.Draft{
			TenantID:               parent.TenantID,
			RoomID:                 parent.ID,
			Author:                 postedAuthor,
			Content:                recapContent,
			CardTitle:              cardTitle,
			Validated:              true,
			Mentions:               []store.Actor{},
			SuppressMentionSignals: isGroupStd,
		})
		if err != nil {
			return httpapi.SideChatRecapResult{}, internal("publish Side Chat recap card", err)
		}
	} else {
		// Stealth /btw recap OR explicit steer recap:
		// 1. Authored by the Human caller with ZERO private /btw title or deep link.
		// 2. In a Group Room, attaches a clean @Agent reference only when the target
		//    Agent is already an active member of the parent Room (never silently admits).
		// 3. When steer=true, enforces ALL #650 defenses (CanHumanSteerRoomInbox,
		//    active same-Inbox run match, actor_allowed, external_taint compatibility,
		//    and DB place_agent_inbox_input / verifySteerAssignmentBoundary).
		mentions := []store.Actor{}
		mentionedAgentIDs := []string{}
		segments := []messagecreation.Segment{{Type: "text", Content: recapBody}}

		peerInParent := isDirect
		if !isDirect && peer.Active {
			if _, memberErr := queries.GetRoomActorMember(ctx, store.GetRoomActorMemberParams{
				RoomID: parent.ID, ActorID: agent.ID,
			}); memberErr == nil {
				peerInParent = true
			} else if !errors.Is(memberErr, pgx.ErrNoRows) {
				return httpapi.SideChatRecapResult{}, internal("check target Agent parent membership", memberErr)
			}
		}
		if !isDirect && peerInParent && wantSteer {
			mentions = []store.Actor{agent}
			mentionedAgentIDs = []string{agent.ID}
			segments = []messagecreation.Segment{
				{
					Type:       "reference",
					Target:     agent.ID,
					TargetType: "agent",
					Content:    messagecreation.MentionToken(agent.DisplayName),
				},
				{
					Type:    "text",
					Content: " " + recapBody,
				},
			}
		}

		recapContent, normErr := messagecreation.Normalize(segments)
		if normErr != nil {
			return httpapi.SideChatRecapResult{}, internal("normalize Side Chat recap", normErr)
		}

		deliveryMode := string(httpapi.MessageDeliveryModeQueue)
		if wantSteer {
			inboxID := "room:" + parent.ID
			canSteer, steerErr := queries.CanHumanSteerRoomInbox(ctx, store.CanHumanSteerRoomInboxParams{
				RoomID:            parent.ID,
				TenantID:          parent.TenantID,
				CallerActorID:     human.ID,
				MentionedAgentIds: mentionedAgentIDs,
				InboxID:           inboxID,
			})
			if steerErr != nil {
				return httpapi.SideChatRecapResult{}, internal("check steer authority", steerErr)
			}
			if canSteer && peerInParent {
				contextKey, ctxErr := queries.GetParentRoomAgentMetaContextKey(ctx, store.GetParentRoomAgentMetaContextKeyParams{
					TenantID:     parent.TenantID,
					RoomID:       parent.ID,
					AgentActorID: agent.ID,
				})
				if ctxErr != nil && !errors.Is(ctxErr, pgx.ErrNoRows) {
					return httpapi.SideChatRecapResult{}, internal("resolve parent Room Agent meta context", ctxErr)
				}
				if ctxErr == nil && contextKey != "" {
					activeRun, runErr := queries.GetActiveRunningRunForInboxSteer(ctx, store.GetActiveRunningRunForInboxSteerParams{
						TenantID:   parent.TenantID,
						ActorID:    human.ID,
						ContextKey: contextKey,
						InboxID:    inboxID,
					})
					if runErr != nil && !errors.Is(runErr, pgx.ErrNoRows) {
						return httpapi.SideChatRecapResult{}, internal("check active running Run for steer", runErr)
					}
					if runErr == nil && activeRun.ActorAllowed && activeRun.TaintCompatible {
						deliveryMode = string(httpapi.MessageDeliveryModeSteer)
					}
				}
			}
		}

		postedAuthor = human
		posted, err = messagecreation.Create(ctx, queries, messagecreation.Draft{
			TenantID:     parent.TenantID,
			RoomID:       parent.ID,
			Author:       human,
			DeliveryMode: deliveryMode,
			Content:      recapContent,
			Validated:    true,
			Mentions:     mentions,
		})
		if err != nil {
			return httpapi.SideChatRecapResult{}, internal("publish Side Chat recap message", err)
		}
	}

	if _, err := queries.AdvanceRoomMemberReadState(ctx, store.AdvanceRoomMemberReadStateParams{
		RoomID: parent.ID, ActorID: human.ID, ReadThroughRoomSeq: posted.RoomSeq,
	}); err != nil {
		return httpapi.SideChatRecapResult{}, internal("advance parent Room read state after recap", err)
	}

	if request.Archive != nil && *request.Archive {
		updated, archiveErr := queries.UpdateSideChatRoom(ctx, store.UpdateSideChatRoomParams{
			SideChatID:        sideChat.ID,
			ParentRoomID:      parent.ID,
			SetArchived:       true,
			Archived:          true,
			ArchivedByActorID: human.ID,
			CallerActorID:     human.ID,
		})
		if archiveErr != nil {
			return httpapi.SideChatRecapResult{}, internal("archive Side Chat after recap", archiveErr)
		}
		roomProjection, projErr := projectSideChatRoomModel(ctx, queries, updated, accountID)
		if projErr != nil {
			return httpapi.SideChatRecapResult{}, projErr
		}
		if _, err := roomevent.Append(ctx, queries, roomevent.Input{
			TenantID:   updated.TenantID,
			RoomID:     updated.ID,
			EventType:  "room.updated",
			ActorID:    human.ID,
			ResourceID: updated.ID,
			Payload:    map[string]any{"kind": "room.updated", "room": roomProjection},
		}); err != nil {
			return httpapi.SideChatRecapResult{}, internal("append archived Side Chat event", err)
		}
	}

	summaryRow, err := queries.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
		SideChatID:   sideChat.ID,
		ParentRoomID: parent.ID,
		AccountID:    accountID,
	})
	if err != nil {
		return httpapi.SideChatRecapResult{}, internal("load recapped Side Chat summary", err)
	}
	segmentsJSON, err := json.Marshal(posted.Message.Segments)
	if err != nil {
		return httpapi.SideChatRecapResult{}, internal("marshal recap Message segments", err)
	}
	var cardTitleParam pgtype.Text
	if cardTitle != "" {
		cardTitleParam = pgtype.Text{String: cardTitle, Valid: true}
	}
	recapMsg, err := messageModel(
		posted.Message.ID, parent.TenantID, parent.ID,
		pgtype.Int8{Int64: posted.RoomSeq, Valid: true},
		posted.Message.RawMessage, segmentsJSON, posted.Message.MessageKind,
		posted.Message.DeliveryMode,
		pgtype.Text{}, pgtype.Text{},
		cardTitleParam, pgtype.Text{},
		posted.Message.MentionEveryone,
		pgtype.Timestamptz{Time: posted.Message.CreatedAt, Valid: true},
		postedAuthor,
	)
	if err != nil {
		return httpapi.SideChatRecapResult{}, internal("encode recap Message", err)
	}
	result := httpapi.SideChatRecapResult{
		SideChat:          sideChatSummaryFromGetRow(summaryRow),
		Message:           recapMsg,
		Steered:           steered,
		DowngradedToQueue: downgradedToQueue,
		LocalRunId:        localRunID,
	}
	if replayBody, marshalErr := json.Marshal(result); marshalErr != nil {
		return httpapi.SideChatRecapResult{}, internal("encode Side Chat recap replay", marshalErr)
	} else if err := idempotency.Save(ctx, tx, key, hash, idempotency.Record{ResourceID: posted.Message.ID, Status: http.StatusCreated, Body: replayBody}); err != nil {
		return httpapi.SideChatRecapResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.SideChatRecapResult{}, internal("commit Side Chat recap", err)
	}
	if wantSteer {
		// room_events_queue_agent_inputs is DEFERRABLE INITIALLY DEFERRED, so
		// place_agent_inbox_input runs at COMMIT; inspect the committed outcome now.
		outcome, outcomeErr := s.queries.GetMessageSteerDeliveryOutcome(ctx, store.GetMessageSteerDeliveryOutcomeParams{
			TenantID:  parent.TenantID,
			MessageID: posted.Message.ID,
		})
		if outcomeErr != nil {
			return httpapi.SideChatRecapResult{}, internal("inspect Side Chat steer outcome", outcomeErr)
		}
		didSteer := outcome.Steered
		didDowngrade := !didSteer
		result.Steered = &didSteer
		result.DowngradedToQueue = &didDowngrade
		if outcome.LocalRunID != "" {
			runIDCopy := outcome.LocalRunID
			result.LocalRunId = &runIDCopy
		}
	}
	return result, nil
}

func projectSideChatRoomModel(ctx context.Context, queries *store.Queries, updated store.Room, accountID string) (httpapi.Room, error) {
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: updated.CreatedByActorID, TenantID: updated.TenantID})
	if err != nil {
		return httpapi.Room{}, internal("resolve Side Chat creator", err)
	}
	peer, err := queries.GetSideChatDirectPeerForAccount(ctx, store.GetSideChatDirectPeerForAccountParams{
		RoomID: updated.ID, AccountID: accountID,
	})
	switch {
	case err == nil:
		peerActor := store.Actor{
			ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind,
			DisplayName: peer.DisplayName, AccountID: peer.AccountID,
			Handle: peer.Handle, CreatedAt: peer.CreatedAt,
		}
		return sideChatRoomModel(updated, creator, peerActor, peer.Active, peer.Archived), nil
	case errors.Is(err, pgx.ErrNoRows):
		return groupSideChatRoomModel(updated, creator), nil
	default:
		return httpapi.Room{}, internal("resolve Side Chat peer", err)
	}
}

// maybeAutoTitleSideChat derives and saves a short title from the Human's first
// conversation message when an unnamed Side Chat still has auto_title enabled.
func maybeAutoTitleSideChat(ctx context.Context, queries *store.Queries, room store.Room, caller store.Actor, rawMessage string) error {
	if !room.SideChatOfRoomID.Valid || !room.AutoTitle {
		return nil
	}
	derived := deriveSideChatTitle(rawMessage)
	if derived == "" {
		return nil
	}
	updated, err := queries.AutoTitleSideChatRoom(ctx, store.AutoTitleSideChatRoomParams{
		RoomID: room.ID, Title: derived,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	model, err := projectSideChatRoomModel(ctx, queries, updated, caller.AccountID.String)
	if err != nil {
		return err
	}
	_, err = roomevent.Append(ctx, queries, roomevent.Input{
		TenantID:   updated.TenantID,
		RoomID:     updated.ID,
		EventType:  "room.updated",
		ActorID:    caller.ID,
		ResourceID: updated.ID,
		Payload:    map[string]any{"kind": "room.updated", "room": model},
	})
	return err
}
