package agentruntimestate

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
)

func TestMemoryTidyCoordinatorCooldownAndConcurrency(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32

	coord := NewMemoryTidyCoordinator(func(ctx context.Context, agentMgmtID string) (MemoryTidyTriggerResult, error) {
		n := calls.Add(1)
		if n == 1 {
			close(started)
			<-release
		}
		return MemoryTidyTriggerResult{
			Status:  MemoryTidyStatusStarted,
			Message: "Memory tidy started.",
		}, nil
	}, 60*time.Second)
	coord.SetClock(func() time.Time { return now })

	target := MemoryTidyTarget{
		TenantID:          "tenant_1",
		AgentActorID:      "actor_agent_1",
		AgentManagementID: "mgmt_agent_1",
	}

	firstDone := make(chan MemoryTidyResult, 1)
	go func() {
		res, err := coord.Tidy(context.Background(), target)
		if err != nil {
			t.Errorf("first Tidy returned error: %v", err)
		}
		firstDone <- res
	}()

	<-started

	// Concurrent trigger must return already_running without invoking downstream again.
	concurrentRes, err := coord.Tidy(context.Background(), target)
	if err != nil {
		t.Fatalf("concurrent Tidy returned unexpected error: %v", err)
	}
	if concurrentRes.Status != MemoryTidyStatusAlreadyRunning {
		t.Fatalf("concurrent status = %q, want already_running", concurrentRes.Status)
	}

	close(release)
	firstRes := <-firstDone
	if firstRes.Status != MemoryTidyStatusStarted {
		t.Fatalf("first status = %q, want started", firstRes.Status)
	}

	// Immediate repeat within cooldown must return ErrMemoryTidyRateLimited.
	now = now.Add(15 * time.Second)
	rlRes, err := coord.Tidy(context.Background(), target)
	if !errors.Is(err, ErrMemoryTidyRateLimited) {
		t.Fatalf("repeat within cooldown err = %v, want ErrMemoryTidyRateLimited", err)
	}
	if rlRes.Status != MemoryTidyStatusRateLimited || rlRes.RetryAfterSeconds != 45 {
		t.Fatalf("rate limit result = %+v, want retry_after=45", rlRes)
	}

	// After cooldown expires, tidy succeeds again.
	now = now.Add(46 * time.Second)
	afterRes, err := coord.Tidy(context.Background(), target)
	if err != nil {
		t.Fatalf("Tidy after cooldown returned error: %v", err)
	}
	if afterRes.Status != MemoryTidyStatusStarted {
		t.Fatalf("after cooldown status = %q, want started", afterRes.Status)
	}
	if calls.Load() != 2 {
		t.Fatalf("downstream calls = %d, want 2", calls.Load())
	}
}

func TestHTTPMemoryTidyTrigger(t *testing.T) {
	t.Parallel()

	var authHeader string
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"already_running","message":"consolidation already active"}`))
	}))
	defer srv.Close()

	trigger := NewHTTPMemoryTidyTrigger(srv.URL, "secret-token", srv.Client())
	res, err := trigger(context.Background(), "agent_mgmt_42")
	if err != nil {
		t.Fatalf("HTTPMemoryTidyTrigger err: %v", err)
	}
	if authHeader != "Bearer secret-token" {
		t.Fatalf("Authorization = %q, want Bearer secret-token", authHeader)
	}
	if gotPath != "/v1/agents/agent_mgmt_42/memory:tidy" {
		t.Fatalf("path = %q, want /v1/agents/agent_mgmt_42/memory:tidy", gotPath)
	}
	if res.Status != MemoryTidyStatusAlreadyRunning {
		t.Fatalf("status = %q, want already_running", res.Status)
	}
}

type stubMemoryTidyDB struct {
	queryRowFn func(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s stubMemoryTidyDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, nil
}

func (s stubMemoryTidyDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, nil
}

func (s stubMemoryTidyDB) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return s.queryRowFn(ctx, sql, args...)
}

type stubMemoryTidyRow struct {
	scanFn func(dest ...any) error
}

func (r stubMemoryTidyRow) Scan(dest ...any) error {
	return r.scanFn(dest...)
}

func TestResolveMemoryTidyTargetIsolationMatrix(t *testing.T) {
	t.Parallel()

	makeService := func(
		members map[string]bool,
		externalLinkActive bool,
		targetStatus, targetType, targetSponsor string,
	) *Service {
		return &Service{
			memoryTidyDB: stubMemoryTidyDB{
				queryRowFn: func(_ context.Context, sql string, args ...any) pgx.Row {
					switch {
					case strings.Contains(sql, "IsActiveRoomMember"):
						actorID, _ := args[2].(string)
						return stubMemoryTidyRow{scanFn: func(dest ...any) error {
							*(dest[0].(*bool)) = members[actorID]
							return nil
						}}
					case strings.Contains(sql, "FindActiveNonOwnerExternalLinkForContext"):
						if !externalLinkActive {
							return stubMemoryTidyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
						}
						return stubMemoryTidyRow{scanFn: func(dest ...any) error {
							*(dest[0].(*string)) = "ext_link_1"
							*(dest[1].(*string)) = "slack"
							*(dest[2].(*string)) = "External Guest"
							return nil
						}}
					case strings.Contains(sql, "GetAgentRegistrationByActor"):
						actorID, _ := args[0].(string)
						return stubMemoryTidyRow{scanFn: func(dest ...any) error {
							*(dest[0].(*string)) = actorID
							*(dest[1].(*string)) = "tenant_1"
							*(dest[2].(*pgtype.Text)) = pgtype.Text{String: "mgmt_" + actorID, Valid: true}
							*(dest[3].(*string)) = targetStatus
							*(dest[13].(*string)) = targetSponsor
							*(dest[15].(*string)) = targetType
							return nil
						}}
					default:
						return stubMemoryTidyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
					}
				},
			},
		}
	}

	// Self-tidy always succeeds for active caller without requiring Sponsor Room membership.
	selfSvc := makeService(map[string]bool{}, false, "active", "general", "actor_alice")
	selfTarget, err := selfSvc.ResolveMemoryTidyTarget(t.Context(), "tenant_1", "actor_caller", "actor_alice", "", "")
	if err != nil || selfTarget.AgentActorID != "actor_caller" || selfTarget.AgentManagementID != "mgmt_actor_caller" {
		t.Fatalf("self tidy = (%+v, %v), want active self target", selfTarget, err)
	}

	// Legitimate cross-Agent tidy (both caller and Sponsor are active Room members, clean Room,
	// target is an active general specialist owned by Sponsor).
	okSvc := makeService(map[string]bool{"actor_caller": true, "actor_alice": true}, false, "active", "general", "actor_alice")
	okTarget, err := okSvc.ResolveMemoryTidyTarget(t.Context(), "tenant_1", "actor_caller", "actor_alice", "room_shared", "actor_spec")
	if err != nil || okTarget.AgentActorID != "actor_spec" {
		t.Fatalf("authorized cross-agent tidy = (%+v, %v), want actor_spec", okTarget, err)
	}

	// Unauthorized cross-Agent cases must all fail closed with ErrMemoryForbidden (#1297).
	forbiddenCases := []struct {
		name         string
		sponsor      string
		roomID       string
		members      map[string]bool
		externalLink bool
		targetStatus string
		targetType   string
		targetOwner  string
	}{
		{
			name:         "missing room context",
			sponsor:      "actor_alice",
			roomID:       "",
			members:      map[string]bool{"actor_caller": true, "actor_alice": true},
			targetStatus: "active",
			targetType:   "general",
			targetOwner:  "actor_alice",
		},
		{
			name:         "missing sponsor actor",
			sponsor:      "",
			roomID:       "room_1",
			members:      map[string]bool{"actor_caller": true, "actor_alice": true},
			targetStatus: "active",
			targetType:   "general",
			targetOwner:  "actor_alice",
		},
		{
			name:         "caller not in room",
			sponsor:      "actor_alice",
			roomID:       "room_1",
			members:      map[string]bool{"actor_alice": true},
			targetStatus: "active",
			targetType:   "general",
			targetOwner:  "actor_alice",
		},
		{
			name:         "sponsor not in room (PoC 2E/2F)",
			sponsor:      "actor_alice",
			roomID:       "room_no_sponsor",
			members:      map[string]bool{"actor_caller": true},
			targetStatus: "active",
			targetType:   "general",
			targetOwner:  "actor_alice",
		},
		{
			name:         "active external non-owner link in room",
			sponsor:      "actor_alice",
			roomID:       "room_ext",
			members:      map[string]bool{"actor_caller": true, "actor_alice": true},
			externalLink: true,
			targetStatus: "active",
			targetType:   "general",
			targetOwner:  "actor_alice",
		},
		{
			name:         "cross-human target owned by admin",
			sponsor:      "actor_bob",
			roomID:       "room_shared",
			members:      map[string]bool{"actor_caller": true, "actor_bob": true, "actor_admin": true},
			targetStatus: "active",
			targetType:   "general",
			targetOwner:  "actor_admin",
		},
		{
			name:         "target is anotherme",
			sponsor:      "actor_alice",
			roomID:       "room_shared",
			members:      map[string]bool{"actor_caller": true, "actor_alice": true},
			targetStatus: "active",
			targetType:   "anotherme",
			targetOwner:  "actor_alice",
		},
		{
			name:         "target is inactive",
			sponsor:      "actor_alice",
			roomID:       "room_shared",
			members:      map[string]bool{"actor_caller": true, "actor_alice": true},
			targetStatus: "archived",
			targetType:   "general",
			targetOwner:  "actor_alice",
		},
	}
	for _, tc := range forbiddenCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			svc := makeService(tc.members, tc.externalLink, tc.targetStatus, tc.targetType, tc.targetOwner)
			if _, err := svc.ResolveMemoryTidyTarget(t.Context(), "tenant_1", "actor_caller", tc.sponsor, tc.roomID, "actor_spec"); !errors.Is(err, ErrMemoryForbidden) {
				t.Fatalf("%s: err=%v want ErrMemoryForbidden", tc.name, err)
			}
		})
	}
}
