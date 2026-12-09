package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	defaultSideChatTitle       = "Side Chat"
	sideChatForkedCardTitle    = "Forked from main chat"
	sideChatAutoTitleMaxRunes  = 40
	sideChatForkExcerptRunes   = 1800
	sideChatRecapMaxRunes      = 10000
	sideChatRecapAutoMaxRunes  = 1400
	sideChatRecapFetchMessages = 12
	sideChatMaxInitialPrompt   = 50000
)

var (
	// ErrSideChatParentNotDirect reports a Side Chat request targeting a Room
	// that is not a top-level 1:1 Direct Room.
	ErrSideChatParentNotDirect = errors.New("side chats require a 1:1 Direct Room")
	// ErrSideChatForkMessageNotFound reports a forked_from_message_id that is
	// not a visible conversation Message in the parent Direct Room.
	ErrSideChatForkMessageNotFound = errors.New("forked source Message was not found")
	// ErrSideChatInvalidInput reports malformed Side Chat request fields.
	ErrSideChatInvalidInput = errors.New("side chat request is invalid")
	// ErrSideChatEmpty reports a recap request without custom summary on a Side
	// Chat that has no substantive conversation Messages yet.
	ErrSideChatEmpty = errors.New("side chat has no messages to summarize")
)

type sideChatSummaryRow struct {
	ID                       string
	TenantID                 string
	SideChatOfRoomID         string
	Title                    string
	ForkedFromMessageID      string
	QuickAskEphemeral        bool
	ReasoningEffortOverride  string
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
	model := httpapi.SideChatSummary{
		Id:                 row.ID,
		TenantId:           row.TenantID,
		SideChatOfRoomId:   row.SideChatOfRoomID,
		Title:              row.Title,
		RunState:           runState,
		UnreadMessageCount: row.UnreadMessageCount,
		CreatedAt:          row.CreatedAt.Time,
		UpdatedAt:          row.UpdatedAt.Time,
	}
	if row.ForkedFromMessageID != "" {
		forked := row.ForkedFromMessageID
		model.ForkedFromMessageId = &forked
	}
	if row.QuickAskEphemeral {
		ephemeral := true
		model.Ephemeral = &ephemeral
	}
	if row.ReasoningEffortOverride != "" {
		effort := row.ReasoningEffortOverride
		model.ReasoningEffortOverride = &effort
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
		Title:                    row.Title,
		ForkedFromMessageID:      row.ForkedFromMessageID,
		QuickAskEphemeral:        row.QuickAskEphemeral,
		ReasoningEffortOverride:  row.ReasoningEffortOverride,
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
		Title:                    row.Title,
		ForkedFromMessageID:      row.ForkedFromMessageID,
		QuickAskEphemeral:        row.QuickAskEphemeral,
		ReasoningEffortOverride:  row.ReasoningEffortOverride,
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
		Title:                    row.Title,
		ForkedFromMessageID:      row.ForkedFromMessageID,
		QuickAskEphemeral:        row.QuickAskEphemeral,
		ReasoningEffortOverride:  row.ReasoningEffortOverride,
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

func buildSideChatRecapBody(sideChat store.Room, customSummary string, recentDesc []store.ListRecentSideChatMessagesForRecapRow) (string, error) {
	linkLine := sideChatLinkMarkdown(sideChat.TenantID, sideChat.ID, sideChat.Name)
	if trimmed := strings.TrimSpace(customSummary); trimmed != "" {
		return trimmed + "\n\n" + linkLine, nil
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
			return truncateRunes(strings.TrimSpace(row.Body), sideChatRecapAutoMaxRunes) + "\n\n" + linkLine, nil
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
	return truncateRunes(strings.Join(lines, "\n"), sideChatRecapAutoMaxRunes) + "\n\n" + linkLine, nil
}

func authorizeDirectRoomParent(ctx context.Context, queries *store.Queries, accountID, roomID string) (store.Room, store.GetDirectRoomPeerForAccountRow, error) {
	parent, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, store.GetDirectRoomPeerForAccountRow{}, err
	}
	if parent.DeletionStartedAt.Valid {
		return store.Room{}, store.GetDirectRoomPeerForAccountRow{}, pgx.ErrNoRows
	}
	if !parent.DirectHumanActorID.Valid || !parent.DirectAgentActorID.Valid ||
		parent.ParentRoomID.Valid || parent.SideChatOfRoomID.Valid {
		return store.Room{}, store.GetDirectRoomPeerForAccountRow{}, ErrSideChatParentNotDirect
	}
	peer, err := queries.GetDirectRoomPeerForAccount(ctx, store.GetDirectRoomPeerForAccountParams{
		RoomID: parent.ID, AccountID: accountID,
	})
	if err != nil {
		return store.Room{}, store.GetDirectRoomPeerForAccountRow{}, err
	}
	return parent, peer, nil
}

// ListSideChats lists the calling Human's Side Chats for a 1:1 Direct Room.
func (s *Service) ListSideChats(ctx context.Context, accountID, roomID string, includeArchived bool, ephemeralFilter string) (httpapi.SideChatList, error) {
	normalizedEphemeral, err := normalizeSideChatEphemeralFilter(ephemeralFilter)
	if err != nil {
		return httpapi.SideChatList{}, err
	}
	if _, _, err := authorizeDirectRoomParent(ctx, s.queries, accountID, roomID); err != nil {
		return httpapi.SideChatList{}, err
	}
	rows, err := s.queries.ListSideChatsForDirectRoom(ctx, store.ListSideChatsForDirectRoomParams{
		ParentRoomID:    roomID,
		AccountID:       accountID,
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

// ListTenantSideChats lists the calling Human's Side Chats across all Direct
// Rooms in a Tenant.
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

// CreateSideChat creates a lightweight parallel Side Chat attached to a 1:1
// Direct Room with zero approval cards and an independent Meta Execution Context.
func (s *Service) CreateSideChat(ctx context.Context, accountID, roomID string, request httpapi.SideChatCreateRequest) (httpapi.SideChatSummary, error) {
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
	ephemeral := request.Ephemeral != nil && *request.Ephemeral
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

	parent, peer, err := authorizeDirectRoomParent(ctx, queries, accountID, roomID)
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	if !peer.Active {
		return httpapi.SideChatSummary{}, ErrDirectRoomPeerInactive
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
		if source.MessageKind != "conversation" {
			return httpapi.SideChatSummary{}, ErrSideChatForkMessageNotFound
		}
		forkedSource = &source
	}

	human, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: parent.TenantID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.SideChatSummary{}, internal("load Side Chat creator", err)
	}
	agent := store.Actor{
		ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind,
		DisplayName: peer.DisplayName, AccountID: peer.AccountID,
		Handle: peer.Handle, CreatedAt: peer.CreatedAt,
	}

	if err := tenantmembership.LockAgent(ctx, queries, agent.ID); err != nil {
		return httpapi.SideChatSummary{}, internal("lock Side Chat Agent", err)
	}

	title := defaultSideChatTitle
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
		Creator:                   human,
		Owner:                     human,
		MemberActorIDs:            []string{agent.ID},
		AgentsAuthorized:          true,
		SuppressAgentMetaContexts: true,
	})
	if err != nil {
		return httpapi.SideChatSummary{}, internal("create Side Chat Room", err)
	}

	var forkedIDParam pgtype.Text
	if forkedSource != nil {
		forkedIDParam = pgtype.Text{String: forkedSource.ID, Valid: true}
	}
	if _, err := queries.MarkSideChatRoom(ctx, store.MarkSideChatRoomParams{
		RoomID:                  created.Room.ID,
		TenantID:                parent.TenantID,
		SideChatOfRoomID:        parent.ID,
		ForkedFromMessageID:     forkedIDParam,
		AutoTitle:               autoTitle,
		QuickAskEphemeral:       ephemeral,
		ReasoningEffortOverride: reasoningEffortOverride,
	}); err != nil {
		return httpapi.SideChatSummary{}, internal("mark Side Chat Room", err)
	}

	// Materialize the independent meta:<agent_id>:room:<side_chat_id> Context
	// ONLY after MarkSideChatRoom so room_kind is stamped as 'direct'.
	if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, agent.ID); err != nil {
		return httpapi.SideChatSummary{}, internal("materialize Side Chat Meta Context", err)
	}

	if forkedSource != nil {
		cardBody := formatForkedContextCard(forkedSource.AuthorDisplayName, forkedSource.Body)
		content, normErr := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: cardBody}})
		if normErr != nil {
			return httpapi.SideChatSummary{}, internal("normalize forked context card", normErr)
		}
		posted, postErr := messagecreation.Create(ctx, queries, messagecreation.Draft{
			TenantID:  parent.TenantID,
			RoomID:    created.Room.ID,
			Author:    agent,
			Content:   content,
			CardTitle: sideChatForkedCardTitle,
			Validated: true,
			Mentions:  []store.Actor{},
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
		if _, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
			TenantID:  parent.TenantID,
			RoomID:    created.Room.ID,
			Author:    human,
			Content:   promptContent,
			Validated: true,
			Mentions:  []store.Actor{},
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
	if err := tx.Commit(ctx); err != nil {
		return httpapi.SideChatSummary{}, internal("commit Side Chat creation", err)
	}
	return sideChatSummaryFromGetRow(summaryRow), nil
}

// UpdateSideChat renames, archives, restores, promotes, or adjusts the
// reasoning effort override of a Side Chat of a Direct Room.
func (s *Service) UpdateSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatUpdateRequest) (httpapi.SideChatSummary, error) {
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
	if request.Title == nil && request.Archived == nil && !promote && !setEffort && !clearEffort {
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
	setArchived := request.Archived != nil
	archivedValue := request.Archived != nil && *request.Archived

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)

	parent, peer, err := authorizeDirectRoomParent(ctx, queries, accountID, roomID)
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	if err := roomcreation.LockMembership(ctx, queries, sideChatID); err != nil {
		return httpapi.SideChatSummary{}, err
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
		ArchivedByActorID:            parent.DirectHumanActorID.String,
	})
	if err != nil {
		return httpapi.SideChatSummary{}, err
	}
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: updated.CreatedByActorID, TenantID: updated.TenantID})
	if err != nil {
		return httpapi.SideChatSummary{}, internal("resolve Side Chat creator", err)
	}
	peerActor := store.Actor{
		ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind,
		DisplayName: peer.DisplayName, AccountID: peer.AccountID,
		Handle: peer.Handle, CreatedAt: peer.CreatedAt,
	}
	roomProjection := sideChatRoomModel(updated, creator, peerActor, peer.Active)
	if _, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID:   updated.TenantID,
		RoomID:     updated.ID,
		EventType:  "room.updated",
		ActorID:    parent.DirectHumanActorID.String,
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
	if err := tx.Commit(ctx); err != nil {
		return httpapi.SideChatSummary{}, internal("commit Side Chat update", err)
	}
	return sideChatSummaryFromGetRow(summaryRow), nil
}

// RecapSideChat posts a concise conclusion card from a Side Chat back into its
// parent Direct Room, optionally archiving the Side Chat in the same transaction.
func (s *Service) RecapSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatRecapRequest) (httpapi.SideChatRecapResult, error) {
	customSummary := ""
	if request.Summary != nil {
		customSummary = strings.TrimSpace(*request.Summary)
		if customSummary == "" || utf8.RuneCountInString(customSummary) > sideChatRecapMaxRunes {
			return httpapi.SideChatRecapResult{}, ErrSideChatInvalidInput
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.SideChatRecapResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)

	parent, peer, err := authorizeDirectRoomParent(ctx, queries, accountID, roomID)
	if err != nil {
		return httpapi.SideChatRecapResult{}, err
	}
	if !peer.Active {
		return httpapi.SideChatRecapResult{}, ErrDirectRoomPeerInactive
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
	recapContent, err := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: recapBody}})
	if err != nil {
		return httpapi.SideChatRecapResult{}, internal("normalize Side Chat recap", err)
	}

	agent := store.Actor{
		ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind,
		DisplayName: peer.DisplayName, AccountID: peer.AccountID,
		Handle: peer.Handle, CreatedAt: peer.CreatedAt,
	}
	cardTitle := formatRecapCardTitle(sideChat.Name)
	posted, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
		TenantID:  parent.TenantID,
		RoomID:    parent.ID,
		Author:    agent,
		Content:   recapContent,
		CardTitle: cardTitle,
		Validated: true,
		Mentions:  []store.Actor{},
	})
	if err != nil {
		return httpapi.SideChatRecapResult{}, internal("publish Side Chat recap card", err)
	}
	if _, err := queries.AdvanceRoomMemberReadState(ctx, store.AdvanceRoomMemberReadStateParams{
		RoomID: parent.ID, ActorID: parent.DirectHumanActorID.String, ReadThroughRoomSeq: posted.RoomSeq,
	}); err != nil {
		return httpapi.SideChatRecapResult{}, internal("advance Direct Room read state after recap", err)
	}

	if request.Archive != nil && *request.Archive {
		updated, archiveErr := queries.UpdateSideChatRoom(ctx, store.UpdateSideChatRoomParams{
			SideChatID:        sideChat.ID,
			ParentRoomID:      parent.ID,
			SetArchived:       true,
			Archived:          true,
			ArchivedByActorID: parent.DirectHumanActorID.String,
		})
		if archiveErr != nil {
			return httpapi.SideChatRecapResult{}, internal("archive Side Chat after recap", archiveErr)
		}
		creator, creatorErr := queries.GetActor(ctx, store.GetActorParams{ID: updated.CreatedByActorID, TenantID: updated.TenantID})
		if creatorErr != nil {
			return httpapi.SideChatRecapResult{}, internal("resolve Side Chat creator", creatorErr)
		}
		roomProjection := sideChatRoomModel(updated, creator, agent, peer.Active)
		if _, err := roomevent.Append(ctx, queries, roomevent.Input{
			TenantID:   updated.TenantID,
			RoomID:     updated.ID,
			EventType:  "room.updated",
			ActorID:    parent.DirectHumanActorID.String,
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
	recapMsg, err := messageModel(
		posted.Message.ID, parent.TenantID, parent.ID,
		pgtype.Int8{Int64: posted.RoomSeq, Valid: true},
		posted.Message.RawMessage, segmentsJSON, posted.Message.MessageKind,
		posted.Message.DeliveryMode,
		pgtype.Text{}, pgtype.Text{},
		pgtype.Text{String: cardTitle, Valid: true}, pgtype.Text{},
		pgtype.Timestamptz{Time: posted.Message.CreatedAt, Valid: true},
		agent,
	)
	if err != nil {
		return httpapi.SideChatRecapResult{}, internal("encode recap Message", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.SideChatRecapResult{}, internal("commit Side Chat recap", err)
	}
	return httpapi.SideChatRecapResult{
		SideChat: sideChatSummaryFromGetRow(summaryRow),
		Message:  recapMsg,
	}, nil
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
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: updated.CreatedByActorID, TenantID: updated.TenantID})
	if err != nil {
		return err
	}
	peer, err := queries.GetSideChatDirectPeerForAccount(ctx, store.GetSideChatDirectPeerForAccountParams{
		RoomID: updated.ID, AccountID: caller.AccountID.String,
	})
	if err != nil {
		return err
	}
	peerActor := store.Actor{
		ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind,
		DisplayName: peer.DisplayName, AccountID: peer.AccountID,
		Handle: peer.Handle, CreatedAt: peer.CreatedAt,
	}
	model := sideChatRoomModel(updated, creator, peerActor, peer.Active)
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
