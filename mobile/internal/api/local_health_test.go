package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func newTestLocalHealthClient(t *testing.T, baseURL string, mode api.AuthMode, token string) *api.Client {
	t.Helper()
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        baseURL,
		Mode:           mode,
		Token:          token,
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	return client
}

func TestLocalHealthWireEndpointsDirectAndCompanion(t *testing.T) {
	var seenAuthHeaders []string
	var seenCookies []string

	decodeAvg := 44.5
	ttftP50 := 420.0
	threshold := 85.0
	unitGB := "GiB"
	mutedUntil := int64(1790000000000)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "" {
			seenAuthHeaders = append(seenAuthHeaders, auth)
		}
		if ck := r.Header.Get("Cookie"); ck != "" {
			seenCookies = append(seenCookies, ck)
		}
		w.Header().Set("Content-Type", "application/json")

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/local-health/summary":
			_ = json.NewEncoder(w).Encode(api.TenantLocalHealthSummaryResponse{
				HighestSeverity: "advisory",
				ActionableCount: 1,
				RegressedCount:  0,
				Computers: []api.LocalHealthComputerSummary{{
					ComputerID:             "comp_1",
					ComputerName:           "Mac Studio",
					Online:                 true,
					Supported:              true,
					ViewerIsOwner:          true,
					Writable:               true,
					EngineKind:             api.LocalHealthEngineOmlxManaged,
					Status:                 api.LocalHealthStatusAdvisory,
					HealthScore:            78,
					SampleTurns:            42,
					MinSampleTurns:         20,
					ActionableFindingCount: 1,
					UpdatedAtMs:            1780000000000,
				}},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health":
			_ = json.NewEncoder(w).Encode(api.LocalHealthOverviewResponse{
				Supported:       true,
				ComputerID:      "comp_1",
				Online:          true,
				ViewerIsOwner:   true,
				Writable:        true,
				EngineKind:      api.LocalHealthEngineOmlxManaged,
				Status:          api.LocalHealthStatusAdvisory,
				HealthScore:     78,
				DaemonConfigGen: 5,
				SamplingProgress: api.LocalHealthSamplingProgress{
					ValidTurns:     42,
					MinSampleTurns: 20,
					ActiveHours:    120,
					MinActiveHours: 24,
					Ready:          true,
					WindowDays:     7,
				},
				CurrentMetrics: api.LocalHealthWindowMetrics{
					DecodeTokSAvg: &decodeAvg,
					TtftMsP50:     &ttftP50,
					ValidTurns:    42,
				},
				LatestReport: &api.LocalHealthReport{
					ReportID:              "rep_1",
					ComputerID:            "comp_1",
					HardwareFingerprint:   "fp_mac",
					TriggerMode:           "periodic",
					Severity:              "advisory",
					HealthScore:           78,
					SampleTurns:           42,
					Status:                "ready",
					PrimaryBottleneckCode: "kv_cache_bound",
					Findings: []api.LocalHealthFinding{{
						FindingID:          "find_1",
						RuleID:             api.LocalHealthRuleR04KvCacheThrash,
						DedupFingerprint:   "dedup_1",
						Severity:           "advisory",
						Confidence:         "high",
						ImpactCategory:     "memory",
						ModelID:            "qwen3-14b",
						Engine:             "omlx_managed",
						EvidenceRuleIDs:    []string{api.LocalHealthRuleR04KvCacheThrash},
						BottleneckCode:     "kv_cache_bound",
						ActionKind:         "apply_tuning",
						Writable:           true,
						RequiresReload:     true,
						EstimatedReloadSec: 6,
						RiskLevel:          "low",
						ApplyPolicy:        "auto_eligible",
						EvidenceMetrics: []api.LocalHealthEvidenceMetric{{
							Key:       "kv_used_pct",
							Value:     93.2,
							Unit:      "%",
							Threshold: &threshold,
						}},
						SparklinePoints:    []float64{72.0, 81.5, 93.2},
						SparklineThreshold: &threshold,
						ParamDiffs: []api.LocalHealthParamDiff{{
							KnobKey:     "kv_cache_quant",
							Layer:       "daemon",
							BeforeValue: "f16",
							AfterValue:  "q8_0",
							Unit:        &unitGB,
						}},
						BenefitCode:   "free_unified_memory",
						BenefitParams: map[string]api.LocalHealthParamValue{"gb": api.LocalHealthNumberParam(2.4)},
						CostCode:      "minor_long_ctx_precision",
						CostParams:    map[string]api.LocalHealthParamValue{"engine": api.LocalHealthStringParam("omlx")},
					}},
					Metrics: api.LocalHealthWindowMetrics{DecodeTokSAvg: &decodeAvg, ValidTurns: 42},
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health/run":
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req api.RunLocalHealthCheckupRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode run req: %v", err)
			}
			if req.Force == nil || !*req.Force {
				t.Errorf("expected force=true, got %+v", req)
			}
			_ = json.NewEncoder(w).Encode(api.RunLocalHealthCheckupResponse{
				Report: api.LocalHealthReport{
					ReportID:         "rep_2",
					ComputerID:       "comp_1",
					TriggerMode:      "manual",
					Severity:         "healthy",
					HealthScore:      94,
					LowSampleWarning: true,
					Status:           "ready",
				},
				Overview: api.LocalHealthOverviewResponse{
					Supported:   true,
					ComputerID:  "comp_1",
					Online:      true,
					Status:      api.LocalHealthStatusHealthy,
					HealthScore: 94,
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health/apply":
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req api.ApplyLocalHealthTuningRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode apply req: %v", err)
			}
			if req.ReportID != "rep_1" || req.IdempotencyKey != "idem-apply-1" || len(req.FindingIDs) != 1 || req.ExpectedDaemonConfigGen == nil || *req.ExpectedDaemonConfigGen != 5 {
				t.Errorf("unexpected apply req: %+v", req)
			}
			_ = json.NewEncoder(w).Encode(api.ApplyLocalHealthTuningResponse{
				Snapshot: api.LocalHealthTuningSnapshot{
					SnapshotID:     "snap_1",
					IdempotencyKey: req.IdempotencyKey,
					ReportID:       req.ReportID,
					FindingIDs:     req.FindingIDs,
					ComputerID:     "comp_1",
					ExecutionMode:  "user_confirmed",
					Status:         "applied",
					CanRollback:    true,
				},
				ReloadRequired:     true,
				EstimatedReloadSec: 6,
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health/rollback":
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req api.RollbackLocalHealthTuningRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode rollback req: %v", err)
			}
			if req.SnapshotID != "snap_1" || req.IdempotencyKey != "idem-rb-1" || req.SkipDriftedKeys == nil || !*req.SkipDriftedKeys {
				t.Errorf("unexpected rollback req: %+v", req)
			}
			_ = json.NewEncoder(w).Encode(api.RollbackLocalHealthTuningResponse{
				Snapshot: api.LocalHealthTuningSnapshot{
					SnapshotID:  "snap_1",
					Status:      "rolled_back",
					CanRollback: false,
				},
				RestoredKeys: []string{"kv_cache_quant"},
				SkippedKeys:  []string{"n_parallel"},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health/dismiss":
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req api.DismissLocalHealthFindingRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode dismiss req: %v", err)
			}
			if req.ReportID != "rep_1" || req.Action != api.LocalHealthDismissSnooze || req.SnoozeDays == nil || *req.SnoozeDays != 7 {
				t.Errorf("unexpected dismiss req: %+v", req)
			}
			_ = json.NewEncoder(w).Encode(api.DismissLocalHealthFindingResponse{
				OK:           true,
				ReportStatus: "snoozed",
				MutedUntilMs: &mutedUntil,
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ctx := context.Background()

	// Verify Companion Gateway Bearer auth mode.
	compClient := newTestLocalHealthClient(t, srv.URL, api.AuthModeCompanion, "tok_comp")
	summary, err := compClient.GetTenantLocalHealthSummary(ctx, "ten_1")
	if err != nil {
		t.Fatalf("GetTenantLocalHealthSummary: %v", err)
	}
	if summary.HighestSeverity != "advisory" || len(summary.Computers) != 1 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	overview, err := compClient.GetLocalHealthOverview(ctx, "ten_1", "comp_1")
	if err != nil {
		t.Fatalf("GetLocalHealthOverview: %v", err)
	}
	if !overview.Supported || overview.Status != api.LocalHealthStatusAdvisory || overview.LatestReport == nil {
		t.Fatalf("unexpected overview: %+v", overview)
	}
	if got := overview.LatestReport.Findings[0].BenefitParams["gb"].Format(); got != "2.4" {
		t.Fatalf("expected benefit param gb=2.4, got %q", got)
	}
	if got := overview.LatestReport.Findings[0].CostParams["engine"].Format(); got != "omlx" {
		t.Fatalf("expected cost param engine=omlx, got %q", got)
	}

	// Verify Direct TeamHub cookie auth mode for mutations.
	directClient := newTestLocalHealthClient(t, srv.URL, api.AuthModeDirect, "sess_direct")
	force := true
	runResp, err := directClient.RunLocalHealthCheckup(ctx, "ten_1", "comp_1", api.RunLocalHealthCheckupRequest{Force: &force})
	if err != nil || runResp.Report.ReportID != "rep_2" || !runResp.Report.LowSampleWarning {
		t.Fatalf("RunLocalHealthCheckup: resp=%+v err=%v", runResp, err)
	}

	gen := int64(5)
	applyResp, err := directClient.ApplyLocalHealthTuning(ctx, "ten_1", "comp_1", api.ApplyLocalHealthTuningRequest{
		ReportID:                "rep_1",
		FindingIDs:              []string{"find_1"},
		IdempotencyKey:          "idem-apply-1",
		ExpectedDaemonConfigGen: &gen,
	})
	if err != nil || applyResp.Snapshot.SnapshotID != "snap_1" || !applyResp.ReloadRequired {
		t.Fatalf("ApplyLocalHealthTuning: resp=%+v err=%v", applyResp, err)
	}
	if applyResp.PendingAgentSwitches == nil {
		t.Fatalf("expected non-nil PendingAgentSwitches slice")
	}

	skip := true
	rbResp, err := directClient.RollbackLocalHealthTuning(ctx, "ten_1", "comp_1", api.RollbackLocalHealthTuningRequest{
		SnapshotID:      "snap_1",
		IdempotencyKey:  "idem-rb-1",
		SkipDriftedKeys: &skip,
	})
	if err != nil || len(rbResp.RestoredKeys) != 1 || len(rbResp.SkippedKeys) != 1 {
		t.Fatalf("RollbackLocalHealthTuning: resp=%+v err=%v", rbResp, err)
	}

	days := 7
	dismissResp, err := directClient.DismissLocalHealthFinding(ctx, "ten_1", "comp_1", api.DismissLocalHealthFindingRequest{
		ReportID:   "rep_1",
		Action:     api.LocalHealthDismissSnooze,
		SnoozeDays: &days,
	})
	if err != nil || !dismissResp.OK || dismissResp.ReportStatus != "snoozed" {
		t.Fatalf("DismissLocalHealthFinding: resp=%+v err=%v", dismissResp, err)
	}

	if len(seenAuthHeaders) < 2 || seenAuthHeaders[0] != "Bearer tok_comp" {
		t.Fatalf("expected Companion Bearer auth headers, got %v", seenAuthHeaders)
	}
	if len(seenCookies) < 4 || !strings.Contains(seenCookies[0], "teamhub_session=sess_direct") {
		t.Fatalf("expected Direct TeamHub cookie headers, got %v", seenCookies)
	}
}

func TestLocalHealthConflict409Parsing(t *testing.T) {
	cases := []struct {
		name        string
		isRollback  bool
		code        string
		driftedKeys []string
		retryable   bool
	}{
		{
			name:        "apply config drifted",
			isRollback:  false,
			code:        api.LocalHealthConflictConfigDrifted,
			driftedKeys: []string{"kv_cache_quant", "context_tokens"},
			retryable:   false,
		},
		{
			name:        "apply in progress",
			isRollback:  false,
			code:        api.LocalHealthConflictApplyInProgress,
			driftedKeys: nil,
			retryable:   true,
		},
		{
			name:        "rollback manual drift detected",
			isRollback:  true,
			code:        api.LocalHealthConflictManualDriftDetected,
			driftedKeys: []string{"n_parallel", "idle_ttl_sec"},
			retryable:   false,
		},
		{
			name:        "rollback in progress",
			isRollback:  true,
			code:        api.LocalHealthConflictRollbackInProgress,
			driftedKeys: []string{},
			retryable:   true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":         tc.code,
						"message":      "conflict detail",
						"request_id":   "req_409",
						"drifted_keys": tc.driftedKeys,
						"retryable":    tc.retryable,
					},
				})
			}))
			defer srv.Close()

			client := newTestLocalHealthClient(t, srv.URL, api.AuthModeCompanion, "tok")
			var err error
			if tc.isRollback {
				_, err = client.RollbackLocalHealthTuning(context.Background(), "ten_1", "comp_1", api.RollbackLocalHealthTuningRequest{
					SnapshotID:     "snap_1",
					IdempotencyKey: "idem_1",
				})
			} else {
				_, err = client.ApplyLocalHealthTuning(context.Background(), "ten_1", "comp_1", api.ApplyLocalHealthTuningRequest{
					ReportID:       "rep_1",
					FindingIDs:     []string{"f_1"},
					IdempotencyKey: "idem_1",
				})
			}
			conflict, ok := api.AsLocalHealthConflict(err)
			if !ok {
				t.Fatalf("expected *LocalHealthConflictError, got %T (%v)", err, err)
			}
			if conflict.StatusCode != http.StatusConflict || conflict.Code != tc.code || conflict.RequestID != "req_409" || conflict.Retryable != tc.retryable {
				t.Fatalf("unexpected conflict payload: %+v", conflict)
			}
			if conflict.DriftedKeys == nil {
				t.Fatalf("DriftedKeys must be non-nil empty slice, got nil")
			}
			if len(conflict.DriftedKeys) != len(tc.driftedKeys) {
				t.Fatalf("expected %d drifted keys, got %v", len(tc.driftedKeys), conflict.DriftedKeys)
			}
			if conflict.Details == nil {
				t.Fatalf("Details must be non-nil empty slice")
			}
		})
	}
}

func TestLocalHealthLegacy404And501GracefulDegradationAndNonNilSlices(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusNotImplemented} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"route not implemented"}}`))
			}))
			defer srv.Close()

			client := newTestLocalHealthClient(t, srv.URL, api.AuthModeCompanion, "tok")
			ctx := context.Background()

			overview, err := client.GetLocalHealthOverview(ctx, "ten_1", "comp_legacy")
			if err != nil {
				t.Fatalf("expected nil error on HTTP %d, got %v", status, err)
			}
			if overview.Supported {
				t.Fatalf("expected supported=false on HTTP %d", status)
			}
			if overview.ComputerID != "comp_legacy" {
				t.Fatalf("expected computer_id preserved, got %q", overview.ComputerID)
			}
			if overview.RecentReports == nil || overview.Snapshots == nil {
				t.Fatalf("expected non-nil slices on degraded overview")
			}
			raw, err := json.Marshal(overview)
			if err != nil {
				t.Fatalf("marshal degraded overview: %v", err)
			}
			if strings.Contains(string(raw), `"recent_reports":null`) || strings.Contains(string(raw), `"snapshots":null`) {
				t.Fatalf("degraded overview marshaled null arrays: %s", string(raw))
			}

			summary, err := client.GetTenantLocalHealthSummary(ctx, "ten_1")
			if err != nil || summary.Computers == nil || summary.HighestSeverity != "none" {
				t.Fatalf("unexpected degraded summary: %+v err=%v", summary, err)
			}

			runResp, err := client.RunLocalHealthCheckup(ctx, "ten_1", "comp_legacy", api.RunLocalHealthCheckupRequest{})
			if err != nil || runResp.Overview.Supported {
				t.Fatalf("expected degraded run response on HTTP %d: %+v err=%v", status, runResp, err)
			}
			if runResp.Report.Findings == nil || runResp.Report.SecondaryFindings == nil {
				t.Fatalf("expected non-nil findings slices on degraded run response")
			}
		})
	}
}

func TestLocalHealthNullSliceNormalization(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"supported": true,
			"computer_id": "comp_1",
			"online": true,
			"viewer_is_owner": true,
			"writable": true,
			"engine_kind": "llamacpp",
			"status": "advisory",
			"health_score": 80,
			"daemon_config_gen": 1,
			"latest_report": {
				"report_id": "rep_nulls",
				"computer_id": "comp_1",
				"findings": [{"finding_id": "f1", "rule_id": "R01_OOM_STEPDOWN"}],
				"secondary_findings": null
			},
			"recent_reports": null,
			"active_verification": {
				"verification_id": "ver_1",
				"deltas": null
			},
			"snapshots": [{"snapshot_id": "snap_1", "finding_ids": null, "param_diffs": null}]
		}`))
	}))
	defer srv.Close()

	client := newTestLocalHealthClient(t, srv.URL, api.AuthModeCompanion, "tok")
	overview, err := client.GetLocalHealthOverview(context.Background(), "ten_1", "comp_1")
	if err != nil {
		t.Fatalf("GetLocalHealthOverview: %v", err)
	}
	raw, err := json.Marshal(overview)
	if err != nil {
		t.Fatalf("marshal normalized overview: %v", err)
	}
	encoded := string(raw)
	for _, forbidden := range []string{
		`"recent_reports":null`,
		`"snapshots":null`,
		`"findings":null`,
		`"secondary_findings":null`,
		`"evidence_rule_ids":null`,
		`"evidence_metrics":null`,
		`"sparkline_points":null`,
		`"external_holders":null`,
		`"param_diffs":null`,
		`"manual_commands":null`,
		`"benefit_params":null`,
		`"cost_params":null`,
		`"finding_ids":null`,
		`"deltas":null`,
	} {
		if strings.Contains(encoded, forbidden) {
			t.Fatalf("normalized overview JSON contains %s: %s", forbidden, encoded)
		}
	}
}

func TestWave3C_UnsupportedErrorAndBusiness404Distinction(t *testing.T) {
	// 1. HTTP 409 LOCAL_HEALTH_UNSUPPORTED must degrade cleanly as unsupported,
	//    NOT be misclassified as a tuning conflict.
	srvUnsupported := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_HEALTH_UNSUPPORTED","message":"daemon does not support local health"}}`))
	}))
	defer srvUnsupported.Close()

	client := newTestLocalHealthClient(t, srvUnsupported.URL, api.AuthModeCompanion, "tok")
	ctx := context.Background()

	ov, err := client.GetLocalHealthOverview(ctx, "ten_1", "comp_old_daemon")
	if err != nil {
		t.Fatalf("expected 409 LOCAL_HEALTH_UNSUPPORTED overview to degrade silently, got err=%v", err)
	}
	if ov.Supported {
		t.Fatalf("expected supported=false on 409 LOCAL_HEALTH_UNSUPPORTED")
	}

	_, applyErr := client.ApplyLocalHealthTuning(ctx, "ten_1", "comp_old_daemon", api.ApplyLocalHealthTuningRequest{
		ReportID:       "rep_1",
		FindingIDs:     []string{"f1"},
		IdempotencyKey: "idem_u1",
	})
	if applyErr == nil {
		t.Fatalf("expected error from ApplyLocalHealthTuning on 409 LOCAL_HEALTH_UNSUPPORTED")
	}
	if !api.IsLocalHealthUnsupportedError(applyErr) || !api.IsLocalHealthWriteUnsupportedError(applyErr) {
		t.Fatalf("expected 409 LOCAL_HEALTH_UNSUPPORTED to match unsupported predicates, got %v", applyErr)
	}
	if _, isConflict := api.AsLocalHealthConflict(applyErr); isConflict {
		t.Fatalf("409 LOCAL_HEALTH_UNSUPPORTED must NOT be wrapped as *LocalHealthConflictError")
	}

	// 2. Business 404 LOCAL_HEALTH_NOT_FOUND on write endpoints must NOT be treated as unsupported.
	srvBiz404 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_HEALTH_NOT_FOUND","message":"report rep_missing not found"}}`))
	}))
	defer srvBiz404.Close()

	bizClient := newTestLocalHealthClient(t, srvBiz404.URL, api.AuthModeCompanion, "tok")
	_, applyNotFoundErr := bizClient.ApplyLocalHealthTuning(ctx, "ten_1", "comp_1", api.ApplyLocalHealthTuningRequest{
		ReportID:       "rep_missing",
		FindingIDs:     []string{"f1"},
		IdempotencyKey: "idem_nf1",
	})
	if applyNotFoundErr == nil {
		t.Fatalf("expected error on 404 LOCAL_HEALTH_NOT_FOUND")
	}
	if api.IsLocalHealthUnsupportedError(applyNotFoundErr) || api.IsLocalHealthWriteUnsupportedError(applyNotFoundErr) {
		t.Fatalf("404 LOCAL_HEALTH_NOT_FOUND must NEVER be classified as unsupported")
	}

	_, dismissNotFoundErr := bizClient.DismissLocalHealthFinding(ctx, "ten_1", "comp_1", api.DismissLocalHealthFindingRequest{
		ReportID: "rep_missing",
		Action:   api.LocalHealthDismissSnooze,
	})
	if dismissNotFoundErr == nil {
		t.Fatalf("DismissLocalHealthFinding must propagate 404 LOCAL_HEALTH_NOT_FOUND error instead of degrading to unsupported")
	}

	// 3. ManualCommand Kind round-trips cleanly (P2-4).
	cmd := api.LocalHealthManualCommand{
		Engine:    "lmstudio",
		LabelCode: "local_health.manual.lmstudio_reduce_context",
		Command:   "8192",
		Kind:      api.LocalHealthManualCommandKindUIInstruction,
	}
	raw, err := json.Marshal(cmd)
	if err != nil {
		t.Fatalf("marshal LocalHealthManualCommand: %v", err)
	}
	var decoded api.LocalHealthManualCommand
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal LocalHealthManualCommand: %v", err)
	}
	if decoded.Kind != api.LocalHealthManualCommandKindUIInstruction {
		t.Fatalf("expected kind=%q, got %q", api.LocalHealthManualCommandKindUIInstruction, decoded.Kind)
	}
}
