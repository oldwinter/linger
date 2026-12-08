//go:build windows

package process

import (
	"errors"
	"os"
	"slices"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
	"pgregory.net/rapid"
)

// TestPropertyWindowsInheritedFileHandleLiveRecheckNoTypeCache verifies commits
// fb4365eea (windows-inherited-file-handle-live-recheck-no-type-cache) and
// 4706918f4 (windows-inherited-file-handle-selection-and-recheck).
func TestPropertyWindowsInheritedFileHandleLiveRecheckNoTypeCache(t *testing.T) {
	t.Parallel()

	t.Run("IsClosableInheritedObjectType", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			name := rapid.OneOf(
				rapid.SampledFrom([]string{
					"File", "file", "FILE", "FiLe",
					"Section", "Thread", "Process", "Event", "Mutant",
					"Semaphore", "IoCompletion", "Key", "Token", "Timer",
					"", " File", "File ", "Files",
				}),
				rapid.StringMatching(`^[A-Za-z0-9_ ]{0,16}$`),
			).Draw(t, "objectTypeName")

			got := isClosableInheritedObjectType(name)
			want := strings.EqualFold(name, "File")
			if got != want {
				t.Fatalf("isClosableInheritedObjectType(%q) = %v, want %v", name, got, want)
			}
		})
	})

	t.Run("CloseInheritedWindowsHandlesSelectionAndLiveRecheck", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			type handleBehavior struct {
				flagSeq  [2]uint32
				flagErr  [2]bool
				typeName string
				typeOK   bool
				closeErr bool
			}

			// Generate a pool of handles (some sharing ObjectTypeIndex with distinct live types).
			entryCount := rapid.IntRange(0, 20).Draw(t, "entryCount")
			entries := make([]processHandleTableEntryInfo, 0, entryCount)
			preserved := make(map[windows.Handle]struct{})
			behaviors := make(map[windows.Handle]handleBehavior)

			// Seed preserved handles.
			preservedCount := rapid.IntRange(0, 3).Draw(t, "preservedCount")
			for range preservedCount {
				h := windows.Handle(rapid.IntRange(1, 24).Draw(t, "presH") * 4)
				preserved[h] = struct{}{}
			}

			for range entryCount {
				var hv uintptr
				switch rapid.IntRange(0, 5).Draw(t, "hvKind") {
				case 0:
					hv = 0
				case 1:
					hv = uintptr(windows.InvalidHandle)
				default:
					hv = uintptr(rapid.IntRange(1, 24).Draw(t, "hSlot") * 4)
				}

				attrs := uint32(0)
				if rapid.Bool().Draw(t, "snapInherit") {
					attrs |= objInherit
				}
				if rapid.Bool().Draw(t, "snapProtect") {
					attrs |= objProtectClose
				}
				// Deliberately reuse a small ObjectTypeIndex set (1..3) to catch any type-index caching.
				objTypeIdx := uint32(rapid.IntRange(1, 3).Draw(t, "objTypeIdx"))

				entries = append(entries, processHandleTableEntryInfo{
					HandleValue:      hv,
					ObjectTypeIndex:  objTypeIdx,
					HandleAttributes: attrs,
				})

				h := windows.Handle(hv)
				if _, exists := behaviors[h]; !exists {
					mkFlags := func(label string) uint32 {
						var f uint32
						if rapid.Bool().Draw(t, label+"Inherit") {
							f |= windows.HANDLE_FLAG_INHERIT
						}
						if rapid.Bool().Draw(t, label+"Protect") {
							f |= handleFlagProtectFromClose
						}
						return f
					}
					behaviors[h] = handleBehavior{
						flagSeq:  [2]uint32{mkFlags("live1"), mkFlags("live2")},
						flagErr:  [2]bool{rapid.Bool().Draw(t, "err1"), rapid.Bool().Draw(t, "err2")},
						typeName: rapid.SampledFrom([]string{"File", "file", "Section", "Thread", "Event", "Process", ""}).Draw(t, "liveType"),
						typeOK:   rapid.Bool().Draw(t, "typeOK"),
						closeErr: rapid.Bool().Draw(t, "closeErr"),
					}
				}
			}

			flagCalls := make(map[windows.Handle]int)
			typeCalls := make(map[windows.Handle]int)
			closedCalls := make(map[windows.Handle]int)

			getFlags := func(h windows.Handle) (uint32, error) {
				b := behaviors[h]
				idx := flagCalls[h]
				flagCalls[h] = idx + 1
				if idx > 1 {
					idx = 1
				}
				if b.flagErr[idx] {
					return 0, errors.New("invalid handle")
				}
				return b.flagSeq[idx], nil
			}
			getTypeName := func(h windows.Handle) (string, bool) {
				typeCalls[h]++
				b := behaviors[h]
				return b.typeName, b.typeOK
			}
			closeHandle := func(h windows.Handle) error {
				closedCalls[h]++
				if behaviors[h].closeErr {
					return errors.New("close error")
				}
				return nil
			}

			gotClosed := closeInheritedWindowsHandles(entries, preserved, getFlags, getTypeName, closeHandle)

			// Independently compute expected closes obeying exact selection & live-recheck semantics.
			seen := make(map[windows.Handle]struct{})
			wantAttempts := make(map[windows.Handle]int)
			wantSuccess := 0
			for _, entry := range entries {
				h := windows.Handle(entry.HandleValue)
				if h == 0 || h == windows.InvalidHandle {
					continue
				}
				if _, keep := preserved[h]; keep {
					continue
				}
				if _, dup := seen[h]; dup {
					continue
				}
				seen[h] = struct{}{}
				if !isInheritableSnapshotEntry(entry) {
					continue
				}
				b := behaviors[h]
				live1OK := !b.flagErr[0] && b.flagSeq[0]&windows.HANDLE_FLAG_INHERIT != 0 && b.flagSeq[0]&handleFlagProtectFromClose == 0
				if !live1OK {
					continue
				}
				if typeCalls[h] != 1 {
					t.Fatalf("handle %v: expected exactly 1 live type lookup (no ObjectTypeIndex caching), got %d", h, typeCalls[h])
				}
				if !b.typeOK || !strings.EqualFold(b.typeName, "File") {
					continue
				}
				live2OK := !b.flagErr[1] && b.flagSeq[1]&windows.HANDLE_FLAG_INHERIT != 0 && b.flagSeq[1]&handleFlagProtectFromClose == 0
				if !live2OK {
					continue
				}
				wantAttempts[h] = 1
				if !b.closeErr {
					wantSuccess++
				}
			}

			if gotClosed != wantSuccess {
				t.Fatalf("closeInheritedWindowsHandles returned %d, want %d", gotClosed, wantSuccess)
			}
			for h, n := range closedCalls {
				if wantAttempts[h] != n {
					t.Fatalf("handle %v closed %d times, want %d", h, n, wantAttempts[h])
				}
			}
			for h, n := range wantAttempts {
				if closedCalls[h] != n {
					t.Fatalf("handle %v expected %d close(s), got %d", h, n, closedCalls[h])
				}
			}
		})
	})
}

// TestPropertyWindowsExecIsolatedArgParsingAndCmdFlags verifies commit 4706918f4
// (windows-exec-isolated-arg-parsing-and-cmd-flags).
func TestPropertyWindowsExecIsolatedArgParsingAndCmdFlags(t *testing.T) {
	t.Parallel()

	t.Run("ParseIsolatedExecArgsRoundTripAndRejection", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			detached := rapid.Bool().Draw(t, "detached")
			windowed := rapid.Bool().Draw(t, "windowed")
			noStdio := rapid.Bool().Draw(t, "noStdio")
			allowBreakaway := rapid.Bool().Draw(t, "allowBreakaway")
			hasCwd := rapid.Bool().Draw(t, "hasCwd")
			cwd := ""
			if hasCwd {
				cwd = `C:\work\` + rapid.StringMatching(`^[a-z0-9_-]{1,10}$`).Draw(t, "cwd")
			}

			var argv []string
			if detached {
				argv = append(argv, "--detached")
			}
			if windowed {
				argv = append(argv, "--windowed")
			}
			if noStdio {
				argv = append(argv, "--no-stdio")
			}
			if allowBreakaway {
				argv = append(argv, "--allow-breakaway")
			}
			if hasCwd {
				argv = append(argv, "--cwd", cwd)
			}

			execPath := rapid.SampledFrom([]string{`C:\Tools\app.exe`, "node.exe", `--looks-like-flag`}).Draw(t, "exec")
			childArgCount := rapid.IntRange(0, 5).Draw(t, "childArgCount")
			childArgs := make([]string, 0, childArgCount)
			for range childArgCount {
				childArgs = append(childArgs, rapid.SampledFrom([]string{"--", "--detached", "--cwd", "-v", "", "hello world"}).Draw(t, "childArg"))
			}

			argv = append(argv, "--", execPath)
			argv = append(argv, childArgs...)

			opts, err := ParseIsolatedExecArgs(argv)
			if err != nil {
				t.Fatalf("ParseIsolatedExecArgs(%q) failed: %v", argv, err)
			}
			if opts.Detached != detached || opts.Windowed != windowed || opts.NoStdio != noStdio || opts.AllowBreakaway != allowBreakaway || opts.Cwd != cwd || opts.Executable != execPath || !slices.Equal(opts.Args, childArgs) {
				t.Fatalf("parsed opts mismatch: got %+v", opts)
			}

			// Invalid pre-'--' shapes must always fail.
			badArgv := rapid.SampledFrom([][]string{
				{},
				{"--detached"},
				{"--"},
				{"--", ""},
				{"--cwd"},
				{"--unknown-flag", "--", "app.exe"},
			}).Draw(t, "badArgv")
			if _, err := ParseIsolatedExecArgs(badArgv); err == nil {
				t.Fatalf("ParseIsolatedExecArgs(%q) unexpectedly succeeded", badArgv)
			}
		})
	})

	t.Run("BuildIsolatedExecCommandFlagsMatrix", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			opts := IsolatedExecOptions{
				Executable:     "app.exe",
				Args:           []string{"--version"},
				Cwd:            rapid.SampledFrom([]string{"", `C:\temp`}).Draw(t, "cwd"),
				Detached:       rapid.Bool().Draw(t, "detached"),
				Windowed:       rapid.Bool().Draw(t, "windowed"),
				NoStdio:        rapid.Bool().Draw(t, "noStdio"),
				AllowBreakaway: rapid.Bool().Draw(t, "allowBreakaway"),
			}

			var stdin, stdout, stderr *os.File
			if rapid.Bool().Draw(t, "passInvalidStd") {
				stdin = os.NewFile(uintptr(windows.InvalidHandle), "invalid")
			} else if rapid.Bool().Draw(t, "passValidStd") {
				stdin = os.Stdin
				stdout = os.Stdout
				stderr = os.Stderr
			}

			cmd := BuildIsolatedExecCommand(opts, stdin, stdout, stderr)
			if cmd.SysProcAttr == nil {
				t.Fatalf("SysProcAttr is nil")
			}
			if cmd.Dir != opts.Cwd {
				t.Fatalf("Dir=%q want %q", cmd.Dir, opts.Cwd)
			}

			if opts.NoStdio {
				if !cmd.SysProcAttr.NoInheritHandles {
					t.Fatalf("NoStdio=true must set NoInheritHandles=true")
				}
				if cmd.Stdin != nil || cmd.Stdout != nil || cmd.Stderr != nil {
					t.Fatalf("NoStdio=true must leave stdio nil")
				}
			} else {
				if cmd.SysProcAttr.NoInheritHandles {
					t.Fatalf("NoStdio=false must leave NoInheritHandles=false")
				}
				if stdin != nil && !validStdFile(stdin) && cmd.Stdin != nil {
					t.Fatalf("invalid stdin handle was attached")
				}
			}

			switch {
			case opts.Detached && !opts.Windowed:
				wantFlags := uint32(windows.CREATE_NEW_PROCESS_GROUP | windows.DETACHED_PROCESS)
				if !cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags != wantFlags {
					t.Fatalf("detached+non-windowed: HideWindow=%v flags=%#x want true/%#x", cmd.SysProcAttr.HideWindow, cmd.SysProcAttr.CreationFlags, wantFlags)
				}
			case opts.Detached && opts.Windowed:
				wantFlags := uint32(windows.CREATE_NEW_PROCESS_GROUP)
				if cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags != wantFlags {
					t.Fatalf("detached+windowed: HideWindow=%v flags=%#x want false/%#x", cmd.SysProcAttr.HideWindow, cmd.SysProcAttr.CreationFlags, wantFlags)
				}
			case !opts.Detached && !opts.Windowed:
				wantFlags := uint32(windows.CREATE_NO_WINDOW)
				if !cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags != wantFlags {
					t.Fatalf("foreground+non-windowed: HideWindow=%v flags=%#x want true/%#x", cmd.SysProcAttr.HideWindow, cmd.SysProcAttr.CreationFlags, wantFlags)
				}
			default:
				if cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags != 0 {
					t.Fatalf("foreground+windowed: HideWindow=%v flags=%#x want false/0", cmd.SysProcAttr.HideWindow, cmd.SysProcAttr.CreationFlags)
				}
			}
		})
	})
}
