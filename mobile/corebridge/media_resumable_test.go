package corebridge

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

const attachmentBody = "verified attachment content"
const prefixLen = 7

func downloadMetadata(id string) api.MessageAttachment {
	return api.MessageAttachment{
		DocumentVersionID: id, Filename: "report.pdf", Available: true,
		SizeBytes: int64(len(attachmentBody)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(attachmentBody))),
	}
}

type downloadFixture struct {
	rt       *Runtime
	srv      *testutil.FakeServer
	cacheDir string
	host     *fakeHostBridge
	cursor   int
}

func newDownloadFixture(t *testing.T) *downloadFixture {
	t.Helper()
	rt, srv, _, dir := startAuthenticatedChatActionsRuntime(t)
	return &downloadFixture{rt: rt, srv: srv, cacheDir: dir, host: rt.host.(*fakeHostBridge)}
}

func (f *downloadFixture) serve(handler http.HandlerFunc) {
	f.srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if !strings.HasPrefix(r.URL.Path, "/v0/document-versions/") || !strings.HasSuffix(r.URL.Path, "/content") {
			return false
		}
		handler(w, r)
		return true
	})
}

func (f *downloadFixture) wait(t *testing.T, id uint64, phase string) state.AttachmentProgress {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		f.host.mu.Lock()
		events := f.host.events[f.cursor:]
		f.host.mu.Unlock()
		for _, ev := range events {
			f.cursor++
			if ev.Type != "attachment.progress" {
				continue
			}
			raw, _ := json.Marshal(ev.Data)
			var p state.AttachmentProgress
			if err := json.Unmarshal(raw, &p); err != nil {
				t.Fatal(err)
			}
			if p.DownloadID != id {
				continue
			}
			if p.WorkspaceScope == "" || p.WorkspaceGeneration == 0 || p.RelativePath != "" && p.State != "completed" && p.State != "cache_hit" {
				t.Fatalf("unsafe progress: %+v", p)
			}
			if p.State == phase && (phase != "downloading" || p.Downloaded > 0) {
				return p
			}
			switch p.State {
			case "completed", "failed", "paused", "canceled", "cache_hit":
				t.Fatalf("waiting for %s got %+v", phase, p)
			}
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for download %d %s", id, phase)
	return state.AttachmentProgress{}
}

func (f *downloadFixture) action(t *testing.T, action string, payload any) state.AttachmentProgress {
	t.Helper()
	return dispatchWorkTestAction[state.AttachmentProgress](t, f.rt, "attachments."+action, payload)
}

func (f *downloadFixture) files(t *testing.T, pattern string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(f.cacheDir, "media", "attachments-v1-*", pattern))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func requireMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != want {
		t.Fatalf("permissions %o, want %o", info.Mode().Perm(), want)
	}
}

func TestAttachmentDownloadVerifiedHitAndRepair(t *testing.T) {
	f := newDownloadFixture(t)
	a := downloadMetadata("v_cached")
	var calls atomic.Int32
	f.serve(func(w http.ResponseWriter, r *http.Request) {
		if _, err := r.Cookie(api.SessionCookieName); err != nil {
			t.Error("missing session cookie")
		}
		if r.Header.Get("Range") != "" {
			t.Error("unexpected range")
		}
		calls.Add(1)
		w.Header().Set("ETag", strconv.Quote(a.SHA256))
		w.Header().Set("Accept-Ranges", "bytes")
		fmt.Fprint(w, attachmentBody)
	})
	start := f.action(t, "download", a)
	if start.State != "queued" {
		t.Fatalf("start=%+v", start)
	}
	f.wait(t, start.DownloadID, "queued")
	f.wait(t, start.DownloadID, "verifying")
	p := f.wait(t, start.DownloadID, "completed")
	if p.Percent != 100 || p.Downloaded != a.SizeBytes || p.Total != a.SizeBytes || p.CacheHit || !filepath.IsLocal(p.RelativePath) || strings.Contains(p.RelativePath, a.Filename) {
		t.Fatalf("completed=%+v", p)
	}
	dst := filepath.Join(f.cacheDir, p.RelativePath)
	requireMode(t, filepath.Dir(dst), 0o700)
	requireMode(t, dst, 0o600)
	if got, err := os.ReadFile(dst); err != nil || string(got) != attachmentBody || len(f.files(t, "*.part")) != 0 {
		t.Fatal("invalid publication")
	}
	cached := f.action(t, "download", a)
	hit := f.wait(t, cached.DownloadID, "cache_hit")
	if hit != cached {
		t.Fatal("cache hit was not returned directly")
	}
	if !hit.CacheHit || hit.RelativePath != p.RelativePath || calls.Load() != 1 {
		t.Fatal("verified hit performed network IO")
	}
	for i, bad := range [][]byte{[]byte("short"), bytes.Repeat([]byte("x"), len(attachmentBody))} {
		if err := os.WriteFile(dst, bad, 0o600); err != nil {
			t.Fatal(err)
		}
		result := f.wait(t, f.action(t, "download", a).DownloadID, "completed")
		if got, err := os.ReadFile(dst); err != nil || string(got) != attachmentBody || result.CacheHit || calls.Load() != int32(i+2) {
			t.Fatal("did not replace corrupt cache")
		}
	}
}

func servePrefix(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Length", strconv.Itoa(len(attachmentBody)))
	fmt.Fprint(w, attachmentBody[:prefixLen])
	w.(http.Flusher).Flush()
	<-r.Context().Done()
}

func TestAttachmentDownloadPauseAndConcurrentJoin(t *testing.T) {
	f := newDownloadFixture(t)
	a := downloadMetadata("v_running")
	var calls atomic.Int32
	f.serve(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			servePrefix(w, r)
			return
		}
		if r.Header.Get("Range") != "bytes=7-" || r.Header.Get("If-Range") != strconv.Quote(a.SHA256) {
			t.Error("missing conditional range")
		}
		w.Header().Set("ETag", strconv.Quote(a.SHA256))
		http.ServeContent(w, r, "report.pdf", time.Time{}, strings.NewReader(attachmentBody))
	})
	start := f.action(t, "download", a)
	progress := f.wait(t, start.DownloadID, "downloading")
	if progress.Downloaded != prefixLen || progress.Percent != prefixLen*100/len(attachmentBody) || progress.Resumed {
		t.Fatalf("progress=%+v", progress)
	}
	files := f.files(t, "*")
	if len(files) != 1 || !strings.HasSuffix(files[0], ".part") {
		t.Fatal("published unfinished bytes")
	}
	requireMode(t, files[0], 0o600)
	requireMode(t, filepath.Dir(files[0]), 0o700)
	payload, _ := json.Marshal(a)
	req, _ := json.Marshal(ActionRequest{Type: "attachments.download", Payload: payload})
	var group sync.WaitGroup
	for range 20 {
		group.Go(func() {
			raw, err := f.rt.Dispatch(req)
			var env struct {
				Data state.AttachmentProgress `json:"data"`
			}
			if err != nil || json.Unmarshal(raw, &env) != nil || env.Data != progress {
				t.Error("duplicate missed the active job")
			}
		})
	}
	group.Wait()
	if calls.Load() != 1 {
		t.Fatal("duplicate network request")
	}
	bad := a
	bad.SizeBytes++
	if code, _ := dispatchWorkTestActionExpectError(t, f.rt, "attachments.download", bad); code != "ATTACHMENT_CONFLICT" {
		t.Fatalf("wrong conflict: %s", code)
	}
	f.action(t, "pause", map[string]string{"document_version_id": a.DocumentVersionID})
	f.wait(t, start.DownloadID, "paused")
	if got, err := os.ReadFile(files[0]); err != nil || string(got) != attachmentBody[:prefixLen] {
		t.Fatal("pause lost prefix")
	}
	resume := f.action(t, "resume", a)
	finished := f.wait(t, resume.DownloadID, "completed")
	if !finished.Resumed || calls.Load() != 2 {
		t.Fatalf("resume=%+v", finished)
	}
	if got, err := os.ReadFile(filepath.Join(f.cacheDir, finished.RelativePath)); err != nil || string(got) != attachmentBody {
		t.Fatal("invalid resumed file")
	}
}

func TestAttachmentDownloadDroppedConnection(t *testing.T) {
	for _, tc := range []struct {
		name     string
		status   int
		wantCode string
		calls    int32
	}{
		{"partial", 206, "", 2},
		{"validator changed", 200, "", 2},
		{"stale offset", 416, "", 3},
		{"bounded retry", 416, "RANGE_NOT_SATISFIABLE", 3},
		{"wrong range", 206, "INTEGRITY_MISMATCH", 2},
		{"bad suffix", 206, "INTEGRITY_MISMATCH", 2},
		{"bad full digest", 200, "INTEGRITY_MISMATCH", 2},
		{"short body", 200, "INTEGRITY_MISMATCH", 2},
		{"oversize", 200, "INTEGRITY_MISMATCH", 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newDownloadFixture(t)
			a := downloadMetadata("v_dropped")
			var calls atomic.Int32
			f.serve(func(w http.ResponseWriter, r *http.Request) {
				n := calls.Add(1)
				if n == 1 {
					w.Header().Set("Content-Length", strconv.Itoa(len(attachmentBody)))
					fmt.Fprint(w, attachmentBody[:prefixLen])
					w.(http.Flusher).Flush()
					return
				}
				if n == 2 {
					if r.Header.Get("Range") != "bytes=7-" || r.Header.Get("If-Range") != strconv.Quote(a.SHA256) {
						t.Error("incorrect resume headers")
					}
				} else if n > 3 || r.Header.Get("Range") != "" || r.Header.Get("If-Range") != "" {
					t.Error("retry was not a single full GET")
				}
				if tc.status == 416 && (n == 2 || tc.wantCode != "") {
					w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(attachmentBody)))
					w.WriteHeader(416)
					return
				}
				data := attachmentBody
				if tc.status == 206 {
					data = data[prefixLen:]
					start := prefixLen
					if tc.name == "wrong range" {
						start++
					}
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(attachmentBody)-1, len(attachmentBody)))
					w.Header().Set("Content-Length", strconv.Itoa(len(data)))
					w.WriteHeader(206)
				}
				switch tc.name {
				case "bad suffix", "bad full digest":
					data = strings.Repeat("x", len(data))
				case "short body":
					w.(http.Flusher).Flush()
					data = data[:4]
				case "oversize":
					w.(http.Flusher).Flush()
					data += "!"
				}
				fmt.Fprint(w, data)
			})
			first := f.wait(t, f.action(t, "download", a).DownloadID, "failed")
			if first.Code != "DOWNLOAD_FAILED" || len(f.files(t, "*.part")) != 1 {
				t.Fatalf("network interruption lost bytes: %+v", first)
			}
			resume := f.action(t, "resume", a)
			if tc.wantCode != "" {
				failed := f.wait(t, resume.DownloadID, "failed")
				if failed.Code != tc.wantCode || len(f.files(t, "*")) != 0 {
					t.Fatalf("failed to discard corrupt data: %+v", failed)
				}
			} else {
				p := f.wait(t, resume.DownloadID, "completed")
				got, err := os.ReadFile(filepath.Join(f.cacheDir, p.RelativePath))
				if err != nil || string(got) != attachmentBody || p.Resumed != (tc.status == 206) {
					t.Fatalf("invalid result: %+v", p)
				}
			}
			if n := calls.Load(); n != tc.calls {
				t.Fatalf("got %d requests want %d", n, tc.calls)
			}
		})
	}
}

func TestAttachmentDownloadCancel(t *testing.T) {
	for _, pause := range []bool{false, true} {
		t.Run(fmt.Sprintf("paused=%t", pause), func(t *testing.T) {
			f := newDownloadFixture(t)
			a := downloadMetadata("v_cancel")
			f.serve(servePrefix)
			job := f.action(t, "download", a)
			f.wait(t, job.DownloadID, "downloading")
			if pause {
				f.action(t, "pause", a)
				f.wait(t, job.DownloadID, "paused")
			}
			f.action(t, "cancel", a)
			f.wait(t, job.DownloadID, "canceled")
			if len(f.files(t, "*")) != 0 {
				t.Fatal("cancel left a partial or final file")
			}
		})
	}
}

func TestAttachmentDownloadRevocation(t *testing.T) {
	for _, reason := range []string{"account", "logout", "unpair", "cache clear", "401", "403", "404"} {
		t.Run(reason, func(t *testing.T) {
			f := newDownloadFixture(t)
			want := map[string]string{"401": "UNAUTHORIZED", "403": "FORBIDDEN", "404": "NOT_FOUND"}[reason]
			var calls atomic.Int32
			canceled := make(chan struct{})
			f.serve(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v0/document-versions/complete/content":
					if calls.Add(1) > 1 && (reason == "403" || reason == "404") {
						status, _ := strconv.Atoi(reason)
						w.WriteHeader(status)
						return
					}
					fmt.Fprint(w, attachmentBody)
				case "/v0/document-versions/active/content":
					servePrefix(w, r)
					close(canceled)
				default:
					status, _ := strconv.Atoi(reason)
					w.WriteHeader(status)
					fmt.Fprint(w, "private response should never escape")
				}
			})
			complete := downloadMetadata("complete")
			first := f.wait(t, f.action(t, "download", complete).DownloadID, "completed")
			job := f.action(t, "download", downloadMetadata("active"))
			f.wait(t, job.DownloadID, "downloading")
			if len(f.files(t, "*")) != 2 {
				t.Fatal("missing final or active partial")
			}
			switch reason {
			case "account":
				f.srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
					if r.URL.Path == "/v0/me" {
						_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "switched"}})
						return true
					}
					if strings.HasSuffix(r.URL.Path, "/content") {
						calls.Add(1)
						fmt.Fprint(w, attachmentBody)
						return true
					}
					return false
				})
				if err := f.rt.store.RefreshActiveHost(t.Context()); err != nil {
					t.Fatal(err)
				}
			case "logout":
				dispatchWorkTestAction[any](t, f.rt, "host.disconnect", nil)
			case "unpair":
				host, _ := f.rt.cfgStore.ActiveHost()
				dispatchWorkTestAction[any](t, f.rt, "host.unpair", map[string]string{"host_id": host.ID})
			case "cache clear":
				dispatchWorkTestAction[any](t, f.rt, "cache.clear", nil)
			case "401", "403", "404":
				revoked := f.action(t, "download", downloadMetadata("denied"))
				failed := f.wait(t, revoked.DownloadID, "failed")
				if failed.Code != want || failed.RelativePath != "" {
					t.Fatalf("error=%+v", failed)
				}
			}
			select {
			case <-canceled:
			case <-time.After(5 * time.Second):
				t.Fatal("in-flight request not canceled")
			}
			if len(f.files(t, "*")) != 0 {
				t.Fatal("scope files survived revocation")
			}
			switch reason {
			case "account":
				next := f.wait(t, f.action(t, "download", complete).DownloadID, "completed")
				if next.RelativePath == first.RelativePath || next.WorkspaceScope == first.WorkspaceScope || calls.Load() != 2 {
					t.Fatal("account switch reused prior cache")
				}
			case "403", "404":
				denied := f.wait(t, f.action(t, "download", complete).DownloadID, "failed")
				if denied.CacheHit || denied.Code != want || calls.Load() != 2 {
					t.Fatal("revocation bypassed TeamHub")
				}
			case "401", "logout", "unpair":
				if _, _, err := dispatchChatJSON(t, f.rt, "attachments.download", complete); err == nil {
					t.Fatal("download after logout")
				}
			}
		})
	}
}

func TestAttachmentCancelPausedAfterRecheck(t *testing.T) {
	f := newDownloadFixture(t)
	f.serve(servePrefix)
	a := downloadMetadata("paused")
	start := f.action(t, "download", a)
	f.wait(t, start.DownloadID, "downloading")
	f.action(t, "pause", a)
	f.wait(t, start.DownloadID, "paused")
	f.rt.store.SetOnline(false)
	f.rt.store.SetOnline(true)
	current := f.rt.store.ReplaySession(t.Context())
	if !current.Verified || current.Scope != start.WorkspaceScope || current.Generation != start.WorkspaceGeneration+2 {
		t.Fatalf("expected a reverified owner after two generation changes, got generation %d", current.Generation)
	}
	if status := f.action(t, "pause", a); status.WorkspaceGeneration != current.Generation {
		t.Errorf("paused status has stale generation %d", status.WorkspaceGeneration)
	}
	if status := f.action(t, "cancel", a); status.WorkspaceGeneration != current.Generation {
		t.Fatalf("cancel has stale generation %d", status.WorkspaceGeneration)
	}
	if p := f.wait(t, start.DownloadID, "canceled"); p.WorkspaceGeneration != current.Generation || len(f.files(t, "*")) != 0 {
		t.Fatal("cancel did not clear the prefix and notify the current workspace")
	}
}

func TestAttachmentRestartAndReconnect(t *testing.T) {
	for _, mode := range []string{"restart", "reconnect", "restart-active", "reconnect-active"} {
		t.Run(mode, func(t *testing.T) {
			f := newDownloadFixture(t)
			full, partial := downloadMetadata("full"), downloadMetadata("partial")
			var fullCalls, partialCalls atomic.Int32
			stopped := make(chan struct{})
			f.serve(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v0/document-versions/full/content":
					fullCalls.Add(1)
					fmt.Fprint(w, attachmentBody)
				case "/v0/document-versions/partial/content":
					if partialCalls.Add(1) == 1 {
						servePrefix(w, r)
						close(stopped)
						return
					}
					if r.Header.Get("Range") != "bytes=7-" || r.Header.Get("If-Range") != strconv.Quote(partial.SHA256) {
						t.Error("lost conditional range across reconnect")
					}
					w.Header().Set("ETag", strconv.Quote(partial.SHA256))
					http.ServeContent(w, r, "report.pdf", time.Time{}, strings.NewReader(attachmentBody))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			})
			first := f.wait(t, f.action(t, "download", full).DownloadID, "completed")
			job := f.action(t, "download", partial)
			f.wait(t, job.DownloadID, "downloading")
			if !strings.HasSuffix(mode, "-active") {
				f.action(t, "pause", partial)
				f.wait(t, job.DownloadID, "paused")
			}
			if strings.HasPrefix(mode, "restart") {
				cfg, err := json.Marshal(f.rt.cfg)
				if err != nil {
					t.Fatal(err)
				}
				if err := f.rt.Stop(); err != nil {
					t.Fatal(err)
				}
				if len(f.files(t, "*")) != 2 {
					t.Fatal("clean shutdown removed the cache or prefix")
				}
				rt, err := StartWithOptions(cfg, f.host, StartOptions{})
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = rt.Stop() })
				f.rt = rt
			}
			dispatchWorkTestAction[any](t, f.rt, "host.reconnect", nil)
			select {
			case <-stopped:
			case <-time.After(5 * time.Second):
				t.Fatal("old transfer still running")
			}
			hit := f.action(t, "download", full)
			if !hit.CacheHit || hit.RelativePath != first.RelativePath || fullCalls.Load() != 1 {
				t.Fatal("reopening the verified file required a new request")
			}
			p := f.wait(t, f.action(t, "resume", partial).DownloadID, "completed")
			if !p.Resumed || partialCalls.Load() != 2 || len(f.files(t, "*.part")) != 0 {
				t.Fatal("reopening the prefix did not finish a verified resume")
			}
		})
	}
}

func TestAttachmentDownloadInvalidPayload(t *testing.T) {
	f := newDownloadFixture(t)
	var calls atomic.Int32
	f.serve(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(404) })
	for _, malicious := range []map[string]any{
		{"document_version_id": "../sensitive"},
		{"document_version_id": "%2e%2e%2fsecret"},
		{"filename": "..\\sensitive"},
		{"filename": "/home/sensitive"},
		{"sha256": "ABC"},
		{"size_bytes": nil},
		{"size_bytes": -1},
		{"available": false},
	} {
		a := downloadMetadata("safe")
		p := map[string]any{"document_version_id": a.DocumentVersionID, "sha256": a.SHA256, "size_bytes": a.SizeBytes, "available": true}
		for k, v := range malicious {
			p[k] = v
		}
		env, raw, err := dispatchChatJSON(t, f.rt, "attachments.download", p)
		if err == nil || env.Code == "" || strings.Contains(string(raw), "sensitive") || strings.Contains(string(raw), f.cacheDir) {
			t.Fatalf("unsafe error %s", raw)
		}
	}
	if calls.Load() != 0 || len(f.files(t, "*")) != 0 {
		t.Fatal("invalid metadata reached cache or HTTP")
	}
}

func TestCoreBridgeSetSuspendedDeferLockAndForcedLockEvent(t *testing.T) {
	t.Run("defer_lock_allows_background_download", func(t *testing.T) {
		f := newDownloadFixture(t)
		started, release := make(chan struct{}), make(chan struct{})
		f.serve(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", strconv.Itoa(len(attachmentBody)))
			fmt.Fprint(w, attachmentBody[:prefixLen])
			w.(http.Flusher).Flush()
			close(started)
			<-release
			fmt.Fprint(w, attachmentBody[prefixLen:])
		})
		if err := f.rt.store.SetBiometricPreference(true); err != nil {
			t.Fatal(err)
		}
		a := downloadMetadata("v_defer_lock")
		job := f.action(t, "download", a)
		<-started
		resp := dispatchWorkTestAction[map[string]bool](t, f.rt, "lifecycle.setSuspended", map[string]any{
			"suspended":  true,
			"defer_lock": true,
		})
		if resp["biometric_locked"] {
			t.Fatalf("expected biometric_locked=false with defer_lock=true, got %+v", resp)
		}
		close(release)
		done := f.wait(t, job.DownloadID, "completed")
		if done.State != "completed" {
			t.Fatalf("expected completed download under deferred lock, got %+v", done)
		}
	})

	t.Run("forced_lock_emits_terminal_canceled_across_lock_boundary", func(t *testing.T) {
		f := newDownloadFixture(t)
		started := make(chan struct{})
		f.serve(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", strconv.Itoa(len(attachmentBody)))
			fmt.Fprint(w, attachmentBody[:prefixLen])
			w.(http.Flusher).Flush()
			close(started)
			<-r.Context().Done()
		})
		if err := f.rt.store.SetBiometricPreference(true); err != nil {
			t.Fatal(err)
		}
		a := downloadMetadata("v_force_lock")
		job := f.action(t, "download", a)
		<-started
		resp := dispatchWorkTestAction[map[string]bool](t, f.rt, "lifecycle.setSuspended", map[string]any{
			"suspended": true,
		})
		if !resp["biometric_locked"] {
			t.Fatalf("expected biometric_locked=true without defer_lock, got %+v", resp)
		}
		done := f.wait(t, job.DownloadID, "canceled")
		if done.Code != "BIOMETRIC_LOCKED" {
			t.Fatalf("expected BIOMETRIC_LOCKED terminal event, got %+v", done)
		}
	})
}
