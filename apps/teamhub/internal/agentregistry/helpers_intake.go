package agentregistry

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxIntakeIntentRunes   = 1000
	maxConfirmedSummaryLen = 2000
	maxSelectedSourceMsgs  = 20
)

// PlanHelperIntake proposes structured purpose options, checks whether a
// default Runtime placement exists, matches similar active Helpers of the
// Sponsor, and returns authorized excerpts for any selected conversation
// messages without mutating any state.
func (s *Service) PlanHelperIntake(
	ctx context.Context,
	accountID, tenantID string,
	request httpapi.HelperIntakePlanRequest,
) (httpapi.HelperIntakePlanResponse, error) {
	intent := strings.TrimSpace(request.Intent)
	if intent == "" || !utf8.ValidString(intent) || utf8.RuneCountInString(intent) > maxIntakeIntentRunes {
		return httpapi.HelperIntakePlanResponse{}, ErrHelperInvalidInput
	}
	selectedPurpose := httpapi.HelperPurposeOneTimeGoal
	if request.PreferredPurpose != nil {
		if !ValidHelperPurpose(*request.PreferredPurpose) {
			return httpapi.HelperIntakePlanResponse{}, ErrHelperInvalidInput
		}
		selectedPurpose = *request.PreferredPurpose
	}

	tx, queries, err := s.beginReadOnlyHelperTx(ctx)
	if err != nil {
		return httpapi.HelperIntakePlanResponse{}, err
	}
	defer tx.Rollback(ctx)

	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.HelperIntakePlanResponse{}, ErrHelperNotFound
	}
	if err != nil {
		return httpapi.HelperIntakePlanResponse{}, err
	}

	extracts, err := loadAuthorizedConversationExtractsInTx(ctx, queries, accountID, tenantID, request.SourceRoomId, request.SourceMessageIds)
	if err != nil {
		return httpapi.HelperIntakePlanResponse{}, err
	}

	defaultRuntimeAvailable := false
	if placement, rtErr := queries.GetSponsorAnotherMePlacement(ctx, store.GetSponsorAnotherMePlacementParams{
		TenantID: tenantID, SponsorActorID: caller.ID,
	}); rtErr == nil && placement.ComputerID.Valid && placement.LocalRuntimeType.Valid && placement.WorkspaceGrantID.Valid {
		defaultRuntimeAvailable = true
	} else if rtErr != nil && !errors.Is(rtErr, pgx.ErrNoRows) {
		return httpapi.HelperIntakePlanResponse{}, rtErr
	}

	similar, err := matchSimilarHelpersInTx(ctx, queries, tenantID, caller.ID, intent, extracts)
	if err != nil {
		return httpapi.HelperIntakePlanResponse{}, err
	}

	return httpapi.HelperIntakePlanResponse{
		ConsentRequired:         true,
		DefaultRuntimeAvailable: defaultRuntimeAvailable,
		SelectedPurpose:         selectedPurpose,
		PurposeOptions: []httpapi.HelperPurposeOption{
			{
				Purpose:                        httpapi.HelperPurposeOneTimeGoal,
				FollowUpField:                  httpapi.HelperFollowUpFieldCompletionCriterion,
				CreatesEnabledRoutineByDefault: false,
			},
			{
				Purpose:                        httpapi.HelperPurposeOngoingHelp,
				FollowUpField:                  httpapi.HelperFollowUpFieldReminderPreference,
				CreatesEnabledRoutineByDefault: false,
			},
			{
				Purpose:                        httpapi.HelperPurposeOnDemandQa,
				FollowUpField:                  httpapi.HelperFollowUpFieldReferenceSources,
				CreatesEnabledRoutineByDefault: false,
			},
		},
		SimilarHelpers:       similar,
		ConversationExtracts: extracts,
	}, nil
}

// CreateOrReuseHelperFromConversation turns a confirmed summary (and optional
// explicitly authorized conversation messages) into either a new Helper or a
// reuse action on an existing Helper. Requires confirmed=true and never auto-
// enables Routines or copies unselected chat history.
func (s *Service) CreateOrReuseHelperFromConversation(
	ctx context.Context,
	accountID, tenantID, key string,
	request httpapi.HelperFromConversationRequest,
	projectWorkItem func(workitem.Item) httpapi.WorkItem,
) (idempotency.Result, error) {
	if !request.Confirmed {
		return idempotency.Result{}, ErrHelperConsentRequired
	}
	if strings.TrimSpace(key) == "" {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	summary := strings.TrimSpace(request.ConfirmedSummary)
	if summary == "" || !utf8.ValidString(summary) || utf8.RuneCountInString(summary) > maxConfirmedSummaryLen {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	if request.Action != httpapi.HelperFromConversationActionCreateHelper && request.Action != httpapi.HelperFromConversationActionReuseHelper {
		return idempotency.Result{}, ErrHelperInvalidInput
	}

	idemKey := idempotency.AccountKey(accountID, "helperFromConversation:"+tenantID, key)
	requestHash := idempotency.HashRequest(request)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return idempotency.Result{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)

	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return idempotency.Result{}, err
	}
	var (
		resp                httpapi.HelperFromConversationResponse
		status              int
		needCreateGoalTitle string
		needSendBrief       bool
		resumedPending      bool
	)
	record, found, err := lookupIdempotentRecord(ctx, tx, idemKey, requestHash)
	if isIdempotencyConflict(err) {
		return idempotency.Result{}, idempotency.ErrConflict
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if found {
		if !record.Reserved {
			if err := tx.Commit(ctx); err != nil {
				return idempotency.Result{}, err
			}
			return idempotentReplay(record), nil
		}
		if err := json.Unmarshal(record.Body, &resp); err != nil {
			return idempotency.Result{}, err
		}
		status = record.Status
		resumedPending = true
	}

	if !resumedPending {
		caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
			TenantID: tenantID, AccountID: textValue(accountID),
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return idempotency.Result{}, ErrHelperNotFound
		}
		if err != nil {
			return idempotency.Result{}, err
		}

		// Verify authorization for every explicitly selected conversation message.
		if _, err := loadAuthorizedConversationExtractsInTx(ctx, queries, accountID, tenantID, request.SourceRoomId, request.SourceMessageIds); err != nil {
			return idempotency.Result{}, err
		}

		var (
			targetActorID          string
			agentModel             httpapi.TenantAgent
			createdKnowledgeSource *httpapi.HelperKnowledgeSource
		)

		switch request.Action {
		case httpapi.HelperFromConversationActionCreateHelper:
			status = http.StatusCreated
			if request.Name == nil || strings.TrimSpace(*request.Name) == "" {
				return idempotency.Result{}, ErrHelperInvalidInput
			}
			name := strings.TrimSpace(*request.Name)
			if !utf8.ValidString(name) || utf8.RuneCountInString(name) > 120 {
				return idempotency.Result{}, ErrHelperInvalidInput
			}
			purpose := httpapi.HelperPurposeOneTimeGoal
			if request.HelperPurpose != nil {
				if !ValidHelperPurpose(*request.HelperPurpose) {
					return idempotency.Result{}, ErrHelperInvalidInput
				}
				purpose = *request.HelperPurpose
			}
			if request.HelperRule != nil && (!utf8.ValidString(*request.HelperRule) || utf8.RuneCountInString(strings.TrimSpace(*request.HelperRule)) > 500) {
				return idempotency.Result{}, ErrHelperInvalidInput
			}
			if request.Description != nil {
				if _, ok := NormalizeAgentDescription(*request.Description); !ok {
					return idempotency.Result{}, ErrHelperInvalidInput
				}
			}
			if request.Instructions != nil {
				trimmed := strings.TrimSpace(*request.Instructions)
				if trimmed == "" || !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > MaxInstructionsRunes {
					return idempotency.Result{}, ErrHelperInvalidInput
				}
			}
			if request.AvatarKey != nil && !ValidAgentAvatarKey(*request.AvatarKey) {
				return idempotency.Result{}, ErrHelperInvalidInput
			}
			if err := validateOptionalGoalTitle(request.InitialGoalTitle); err != nil {
				return idempotency.Result{}, err
			}
			if err := lockAgentSponsorAdvisory(ctx, queries, caller.ID); err != nil {
				return idempotency.Result{}, err
			}
			runtimeCfg, followsAnotherMe, rtErr := resolveHelperRuntimeInTx(ctx, queries, tenantID, caller.ID, request.Runtime, nil)
			if rtErr != nil {
				return idempotency.Result{}, rtErr
			}
			createReq := buildGeneralHelperCreateRequest(name, request.Description, request.Instructions, request.AvatarKey, &purpose, request.HelperRule, runtimeCfg)
			newActorID, agentBody, createErr := createHelperAgent(
				ctx, tx, queries, tenantID, caller.ID, createReq, followsAnotherMe,
			)
			if createErr != nil {
				return idempotency.Result{}, createErr
			}
			if err := json.Unmarshal(agentBody, &agentModel); err != nil {
				return idempotency.Result{}, err
			}
			targetActorID = newActorID

			noteTitle := strings.TrimSpace(optionalString(request.NoteTitle))
			if noteTitle == "" {
				noteTitle = "Conversation brief"
			}
			if !utf8.ValidString(noteTitle) || utf8.RuneCountInString(noteTitle) > maxKnowledgeTitleRunes {
				return idempotency.Result{}, ErrHelperInvalidInput
			}
			ksParams := store.CreateAgentKnowledgeSourceParams{
				ID:               idgen.New("aks"),
				TenantID:         tenantID,
				AgentActorID:     targetActorID,
				SourceKind:       string(httpapi.HelperKnowledgeSourceKindNote),
				Title:            noteTitle,
				Content:          summary,
				ProvenanceLabel:  "From conversation",
				CreatedByActorID: caller.ID,
			}
			ksRow, ksErr := insertKnowledgeSource(ctx, queries, ksParams)
			if ksErr != nil {
				return idempotency.Result{}, ksErr
			}
			ksModel := knowledgeSourceModel(ksRow)
			createdKnowledgeSource = &ksModel

			if request.InitialGoalTitle != nil && strings.TrimSpace(*request.InitialGoalTitle) != "" {
				needCreateGoalTitle = strings.TrimSpace(*request.InitialGoalTitle)
			} else if request.CreateInitialGoal != nil && *request.CreateInitialGoal {
				needCreateGoalTitle = truncateKnowledgeExcerpt(name, 200)
			}

		case httpapi.HelperFromConversationActionReuseHelper:
			status = http.StatusOK
			tid, tidErr := requireTargetAgentActorID(request.TargetAgentActorId)
			if tidErr != nil {
				return idempotency.Result{}, tidErr
			}
			lockedRow, lockErr := lockActiveGeneralHelperInTx(ctx, queries, accountID, tenantID, caller.ID, tid)
			if lockErr != nil {
				return idempotency.Result{}, lockErr
			}
			targetActorID = tid
			reuseMode := httpapi.HelperReuseModeAddKnowledgeNote
			if request.ReuseMode != nil {
				reuseMode = *request.ReuseMode
			}
			switch reuseMode {
			case httpapi.HelperReuseModeAddKnowledgeNote, httpapi.HelperReuseModeOpenAndNote:
				noteTitle := strings.TrimSpace(optionalString(request.NoteTitle))
				if noteTitle == "" {
					noteTitle = "Conversation note"
				}
				if !utf8.ValidString(noteTitle) || utf8.RuneCountInString(noteTitle) > maxKnowledgeTitleRunes {
					return idempotency.Result{}, ErrHelperInvalidInput
				}
				ksParams := store.CreateAgentKnowledgeSourceParams{
					ID:               idgen.New("aks"),
					TenantID:         tenantID,
					AgentActorID:     targetActorID,
					SourceKind:       string(httpapi.HelperKnowledgeSourceKindNote),
					Title:            noteTitle,
					Content:          summary,
					ProvenanceLabel:  "From conversation",
					CreatedByActorID: caller.ID,
				}
				ksRow, ksErr := insertKnowledgeSource(ctx, queries, ksParams)
				if ksErr != nil {
					return idempotency.Result{}, ksErr
				}
				ksModel := knowledgeSourceModel(ksRow)
				createdKnowledgeSource = &ksModel
			case httpapi.HelperReuseModeCreateGoal:
				if err := validateOptionalGoalTitle(request.GoalTitle); err != nil {
					return idempotency.Result{}, err
				}
				goalTitle := strings.TrimSpace(optionalString(request.GoalTitle))
				if goalTitle == "" {
					goalTitle = truncateKnowledgeExcerpt(summary, 120)
				}
				needCreateGoalTitle = goalTitle
			case httpapi.HelperReuseModeSendBriefMessage:
				needSendBrief = true
			default:
				return idempotency.Result{}, ErrHelperInvalidInput
			}
			agentModel, err = buildTenantAgentModelInTx(ctx, queries, tenantID, caller.ID, lockedRow)
			if err != nil {
				return idempotency.Result{}, err
			}
		}

		resp = httpapi.HelperFromConversationResponse{
			Action:                 request.Action,
			Agent:                  agentModel,
			CreatedKnowledgeSource: createdKnowledgeSource,
		}
		provisionalBody, err := json.Marshal(resp)
		if err != nil {
			return idempotency.Result{}, err
		}
		if err := reserveIdempotencyRecord(ctx, tx, idemKey, requestHash, targetActorID, status, provisionalBody); err != nil {
			return idempotency.Result{}, err
		}
	} else {
		if request.Action == httpapi.HelperFromConversationActionCreateHelper {
			if request.InitialGoalTitle != nil && strings.TrimSpace(*request.InitialGoalTitle) != "" {
				needCreateGoalTitle = strings.TrimSpace(*request.InitialGoalTitle)
			} else if request.CreateInitialGoal != nil && *request.CreateInitialGoal {
				needCreateGoalTitle = truncateKnowledgeExcerpt(resp.Agent.Actor.DisplayName, 200)
			}
		} else if request.ReuseMode != nil {
			switch *request.ReuseMode {
			case httpapi.HelperReuseModeCreateGoal:
				if err := validateOptionalGoalTitle(request.GoalTitle); err != nil {
					return idempotency.Result{}, err
				}
				goalTitle := strings.TrimSpace(optionalString(request.GoalTitle))
				if goalTitle == "" {
					goalTitle = truncateKnowledgeExcerpt(summary, 120)
				}
				needCreateGoalTitle = goalTitle
			case httpapi.HelperReuseModeSendBriefMessage:
				needSendBrief = true
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return idempotency.Result{}, err
	}

	targetActorID := resp.Agent.Actor.Id
	if s.collaboration == nil {
		return idempotency.Result{}, internal("open Helper Direct Room", errors.New("collaboration service is not configured"))
	}
	direct, err := s.collaboration.OpenDirectRoom(ctx, accountID, tenantID, targetActorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	directRoomID := direct.Room.Id
	resp.DirectRoomId = directRoomID
	resp.Agent.DirectRoomId = &directRoomID

	if needCreateGoalTitle != "" {
		if s.workItems == nil || projectWorkItem == nil {
			return idempotency.Result{}, internal(
				"create Helper goal from conversation",
				errors.New("work item service is not configured"),
			)
		}
		goalInput := workitem.CreateInput{
			Kind:                "issue",
			Title:               needCreateGoalTitle,
			Description:         summary,
			Priority:            "medium",
			AssigneeActorIDs:    []string{targetActorID},
			AssigneeActorIDsSet: true,
			OriginRoomID:        directRoomID,
		}
		wiRes, wiErr := s.createGoal(ctx, accountID, tenantID, key+":goal", goalInput)
		if wiErr != nil {
			return idempotency.Result{}, wiErr
		}
		projected := projectWorkItem(wiRes.Value)
		resp.CreatedWorkItem = &projected
	}

	if needSendBrief {
		var seg httpapi.MessageSegment
		if err := seg.FromTextSegment(httpapi.TextSegment{
			Type:    "text",
			Content: summary,
		}); err != nil {
			return idempotency.Result{}, err
		}
		msgReq := httpapi.MessageCreateRequest{
			RawMessage: summary,
			Segments:   []httpapi.MessageSegment{seg},
		}
		content, normErr := collaboration.NormalizeMessageCreateRequest(msgReq)
		if normErr != nil {
			return idempotency.Result{}, normErr
		}
		msgRes, msgErr := s.collaboration.CreateMessage(ctx, accountID, directRoomID, msgReq, content, key+":msg")
		if msgErr != nil {
			return idempotency.Result{}, msgErr
		}
		var posted httpapi.Message
		if unmarshalErr := json.Unmarshal(msgRes.Body, &posted); unmarshalErr == nil && posted.Id != "" {
			mid := posted.Id
			resp.PostedMessageId = &mid
		}
	}

	body, err := json.Marshal(resp)
	if err != nil {
		return idempotency.Result{}, err
	}

	return s.completeHelperIdempotency(
		ctx, idemKey, requestHash, targetActorID, status, body,
	)
}

func loadAuthorizedConversationExtractsInTx(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID string,
	sourceRoomID *httpapi.Id,
	sourceMessageIDs *[]httpapi.Id,
) ([]httpapi.HelperConversationExtract, error) {
	if sourceMessageIDs == nil || len(*sourceMessageIDs) == 0 {
		return []httpapi.HelperConversationExtract{}, nil
	}
	if sourceRoomID == nil || strings.TrimSpace(*sourceRoomID) == "" {
		return nil, ErrHelperInvalidInput
	}
	roomID := strings.TrimSpace(*sourceRoomID)
	uniqueIDs := make([]string, 0, len(*sourceMessageIDs))
	seen := make(map[string]struct{}, len(*sourceMessageIDs))
	for _, rawID := range *sourceMessageIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			return nil, ErrHelperInvalidInput
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		uniqueIDs = append(uniqueIDs, id)
	}
	if len(uniqueIDs) > maxSelectedSourceMsgs {
		return nil, ErrHelperInvalidInput
	}
	rows, err := queries.ListAuthorizedRoomMessagesByIDs(ctx, store.ListAuthorizedRoomMessagesByIDsParams{
		AccountID:  accountID,
		TenantID:   tenantID,
		RoomID:     roomID,
		MessageIds: uniqueIDs,
	})
	if err != nil {
		return nil, err
	}
	// Fail closed: every requested message ID must belong to sourceRoomID and be
	// readable by caller under room membership and left_room_seq bounds.
	if len(rows) != len(uniqueIDs) {
		return nil, ErrHelperNotFound
	}
	extracts := make([]httpapi.HelperConversationExtract, 0, len(rows))
	for _, row := range rows {
		extracts = append(extracts, httpapi.HelperConversationExtract{
			MessageId:         row.ID,
			AuthorDisplayName: row.AuthorDisplayName,
			Excerpt:           truncateKnowledgeExcerpt(strings.TrimSpace(row.Body), 400),
			CreatedAt:         row.CreatedAt.Time,
		})
	}
	return extracts, nil
}

func matchSimilarHelpersInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID, intent string,
	extracts []httpapi.HelperConversationExtract,
) ([]httpapi.HelperSimilarMatch, error) {
	var queryBuilder strings.Builder
	queryBuilder.WriteString(intent)
	for _, ex := range extracts {
		queryBuilder.WriteByte(' ')
		queryBuilder.WriteString(ex.Excerpt)
	}
	queryTokens := tokenizeForHelperSimilarity(queryBuilder.String())
	if len(queryTokens) == 0 {
		return []httpapi.HelperSimilarMatch{}, nil
	}

	helpers, err := queries.ListSponsorActiveHelpersForIntake(ctx, store.ListSponsorActiveHelpersForIntakeParams{
		TenantID: tenantID, SponsorActorID: sponsorActorID,
	})
	if err != nil {
		return nil, err
	}
	if len(helpers) == 0 {
		return []httpapi.HelperSimilarMatch{}, nil
	}
	helperActorIDs := make([]string, 0, len(helpers))
	for _, helper := range helpers {
		helperActorIDs = append(helperActorIDs, helper.ActorID)
	}
	knowledgeTitlesByAgent, err := loadHelperKnowledgeSourceTitles(ctx, queries, tenantID, helperActorIDs, helperIntakeKnowledgeSourceLimit)
	if err != nil {
		return nil, err
	}

	type scored struct {
		match httpapi.HelperSimilarMatch
		score int
	}
	matches := make([]scored, 0, 5)
	for _, helper := range helpers {
		bestScore := 0
		bestReason := httpapi.HelperSimilarMatchReasonDescription

		if nameScore := overlapScore(queryTokens, tokenizeForHelperSimilarity(helper.DisplayName)) * 3; nameScore > bestScore {
			bestScore = nameScore
			bestReason = httpapi.HelperSimilarMatchReasonName
		}
		if descScore := overlapScore(queryTokens, tokenizeForHelperSimilarity(helper.Description)) * 2; descScore > bestScore {
			bestScore = descScore
			bestReason = httpapi.HelperSimilarMatchReasonDescription
		}
		if ruleScore := overlapScore(queryTokens, tokenizeForHelperSimilarity(helper.HelperRule)) * 2; ruleScore > bestScore {
			bestScore = ruleScore
			bestReason = httpapi.HelperSimilarMatchReasonRule
		}
		for _, title := range knowledgeTitlesByAgent[helper.ActorID] {
			if ksScore := overlapScore(queryTokens, tokenizeForHelperSimilarity(title)); ksScore > bestScore {
				bestScore = ksScore
				bestReason = httpapi.HelperSimilarMatchReasonKnowledge
			}
		}
		if bestScore == 0 {
			continue
		}
		ref := httpapi.HelperReference{
			ActorId: helper.ActorID,
			Name:    helper.DisplayName,
		}
		if helper.Description != "" {
			desc := helper.Description
			ref.Description = &desc
		}
		if helper.AvatarKey != "" {
			key := helper.AvatarKey
			ref.AvatarKey = &key
		}
		if helper.HelperPurpose.Valid && helper.HelperPurpose.String != "" {
			purpose := httpapi.HelperPurpose(helper.HelperPurpose.String)
			ref.HelperPurpose = &purpose
		}
		if helper.HelperRule != "" {
			rule := helper.HelperRule
			ref.HelperRule = &rule
		}
		if helper.DirectRoomID != "" {
			rid := helper.DirectRoomID
			ref.DirectRoomId = &rid
		}
		matches = append(matches, scored{
			match: httpapi.HelperSimilarMatch{
				Helper:      ref,
				MatchReason: bestReason,
			},
			score: bestScore,
		})
	}

	slices.SortStableFunc(matches, func(a, b scored) int {
		if a.score != b.score {
			if a.score > b.score {
				return -1
			}
			return 1
		}
		return strings.Compare(a.match.Helper.ActorId, b.match.Helper.ActorId)
	})
	if len(matches) > 5 {
		matches = matches[:5]
	}
	out := make([]httpapi.HelperSimilarMatch, 0, len(matches))
	for _, m := range matches {
		out = append(out, m.match)
	}
	return out, nil
}

const (
	helperKnowledgeSourceBatchSize   = 500
	helperIntakeKnowledgeSourceLimit = 10
)

func loadHelperKnowledgeSourceTitles(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	agentActorIDs []string,
	perAgentLimit int32,
) (map[string][]string, error) {
	if len(agentActorIDs) == 0 || perAgentLimit <= 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(agentActorIDs))
	unique := make([]string, 0, len(agentActorIDs))
	for _, id := range agentActorIDs {
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return nil, nil
	}
	titlesByAgent := make(map[string][]string, len(unique))
	for start := 0; start < len(unique); start += helperKnowledgeSourceBatchSize {
		end := min(start+helperKnowledgeSourceBatchSize, len(unique))
		rows, err := queries.ListAgentKnowledgeSourceTitlesByAgents(ctx, store.ListAgentKnowledgeSourceTitlesByAgentsParams{
			TenantID:      tenantID,
			AgentActorIds: unique[start:end],
			PerAgentLimit: perAgentLimit,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			titlesByAgent[row.AgentActorID] = append(titlesByAgent[row.AgentActorID], row.Title)
		}
	}
	return titlesByAgent, nil
}

func tokenizeForHelperSimilarity(text string) map[string]struct{} {
	tokens := make(map[string]struct{})
	lower := strings.ToLower(strings.TrimSpace(text))
	if lower == "" {
		return tokens
	}
	var word []rune
	var cjk []rune
	flushWord := func() {
		if len(word) >= 2 {
			tokens[string(word)] = struct{}{}
		}
		word = word[:0]
	}
	flushCJK := func() {
		if len(cjk) == 1 {
			tokens[string(cjk)] = struct{}{}
		} else if len(cjk) >= 2 {
			for i := 0; i < len(cjk)-1; i++ {
				tokens[string(cjk[i:i+2])] = struct{}{}
			}
		}
		cjk = cjk[:0]
	}
	for _, r := range lower {
		switch {
		case unicode.Is(unicode.Han, r):
			flushWord()
			cjk = append(cjk, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			flushCJK()
			word = append(word, r)
		default:
			flushWord()
			flushCJK()
		}
	}
	flushWord()
	flushCJK()
	return tokens
}

func overlapScore(a, b map[string]struct{}) int {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	score := 0
	for tok := range a {
		if _, ok := b[tok]; ok {
			score++
		}
	}
	return score
}

// lockActiveGeneralHelperInTx verifies sponsor access to an active general
// Helper, acquires SELECT ... FOR UPDATE on its registration row, and rechecks
// the locked row so concurrent archive or revocation cannot slip past the
// initial read.
func lockActiveGeneralHelperInTx(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, callerActorID, targetActorID string,
) (store.GetAgentRegistrationForUpdateRow, error) {
	_, targetReg, _, targetErr := loadSponsorHelperInTx(ctx, queries, accountID, tenantID, targetActorID, false)
	if targetErr != nil {
		return store.GetAgentRegistrationForUpdateRow{}, targetErr
	}
	if targetReg.AgentType != "general" {
		return store.GetAgentRegistrationForUpdateRow{}, ErrAgentUpdateUnavailable
	}
	lockedRow, lockErr := lockAgentRegistrationRow(ctx, queries, tenantID, targetActorID)
	if err := validateLockedActiveGeneralHelper(lockedRow, lockErr, callerActorID); err != nil {
		return store.GetAgentRegistrationForUpdateRow{}, err
	}
	return lockedRow, nil
}

// validateLockedActiveGeneralHelper rechecks Helper registration state after
// acquiring SELECT ... FOR UPDATE so concurrent archive/revocation cannot slip
// past the initial non-locking read.
func validateLockedActiveGeneralHelper(
	lockedRow store.GetAgentRegistrationForUpdateRow,
	lockErr error,
	callerActorID string,
) error {
	if errors.Is(lockErr, pgx.ErrNoRows) {
		return ErrHelperNotFound
	}
	if lockErr != nil {
		return lockErr
	}
	if lockedRow.Status == "revoked" {
		return ErrHelperNotFound
	}
	if EffectiveRegistrationOwner(lockedRow.UserArtifactOwnerActorID, lockedRow.RepresentedHumanActorID, lockedRow.CreatedByActorID) != callerActorID {
		return collaboration.ErrAgentSponsorRequired
	}
	if lockedRow.Status != "active" || lockedRow.AgentType != "general" {
		return ErrAgentUpdateUnavailable
	}
	return nil
}
