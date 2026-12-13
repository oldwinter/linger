package agentregistry

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxHandoffItems       = 20
	maxHandoffItemTitle   = 200
	maxHandoffItemContent = 4000
)

// HelperHandoffCommitResult wraps the committed handoff payload alongside any
// optional Work Item created for the destination Helper.
type HelperHandoffCommitResult struct {
	Status          int
	Body            []byte
	Replay          bool
	CreatedWorkItem *workitem.Item
}

// PreviewHelperHandoff computes the exact selectable non-secret handoff items
// and deterministic confirmation SHA-256 digest without mutating either Helper.
// Works for both active and archived Sponsor-owned source Helpers.
func (s *Service) PreviewHelperHandoff(
	ctx context.Context,
	accountID, tenantID, sourceActorID string,
	request httpapi.HelperHandoffPreviewRequest,
) (httpapi.HelperHandoffPreview, error) {
	if request.Mode != httpapi.HelperHandoffModeToExistingHelper && request.Mode != httpapi.HelperHandoffModeToNewHelper {
		return httpapi.HelperHandoffPreview{}, ErrHelperInvalidInput
	}
	tx, queries, err := s.beginReadOnlyHelperTx(ctx)
	if err != nil {
		return httpapi.HelperHandoffPreview{}, err
	}
	defer tx.Rollback(ctx)

	caller, sourceReg, sourceActor, err := loadSponsorHelperInTx(ctx, queries, accountID, tenantID, sourceActorID, true)
	if err != nil {
		return httpapi.HelperHandoffPreview{}, err
	}

	var (
		targetActorID   *httpapi.Id
		targetAgentName *string
	)
	if request.Mode == httpapi.HelperHandoffModeToExistingHelper {
		tid, tidErr := requireTargetAgentActorID(request.TargetAgentActorId)
		if tidErr != nil {
			return httpapi.HelperHandoffPreview{}, tidErr
		}
		if tid == sourceActorID {
			return httpapi.HelperHandoffPreview{}, ErrHelperInvalidInput
		}
		_, targetReg, targetActor, targetErr := loadSponsorHelperInTx(ctx, queries, accountID, tenantID, tid, false)
		if targetErr != nil {
			return httpapi.HelperHandoffPreview{}, targetErr
		}
		if targetReg.AgentType != "general" {
			return httpapi.HelperHandoffPreview{}, ErrAgentUpdateUnavailable
		}
		targetActorID = &tid
		name := targetActor.DisplayName
		targetAgentName = &name
	}

	_ = caller
	candidates, err := collectHandoffCandidatesInTx(ctx, queries, tenantID, sourceActorID, sourceReg, request.WorkItemId)
	if err != nil {
		return httpapi.HelperHandoffPreview{}, err
	}

	var confirmed []httpapi.HelperHandoffItemInput
	if request.SelectedItems != nil {
		var normErr error
		confirmed, normErr = normalizeHandoffItems(*request.SelectedItems)
		if normErr != nil {
			return httpapi.HelperHandoffPreview{}, normErr
		}
	} else {
		confirmed = make([]httpapi.HelperHandoffItemInput, 0, len(candidates))
		for _, c := range candidates {
			if !c.SelectedByDefault {
				continue
			}
			kind := c.SourceKind
			confirmed = append(confirmed, httpapi.HelperHandoffItemInput{
				Title:      c.Title,
				Content:    c.Content,
				SourceKind: &kind,
				SourceRef:  c.SourceRef,
			})
		}
	}

	digest := computeHandoffPayloadSHA256(tenantID, sourceActorID, request.WorkItemId, request.Mode, targetActorID, confirmed)
	return httpapi.HelperHandoffPreview{
		SourceAgentActorId: sourceActorID,
		SourceAgentName:    sourceActor.DisplayName,
		Mode:               request.Mode,
		TargetAgentActorId: targetActorID,
		TargetAgentName:    targetAgentName,
		CandidateItems:     candidates,
		ConfirmedItems:     confirmed,
		PayloadSha256:      digest,
		IsolationNotice: httpapi.HelperHandoffIsolationNotice{
			AltersSourceHelper: false,
			CopiesChatHistory:  false,
			CopiesCredentials:  false,
			CopiesRoutines:     false,
		},
	}, nil
}

// CommitHelperHandoff records a confirmed, traceable, idempotent transfer of
// selected non-secret experience items to an existing or newly created Helper.
// Never copies chat history, credentials, or Routines, and never alters the
// source Helper.
func (s *Service) CommitHelperHandoff(
	ctx context.Context,
	accountID, tenantID, sourceActorID, key string,
	request httpapi.HelperHandoffCommitRequest,
	projectWorkItem func(workitem.Item) httpapi.WorkItem,
) (idempotency.Result, error) {
	if strings.TrimSpace(key) == "" {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	if request.Mode != httpapi.HelperHandoffModeToExistingHelper && request.Mode != httpapi.HelperHandoffModeToNewHelper {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	confirmedItems, err := normalizeHandoffItems(request.ConfirmedItems)
	if err != nil || len(confirmedItems) == 0 {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	var targetActorIDPtr *httpapi.Id
	if request.Mode == httpapi.HelperHandoffModeToExistingHelper {
		tid, tidErr := requireTargetAgentActorID(request.TargetAgentActorId)
		if tidErr != nil {
			return idempotency.Result{}, tidErr
		}
		if tid == sourceActorID {
			return idempotency.Result{}, ErrHelperInvalidInput
		}
		targetActorIDPtr = &tid
	} else {
		if request.NewHelper == nil {
			return idempotency.Result{}, ErrHelperInvalidInput
		}
		if err := validateNewHelperSpec(request.NewHelper); err != nil {
			return idempotency.Result{}, err
		}
	}

	expectedDigest := computeHandoffPayloadSHA256(tenantID, sourceActorID, request.WorkItemId, request.Mode, targetActorIDPtr, confirmedItems)
	suppliedDigest := strings.ToLower(strings.TrimSpace(request.ConfirmedPayloadSha256))
	if len(suppliedDigest) != 64 || subtle.ConstantTimeCompare([]byte(expectedDigest), []byte(suppliedDigest)) != 1 {
		return idempotency.Result{}, ErrHelperHandoffDigestMismatch
	}

	idemKey := idempotency.AccountKey(accountID, "commitHelperHandoff:"+tenantID+":"+sourceActorID, key)
	requestHash := idempotency.HashRequest(struct {
		Mode          httpapi.HelperHandoffMode
		TargetActorID *string
		WorkItemID    *string
		Digest        string
		Items         []httpapi.HelperHandoffItemInput
		NewHelper     *httpapi.HelperHandoffNewHelperSpec
	}{request.Mode, targetActorIDPtr, request.WorkItemId, expectedDigest, confirmedItems, request.NewHelper})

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
		handoffResp    httpapi.HelperHandoffCommitResponse
		resumedPending bool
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
		if err := json.Unmarshal(record.Body, &handoffResp); err != nil {
			return idempotency.Result{}, err
		}
		resumedPending = true
	}

	var (
		sourceName     string
		targetActorID  string
		openDirectRoom bool
	)
	if !resumedPending {
		caller, sourceReg, sourceActor, err := loadSponsorHelperInTx(ctx, queries, accountID, tenantID, sourceActorID, true)
		if err != nil {
			return idempotency.Result{}, err
		}
		sourceName = sourceActor.DisplayName

		var sourceWorkItemID pgtype.Text
		if request.WorkItemId != nil && strings.TrimSpace(*request.WorkItemId) != "" {
			wid := strings.TrimSpace(*request.WorkItemId)
			if _, wiErr := queries.GetHelperWorkItemByIDForAgent(ctx, store.GetHelperWorkItemByIDForAgentParams{
				WorkItemID: wid, TenantID: tenantID, AgentActorID: sourceActorID,
			}); errors.Is(wiErr, pgx.ErrNoRows) {
				return idempotency.Result{}, ErrHelperNotFound
			} else if wiErr != nil {
				return idempotency.Result{}, wiErr
			}
			sourceWorkItemID = textValue(wid)
		}

		var (
			targetAgentName string
			targetAgent     httpapi.TenantAgent
		)

		if request.Mode == httpapi.HelperHandoffModeToExistingHelper {
			tid := *targetActorIDPtr
			_, targetReg, targetActor, targetErr := loadSponsorHelperInTx(ctx, queries, accountID, tenantID, tid, false)
			if targetErr != nil {
				return idempotency.Result{}, targetErr
			}
			if targetReg.AgentType != "general" {
				return idempotency.Result{}, ErrAgentUpdateUnavailable
			}
			targetActorID = tid
			targetAgentName = targetActor.DisplayName
			lockedRow, lockErr := lockAgentRegistrationRow(ctx, queries, tenantID, tid)
			if lockErr != nil {
				return idempotency.Result{}, lockErr
			}
			targetAgent, err = buildTenantAgentModelInTx(ctx, queries, tenantID, caller.ID, lockedRow)
			if err != nil {
				return idempotency.Result{}, err
			}
		} else {
			spec := request.NewHelper
			if err := lockAgentSponsorAdvisory(ctx, queries, caller.ID); err != nil {
				return idempotency.Result{}, err
			}
			runtimeCfg, followsAnotherMe, rtErr := resolveHelperRuntimeInTx(ctx, queries, tenantID, caller.ID, spec.Runtime, &sourceReg)
			if rtErr != nil {
				return idempotency.Result{}, rtErr
			}
			createReq := buildGeneralHelperCreateRequest(
				strings.TrimSpace(spec.Name),
				spec.Description,
				spec.Instructions,
				spec.AvatarKey,
				&spec.HelperPurpose,
				spec.HelperRule,
				runtimeCfg,
			)
			newActorID, agentBody, createErr := createHelperAgent(
				ctx, tx, queries, tenantID, caller.ID, createReq, followsAnotherMe,
			)
			if createErr != nil {
				return idempotency.Result{}, createErr
			}
			if err := json.Unmarshal(agentBody, &targetAgent); err != nil {
				return idempotency.Result{}, err
			}
			targetActorID = newActorID
			targetAgentName = targetAgent.Actor.DisplayName
			openDirectRoom = spec.OpenDirectRoom == nil || *spec.OpenDirectRoom
		}

		itemsJSON, err := json.Marshal(confirmedItems)
		if err != nil {
			return idempotency.Result{}, err
		}
		handoffID := idgen.New("hhf")
		createdSourceIDs := make([]string, 0, len(confirmedItems))
		for range confirmedItems {
			createdSourceIDs = append(createdSourceIDs, idgen.New("aks"))
		}

		handoffRow, err := queries.CreateHelperHandoff(ctx, store.CreateHelperHandoffParams{
			ID:                        handoffID,
			TenantID:                  tenantID,
			SourceAgentActorID:        sourceActorID,
			SourceWorkItemID:          sourceWorkItemID,
			TargetAgentActorID:        targetActorID,
			InitiatedByActorID:        caller.ID,
			Mode:                      string(request.Mode),
			ConfirmedPayloadSha256:    expectedDigest,
			ItemsJson:                 itemsJSON,
			CreatedKnowledgeSourceIds: createdSourceIDs,
			IdempotencyKey:            key,
		})
		if err != nil {
			return idempotency.Result{}, err
		}

		provenanceLabel := truncateKnowledgeExcerpt("From "+sourceActor.DisplayName, maxKnowledgeLabelRunes)
		createdSources := make([]httpapi.HelperKnowledgeSource, 0, len(confirmedItems))
		for i, item := range confirmedItems {
			ksParams := store.CreateAgentKnowledgeSourceParams{
				ID:                 createdSourceIDs[i],
				TenantID:           tenantID,
				AgentActorID:       targetActorID,
				SourceKind:         string(httpapi.HelperKnowledgeSourceKindNote),
				Title:              item.Title,
				Content:            item.Content,
				ProvenanceLabel:    provenanceLabel,
				SourceHandoffID:    textValue(handoffID),
				SourceAgentActorID: textValue(sourceActorID),
				SourceWorkItemID:   sourceWorkItemID,
				CreatedByActorID:   caller.ID,
			}
			ksRow, ksErr := insertKnowledgeSource(ctx, queries, ksParams)
			if ksErr != nil {
				return idempotency.Result{}, ksErr
			}
			createdSources = append(createdSources, knowledgeSourceModel(ksRow))
		}

		handoffResp = httpapi.HelperHandoffCommitResponse{
			Handoff:                 handoffModel(handoffRow, sourceActor.DisplayName, targetAgentName),
			TargetAgent:             targetAgent,
			DirectRoomId:            targetAgent.DirectRoomId,
			CreatedKnowledgeSources: createdSources,
		}
		provisionalBody, err := json.Marshal(handoffResp)
		if err != nil {
			return idempotency.Result{}, err
		}
		if err := reserveIdempotencyRecord(ctx, tx, idemKey, requestHash, handoffID, http.StatusCreated, provisionalBody); err != nil {
			return idempotency.Result{}, err
		}
	} else {
		sourceName = handoffResp.Handoff.SourceAgentName
		targetActorID = handoffResp.TargetAgent.Actor.Id
		openDirectRoom = request.Mode == httpapi.HelperHandoffModeToNewHelper && (request.NewHelper.OpenDirectRoom == nil || *request.NewHelper.OpenDirectRoom)
	}

	if err := tx.Commit(ctx); err != nil {
		return idempotency.Result{}, err
	}

	if openDirectRoom && s.collaboration != nil {
		if direct, openErr := s.collaboration.OpenDirectRoom(ctx, accountID, tenantID, targetActorID); openErr == nil {
			rid := direct.Room.Id
			handoffResp.DirectRoomId = &rid
			handoffResp.TargetAgent.DirectRoomId = &rid
		}
	}

	if request.Mode == httpapi.HelperHandoffModeToNewHelper &&
		request.NewHelper.InitialGoalTitle != nil &&
		strings.TrimSpace(*request.NewHelper.InitialGoalTitle) != "" &&
		s.workItems != nil && projectWorkItem != nil {
		originRoom := ""
		if handoffResp.DirectRoomId != nil {
			originRoom = *handoffResp.DirectRoomId
		}
		goalInput := workitem.CreateInput{
			Kind:                "issue",
			Title:               strings.TrimSpace(*request.NewHelper.InitialGoalTitle),
			Description:         formatHandoffGoalDescription(sourceName, confirmedItems),
			Priority:            "medium",
			AssigneeActorIDs:    []string{targetActorID},
			AssigneeActorIDsSet: true,
			OriginRoomID:        originRoom,
		}
		wiRes, wiErr := s.createGoal(ctx, accountID, tenantID, key+":goal", goalInput)
		if wiErr == nil {
			projected := projectWorkItem(wiRes.Value)
			handoffResp.CreatedWorkItem = &projected
		}
	}

	body, err := json.Marshal(handoffResp)
	if err != nil {
		return idempotency.Result{}, err
	}

	completeTx, err := s.pool.Begin(ctx)
	if err == nil {
		defer completeTx.Rollback(ctx)
		if lockErr := idempotency.Lock(ctx, completeTx, idemKey); lockErr == nil {
			_ = idempotency.Complete(ctx, completeTx, idemKey, idempotency.Record{
				ResourceID: handoffResp.Handoff.Id, Status: http.StatusCreated, Body: body,
			})
			_ = completeTx.Commit(ctx)
		}
	}
	return idempotency.Result{Status: http.StatusCreated, Body: body, Replay: resumedPending}, nil
}

// ListHelperHandoffs lists handoff records where actorID is either the source
// or destination Helper. Works for active and archived Helpers.
func (s *Service) ListHelperHandoffs(
	ctx context.Context,
	accountID, tenantID, actorID string,
) (httpapi.HelperHandoffListResponse, error) {
	tx, queries, err := s.beginReadOnlyHelperTx(ctx)
	if err != nil {
		return httpapi.HelperHandoffListResponse{}, err
	}
	defer tx.Rollback(ctx)

	_, _, err = checkVisibleHelper(ctx, queries, accountID, tenantID, actorID)
	if err != nil {
		return httpapi.HelperHandoffListResponse{}, err
	}
	items, err := loadHelperHandoffsInTx(ctx, queries, tenantID, actorID, 50)
	if err != nil {
		return httpapi.HelperHandoffListResponse{}, err
	}
	return httpapi.HelperHandoffListResponse{Items: items}, nil
}

func loadHelperHandoffsInTx(ctx context.Context, queries *store.Queries, tenantID, actorID string, limit int32) ([]httpapi.HelperHandoff, error) {
	rows, err := queries.ListHelperHandoffsForAgent(ctx, store.ListHelperHandoffsForAgentParams{
		TenantID: tenantID, AgentActorID: actorID, RowLimit: limit,
	})
	if err != nil {
		return nil, err
	}
	names := make(map[string]string)
	lookupName := func(id string) string {
		if name, ok := names[id]; ok {
			return name
		}
		actor, err := loadTenantActorByID(ctx, queries, tenantID, id)
		if err != nil {
			names[id] = id
			return id
		}
		names[id] = actor.DisplayName
		return actor.DisplayName
	}
	items := make([]httpapi.HelperHandoff, 0, len(rows))
	for _, row := range rows {
		items = append(items, handoffModel(row, lookupName(row.SourceAgentActorID), lookupName(row.TargetAgentActorID)))
	}
	return items, nil
}

func handoffModel(row store.HelperHandoff, sourceName, targetName string) httpapi.HelperHandoff {
	var parsedItems []httpapi.HelperHandoffItemInput
	if len(row.ItemsJson) > 0 {
		_ = json.Unmarshal(row.ItemsJson, &parsedItems)
	}
	if parsedItems == nil {
		parsedItems = []httpapi.HelperHandoffItemInput{}
	}
	createdIDs := row.CreatedKnowledgeSourceIds
	if createdIDs == nil {
		createdIDs = []string{}
	}
	model := httpapi.HelperHandoff{
		Id:                        row.ID,
		TenantId:                  row.TenantID,
		SourceAgentActorId:        row.SourceAgentActorID,
		SourceAgentName:           sourceName,
		TargetAgentActorId:        row.TargetAgentActorID,
		TargetAgentName:           targetName,
		Mode:                      httpapi.HelperHandoffMode(row.Mode),
		ConfirmedPayloadSha256:    row.ConfirmedPayloadSha256,
		Items:                     parsedItems,
		CreatedKnowledgeSourceIds: createdIDs,
		CreatedAt:                 row.CreatedAt.Time,
	}
	if row.SourceWorkItemID.Valid && row.SourceWorkItemID.String != "" {
		wid := row.SourceWorkItemID.String
		model.SourceWorkItemId = &wid
	}
	return model
}

func collectHandoffCandidatesInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sourceActorID string,
	sourceReg store.GetAgentRegistrationByActorRow,
	workItemID *string,
) ([]httpapi.HelperHandoffCandidate, error) {
	candidates := make([]httpapi.HelperHandoffCandidate, 0, 8)
	idx := 0
	nextID := func(prefix string) string {
		idx++
		return fmt.Sprintf("%s_%d", prefix, idx)
	}

	if workItemID != nil && strings.TrimSpace(*workItemID) != "" {
		wid := strings.TrimSpace(*workItemID)
		wi, err := queries.GetHelperWorkItemByIDForAgent(ctx, store.GetHelperWorkItemByIDForAgentParams{
			WorkItemID: wid, TenantID: tenantID, AgentActorID: sourceActorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrHelperNotFound
		}
		if err != nil {
			return nil, err
		}
		summaryBody := strings.TrimSpace(wi.Description)
		if summaryBody == "" {
			summaryBody = wi.Title
		}
		ref := wi.ID
		candidates = append(candidates, httpapi.HelperHandoffCandidate{
			CandidateId:       nextID("work_item"),
			Title:             truncateKnowledgeExcerpt(wi.Title, maxHandoffItemTitle),
			Content:           truncateKnowledgeExcerpt(summaryBody, maxHandoffItemContent),
			SourceKind:        httpapi.HelperHandoffItemSourceKindWorkItemSummary,
			SourceRef:         &ref,
			SelectedByDefault: true,
		})
		for _, d := range workitem.DecodeDeliverables(wi.DeliverablesJson) {
			body := strings.TrimSpace(d.Summary)
			if body == "" {
				body = strings.TrimSpace(d.Ref)
			}
			if body == "" {
				body = d.Label
			}
			dRef := d.Ref
			var dRefPtr *string
			if dRef != "" {
				dRefPtr = &dRef
			}
			candidates = append(candidates, httpapi.HelperHandoffCandidate{
				CandidateId:       nextID("deliverable"),
				Title:             truncateKnowledgeExcerpt(d.Label, maxHandoffItemTitle),
				Content:           truncateKnowledgeExcerpt(body, maxHandoffItemContent),
				SourceKind:        httpapi.HelperHandoffItemSourceKindDeliverable,
				SourceRef:         dRefPtr,
				SelectedByDefault: true,
			})
		}
	}

	if rule := strings.TrimSpace(sourceReg.HelperRule); rule != "" {
		candidates = append(candidates, httpapi.HelperHandoffCandidate{
			CandidateId:       nextID("rule"),
			Title:             "Helper guideline",
			Content:           truncateKnowledgeExcerpt(rule, maxHandoffItemContent),
			SourceKind:        httpapi.HelperHandoffItemSourceKindHelperRule,
			SelectedByDefault: true,
		})
	}

	sources, err := queries.ListAgentKnowledgeSources(ctx, store.ListAgentKnowledgeSourcesParams{
		TenantID: tenantID, AgentActorID: sourceActorID, RowLimit: 10,
	})
	if err != nil {
		return nil, err
	}
	for _, ks := range sources {
		if ks.SourceKind != string(httpapi.HelperKnowledgeSourceKindNote) || strings.TrimSpace(ks.Content) == "" {
			continue
		}
		ksRef := ks.ID
		candidates = append(candidates, httpapi.HelperHandoffCandidate{
			CandidateId:       nextID("note"),
			Title:             truncateKnowledgeExcerpt(ks.Title, maxHandoffItemTitle),
			Content:           truncateKnowledgeExcerpt(ks.Content, maxHandoffItemContent),
			SourceKind:        httpapi.HelperHandoffItemSourceKindKnowledgeNote,
			SourceRef:         &ksRef,
			SelectedByDefault: true,
		})
	}

	if sourceReg.AgentManagementID.Valid && sourceReg.AgentManagementID.String != "" {
		mem, memErr := queries.GetAgentMemorySummaryForHandoff(ctx, sourceReg.AgentManagementID.String)
		if memErr == nil && strings.TrimSpace(mem.Summary) != "" {
			candidates = append(candidates, httpapi.HelperHandoffCandidate{
				CandidateId:       nextID("memory"),
				Title:             "Working memory summary",
				Content:           truncateKnowledgeExcerpt(strings.TrimSpace(mem.Summary), maxHandoffItemContent),
				SourceKind:        httpapi.HelperHandoffItemSourceKindMemorySummary,
				SelectedByDefault: len(candidates) == 0,
			})
		} else if memErr != nil && !errors.Is(memErr, pgx.ErrNoRows) {
			return nil, memErr
		}
	}

	if len(candidates) > maxHandoffItems {
		candidates = candidates[:maxHandoffItems]
	}
	return candidates, nil
}

func normalizeHandoffItems(raw []httpapi.HelperHandoffItemInput) ([]httpapi.HelperHandoffItemInput, error) {
	if len(raw) > maxHandoffItems {
		return nil, ErrHelperInvalidInput
	}
	out := make([]httpapi.HelperHandoffItemInput, 0, len(raw))
	for _, item := range raw {
		title := strings.TrimSpace(item.Title)
		content := strings.TrimSpace(item.Content)
		if title == "" || content == "" ||
			!utf8.ValidString(title) || utf8.RuneCountInString(title) > maxHandoffItemTitle ||
			!utf8.ValidString(content) || utf8.RuneCountInString(content) > maxHandoffItemContent {
			return nil, ErrHelperInvalidInput
		}
		kind := httpapi.HelperHandoffItemSourceKindCustom
		if item.SourceKind != nil && strings.TrimSpace(string(*item.SourceKind)) != "" {
			kind = *item.SourceKind
			switch kind {
			case httpapi.HelperHandoffItemSourceKindWorkItemSummary,
				httpapi.HelperHandoffItemSourceKindDeliverable,
				httpapi.HelperHandoffItemSourceKindKnowledgeNote,
				httpapi.HelperHandoffItemSourceKindMemorySummary,
				httpapi.HelperHandoffItemSourceKindHelperRule,
				httpapi.HelperHandoffItemSourceKindCustom:
			default:
				return nil, ErrHelperInvalidInput
			}
		}
		var refPtr *string
		if item.SourceRef != nil {
			ref := strings.TrimSpace(*item.SourceRef)
			if utf8.RuneCountInString(ref) > 256 {
				return nil, ErrHelperInvalidInput
			}
			if ref != "" {
				refPtr = &ref
			}
		}
		k := kind
		out = append(out, httpapi.HelperHandoffItemInput{
			Title:      title,
			Content:    content,
			SourceKind: &k,
			SourceRef:  refPtr,
		})
	}
	return out, nil
}

func computeHandoffPayloadSHA256(
	tenantID, sourceActorID string,
	workItemID *string,
	mode httpapi.HelperHandoffMode,
	targetActorID *string,
	items []httpapi.HelperHandoffItemInput,
) string {
	type canonicalItem struct {
		Title      string `json:"title"`
		Content    string `json:"content"`
		SourceKind string `json:"source_kind"`
		SourceRef  string `json:"source_ref"`
	}
	canonical := struct {
		TenantID      string          `json:"tenant_id"`
		SourceActorID string          `json:"source_agent_actor_id"`
		WorkItemID    string          `json:"work_item_id"`
		Mode          string          `json:"mode"`
		TargetActorID string          `json:"target_agent_actor_id"`
		Items         []canonicalItem `json:"items"`
	}{
		TenantID:      tenantID,
		SourceActorID: sourceActorID,
		WorkItemID:    strings.TrimSpace(optionalString(workItemID)),
		Mode:          string(mode),
		TargetActorID: strings.TrimSpace(optionalString(targetActorID)),
		Items:         make([]canonicalItem, 0, len(items)),
	}
	for _, item := range items {
		kind := string(httpapi.HelperHandoffItemSourceKindCustom)
		if item.SourceKind != nil {
			kind = string(*item.SourceKind)
		}
		canonical.Items = append(canonical.Items, canonicalItem{
			Title:      item.Title,
			Content:    item.Content,
			SourceKind: kind,
			SourceRef:  strings.TrimSpace(optionalString(item.SourceRef)),
		})
	}
	raw, _ := json.Marshal(canonical)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func loadSponsorHelperInTx(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, actorID string,
	allowArchived bool,
) (store.Actor, store.GetAgentRegistrationByActorRow, store.Actor, error) {
	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, store.Actor{}, ErrHelperNotFound
	}
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, store.Actor{}, err
	}
	reg, err := loadAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && reg.Status == "revoked") {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, store.Actor{}, ErrHelperNotFound
	}
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, store.Actor{}, err
	}
	if reg.CreatedByActorID != caller.ID {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, store.Actor{}, collaboration.ErrAgentSponsorRequired
	}
	if !allowArchived && reg.Status != "active" {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, store.Actor{}, ErrAgentUpdateUnavailable
	}
	actor, err := loadTenantActorByID(ctx, queries, tenantID, actorID)
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, store.Actor{}, err
	}
	return caller, reg, actor, nil
}

func validateNewHelperSpec(spec *httpapi.HelperHandoffNewHelperSpec) error {
	name := strings.TrimSpace(spec.Name)
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > 120 {
		return ErrHelperInvalidInput
	}
	if !ValidHelperPurpose(spec.HelperPurpose) {
		return ErrHelperInvalidInput
	}
	if spec.HelperRule != nil && (!utf8.ValidString(*spec.HelperRule) || utf8.RuneCountInString(strings.TrimSpace(*spec.HelperRule)) > 500) {
		return ErrHelperInvalidInput
	}
	if spec.Description != nil {
		if _, ok := NormalizeAgentDescription(*spec.Description); !ok {
			return ErrHelperInvalidInput
		}
	}
	if spec.Instructions != nil {
		trimmed := strings.TrimSpace(*spec.Instructions)
		if trimmed == "" || !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > 50000 {
			return ErrHelperInvalidInput
		}
	}
	if spec.Runtime != nil && !ValidAgentRuntimeConfig(*spec.Runtime) {
		return ErrHelperInvalidInput
	}
	return nil
}

// ValidHelperPurpose reports whether a HelperPurpose enum value is valid.
func ValidHelperPurpose(purpose httpapi.HelperPurpose) bool {
	switch purpose {
	case httpapi.HelperPurposeOneTimeGoal, httpapi.HelperPurposeOngoingHelp, httpapi.HelperPurposeOnDemandQa:
		return true
	default:
		return false
	}
}

func resolveHelperRuntimeInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID string,
	explicit *httpapi.AgentRuntimeConfig,
	fallbackReg *store.GetAgentRegistrationByActorRow,
) (httpapi.AgentRuntimeConfig, bool, error) {
	if explicit != nil {
		if !ValidAgentRuntimeConfig(*explicit) {
			return httpapi.AgentRuntimeConfig{}, false, ErrHelperInvalidInput
		}
		return *explicit, false, nil
	}
	if fallbackReg != nil && fallbackReg.ComputerID.Valid && fallbackReg.LocalRuntimeType.Valid && fallbackReg.WorkspaceGrantID.Valid {
		compID := fallbackReg.ComputerID.String
		rtType := httpapi.LocalRuntimeType(fallbackReg.LocalRuntimeType.String)
		wgID := fallbackReg.WorkspaceGrantID.String
		cfg := httpapi.AgentRuntimeConfig{
			Model: fallbackReg.RuntimeModel,
			Placement: &httpapi.AgentRuntimePlacement{
				Type:             httpapi.Local,
				ComputerId:       &compID,
				RuntimeType:      &rtType,
				WorkspaceGrantId: &wgID,
			},
		}
		if fallbackReg.RuntimeReasoningEffort.Valid && fallbackReg.RuntimeReasoningEffort.String != "" {
			effort := fallbackReg.RuntimeReasoningEffort.String
			cfg.ReasoningEffort = &effort
		}
		return cfg, fallbackReg.FollowsAnotherMeRuntime, nil
	}
	anotherMe, err := queries.GetSponsorAnotherMePlacement(ctx, store.GetSponsorAnotherMePlacementParams{
		TenantID: tenantID, SponsorActorID: sponsorActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (!anotherMe.ComputerID.Valid || !anotherMe.LocalRuntimeType.Valid || !anotherMe.WorkspaceGrantID.Valid)) {
		return httpapi.AgentRuntimeConfig{}, false, ErrHelperRuntimeUnavailable
	}
	if err != nil {
		return httpapi.AgentRuntimeConfig{}, false, err
	}
	compID := anotherMe.ComputerID.String
	rtType := httpapi.LocalRuntimeType(anotherMe.LocalRuntimeType.String)
	wgID := anotherMe.WorkspaceGrantID.String
	cfg := httpapi.AgentRuntimeConfig{
		Model: anotherMe.RuntimeModel,
		Placement: &httpapi.AgentRuntimePlacement{
			Type:             httpapi.Local,
			ComputerId:       &compID,
			RuntimeType:      &rtType,
			WorkspaceGrantId: &wgID,
		},
	}
	if anotherMe.RuntimeReasoningEffort.Valid && anotherMe.RuntimeReasoningEffort.String != "" {
		effort := anotherMe.RuntimeReasoningEffort.String
		cfg.ReasoningEffort = &effort
	}
	return cfg, true, nil
}

func buildGeneralHelperCreateRequest(
	name string,
	description *string,
	instructions *string,
	avatarKey *string,
	purpose *httpapi.HelperPurpose,
	rule *string,
	runtime httpapi.AgentRuntimeConfig,
) httpapi.TenantAgentCreateRequest {
	agentType := httpapi.CreatableAgentTypeGeneral
	vis := httpapi.AgentVisibilityScopeSponsor
	desc := ""
	if description != nil {
		desc = strings.TrimSpace(*description)
	}
	instr := ""
	if instructions != nil {
		instr = strings.TrimSpace(*instructions)
	}
	if instr == "" {
		instr = defaultHelperInstructions(name, desc)
	}
	req := httpapi.TenantAgentCreateRequest{
		Name:            name,
		Description:     &desc,
		Instructions:    instr,
		AvatarKey:       avatarKey,
		AgentType:       &agentType,
		VisibilityScope: &vis,
		Runtime:         runtime,
		HelperPurpose:   purpose,
		HelperRule:      rule,
	}
	return req
}

func defaultHelperInstructions(name, description string) string {
	if description != "" {
		return fmt.Sprintf("You are %s. %s Follow your Helper purpose, guideline, and attached reference sources accurately, and never fabricate facts.", name, description)
	}
	return fmt.Sprintf("You are %s, a focused Helper. Follow your Helper purpose, guideline, and attached reference sources accurately, and ask concise clarifying questions only when needed.", name)
}

func formatHandoffGoalDescription(sourceName string, items []httpapi.HelperHandoffItemInput) string {
	var b strings.Builder
	b.WriteString("Seeded from ")
	b.WriteString(sourceName)
	b.WriteString(" with confirmed handoff items:\n")
	for _, item := range items {
		b.WriteString("- ")
		b.WriteString(item.Title)
		b.WriteString("\n")
	}
	return strings.TrimSpace(b.String())
}
