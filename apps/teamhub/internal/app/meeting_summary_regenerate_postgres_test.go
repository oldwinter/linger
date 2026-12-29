package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicequicknotes"
	teamhubapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubQuickNotesWriter struct{}

func (stubQuickNotesWriter) Write(context.Context, roomagent.ModelCallOwner, string, string, string) (voicequicknotes.Notes, error) {
	return voicequicknotes.Notes{}, nil
}

// regenBarrier coordinates deterministic concurrent handler interleavings.
// Callers must register t.Cleanup(func() { barrier.Release(); wg.Wait() })
// strictly after server and app cleanups so LIFO unblocks request goroutines
// before httptest.Server.Close runs.
type regenBarrier struct {
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func newRegenBarrier() *regenBarrier {
	return &regenBarrier{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
}

func (b *regenBarrier) EnterAndWait() {
	select {
	case <-b.entered:
	default:
		close(b.entered)
	}
	<-b.release
}

func (b *regenBarrier) WaitEntered(t *testing.T) {
	t.Helper()
	select {
	case <-b.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for concurrent request to reach Memory RPC barrier")
	}
}

func (b *regenBarrier) Release() {
	b.once.Do(func() { close(b.release) })
}

type regenPGFixture struct {
	pool         *pgxpool.Pool
	tenantID     string
	accountID    string
	ownerActorID string
	roomID       string
	captureID    string
	mw           *meetingworkspace.Service
}

func seedRegenPGFixture(t *testing.T, suffix string) regenPGFixture {
	t.Helper()
	pool := appPostgresSuite.Pool(t)
	ctx := t.Context()

	f := regenPGFixture{
		pool:         pool,
		tenantID:     "tenant_r3113_" + suffix,
		accountID:    "acct_r3113_" + suffix,
		ownerActorID: "actor_r3113_" + suffix,
		roomID:       "room_r3113_" + suffix,
		captureID:    "cap_r3113_" + suffix,
		mw:           meetingworkspace.New(meetingworkspace.Config{Pool: pool}),
	}
	voiceSessionID := "vs_r3113_" + suffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO accounts (id, email, password_hash)
		VALUES ($1, $2, 'hash')
	`, f.accountID, "alice-r3113-"+suffix+"@example.test"); err != nil {
		t.Fatalf("insert account: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, account_id, kind, display_name)
		VALUES ($1, $2, $3, 'human', 'Alice')
	`, f.ownerActorID, f.tenantID, f.accountID); err != nil {
		t.Fatalf("insert actor: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Regen Room', $3)
	`, f.roomID, f.tenantID, f.ownerActorID); err != nil {
		t.Fatalf("insert room: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)
	`, f.roomID, f.tenantID, f.ownerActorID); err != nil {
		t.Fatalf("insert room member: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, now())
	`, voiceSessionID, f.tenantID, f.roomID, f.ownerActorID, "vroom-"+suffix, "vp-"+suffix); err != nil {
		t.Fatalf("insert voice session: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_sessions (
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			quick_notes_state, quick_notes, quick_notes_memo_fused
		) VALUES (
			$1, $2, $3, $4, 'finalized', $5, 0, 0, 60000, 'ready', '{"title":"Ready Notes","sections":[]}', false
		)
	`, f.captureID, f.tenantID, f.roomID, f.ownerActorID, voiceSessionID); err != nil {
		t.Fatalf("insert capture session: %v", err)
	}
	return f
}

func (f regenPGFixture) newApp(t *testing.T, memoryURL string, logBuf *bytes.Buffer) *App {
	t.Helper()
	memClient, err := memoryclient.New(memoryURL, "test-memory-token")
	if err != nil {
		t.Fatalf("memoryclient.New: %v", err)
	}
	var logger *slog.Logger
	if logBuf != nil {
		logger = slog.New(slog.NewJSONHandler(logBuf, nil))
	} else {
		logger = slog.New(slog.DiscardHandler)
	}
	qnWriter := stubQuickNotesWriter{}
	voiceSvc := voice.New(voice.Deps{
		Pool:             f.pool,
		QuickNotes:       qnWriter,
		MeetingWorkspace: f.mw,
		Logger:           logger,
	})
	authSvc := &fakeMcpContextService{authorize: func(_ context.Context, _ string, tool string) (agentauth.Authorization, error) {
		if tool != "regenerate_meeting_summary" {
			return agentauth.Authorization{}, errors.New("unexpected tool")
		}
		return agentauth.Authorization{
			Principal: &agentcredential.Principal{
				CredentialID:             "cred_r3113",
				TenantID:                 f.tenantID,
				AgentActorID:             "agent_r3113",
				UserArtifactOwnerActorID: f.ownerActorID,
			},
			PersonalKnowledgeAgentID: "knowledge_r3113",
		}, nil
	}}
	return &App{
		pool:             f.pool,
		documents:        document.New(f.pool),
		meetingWorkspace: f.mw,
		memory:           memClient,
		voice:            voiceSvc,
		voiceQuickNotes:  qnWriter,
		agentAuth:        authSvc,
		logger:           logger,
	}
}

func (f regenPGFixture) invokeWeb(application *App, body string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(
		http.MethodPost,
		"/v0/tenants/"+f.tenantID+"/me/meetings/"+f.captureID+"/summary/regenerate",
		strings.NewReader(body),
	)
	c.Params = gin.Params{
		{Key: "tenantId", Value: f.tenantID},
		{Key: "captureSessionId", Value: f.captureID},
	}
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     f.accountID,
			HumanTenantID: f.tenantID,
			HumanActorID:  f.ownerActorID,
		},
	})
	application.regenerateMeetingSummary(c)
	return rec
}

func (f regenPGFixture) invokeAgent(application *App) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(
		http.MethodPost,
		"/api/agent/v1/meetings/regenerate",
		strings.NewReader(`{"capture_id":"`+f.captureID+`"}`),
	)
	c.Request.Header.Set("Authorization", "Bearer th_agent_r3113")
	application.regenerateAgentMeetingSummary(c)
	return rec
}

func (f regenPGFixture) readConfig(t *testing.T) (store.MeetingSummaryConfig, bool) {
	t.Helper()
	row, err := store.New(f.pool).GetMeetingSummaryConfig(t.Context(), store.GetMeetingSummaryConfigParams{
		TenantID:         f.tenantID,
		OwnerActorID:     f.ownerActorID,
		CaptureSessionID: f.captureID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.MeetingSummaryConfig{}, false
	}
	if err != nil {
		t.Fatalf("GetMeetingSummaryConfig: %v", err)
	}
	return row, true
}

func (f regenPGFixture) quickNotesState(t *testing.T) string {
	t.Helper()
	var state string
	if err := f.pool.QueryRow(t.Context(), `SELECT quick_notes_state FROM capture_sessions WHERE id=$1`, f.captureID).Scan(&state); err != nil {
		t.Fatalf("read quick_notes_state: %v", err)
	}
	return state
}

func TestRegenerateIssue3113ConcurrentFailDoesNotClobberSucceededConfig(t *testing.T) {
	t.Parallel()
	for _, seedInitial := range []bool{false, true} {
		name := "absent_S0"
		if seedInitial {
			name = "existing_S0"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := seedRegenPGFixture(t, "bug1_"+name)
			if seedInitial {
				t0 := time.Date(2026, 12, 29, 8, 0, 0, 0, time.UTC)
				prep0, err := f.mw.PrepareWebSummaryRegenerateOptions(t.Context(), f.tenantID, f.ownerActorID, f.captureID, "product_review", "standard", "cal_s0")
				if err != nil {
					t.Fatal(err)
				}
				if _, err := f.mw.ConfirmWebSummaryConfig(t.Context(), f.tenantID, f.ownerActorID, f.captureID, prep0, &t0); err != nil {
					t.Fatal(err)
				}
			}

			barrierA := newRegenBarrier()
			tB := time.Date(2026, 12, 29, 9, 0, 0, 500_000, time.UTC)
			var calls atomic.Int32
			memoryServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				calls.Add(1)
				if body["template_id"] == "decisions_actions" {
					barrierA.EnterAndWait()
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":{"code":"unavailable","message":"down"}}`))
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"capture_id":     f.captureID,
					"summary_status": "pending",
					"accepted_at":    tB.Format("2006-01-02T15:04:05.000000Z"),
				})
			}))
			t.Cleanup(memoryServer.Close)

			application := f.newApp(t, memoryServer.URL, nil)
			var wg sync.WaitGroup
			t.Cleanup(func() {
				barrierA.Release()
				wg.Wait()
			})
			var recA *httptest.ResponseRecorder
			wg.Add(1)
			go func() {
				defer wg.Done()
				recA = f.invokeWeb(application, `{"template_id":"decisions_actions","length_mode":"detailed"}`)
			}()
			barrierA.WaitEntered(t)

			// While A is blocked in Memory RPC, DB must have ZERO speculative writes from A.
			cfgMid, existedMid := f.readConfig(t)
			if !seedInitial && existedMid {
				t.Fatalf("speculative pre-write detected during blocked Request A: %+v", cfgMid)
			}
			if seedInitial && (!existedMid || cfgMid.TemplateID.String != "product_review") {
				t.Fatalf("Request A mutated existing S0 before Memory accepted: %+v", cfgMid)
			}

			// Concurrent Request B succeeds and commits one_on_one / concise.
			recB := f.invokeWeb(application, `{"template_id":"one_on_one","length_mode":"concise"}`)
			if recB.Code != http.StatusOK {
				t.Fatalf("Request B status=%d body=%s", recB.Code, recB.Body.String())
			}

			// Release Request A to receive 503.
			barrierA.Release()
			wg.Wait()
			if recA.Code != http.StatusServiceUnavailable {
				t.Fatalf("Request A status=%d want 503 body=%s", recA.Code, recA.Body.String())
			}

			// Request B's committed config MUST be 100% preserved.
			got, existed := f.readConfig(t)
			if !existed || got.TemplateID.String != "one_on_one" || got.LengthMode.String != "concise" || !got.UpdatedAt.Time.UTC().Equal(tB) {
				t.Fatalf("late-failing Request A clobbered/deleted Request B config: existed=%t got=%+v", existed, got)
			}
			if calls.Load() != 2 {
				t.Fatalf("memory calls = %d want 2", calls.Load())
			}
		})
	}
}

func TestRegenerateIssue3113NonPendingNeverMutatesDBOrTriggersQuickNotes(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		force  bool
		status string
	}{
		{"force_false_ready", false, "ready"},
		{"force_true_ready", true, "ready"},
		{"force_true_unavailable", true, "unavailable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := seedRegenPGFixture(t, "bug2_"+tc.name)
			memoryServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"capture_id":     f.captureID,
					"summary_status": tc.status,
				})
			}))
			t.Cleanup(memoryServer.Close)

			application := f.newApp(t, memoryServer.URL, nil)
			payload := `{"template_id":"product_review","length_mode":"detailed","force":false}`
			if tc.force {
				payload = `{"template_id":"product_review","length_mode":"detailed","force":true}`
			}
			rec := f.invokeWeb(application, payload)
			if rec.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			var resp httpapi.MeetingSummaryRegenerateResult
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			if string(resp.SummaryStatus) != tc.status {
				t.Fatalf("summary_status=%q want %q", resp.SummaryStatus, tc.status)
			}
			if resp.TemplateId != nil || resp.LengthMode != nil || resp.MemoFused != nil {
				t.Fatalf("non-pending response must omit unapplied template/length/memo_fused: %+v", resp)
			}
			if row, existed := f.readConfig(t); existed {
				t.Fatalf("non-pending response must write ZERO meeting_summary_configs rows, got %+v", row)
			}
			if gotState := f.quickNotesState(t); gotState != "ready" {
				t.Fatalf("non-pending response must not reset quick_notes_state, got %q", gotState)
			}
		})
	}
}

func TestRegenerateIssue3113AgentPreservesOwnerCustomConfigOnReadyAndPending(t *testing.T) {
	t.Parallel()
	f := seedRegenPGFixture(t, "bug3_agent")
	tOwner := time.Date(2026, 12, 29, 8, 30, 0, 0, time.UTC)
	prepOwner, err := f.mw.PrepareWebSummaryRegenerateOptions(t.Context(), f.tenantID, f.ownerActorID, f.captureID, "product_review", "detailed", "cal_owner")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.mw.ConfirmWebSummaryConfig(t.Context(), f.tenantID, f.ownerActorID, f.captureID, prepOwner, &tOwner); err != nil {
		t.Fatal(err)
	}

	var returnStatus atomic.Value
	returnStatus.Store("ready")
	tAgent := time.Date(2026, 12, 29, 9, 45, 0, 123_000, time.UTC)
	var sawOptionsExplicit atomic.Bool
	memoryServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if _, ok := body["options_explicit"]; ok {
			sawOptionsExplicit.Store(true)
		}
		st := returnStatus.Load().(string)
		resp := map[string]any{
			"capture_id":     f.captureID,
			"summary_status": st,
		}
		if st == "pending" {
			resp["accepted_at"] = tAgent.Format("2006-01-02T15:04:05.000000Z")
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(memoryServer.Close)

	application := f.newApp(t, memoryServer.URL, nil)

	// 1. Agent hitting ready -> zero DB mutation.
	rec := f.invokeAgent(application)
	if rec.Code != http.StatusOK {
		t.Fatalf("agent ready status=%d body=%s", rec.Code, rec.Body.String())
	}
	got, existed := f.readConfig(t)
	if !existed || got.TemplateID.String != "product_review" || got.LengthMode.String != "detailed" ||
		got.CalendarSeriesID.String != "cal_owner" || !got.UpdatedAt.Time.UTC().Equal(tOwner) ||
		!got.ManualRequestedAt.Time.UTC().Equal(tOwner) {
		t.Fatalf("agent ready mutated owner config: %+v", got)
	}

	// 2. Agent hitting pending -> advances ONLY manual_requested_at; preserves owner config + updated_at!
	returnStatus.Store("pending")
	rec = f.invokeAgent(application)
	if rec.Code != http.StatusOK {
		t.Fatalf("agent pending status=%d body=%s", rec.Code, rec.Body.String())
	}
	if sawOptionsExplicit.Load() {
		t.Fatal("agent regenerate must NOT send options_explicit to Memory")
	}
	got, _ = f.readConfig(t)
	if got.TemplateID.String != "product_review" || got.LengthMode.String != "detailed" ||
		got.CalendarSeriesID.String != "cal_owner" || !got.UpdatedAt.Time.UTC().Equal(tOwner) ||
		!got.ManualRequestedAt.Time.UTC().Equal(tAgent) {
		t.Fatalf("agent pending clobbered owner config or updated_at: %+v", got)
	}
}

func TestRegenerateOutOfOrderWebHTTPResponsesConvergeToWinner(t *testing.T) {
	t.Parallel()
	f := seedRegenPGFixture(t, "web_http_ooo")
	tA := time.Date(2026, 12, 29, 10, 0, 0, 200_000, time.UTC)
	tB := time.Date(2026, 12, 29, 10, 0, 0, 201_000, time.UTC)
	barrierA := newRegenBarrier()

	memoryServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		if body["template_id"] == "decisions_actions" {
			barrierA.EnterAndWait()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"capture_id":     f.captureID,
				"summary_status": "pending",
				"accepted_at":    tA.Format("2006-01-02T15:04:05.000000Z"),
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"capture_id":     f.captureID,
			"summary_status": "pending",
			"accepted_at":    tB.Format("2006-01-02T15:04:05.000000Z"),
		})
	}))
	t.Cleanup(memoryServer.Close)

	application := f.newApp(t, memoryServer.URL, nil)
	var wg sync.WaitGroup
	t.Cleanup(func() {
		barrierA.Release()
		wg.Wait()
	})
	var recA *httptest.ResponseRecorder
	wg.Add(1)
	go func() {
		defer wg.Done()
		recA = f.invokeWeb(application, `{"template_id":"decisions_actions","length_mode":"detailed"}`)
	}()
	barrierA.WaitEntered(t)

	// Request B finishes HTTP + confirms T_B BEFORE Request A's HTTP response even arrives!
	recB := f.invokeWeb(application, `{"template_id":"one_on_one","length_mode":"concise","force":true}`)
	if recB.Code != http.StatusOK {
		t.Fatalf("Request B status=%d body=%s", recB.Code, recB.Body.String())
	}
	if f.quickNotesState(t) != "pending" {
		t.Fatalf("expected force=true accepted request to trigger quick notes, got %q", f.quickNotesState(t))
	}

	barrierA.Release()
	wg.Wait()
	if recA.Code != http.StatusOK {
		t.Fatalf("Request A status=%d body=%s", recA.Code, recA.Body.String())
	}

	// Winner B (T_B > T_A) MUST remain persisted despite A confirming later!
	got, existed := f.readConfig(t)
	if !existed || got.TemplateID.String != "one_on_one" || got.LengthMode.String != "concise" || !got.UpdatedAt.Time.UTC().Equal(tB) {
		t.Fatalf("out-of-order HTTP responses failed to converge to winner B: %+v", got)
	}
}

func TestRegenerateMemoryPanicAndConfirmDBFailureLeaveDBCleanAndClassifyLogs(t *testing.T) {
	t.Parallel()

	t.Run("panic_in_memory_roundtrip_writes_zero_rows", func(t *testing.T) {
		t.Parallel()
		f := seedRegenPGFixture(t, "panic_mem")
		memoryServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"capture_id":"` + f.captureID + `","summary_status":"pending"}`))
		}))
		t.Cleanup(memoryServer.Close)

		// Cancel/panic during Memory client call via hijacked server closing abruptly:
		// zero rows must exist before/after.
		hijackServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", http.StatusInternalServerError)
				return
			}
			conn, _, err := hj.Hijack()
			if err == nil {
				_ = conn.Close()
			}
		}))
		t.Cleanup(hijackServer.Close)

		application := f.newApp(t, hijackServer.URL, nil)
		rec := f.invokeWeb(application, `{"template_id":"one_on_one","length_mode":"concise","force":true}`)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 on dropped Memory RPC, got %d body=%s", rec.Code, rec.Body.String())
		}
		if row, existed := f.readConfig(t); existed {
			t.Fatalf("failed Memory RPC must leave zero DB rows, got %+v", row)
		}
		if f.quickNotesState(t) != "ready" {
			t.Fatalf("failed Memory RPC must skip Quick Notes, got %q", f.quickNotesState(t))
		}

		// Real mid-RPC panic inside both Web and Agent handlers (uninitialized
		// memoryclient.Client panics inside RegenerateMeetingSummary* right after
		// read-only validation) MUST leave zero DB rows and skip Quick Notes.
		panicApp := f.newApp(t, memoryServer.URL, nil)
		panicApp.memory = &memoryclient.Client{}
		for _, tc := range []struct {
			name string
			run  func()
		}{
			{
				name: "web_handler_panic",
				run: func() {
					f.invokeWeb(panicApp, `{"template_id":"one_on_one","length_mode":"concise","force":true}`)
				},
			},
			{
				name: "agent_handler_panic",
				run: func() {
					f.invokeAgent(panicApp)
				},
			},
		} {
			var recovered any
			func() {
				defer func() { recovered = recover() }()
				tc.run()
			}()
			if recovered == nil {
				t.Fatalf("%s: expected panic to be recovered", tc.name)
			}
			if row, existed := f.readConfig(t); existed {
				t.Fatalf("%s: panic during Memory RPC must leave zero DB rows, got %+v", tc.name, row)
			}
			if f.quickNotesState(t) != "ready" {
				t.Fatalf("%s: panic during Memory RPC must skip Quick Notes, got %q", tc.name, f.quickNotesState(t))
			}
		}
	})

	t.Run("confirm_db_failure_returns_500_or_503_skips_quick_notes_and_redacts_driver_secret", func(t *testing.T) {
		t.Parallel()
		f := seedRegenPGFixture(t, "confirm_err")
		tPending := time.Date(2026, 12, 29, 11, 0, 0, 0, time.UTC)
		memoryServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"capture_id":     f.captureID,
				"summary_status": "pending",
				"accepted_at":    tPending.Format("2006-01-02T15:04:05.000000Z"),
			})
		}))
		t.Cleanup(memoryServer.Close)

		const driverSecret = "SENSITIVE_PG_SECRET_TOKEN_3113"
		installTrigger := func(sqlState string) {
			t.Helper()
			fnName := "fail_cfg_confirm_" + f.captureID
			trigName := "trg_fail_cfg_" + f.captureID
			if _, err := f.pool.Exec(t.Context(), `
				CREATE OR REPLACE FUNCTION public.`+fnName+`() RETURNS trigger AS $$
				BEGIN
					IF NEW.capture_session_id = '`+f.captureID+`' THEN
						RAISE EXCEPTION 'driver detail: `+driverSecret+`' USING ERRCODE = '`+sqlState+`';
					END IF;
					RETURN NEW;
				END;
				$$ LANGUAGE plpgsql;
				DROP TRIGGER IF EXISTS `+trigName+` ON public.meeting_summary_configs;
				CREATE TRIGGER `+trigName+`
				BEFORE INSERT OR UPDATE ON public.meeting_summary_configs
				FOR EACH ROW EXECUTE FUNCTION public.`+fnName+`();
			`); err != nil {
				t.Fatalf("install trigger: %v", err)
			}
			t.Cleanup(func() {
				_, _ = f.pool.Exec(context.Background(), `DROP TRIGGER IF EXISTS `+trigName+` ON public.meeting_summary_configs; DROP FUNCTION IF EXISTS public.`+fnName+`();`)
			})
		}

		// Case 1: Generic DB failure (P0001) -> 500 on Web & Agent, zero Quick Notes, zero DB rows!
		installTrigger("P0001")
		var logBuf bytes.Buffer
		application := f.newApp(t, memoryServer.URL, &logBuf)

		recWeb := f.invokeWeb(application, `{"template_id":"one_on_one","length_mode":"concise","force":true}`)
		if recWeb.Code != http.StatusInternalServerError {
			t.Fatalf("Web confirm P0001 status=%d want 500 body=%s", recWeb.Code, recWeb.Body.String())
		}
		if f.quickNotesState(t) != "ready" {
			t.Fatalf("confirm failure must skip Quick Notes, got %q", f.quickNotesState(t))
		}
		if row, existed := f.readConfig(t); existed {
			t.Fatalf("failed confirm must leave zero DB rows, got %+v", row)
		}

		recAgent := f.invokeAgent(application)
		if recAgent.Code != http.StatusInternalServerError {
			t.Fatalf("Agent confirm P0001 status=%d want 500 body=%s", recAgent.Code, recAgent.Body.String())
		}
		var agentErrResp struct {
			Error struct {
				Code teamhubapi.AgentApiErrorCode `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(recAgent.Body.Bytes(), &agentErrResp); err != nil || agentErrResp.Error.Code != teamhubapi.AgentApiErrorCodeInternalError {
			t.Fatalf("Agent P0001 error code mismatch: %+v err=%v", agentErrResp, err)
		}

		// Case 2: Classified DB outage (57P01) -> 503 DATABASE_UNAVAILABLE / dependency_unavailable
		// and NEVER logs raw PostgreSQL driver message text!
		installTrigger("57P01")
		logBuf.Reset()
		recWeb503 := f.invokeWeb(application, `{"template_id":"one_on_one","length_mode":"concise","force":true}`)
		if recWeb503.Code != http.StatusServiceUnavailable || !strings.Contains(recWeb503.Body.String(), "DATABASE_UNAVAILABLE") {
			t.Fatalf("Web confirm 57P01 status=%d body=%s", recWeb503.Code, recWeb503.Body.String())
		}
		recAgent503 := f.invokeAgent(application)
		if recAgent503.Code != http.StatusServiceUnavailable {
			t.Fatalf("Agent confirm 57P01 status=%d want 503 body=%s", recAgent503.Code, recAgent503.Body.String())
		}
		if err := json.Unmarshal(recAgent503.Body.Bytes(), &agentErrResp); err != nil || agentErrResp.Error.Code != teamhubapi.AgentApiErrorCodeDependencyUnavailable {
			t.Fatalf("Agent 57P01 error code mismatch: %+v err=%v", agentErrResp, err)
		}
		if strings.Contains(logBuf.String(), driverSecret) || strings.Contains(recWeb503.Body.String(), driverSecret) || strings.Contains(recAgent503.Body.String(), driverSecret) {
			t.Fatalf("classified DB outage leaked raw driver error text! logs=%s", logBuf.String())
		}
		if f.quickNotesState(t) != "ready" {
			t.Fatalf("confirm 503 must skip Quick Notes, got %q", f.quickNotesState(t))
		}
	})
}
