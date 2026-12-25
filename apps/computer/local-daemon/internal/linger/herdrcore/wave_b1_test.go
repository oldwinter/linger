package herdrcore

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestConfigTOMLParsingAndLocatePrecedence(t *testing.T) {
	home := t.TempDir()
	cfgDir := filepath.Join(home, ".config", "herdr-core")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	customSocket := filepath.Join(home, "custom", "my.sock")
	cfgData := fmt.Sprintf(`
# Top-level defaults
session = "work"
[server]
socket = %q
`, "~/custom/my.sock")
	if err := os.WriteFile(filepath.Join(cfgDir, "config.toml"), []byte(cfgData), 0o600); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{"HOME": home}
	if got := SessionName(env); got != "work" {
		t.Fatalf("SessionName from config.toml = %q, want work", got)
	}
	if got := SocketPath(env); got != customSocket {
		t.Fatalf("SocketPath from config.toml = %q, want %q", got, customSocket)
	}

	// Explicit HC_SESSION and HC_SOCKET override config.toml.
	overrideSock := filepath.Join(home, "override.sock")
	env["HC_SESSION"] = "explicit"
	env["HC_SOCKET"] = overrideSock
	if got := SessionName(env); got != "explicit" {
		t.Fatalf("SessionName with HC_SESSION = %q, want explicit", got)
	}
	if got := SocketPath(env); got != overrideSock {
		t.Fatalf("SocketPath with HC_SOCKET = %q, want %q", got, overrideSock)
	}
}

func TestSessionRepairerPolicies(t *testing.T) {
	now := time.Date(2026, 12, 25, 11, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	t.Run("healthy Aqua session skips restart", func(t *testing.T) {
		var restarts atomic.Int32
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				return SessionProbeResult{
					Status:          LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 0},
					HostManagerName: "Aqua",
					HostIsGUI:       true,
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarts.Add(1)
				return nil
			},
			Handoff: func(context.Context, []uint32) (int, error) { return 0, nil },
		})

		res, err := repairer.Repair(t.Context(), nil)
		if err != nil {
			t.Fatalf("Repair healthy error: %v", err)
		}
		if res.Repaired || !res.AlreadyHealthy || restarts.Load() != 0 {
			t.Fatalf("expected healthy no-op, got %+v restarts=%d", res, restarts.Load())
		}
	})

	t.Run("headless non-Aqua host refuses fail-closed without restarting", func(t *testing.T) {
		var restarts atomic.Int32
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				return SessionProbeResult{
					Status:           LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 1},
					HostManagerName:  "Background",
					HostIsGUI:        false,
					RetiredHolderPID: []uint32{4242},
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarts.Add(1)
				return nil
			},
			Handoff: func(context.Context, []uint32) (int, error) { return 0, nil },
		})

		res, err := repairer.Repair(t.Context(), nil)
		if !errors.Is(err, ErrNonGUISession) {
			t.Fatalf("expected ErrNonGUISession, got err=%v res=%+v", err, res)
		}
		if res.Repaired || restarts.Load() != 0 {
			t.Fatalf("must not restart in Background host session: res=%+v restarts=%d", res, restarts.Load())
		}
	})

	t.Run("Background core in Aqua host restarts, hands off retired holders, deduplicates singleflight, enforces 60s cooldown", func(t *testing.T) {
		var restarts atomic.Int32
		var handoffCalls atomic.Int32
		var repaired atomic.Bool
		gate := make(chan struct{})

		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				if repaired.Load() {
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 0},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
					}, nil
				}
				return SessionProbeResult{
					Status:           LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 2},
					HostManagerName:  "Aqua",
					HostIsGUI:        true,
					RetiredHolderPID: []uint32{2001, 2002},
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarts.Add(1)
				<-gate
				repaired.Store(true)
				return nil
			},
			Handoff: func(_ context.Context, pids []uint32) (int, error) {
				handoffCalls.Add(1)
				return len(pids), nil
			},
		})

		const callers = 5
		results := make([]SessionRepairResult, callers)
		errs := make([]error, callers)
		var wg sync.WaitGroup
		for i := 0; i < callers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				results[idx], errs[idx] = repairer.Repair(t.Context(), nil)
			}(i)
		}
		time.Sleep(25 * time.Millisecond)
		close(gate)
		wg.Wait()

		if restarts.Load() != 1 || handoffCalls.Load() != 1 {
			t.Fatalf("expected singleflight (1 restart, 1 handoff), got restarts=%d handoffs=%d", restarts.Load(), handoffCalls.Load())
		}
		for i := 0; i < callers; i++ {
			if errs[i] != nil || !results[i].Repaired || results[i].HandedOffHolders != 2 || !results[i].LoginSession.GUI {
				t.Fatalf("caller %d got res=%+v err=%v", i, results[i], errs[i])
			}
		}

		// Cooldown active at +30s.
		now = now.Add(30 * time.Second)
		repaired.Store(false)
		if _, err := repairer.Repair(t.Context(), nil); !errors.Is(err, ErrSessionRepairCooldown) {
			t.Fatalf("expected ErrSessionRepairCooldown at +30s, got %v", err)
		}
		if restarts.Load() != 1 {
			t.Fatalf("cooldown must block restart, got restarts=%d", restarts.Load())
		}

		// After 60s cooldown expires, repair is allowed again.
		now = now.Add(31 * time.Second)
		res, err := repairer.Repair(t.Context(), nil)
		if err != nil || !res.Repaired || restarts.Load() != 2 {
			t.Fatalf("expected second repair after cooldown, got res=%+v err=%v restarts=%d", res, err, restarts.Load())
		}
	})
}

func TestHandoffRetiredHoldersFiltering(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin-only handoff helper")
	}
	var signaled []int
	count, err := handoffRetiredHoldersWith(t.Context(), []uint32{0, 1, 9999, 10001, 10002}, 9999, func(pid int) error {
		if pid == 10002 {
			return syscall.ESRCH
		}
		signaled = append(signaled, pid)
		return nil
	})
	if err != nil {
		t.Fatalf("handoffRetiredHoldersWith error: %v", err)
	}
	if count != 1 || len(signaled) != 1 || signaled[0] != 10001 {
		t.Fatalf("got count=%d signaled=%v, want count=1 signaled=[10001]", count, signaled)
	}
}

func TestPaneHealthDualChannelRateLimitStaleBlockedAndLRU(t *testing.T) {
	now := time.Date(2026, 12, 25, 13, 0, 0, 0, time.UTC)
	home := t.TempDir()
	cwd := filepath.Join(home, "repo")
	sessionID := "11111111-2222-3333-4444-555555555555"
	claudeProject := claudeProjectUnsafe.ReplaceAllString(cwd, "-")
	projectDir := filepath.Join(home, ".claude", "projects", claudeProject)
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Write > 96 KiB so only the bounded 64 KiB tail is read.
	var transcript bytes.Buffer
	transcript.WriteString(strings.Repeat("{\"type\":\"info\",\"text\":\"old filler line\"}\n", 2600))
	transcript.WriteString("{\"type\":\"error\",\"text\":\"5-hour usage limit reached; resets at 2026-12-25T18:00:00Z\"}\n")
	if err := os.WriteFile(filepath.Join(projectDir, sessionID+".jsonl"), transcript.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	eval := NewPaneHealthEvaluator(PaneHealthOptions{
		Now:      func() time.Time { return now },
		HomeDir:  home,
		MaxCache: 3,
	})

	var screenReads int
	readScreen := func(_ context.Context, _ string, _ uint) (string, error) {
		screenReads++
		return "working...\n", nil
	}

	term := Terminal{
		Address:   "t1",
		State:     TerminalStateLive,
		Cwd:       cwd,
		Argv:      []string{"claude", "--session-id", sessionID},
		CreatedMS: 1000,
	}

	res := eval.Evaluate(t.Context(), term, readScreen)
	if res.Health.Kind != PaneHealthUsageLimit ||
		res.Health.WindowKind != PaneHealthWindow5H ||
		res.Health.ResetAt != "2026-12-25T18:00:00Z" ||
		res.Health.ResumeCmd != "claude --resume "+sessionID {
		t.Fatalf("unexpected usage_limit health: %+v", res.Health)
	}
	if screenReads != 1 {
		t.Fatalf("expected 1 screen read, got %d", screenReads)
	}

	// Within 4s rate-limit window, Channel B must use cached screen text.
	now = now.Add(2 * time.Second)
	_ = eval.Evaluate(t.Context(), term, readScreen)
	if screenReads != 1 {
		t.Fatalf("expected 4s screen rate limit to skip second read, got %d", screenReads)
	}

	// After 4s, Channel B refreshes.
	now = now.Add(3 * time.Second)
	_ = eval.Evaluate(t.Context(), term, readScreen)
	if screenReads != 2 {
		t.Fatalf("expected refreshed screen read after 4s, got %d", screenReads)
	}

	// Stale blocked clearing on bare interactive shell prompt.
	staleTerm := Terminal{
		Address:    "t2",
		State:      TerminalStateLive,
		Cwd:        cwd,
		CreatedMS:  2000,
		Status:     &Status{State: StatusBlocked, Msg: "stale permission"},
		Foreground: &Foreground{Name: "zsh", Cwd: cwd, PID: 500},
	}
	bareRes := eval.Evaluate(t.Context(), staleTerm, func(context.Context, string, uint) (string, error) {
		return "Command completed.\ncdd@mac repo % \n", nil
	})
	if !bareRes.ClearedBlocked || bareRes.Health.Kind != PaneHealthOK {
		t.Fatalf("expected stale blocked cleared on bare shell prompt, got %+v", bareRes)
	}

	// Active prompt dialog must NOT clear blocked.
	activeBlocked := Terminal{
		Address:    "t3",
		State:      TerminalStateLive,
		Cwd:        cwd,
		CreatedMS:  3000,
		Status:     &Status{State: StatusBlocked, Msg: "Allow bash?"},
		Foreground: &Foreground{Name: "zsh", Cwd: cwd, PID: 501},
	}
	keepBlocked := eval.Evaluate(t.Context(), activeBlocked, func(context.Context, string, uint) (string, error) {
		return "Do you want to proceed?\n1. Allow once\n> ", nil
	})
	if keepBlocked.ClearedBlocked {
		t.Fatalf("must not clear blocked when interactive prompt text is present")
	}

	// LRU eviction (maxCache = 3): adding t4 evicts only 1 oldest entry (never cliff-clears).
	now = now.Add(5 * time.Second)
	_ = eval.Evaluate(t.Context(), Terminal{Address: "t4", State: TerminalStateLive, Cwd: cwd, CreatedMS: 4000}, readScreen)
	if got := eval.CacheLen(); got != 3 {
		t.Fatalf("expected single-entry LRU eviction keeping 3 entries (no cliff-clear), got %d", got)
	}

	// Prune removes non-live terminals.
	eval.Prune(map[string]struct{}{"t4": {}})
	if got := eval.CacheLen(); got != 1 {
		t.Fatalf("expected 1 cached entry after Prune, got %d", got)
	}
}

// TestAttachFlowControlOver512KiBRegressionLock verifies PM-457:
// A strict 512 KiB window-limited producer stalls when ManualCredit is held
// back, and delivers every byte of >640 KiB in exact order (including blank
// lines, redraw sequences, and >15ms inter-chunk pauses) when FrameCredit is
// replenished.
func TestAttachFlowControlOver512KiBRegressionLock(t *testing.T) {
	const (
		windowBytes = 512 * 1024
		totalChunks = 80
		chunkSize   = 8 * 1024 // 640 KiB total > 512 KiB
	)

	var expected bytes.Buffer
	chunks := make([][]byte, 0, totalChunks+2)
	for i := 0; i < totalChunks; i++ {
		prefix := fmt.Sprintf("HISTORY-LINE-%05d ", i)
		line := prefix + strings.Repeat("x", chunkSize-len(prefix)-2) + "\r\n"
		raw := []byte(line)
		chunks = append(chunks, raw)
		expected.Write(raw)
	}
	// Trailing blank lines and final redraw after >15ms pause.
	trailing := []byte("\r\n\r\n\x1b[2J\x1b[HFINAL-REDRAW-LINE-COMPLETE\r\n")
	chunks = append(chunks, trailing)
	expected.Write(trailing)

	startWindowedServer := func(t *testing.T) (*Client, <-chan struct{}) {
		t.Helper()
		serverConn, clientConn := net.Pipe()
		stalled := make(chan struct{}, 1)

		go func() {
			defer serverConn.Close()
			reader := bufio.NewReader(serverConn)
			line, err := reader.ReadBytes('\n')
			if err != nil {
				return
			}
			var helloReq struct {
				ID uint64 `json:"id"`
			}
			if json.Unmarshal(line, &helloReq) != nil {
				return
			}
			reply, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      helloReq.ID,
				"result": map[string]any{
					"framed":     true,
					"generation": 1,
					"version":    "0.1.21",
					"core":       map[string]any{"id": "c1", "name": "test"},
				},
			})
			_, _ = serverConn.Write(append(reply, '\n'))

			creditCh := make(chan uint32, 256)
			done := make(chan struct{})
			go func() {
				defer close(done)
				for {
					frame, err := ReadFrame(reader)
					if err != nil {
						return
					}
					if frame.Channel == ControlChannel && frame.Kind == FrameData {
						var rpc struct {
							ID     uint64 `json:"id"`
							Method string `json:"method"`
						}
						if json.Unmarshal(frame.Payload, &rpc) == nil && rpc.Method == "terminal.attach" {
							resp, _ := json.Marshal(map[string]any{
								"jsonrpc": "2.0",
								"id":      rpc.ID,
								"result": map[string]any{
									"channel": 9,
									"terminal": map[string]any{
										"address": "t1",
										"state":   "live",
										"cols":    120,
										"rows":    36,
									},
								},
							})
							_ = WriteFrame(serverConn, Frame{Channel: ControlChannel, Kind: FrameData, Payload: resp})
							go func() {
								available := windowBytes
								for idx, payload := range chunks {
									// Inject >15ms pause before final redraw to prove silence does not truncate.
									if idx == len(chunks)-1 {
										time.Sleep(25 * time.Millisecond)
									}
									for available < len(payload) {
										select {
										case stalled <- struct{}{}:
										default:
										}
										select {
										case c := <-creditCh:
											available += int(c)
										case <-done:
											return
										}
									}
									available -= len(payload)
									if err := WriteFrame(serverConn, Frame{Channel: 9, Kind: FrameData, Payload: payload}); err != nil {
										return
									}
								}
								_ = WriteFrame(serverConn, Frame{Channel: 9, Kind: FrameClose})
							}()
						}
					} else if frame.Channel == 9 && frame.Kind == FrameCredit {
						if n, err := DecodeCredit(frame.Payload); err == nil {
							select {
							case creditCh <- n:
							case <-done:
								return
							}
						}
					} else if frame.Channel == 9 && frame.Kind == FrameClose {
						return
					}
				}
			}()
			<-done
		}()

		client := &Client{
			Dial: func(context.Context) (io.ReadWriteCloser, error) {
				return clientConn, nil
			},
		}
		return client, stalled
	}

	t.Run("stalls at 512 KiB window when credit is not replenished", func(t *testing.T) {
		client, stalled := startWindowedServer(t)
		sess, err := client.AttachWithOptions(t.Context(), TerminalAttachParams{
			Terminal: "t1",
			Cols:     120,
			Rows:     36,
			Observe:  true,
		}, AttachOptions{ManualCredit: true})
		if err != nil {
			t.Fatalf("AttachWithOptions error: %v", err)
		}
		defer sess.Close()

		received := 0
		for received < windowBytes {
			ev, err := sess.NextEvent(t.Context())
			if err != nil {
				t.Fatalf("unexpected error before window limit: %v", err)
			}
			if ev.Kind == FrameData {
				received += len(ev.Data)
			}
		}
		select {
		case <-stalled:
		case <-time.After(2 * time.Second):
			t.Fatal("expected producer to block at 512 KiB credit window")
		}
		ctx, cancel := context.WithTimeout(t.Context(), 80*time.Millisecond)
		defer cancel()
		if _, err := sess.NextEvent(ctx); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected stream to stay stalled without FrameCredit, got %v", err)
		}
	})

	t.Run("delivers >640 KiB intact in exact order with FrameCredit replenishment", func(t *testing.T) {
		client, _ := startWindowedServer(t)
		sess, err := client.AttachWithOptions(t.Context(), TerminalAttachParams{
			Terminal: "t1",
			Cols:     120,
			Rows:     36,
			Observe:  true,
		}, AttachOptions{ManualCredit: true})
		if err != nil {
			t.Fatalf("AttachWithOptions error: %v", err)
		}
		defer sess.Close()

		var got bytes.Buffer
		for {
			ev, err := sess.NextEvent(t.Context())
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				t.Fatalf("NextEvent error after %d bytes: %v", got.Len(), err)
			}
			if ev.Kind == FrameData {
				got.Write(ev.Data)
				if err := sess.SendCredit(uint32(len(ev.Data))); err != nil {
					t.Fatalf("SendCredit error: %v", err)
				}
			}
		}
		if got.Len() <= 512*1024 {
			t.Fatalf("expected >512 KiB payload, got %d bytes", got.Len())
		}
		if !bytes.Equal(got.Bytes(), expected.Bytes()) {
			t.Fatalf("byte mismatch: got %d bytes, want %d bytes", got.Len(), expected.Len())
		}
	})
}
