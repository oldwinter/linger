package native

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestCodexResumeProviderRefusal(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		code    int
		data    string
		missing bool
	}{
		{"missing provider", -32600, `{"type":"modelProviderNotConfigured","modelProvider":"synthetic"}`, true},
		{"same code without data", -32600, "null", false},
		{"different reason", -32600, `{"type":"other"}`, false},
		{"unstructured data", -32600, `"modelProviderNotConfigured"`, false},
		{"different code", -32603, `{"type":"modelProviderNotConfigured"}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			transport, requests, replies := codexPipeTransport(t)
			op := &codexOperation{
				proc:   &codexProcess{transport: transport, home: t.TempDir()},
				spec:   RunSpec{ResumeID: "original"},
				logger: slog.New(slog.DiscardHandler),
			}
			result := make(chan error, 1)
			go func() { result <- op.openThread(t.Context(), "control") }()
			var request struct {
				ID     int
				Method string
			}
			if err := json.NewDecoder(requests).Decode(&request); err != nil || request.Method != "thread/resume" {
				t.Fatalf("request = %+v, err = %v", request, err)
			}
			_, err := fmt.Fprintf(replies, `{"id":%d,"error":{"code":%d,"message":"restore the provider","data":%s}}`+"\n", request.ID, tc.code, tc.data)
			if err != nil {
				t.Fatal(err)
			}
			err = <-result
			want := "session_not_found"
			if tc.missing {
				want = "execution_failed"
			}
			if err == nil || !strings.Contains(err.Error(), "restore the provider") || strings.Contains(err.Error(), "synthetic") ||
				op.failureCode != want || op.resumeProviderMissing != tc.missing {
				t.Fatalf("error = %v, code = %s, missing = %t", err, op.failureCode, op.resumeProviderMissing)
			}
		})
	}
}

func TestCodexResumePrepareCooldown(t *testing.T) {
	now := time.Now()
	profile := Profile{Env: map[string]string{"CODEX_HOME": t.TempDir()}}
	spec := RunSpec{ResumeID: "original", PrepareOnly: true}
	begin := func(p Profile, s RunSpec) *codexResumePrepare {
		t.Helper()
		entry, err := beginCodexResumePrepare(p, s, now)
		if err != nil || entry == nil {
			t.Fatalf("begin = %v, %v", entry, err)
		}
		return entry
	}
	blocked := func() {
		t.Helper()
		if _, err := beginCodexResumePrepare(profile, spec, now); !errors.Is(err, ErrProviderPrepareNotEligible) {
			t.Fatalf("expected cooldown, got %v", err)
		}
	}
	begin(profile, spec).finish(true, now)
	for range 14 {
		now = now.Add(20 * time.Second)
		blocked()
	}
	other := spec
	other.ResumeID = "other"
	begin(profile, other).finish(false, now)
	changed := profile
	changed.ContextKey = "other"
	begin(changed, spec).finish(false, now)
	changed = profile
	changed.Env = map[string]string{"CODEX_HOME": t.TempDir()}
	begin(changed, spec).finish(false, now)
	blocked()
	now = now.Add(20 * time.Second)
	begin(profile, spec).finish(false, now)
	// Transient errors are immediately retryable. A change to the
	// projected config or gateway overrides also admits a new prepare.
	begin(profile, spec).finish(true, now)
	profile.CodexConfigDigest = "restored"
	begin(profile, spec).finish(true, now)
	profile.CodexConfigArgs = []string{"-c", `model_provider="synthetic"`}
	begin(profile, spec).finish(false, now)
}

func TestCodexResumePrepareRuntime(t *testing.T) {
	fake := newCodexFake(t, []codexFakeTurn{{Status: "completed", Items: []map[string]any{codexAgentMessage("reply", "pong", nil)}}},
		map[string]string{"FAKE_MODES": "missing_resume_provider"})
	spec := fake.spec()
	spec.ResumeID, spec.PrepareOnly = "original", true
	rt := fake.runtime(nil)
	out, _ := codexDrain(t, rt, "", spec)
	if out.Status != statusFailed || out.FailureCode != "execution_failed" || fake.count("thread/resume") != 1 || fake.count("turn/start") != 0 {
		t.Fatalf("prepare = %+v, methods = %v", out, fake.methods())
	}
	if _, err := rt.Start(t.Context(), "", spec); !errors.Is(err, ErrProviderPrepareNotEligible) || fake.launchCount() != 1 {
		t.Fatalf("prepare err = %v, launches = %d", err, fake.launchCount())
	}
	// Restore only the server response. The explicit Run must bypass
	// cooldown even though the projected configuration has not changed.
	delete(fake.env, "FAKE_MODES")
	spec.PrepareOnly = false
	out, _ = codexDrain(t, fake.runtime(nil), "ping", spec)
	if out.Status != statusCompleted || out.SessionID != spec.ResumeID || out.Output != "pong" || fake.count("thread/start") != 0 || fake.count("thread/resume") != 2 {
		t.Fatalf("outcome = %+v, methods = %v", out, fake.methods())
	}
	if _, err := StopCodexHomeForMaintenance(fake.home); err != nil {
		t.Fatal(err)
	}
	spec.PrepareOnly = true
	out, _ = codexDrain(t, fake.runtime(nil), "", spec)
	if out.Status != statusCompleted || fake.count("thread/resume") != 3 {
		t.Fatalf("prepare after recovery = %+v, methods = %v", out, fake.methods())
	}
}

func TestCodexResumePrepareRetry(t *testing.T) {
	for _, mode := range []string{"exit_on_resume", "reject_resume"} {
		t.Run(mode, func(t *testing.T) {
			fake := newCodexFake(t, nil, map[string]string{"FAKE_MODES": mode})
			spec := fake.spec()
			spec.ResumeID, spec.PrepareOnly = "original", true
			out, _ := codexDrain(t, fake.runtime(nil), "", spec)
			if out.Status != statusFailed || (out.FailureCode == "session_not_found") != (mode == "reject_resume") {
				t.Fatalf("first prepare = %+v", out)
			}
			delete(fake.env, "FAKE_MODES")
			out, _ = codexDrain(t, fake.runtime(nil), "", spec)
			if out.Status != statusCompleted || fake.launchCount() != 2 || fake.count("thread/resume") != 2 {
				t.Fatalf("retry = %+v, methods = %v", out, fake.methods())
			}
		})
	}
}

func TestCodexResumePrepareCapacity(t *testing.T) {
	codexResumePrepares.Lock()
	saved := codexResumePrepares.entries
	entries := make(map[codexResumeScope]*codexResumePrepare)
	codexResumePrepares.entries = entries
	codexResumePrepares.Unlock()
	defer func() {
		codexResumePrepares.Lock()
		codexResumePrepares.entries = saved
		codexResumePrepares.Unlock()
	}()

	now := time.Now()
	profile := Profile{Env: map[string]string{"CODEX_HOME": t.TempDir()}}
	begin := func(i int) *codexResumePrepare {
		t.Helper()
		spec := RunSpec{ResumeID: fmt.Sprint(i), PrepareOnly: true}
		p, err := beginCodexResumePrepare(profile, spec, now)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	oldest, newer := begin(0), begin(1)
	for i := 2; i < codexThreadProviderLimit; i++ {
		if begin(i) == nil {
			t.Fatalf("untracked below capacity at %d", i)
		}
	}
	if begin(codexThreadProviderLimit) != nil || len(entries) != codexThreadProviderLimit {
		t.Fatal("overflow must proceed untracked without evicting any in-flight entry")
	}
	oldest.finish(true, now)
	newer.finish(true, now.Add(time.Second))
	if begin(codexThreadProviderLimit) == nil || len(entries) != codexThreadProviderLimit || entries[oldest.scope] != nil || entries[newer.scope] != newer {
		t.Fatal("overflow should evict only the earliest retry")
	}
}

func TestCodexResumePrepareConcurrency(t *testing.T) {
	now := time.Now()
	profile := Profile{Env: map[string]string{"CODEX_HOME": t.TempDir()}}
	spec := RunSpec{ResumeID: "original", PrepareOnly: true}
	var wg sync.WaitGroup
	admitted := make(chan *codexResumePrepare, 16)
	for range cap(admitted) {
		wg.Go(func() {
			p, err := beginCodexResumePrepare(profile, spec, now)
			if err == nil {
				admitted <- p
			} else if !errors.Is(err, ErrProviderPrepareNotEligible) {
				t.Errorf("begin: %v", err)
			}
		})
	}
	wg.Wait()
	close(admitted)
	if len(admitted) != 1 {
		t.Fatalf("admitted %d prepares", len(admitted))
	}
	stale := <-admitted
	run := spec
	run.PrepareOnly = false
	current, err := beginCodexResumePrepare(profile, run, now)
	if err != nil {
		t.Fatal(err)
	}
	current.finish(false, now)
	stale.finish(true, now)
	next, err := beginCodexResumePrepare(profile, spec, now)
	if err != nil {
		t.Fatalf("late refusal blocked recovered session: %v", err)
	}
	next.finish(false, now)
}
