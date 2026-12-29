package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"pgregory.net/rapid"
)

// TestPropertySetupCLIReorderArgsDoubleDash_87bc233a7 covers bug class
// "setup-cli-reorder-args-double-dash" (commit 87bc233a7).
func TestPropertySetupCLIReorderArgsDoubleDash_87bc233a7(t *testing.T) {
	valueFlagNames := []string{"state-dir", "base-dir", "python", "module-dir", "daemon-state-dir", "config"}
	boolFlagNames := []string{"json", "share-gpu", "no-share-gpu", "force", "download-only", "jsonl"}

	t.Run("SetupFlagTakesValueClassification", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			dashes := rapid.SampledFrom([]string{"-", "--", "---"}).Draw(rt, "dashes")
			isVal := rapid.Bool().Draw(rt, "is_val")
			var name string
			if isVal {
				name = rapid.SampledFrom(valueFlagNames).Draw(rt, "val_name")
			} else {
				name = rapid.OneOf(
					rapid.SampledFrom(boolFlagNames),
					rapid.StringMatching(`[a-z]{1,8}`).Filter(func(s string) bool {
						return !slices.Contains(valueFlagNames, s)
					}),
				).Draw(rt, "non_val_name")
			}
			got := setupFlagTakesValue(dashes + name)
			if got != isVal {
				rt.Fatalf("setupFlagTakesValue(%q) = %v, want %v", dashes+name, got, isVal)
			}
		})
	})

	t.Run("ArbitraryTokenSequencesPreserveMultisetPairsAndDoubleDash", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			tokenCount := rapid.IntRange(0, 20).Draw(rt, "token_count")
			args := make([]string, tokenCount)
			for i := range args {
				kind := rapid.IntRange(0, 7).Draw(rt, "tok_kind")
				switch kind {
				case 0:
					args[i] = "--"
				case 1:
					args[i] = "-"
				case 2:
					prefix := rapid.SampledFrom([]string{"-", "--"}).Draw(rt, "vf_pre")
					args[i] = prefix + rapid.SampledFrom(valueFlagNames).Draw(rt, "vf")
				case 3:
					prefix := rapid.SampledFrom([]string{"-", "--"}).Draw(rt, "vfeq_pre")
					args[i] = prefix + rapid.SampledFrom(valueFlagNames).Draw(rt, "vfeq") + "=" + rapid.StringMatching(`[a-z0-9/_-]{0,8}`).Draw(rt, "vfeq_val")
				case 4:
					prefix := rapid.SampledFrom([]string{"-", "--"}).Draw(rt, "bf_pre")
					args[i] = prefix + rapid.SampledFrom(boolFlagNames).Draw(rt, "bf")
				case 5:
					args[i] = "-" + rapid.StringMatching(`[a-z]{1,6}`).Draw(rt, "dash_tok")
				case 6:
					args[i] = "--" + rapid.StringMatching(`[a-z]{1,6}`).Draw(rt, "ddash_tok")
				default:
					args[i] = rapid.StringMatching(`[a-z0-9:._/-]{1,12}`).Draw(rt, "pos")
				}
			}

			got := reorderSetupArgs(args)

			// (a) Exact token multiset preservation including standalone "--".
			if len(got) != len(args) {
				rt.Fatalf("len(reorderSetupArgs(%q)) = %d, want %d", args, len(got), len(args))
			}
			inCounts := make(map[string]int, len(args))
			for _, tok := range args {
				inCounts[tok]++
			}
			outCounts := make(map[string]int, len(got))
			for _, tok := range got {
				outCounts[tok]++
			}
			if !reflect.DeepEqual(inCounts, outCounts) {
				rt.Fatalf("token multiset changed: in=%v out=%v (args=%q got=%q)", inCounts, outCounts, args, got)
			}

			// Model the pre--- flags, pre--- positionals, standalone --, and post--- tokens.
			var expectedFlags []string
			var expectedPrePos []string
			var expectedPost []string
			hasStandaloneDD := false
			type flagPair struct {
				idx int
				flg string
				val string
			}
			var pairs []flagPair

			for i := 0; i < len(args); i++ {
				tok := args[i]
				if tok == "--" {
					hasStandaloneDD = true
					expectedPost = append(expectedPost, args[i+1:]...)
					break
				}
				if strings.HasPrefix(tok, "-") && tok != "-" {
					pairIdx := len(expectedFlags)
					expectedFlags = append(expectedFlags, tok)
					if !strings.Contains(tok, "=") && setupFlagTakesValue(tok) && i+1 < len(args) {
						i++
						expectedFlags = append(expectedFlags, args[i])
						pairs = append(pairs, flagPair{idx: pairIdx, flg: tok, val: args[i]})
					}
					continue
				}
				expectedPrePos = append(expectedPrePos, tok)
			}

			// (c) Every value-taking flag without "=" remains immediately paired with its following operand.
			for _, p := range pairs {
				if p.idx+1 >= len(got) || got[p.idx] != p.flg || got[p.idx+1] != p.val {
					rt.Fatalf("value flag pair broken at %d: want (%q, %q), got=%q (args=%q)", p.idx, p.flg, p.val, got, args)
				}
			}

			// (b) Standalone "--" appears strictly after all pre--- flags and before positionals + post--- tokens in order.
			if hasStandaloneDD {
				ddIdx := len(expectedFlags)
				if ddIdx >= len(got) || got[ddIdx] != "--" {
					rt.Fatalf("standalone -- not placed immediately after pre--- flags at index %d: got=%q (args=%q)", ddIdx, got, args)
				}
				tail := got[ddIdx+1:]
				wantTail := append(slices.Clone(expectedPrePos), expectedPost...)
				if !slices.Equal(tail, wantTail) {
					rt.Fatalf("post--- ordering mismatch: got tail=%q, want=%q (args=%q)", tail, wantTail, args)
				}
				// When there are no pre--- positionals, -- is immediately followed by post--- tokens.
				if len(expectedPrePos) == 0 && !slices.Equal(tail, expectedPost) {
					rt.Fatalf("standalone -- not immediately before post--- tokens: got=%q want=%q", tail, expectedPost)
				}
			} else {
				want := append(slices.Clone(expectedFlags), expectedPrePos...)
				if !slices.Equal(got, want) {
					rt.Fatalf("reordered args without -- mismatch: got=%q want=%q", got, want)
				}
			}
		})
	})

	t.Run("FlagSetNeverReparsesPostDoubleDashTokens", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			var args []string
			var wantPositionals []string
			preItems := rapid.IntRange(0, 6).Draw(rt, "pre_items")
			for range preItems {
				kind := rapid.IntRange(0, 2).Draw(rt, "pre_kind")
				switch kind {
				case 0:
					name := rapid.SampledFrom(valueFlagNames).Draw(rt, "vf")
					val := "/" + rapid.StringMatching(`[a-z0-9_-]{1,8}`).Draw(rt, "vv")
					if rapid.Bool().Draw(rt, "use_eq") {
						args = append(args, "--"+name+"="+val)
					} else {
						args = append(args, "--"+name, val)
					}
				case 1:
					args = append(args, rapid.SampledFrom([]string{"--json", "--share-gpu"}).Draw(rt, "bf"))
				default:
					pos := rapid.StringMatching(`[a-z][a-z0-9:_-]{0,10}`).Draw(rt, "pre_pos")
					args = append(args, pos)
					wantPositionals = append(wantPositionals, pos)
				}
			}
			args = append(args, "--")
			postCount := rapid.IntRange(1, 5).Draw(rt, "post_count")
			for range postCount {
				// Adversarial dash-prefixed tokens after "--" that would fail flag.Parse if "--" were dropped.
				tok := rapid.OneOf(
					rapid.Just("-weird-model"),
					rapid.Just("--nonexistent-flag"),
					rapid.Just("--state-dir"),
					rapid.Just("--"),
					rapid.StringMatching(`-[a-z0-9_-]{1,8}`),
					rapid.StringMatching(`[a-z0-9_-]{1,8}`),
				).Draw(rt, "post_tok")
				args = append(args, tok)
				wantPositionals = append(wantPositionals, tok)
			}

			fs := flag.NewFlagSet("test-setup", flag.ContinueOnError)
			fs.SetOutput(io.Discard)
			var paths setupCLIPaths
			bindSetupPaths(fs, &paths)
			if err := fs.Parse(reorderSetupArgs(args)); err != nil {
				rt.Fatalf("flag.Parse(reorderSetupArgs(%q)) failed: %v", args, err)
			}
			if !slices.Equal(fs.Args(), wantPositionals) {
				rt.Fatalf("parsed positionals = %q, want %q (args=%q)", fs.Args(), wantPositionals, args)
			}
		})
	})
}

type capturedLogEntry struct {
	level   slog.Level
	message string
	attrs   map[string]any
}

type capturingLogHandler struct {
	mu      sync.Mutex
	entries []capturedLogEntry
}

func (h *capturingLogHandler) Enabled(_ context.Context, _ slog.Level) bool { return true }

func (h *capturingLogHandler) Handle(_ context.Context, r slog.Record) error {
	attrs := make(map[string]any)
	r.Attrs(func(a slog.Attr) bool {
		attrs[a.Key] = a.Value.Any()
		return true
	})
	h.mu.Lock()
	h.entries = append(h.entries, capturedLogEntry{level: r.Level, message: r.Message, attrs: attrs})
	h.mu.Unlock()
	return nil
}

func (h *capturingLogHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *capturingLogHandler) WithGroup(string) slog.Handler      { return h }

func (h *capturingLogHandler) reset() {
	h.mu.Lock()
	h.entries = nil
	h.mu.Unlock()
}

func (h *capturingLogHandler) snapshot() []capturedLogEntry {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.entries)
}

func genRuntimeDiagnostic(rt *rapid.T, rtType string) provider.RuntimeDiagnostic {
	status := rapid.SampledFrom([]string{"ready", "error", "not_installed", "unauthenticated"}).Draw(rt, rtType+"_status")
	version := rapid.StringMatching(`[0-9]{1,2}\.[0-9]{1,2}\.[0-9]{1,2}`).Draw(rt, rtType+"_ver")
	modelCount := rapid.IntRange(0, 3).Draw(rt, rtType+"_mcount")
	models := make([]provider.RuntimeModel, modelCount)
	for i := range models {
		models[i] = provider.RuntimeModel{
			ID:    fmt.Sprintf("model-%d", i),
			Label: fmt.Sprintf("Model %d", i),
		}
	}
	var diagErr *provider.DiagnosticError
	if rapid.Bool().Draw(rt, rtType+"_has_err") {
		diagErr = &provider.DiagnosticError{
			Code:    rapid.SampledFrom([]string{"AUTH_TIMEOUT", "PROBE_FAILED", "NOT_FOUND"}).Draw(rt, rtType+"_ecode"),
			Message: rapid.StringMatching(`[a-z ]{3,16}`).Draw(rt, rtType+"_emsg"),
		}
	}
	return provider.RuntimeDiagnostic{
		Type:           rtType,
		Status:         status,
		Protocol:       "acp",
		CheckedAt:      time.Date(2026, 12, 5, 12, 0, rapid.IntRange(0, 59).Draw(rt, rtType+"_sec"), 0, time.UTC),
		Version:        version,
		Models:         models,
		Error:          diagErr,
		ExecutablePath: "/usr/local/bin/" + rtType,
		ExecutionPath:  "/exec/a/" + rtType,
		EntryPath:      "/entry/a/" + rtType,
	}
}

// TestPropertyRuntimeDiagnosticSignatureDedup_9b702999b covers bug class
// "runtime-diagnostic-signature-dedup" (commit 9b702999b).
func TestPropertyRuntimeDiagnosticSignatureDedup_9b702999b(t *testing.T) {
	t.Run("VolatileInvarianceAndSemanticChangeLogLevels", func(t *testing.T) {
		handler := &capturingLogHandler{}
		prevLogger := slog.Default()
		slog.SetDefault(slog.New(handler))
		t.Cleanup(func() { slog.SetDefault(prevLogger) })

		allTypes := []string{"codex", "claude", "pi", "antigravity"}

		rapid.Check(t, func(rt *rapid.T) {
			handler.reset()
			prevCount := rapid.IntRange(1, len(allTypes)-1).Draw(rt, "prev_count")
			previous := make([]provider.RuntimeDiagnostic, prevCount)
			current := make([]provider.RuntimeDiagnostic, 0, len(allTypes))
			wantLevel := make(map[string]slog.Level, len(allTypes))

			for i := range prevCount {
				rtType := allTypes[i]
				base := genRuntimeDiagnostic(rt, rtType)
				previous[i] = base

				next := base
				// Always mutate volatile fields.
				next.CheckedAt = base.CheckedAt.Add(time.Duration(rapid.IntRange(1, 3600).Draw(rt, rtType+"_dt")) * time.Second)
				next.ExecutionPath = fmt.Sprintf("/exec/v%d/%s", rapid.IntRange(1, 99).Draw(rt, rtType+"_ep"), rtType)
				next.EntryPath = fmt.Sprintf("/entry/v%d/%s", rapid.IntRange(1, 99).Draw(rt, rtType+"_np"), rtType)

				// Mutating only volatile fields MUST yield an identical signature.
				if runtimeDiagnosticSignature(base) != runtimeDiagnosticSignature(next) {
					rt.Fatalf("volatile mutation changed runtimeDiagnosticSignature for %s", rtType)
				}

				// Decide whether to also mutate a semantic field.
				changeKind := rapid.IntRange(0, 4).Draw(rt, rtType+"_chg")
				switch changeKind {
				case 0:
					// Unchanged semantic fields -> must log DEBUG, never INFO.
					wantLevel[rtType] = slog.LevelDebug
				case 1:
					if next.Status == "ready" {
						next.Status = "error"
					} else {
						next.Status = "ready"
					}
					wantLevel[rtType] = slog.LevelInfo
				case 2:
					next.Version = next.Version + ".1"
					wantLevel[rtType] = slog.LevelInfo
				case 3:
					next.Models = append(slices.Clone(next.Models), provider.RuntimeModel{ID: "extra-model", Label: "Extra"})
					wantLevel[rtType] = slog.LevelInfo
				default:
					if next.Error == nil {
						next.Error = &provider.DiagnosticError{Code: "NEW_ERR", Message: "boom"}
					} else {
						next.Error = &provider.DiagnosticError{Code: next.Error.Code + "_X", Message: next.Error.Message + "x"}
					}
					wantLevel[rtType] = slog.LevelInfo
				}

				if wantLevel[rtType] == slog.LevelInfo {
					if runtimeDiagnosticSignature(base) == runtimeDiagnosticSignature(next) {
						rt.Fatalf("semantic change kind=%d did not change signature for %s", changeKind, rtType)
					}
				}
				current = append(current, next)
			}

			// Optionally add a brand-new runtime type -> must log INFO.
			if rapid.Bool().Draw(rt, "add_new_type") {
				newType := allTypes[prevCount]
				current = append(current, genRuntimeDiagnostic(rt, newType))
				wantLevel[newType] = slog.LevelInfo
			}

			logChangedRuntimeDiagnostics(previous, current)
			entries := handler.snapshot()
			if len(entries) != len(current) {
				rt.Fatalf("logged %d entries, want %d", len(entries), len(current))
			}
			for _, entry := range entries {
				rtType, _ := entry.attrs["type"].(string)
				want, ok := wantLevel[rtType]
				if !ok {
					rt.Fatalf("unexpected logged runtime type %q", rtType)
				}
				if entry.level != want {
					rt.Fatalf("runtime %q logged at %v, want %v", rtType, entry.level, want)
				}
			}
		})
	})

	t.Run("PublishIfChangedWithPreviousReturnsPriorSnapshot", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			initDiags := []provider.RuntimeDiagnostic{
				genRuntimeDiagnostic(rt, "codex"),
				genRuntimeDiagnostic(rt, "claude"),
			}
			initRuntimes := []string{"codex", "claude"}
			inv, err := newRuntimeInventory(computerconfig.Config{}, nil, initRuntimes, provider.DiscoveryResult{Diagnostics: initDiags}, 1)
			if err != nil {
				rt.Fatalf("newRuntimeInventory: %v", err)
			}
			lastPublished := slices.Clone(initDiags)
			lastRuntimes := slices.Clone(initRuntimes)

			steps := rapid.IntRange(3, 12).Draw(rt, "steps")
			for step := range steps {
				nextDiags := slices.Clone(lastPublished)
				nextRuntimes := slices.Clone(lastRuntimes)

				// Always tick CheckedAt.
				for i := range nextDiags {
					nextDiags[i].CheckedAt = nextDiags[i].CheckedAt.Add(time.Duration(step+1) * time.Minute)
				}
				semanticChange := rapid.Bool().Draw(rt, "semantic_change")
				if semanticChange {
					if rapid.Bool().Draw(rt, "flip_status") {
						if nextDiags[0].Status == "ready" {
							nextDiags[0].Status = "error"
						} else {
							nextDiags[0].Status = "ready"
						}
					} else {
						nextDiags[1].Version = fmt.Sprintf("mutated-%d-%s", step+1, nextDiags[1].Version)
					}
				}

				prev, published, pubErr := inv.publishIfChangedWithPrevious(context.Background(), nextRuntimes, provider.DiscoveryResult{Diagnostics: nextDiags})
				if pubErr != nil {
					rt.Fatalf("publishIfChangedWithPrevious: %v", pubErr)
				}
				if !semanticChange {
					if published || prev != nil {
						rt.Fatalf("volatile-only change unexpectedly published: published=%v prev=%+v", published, prev)
					}
					continue
				}
				if !published {
					rt.Fatalf("semantic change failed to publish")
				}
				if !reflect.DeepEqual(prev, lastPublished) {
					rt.Fatalf("returned previous diagnostics did not match prior published snapshot")
				}
				// Mutating returned previous snapshot must not affect internal state.
				if len(prev) > 0 {
					prev[0].Status = "CORRUPTED"
				}
				lastPublished = slices.Clone(nextDiags)
				lastRuntimes = slices.Clone(nextRuntimes)
			}
		})
	})

	t.Run("ExecutablePathChangeChangesSignatureAndEmitsInfo", func(t *testing.T) {
		handler := &capturingLogHandler{}
		prevLogger := slog.Default()
		slog.SetDefault(slog.New(handler))
		t.Cleanup(func() { slog.SetDefault(prevLogger) })

		rapid.Check(t, func(rt *rapid.T) {
			handler.reset()
			base := genRuntimeDiagnostic(rt, "codex")
			changed := base
			changed.ExecutablePath = base.ExecutablePath + "-alt"
			if runtimeDiagnosticSignature(base) == runtimeDiagnosticSignature(changed) {
				rt.Fatalf("changing ExecutablePath (%q -> %q) did not change runtimeDiagnosticSignature", base.ExecutablePath, changed.ExecutablePath)
			}
			// Wire JSON must still omit ExecutablePath to preserve the redaction boundary.
			wirePayload, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{changed})
			if err != nil {
				rt.Fatalf("DiagnosticsJSON: %v", err)
			}
			if strings.Contains(string(wirePayload), changed.ExecutablePath) {
				rt.Fatalf("DiagnosticsJSON leaked ExecutablePath %q: %s", changed.ExecutablePath, string(wirePayload))
			}
			logChangedRuntimeDiagnostics([]provider.RuntimeDiagnostic{base}, []provider.RuntimeDiagnostic{changed})
			entries := handler.snapshot()
			if len(entries) != 1 || entries[0].level != slog.LevelInfo {
				rt.Fatalf("changing ExecutablePath logged %+v, want 1 INFO entry", entries)
			}
		})
	})
}

// TestPropertyDesktopStdinShutdownReasonPropagation_4fc2b2e5b covers bug class
// "daemon-desktop-stdin-shutdown-reason-propagation" (commit 4fc2b2e5b).
func TestPropertyDesktopStdinShutdownReasonPropagation_4fc2b2e5b(t *testing.T) {
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	rapid.Check(t, func(rt *rapid.T) {
		ch := newDesktopChannel(io.Discard)

		// Seed pending permission channels before starting readWithShutdown.
		pendingCount := rapid.IntRange(0, 5).Draw(rt, "pending_count")
		pendingChans := make(map[string]chan desktopLine, pendingCount)
		pendingIDs := make([]string, pendingCount)
		for i := range pendingCount {
			id := fmt.Sprintf("perm-%d", i)
			pendingIDs[i] = id
			c := make(chan desktopLine, 1)
			pendingChans[id] = c
			ch.pending[id] = c
		}

		answeredIDs := make(map[string]desktopLine)
		wantReason := ""
		var lines []string

		msgCount := rapid.IntRange(0, 20).Draw(rt, "msg_count")
		for step := range msgCount {
			kind := rapid.IntRange(0, 5).Draw(rt, "msg_kind")
			switch kind {
			case 0:
				// hello
				var feats []string
				if rapid.Bool().Draw(rt, "has_perms") {
					feats = []string{desktopPermissionsFeature}
				}
				raw, _ := json.Marshal(desktopLine{Type: "hello", Features: feats})
				lines = append(lines, string(raw))
			case 1:
				// shutdown with empty reason (must NOT overwrite prior non-empty reason)
				raw, _ := json.Marshal(desktopLine{Type: "shutdown", Reason: ""})
				lines = append(lines, string(raw))
			case 2:
				// shutdown with non-empty reason
				reason := rapid.OneOf(
					rapid.Just("desktop_quit_stop_tasks"),
					rapid.StringMatching(`[a-z0-9_.:-]{1,24}`),
				).Draw(rt, "shutdown_reason")
				raw, _ := json.Marshal(desktopLine{Type: "shutdown", Reason: reason})
				lines = append(lines, string(raw))
				wantReason = reason
			case 3:
				// permission.response (either for a live pending ID or an unknown ID)
				targetID := fmt.Sprintf("unknown-%d", step)
				if pendingCount > 0 && rapid.Bool().Draw(rt, "hit_pending") {
					targetID = rapid.SampledFrom(pendingIDs).Draw(rt, "target_pending")
				}
				resp := desktopLine{
					Type:  "permission.response",
					ID:    targetID,
					OK:    rapid.Bool().Draw(rt, "perm_ok"),
					Error: rapid.SampledFrom([]string{"", "busy", "denied"}).Draw(rt, "perm_err"),
				}
				if _, exists := pendingChans[targetID]; exists {
					if _, already := answeredIDs[targetID]; !already {
						answeredIDs[targetID] = resp
					}
				}
				raw, _ := json.Marshal(resp)
				lines = append(lines, string(raw))
			case 4:
				// Malformed JSON line (must be skipped cleanly)
				malformed := rapid.SampledFrom([]string{
					"{bad json",
					"not json at all",
					"",
					"[1, 2, 3]",
					`{"type": 123}`,
				}).Draw(rt, "malformed")
				lines = append(lines, malformed)
			default:
				// Unknown line type carrying a reason field (must be ignored)
				raw, _ := json.Marshal(desktopLine{Type: "other_event", Reason: "must_not_apply"})
				lines = append(lines, string(raw))
			}
		}

		var shutdownCalls atomic.Int32
		var gotReason string
		input := strings.Join(lines, "\n") + "\n"
		ch.readWithShutdown(strings.NewReader(input), func(reason string) {
			shutdownCalls.Add(1)
			gotReason = reason
		})

		if calls := shutdownCalls.Load(); calls != 1 {
			rt.Fatalf("shutdown invoked %d times, want exactly 1", calls)
		}
		if gotReason != wantReason {
			rt.Fatalf("shutdown reason = %q, want %q", gotReason, wantReason)
		}

		ch.mu.Lock()
		isClosed := ch.closed
		remainingPending := len(ch.pending)
		ch.mu.Unlock()
		if !isClosed {
			rt.Fatalf("channel.closed = false after EOF, want true")
		}
		if remainingPending != 0 {
			rt.Fatalf("remaining pending channels = %d after EOF, want 0", remainingPending)
		}

		// Verify every pending channel either received its answer or was closed on EOF.
		for id, pc := range pendingChans {
			if wantResp, answered := answeredIDs[id]; answered {
				select {
				case gotResp, ok := <-pc:
					if !ok {
						rt.Fatalf("answered pending channel %s was closed without response", id)
					}
					if gotResp.ID != wantResp.ID || gotResp.OK != wantResp.OK || gotResp.Error != wantResp.Error {
						rt.Fatalf("pending channel %s response = %+v, want %+v", id, gotResp, wantResp)
					}
				default:
					rt.Fatalf("answered pending channel %s had no buffered response", id)
				}
			} else {
				select {
				case _, ok := <-pc:
					if ok {
						rt.Fatalf("unanswered pending channel %s received unexpected value", id)
					}
				default:
					rt.Fatalf("unanswered pending channel %s was NOT closed on EOF", id)
				}
			}
		}

		// Closed channel must refuse new permission requests.
		if _, err := ch.LingerPermissions(context.Background(), "status", ""); !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
			rt.Fatalf("closed channel LingerPermissions err = %v, want ErrLingerBridgeUnavailable", err)
		}
	})
}
