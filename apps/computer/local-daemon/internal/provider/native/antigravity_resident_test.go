package native

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityResidentReusesAcrossTurnsWithMCPFront(t *testing.T) {
	upstream1, calls1 := agyMCPServer(t)
	upstream2, calls2 := agyMCPServer(t)
	h := newAgyResidentHarness(t, "turn", map[string]string{agyFakeMCPCallEnv: "1"})

	// Turn 1: cold spawn with upstream1.
	run1, err := h.runtime().Start(t.Context(), "turn one", RunSpec{
		Dir:               h.dir,
		ExposeTurnStarted: true,
		MCPServers:        agyMCPConfig(map[string]string{"teamhub": upstream1.URL}),
	})
	if err != nil {
		t.Fatal(err)
	}
	events1, out1 := drainAgy(t, run1)
	if out1.Status != statusCompleted || out1.SessionID != "fake-session" || out1.ExitConfirmed {
		t.Fatalf("turn1=%+v", out1)
	}
	if events1[0].ProcessReused == nil || *events1[0].ProcessReused {
		t.Fatalf("turn1 expected ProcessReused=false: %+v", events1[0])
	}
	if got := calls1(); len(got) != 1 || got[0]["prompt"] != "turn one" {
		t.Fatalf("upstream1 calls=%+v", got)
	}

	// While parked, the resident front must answer 503 and never touch upstream1.
	proc, retiring, ok := residentEntryOf(antigravityResidents, h.profile.ContextKey)
	if !ok || retiring || proc.front == nil {
		t.Fatalf("parked proc=%v retiring=%v ok=%v", proc, retiring, ok)
	}
	resp, err := http.Post(proc.front.URL("teamhub"), "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("parked front status=%d, want 503", resp.StatusCode)
	}
	if len(calls1()) != 1 {
		t.Fatal("parked front forwarded a request to upstream1")
	}

	// Turn 2: same MCP server name with new upstream2 URL reuses same PID.
	counters2 := &ReadinessCounters{}
	run2, err := h.runtime().Start(t.Context(), "turn two", RunSpec{
		Dir:               h.dir,
		ResumeID:          out1.SessionID,
		ExposeTurnStarted: true,
		MCPServers:        agyMCPConfig(map[string]string{"teamhub": upstream2.URL}),
		Readiness:         counters2,
	})
	if err != nil {
		t.Fatal(err)
	}
	events2, out2 := drainAgy(t, run2)
	if out2.Status != statusCompleted || out2.SessionID != out1.SessionID || out2.ExitConfirmed {
		t.Fatalf("turn2=%+v", out2)
	}
	if counters2.spawns != 0 {
		t.Fatalf("turn2 spawns=%d, want 0", counters2.spawns)
	}
	if events2[0].ProcessReused == nil || !*events2[0].ProcessReused {
		t.Fatalf("turn2 expected ProcessReused=true: %+v", events2[0])
	}
	if pids := h.pids(); len(pids) != 1 {
		t.Fatalf("pids=%v, want 1 reused PID", pids)
	}
	reqs := h.requests()
	if len(reqs["initialize"]) != 1 || len(reqs["session/new"]) != 1 || len(reqs["session/resume"]) != 0 || len(reqs["session/prompt"]) != 2 {
		t.Fatalf("unexpected requests: %v", reqs)
	}
	if len(calls1()) != 1 {
		t.Fatalf("upstream1 received calls during turn 2: %+v", calls1())
	}
	if got := calls2(); len(got) != 1 || got[0]["prompt"] != "turn two" {
		t.Fatalf("upstream2 calls=%+v", got)
	}
}

func TestAntigravityResidentRecyclesOnMCPAddAndRemove(t *testing.T) {
	withResidentCap(t, antigravityResidents, 16)
	t.Run("add", func(t *testing.T) {
		t.Parallel()
		u1, calls1 := agyMCPServer(t)
		u2, calls2 := agyMCPServer(t)
		h := newAgyResidentHarness(t, "turn", map[string]string{agyFakeMCPCallEnv: "1"})

		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir: h.dir, MCPServers: agyMCPConfig(map[string]string{"teamhub": u1.URL}),
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)
		proc1, _, ok := residentEntryOf(antigravityResidents, h.profile.ContextKey)
		if !ok {
			t.Fatal("turn1 did not park")
		}

		counters := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID,
			MCPServers: agyMCPConfig(map[string]string{"teamhub": u1.URL, "browser": u2.URL}),
			Readiness:  counters,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out2 := drainAgy(t, r2)
		if out2.Status != statusCompleted {
			t.Fatalf("turn2=%+v", out2)
		}
		if counters.spawns != 1 || counters.recycles["incompatible:mcp"] != 1 {
			t.Fatalf("counters=%+v, want spawn=1 incompatible:mcp=1", counters)
		}
		if proc1.alive() {
			t.Fatal("old PID stayed alive after MCP add recycle")
		}
		if pids := h.pids(); len(pids) != 2 || pids[0] == pids[1] {
			t.Fatalf("pids=%v, want 2 distinct PIDs", pids)
		}
		if len(calls1()) != 2 || len(calls2()) != 1 {
			t.Fatalf("calls1=%d calls2=%d", len(calls1()), len(calls2()))
		}
	})

	t.Run("remove", func(t *testing.T) {
		t.Parallel()
		u1, calls1 := agyMCPServer(t)
		u2, calls2 := agyMCPServer(t)
		h := newAgyResidentHarness(t, "turn", map[string]string{agyFakeMCPCallEnv: "1"})

		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir: h.dir, MCPServers: agyMCPConfig(map[string]string{"teamhub": u1.URL, "browser": u2.URL}),
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)
		proc1, _, ok := residentEntryOf(antigravityResidents, h.profile.ContextKey)
		if !ok {
			t.Fatal("turn1 did not park")
		}

		counters := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID,
			MCPServers: agyMCPConfig(map[string]string{"teamhub": u1.URL}),
			Readiness:  counters,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out2 := drainAgy(t, r2)
		if out2.Status != statusCompleted {
			t.Fatalf("turn2=%+v", out2)
		}
		if counters.spawns != 1 || counters.recycles["incompatible:mcp"] != 1 {
			t.Fatalf("counters=%+v, want spawn=1 incompatible:mcp=1", counters)
		}
		if proc1.alive() {
			t.Fatal("old PID stayed alive after MCP remove recycle")
		}
		if pids := h.pids(); len(pids) != 2 || pids[0] == pids[1] {
			t.Fatalf("pids=%v, want 2 distinct PIDs", pids)
		}
		if len(calls1()) != 2 || len(calls2()) != 1 {
			t.Fatalf("removed MCP server must not be called on turn 2: calls1=%d calls2=%d", len(calls1()), len(calls2()))
		}
	})
}

func TestAntigravityResidentHotUpdatesSystemPrompt(t *testing.T) {
	u1, calls1 := agyMCPServer(t)
	u2, calls2 := agyMCPServer(t)
	h := newAgyResidentHarness(t, "turn", map[string]string{agyFakeMCPCallEnv: "1"})

	r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
		Dir: h.dir, SystemPrompt: "Be brief.",
		MCPServers: agyMCPConfig(map[string]string{"teamhub": u1.URL}),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, out1 := drainAgy(t, r1)
	if out1.Status != statusCompleted {
		t.Fatalf("turn1=%+v", out1)
	}

	// Non-empty -> new non-empty.
	c2 := &ReadinessCounters{}
	r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
		Dir: h.dir, ResumeID: out1.SessionID, SystemPrompt: "Be thorough.",
		MCPServers: agyMCPConfig(map[string]string{"teamhub": u2.URL}),
		Readiness:  c2,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted || c2.spawns != 0 {
		t.Fatalf("turn2=%+v spawns=%d", out2, c2.spawns)
	}

	// Non-empty -> empty.
	c3 := &ReadinessCounters{}
	r3, err := h.runtime().Start(t.Context(), "t3", RunSpec{
		Dir: h.dir, ResumeID: out1.SessionID, SystemPrompt: "",
		MCPServers: agyMCPConfig(map[string]string{"teamhub": u2.URL}),
		Readiness:  c3,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, out3 := drainAgy(t, r3); out3.Status != statusCompleted || c3.spawns != 0 {
		t.Fatalf("turn3=%+v spawns=%d", out3, c3.spawns)
	}

	if pids := h.pids(); len(pids) != 1 {
		t.Fatalf("pids=%v, want 1 reused PID across prompt updates", pids)
	}
	resumes := h.requests()["session/resume"]
	if len(resumes) != 2 {
		t.Fatalf("session/resume count=%d, want 2", len(resumes))
	}
	for i, wantPrompt := range []string{"Be thorough.\n\n" + antigravityWriteGuide, antigravityWriteGuide} {
		params := resumes[i]["params"].(map[string]any)
		servers, _ := json.Marshal(params["mcpServers"])
		if string(servers) != "[]" {
			t.Fatalf("resume[%d] mcpServers=%s, want []", i, servers)
		}
		gotPrompt := params["_meta"].(map[string]any)["antigravity"].(map[string]any)["systemPrompt"].(map[string]any)["append"]
		if gotPrompt != wantPrompt {
			t.Fatalf("resume[%d] append=%q, want %q", i, gotPrompt, wantPrompt)
		}
	}
	if len(calls1()) != 1 || len(calls2()) != 2 {
		t.Fatalf("calls1=%d calls2=%d, want 1 and 2", len(calls1()), len(calls2()))
	}
}

func TestAntigravityResidentHotUpdatesModelAndEffortAndRevertsToDefault(t *testing.T) {
	withResidentCap(t, antigravityResidents, 16)
	t.Run("hot_update_and_revert", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "turn", nil)
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)

		// Override model and effort on Turn 2.
		c2 := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, Model: "gemini-flash", Effort: "medium", Readiness: c2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted || c2.spawns != 0 {
			t.Fatalf("turn2=%+v spawns=%d", out2, c2.spawns)
		}

		// Same model and effort on Turn 3 sends no extra config calls.
		r3, err := h.runtime().Start(t.Context(), "t3", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, Model: "gemini-flash", Effort: "medium",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out3 := drainAgy(t, r3); out3.Status != statusCompleted {
			t.Fatalf("turn3=%+v", out3)
		}

		// Revert back to default model and empty effort on Turn 4.
		c4 := &ReadinessCounters{}
		r4, err := h.runtime().Start(t.Context(), "t4", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, Model: antigravityDefaultModel, Effort: "", Readiness: c4,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out4 := drainAgy(t, r4); out4.Status != statusCompleted || c4.spawns != 0 {
			t.Fatalf("turn4=%+v spawns=%d", out4, c4.spawns)
		}

		if pids := h.pids(); len(pids) != 1 {
			t.Fatalf("pids=%v, want 1 reused PID", pids)
		}
		var options []string
		for _, frame := range h.requests()["session/set_config_option"] {
			params := frame["params"].(map[string]any)
			options = append(options, params["configId"].(string)+"="+params["value"].(string))
		}
		want := []string{"model=gemini-flash", "thought_level=medium", "model=gemini-pro", "thought_level=low"}
		if !reflect.DeepEqual(options, want) {
			t.Fatalf("options=%v, want %v", options, want)
		}
	})

	t.Run("recycles_when_server_omits_defaults", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "turn", map[string]string{agyFakeNoDefaultsEnv: "1"})
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir: h.dir, Model: "gemini-flash", Effort: "medium",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)
		c2 := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, Model: antigravityDefaultModel, Effort: "", Readiness: c2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted {
			t.Fatalf("turn2=%+v", out2)
		}
		if c2.spawns != 1 || c2.recycles["incompatible:model+thinking"] != 1 {
			t.Fatalf("counters=%+v, want spawn=1 incompatible:model+thinking=1", c2)
		}
		if pids := h.pids(); len(pids) != 2 {
			t.Fatalf("pids=%v, want 2", pids)
		}
	})
}

func TestAntigravityResidentCrossModelEffortAndEffortlessModelSwitch(t *testing.T) {
	withResidentCap(t, antigravityResidents, 16)
	t.Run("cross_model_clear_effort_recycles", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "turn", nil)
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir: h.dir, Model: "gemini-pro", Effort: "high",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)

		c2 := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, Model: "gemini-flash", Effort: "", Readiness: c2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted {
			t.Fatalf("turn2=%+v", out2)
		}
		if c2.spawns != 1 || c2.recycles["incompatible:thinking"] != 1 {
			t.Fatalf("counters=%+v, want spawn=1 incompatible:thinking=1", c2)
		}
		if pids := h.pids(); len(pids) != 2 || pids[0] == pids[1] {
			t.Fatalf("pids=%v, want 2 distinct PIDs", pids)
		}
		for _, frame := range h.requests()["session/set_config_option"] {
			params := frame["params"].(map[string]any)
			if params["configId"] == "thought_level" && params["value"] == "low" {
				t.Fatalf("must not apply gemini-pro default thought_level=low to gemini-flash: %v", params)
			}
		}
	})

	t.Run("non_default_model_clear_effort_recycles", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "turn", nil)
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir: h.dir, Model: "gemini-flash", Effort: "medium",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)

		c2 := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, Model: "gemini-flash", Effort: "", Readiness: c2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted {
			t.Fatalf("turn2=%+v", out2)
		}
		if c2.spawns != 1 || c2.recycles["incompatible:thinking"] != 1 {
			t.Fatalf("counters=%+v, want spawn=1 incompatible:thinking=1", c2)
		}
		if pids := h.pids(); len(pids) != 2 || pids[0] == pids[1] {
			t.Fatalf("pids=%v, want 2 distinct PIDs", pids)
		}
	})

	t.Run("effortless_model_switch_does_not_skip_next_effort", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "turn", nil)
		// Turn 1 selects gemini-flash without an effort override; fake returns
		// empty configOptions on set_config_option("model", "gemini-flash").
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir: h.dir, Model: "gemini-flash", Effort: "",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)

		// Turn 2 keeps gemini-flash and requests Effort="low" (matching the
		// initial gemini-pro default); it must still send set_config_option.
		c2 := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, Model: "gemini-flash", Effort: "low", Readiness: c2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted || c2.spawns != 0 {
			t.Fatalf("turn2=%+v spawns=%d", out2, c2.spawns)
		}
		if pids := h.pids(); len(pids) != 1 {
			t.Fatalf("pids=%v, want 1 reused PID", pids)
		}
		var options []string
		for _, frame := range h.requests()["session/set_config_option"] {
			params := frame["params"].(map[string]any)
			options = append(options, params["configId"].(string)+"="+params["value"].(string))
		}
		want := []string{"model=gemini-flash", "thought_level=low"}
		if !reflect.DeepEqual(options, want) {
			t.Fatalf("options=%v, want %v", options, want)
		}
	})
}

func TestAntigravityResidentHotUpdateSystemPromptEdgeCases(t *testing.T) {
	withResidentCap(t, antigravityResidents, 16)
	t.Run("reapplies_model_and_effort_after_resume_reset", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "turn", nil)
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir: h.dir, Model: "gemini-flash", Effort: "medium", SystemPrompt: "v1",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)

		// Turn 2 changes SystemPrompt while keeping gemini-flash/medium; fake's
		// session/resume returns default configOptions (gemini-pro/low), so the
		// turn must re-apply model=gemini-flash and thought_level=medium.
		c2 := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, Model: "gemini-flash", Effort: "medium", SystemPrompt: "v2", Readiness: c2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted || c2.spawns != 0 {
			t.Fatalf("turn2=%+v spawns=%d", out2, c2.spawns)
		}
		if pids := h.pids(); len(pids) != 1 {
			t.Fatalf("pids=%v, want 1 reused PID", pids)
		}
		var options []string
		for _, frame := range h.requests()["session/set_config_option"] {
			params := frame["params"].(map[string]any)
			options = append(options, params["configId"].(string)+"="+params["value"].(string))
		}
		want := []string{"model=gemini-flash", "thought_level=medium", "model=gemini-flash", "thought_level=medium"}
		if !reflect.DeepEqual(options, want) {
			t.Fatalf("options=%v, want %v", options, want)
		}
	})

	t.Run("resume_error_self_heals_with_fresh_session", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "resume-error", nil)
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir: h.dir, SystemPrompt: "v1",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)
		if out1.Status != statusCompleted || out1.ExitConfirmed {
			t.Fatalf("turn1=%+v", out1)
		}

		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir: h.dir, ResumeID: out1.SessionID, SystemPrompt: "v2", ExposeTurnStarted: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		ev2, out2 := drainAgy(t, r2)
		if out2.Status != statusCompleted || out2.SessionID == "" || out2.SessionID == out1.SessionID || out2.FailureCode != "" {
			t.Fatalf("turn2=%+v, want completed self-healed session distinct from %q", out2, out1.SessionID)
		}
		var starts2 []Event
		for _, ev := range ev2 {
			if ev.Kind == EventStatus && ev.TurnID != "" {
				starts2 = append(starts2, ev)
			}
		}
		if len(starts2) != 1 || starts2[0].SessionID != out2.SessionID {
			t.Fatalf("starts2=%+v, want single run.started carrying replacement session %q", starts2, out2.SessionID)
		}
		if got := len(h.requests()["session/new"]); got != 2 {
			t.Fatalf("session/new count=%d, want 2 (initial + stale-resume fallback)", got)
		}
	})

	t.Run("resume_fallback_to_load_preserves_session_id", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "resume-fallback-load", nil)
		run, err := h.runtime().Start(t.Context(), "after restart", RunSpec{
			Dir: h.dir, ResumeID: "persisted-session", ResumeRequired: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusCompleted || out.SessionID != "persisted-session" {
			t.Fatalf("out=%+v, want completed on persisted-session via session/load fallback", out)
		}
		reqs := h.requests()
		if len(reqs["session/resume"]) != 1 || len(reqs["session/load"]) != 1 || len(reqs["session/new"]) != 0 {
			t.Fatalf("requests=%v, want 1 session/resume, 1 session/load, 0 session/new", reqs)
		}
	})

	t.Run("resume_and_load_missing_creates_new_session_and_continues", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "resume-and-load-missing", nil)
		r1, err := h.runtime().Start(t.Context(), "turn1", RunSpec{
			Dir: h.dir, ResumeID: "dead-session-after-restart", ResumeRequired: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)
		if out1.Status != statusCompleted || out1.SessionID != "fake-session" {
			t.Fatalf("turn1=%+v, want completed with replacement session fake-session", out1)
		}
		reqs := h.requests()
		if len(reqs["session/resume"]) != 1 || len(reqs["session/load"]) != 1 || len(reqs["session/new"]) != 1 {
			t.Fatalf("requests=%v, want 1 resume, 1 load, 1 new", reqs)
		}
		// Subsequent turns reuse the newly created parked session cleanly.
		for _, text := range []string{"turn2", "turn3"} {
			rNext, err := h.runtime().Start(t.Context(), text, RunSpec{
				Dir: h.dir, ResumeID: out1.SessionID, ResumeRequired: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			_, outNext := drainAgy(t, rNext)
			if outNext.Status != statusCompleted || outNext.SessionID != out1.SessionID {
				t.Fatalf("%s=%+v, want completed on %q", text, outNext, out1.SessionID)
			}
		}
	})

	t.Run("resume_auth_and_permission_errors_never_swallowed_or_parked", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			mode     string
			wantCode string
		}{
			{mode: "resume-auth-error", wantCode: "authentication_required"},
			{mode: "resume-permission-error", wantCode: ""},
			{mode: "resume-structured-403", wantCode: "authentication_required"},
		} {
			t.Run(tc.mode, func(t *testing.T) {
				h := newAgyResidentHarness(t, tc.mode, nil)
				run, err := h.runtime().Start(t.Context(), "hi", RunSpec{Dir: h.dir, ResumeID: "kept-session", ResumeRequired: true})
				if err != nil {
					t.Fatal(err)
				}
				_, out := drainAgy(t, run)
				if out.Status != statusFailed || out.FailureCode != tc.wantCode || !out.ExitConfirmed {
					t.Fatalf("out=%+v, want failed code=%q ExitConfirmed=true", out, tc.wantCode)
				}
				if strings.Contains(out.PublicDetail, "ACP error") || strings.Contains(out.PublicDetail, "-32603") {
					t.Fatalf("PublicDetail leaked raw ACP error: %q", out.PublicDetail)
				}
				if got := len(h.requests()["session/new"]); got != 0 {
					t.Fatalf("session/new count=%d, want 0 for non-recoverable error", got)
				}
				if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
					t.Fatal("failed turn must not park")
				}
			})
		}
	})
}

func TestAntigravityResidentRecyclesOnMCPHeadersAndStdioTransition(t *testing.T) {
	withResidentCap(t, antigravityResidents, 16)
	t.Run("headers_changed", func(t *testing.T) {
		t.Parallel()
		u1, _ := agyMCPServer(t)
		h := newAgyResidentHarness(t, "turn", map[string]string{agyFakeMCPCallEnv: "1"})
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir:        h.dir,
			MCPServers: json.RawMessage(`{"mcpServers":{"teamhub":{"type":"http","url":"` + u1.URL + `","headers":{"Authorization":"Bearer a"}}}}`),
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)

		c2 := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir:        h.dir,
			ResumeID:   out1.SessionID,
			MCPServers: json.RawMessage(`{"mcpServers":{"teamhub":{"type":"http","url":"` + u1.URL + `","headers":{"Authorization":"Bearer b"}}}}`),
			Readiness:  c2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted {
			t.Fatalf("turn2=%+v", out2)
		}
		if c2.spawns != 1 || c2.recycles["incompatible:mcp"] != 1 {
			t.Fatalf("counters=%+v, want spawn=1 incompatible:mcp=1", c2)
		}
		if pids := h.pids(); len(pids) != 2 || pids[0] == pids[1] {
			t.Fatalf("pids=%v, want 2 distinct PIDs", pids)
		}
	})

	t.Run("http_to_stdio", func(t *testing.T) {
		t.Parallel()
		u1, _ := agyMCPServer(t)
		h := newAgyResidentHarness(t, "turn", nil)
		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{
			Dir:        h.dir,
			MCPServers: agyMCPConfig(map[string]string{"teamhub": u1.URL}),
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)

		c2 := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
			Dir:        h.dir,
			ResumeID:   out1.SessionID,
			MCPServers: json.RawMessage(`{"mcpServers":{"local":{"command":"/bin/tool","args":["--stdio"]}}}`),
			Readiness:  c2,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out2 := drainAgy(t, r2)
		if out2.Status != statusCompleted || !out2.ExitConfirmed {
			t.Fatalf("turn2=%+v, want completed with ExitConfirmed=true", out2)
		}
		if c2.spawns != 1 || c2.recycles["incompatible:mcp"] != 1 {
			t.Fatalf("counters=%+v, want spawn=1 incompatible:mcp=1", c2)
		}
		if pids := h.pids(); len(pids) != 2 || pids[0] == pids[1] {
			t.Fatalf("pids=%v, want 2 distinct PIDs", pids)
		}
		if ContextHasParkedResident(h.profile.ContextKey) {
			t.Fatal("stdio turn must not park")
		}
	})
}

func TestAntigravityResidentBlankPrestartRecyclesPostTurnResident(t *testing.T) {
	h := newAgyResidentHarness(t, "turn", nil)
	r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, out1 := drainAgy(t, r1); out1.Status != statusCompleted || out1.ExitConfirmed {
		t.Fatalf("turn1=%+v", out1)
	}

	c := &ReadinessCounters{}
	pre, err := h.runtime().Start(t.Context(), "", RunSpec{
		Dir: h.dir, PrepareOnly: true, ResumeID: "", Readiness: c,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, preOut := drainAgy(t, pre)
	if preOut.Status != statusCompleted || !preOut.Parked || !holdsPrestart() {
		t.Fatalf("prestart=%+v holdsPrestart=%v, want fresh parked prestart", preOut, holdsPrestart())
	}
	if c.spawns != 1 || c.recycles["incompatible:session"] != 1 {
		t.Fatalf("counters=%+v, want spawn=1 incompatible:session=1", c)
	}
	if pids := h.pids(); len(pids) != 2 || pids[0] == pids[1] {
		t.Fatalf("pids=%v, want 2 distinct PIDs", pids)
	}
}

func TestAntigravityResidentSafetyBoundariesNeverPark(t *testing.T) {
	withResidentCap(t, antigravityResidents, 16)
	t.Run("cancel", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "hang", nil)
		ctx, cancel := context.WithCancel(t.Context())
		run, err := h.runtime().Start(ctx, "hang", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
		if err != nil {
			t.Fatal(err)
		}
		<-run.Events
		cancel()
		_, out := drainAgy(t, run)
		if out.Status != statusAborted || !out.ExitConfirmed {
			t.Fatalf("out=%+v", out)
		}
		if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
			t.Fatal("cancelled turn parked")
		}
	})

	t.Run("timeout", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "hang", nil)
		run, err := h.runtime().Start(t.Context(), "hang", RunSpec{Dir: h.dir, Budget: 120 * time.Millisecond})
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusTimeout || !out.ExitConfirmed {
			t.Fatalf("out=%+v", out)
		}
		if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
			t.Fatal("timed out turn parked")
		}
	})

	t.Run("prompt_error", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "prompt-error", nil)
		run, err := h.runtime().Start(t.Context(), "fail", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusFailed || !out.ExitConfirmed {
			t.Fatalf("out=%+v", out)
		}
		if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
			t.Fatal("failed prompt turn parked")
		}
	})

	t.Run("model_not_offered", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "turn", nil)
		run, err := h.runtime().Start(t.Context(), "hi", RunSpec{Dir: h.dir, Model: "unknown-model"})
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusFailed || out.FailureCode != "model_not_offered" || !out.ExitConfirmed {
			t.Fatalf("out=%+v", out)
		}
		if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
			t.Fatal("model_not_offered turn parked")
		}
	})

	t.Run("session_not_found_fallback_failure_does_not_park", func(t *testing.T) {
		t.Parallel()
		h := newAgyResidentHarness(t, "load-and-new-error", nil)
		run, err := h.runtime().Start(t.Context(), "hi", RunSpec{Dir: h.dir, ResumeID: "missing-session"})
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusFailed || !out.ExitConfirmed {
			t.Fatalf("out=%+v, want failed with ExitConfirmed", out)
		}
		if strings.Contains(out.PublicDetail, "ACP error") || strings.Contains(out.PublicDetail, "-32603") {
			t.Fatalf("PublicDetail leaked raw ACP error: %q", out.PublicDetail)
		}
		if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
			t.Fatal("failed session/new fallback turn parked")
		}
	})

	t.Run("background", func(t *testing.T) {
		shortenForTest(t, &antigravityQuietWindow, 80*time.Millisecond)
		h := newAgyResidentHarness(t, "background", nil)
		run, err := h.runtime().Start(t.Context(), "bg", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusCompleted || !out.ExitConfirmed {
			t.Fatalf("out=%+v, want completed with ExitConfirmed=true", out)
		}
		if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
			t.Fatal("background continuation turn parked")
		}
	})
}

func TestAntigravityResidentUnconfirmedExitHoldsEntryAndBlocksNextSpawn(t *testing.T) {
	h := newAgyResidentHarness(t, "turn", nil)
	r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, out := drainAgy(t, r1); out.Status != statusCompleted || out.ExitConfirmed {
		t.Fatalf("turn1=%+v", out)
	}
	proc, _, ok := residentEntryOf(antigravityResidents, h.profile.ContextKey)
	if !ok {
		t.Fatal("turn1 did not park")
	}

	neverGone := func(*exec.Cmd, time.Duration) bool { return false }
	antigravityTreeCheck.Store(&neverGone)
	t.Cleanup(func() { antigravityTreeCheck.Store(nil) })

	if _, err := StopParkedResidentsForContext(h.profile.ContextKey); !errors.Is(err, errResidentRecycleUnconfirmed) {
		t.Fatalf("stop err=%v, want errResidentRecycleUnconfirmed", err)
	}
	held, retiring, exists := residentEntryOf(antigravityResidents, h.profile.ContextKey)
	if !exists || !retiring || held != proc {
		t.Fatalf("expected unconfirmed entry held retiring: exists=%v retiring=%v", exists, retiring)
	}
	if _, err := h.runtime().Start(t.Context(), "t2", RunSpec{Dir: h.dir}); !errors.Is(err, errResidentRecycleUnconfirmed) {
		t.Fatalf("start after unconfirmed exit err=%v, want errResidentRecycleUnconfirmed", err)
	}

	// Once tree exit can be confirmed, the next Start cleans up and succeeds.
	antigravityTreeCheck.Store(nil)
	r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, out2 := drainAgy(t, r2); out2.Status != statusCompleted {
		t.Fatalf("turn2=%+v", out2)
	}
}

func TestAntigravityResidentReleaseAndCredentialInvalidation(t *testing.T) {
	t.Run("context_agent_all_and_temp_release", func(t *testing.T) {
		tempDir := filepath.Join(t.TempDir(), "proc-temp")
		if err := os.MkdirAll(tempDir, 0o700); err != nil {
			t.Fatal(err)
		}
		hA := newAgyResidentHarness(t, "turn", nil)
		hA.profile.AgentID = "agent-a"
		hA.profile.RetainProcessTemp = func() (func() error, error) {
			return func() error { return os.RemoveAll(tempDir) }, nil
		}
		hB := newAgyResidentHarness(t, "turn", nil)
		hB.profile.AgentID = "agent-a"
		hC := newAgyResidentHarness(t, "turn", nil)
		hC.profile.AgentID = "agent-c"

		for _, h := range []*agyResidentHarness{hA, hB, hC} {
			r, err := h.runtime().Start(t.Context(), "go", RunSpec{Dir: h.dir})
			if err != nil {
				t.Fatal(err)
			}
			if _, out := drainAgy(t, r); out.Status != statusCompleted || out.ExitConfirmed {
				t.Fatalf("out=%+v", out)
			}
		}
		if _, err := os.Stat(tempDir); err != nil {
			t.Fatal("parked process lost its temp directory")
		}
		if count, err := StopParkedResidentsForContext(hA.profile.ContextKey); count != 1 || err != nil {
			t.Fatalf("context stop=%d err=%v", count, err)
		}
		if _, err := os.Stat(tempDir); !os.IsNotExist(err) {
			t.Fatalf("temp directory survived context stop: %v", err)
		}
		if ContextHasParkedResident(hA.profile.ContextKey) || !ContextHasParkedResident(hB.profile.ContextKey) || !ContextHasParkedResident(hC.profile.ContextKey) {
			t.Fatal("context stop hit wrong process")
		}
		if count, err := StopParkedResidentsForAgent("agent-a"); count != 1 || err != nil {
			t.Fatalf("agent stop=%d err=%v", count, err)
		}
		if ContextHasParkedResident(hB.profile.ContextKey) || !ContextHasParkedResident(hC.profile.ContextKey) {
			t.Fatal("agent stop hit wrong process")
		}
		if count, err := StopAllParkedResidents(); count != 1 || err != nil {
			t.Fatalf("stop all=%d err=%v", count, err)
		}
		if ContextHasParkedResident(hC.profile.ContextKey) {
			t.Fatal("stop all left a process")
		}
	})

	t.Run("release_fence_before_park", func(t *testing.T) {
		gate := filepath.Join(t.TempDir(), "gate")
		h := newAgyResidentHarness(t, "turn", map[string]string{agyFakeGateEnv: gate})
		run, err := h.runtime().Start(t.Context(), "gated", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		awaitTrue(t, "gate started", 10*time.Second, func() bool {
			_, err := os.Stat(gate + ".started")
			return err == nil
		})
		if count, err := StopParkedResidentsForContext(h.profile.ContextKey); count != 0 || err != nil {
			t.Fatalf("release=%d err=%v", count, err)
		}
		if err := os.WriteFile(gate, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusCompleted || !out.ExitConfirmed {
			t.Fatalf("released turn=%+v, want ExitConfirmed=true", out)
		}
		if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
			t.Fatal("released turn parked")
		}
	})

	t.Run("auth_file_env_and_skills_mismatch", func(t *testing.T) {
		h := newAgyResidentHarness(t, "turn", map[string]string{"GEMINI_API_KEY": "key-1"})
		appData := filepath.Join(h.home, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(appData, 0o700); err != nil {
			t.Fatal(err)
		}
		tokenFile := filepath.Join(appData, "antigravity-oauth-token")
		if err := os.WriteFile(tokenFile, []byte("token-1"), 0o600); err != nil {
			t.Fatal(err)
		}
		h.profile.ResidentSkillDigest = "skills-1"

		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)

		// Change oauth token file -> mismatch=auth.
		if err := os.WriteFile(tokenFile, []byte("token-2"), 0o600); err != nil {
			t.Fatal(err)
		}
		cAuth := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, Readiness: cAuth})
		if err != nil {
			t.Fatal(err)
		}
		drainAgy(t, r2)
		if cAuth.spawns != 1 || cAuth.recycles["incompatible:auth"] != 1 {
			t.Fatalf("auth change counters=%+v", cAuth)
		}

		// Change GEMINI_API_KEY -> mismatch=env.
		h.profile.Env["GEMINI_API_KEY"] = "key-2"
		cEnv := &ReadinessCounters{}
		r3, err := h.runtime().Start(t.Context(), "t3", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, Readiness: cEnv})
		if err != nil {
			t.Fatal(err)
		}
		drainAgy(t, r3)
		if cEnv.spawns != 1 || cEnv.recycles["incompatible:env"] != 1 {
			t.Fatalf("env change counters=%+v", cEnv)
		}

		// Change ResidentSkillDigest -> mismatch=skills.
		h.profile.ResidentSkillDigest = "skills-2"
		cSkills := &ReadinessCounters{}
		r4, err := h.runtime().Start(t.Context(), "t4", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, Readiness: cSkills})
		if err != nil {
			t.Fatal(err)
		}
		drainAgy(t, r4)
		if cSkills.spawns != 1 || cSkills.recycles["incompatible:skills"] != 1 {
			t.Fatalf("skills change counters=%+v", cSkills)
		}
	})

	t.Run("same_account_oauth_refresh_reuses_while_switch_logout_and_exec_recycle", func(t *testing.T) {
		h := newAgyResidentHarness(t, "turn", map[string]string{
			"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
		})
		appData := filepath.Join(h.home, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(appData, 0o700); err != nil {
			t.Fatal(err)
		}
		tokenFile := filepath.Join(appData, "antigravity-oauth-token")
		writeToken := func(payload string) {
			t.Helper()
			if err := os.WriteFile(tokenFile, []byte(payload), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		writeToken(`{"access_token":"tok-1","refresh_token":"ref-alice","id_token_email":"alice@example.com","expiry":"2026-12-14T11:00:00Z"}`)

		r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, r1)
		if out1.Status != statusCompleted {
			t.Fatalf("turn1=%+v", out1)
		}

		// 1. Same-account routine OAuth access_token/expiry refresh must REUSE the warm resident.
		writeToken(`{"access_token":"tok-2-refreshed","refresh_token":"ref-alice","id_token_email":"alice@example.com","expiry":"2026-12-14T12:00:00Z"}`)
		cRefresh := &ReadinessCounters{}
		r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, Readiness: cRefresh})
		if err != nil {
			t.Fatal(err)
		}
		_, out2 := drainAgy(t, r2)
		if out2.Status != statusCompleted {
			t.Fatalf("turn2=%+v", out2)
		}
		if cRefresh.spawns != 0 || len(cRefresh.recycles) != 0 {
			t.Fatalf("routine OAuth refresh unexpectedly recycled resident: counters=%+v", cRefresh)
		}
		if pids := h.pids(); len(pids) != 1 {
			t.Fatalf("routine OAuth refresh changed PIDs: %v", pids)
		}

		// 2. Switching to a different account MUST recycle with mismatch=auth.
		writeToken(`{"access_token":"tok-bob","refresh_token":"ref-bob","id_token_email":"bob@example.com","expiry":"2026-12-14T12:00:00Z"}`)
		cSwitch := &ReadinessCounters{}
		r3, err := h.runtime().Start(t.Context(), "t3", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, Readiness: cSwitch})
		if err != nil {
			t.Fatal(err)
		}
		drainAgy(t, r3)
		if cSwitch.spawns != 1 || cSwitch.recycles["incompatible:auth"] != 1 {
			t.Fatalf("account switch counters=%+v, want spawn=1 incompatible:auth=1", cSwitch)
		}

		// 3. Logging out (deleting token file) MUST recycle with mismatch=auth.
		if err := os.Remove(tokenFile); err != nil {
			t.Fatal(err)
		}
		cLogout := &ReadinessCounters{}
		r4, err := h.runtime().Start(t.Context(), "t4", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, Readiness: cLogout})
		if err != nil {
			t.Fatal(err)
		}
		drainAgy(t, r4)
		if cLogout.spawns != 1 || cLogout.recycles["incompatible:auth"] != 1 {
			t.Fatalf("logout counters=%+v, want spawn=1 incompatible:auth=1", cLogout)
		}

		// 4. Logging back in (absent -> present) MUST recycle with mismatch=auth.
		writeToken(`{"access_token":"tok-alice-relogin","refresh_token":"ref-alice-2","id_token_email":"alice@example.com","expiry":"2026-12-14T13:00:00Z"}`)
		cLogin := &ReadinessCounters{}
		r5, err := h.runtime().Start(t.Context(), "t5", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, Readiness: cLogin})
		if err != nil {
			t.Fatal(err)
		}
		drainAgy(t, r5)
		if cLogin.spawns != 1 || cLogin.recycles["incompatible:auth"] != 1 {
			t.Fatalf("login counters=%+v, want spawn=1 incompatible:auth=1", cLogin)
		}

		// 5. Changing executable path (e.g., agy-locked vs default agy) MUST recycle with mismatch=exec_path.
		altProgram := filepath.Join(t.TempDir(), "agy-alt"+filepath.Ext(h.profile.Program))
		if linkErr := os.Link(h.profile.Program, altProgram); linkErr != nil {
			data, readErr := os.ReadFile(h.profile.Program)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if writeErr := os.WriteFile(altProgram, data, 0o700); writeErr != nil {
				t.Fatal(writeErr)
			}
		}
		h.profile.Program = altProgram
		cExec := &ReadinessCounters{}
		r6, err := h.runtime().Start(t.Context(), "t6", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, Readiness: cExec})
		if err != nil {
			t.Fatal(err)
		}
		drainAgy(t, r6)
		if cExec.spawns != 1 || cExec.recycles["incompatible:exec_path"] != 1 {
			t.Fatalf("executable path change counters=%+v, want spawn=1 incompatible:exec_path=1", cExec)
		}
	})

	t.Run("credentials_stop_and_in_flight_fence", func(t *testing.T) {
		parked := newAgyResidentHarness(t, "turn", nil)
		rParked, err := parked.runtime().Start(t.Context(), "park me", RunSpec{Dir: parked.dir})
		if err != nil {
			t.Fatal(err)
		}
		if _, out := drainAgy(t, rParked); out.Status != statusCompleted || out.ExitConfirmed {
			t.Fatalf("parked turn=%+v", out)
		}

		gate := filepath.Join(t.TempDir(), "cred-gate")
		inFlight := newAgyResidentHarness(t, "turn", map[string]string{agyFakeGateEnv: gate})
		rInFlight, err := inFlight.runtime().Start(t.Context(), "in flight", RunSpec{Dir: inFlight.dir})
		if err != nil {
			t.Fatal(err)
		}
		awaitTrue(t, "in-flight turn started", 10*time.Second, func() bool {
			_, err := os.Stat(gate + ".started")
			return err == nil
		})

		if err := StopParkedAntigravityResidentsForCredentials(); err != nil {
			t.Fatal(err)
		}
		if ContextHasParkedResident(parked.profile.ContextKey) {
			t.Fatal("parked Antigravity resident survived credential stop")
		}

		if err := os.WriteFile(gate, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		_, outInFlight := drainAgy(t, rInFlight)
		if outInFlight.Status != statusCompleted || !outInFlight.ExitConfirmed {
			t.Fatalf("in-flight turn=%+v, want ExitConfirmed=true", outInFlight)
		}
		if ContextHasParkedResident(inFlight.profile.ContextKey) {
			t.Fatal("in-flight Antigravity turn parked after credential invalidation")
		}
	})
}

func TestAntigravityResidentRuntimeHomePrestartRecycleAndTargetedStop(t *testing.T) {
	t.Run("prestart_passes_runtime_home_and_recycles_on_mismatch", func(t *testing.T) {
		metaFile := filepath.Join(t.TempDir(), "prestart-meta.json")
		homeA := filepath.Join(t.TempDir(), "home-a")
		homeB := filepath.Join(t.TempDir(), "home-b")
		for _, dir := range []string{homeA, homeB} {
			if err := os.MkdirAll(filepath.Join(dir, "gemini", "antigravity-cli"), 0o700); err != nil {
				t.Fatal(err)
			}
		}

		h := newAgyResidentHarness(t, "turn", map[string]string{agyFakeMetaEnv: metaFile})
		pre, err := h.runtime().Start(t.Context(), "", RunSpec{Dir: h.dir, PrepareOnly: true, RuntimeHome: homeA})
		if err != nil {
			t.Fatal(err)
		}
		if _, out := drainAgy(t, pre); out.Status != statusCompleted || !out.Parked {
			t.Fatalf("prestart=%+v", out)
		}
		rawMeta, err := os.ReadFile(metaFile)
		if err != nil {
			t.Fatal(err)
		}
		var meta struct {
			GeminiDir string `json:"geminiDir"`
			LogFile   string `json:"logFile"`
		}
		if err := json.Unmarshal(rawMeta, &meta); err != nil {
			t.Fatal(err)
		}
		if meta.GeminiDir != filepath.Join(homeA, "gemini") || meta.LogFile != filepath.Join(homeA, "acp.log") {
			t.Fatalf("prestart meta=%+v, want homeA gemini/log", meta)
		}

		// Switching to a different RuntimeHome recycles the parked resident with mismatch "runtime_home".
		c := &ReadinessCounters{}
		run, err := h.runtime().Start(t.Context(), "go", RunSpec{Dir: h.dir, RuntimeHome: homeB, Readiness: c})
		if err != nil {
			t.Fatal(err)
		}
		if _, out := drainAgy(t, run); out.Status != statusCompleted {
			t.Fatalf("run=%+v", out)
		}
		if c.spawns != 1 || c.recycles["incompatible:runtime_home"] != 1 {
			t.Fatalf("counters=%+v, want spawn=1 incompatible:runtime_home=1", c)
		}
		if pids := h.pids(); len(pids) != 2 || pids[0] == pids[1] {
			t.Fatalf("pids=%v, want 2 distinct PIDs", pids)
		}
	})

	t.Run("stop_for_home_stops_only_matching_resident", func(t *testing.T) {
		homeA := filepath.Join(t.TempDir(), "home-a")
		homeB := filepath.Join(t.TempDir(), "home-b")
		for _, dir := range []string{homeA, homeB} {
			if err := os.MkdirAll(filepath.Join(dir, "gemini", "antigravity-cli"), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		hA := newAgyResidentHarness(t, "turn", nil)
		hB := newAgyResidentHarness(t, "turn", nil)

		rA, err := hA.runtime().Start(t.Context(), "a", RunSpec{Dir: hA.dir, RuntimeHome: homeA})
		if err != nil {
			t.Fatal(err)
		}
		if _, out := drainAgy(t, rA); out.Status != statusCompleted || out.ExitConfirmed {
			t.Fatalf("turnA=%+v", out)
		}
		rB, err := hB.runtime().Start(t.Context(), "b", RunSpec{Dir: hB.dir, RuntimeHome: homeB})
		if err != nil {
			t.Fatal(err)
		}
		if _, out := drainAgy(t, rB); out.Status != statusCompleted || out.ExitConfirmed {
			t.Fatalf("turnB=%+v", out)
		}

		if err := StopParkedAntigravityResidentForHome(homeA); err != nil {
			t.Fatal(err)
		}
		if ContextHasParkedResident(hA.profile.ContextKey) {
			t.Fatal("homeA resident survived StopParkedAntigravityResidentForHome")
		}
		if !ContextHasParkedResident(hB.profile.ContextKey) {
			t.Fatal("homeB resident was stopped by StopParkedAntigravityResidentForHome(homeA)")
		}
	})
}

func TestAntigravityResidentHotUpdateRejectsUnknownModelWithoutRawACPCode(t *testing.T) {
	h := newAgyResidentHarness(t, "turn", nil)
	r1, err := h.runtime().Start(t.Context(), "t1", RunSpec{Dir: h.dir, Model: "gemini-pro"})
	if err != nil {
		t.Fatal(err)
	}
	_, out1 := drainAgy(t, r1)
	if out1.Status != statusCompleted {
		t.Fatalf("turn1=%+v", out1)
	}

	// Turn 2 reuses the parked resident process and requests an unlisted model ID.
	c2 := &ReadinessCounters{}
	r2, err := h.runtime().Start(t.Context(), "t2", RunSpec{
		Dir:       h.dir,
		ResumeID:  out1.SessionID,
		Model:     "gemini-4-neon",
		Readiness: c2,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, out2 := drainAgy(t, r2)
	if out2.Status != statusFailed || out2.FailureCode != "model_not_offered" || !out2.ModelRejected || !out2.ExitConfirmed {
		t.Fatalf("turn2=%+v, want failed model_not_offered with ModelRejected and ExitConfirmed", out2)
	}
	if c2.spawns != 0 {
		t.Fatalf("turn2 spawned new process (%d), want reuse before validation", c2.spawns)
	}
	for _, field := range []string{out2.PublicDetail, out2.Error} {
		if strings.Contains(field, "ACP error") || strings.Contains(field, "-32602") {
			t.Fatalf("turn2 leaked raw ACP error: %q", field)
		}
		if !strings.Contains(field, "gemini-4-neon") || !strings.Contains(field, "gemini-pro, gemini-flash") {
			t.Fatalf("turn2 missing friendly model list: %q", field)
		}
	}
	for _, frame := range h.requests()["session/set_config_option"] {
		params := frame["params"].(map[string]any)
		if params["value"] == "gemini-4-neon" {
			t.Fatalf("unlisted model gemini-4-neon should not reach session/set_config_option: %v", params)
		}
	}
	if _, _, parked := residentEntryOf(antigravityResidents, h.profile.ContextKey); parked {
		t.Fatal("failed unknown-model resident turn must not park")
	}
}

func prestartAntigravityLogin(t *testing.T, path string) string {
	t.Helper()
	h := newAgyResidentHarness(t, "turn", nil)
	pre, err := h.runtime().Start(t.Context(), "", RunSpec{Dir: h.dir, PrepareOnly: true, RuntimeHome: path})
	if err != nil {
		t.Fatal(err)
	}
	if _, out := drainAgy(t, pre); out.Status != statusCompleted || !out.Parked {
		t.Fatal("file login did not prestart")
	}
	return h.profile.ContextKey
}

func TestAntigravityPrestartWrapperGrantChange(t *testing.T) {
	root := t.TempDir()
	env := map[string]string{"HOME": t.TempDir()}
	const login = "antigravity-oauth-token"
	source := filepath.Join(ws.AntigravityUserAppDataDir(env), login)
	if err := os.MkdirAll(filepath.Dir(source), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(path, access, grant string) {
		t.Helper()
		data, err := json.Marshal(map[string]string{"email": "file@example.com", "access_token": access, "refresh_token": grant})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(source, "first", "seed")
	account, ok := ws.ReadAntigravityLocalPublicIdentity(env)
	if !ok {
		t.Fatal("missing file login")
	}
	id := ws.RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", ProviderType: "antigravity"}
	options := ws.AntigravityRuntimeHomeOptions{AdoptedAccountKeyHash: account.AccountKeyHash, ExpectedAccountKeyHash: account.AccountKeyHash}
	prepare := func() string {
		t.Helper()
		home, err := ws.PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, id, StopParkedAntigravityResidentForHome, options)
		if err != nil {
			t.Fatal(err)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}
		return home.Path
	}
	path := prepare()
	key := prestartAntigravityLogin(t, path)
	isolated := filepath.Join(ws.AntigravityAppDataDir(path), login)
	write(isolated, "local refresh", "seed")
	write(source, "host refresh", "seed")
	if prepare() != path || !ContextHasParkedResident(key) {
		t.Fatal("access refresh retired the resident")
	}
	write(source, "new login", "reissued")
	if prepare() != path || ContextHasParkedResident(key) {
		t.Fatal("resident retained the old host grant")
	}
	check := func(want string) {
		t.Helper()
		data, err := os.ReadFile(isolated)
		var record map[string]string
		if err != nil || json.Unmarshal(data, &record) != nil || record["refresh_token"] != want {
			t.Fatal("wrong isolated grant")
		}
	}
	check("reissued")
	// The wrapper now owns a grant for the very same account.
	write(isolated, "wrapper login", "wrapper")
	write(source, "next login", "next")
	prepare()
	check("wrapper")
	options.UseHostKeychain = true
	prepare()
	if _, err := os.Stat(isolated); !os.IsNotExist(err) {
		t.Fatal("native Keychain kept the wrapper login")
	}
}

func TestAntigravityPrestartDoesNotKeepUnifiedFileLoginAfterKeychainSwitch(t *testing.T) {
	root := t.TempDir()
	env := map[string]string{"HOME": t.TempDir()}
	source := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(source, 0o700); err != nil {
		t.Fatal(err)
	}
	const login = "antigravity-oauth-token-unified"
	if err := os.WriteFile(filepath.Join(source, login), []byte("file login"), 0o600); err != nil {
		t.Fatal(err)
	}
	id := ws.RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", ProviderType: "antigravity"}
	prepare := func(keychain bool) string {
		t.Helper()
		home, err := ws.PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, id, StopParkedAntigravityResidentForHome, ws.AntigravityRuntimeHomeOptions{UseHostKeychain: keychain})
		if err != nil {
			t.Fatal(err)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}
		return home.Path
	}
	path := prepare(false)
	key := prestartAntigravityLogin(t, path)
	// A process can still hold the login in memory after consuming the file.
	if err := os.Remove(filepath.Join(ws.AntigravityAppDataDir(path), login)); err != nil {
		t.Fatal(err)
	}
	if prepare(true) != path || ContextHasParkedResident(key) {
		t.Fatal("Keychain inherited a resident holding the previous file login")
	}
}

func TestAntigravityResidentChecksSelectedKeyBeforeResume(t *testing.T) {
	h := newAgyResidentHarness(t, "signed-out", map[string]string{"GEMINI_API_KEY": "fixture"})
	spec := RunSpec{Dir: h.dir}
	start := func() Outcome {
		t.Helper()
		run, err := h.runtime().Start(t.Context(), "test", spec)
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		return out
	}
	first := start()
	if first.Status != statusCompleted || !first.AntigravityAPIKey || !ContextHasParkedResident(h.profile.ContextKey) {
		t.Fatal("expected a parked key session")
	}
	before := h.requests()
	spec.ResumeID = first.SessionID
	spec.SystemPrompt = "changed"
	spec.AntigravityQuotaBlocked = func(key bool) bool { return key }
	if out := start(); out.FailureCode != "rate_limited" {
		t.Fatalf("unexpected result %s", out.FailureCode)
	}
	after := h.requests()
	for _, m := range []string{"session/resume", "session/new", "session/set_config_option", "session/prompt"} {
		if len(before[m]) != len(after[m]) {
			t.Errorf("cooling key sent %s", m)
		}
	}
}

func TestAntigravityResidentRetiresFileWrapper(t *testing.T) {
	h := newAgyResidentHarness(t, "signed-out", map[string]string{"GEMINI_API_KEY": "fixture"})
	spec := RunSpec{Dir: h.dir}
	for _, wrapper := range []bool{true, false} {
		h.profile.AntigravityFileWrapper = wrapper
		run, err := h.runtime().Start(t.Context(), "test", spec)
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusCompleted || !out.AntigravityAPIKey || !ContextHasParkedResident(h.profile.ContextKey) {
			t.Fatalf("expected a parked key session, wrapper=%v", wrapper)
		}
		spec.ResumeID = out.SessionID
	}
	if len(h.pids()) != 2 {
		t.Fatal("a native login reused the parked file wrapper")
	}
}
