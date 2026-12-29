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

	// Oversized (>64 KiB) and malformed config.toml must be rejected rather than truncated.
	oversized := append([]byte(`session = "huge"`+"\n# "), bytes.Repeat([]byte("a"), maxConfigTOMLBytes+10)...)
	if _, err := ParseConfigTOML(oversized); !errors.Is(err, ErrConfigTOMLTooLarge) {
		t.Fatalf("expected ErrConfigTOMLTooLarge for >64 KiB config, got %v", err)
	}
	oversizedPath := filepath.Join(home, "oversized.toml")
	if err := os.WriteFile(oversizedPath, oversized, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := ReadConfigTOML(runtime.GOOS, map[string]string{"HOME": home, "HC_CONFIG": oversizedPath}); got.Session != "" {
		t.Fatalf("oversized config.toml must return empty ConfigTOML, got %+v", got)
	}
	malformedPath := filepath.Join(home, "malformed.toml")
	if err := os.WriteFile(malformedPath, []byte("session = \"good\"\n[broken\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := ReadConfigTOML(runtime.GOOS, map[string]string{"HOME": home, "HC_CONFIG": malformedPath}); got.Session != "" {
		t.Fatalf("malformed config.toml must return empty ConfigTOML, got %+v", got)
	}
	// Directory (non-regular) at HC_CONFIG must be rejected cleanly via fstat.
	if got := ReadConfigTOML(runtime.GOOS, map[string]string{"HOME": home, "HC_CONFIG": cfgDir}); got.Session != "" {
		t.Fatalf("non-regular HC_CONFIG must return empty ConfigTOML, got %+v", got)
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
					CoreConfirmed:   true,
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarts.Add(1)
				return nil
			},
			Handoff: func(context.Context, []RetiredHolderTarget) (int, error) { return 0, nil },
		})

		res, err := repairer.Repair(t.Context(), nil)
		if err != nil {
			t.Fatalf("Repair healthy error: %v", err)
		}
		if res.Repaired || !res.AlreadyHealthy || restarts.Load() != 0 {
			t.Fatalf("expected healthy no-op, got %+v restarts=%d", res, restarts.Load())
		}
	})

	t.Run("headless non-Aqua host refuses fail-closed without restarting or arming cooldown", func(t *testing.T) {
		var restarts atomic.Int32
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				return SessionProbeResult{
					Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 1},
					HostManagerName: "Background",
					HostIsGUI:       false,
					CoreConfirmed:   true,
					RetiredHolders:  []RetiredHolderTarget{{PID: 4242, Instance: "h1", Terminals: 1}},
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarts.Add(1)
				return nil
			},
			Handoff: func(context.Context, []RetiredHolderTarget) (int, error) { return 0, nil },
		})

		res, err := repairer.Repair(t.Context(), nil)
		if !errors.Is(err, ErrNonGUISession) {
			t.Fatalf("expected ErrNonGUISession, got err=%v res=%+v", err, res)
		}
		if res.Repaired || restarts.Load() != 0 {
			t.Fatalf("must not restart in Background host session: res=%+v restarts=%d", res, restarts.Load())
		}
		// Second immediate call must still return ErrNonGUISession (not cooldown).
		if _, err := repairer.Repair(t.Context(), nil); !errors.Is(err, ErrNonGUISession) {
			t.Fatalf("non-GUI refusal must not arm cooldown, got %v", err)
		}
	})

	t.Run("unconfirmed or failed post-repair verification never fabricates repaired=true", func(t *testing.T) {
		var afterErr atomic.Bool
		var stillBg atomic.Bool
		var restarted atomic.Bool
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			VerifyAttempts: 2,
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				if !restarted.Load() {
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 1},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
						RetiredHolders:  []RetiredHolderTarget{{PID: 4001, Instance: "old", Terminals: 1}},
					}, nil
				}
				if afterErr.Load() {
					return SessionProbeResult{}, errors.New("probe failed")
				}
				if stillBg.Load() {
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 1},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
					}, nil
				}
				return SessionProbeResult{}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarted.Store(true)
				return nil
			},
			Handoff: func(context.Context, []RetiredHolderTarget) (int, error) { return 0, nil },
		})

		afterErr.Store(true)
		res, err := repairer.Repair(t.Context(), nil)
		if err != nil || res.Repaired || res.Reason != "verification_failed" || res.LoginSession != nil {
			t.Fatalf("failed verification must not fabricate Aqua/repaired: res=%+v err=%v", res, err)
		}
		// Partial/unconfirmed mutation MUST immediately arm cooldown.
		if _, err := repairer.Repair(t.Context(), nil); !errors.Is(err, ErrSessionRepairCooldown) {
			t.Fatalf("expected cooldown immediately after mutated repair, got %v", err)
		}

		// After cooldown expires, still-Background core must report still_background, not repaired=true.
		now = now.Add(61 * time.Second)
		restarted.Store(false)
		afterErr.Store(false)
		stillBg.Store(true)
		res2, err2 := repairer.Repair(t.Context(), nil)
		if err2 != nil || res2.Repaired || res2.Reason != "still_background" || res2.LoginSession == nil || res2.LoginSession.GUI {
			t.Fatalf("still Background core must report still_background: res=%+v err=%v", res2, err2)
		}
	})

	t.Run("partial handoff failure arms cooldown so immediate retry cannot restart twice", func(t *testing.T) {
		var restarts atomic.Int32
		var restarted atomic.Bool
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			VerifyAttempts: 2,
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				if !restarted.Load() {
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 1},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
						RetiredHolders:  []RetiredHolderTarget{{PID: 5001, Instance: "old-1", Terminals: 1, StartTimeSec: 1700000100, HasStartTime: true}},
					}, nil
				}
				return SessionProbeResult{
					Status:          LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 1},
					HostManagerName: "Aqua",
					HostIsGUI:       true,
					CoreConfirmed:   true,
					RetiredHolders:  []RetiredHolderTarget{{PID: 5001, Instance: "old-1", Terminals: 1, StartTimeSec: 1700000100, HasStartTime: true}},
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarts.Add(1)
				restarted.Store(true)
				return nil
			},
			Handoff: func(context.Context, []RetiredHolderTarget) (int, error) {
				return 0, errors.New("EPERM")
			},
		})

		res, err := repairer.Repair(t.Context(), nil)
		if err == nil || res.Repaired || res.Reason != "handoff_partial" {
			t.Fatalf("expected handoff_partial error, got res=%+v err=%v", res, err)
		}
		// Immediate retry must hit cooldown and NEVER restart a second time.
		if _, err := repairer.Repair(t.Context(), nil); !errors.Is(err, ErrSessionRepairCooldown) {
			t.Fatalf("expected cooldown after partial handoff failure, got %v", err)
		}
		if restarts.Load() != 1 {
			t.Fatalf("partial repair must not allow second restart, got restarts=%d", restarts.Load())
		}
	})

	t.Run("Background core in Aqua host restarts, hands off still-retired holders, deduplicates singleflight, enforces 60s cooldown", func(t *testing.T) {
		var restarts atomic.Int32
		var handoffCalls atomic.Int32
		var phase atomic.Int32 // 0=before, 1=after restart (2 still retired), 2=after handoff (0 retired)
		gate := make(chan struct{})

		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			VerifyAttempts: 2,
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				switch phase.Load() {
				case 2:
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 0},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
					}, nil
				case 1:
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 2},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
						RetiredHolders: []RetiredHolderTarget{
							{PID: 2001, Instance: "inst-1", Terminals: 1, StartTimeSec: 1700000201, HasStartTime: true},
							{PID: 2002, Instance: "inst-2", Terminals: 1, StartTimeSec: 1700000202, HasStartTime: true},
						},
					}, nil
				default:
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 2},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
						RetiredHolders: []RetiredHolderTarget{
							{PID: 2001, Instance: "inst-1", Terminals: 1, StartTimeSec: 1700000201, HasStartTime: true},
							{PID: 2002, Instance: "inst-2", Terminals: 1, StartTimeSec: 1700000202, HasStartTime: true},
						},
					}, nil
				}
			},
			Restart: func(context.Context, SessionClient) error {
				restarts.Add(1)
				<-gate
				phase.Store(1)
				return nil
			},
			Handoff: func(_ context.Context, targets []RetiredHolderTarget) (int, error) {
				handoffCalls.Add(1)
				phase.Store(2)
				return len(targets), nil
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
			if errs[i] != nil || !results[i].Repaired || results[i].HandedOffHolders != 2 || results[i].LoginSession == nil || !results[i].LoginSession.GUI {
				t.Fatalf("caller %d got res=%+v err=%v", i, results[i], errs[i])
			}
		}

		// Cooldown active at +30s.
		now = now.Add(30 * time.Second)
		phase.Store(0)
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

	t.Run("P1-1: never signals post-restart-only PID or holder missing continuity fingerprint", func(t *testing.T) {
		var restarted atomic.Bool
		var handoffCalls atomic.Int32
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			VerifyAttempts: 2,
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				if !restarted.Load() {
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 1},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
						// Missing continuity fingerprint (HasStartTime: false).
						RetiredHolders: []RetiredHolderTarget{{PID: 6001, Instance: "inst-a", Terminals: 1, HasStartTime: false}},
					}, nil
				}
				return SessionProbeResult{
					Status:          LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 2},
					HostManagerName: "Aqua",
					HostIsGUI:       true,
					CoreConfirmed:   true,
					RetiredHolders: []RetiredHolderTarget{
						{PID: 6001, Instance: "inst-a", Terminals: 1, HasStartTime: true, StartTimeSec: 1700000601}, // lacked pre-restart fingerprint
						{PID: 6002, Instance: "inst-b", Terminals: 1, HasStartTime: true, StartTimeSec: 1700000602}, // appeared only AFTER restart
					},
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarted.Store(true)
				return nil
			},
			Handoff: func(_ context.Context, targets []RetiredHolderTarget) (int, error) {
				handoffCalls.Add(1)
				return len(targets), nil
			},
		})
		res, err := repairer.Repair(t.Context(), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if handoffCalls.Load() != 0 {
			t.Fatalf("expected 0 handoff calls for uncertain/post-restart-only PIDs, got %d", handoffCalls.Load())
		}
		if res.Repaired || res.Reason != "holders_remaining" {
			t.Fatalf("expected repaired=false reason=holders_remaining, got %+v", res)
		}
	})

	t.Run("P1-1 tail: skipped unverified pre-restart holder never yields repaired=true even when post-restart status reports gui=true and 0 retired holders", func(t *testing.T) {
		var restarted atomic.Bool
		var handoffCalls atomic.Int32
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			VerifyAttempts: 2,
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				if !restarted.Load() {
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 1},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
						LiveTerminals:   1,
						// Pre-restart holder with active terminal lacks verified continuity fingerprint.
						RetiredHolders: []RetiredHolderTarget{{PID: 6201, Instance: "bg-unverified", Terminals: 1, HasStartTime: false}},
					}, nil
				}
				// Post-restart authoritative status reports gui=true and holders=[] (retired_ssh_holders=0).
				return SessionProbeResult{
					Status:          LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 0},
					HostManagerName: "Aqua",
					HostIsGUI:       true,
					CoreConfirmed:   true,
					RetiredHolders:  []RetiredHolderTarget{},
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarted.Store(true)
				return nil
			},
			Handoff: func(_ context.Context, targets []RetiredHolderTarget) (int, error) {
				handoffCalls.Add(1)
				return len(targets), nil
			},
		})
		res, err := repairer.Repair(t.Context(), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if handoffCalls.Load() != 0 {
			t.Fatalf("expected 0 handoff/SIGHUP calls for unverified pre-restart holder, got %d", handoffCalls.Load())
		}
		if res.Repaired || res.Reason != "unverified_holders_skipped" || res.LoginSession == nil || !res.LoginSession.GUI {
			t.Fatalf("expected repaired=false reason=unverified_holders_skipped with Aqua login_session, got %+v", res)
		}
	})

	t.Run("P1-2: incomplete post-restart status omitting holders never returns repaired=true", func(t *testing.T) {
		var restarted atomic.Bool
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			VerifyAttempts: 2,
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				if !restarted.Load() {
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 1},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
						LiveTerminals:   1,
						RetiredHolders:  []RetiredHolderTarget{{PID: 7001, Instance: "bg-1", Terminals: 1, StartTimeSec: 1700000701, HasStartTime: true}},
					}, nil
				}
				// Post-restart hello reports GUI=true, but server.status returned {"live": 1} without holders.
				return SessionProbeResult{
					Status:             LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 0},
					HostManagerName:    "Aqua",
					HostIsGUI:          true,
					CoreConfirmed:      true,
					HoldersUnconfirmed: true,
					LiveTerminals:      1,
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarted.Store(true)
				return nil
			},
			Handoff: func(_ context.Context, targets []RetiredHolderTarget) (int, error) {
				return len(targets), nil
			},
		})
		res, err := repairer.Repair(t.Context(), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Repaired || res.Reason != "verification_failed" || res.LoginSession != nil {
			t.Fatalf("incomplete status must not return repaired=true: %+v", res)
		}
	})

	t.Run("P1-3: delayed restart recovery (>10 polls) succeeds within widened verification window", func(t *testing.T) {
		var restarted atomic.Bool
		var postPolls atomic.Int32
		repairer := NewSessionRepairer(clock, 60*time.Second, SessionRepairOps{
			VerifyAttempts: 20,
			VerifyInterval: 0,
			Detect: func(context.Context, SessionClient) (SessionProbeResult, error) {
				if !restarted.Load() {
					return SessionProbeResult{
						Status:          LoginSessionStatus{GUI: false, ManagerName: "Background", RetiredSSHHolders: 0},
						HostManagerName: "Aqua",
						HostIsGUI:       true,
						CoreConfirmed:   true,
					}, nil
				}
				if postPolls.Add(1) < 12 {
					return SessionProbeResult{}, os.ErrNotExist
				}
				return SessionProbeResult{
					Status:          LoginSessionStatus{GUI: true, ManagerName: "Aqua", RetiredSSHHolders: 0},
					HostManagerName: "Aqua",
					HostIsGUI:       true,
					CoreConfirmed:   true,
				}, nil
			},
			Restart: func(context.Context, SessionClient) error {
				restarted.Store(true)
				return nil
			},
		})
		res, err := repairer.Repair(t.Context(), nil)
		if err != nil || !res.Repaired || res.LoginSession == nil || !res.LoginSession.GUI {
			t.Fatalf("expected delayed recovery to succeed, got res=%+v err=%v", res, err)
		}
	})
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
	eval.Remove("t4")
	if got := eval.CacheLen(); got != 0 {
		t.Fatalf("expected 0 cached entries after Remove, got %d", got)
	}

	// P1-4: Cached bare shell prompt from an earlier idle turn must NEVER clear
	// a real blocked approval that starts 100ms later on a new turn/status, and
	// a failed screen refresh must NEVER fall back to stale prompt text.
	statusMS1 := uint64(1000)
	idlePane := Terminal{
		Address:    "t-approval",
		State:      TerminalStateLive,
		Cwd:        cwd,
		CreatedMS:  5000,
		Turn:       1,
		StatusMS:   &statusMS1,
		Status:     &Status{State: StatusIdle},
		Foreground: &Foreground{Name: "zsh", Cwd: cwd, PID: 700},
	}
	_ = eval.Evaluate(t.Context(), idlePane, func(context.Context, string, uint) (string, error) {
		return "user@mac repo % \n", nil
	})

	now = now.Add(100 * time.Millisecond)
	statusMS2 := uint64(1100)
	approvalPane := Terminal{
		Address:    "t-approval",
		State:      TerminalStateLive,
		Cwd:        cwd,
		CreatedMS:  5000,
		Turn:       2,
		StatusMS:   &statusMS2,
		Status:     &Status{State: StatusBlocked, Msg: "Allow running rm?"},
		Foreground: &Foreground{Name: "zsh", Cwd: cwd, PID: 700},
	}
	var refreshedForApproval int
	approvalRes := eval.Evaluate(t.Context(), approvalPane, func(context.Context, string, uint) (string, error) {
		refreshedForApproval++
		return "Do you want to proceed?\n1. Allow once\n> ", nil
	})
	if refreshedForApproval != 1 || approvalRes.ClearedBlocked {
		t.Fatalf("expected fresh read on turn change and blocked preserved, got refreshed=%d res=%+v", refreshedForApproval, approvalRes)
	}

	// If refresh fails on a new blocked turn, must NEVER reuse old idle prompt.
	statusMS3 := uint64(1200)
	approvalPane3 := approvalPane
	approvalPane3.Turn = 3
	approvalPane3.StatusMS = &statusMS3
	failedRefreshRes := eval.Evaluate(t.Context(), approvalPane3, func(context.Context, string, uint) (string, error) {
		return "", errors.New("read timed out")
	})
	if failedRefreshRes.ClearedBlocked {
		t.Fatalf("failed screen refresh must never clear blocked status")
	}

	// P2-9: Outer JSONL log timestamp must NEVER be picked as reset_at.
	logWithOuterTS := `{"timestamp":"2026-12-25T10:00:00Z","type":"error","message":"usage limit reached"}`
	h := classifyHealthText(logWithOuterTS, "")
	if h.Kind != PaneHealthUsageLimit || h.ResetAt != "" {
		t.Fatalf("outer log timestamp must not be used as reset_at, got %+v", h)
	}
	logWithResetField := `{"timestamp":"2026-12-25T10:00:00Z","reset_at":"2026-12-25T15:00:00Z","message":"usage limit reached"}`
	h2 := classifyHealthText(logWithResetField, "")
	if h2.Kind != PaneHealthUsageLimit || h2.ResetAt != "2026-12-25T15:00:00Z" {
		t.Fatalf("explicit reset_at field should be extracted, got %+v", h2)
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
