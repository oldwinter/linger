package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type failingWorkItemService struct {
	inner           *workitem.Service
	failCreateLeft  int
	failUpdateLeft  int
	failCreateErr   error
	failUpdateErr   error
	createCalls     int
	updateCalls     int
	commentCalls    int
	transitionCalls int
}

func (f *failingWorkItemService) CreateForHuman(
	ctx context.Context, accountID, tenantID, key string, input workitem.CreateInput,
) (workitem.Result[workitem.Item], error) {
	f.createCalls++
	if f.failCreateLeft > 0 {
		f.failCreateLeft--
		return workitem.Result[workitem.Item]{}, f.failCreateErr
	}
	return f.inner.CreateForHuman(ctx, accountID, tenantID, key, input)
}

func (f *failingWorkItemService) TransitionForHuman(
	ctx context.Context, accountID, workItemID, key string, input workitem.TransitionInput,
) (workitem.Result[workitem.Item], error) {
	f.transitionCalls++
	return f.inner.TransitionForHuman(ctx, accountID, workItemID, key, input)
}

func (f *failingWorkItemService) UpdateForHuman(
	ctx context.Context, accountID, workItemID, key string, input workitem.UpdateInput,
) (workitem.Result[workitem.Item], error) {
	f.updateCalls++
	if f.failUpdateLeft > 0 {
		f.failUpdateLeft--
		return workitem.Result[workitem.Item]{}, f.failUpdateErr
	}
	return f.inner.UpdateForHuman(ctx, accountID, workItemID, key, input)
}

func (f *failingWorkItemService) CreateCommentForHuman(
	ctx context.Context, accountID, workItemID, key string, input workitem.CommentInput,
) (workitem.Result[workitem.Comment], error) {
	f.commentCalls++
	return f.inner.CreateCommentForHuman(ctx, accountID, workItemID, key, input)
}

func projectMinimalWorkItem(item workitem.Item) httpapi.WorkItem {
	return httpapi.WorkItem{
		Id:          item.ID,
		TenantId:    item.TenantID,
		Number:      item.Number,
		Title:       item.Title,
		Description: item.Description,
		Kind:        httpapi.WorkItemKind(item.Kind),
		State:       httpapi.WorkItemState(item.State),
		Priority:    httpapi.WorkItemPriority(item.Priority),
		Version:     item.Version,
		CreatedAt:   item.CreatedAt,
		UpdatedAt:   item.UpdatedAt,
	}
}

func fixtureRuntimeConfig(model string) httpapi.AgentRuntimeConfig {
	computerID := fixtureComputerID
	runtimeType := httpapi.LocalRuntimeTypeCodex
	grantID := "grant_files"
	return httpapi.AgentRuntimeConfig{
		Model: model,
		Placement: &httpapi.AgentRuntimePlacement{
			Type:             httpapi.Local,
			ComputerId:       &computerID,
			RuntimeType:      &runtimeType,
			WorkspaceGrantId: &grantID,
		},
	}
}

func TestHelperSearchSponsorOnlyRuleAndKnowledgeTitle(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	ruleToken := "SponsorRuleToken" + suffix
	knowledgeToken := "SponsorKnowledgeToken" + suffix

	status, _, createBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Visible Ops Helper " + suffix,
		"description":      "General public summary.",
		"instructions":     "Assist the team.",
		"visibility_scope": "workspace",
		"helper_purpose":   "on_demand_qa",
		"helper_rule":      "Apply private rubric " + ruleToken + " before answering.",
		"open_direct_room": true,
		"runtime":          fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create workspace Helper status=%d body=%s", status, createBody)
	}
	var created struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
		ConfigurationRevision int64 `json:"configuration_revision"`
	}
	decode(t, createBody, &created)

	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+created.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "note",
		"title":       "Private Runbook " + knowledgeToken,
		"content":     "Detailed private playbook body.",
	}, "n1-note-"+suffix); s != http.StatusCreated {
		t.Fatalf("add knowledge note status=%d body=%s", s, b)
	}

	// Invite both Bob and Alice's Helper to a shared room to verify shared-room
	// membership never widens search or helper_rule visibility.
	sharedRoomID := createPrivateRoom(t, env, alice, "N1 Shared Room "+suffix, "n1-room-"+suffix)
	if s, b := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); s != http.StatusOK {
		t.Fatalf("add bob status=%d body=%s", s, b)
	}
	if s, b := putRoomMember(t, env, alice, sharedRoomID, created.Actor.ID, "member"); s != http.StatusOK {
		t.Fatalf("add helper status=%d body=%s", s, b)
	}

	type agentListItem struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
		HelperRule *string `json:"helper_rule"`
	}
	type agentListPage struct {
		Items      []agentListItem `json:"items"`
		NextCursor string          `json:"next_cursor"`
	}
	searchAgents := func(client *http.Client, queryParams string) agentListPage {
		t.Helper()
		s, _, b := env.request(client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents?"+queryParams, nil, "")
		if s != http.StatusOK {
			t.Fatalf("list agents (%s) status=%d body=%s", queryParams, s, b)
		}
		var page agentListPage
		decode(t, b, &page)
		return page
	}

	// Sponsor Alice finds the Helper by helper_rule (case-insensitive) and knowledge title.
	byRule := searchAgents(alice, "q="+url.QueryEscape(strings.ToLower(ruleToken)))
	if len(byRule.Items) != 1 || byRule.Items[0].Actor.ID != created.Actor.ID {
		t.Fatalf("Sponsor search by helper_rule got %d items (%+v), want 1 (%s)", len(byRule.Items), byRule.Items, created.Actor.ID)
	}
	if byRule.Items[0].HelperRule == nil || !strings.Contains(*byRule.Items[0].HelperRule, ruleToken) {
		t.Fatalf("Sponsor list item missing helper_rule: %+v", byRule.Items[0])
	}

	byTitle := searchAgents(alice, "q="+url.QueryEscape(strings.ToUpper(knowledgeToken)))
	if len(byTitle.Items) != 1 || byTitle.Items[0].Actor.ID != created.Actor.ID {
		t.Fatalf("Sponsor search by knowledge title got %d items (%+v), want 1 (%s)", len(byTitle.Items), byTitle.Items, created.Actor.ID)
	}

	// Non-Sponsor Bob cannot match Alice's private helper_rule or knowledge title,
	// and never receives Alice's helper_rule in directory listings.
	bobByRule := searchAgents(bob, "q="+url.QueryEscape(ruleToken))
	if len(bobByRule.Items) != 0 {
		t.Fatalf("non-Sponsor search by helper_rule leaked %d item(s): %+v", len(bobByRule.Items), bobByRule.Items)
	}
	bobByTitle := searchAgents(bob, "q="+url.QueryEscape(knowledgeToken))
	if len(bobByTitle.Items) != 0 {
		t.Fatalf("non-Sponsor search by knowledge title leaked %d item(s): %+v", len(bobByTitle.Items), bobByTitle.Items)
	}
	bobVisible := searchAgents(bob, "q="+url.QueryEscape("Visible Ops Helper "+suffix))
	if len(bobVisible.Items) != 1 || bobVisible.Items[0].Actor.ID != created.Actor.ID {
		t.Fatalf("non-Sponsor public name search got %+v, want workspace Helper", bobVisible.Items)
	}
	if bobVisible.Items[0].HelperRule != nil {
		t.Fatalf("non-Sponsor directory listing leaked private helper_rule=%q", *bobVisible.Items[0].HelperRule)
	}

	// Archive the Helper: Sponsor still finds it via status=archived with ?q= on rule/title,
	// including cursor pagination validation.
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+created.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": created.ConfigurationRevision,
	}, "n1-archive-"+suffix); s != http.StatusOK {
		t.Fatalf("archive helper status=%d body=%s", s, b)
	}
	archivedByTitle := searchAgents(alice, "status=archived&q="+url.QueryEscape(knowledgeToken))
	if len(archivedByTitle.Items) != 1 || archivedByTitle.Items[0].Actor.ID != created.Actor.ID {
		t.Fatalf("Sponsor archived search by knowledge title got %+v, want 1", archivedByTitle.Items)
	}
	// Cursor check with the same search filter succeeds cleanly.
	afterCursor := searchAgents(alice, "status=archived&q="+url.QueryEscape(knowledgeToken)+"&cursor="+url.QueryEscape(created.Actor.ID))
	if len(afterCursor.Items) != 0 {
		t.Fatalf("expected empty page after cursor, got %+v", afterCursor.Items)
	}
}

func TestHelperHandoffAndRegistrationPartialFailureRecovery(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	realRooms := collaboration.New(env.pool, nil, nil, nil, nil, logger)
	realWorkItems := workitem.New(env.pool)

	// Part A (N3a): ExecuteTenantAgentRegistration with open_direct_room=true
	// recovers from OpenDirectRoom failure and preserves direct_room_id on replay.
	noRoomReg := agentregistry.New(env.pool, nil, nil, nil, logger)
	fullReg := agentregistry.New(env.pool, nil, realRooms, nil, logger)

	agentType := httpapi.CreatableAgentTypeGeneral
	visibility := httpapi.AgentVisibilityScopeSponsor
	purpose := httpapi.HelperPurposeOneTimeGoal
	openDirect := true
	regReq := httpapi.TenantAgentCreateRequest{
		Name:            "Retry Create Helper " + suffix,
		Instructions:    "Handle idempotent creation.",
		Runtime:         agentregistry.AgentRuntimeCreateConfig(fixtureRuntimeConfig("gpt-5")),
		AgentType:       &agentType,
		VisibilityScope: &visibility,
		HelperPurpose:   &purpose,
		OpenDirectRoom:  &openDirect,
	}
	regKey := "n3a-create-" + suffix

	if _, err := noRoomReg.ExecuteTenantAgentRegistration(t.Context(), "account_alice", acmeTenant, regReq, regKey); err == nil {
		t.Fatal("expected error when OpenDirectRoom cannot run on attempt 1, got nil")
	}

	res2, err := fullReg.ExecuteTenantAgentRegistration(t.Context(), "account_alice", acmeTenant, regReq, regKey)
	if err != nil {
		t.Fatalf("retry registration failed: %v", err)
	}
	if res2.Replay {
		t.Fatalf("first completed registration after partial failure should have Replay=false")
	}
	var createdAgent httpapi.TenantAgent
	if err := json.Unmarshal(res2.Body, &createdAgent); err != nil {
		t.Fatalf("unmarshal created agent: %v", err)
	}
	if createdAgent.DirectRoomId == nil || *createdAgent.DirectRoomId == "" {
		t.Fatalf("expected direct_room_id after recovery, got %+v", createdAgent)
	}

	res3, err := fullReg.ExecuteTenantAgentRegistration(t.Context(), "account_alice", acmeTenant, regReq, regKey)
	if err != nil {
		t.Fatalf("replay registration failed: %v", err)
	}
	if !res3.Replay {
		t.Fatalf("expected Replay=true on completed registration replay")
	}
	var replayedAgent httpapi.TenantAgent
	if err := json.Unmarshal(res3.Body, &replayedAgent); err != nil {
		t.Fatalf("unmarshal replayed agent: %v", err)
	}
	if replayedAgent.Actor.Id != createdAgent.Actor.Id {
		t.Fatalf("replay actor=%s want=%s", replayedAgent.Actor.Id, createdAgent.Actor.Id)
	}
	if replayedAgent.DirectRoomId == nil || *replayedAgent.DirectRoomId != *createdAgent.DirectRoomId {
		t.Fatalf("replay dropped direct_room_id: got=%v want=%s", replayedAgent.DirectRoomId, *createdAgent.DirectRoomId)
	}

	var agentCount int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM actors WHERE tenant_id=$1 AND display_name=$2`, acmeTenant, regReq.Name).Scan(&agentCount); err != nil {
		t.Fatal(err)
	}
	if agentCount != 1 {
		t.Fatalf("expected exactly 1 Agent after partial-failure retry + replay, got %d", agentCount)
	}

	// Conflicting payload with same key must return ErrConflict.
	differentReq := regReq
	differentReq.Name = "Different Name " + suffix
	if _, err := fullReg.ExecuteTenantAgentRegistration(t.Context(), "account_alice", acmeTenant, differentReq, regKey); !errors.Is(err, idempotency.ErrConflict) {
		t.Fatalf("expected idempotency.ErrConflict on reused key, got %v", err)
	}

	// Part B (N2): CommitHelperHandoff to_new_helper does not swallow OpenDirectRoom
	// or createGoal failures and recovers cleanly without duplicating entities.
	sourceActorID := createdAgent.Actor.Id
	itemKind := httpapi.HelperHandoffItemSourceKindCustom
	selectedItems := []httpapi.HelperHandoffItemInput{
		{Title: "Confirmed Lesson", Content: "Always verify rollback plan.", SourceKind: &itemKind},
	}
	preview, err := fullReg.PreviewHelperHandoff(t.Context(), "account_alice", acmeTenant, sourceActorID, httpapi.HelperHandoffPreviewRequest{
		Mode:          httpapi.HelperHandoffModeToNewHelper,
		SelectedItems: &selectedItems,
	})
	if err != nil {
		t.Fatalf("preview handoff: %v", err)
	}

	goalTitle := "Execute verified rollout " + suffix
	newHelperName := "Handoff Recovery Target " + suffix
	commitReq := httpapi.HelperHandoffCommitRequest{
		Mode:                   httpapi.HelperHandoffModeToNewHelper,
		ConfirmedPayloadSha256: preview.PayloadSha256,
		ConfirmedItems:         preview.ConfirmedItems,
		NewHelper: &httpapi.HelperHandoffNewHelperSpec{
			Name:             newHelperName,
			HelperPurpose:    httpapi.HelperPurposeOneTimeGoal,
			InitialGoalTitle: &goalTitle,
			OpenDirectRoom:   &openDirect,
		},
	}
	handoffKey := "n2-handoff-" + suffix

	// Attempt 1: OpenDirectRoom fails (collaboration unavailable). Must return error, NOT swallow.
	if _, err := noRoomReg.CommitHelperHandoff(t.Context(), "account_alice", acmeTenant, sourceActorID, handoffKey, commitReq, projectMinimalWorkItem); err == nil {
		t.Fatal("expected CommitHelperHandoff to fail when collaboration is unavailable, got nil")
	}

	// Attempt 2: Direct Room opens, createGoal fails transiently. Must return error, NOT swallow.
	handoffGoalOutage := errors.New("transient work item store outage")
	faultyWI := &failingWorkItemService{
		inner:          realWorkItems,
		failCreateLeft: 1,
		failCreateErr:  handoffGoalOutage,
	}
	fullReg.SetWorkItemService(faultyWI)
	if _, err := fullReg.CommitHelperHandoff(t.Context(), "account_alice", acmeTenant, sourceActorID, handoffKey, commitReq, projectMinimalWorkItem); !errors.Is(err, handoffGoalOutage) {
		t.Fatalf("expected CommitHelperHandoff to return %v, got %v", handoffGoalOutage, err)
	}

	// Attempt 3: Retry with the same key succeeds cleanly with direct_room_id AND created_work_item.
	commitRes, err := fullReg.CommitHelperHandoff(t.Context(), "account_alice", acmeTenant, sourceActorID, handoffKey, commitReq, projectMinimalWorkItem)
	if err != nil {
		t.Fatalf("retry CommitHelperHandoff failed: %v", err)
	}
	if commitRes.Replay {
		t.Fatal("first completed CommitHelperHandoff after partial failure should have Replay=false")
	}
	var commitPayload httpapi.HelperHandoffCommitResponse
	if err := json.Unmarshal(commitRes.Body, &commitPayload); err != nil {
		t.Fatalf("unmarshal handoff commit: %v", err)
	}
	if commitPayload.DirectRoomId == nil || *commitPayload.DirectRoomId == "" {
		t.Fatalf("expected direct_room_id after handoff recovery, got %+v", commitPayload)
	}
	if commitPayload.CreatedWorkItem == nil || commitPayload.CreatedWorkItem.Title != goalTitle {
		t.Fatalf("expected created_work_item=%q after handoff recovery, got %+v", goalTitle, commitPayload.CreatedWorkItem)
	}

	// Attempt 4: Replay returns Replay=true with identical payload.
	replayRes, err := fullReg.CommitHelperHandoff(t.Context(), "account_alice", acmeTenant, sourceActorID, handoffKey, commitReq, projectMinimalWorkItem)
	if err != nil {
		t.Fatalf("replay CommitHelperHandoff failed: %v", err)
	}
	if !replayRes.Replay {
		t.Fatal("expected Replay=true on completed handoff replay")
	}
	var replayPayload httpapi.HelperHandoffCommitResponse
	if err := json.Unmarshal(replayRes.Body, &replayPayload); err != nil {
		t.Fatalf("unmarshal handoff replay: %v", err)
	}
	if replayPayload.Handoff.Id != commitPayload.Handoff.Id ||
		replayPayload.TargetAgent.Actor.Id != commitPayload.TargetAgent.Actor.Id ||
		replayPayload.DirectRoomId == nil || *replayPayload.DirectRoomId != *commitPayload.DirectRoomId ||
		replayPayload.CreatedWorkItem == nil || replayPayload.CreatedWorkItem.Id != commitPayload.CreatedWorkItem.Id {
		t.Fatalf("handoff replay mismatch: got=%+v want=%+v", replayPayload, commitPayload)
	}

	// Verify zero duplicate rows across Helpers, handoffs, knowledge sources, and Work Items.
	targetActorID := commitPayload.TargetAgent.Actor.Id
	var targetCount, handoffCount, ksCount, wiCount int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM actors WHERE tenant_id=$1 AND display_name=$2`, acmeTenant, newHelperName).Scan(&targetCount); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM helper_handoffs WHERE tenant_id=$1 AND source_agent_actor_id=$2 AND target_agent_actor_id=$3`, acmeTenant, sourceActorID, targetActorID).Scan(&handoffCount); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM agent_knowledge_sources WHERE tenant_id=$1 AND agent_actor_id=$2`, acmeTenant, targetActorID).Scan(&ksCount); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM work_items WHERE tenant_id=$1 AND title=$2`, acmeTenant, goalTitle).Scan(&wiCount); err != nil {
		t.Fatal(err)
	}
	if targetCount != 1 || handoffCount != 1 || ksCount != 1 || wiCount != 1 {
		t.Fatalf("expected 1/1/1/1 rows after handoff retry+replay, got target=%d handoff=%d ks=%d wi=%d", targetCount, handoffCount, ksCount, wiCount)
	}

	// Keep unused alice client happy by checking overview via HTTP on recovered target Helper.
	if s, _, b := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents/"+targetActorID+"/helper-overview", nil, ""); s != http.StatusOK {
		t.Fatalf("overview on recovered target Helper status=%d body=%s", s, b)
	}

	// Part C (N2 intake): CreateOrReuseHelperFromConversation does not lose
	// initial goal on transient work item outage and recovers without duplicates.
	intakeHelperName := "Intake Recovery Helper " + suffix
	intakeGoalTitle := "Track intake goal " + suffix
	intakePurpose := httpapi.HelperPurposeOneTimeGoal
	intakeRuntime := fixtureRuntimeConfig("gpt-5")
	intakeReq := httpapi.HelperFromConversationRequest{
		Confirmed:        true,
		Action:           httpapi.HelperFromConversationActionCreateHelper,
		ConfirmedSummary: "Confirmed intake brief for retry test.",
		Name:             &intakeHelperName,
		HelperPurpose:    &intakePurpose,
		Runtime:          &intakeRuntime,
		InitialGoalTitle: &intakeGoalTitle,
	}
	intakeKey := "n2-intake-" + suffix
	intakeGoalOutage := errors.New("transient intake goal creation outage")
	intakeFaultyWI := &failingWorkItemService{
		inner:          realWorkItems,
		failCreateLeft: 1,
		failCreateErr:  intakeGoalOutage,
	}
	fullReg.SetWorkItemService(intakeFaultyWI)
	if _, err := fullReg.CreateOrReuseHelperFromConversation(t.Context(), "account_alice", acmeTenant, intakeKey, intakeReq, projectMinimalWorkItem); !errors.Is(err, intakeGoalOutage) {
		t.Fatalf("expected CreateOrReuseHelperFromConversation to return %v, got %v", intakeGoalOutage, err)
	}
	intakeRes, err := fullReg.CreateOrReuseHelperFromConversation(t.Context(), "account_alice", acmeTenant, intakeKey, intakeReq, projectMinimalWorkItem)
	if err != nil {
		t.Fatalf("retry CreateOrReuseHelperFromConversation failed: %v", err)
	}
	if intakeRes.Replay {
		t.Fatal("first completed intake after partial failure should have Replay=false")
	}
	var intakePayload httpapi.HelperFromConversationResponse
	if err := json.Unmarshal(intakeRes.Body, &intakePayload); err != nil {
		t.Fatalf("unmarshal intake response: %v", err)
	}
	if intakePayload.DirectRoomId == "" || intakePayload.CreatedWorkItem == nil || intakePayload.CreatedWorkItem.Title != intakeGoalTitle {
		t.Fatalf("expected direct_room_id and created_work_item after intake recovery, got %+v", intakePayload)
	}
	intakeReplay, err := fullReg.CreateOrReuseHelperFromConversation(t.Context(), "account_alice", acmeTenant, intakeKey, intakeReq, projectMinimalWorkItem)
	if err != nil || !intakeReplay.Replay || string(intakeReplay.Body) != string(intakeRes.Body) {
		t.Fatalf("intake replay mismatch: replay=%v err=%v", intakeReplay.Replay, err)
	}
	var intakeActors, intakeGoals int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM actors WHERE tenant_id=$1 AND display_name=$2`, acmeTenant, intakeHelperName).Scan(&intakeActors); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM work_items WHERE tenant_id=$1 AND title=$2`, acmeTenant, intakeGoalTitle).Scan(&intakeGoals); err != nil {
		t.Fatal(err)
	}
	if intakeActors != 1 || intakeGoals != 1 {
		t.Fatalf("expected 1 intake Helper and 1 goal after retry+replay, got helpers=%d goals=%d", intakeActors, intakeGoals)
	}

	// Part D (N3b service): CompleteHelperGoal recovers from transient deliverable
	// UpdateForHuman failure without duplicating comment or deliverable, and releases
	// reservation when TransitionForHuman rejects before mutating.
	wiCreated, err := realWorkItems.CreateForHuman(t.Context(), "account_alice", acmeTenant, "n3b-svc-wi-"+suffix, workitem.CreateInput{
		Kind:                "issue",
		Title:               "Retry deliverable goal " + suffix,
		Description:         "Ensure deliverable attach failure is recoverable.",
		Priority:            "medium",
		AssigneeActorIDs:    []string{sourceActorID},
		AssigneeActorIDsSet: true,
	})
	if err != nil {
		t.Fatalf("create goal for N3b service test: %v", err)
	}
	completeSummary := "Verified final deliverable " + suffix
	deliverableOutage := errors.New("transient deliverable update outage")
	completeFaultyWI := &failingWorkItemService{
		inner:          realWorkItems,
		failUpdateLeft: 1,
		failUpdateErr:  deliverableOutage,
	}
	fullReg.SetWorkItemService(completeFaultyWI)
	completeSvcKey := "n3b-svc-complete-" + suffix
	completeSvcReq := httpapi.HelperGoalCompleteRequest{
		ExpectedVersion: wiCreated.Value.Version,
		Summary:         &completeSummary,
	}
	if _, err := fullReg.CompleteHelperGoal(t.Context(), "account_alice", acmeTenant, sourceActorID, wiCreated.Value.ID, completeSvcKey, completeSvcReq, projectMinimalWorkItem); !errors.Is(err, deliverableOutage) {
		t.Fatalf("expected CompleteHelperGoal to return %v, got %v", deliverableOutage, err)
	}
	compRes, err := fullReg.CompleteHelperGoal(t.Context(), "account_alice", acmeTenant, sourceActorID, wiCreated.Value.ID, completeSvcKey, completeSvcReq, projectMinimalWorkItem)
	if err != nil {
		t.Fatalf("retry CompleteHelperGoal failed: %v", err)
	}
	if compRes.Replay {
		t.Fatal("first completed CompleteHelperGoal after partial failure should have Replay=false")
	}
	var compBody httpapi.HelperGoalCompleteResponse
	if err := json.Unmarshal(compRes.Body, &compBody); err != nil {
		t.Fatalf("unmarshal CompleteHelperGoal response: %v", err)
	}
	if compBody.WorkItem.State != httpapi.WorkItemStateResolved {
		t.Fatalf("expected resolved state after recovery, got %s", compBody.WorkItem.State)
	}
	compReplay, err := fullReg.CompleteHelperGoal(t.Context(), "account_alice", acmeTenant, sourceActorID, wiCreated.Value.ID, completeSvcKey, completeSvcReq, projectMinimalWorkItem)
	if err != nil || !compReplay.Replay || string(compReplay.Body) != string(compRes.Body) {
		t.Fatalf("CompleteHelperGoal replay mismatch: replay=%v err=%v", compReplay.Replay, err)
	}
	var commentCount int
	var deliverablesRaw []byte
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM work_item_comments WHERE work_item_id=$1`, wiCreated.Value.ID).Scan(&commentCount); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT deliverables_json FROM work_items WHERE id=$1`, wiCreated.Value.ID).Scan(&deliverablesRaw); err != nil {
		t.Fatal(err)
	}
	deliverables := workitem.DecodeDeliverables(deliverablesRaw)
	if commentCount != 1 || len(deliverables) != 1 {
		t.Fatalf("expected 1 comment and 1 deliverable after retry+replay, got comments=%d deliverables=%d", commentCount, len(deliverables))
	}

	// Pre-transition rejection (stale ExpectedVersion) releases reservation so a
	// corrected retry with the same Idempotency-Key succeeds.
	wiStale, err := realWorkItems.CreateForHuman(t.Context(), "account_alice", acmeTenant, "n3b-stale-wi-"+suffix, workitem.CreateInput{
		Kind:                "issue",
		Title:               "Stale version cleanup goal " + suffix,
		Description:         "Verify failed pre-transition releases reservation.",
		Priority:            "medium",
		AssigneeActorIDs:    []string{sourceActorID},
		AssigneeActorIDsSet: true,
	})
	if err != nil {
		t.Fatalf("create stale test goal: %v", err)
	}
	cleanupKey := "n3b-cleanup-" + suffix
	if _, err := fullReg.CompleteHelperGoal(t.Context(), "account_alice", acmeTenant, sourceActorID, wiStale.Value.ID, cleanupKey, httpapi.HelperGoalCompleteRequest{
		ExpectedVersion: wiStale.Value.Version + 99,
	}, projectMinimalWorkItem); !errors.Is(err, workitem.ErrConflict) {
		t.Fatalf("expected workitem.ErrConflict on stale version, got %v", err)
	}
	if res, err := fullReg.CompleteHelperGoal(t.Context(), "account_alice", acmeTenant, sourceActorID, wiStale.Value.ID, cleanupKey, httpapi.HelperGoalCompleteRequest{
		ExpectedVersion: wiStale.Value.Version,
	}, projectMinimalWorkItem); err != nil || res.Replay {
		t.Fatalf("expected corrected retry with same key to succeed after reservation cleanup, replay=%v err=%v", res.Replay, err)
	}
}

func TestHelperGoalCompleteIdempotencyAndInputLengthLimits(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	status, _, helperBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Goal Idem Helper " + suffix,
		"description":      "Completes goals idempotently.",
		"instructions":     "Finish assigned goals.",
		"helper_purpose":   "one_time_goal",
		"open_direct_room": true,
		"runtime":          fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create helper status=%d body=%s", status, helperBody)
	}
	var helper struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, helperBody, &helper)

	status, _, wiBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              "Finish report " + suffix,
		"description":        "Deliver the Q3 report.",
		"priority":           "medium",
		"assignee_actor_ids": []string{helper.Actor.ID},
	}, "n3b-wi-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create work item status=%d body=%s", status, wiBody)
	}
	var wi struct {
		ID      string `json:"id"`
		Version int64  `json:"version"`
	}
	decode(t, wiBody, &wi)

	// N3b: CompleteHelperGoal first call has no Idempotent-Replay header;
	// exact replay returns Idempotent-Replay: true and identical body;
	// conflicting body with same key returns 409 IDEMPOTENCY_KEY_REUSED.
	t.Run("goal_complete_idempotency_replay_header_and_conflict", func(t *testing.T) {
		completePath := "/v0/tenants/" + acmeTenant + "/agents/" + helper.Actor.ID + "/goals/" + wi.ID + "/complete"
		completeKey := "n3b-complete-" + suffix
		completeReq := map[string]any{
			"expected_version": wi.Version,
			"summary":          "Shipped final Q3 report.",
		}

		s1, h1, b1 := env.request(alice, http.MethodPost, completePath, completeReq, completeKey)
		if s1 != http.StatusOK {
			t.Fatalf("first complete status=%d body=%s", s1, b1)
		}
		if h1.Get("Idempotent-Replay") != "" {
			t.Fatalf("first complete must not set Idempotent-Replay, got %q", h1.Get("Idempotent-Replay"))
		}

		s2, h2, b2 := env.request(alice, http.MethodPost, completePath, completeReq, completeKey)
		if s2 != http.StatusOK {
			t.Fatalf("replay complete status=%d body=%s", s2, b2)
		}
		if h2.Get("Idempotent-Replay") != "true" {
			t.Fatalf("replay complete missing Idempotent-Replay: true header (got %q)", h2.Get("Idempotent-Replay"))
		}
		if string(b2) != string(b1) {
			t.Fatalf("replay complete body drifted:\nfirst=%s\nreplay=%s", b1, b2)
		}

		s3, _, b3 := env.request(alice, http.MethodPost, completePath, map[string]any{
			"expected_version": wi.Version,
			"summary":          "Mutated summary with reused key.",
		}, completeKey)
		if s3 != http.StatusConflict || !strings.Contains(string(b3), "IDEMPOTENCY_KEY_REUSED") {
			t.Fatalf("reused complete key with different body status=%d body=%s, want 409 IDEMPOTENCY_KEY_REUSED", s3, b3)
		}
	})

	// N4: OpenAPI length bounds strictly enforced.
	t.Run("openapi_length_limits_enforced", func(t *testing.T) {
		// 1) source_ref max 200 (201 rejected, 200 accepted).
		s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/handoffs/preview", map[string]any{
			"mode": "to_new_helper",
			"selected_items": []map[string]any{
				{"title": "Note", "content": "Body", "source_ref": strings.Repeat("r", 201)},
			},
		}, "")
		if s != http.StatusBadRequest {
			t.Fatalf("source_ref=201 status=%d body=%s, want 400", s, b)
		}
		s, _, b = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/handoffs/preview", map[string]any{
			"mode": "to_new_helper",
			"selected_items": []map[string]any{
				{"title": "Note", "content": "Body", "source_ref": strings.Repeat("r", 200)},
			},
		}, "")
		if s != http.StatusOK {
			t.Fatalf("source_ref=200 status=%d body=%s, want 200", s, b)
		}
		var okPreview struct {
			PayloadSha256  string           `json:"payload_sha256"`
			ConfirmedItems []map[string]any `json:"confirmed_items"`
		}
		decode(t, b, &okPreview)

		// 2) handoff new_helper.initial_goal_title max 240 rejected upfront before creating Helper.
		badHandoffHelperName := "Must Not Exist " + suffix
		s, _, b = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/handoffs", map[string]any{
			"mode":                     "to_new_helper",
			"confirmed_payload_sha256": okPreview.PayloadSha256,
			"confirmed_items":          okPreview.ConfirmedItems,
			"new_helper": map[string]any{
				"name":               badHandoffHelperName,
				"helper_purpose":     "one_time_goal",
				"initial_goal_title": strings.Repeat("g", 241),
			},
		}, "n4-bad-goal-"+suffix)
		if s != http.StatusBadRequest {
			t.Fatalf("handoff initial_goal_title=241 status=%d body=%s, want 400", s, b)
		}
		var badCount int
		if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM actors WHERE tenant_id=$1 AND display_name=$2`, acmeTenant, badHandoffHelperName).Scan(&badCount); err != nil {
			t.Fatal(err)
		}
		if badCount != 0 {
			t.Fatalf("overlong initial_goal_title must fail before creating Helper, found %d", badCount)
		}

		// 3) intake-plan intent max 1000 (1001 rejected, 1000 accepted).
		s, _, b = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/intake-plan", map[string]any{
			"intent": strings.Repeat("a", 1001),
		}, "")
		if s != http.StatusBadRequest {
			t.Fatalf("intent=1001 status=%d body=%s, want 400", s, b)
		}
		s, _, b = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/intake-plan", map[string]any{
			"intent": strings.Repeat("a", 1000),
		}, "")
		if s != http.StatusOK {
			t.Fatalf("intent=1000 status=%d body=%s, want 200", s, b)
		}

		// 4) from-conversation confirmed_summary max 2000 (2001 rejected) and goal_title max 240.
		s, _, b = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/from-conversation", map[string]any{
			"confirmed":             true,
			"action":                "reuse_helper",
			"target_agent_actor_id": helper.Actor.ID,
			"confirmed_summary":     strings.Repeat("s", 2001),
		}, "n4-sum-2001-"+suffix)
		if s != http.StatusBadRequest {
			t.Fatalf("confirmed_summary=2001 status=%d body=%s, want 400", s, b)
		}
		s, _, b = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/from-conversation", map[string]any{
			"confirmed":             true,
			"action":                "reuse_helper",
			"target_agent_actor_id": helper.Actor.ID,
			"reuse_mode":            "create_goal",
			"goal_title":            strings.Repeat("t", 241),
			"confirmed_summary":     strings.Repeat("s", 2000),
		}, "n4-gt-241-"+suffix)
		if s != http.StatusBadRequest {
			t.Fatalf("goal_title=241 status=%d body=%s, want 400", s, b)
		}
		s, _, b = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/from-conversation", map[string]any{
			"confirmed":             true,
			"action":                "reuse_helper",
			"target_agent_actor_id": helper.Actor.ID,
			"reuse_mode":            "add_knowledge_note",
			"confirmed_summary":     strings.Repeat("s", 2000),
		}, "n4-sum-2000-"+suffix)
		if s != http.StatusOK {
			t.Fatalf("confirmed_summary=2000 status=%d body=%s, want 200", s, b)
		}
	})
}
