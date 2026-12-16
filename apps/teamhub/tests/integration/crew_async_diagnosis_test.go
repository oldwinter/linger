package integration_test

import (
	"context"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type ctxAwareCrewDiagnoser struct {
	mu      sync.Mutex
	calls   int
	handler func(ctx context.Context, call int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error)
}

func (d *ctxAwareCrewDiagnoser) Diagnose(ctx context.Context, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
	d.mu.Lock()
	d.calls++
	call := d.calls
	fn := d.handler
	d.mu.Unlock()
	return fn(ctx, call, input)
}

func (d *ctxAwareCrewDiagnoser) callCount() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.calls
}

func waitForOverviewDiagnosisJob(
	t *testing.T,
	env *testEnv,
	client *http.Client,
	predicate func(ov httpapi.CrewOverview) bool,
) httpapi.CrewOverview {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		status, _, body := env.request(client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/overview", nil, "")
		if status != http.StatusOK {
			t.Fatalf("GET crew/overview status=%d body=%s", status, body)
		}
		var ov httpapi.CrewOverview
		decode(t, body, &ov)
		if predicate(ov) {
			return ov
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("timed out waiting for crew overview diagnosis_job predicate")
	return httpapi.CrewOverview{}
}

func TestCrewAsyncDiagnosis_DedupDisconnectCancelReplaceAndSyncCompat(t *testing.T) {
	allowParallelIntegrationTest(t)

	gateCh := make(chan struct{})
	startedCh := make(chan int, 8)
	var gateOnce sync.Once
	releaseGate := func() {
		gateOnce.Do(func() { close(gateCh) })
	}

	var mode atomic.Int32 // 0=gate_succeed, 1=wait_cancel_but_return_draft, 2=replace_flow
	var cancelledObserved atomic.Bool

	diag := &ctxAwareCrewDiagnoser{
		handler: func(ctx context.Context, call int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			startedCh <- call
			if input.OnStage != nil {
				input.OnStage(httpapi.CrewDiagnosisStageAnalyzingModel)
			}
			switch mode.Load() {
			case 0:
				select {
				case <-gateCh:
				case <-ctx.Done():
					return crew.DiagnosisDraft{}, ctx.Err()
				}
			case 1:
				// Even if a stubborn diagnoser ignores ctx cancellation and returns a valid draft,
				// the commit fence must still block stale persistence after explicit cancel.
				<-ctx.Done()
				cancelledObserved.Store(true)
			case 2:
				if input.TemplateLens == httpapi.CrewTemplateLensExpertPanel {
					<-ctx.Done()
					cancelledObserved.Store(true)
					return crew.DiagnosisDraft{}, ctx.Err()
				}
			}
			var firstHelper string
			for id := range input.Evidence.ActiveHelpers {
				firstHelper = id
				break
			}
			var evIDs []string
			if len(input.Evidence.Items) > 0 {
				evIDs = []string{input.Evidence.Items[0].EvidenceId}
			}
			gk := "async_group_" + string(input.TemplateLens)
			gn := "Async Group " + string(input.TemplateLens)
			slot := httpapi.CrewGroupSlotOngoingHelp
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			if input.TemplateLens == httpapi.CrewTemplateLensLifeWheel {
				tpl = httpapi.CrewEffectiveTemplateLifeWheel
			}
			var focusArea *httpapi.CrewLifeWheelArea
			if len(input.FocusAreas) > 0 {
				a := input.FocusAreas[0]
				focusArea = &a
			}
			var members []string
			if firstHelper != "" {
				members = []string{firstHelper}
			}
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           "async_matter_" + string(input.TemplateLens),
				Headline:            "Organize helpers smoothly",
				Summary:             "Group helpers cleanly for new tasks.",
				Facts: []httpapi.CrewFact{{
					Basis:       httpapi.CrewFactObserved,
					Statement:   "Observed repeated task handoffs.",
					EvidenceIds: evIDs,
				}},
				Bottlenecks: []httpapi.CrewBottleneck{},
				Operations: []httpapi.CrewProposedOperation{{
					OperationId:   "op_1",
					Kind:          httpapi.CrewOpUpsertGroup,
					TemplateLens:  tpl,
					TargetKind:    httpapi.CrewOpTargetGroup,
					TargetLabel:   gn,
					BeforeSummary: "Helpers are ungrouped.",
					AfterSummary:  "Create group " + gn,
					ImpactScope:   "Organizes helper list.",
					EvidenceIds:   evIDs,
					Selectable:    true,
					Payload: httpapi.CrewOperationPayload{
						GroupKey:       &gk,
						GroupName:      &gn,
						TemplateKind:   &tpl,
						PurposeSlot:    &slot,
						FocusArea:      focusArea,
						MemberActorIds: &members,
					},
				}},
				ModelUsed: "scripted-async-model",
			}, nil
		},
	}

	env, _ := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)

	h1 := createTestHelper(t, env, alice, "Release Keeper", "Releases and CI checks", "Handle releases", "crew-async-h1")
	h2 := createTestHelper(t, env, alice, "Merge Gatekeeper", "Merge queue arbitration", "Handle merges", "crew-async-h2")
	seedWorkItemWithReassignment(t, env.pool, "wi_async_1", "Ship build", h1.Actor.ID, h2.Actor.ID)

	// 1. Start async diagnosis -> 202 Accepted immediately.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"async":         true,
		"template_lens": "expert_panel",
	}, "")
	if status != http.StatusAccepted {
		t.Fatalf("async diagnose status=%d want 202 body=%s", status, body)
	}
	var accepted1 httpapi.CrewDiagnoseAcceptedResponse
	decode(t, body, &accepted1)
	if accepted1.DiagnosisJob.Status != httpapi.CrewDiagnosisJobStatusRunning {
		t.Fatalf("expected running job, got %+v", accepted1.DiagnosisJob)
	}

	// Wait until evidence is collected and model starts.
	<-startedCh

	// 2. Same-params deduplication: second async request returns the exact same job_id without calling diagnoser twice.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"async":         true,
		"template_lens": "expert_panel",
	}, "")
	if status != http.StatusAccepted {
		t.Fatalf("dedup async diagnose status=%d want 202 body=%s", status, body)
	}
	var accepted2 httpapi.CrewDiagnoseAcceptedResponse
	decode(t, body, &accepted2)
	if accepted2.DiagnosisJob.JobId != accepted1.DiagnosisJob.JobId {
		t.Fatalf("expected deduped job_id %q, got %q", accepted1.DiagnosisJob.JobId, accepted2.DiagnosisJob.JobId)
	}
	if diag.callCount() != 1 {
		t.Fatalf("expected diagnoser callCount=1 after dedup, got %d", diag.callCount())
	}

	// 3. GET /crew/overview exposes live running job with real helper_count and evidence_count.
	runningOv := waitForOverviewDiagnosisJob(t, env, alice, func(ov httpapi.CrewOverview) bool {
		return ov.DiagnosisJob != nil &&
			ov.DiagnosisJob.JobId == accepted1.DiagnosisJob.JobId &&
			ov.DiagnosisJob.Status == httpapi.CrewDiagnosisJobStatusRunning &&
			ov.DiagnosisJob.HelperCount != nil &&
			*ov.DiagnosisJob.HelperCount >= 2 &&
			ov.DiagnosisJob.EvidenceCount != nil &&
			*ov.DiagnosisJob.EvidenceCount >= 1
	})
	if runningOv.DiagnosisJob.Stage != httpapi.CrewDiagnosisStageAnalyzingModel {
		t.Fatalf("expected stage analyzing_model, got %q", runningOv.DiagnosisJob.Stage)
	}

	// Release the model gate and confirm overview transitions to completed with active_suggestion.
	releaseGate()
	doneOv := waitForOverviewDiagnosisJob(t, env, alice, func(ov httpapi.CrewOverview) bool {
		return ov.DiagnosisJob != nil &&
			ov.DiagnosisJob.JobId == accepted1.DiagnosisJob.JobId &&
			ov.DiagnosisJob.Status == httpapi.CrewDiagnosisJobStatusCompleted
	})
	if doneOv.DiagnosisJob.SuggestionId == nil || doneOv.ActiveSuggestion == nil || doneOv.ActiveSuggestion.Id != *doneOv.DiagnosisJob.SuggestionId {
		t.Fatalf("expected completed job suggestion_id to match active_suggestion, job=%+v active=%+v", doneOv.DiagnosisJob, doneOv.ActiveSuggestion)
	}
	firstSuggestionID := doneOv.ActiveSuggestion.Id

	// 4. Explicit cancel stops in-flight diagnosis AND prevents cancelled draft from persisting.
	mode.Store(1)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"async":         true,
		"template_lens": "by_purpose",
	}, "")
	if status != http.StatusAccepted {
		t.Fatalf("start cancellable diagnosis status=%d body=%s", status, body)
	}
	var cancelTarget httpapi.CrewDiagnoseAcceptedResponse
	decode(t, body, &cancelTarget)
	<-startedCh

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose/cancel", map[string]any{
		"job_id": cancelTarget.DiagnosisJob.JobId,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("cancel diagnosis status=%d body=%s", status, body)
	}
	var cancelResp httpapi.CrewDiagnoseCancelResponse
	decode(t, body, &cancelResp)
	if !cancelResp.Cancelled || cancelResp.DiagnosisJob == nil || cancelResp.DiagnosisJob.Status != httpapi.CrewDiagnosisJobStatusCancelled {
		t.Fatalf("expected cancelled=true response, got %+v", cancelResp)
	}
	deadline := time.Now().Add(4 * time.Second)
	for !cancelledObserved.Load() && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if !cancelledObserved.Load() {
		t.Fatal("expected cancelled context signal to reach in-flight diagnoser")
	}
	// Give the cancelled worker a beat to finish unwinding; active_suggestion MUST remain firstSuggestionID!
	time.Sleep(80 * time.Millisecond)
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/overview", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET overview after cancel status=%d body=%s", status, body)
	}
	var postCancelOv httpapi.CrewOverview
	decode(t, body, &postCancelOv)
	if postCancelOv.ActiveSuggestion == nil || postCancelOv.ActiveSuggestion.Id != firstSuggestionID {
		t.Fatalf("cancelled job polluted active_suggestion: got=%+v want=%q", postCancelOv.ActiveSuggestion, firstSuggestionID)
	}

	// 5. New parameters smoothly cancel and replace an older in-flight diagnosis.
	cancelledObserved.Store(false)
	mode.Store(2)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"async":         true,
		"template_lens": "expert_panel",
	}, "")
	if status != http.StatusAccepted {
		t.Fatalf("start replaceable job status=%d body=%s", status, body)
	}
	<-startedCh

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"async":         true,
		"template_lens": "life_wheel",
		"focus_areas":   []string{"career"},
	}, "")
	if status != http.StatusAccepted {
		t.Fatalf("start replacement job status=%d body=%s", status, body)
	}
	var replaced httpapi.CrewDiagnoseAcceptedResponse
	decode(t, body, &replaced)
	replacedOv := waitForOverviewDiagnosisJob(t, env, alice, func(ov httpapi.CrewOverview) bool {
		return ov.DiagnosisJob != nil &&
			ov.DiagnosisJob.JobId == replaced.DiagnosisJob.JobId &&
			ov.DiagnosisJob.Status == httpapi.CrewDiagnosisJobStatusCompleted
	})
	if replacedOv.ActiveSuggestion == nil || replacedOv.ActiveSuggestion.TemplateLens != httpapi.CrewTemplateLensLifeWheel {
		t.Fatalf("expected replacement life_wheel suggestion, got %+v", replacedOv.ActiveSuggestion)
	}

	// 6. Synchronous POST /crew/diagnose remains 100% backward compatible (200 OK + CrewDiagnoseResponse)
	// AND survives caller HTTP disconnect when aborted mid-flight.
	syncGate := make(chan struct{})
	syncStarted := make(chan struct{}, 1)
	diag.mu.Lock()
	origHandler := diag.handler
	diag.handler = func(ctx context.Context, call int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
		select {
		case syncStarted <- struct{}{}:
		default:
		}
		select {
		case <-syncGate:
		case <-ctx.Done():
			return crew.DiagnosisDraft{}, ctx.Err()
		}
		mode.Store(2)
		return origHandler(ctx, call, input)
	}
	diag.mu.Unlock()

	reqCtx, cancelReq := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, env.server.URL+"/v0/tenants/"+acmeTenant+"/crew/diagnose", nil)
	if err != nil {
		t.Fatalf("NewRequestWithContext: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	syncErrCh := make(chan error, 1)
	go func() {
		resp, err := alice.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		syncErrCh <- err
	}()
	<-syncStarted
	cancelReq()
	if err := <-syncErrCh; err == nil {
		t.Fatal("expected aborted client request error")
	}
	// Release the model AFTER client disconnected: background job MUST still finish & persist!
	close(syncGate)
	survivedOv := waitForOverviewDiagnosisJob(t, env, alice, func(ov httpapi.CrewOverview) bool {
		return ov.DiagnosisJob != nil &&
			ov.DiagnosisJob.Status == httpapi.CrewDiagnosisJobStatusCompleted &&
			ov.DiagnosisJob.SuggestionId != nil &&
			*ov.DiagnosisJob.SuggestionId != replacedOv.ActiveSuggestion.Id
	})
	if survivedOv.ActiveSuggestion == nil || survivedOv.ActiveSuggestion.Id != *survivedOv.DiagnosisJob.SuggestionId {
		t.Fatalf("disconnected sync diagnosis did not persist cleanly: %+v", survivedOv.DiagnosisJob)
	}

	// Plain sync 200 OK still works identically.
	diag.mu.Lock()
	diag.handler = func(ctx context.Context, call int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
		mode.Store(2)
		return origHandler(ctx, call, input)
	}
	diag.mu.Unlock()
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_assistant",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("sync diagnose status=%d want 200 body=%s", status, body)
	}
	var syncResp httpapi.CrewDiagnoseResponse
	decode(t, body, &syncResp)
	if syncResp.Suggestion.Id == "" || syncResp.Suggestion.TemplateLens != httpapi.CrewTemplateLensLifeAssistant {
		t.Fatalf("unexpected sync diagnose response: %+v", syncResp)
	}

	// 7. P2-3: Explicit blank/whitespace job_id returns 400 INVALID_REQUEST without cancelling active job.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose/cancel", map[string]any{
		"job_id": "   ",
	}, "")
	if status != http.StatusBadRequest {
		t.Fatalf("blank job_id cancel status=%d want 400 body=%s", status, body)
	}

	// 8. P1-2: Diagnoser panic inside detached goroutine is recovered cleanly as failed job without crashing server.
	diag.mu.Lock()
	diag.handler = func(ctx context.Context, call int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
		panic("simulated diagnoser panic with secret_token_xyz")
	}
	diag.mu.Unlock()
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"async":         true,
		"template_lens": "by_purpose",
	}, "")
	if status != http.StatusAccepted {
		t.Fatalf("start panicking diagnosis status=%d body=%s", status, body)
	}
	var panicAccepted httpapi.CrewDiagnoseAcceptedResponse
	decode(t, body, &panicAccepted)
	panicOv := waitForOverviewDiagnosisJob(t, env, alice, func(ov httpapi.CrewOverview) bool {
		return ov.DiagnosisJob != nil &&
			ov.DiagnosisJob.JobId == panicAccepted.DiagnosisJob.JobId &&
			ov.DiagnosisJob.Status == httpapi.CrewDiagnosisJobStatusFailed
	})
	if panicOv.DiagnosisJob.ErrorCode == nil || *panicOv.DiagnosisJob.ErrorCode != "INTERNAL_ERROR" {
		t.Fatalf("expected INTERNAL_ERROR on panicked job, got %+v", panicOv.DiagnosisJob)
	}

	// 9. P1-3: GET /overview never returns completed(S2) paired with older active_suggestion(S1).
	prevSugID := syncResp.Suggestion.Id
	diag.mu.Lock()
	diag.handler = func(ctx context.Context, call int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
		mode.Store(2)
		return origHandler(ctx, call, input)
	}
	diag.mu.Unlock()
	stopPoll := make(chan struct{})
	raceErrCh := make(chan string, 1)
	var pollWG sync.WaitGroup
	pollWG.Add(1)
	go func() {
		defer pollWG.Done()
		for {
			select {
			case <-stopPoll:
				return
			default:
			}
			st, _, raw := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/overview", nil, "")
			if st != http.StatusOK {
				continue
			}
			var ov httpapi.CrewOverview
			decode(t, raw, &ov)
			if ov.DiagnosisJob != nil &&
				ov.DiagnosisJob.Status == httpapi.CrewDiagnosisJobStatusCompleted &&
				ov.DiagnosisJob.SuggestionId != nil &&
				*ov.DiagnosisJob.SuggestionId != prevSugID &&
				ov.ActiveSuggestion != nil &&
				ov.ActiveSuggestion.Id == prevSugID {
				select {
				case raceErrCh <- "observed completed(S2) paired with stale active_suggestion(S1)":
				default:
				}
				return
			}
		}
	}()
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"async":         true,
		"template_lens": "expert_panel",
	}, "")
	if status != http.StatusAccepted {
		close(stopPoll)
		pollWG.Wait()
		t.Fatalf("start race check diagnosis status=%d body=%s", status, body)
	}
	var raceAccepted httpapi.CrewDiagnoseAcceptedResponse
	decode(t, body, &raceAccepted)
	raceDoneOv := waitForOverviewDiagnosisJob(t, env, alice, func(ov httpapi.CrewOverview) bool {
		return ov.DiagnosisJob != nil &&
			ov.DiagnosisJob.JobId == raceAccepted.DiagnosisJob.JobId &&
			ov.DiagnosisJob.Status == httpapi.CrewDiagnosisJobStatusCompleted
	})
	close(stopPoll)
	pollWG.Wait()
	select {
	case msg := <-raceErrCh:
		t.Fatal(msg)
	default:
	}
	if raceDoneOv.ActiveSuggestion == nil || raceDoneOv.DiagnosisJob.SuggestionId == nil || raceDoneOv.ActiveSuggestion.Id != *raceDoneOv.DiagnosisJob.SuggestionId {
		t.Fatalf("expected overview active_suggestion to match completed job suggestion_id, job=%+v active=%+v", raceDoneOv.DiagnosisJob, raceDoneOv.ActiveSuggestion)
	}
}
