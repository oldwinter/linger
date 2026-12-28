//go:build windows

package sandbox

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func useIsolatedWindowsJournalDir(t *testing.T) string {
	t.Helper()
	journalDir := filepath.Join(t.TempDir(), "acl-journal")
	origDirFn := windowsACLJournalDirFn
	windowsACLJournalDirFn = func() (string, error) { return journalDir, nil }
	t.Cleanup(func() {
		windowsACLJournalDirFn = origDirFn
		normDir := normalizeWindowsSealPath(journalDir)
		windowsJournalRecoveryMu.Lock()
		delete(windowsJournalRecoveredDir, normDir)
		windowsJournalRecoveryMu.Unlock()
	})
	return journalDir
}

func TestWindowsParentPinLeasePrecedenceConcurrencyAndRollback(t *testing.T) {
	t.Run("overlapping parent-pin leases are ref-counted", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		f1 := filepath.Join(claudeDir, "settings.json")
		f2 := filepath.Join(claudeDir, "settings.local.json")
		if err := os.WriteFile(f1, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f2, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origF1 := captureExactDACL(t, f1)
		origF2 := captureExactDACL(t, f2)

		appliedA, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{f1},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply A: %v", err)
		}
		appliedB, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{f2},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			appliedA.Cleanup()
			t.Fatalf("Apply B: %v", err)
		}

		appliedA.Cleanup()
		assertExactDACLEqual(t, "f1 restored while Session B holds parent-pin", origF1, captureExactDACL(t, f1))
		if !captureExactDACL(t, claudeDir).Protected {
			appliedB.Cleanup()
			t.Fatal("claudeDir lost parent-pin protection while Session B was still active")
		}
		if err := os.Remove(f2); err == nil {
			appliedB.Cleanup()
			t.Fatal("f2 was removable while Session B still held parent-pin")
		}

		appliedB.Cleanup()
		assertExactDACLEqual(t, "runtimeHome restored after final parent-pin", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored after final parent-pin", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "f2 restored after Session B cleanup", origF2, captureExactDACL(t, f2))
	})

	t.Run("same-path parent-pin then read-only upgrades and downgrades cleanly", func(t *testing.T) {
		root := t.TempDir()
		dir := filepath.Join(root, "shared-dir")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		origDir := captureExactDACL(t, dir)

		pinLease, skipped, err := sealParentPinPathLease(dir)
		if err != nil || skipped {
			t.Fatalf("sealParentPinPathLease: skipped=%v err=%v", skipped, err)
		}
		sib1 := filepath.Join(dir, "sib1.txt")
		if err := os.WriteFile(sib1, []byte("ok"), 0o600); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("expected sibling write under ParentPin: %v", err)
		}
		_ = os.Remove(sib1)

		roLease, skipped, err := sealReadOnlyPathLease(dir)
		if err != nil || skipped {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("sealReadOnlyPathLease upgrade: skipped=%v err=%v", skipped, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "blocked.txt"), []byte("no"), 0o600); err == nil {
			_ = releaseWindowsSealLease(roLease)
			_ = releaseWindowsSealLease(pinLease)
			t.Fatal("expected sibling write blocked after ReadOnly upgrade")
		}

		if err := releaseWindowsSealLease(roLease); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("release ReadOnly lease: %v", err)
		}
		if !captureExactDACL(t, dir).Protected {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatal("expected dir to stay protected in ParentPin mode after ReadOnly downgrade")
		}
		sib2 := filepath.Join(dir, "sib2.txt")
		if err := os.WriteFile(sib2, []byte("ok-after-downgrade"), 0o600); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("expected sibling write after downgrade to ParentPin: %v", err)
		}
		_ = os.Remove(sib2)

		if err := releaseWindowsSealLease(pinLease); err != nil {
			t.Fatalf("release final ParentPin lease: %v", err)
		}
		assertExactDACLEqual(t, "dir after ParentPin -> ReadOnly -> ParentPin -> None", origDir, captureExactDACL(t, dir))
	})

	t.Run("same-path read-only first then parent-pin in both release orders", func(t *testing.T) {
		for _, releaseReadOnlyFirst := range []bool{false, true} {
			name := "release_pin_first"
			if releaseReadOnlyFirst {
				name = "release_readonly_first"
			}
			t.Run(name, func(t *testing.T) {
				root := t.TempDir()
				dir := filepath.Join(root, "ro-first-dir")
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				origDir := captureExactDACL(t, dir)

				roLease, _, err := sealReadOnlyPathLease(dir)
				if err != nil {
					t.Fatalf("sealReadOnlyPathLease: %v", err)
				}
				pinLease, _, err := sealParentPinPathLease(dir)
				if err != nil {
					_ = releaseWindowsSealLease(roLease)
					t.Fatalf("sealParentPinPathLease under active ReadOnly: %v", err)
				}
				if err := os.WriteFile(filepath.Join(dir, "nope1.txt"), []byte("no"), 0o600); err == nil {
					_ = releaseWindowsSealLease(pinLease)
					_ = releaseWindowsSealLease(roLease)
					t.Fatal("acquiring ParentPin weakened active ReadOnly seal")
				}

				if releaseReadOnlyFirst {
					if err := releaseWindowsSealLease(roLease); err != nil {
						_ = releaseWindowsSealLease(pinLease)
						t.Fatalf("release ReadOnly: %v", err)
					}
					sib := filepath.Join(dir, "sib-after-ro.txt")
					if err := os.WriteFile(sib, []byte("ok"), 0o600); err != nil {
						_ = releaseWindowsSealLease(pinLease)
						t.Fatalf("expected sibling write after ReadOnly downgraded to ParentPin: %v", err)
					}
					_ = os.Remove(sib)
					if err := os.Rename(dir, dir+".bak"); err == nil {
						_ = os.Rename(dir+".bak", dir)
						_ = releaseWindowsSealLease(pinLease)
						t.Fatal("dir was renameable while ParentPin was still active")
					}
					if err := releaseWindowsSealLease(pinLease); err != nil {
						t.Fatalf("release final ParentPin: %v", err)
					}
				} else {
					if err := releaseWindowsSealLease(pinLease); err != nil {
						_ = releaseWindowsSealLease(roLease)
						t.Fatalf("release ParentPin under active ReadOnly: %v", err)
					}
					if err := os.WriteFile(filepath.Join(dir, "nope2.txt"), []byte("no"), 0o600); err == nil {
						_ = releaseWindowsSealLease(roLease)
						t.Fatal("releasing ParentPin weakened active ReadOnly seal")
					}
					if err := releaseWindowsSealLease(roLease); err != nil {
						t.Fatalf("release final ReadOnly: %v", err)
					}
				}
				assertExactDACLEqual(t, "dir after mixed ReadOnly/ParentPin", origDir, captureExactDACL(t, dir))
			})
		}
	})

	t.Run("ancestor ReadOnlySweep first then descendant ParentPin does not poison sibling writes", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-sweep-first")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		sibling := filepath.Join(claudeDir, "history.jsonl")
		cred := filepath.Join(claudeDir, ".credentials.json")
		if err := os.WriteFile(settings, []byte(`{"sealed":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(sibling, []byte("initial\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cred, []byte(`{"token":"old"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)
		origSibling := captureExactDACL(t, sibling)

		// 1. Run A acquires ReadOnlySweep on <runtimeHome> FIRST, propagating
		// inherited read-only ACEs down onto unprotected .claude/.
		sweepApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			ReadOnlySweep: true,
			ReadOnlyPaths: []string{runtimeHome},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(sweep): %v", err)
		}

		// 2. While Run A is active, Run B acquires standard Apply (ParentPin on
		// .claude/ and <runtimeHome>, ReadOnly on settings.json).
		stdApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			sweepApplied.Cleanup()
			t.Fatalf("Apply(standard under sweep): %v", err)
		}

		// While Run A is still active, sibling must remain read-only (no hole punched!).
		if err := os.WriteFile(sibling, []byte("should-fail\n"), 0o600); err == nil {
			stdApplied.Cleanup()
			sweepApplied.Cleanup()
			t.Fatal("sibling became writable while ancestor ReadOnlySweep was still active")
		}

		// 3. Run A exits first: <runtimeHome> downgrades to ParentPin and
		// .claude/ transitions to writable ParentPin (NEVER poisoned read-only!).
		sweepApplied.Cleanup()

		// Sibling create, overwrite, and atomic-rename-over-existing MUST succeed!
		if err := os.WriteFile(sibling, []byte("writable-after-sweep\n"), 0o600); err != nil {
			stdApplied.Cleanup()
			t.Fatalf("sibling stayed read-only after ancestor sweep released: %v", err)
		}
		tmpCred := filepath.Join(claudeDir, ".credentials.json.tmp")
		if err := os.WriteFile(tmpCred, []byte(`{"token":"new"}`), 0o600); err != nil {
			stdApplied.Cleanup()
			t.Fatalf("create sibling tmp after ancestor sweep released: %v", err)
		}
		if err := os.Rename(tmpCred, cred); err != nil {
			stdApplied.Cleanup()
			t.Fatalf("atomic replace sibling cred after ancestor sweep released: %v", err)
		}

		// Sealed settings.json must STILL reject unlink and rename!
		if err := os.Remove(settings); err == nil {
			stdApplied.Cleanup()
			t.Fatal("settings.json became removable after ancestor sweep released")
		}
		if err := os.Rename(settings, settings+".bak"); err == nil {
			stdApplied.Cleanup()
			t.Fatal("settings.json became renameable after ancestor sweep released")
		}

		// 4. Run B finishes: exact original baseline DACLs restored everywhere!
		stdApplied.Cleanup()
		assertExactDACLEqual(t, "runtimeHome restored after sweep-first overlap", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored after sweep-first overlap", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings restored after sweep-first overlap", origSettings, captureExactDACL(t, settings))
		assertExactDACLEqual(t, "sibling restored after sweep-first overlap", origSibling, captureExactDACL(t, sibling))
	})

	t.Run("descendant ParentPin first then ancestor ReadOnlySweep in both release orders", func(t *testing.T) {
		for _, releasePinFirst := range []bool{false, true} {
			name := "release_sweep_first"
			if releasePinFirst {
				name = "release_pin_first"
			}
			t.Run(name, func(t *testing.T) {
				root := t.TempDir()
				runtimeHome := filepath.Join(root, "rh-pin-first")
				claudeDir := filepath.Join(runtimeHome, ".claude")
				if err := os.MkdirAll(claudeDir, 0o700); err != nil {
					t.Fatal(err)
				}
				settings := filepath.Join(claudeDir, "settings.json")
				sibling := filepath.Join(claudeDir, "history.jsonl")
				if err := os.WriteFile(settings, []byte(`{"sealed":true}`), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(sibling, []byte("initial\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				origHome := captureExactDACL(t, runtimeHome)
				origClaude := captureExactDACL(t, claudeDir)
				origSettings := captureExactDACL(t, settings)
				origSibling := captureExactDACL(t, sibling)

				stdApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
					WritablePaths: []string{runtimeHome},
					ReadOnlyPaths: []string{settings},
				}, ApplyOptions{RequireEnforcement: true})
				if err != nil {
					t.Fatalf("Apply(standard): %v", err)
				}
				sweepApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
					ReadOnlySweep: true,
					ReadOnlyPaths: []string{runtimeHome},
				}, ApplyOptions{RequireEnforcement: true})
				if err != nil {
					stdApplied.Cleanup()
					t.Fatalf("Apply(sweep): %v", err)
				}

				if err := os.WriteFile(sibling, []byte("blocked-by-sweep\n"), 0o600); err == nil {
					sweepApplied.Cleanup()
					stdApplied.Cleanup()
					t.Fatal("sibling was writable while concurrent ReadOnlySweep was active")
				}

				if releasePinFirst {
					stdApplied.Cleanup()
					if err := os.WriteFile(sibling, []byte("still-blocked\n"), 0o600); err == nil {
						sweepApplied.Cleanup()
						t.Fatal("releasing ParentPin weakened active ReadOnlySweep")
					}
					sweepApplied.Cleanup()
				} else {
					sweepApplied.Cleanup()
					if err := os.WriteFile(sibling, []byte("writable-after-sweep\n"), 0o600); err != nil {
						stdApplied.Cleanup()
						t.Fatalf("sibling remained read-only after sweep downgrade to ParentPin: %v", err)
					}
					if err := os.Remove(settings); err == nil {
						stdApplied.Cleanup()
						t.Fatal("settings.json became removable after sweep downgrade to ParentPin")
					}
					stdApplied.Cleanup()
				}

				assertExactDACLEqual(t, "runtimeHome restored", origHome, captureExactDACL(t, runtimeHome))
				assertExactDACLEqual(t, "claudeDir restored", origClaude, captureExactDACL(t, claudeDir))
				assertExactDACLEqual(t, "settings restored", origSettings, captureExactDACL(t, settings))
				assertExactDACLEqual(t, "sibling restored", origSibling, captureExactDACL(t, sibling))
			})
		}
	})

	t.Run("partial parent-pin failure rolls back sealed files and inner pinned dirs", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-rollback")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"v":1}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)

		injectedErr := errors.New("simulated outer parent-pin failure")
		origPinFn := sealParentPinPathLeaseFn
		sealParentPinPathLeaseFn = func(path string) (windowsSealLease, bool, error) {
			if strings.EqualFold(filepath.Clean(path), filepath.Clean(runtimeHome)) {
				return windowsSealLease{}, false, injectedErr
			}
			return origPinFn(path)
		}
		t.Cleanup(func() { sealParentPinPathLeaseFn = origPinFn })

		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: false})
		if err != nil {
			t.Fatalf("Apply unexpected error: %v", err)
		}
		if applied.Enforced || applied.Backend != BackendNone || !strings.Contains(applied.FallbackReason, injectedErr.Error()) {
			t.Fatalf("unexpected degraded result: %+v", applied)
		}
		assertExactDACLEqual(t, "runtimeHome untouched on rollback", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir rolled back", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings rolled back", origSettings, captureExactDACL(t, settings))
		if err := os.WriteFile(settings, []byte(`{"writable":true}`), 0o600); err != nil {
			t.Fatalf("settings not writable after rollback: %v", err)
		}
	})

	t.Run("mixed 8.3 short and long path aliases pin parent cleanly", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "Long Runtime Home Directory")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"short":"alias"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		srcUTF16, err := windows.UTF16PtrFromString(runtimeHome)
		if err != nil {
			t.Fatal(err)
		}
		buf := make([]uint16, len(runtimeHome)+64)
		n, err := windows.GetShortPathName(srcUTF16, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 || int(n) >= len(buf) {
			t.Skipf("8.3 short names unavailable on test volume: n=%d err=%v", n, err)
		}
		shortRuntimeHome := windows.UTF16ToString(buf[:n])
		if strings.EqualFold(shortRuntimeHome, runtimeHome) {
			t.Skip("8.3 short names disabled on test volume")
		}

		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)

		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{shortRuntimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(short writable + long readOnly): %v", err)
		}
		if err := os.Remove(settings); err == nil {
			applied.Cleanup()
			t.Fatal("settings.json was removable under mixed 8.3 short/long path aliases")
		}
		applied.Cleanup()
		assertExactDACLEqual(t, "claudeDir restored after short/long alias", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings restored after short/long alias", origSettings, captureExactDACL(t, settings))
	})
}

func TestWindowsParentPinDowngradeFailsClosedOnMissingOrMismatchedTarget(t *testing.T) {
	for _, tc := range []struct {
		name    string
		fault   string
		wantErr error
	}{
		{name: "target_missing", fault: "missing", wantErr: os.ErrNotExist},
		{name: "identity_mismatch", fault: "mismatch", wantErr: errSealIdentityMismatch},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, "downgrade-dir")
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			origDir := captureExactDACL(t, dir)

			pinLease, _, err := sealParentPinPathLease(dir)
			if err != nil {
				t.Fatalf("sealParentPinPathLease: %v", err)
			}
			roLease, _, err := sealReadOnlyPathLease(dir)
			if err != nil {
				_ = releaseWindowsSealLease(pinLease)
				t.Fatalf("sealReadOnlyPathLease: %v", err)
			}

			origOpen := openPinnedWindowsTargetFn
			injectFault := true
			openPinnedWindowsTargetFn = func(rawPath string, access uint32) (*pinnedWindowsTarget, error) {
				if injectFault && strings.EqualFold(filepath.Clean(rawPath), filepath.Clean(dir)) {
					if tc.fault == "missing" {
						return nil, &os.PathError{Op: "open target", Path: rawPath, Err: windows.ERROR_FILE_NOT_FOUND}
					}
					return &pinnedWindowsTarget{
						cleanPath: filepath.Clean(rawPath),
						isDir:     true,
						hasFileID: true,
						fileID:    windowsFileIdentity{volumeSerial: 0xDEAD, fileIndexHigh: 0xBEEF, fileIndexLow: 0x1},
					}, nil
				}
				return origOpen(rawPath, access)
			}
			t.Cleanup(func() { openPinnedWindowsTargetFn = origOpen })

			downgradeErr := releaseWindowsSealLease(roLease)
			if !errors.Is(downgradeErr, tc.wantErr) {
				injectFault = false
				_ = releaseWindowsSealLease(pinLease)
				t.Fatalf("downgrade error = %v, want wrapped %v", downgradeErr, tc.wantErr)
			}

			windowsSealMu.Lock()
			st := windowsSealState[roLease.key]
			gotApplied := windowsSealModeNone
			if st != nil {
				gotApplied = st.appliedMode
			}
			windowsSealMu.Unlock()
			if gotApplied != windowsSealModeReadOnly {
				injectFault = false
				_ = releaseWindowsSealLease(pinLease)
				t.Fatalf("failed downgrade falsely updated appliedMode to %s, want read-only", gotApplied)
			}

			injectFault = false
			if err := releaseWindowsSealLease(pinLease); err != nil {
				t.Fatalf("final releaseWindowsSealLease(pinLease): %v", err)
			}
			assertExactDACLEqual(t, "dir restored after final release", origDir, captureExactDACL(t, dir))
		})
	}
}

func TestWindowsACLJournalPersistenceAndCrashRecoveryLiveNTFS(t *testing.T) {
	t.Run("crash_recovery_restores_exact_baseline_and_handles_pid_reuse", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-crash")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"crash":"test"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)

		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply: %v", err)
		}

		store := newWindowsACLJournalStore(journalDir)
		records, listErrs := store.listEntries()
		if len(listErrs) != 0 || len(records) != 3 {
			applied.Cleanup()
			t.Fatalf("expected 3 persisted journal entries while active, got %d (errs=%v)", len(records), listErrs)
		}

		// Live current process entries must NOT be touched by recovery.
		liveSummary, liveErr := recoverWindowsACLLeasesFromDir(journalDir)
		if liveErr != nil {
			applied.Cleanup()
			t.Fatalf("recoverWindowsACLLeasesFromDir(live): %v", liveErr)
		}
		if liveSummary.SkippedLiveOwner != 3 || liveSummary.Recovered != 0 {
			applied.Cleanup()
			t.Fatalf("expected 3 live entries skipped, got %+v", liveSummary)
		}

		// Simulate abrupt daemon crash: drop in-memory lease state (and close
		// pin handles as the Windows kernel does on process exit), then rewrite
		// journal entries with dead/PID-reused owners.
		selfPID, selfCreateTime, err := currentWindowsProcessOwner()
		if err != nil {
			applied.Cleanup()
			t.Fatalf("currentWindowsProcessOwner: %v", err)
		}
		windowsSealMu.Lock()
		for _, rec := range records {
			k := makeWindowsSealKey(rec.entry.CanonicalPath, windowsFileIdentity{
				volumeSerial:  rec.entry.VolumeSerialNumber,
				fileIndexHigh: rec.entry.FileIndexHigh,
				fileIndexLow:  rec.entry.FileIndexLow,
			}, rec.entry.HasFileID)
			if st, ok := windowsSealState[k]; ok {
				st.closePinHandle()
				deleteWindowsSealEntryLocked(k, st)
			}
		}
		windowsSealMu.Unlock()

		for i, rec := range records {
			entry := rec.entry
			if i == 0 {
				// Simulate PID reuse of our own PID with an older creation time.
				entry.OwnerPID = selfPID
				entry.OwnerCreateTime = selfCreateTime - 1
			} else {
				// Non-existent dead PID.
				entry.OwnerPID = 999999
				entry.OwnerCreateTime = 1
			}
			_ = store.removeEntry(rec.filename)
			if _, werr := store.writeEntry(entry); werr != nil {
				t.Fatalf("rewrite simulated crashed journal %s: %v", entry.CanonicalPath, werr)
			}
		}

		recSummary, recErr := recoverWindowsACLLeasesFromDir(journalDir)
		if recErr != nil {
			t.Fatalf("recoverWindowsACLLeasesFromDir(crashed): %v", recErr)
		}
		if recSummary.Recovered != 3 || recSummary.Failed != 0 {
			t.Fatalf("expected 3 recovered entries, got %+v", recSummary)
		}
		if rem, _ := store.listEntries(); len(rem) != 0 {
			t.Fatalf("expected 0 remaining journal entries after crash recovery, got %d", len(rem))
		}
		assertExactDACLEqual(t, "runtimeHome after crash recovery", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir after crash recovery", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings after crash recovery", origSettings, captureExactDACL(t, settings))
		if err := os.WriteFile(settings, []byte(`{"recovered":true}`), 0o600); err != nil {
			t.Fatalf("expected settings writable after crash recovery: %v", err)
		}
	})

	t.Run("crash_recovery_skips_mismatched_file_id_and_reparse_junction_safely", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		store := newWindowsACLJournalStore(journalDir)
		root := t.TempDir()

		// 1. Replacement file with a different NTFS File-ID must never be mutated.
		replaced := filepath.Join(root, "replaced.json")
		if err := os.WriteFile(replaced, []byte(`{"new":"owner"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origReplacedDACL := captureExactDACL(t, replaced)
		if _, err := store.writeEntry(windowsACLJournalEntry{
			Version:            windowsACLJournalSchemaVersion,
			CanonicalPath:      replaced,
			NormalizedPath:     normalizeWindowsSealPath(replaced),
			IsDir:              false,
			HasFileID:          true,
			VolumeSerialNumber: 0xDEADBEEF,
			FileIndexHigh:      0x00001234,
			FileIndexLow:       0x56789ABC,
			OrigSDDL:           "D:P(A;;FA;;;SY)",
			WasProtected:       true,
			OwnerPID:           999998,
			OwnerCreateTime:    1,
		}); err != nil {
			t.Fatalf("write mismatch journal: %v", err)
		}

		// 2. Directory junction at recorded path must never mutate outside target.
		outsideDir := filepath.Join(root, "outside-target")
		if err := os.MkdirAll(outsideDir, 0o700); err != nil {
			t.Fatal(err)
		}
		origOutsideDACL := captureExactDACL(t, outsideDir)
		junctionDir := filepath.Join(root, "swapped-dir")
		if out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", junctionDir, outsideDir).CombinedOutput(); err != nil {
			t.Fatalf("mklink /J failed: %v (%s)", err, out)
		}
		if _, err := store.writeEntry(windowsACLJournalEntry{
			Version:            windowsACLJournalSchemaVersion,
			CanonicalPath:      junctionDir,
			NormalizedPath:     normalizeWindowsSealPath(junctionDir),
			IsDir:              true,
			HasFileID:          true,
			VolumeSerialNumber: 0x11112222,
			FileIndexHigh:      0x00003333,
			FileIndexLow:       0x44445555,
			OrigSDDL:           "D:P(A;OICI;FA;;;SY)",
			WasProtected:       true,
			OwnerPID:           999997,
			OwnerCreateTime:    1,
		}); err != nil {
			t.Fatalf("write junction journal: %v", err)
		}

		summary, err := recoverWindowsACLLeasesFromDir(journalDir)
		if err != nil {
			t.Fatalf("recoverWindowsACLLeasesFromDir(mismatch/junction): %v", err)
		}
		if summary.CleanedMismatch != 2 || summary.Recovered != 0 || summary.Failed != 0 {
			t.Fatalf("expected 2 cleaned mismatches, got %+v", summary)
		}
		assertExactDACLEqual(t, "replaced file untouched", origReplacedDACL, captureExactDACL(t, replaced))
		assertExactDACLEqual(t, "outside junction target untouched", origOutsideDACL, captureExactDACL(t, outsideDir))
		if rem, _ := store.listEntries(); len(rem) != 0 {
			t.Fatalf("expected 0 stale journal entries remaining, got %d", len(rem))
		}
	})
}
