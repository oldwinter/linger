package api_test

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestGetLiveStudioSnapshotAndTimelapseContract(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer cl.Close()

	// 1. Live Studio Snapshot decodes all 7-state fields & handoff edges.
	snap, err := cl.GetLiveStudioSnapshot(context.Background(), srv.TenantID)
	if err != nil {
		t.Fatalf("GetLiveStudioSnapshot: %v", err)
	}
	if snap.StudioLighting != api.StudioLightingDay {
		t.Fatalf("StudioLighting = %q, want %q", snap.StudioLighting, api.StudioLightingDay)
	}
	if len(snap.Agents) < 4 {
		t.Fatalf("expected seeded studio agents, got %d", len(snap.Agents))
	}
	if len(snap.HandoffEdges) == 0 {
		t.Fatal("expected seeded handoff edges")
	}

	// 2. Timelapse defaults to redact=true (Security Red Line #2).
	tlDefault, err := cl.GetLiveStudioTimelapse(context.Background(), srv.TenantID, api.LiveStudioTimelapseOptions{})
	if err != nil {
		t.Fatalf("GetLiveStudioTimelapse(default): %v", err)
	}
	if !tlDefault.Redacted {
		t.Fatal("expected default timelapse response to be redacted=true")
	}
	if len(tlDefault.Events) == 0 {
		t.Fatal("expected seeded timelapse events")
	}
	queries := srv.SnapshotStudioTimelapseQueries()
	if len(queries) != 1 || !strings.Contains(queries[0], "redact=true") {
		t.Fatalf("expected default query with redact=true, got %v", queries)
	}

	// 3. Explicit Unredact=true sends redact=false along with RFC3339 from/to bounds.
	from := time.Date(2026, 12, 5, 23, 0, 0, 0, time.UTC)
	to := time.Date(2026, 12, 6, 6, 30, 0, 0, time.UTC)
	tlUnredacted, err := cl.GetLiveStudioTimelapse(context.Background(), srv.TenantID, api.LiveStudioTimelapseOptions{
		From:     from,
		To:       to,
		Unredact: true,
	})
	if err != nil {
		t.Fatalf("GetLiveStudioTimelapse(unredact): %v", err)
	}
	if tlUnredacted.Redacted {
		t.Fatal("expected unredacted timelapse response redacted=false")
	}
	queries = srv.SnapshotStudioTimelapseQueries()
	if len(queries) != 2 || !strings.Contains(queries[1], "redact=false") ||
		!strings.Contains(queries[1], "from=2026-12-05T23%3A00%3A00Z") ||
		!strings.Contains(queries[1], "to=2026-12-06T06%3A30%3A00Z") {
		t.Fatalf("unexpected unredacted query: %v", queries)
	}

	// 4. Zero/negative local_savings_usd is defensively stripped to nil (zero $0.00).
	zero := 0.0
	srv.ConfigureStudio(func(st *testutil.StudioServerState) {
		st.Timelapse.Summary.LocalSavingsUSD = &zero
	})
	tlZero, err := cl.GetLiveStudioTimelapse(context.Background(), srv.TenantID, api.LiveStudioTimelapseOptions{})
	if err != nil {
		t.Fatalf("GetLiveStudioTimelapse(zero savings): %v", err)
	}
	if tlZero.Summary.LocalSavingsUSD != nil {
		t.Fatalf("expected non-positive local_savings_usd to be stripped to nil, got %v", *tlZero.Summary.LocalSavingsUSD)
	}

	// 5. HTTP 404 returns sentinel ErrStudioTimelapseUnavailable for graceful pre-Wave-0 fallback.
	srv.ConfigureStudio(func(st *testutil.StudioServerState) {
		st.FailTimelapseStatus = http.StatusNotFound
	})
	_, err = cl.GetLiveStudioTimelapse(context.Background(), srv.TenantID, api.LiveStudioTimelapseOptions{})
	if !errors.Is(err, api.ErrStudioTimelapseUnavailable) {
		t.Fatalf("expected ErrStudioTimelapseUnavailable on HTTP 404, got %v", err)
	}

	// 6. Empty tenantID rejected cleanly before network I/O.
	if _, err := cl.GetLiveStudioSnapshot(context.Background(), "   "); err == nil {
		t.Fatal("expected error for blank tenantID in GetLiveStudioSnapshot")
	}
	if _, err := cl.GetLiveStudioTimelapse(context.Background(), "", api.LiveStudioTimelapseOptions{}); err == nil {
		t.Fatal("expected error for blank tenantID in GetLiveStudioTimelapse")
	}
}
