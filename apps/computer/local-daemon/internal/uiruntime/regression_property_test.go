package uiruntime

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"testing"
	"unicode/utf8"

	"pgregory.net/rapid"
)

// TestPropertyUIRuntimeChildUsableAndOutputWithin verifies commit 87bc233a7
// (uiruntime-utf8-budget-and-child-usability).
func TestPropertyUIRuntimeChildUsableAndOutputWithin(t *testing.T) {
	t.Run("ChildUsableStateMatrix", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			life, cancel := context.WithCancel(context.Background())
			defer cancel()

			nilChild := rapid.Bool().Draw(t, "nilChild")
			sameChild := rapid.Bool().Draw(t, "sameChild")
			invalid := rapid.Bool().Draw(t, "invalid")
			closed := rapid.Bool().Draw(t, "closed")
			lifeCancelled := rapid.Bool().Draw(t, "lifeCancelled")

			if lifeCancelled {
				cancel()
			}

			r := &Runtime{
				life:   life,
				cancel: cancel,
				closed: closed,
			}

			var candidate *child
			if !nilChild {
				candidate = &child{invalid: invalid}
				if sameChild {
					r.child = candidate
				} else {
					r.child = &child{invalid: false}
				}
			}

			want := candidate != nil && r.child == candidate && !candidate.invalid && !r.closed && r.life.Err() == nil
			got := r.childUsable(candidate)
			if got != want {
				t.Fatalf("childUsable=%v want=%v (nil=%v same=%v invalid=%v closed=%v lifeCancelled=%v)",
					got, want, nilChild, sameChild, invalid, closed, lifeCancelled)
			}
		})
	})

	t.Run("HotResetStateGuardAndGeneration", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			life, cancel := context.WithCancel(context.Background())
			defer cancel()

			usableBefore := rapid.Bool().Draw(t, "usableBefore")
			ctxCancelled := rapid.Bool().Draw(t, "ctxCancelled")
			replyType := rapid.SampledFrom([]string{"reset_ok", "fatal", "done"}).Draw(t, "replyType")
			invalidateMidReset := rapid.Bool().Draw(t, "invalidateMidReset")
			closeVsInvalidate := rapid.Bool().Draw(t, "closeVsInvalidate")
			preserveSession := rapid.Bool().Draw(t, "preserveSession")

			pr, pw := io.Pipe()
			defer func() {
				_ = pr.Close()
				_ = pw.Close()
			}()

			c := &child{
				stdin:     pw,
				messages:  make(chan message, 1),
				readError: make(chan error, 1),
				exited:    make(chan struct{}),
			}
			r := &Runtime{
				life:       life,
				cancel:     cancel,
				child:      c,
				generation: 1,
				opts: Options{
					Limits: Limits{MaxProtocolBytes: 64 * 1024},
				},
			}
			if !usableBefore {
				switch rapid.IntRange(0, 3).Draw(t, "unusableReason") {
				case 0:
					c.invalid = true
				case 1:
					r.closed = true
				case 2:
					cancel()
				case 3:
					r.child = &child{}
				}
			}

			callCtx, callCancel := context.WithCancel(context.Background())
			defer callCancel()
			if ctxCancelled {
				callCancel()
			}

			// Drain one newline-terminated reset frame if hotReset attempts to send it.
			go func() {
				buf := make([]byte, 4096)
				n, err := pr.Read(buf)
				if err != nil || n == 0 {
					return
				}
				if invalidateMidReset {
					r.mu.Lock()
					if closeVsInvalidate {
						r.closed = true
					} else {
						c.invalid = true
					}
					r.mu.Unlock()
				}
				c.messages <- message{Type: replyType}
			}()

			startGen := r.Generation()
			ok := r.hotReset(callCtx, c, preserveSession)
			wantOK := usableBefore && !ctxCancelled && replyType == "reset_ok" && !invalidateMidReset
			if ok != wantOK {
				t.Fatalf("hotReset=%v want=%v (usable=%v ctxCancelled=%v reply=%s midInv=%v)",
					ok, wantOK, usableBefore, ctxCancelled, replyType, invalidateMidReset)
			}
			if wantOK && r.Generation() != startGen+1 {
				t.Fatalf("expected generation bump from %d to %d, got %d", startGen, startGen+1, r.Generation())
			}
			if !wantOK && r.Generation() != startGen {
				t.Fatalf("unexpected generation change on failed hotReset: %d -> %d", startGen, r.Generation())
			}
		})
	})

	t.Run("OutputWithinUTF8ByteBudget", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			count := rapid.IntRange(0, 8).Draw(t, "itemCount")
			items := make([]json.RawMessage, 0, count)
			allValid := true
			totalBytes := 0

			for range count {
				isValid := rapid.Bool().Draw(t, "itemValid")
				if isValid {
					// Mix ASCII and multibyte UTF-8 characters (2-, 3-, and 4-byte runes via escapes).
					text := rapid.OneOf(
						rapid.String(),
						rapid.SampledFrom([]string{
							"\u4e2d\u6587\u6d4b\u8bd5",
							"\U0001f680\U0001f525\U0001f4bb",
							"caf\u00e9-\u00fcber-\u2603",
							"",
						}),
					).Draw(t, "jsonText")
					raw, err := json.Marshal(text)
					if err != nil {
						t.Fatalf("marshal json string: %v", err)
					}
					items = append(items, raw)
					totalBytes += len(raw)
				} else {
					bad := rapid.SampledFrom([]string{
						"",
						"{",
						"[1,2,",
						`"unterminated`,
						"undefined",
						"{a:1}",
					}).Draw(t, "invalidJSON")
					items = append(items, json.RawMessage(bad))
					allValid = false
				}
			}

			limit := rapid.OneOf(
				rapid.Just(totalBytes-1),
				rapid.Just(totalBytes),
				rapid.Just(totalBytes+1),
				rapid.IntRange(-4, totalBytes+32),
			).Draw(t, "limit")

			got := outputWithin(items, limit)
			want := allValid && totalBytes <= limit
			if got != want {
				t.Fatalf("outputWithin(totalBytes=%d, allValid=%v, limit=%d) = %v, want %v",
					totalBytes, allValid, limit, got, want)
			}
		})
	})
}

// TestPropertyUIRuntimeExecUTF8BudgetAndInternalErrorReset exercises the live
// QuickJS child with multibyte UTF-8 strings around MaxOutputBytes and verifies
// InternalError/OOM resets bump Generation() (commit 87bc233a7).
func TestPropertyUIRuntimeExecUTF8BudgetAndInternalErrorReset(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node unavailable")
	}

	const maxOutputBytes = 256
	r := nodeRuntime(t, noCalls(t), Limits{
		MaxOutputBytes: maxOutputBytes,
		HeapMiB:        32,
	})

	// Mix in-budget multibyte UTF-8 returns, over-budget multibyte UTF-8 returns,
	// and QuickJS InternalError triggers in one rapid.Check so every path is
	// exercised against the real QuickJS WASM child while keeping total runtime < 3s.
	rapid.Check(t, func(t *rapid.T) {
		unit := rapid.SampledFrom([]string{
			"a",          // 1 UTF-8 byte, 1 UTF-16 code unit
			"\u00e9",     // 2 UTF-8 bytes, 1 UTF-16 code unit
			"\u4e2d",     // 3 UTF-8 bytes, 1 UTF-16 code unit
			"\U0001f680", // 4 UTF-8 bytes, 2 UTF-16 code units
		}).Draw(t, "runeUnit")

		unitBytes := len(unit)
		maxFit := (maxOutputBytes - 2) / unitBytes // 2 bytes for JSON quotes

		// Weight 0..7: in-budget multibyte UTF-8 check (fast, no VM reset)
		// Weight 8: over-budget multibyte UTF-8 check (triggers budget failure + reset)
		// Weight 9: InternalError trigger (forces VM reset & Generation() bump)
		bucket := rapid.IntRange(0, 9).Draw(t, "scenarioBucket")
		switch {
		case bucket <= 7:
			repeatCount := rapid.IntRange(max(1, maxFit-4), maxFit).Draw(t, "inBudgetRepeat")
			payload := strings.Repeat(unit, repeatCount)
			jsonBytes := len(payload) + 2
			if !utf8.ValidString(payload) {
				t.Fatalf("invalid utf8 payload")
			}
			res, err := r.Exec(context.Background(), context.Background(), fmt.Sprintf("return %q;", payload))
			if err != nil {
				t.Fatalf("expected payload of %d UTF-8 JSON bytes (<= %d) to succeed, got err: %v",
					jsonBytes, maxOutputBytes, err)
			}
			if len(res.Value) != jsonBytes {
				t.Fatalf("result JSON length=%d want=%d", len(res.Value), jsonBytes)
			}
		case bucket == 8:
			repeatCount := rapid.IntRange(maxFit+1, maxFit+4).Draw(t, "overBudgetRepeat")
			payload := strings.Repeat(unit, repeatCount)
			jsonBytes := len(payload) + 2
			res, err := r.Exec(context.Background(), context.Background(), fmt.Sprintf("return %q;", payload))
			if err == nil {
				t.Fatalf("expected payload of %d UTF-8 JSON bytes (> %d, utf16len=%d) to fail output budget, got value len=%d",
					jsonBytes, maxOutputBytes, len(payload), len(res.Value))
			}
		default:
			mode := rapid.SampledFrom([]string{"stack_overflow", "throw_internal_error"}).Draw(t, "errorMode")
			beforeGen := r.Generation()
			var code string
			switch mode {
			case "stack_overflow":
				code = `const f = (n) => f(n + 1); return f(0);`
			default:
				code = `const e = new Error("forced"); e.name = "InternalError"; throw e;`
			}
			_, err := r.Exec(context.Background(), context.Background(), code)
			if err == nil {
				t.Fatalf("mode %s unexpectedly succeeded", mode)
			}
			if afterGen := r.Generation(); afterGen <= beforeGen {
				t.Fatalf("mode %s did not bump Generation(): before=%d after=%d", mode, beforeGen, afterGen)
			}
		}
	})
}
