//go:build !windows

package control

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// startOwner runs a process that leads its own session, like the Daemon, and
// records it as the state directory's owner.
func startOwner(t *testing.T, stateDirectory string) (*exec.Cmd, processRecord) {
	t.Helper()
	child := exec.Command("/bin/sh", "-c", "sleep 30 & sleep 30; wait")
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { _ = child.Wait(); close(done) }()
	var record processRecord
	t.Cleanup(func() {
		select {
		case <-done:
			return
		default:
		}
		// Reuse the owner generation check, never signal a stale numeric PGID.
		if record.PID > 1 && record.StartTime != "" {
			if err := terminateProcessGroup(context.Background(), record, time.Second, time.Second); err != nil {
				t.Errorf("fixture teardown: %v", err)
			}
		}
		<-done
	})
	deadline := time.Now().Add(5 * time.Second)
	for {
		table, err := readProcessTable(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if found, ok := find(table, child.Process.Pid); ok && found.ProcessGroupID == child.Process.Pid {
			record = found
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("owner process did not appear")
		}
		time.Sleep(20 * time.Millisecond)
	}
	return child, record
}

func writeTestOwner(t *testing.T, stateDirectory string, record processRecord) {
	t.Helper()
	owner := Owner{PID: record.PID, ProcessGroupID: record.ProcessGroupID, StartTime: record.StartTime, Nonce: "owner-nonce"}
	if err := writeOwner(filepath.Join(stateDirectory, lockDirectoryName), owner); err != nil {
		t.Fatal(err)
	}
}

func TestStopOwnerTerminatesTheRecordedDaemonGroup(t *testing.T) {
	state := t.TempDir()
	if stopped, err := OwnerStopped(context.Background(), state); err != nil || !stopped {
		t.Fatalf("no owner: stopped=%v err=%v", stopped, err)
	}
	if found, err := StopOwner(context.Background(), state); err != nil || found {
		t.Fatalf("no owner: found=%v err=%v", found, err)
	}
	child, record := startOwner(t, state)
	writeTestOwner(t, state, record)
	if stopped, err := OwnerStopped(context.Background(), state); err != nil || stopped {
		t.Fatalf("live owner: stopped=%v err=%v", stopped, err)
	}
	if found, err := StopOwner(context.Background(), state); err != nil || !found {
		t.Fatalf("stop: found=%v err=%v", found, err)
	}
	if err := syscall.Kill(-child.Process.Pid, 0); err == nil {
		t.Fatal("owner process group survived")
	}
	if stopped, err := OwnerStopped(context.Background(), state); err != nil || !stopped {
		t.Fatalf("after stop: stopped=%v err=%v", stopped, err)
	}
}

func TestStopOwnerNeverSignalsAReusedProcessGeneration(t *testing.T) {
	state := t.TempDir()
	child, record := startOwner(t, state)
	record.StartTime = "another generation"
	writeTestOwner(t, state, record)
	if found, err := StopOwner(context.Background(), state); err != nil || !found {
		t.Fatalf("found=%v err=%v", found, err)
	}
	if err := syscall.Kill(child.Process.Pid, 0); err != nil {
		t.Fatalf("a different process generation was signalled: %v", err)
	}
}

func TestOwnerRecordMustBePrivate(t *testing.T) {
	state := t.TempDir()
	_, record := startOwner(t, state)
	writeTestOwner(t, state, record)
	if err := os.Chmod(filepath.Join(state, lockDirectoryName, ownerFileName), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OwnerStopped(context.Background(), state); err == nil {
		t.Fatal("a readable owner record was trusted")
	}
}

type recordedSignal struct {
	target int
	signal syscall.Signal
}

func TestOwnerOwnershipDecisionsWithDeniedAndHiddenPIDs(t *testing.T) {
	t.Parallel()

	expected := processRecord{PID: 100, ParentPID: 1, ProcessGroupID: 100, State: "S", StartTime: "gen-1"}
	owner := Owner{PID: 100, ProcessGroupID: 100, StartTime: "gen-1", Nonce: "nonce-1"}
	absentProbe := func(int) error { return syscall.ESRCH }
	absentLookupPGID := func(int) (int, error) { return 0, syscall.ESRCH }

	t.Run("denied owner PID fails closed with no signals", func(t *testing.T) {
		t.Parallel()
		table := processTable{
			deniedPIDs: map[int]struct{}{100: {}},
		}
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) { return table, nil },
			absentProbe,
			absentProbe,
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when owner PID is denied, got nil")
		}
		if len(signals) != 0 {
			t.Fatalf("expected zero signals on denied owner PID, got %+v", signals)
		}

		stopped, err := ownerStoppedWith(
			context.Background(),
			owner,
			func(context.Context) (processTable, error) { return table, nil },
			absentProbe,
			absentProbe,
		)
		if err == nil || stopped {
			t.Fatalf("ownerStoppedWith(denied owner) = (%v, %v), want (false, non-nil error)", stopped, err)
		}
	})

	t.Run("hidden foreign owner PID returning EPERM fails closed on stop and reports alive on status", func(t *testing.T) {
		t.Parallel()
		table := processTable{}
		probePID := func(pid int) error {
			if pid == 100 {
				return syscall.EPERM
			}
			return syscall.ESRCH
		}
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) { return table, nil },
			probePID,
			absentProbe,
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when owner PID probe returns EPERM, got nil")
		}
		if len(signals) != 0 {
			t.Fatalf("expected zero signals on hidden EPERM owner PID, got %+v", signals)
		}

		stopped, err := ownerStoppedWith(
			context.Background(),
			owner,
			func(context.Context) (processTable, error) { return table, nil },
			probePID,
			absentProbe,
		)
		if err != nil || stopped {
			t.Fatalf("ownerStoppedWith(hidden EPERM owner) = (%v, %v), want (false, nil)", stopped, err)
		}
	})

	t.Run("missing expected PID with successful probe fails closed on stop and reports alive on status", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name       string
			probeGroup func(int) error
		}{
			{
				name:       "live group",
				probeGroup: func(int) error { return nil },
			},
			{
				name:       "old group gone",
				probeGroup: absentProbe,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				table := processTable{}
				probePID := func(pid int) error {
					if pid == 100 {
						return nil
					}
					return syscall.ESRCH
				}
				var signals []recordedSignal
				err := terminateProcessGroupWith(
					context.Background(),
					expected,
					100*time.Millisecond,
					100*time.Millisecond,
					func(context.Context) (processTable, error) { return table, nil },
					probePID,
					tc.probeGroup,
					absentLookupPGID,
					func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
				)
				if err == nil {
					t.Fatal("expected error when omitted expected PID probe succeeds, got nil")
				}
				if len(signals) != 0 {
					t.Fatalf("expected zero signals on omitted live expected PID, got %+v", signals)
				}

				stopped, err := ownerStoppedWith(
					context.Background(),
					owner,
					func(context.Context) (processTable, error) { return table, nil },
					probePID,
					tc.probeGroup,
				)
				if err != nil || stopped {
					t.Fatalf("ownerStoppedWith(omitted live PID) = (%v, %v), want (false, nil)", stopped, err)
				}
			})
		}
	})

	t.Run("wrapped ENOENT for expected PID with successful probe fails closed via real scanner", func(t *testing.T) {
		t.Parallel()
		readTable := func(ctx context.Context) (processTable, error) {
			return readLinuxProcessTableWith(
				ctx,
				func() ([]os.DirEntry, error) {
					return []os.DirEntry{fakeProcDirEntry{name: "100"}}, nil
				},
				func(path string) ([]byte, error) {
					return nil, &os.PathError{Op: "open", Path: path, Err: syscall.ENOENT}
				},
			)
		}
		probePID := func(pid int) error {
			if pid == 100 {
				return nil
			}
			return syscall.ESRCH
		}
		probeGroup := func(int) error { return nil }
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			readTable,
			probePID,
			probeGroup,
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when ENOENT-skipped PID still probes alive, got nil")
		}
		if len(signals) != 0 {
			t.Fatalf("expected zero signals, got %+v", signals)
		}

		stopped, err := ownerStoppedWith(context.Background(), owner, readTable, probePID, probeGroup)
		if err != nil || stopped {
			t.Fatalf("ownerStoppedWith(ENOENT + live probe) = (%v, %v), want (false, nil)", stopped, err)
		}
	})

	t.Run("missing tracked child on subsequent scan with successful probe fails closed", func(t *testing.T) {
		t.Parallel()
		child := processRecord{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"}
		scans := []processTable{
			{processes: []processRecord{expected, child}},
			{processes: []processRecord{expected, child}},
			{},
		}
		scanIdx := 0
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			200*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				if scanIdx >= len(scans) {
					return scans[len(scans)-1], nil
				}
				table := scans[scanIdx]
				scanIdx++
				return table, nil
			},
			func(pid int) error {
				if pid == 101 {
					return nil
				}
				return syscall.ESRCH
			},
			func(int) error { return nil },
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when missing tracked child still probes alive, got nil")
		}
		if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
			t.Fatalf("expected only initial SIGTERM to -100 before scan 3 failed closed, got %+v", signals)
		}
	})

	t.Run("unreadable group survivor initially orphaned fails closed via real scanner", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name     string
			groupErr error
		}{
			{name: "group probe nil", groupErr: nil},
			{name: "group probe EPERM", groupErr: syscall.EPERM},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				readTable := func(ctx context.Context) (processTable, error) {
					return readLinuxProcessTableWith(
						ctx,
						func() ([]os.DirEntry, error) {
							return []os.DirEntry{
								fakeProcDirEntry{name: "100"},
								fakeProcDirEntry{name: "101"},
							}, nil
						},
						func(path string) ([]byte, error) {
							switch path {
							case "/proc/100/stat":
								return nil, &os.PathError{Op: "read", Path: path, Err: syscall.ESRCH}
							case "/proc/101/stat":
								return nil, &os.PathError{Op: "open", Path: path, Err: syscall.EACCES}
							default:
								return nil, syscall.ENOENT
							}
						},
					)
				}
				probeGroup := func(int) error { return tc.groupErr }
				var signals []recordedSignal
				err := terminateProcessGroupWith(
					context.Background(),
					expected,
					100*time.Millisecond,
					100*time.Millisecond,
					readTable,
					absentProbe,
					probeGroup,
					func(pid int) (int, error) {
						if pid == 101 {
							return 100, nil
						}
						return 0, syscall.ESRCH
					},
					func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
				)
				if err == nil {
					t.Fatal("expected error when unreadable group member keeps recorded group alive, got nil")
				}
				if len(signals) != 0 {
					t.Fatalf("expected zero signals to unverified group, got %+v", signals)
				}

				stopped, err := ownerStoppedWith(context.Background(), owner, readTable, absentProbe, probeGroup)
				if err != nil || stopped {
					t.Fatalf("ownerStoppedWith(unreadable group survivor) = (%v, %v), want (false, nil)", stopped, err)
				}
			})
		}
	})

	t.Run("unreadable group survivor after initial TERM fails closed without unverified extra signals", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name     string
			groupErr error
		}{
			{name: "group probe nil", groupErr: nil},
			{name: "group probe EPERM", groupErr: syscall.EPERM},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				scanIdx := 0
				readTable := func(ctx context.Context) (processTable, error) {
					idx := scanIdx
					scanIdx++
					return readLinuxProcessTableWith(
						ctx,
						func() ([]os.DirEntry, error) {
							return []os.DirEntry{
								fakeProcDirEntry{name: "100"},
								fakeProcDirEntry{name: "101"},
							}, nil
						},
						func(path string) ([]byte, error) {
							switch path {
							case "/proc/100/stat":
								if idx < 2 {
									return validLinuxProcStat(100, "daemon", "S", 1, 100, "gen-1"), nil
								}
								return nil, &os.PathError{Op: "read", Path: path, Err: syscall.ESRCH}
							case "/proc/101/stat":
								return nil, &os.PathError{Op: "open", Path: path, Err: syscall.EACCES}
							default:
								return nil, syscall.ENOENT
							}
						},
					)
				}
				var signals []recordedSignal
				err := terminateProcessGroupWith(
					context.Background(),
					expected,
					60*time.Millisecond,
					60*time.Millisecond,
					readTable,
					absentProbe,
					func(int) error { return tc.groupErr },
					func(pid int) (int, error) {
						if pid == 101 {
							return 100, nil
						}
						return 0, syscall.ESRCH
					},
					func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
				)
				if err == nil {
					t.Fatal("expected error when unreadable child survives after TERM, got nil")
				}
				if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
					t.Fatalf("expected only initial SIGTERM to -100 and zero unverified signals, got %+v", signals)
				}
			})
		}
	})

	t.Run("mixed zombie and always-denied live member fails closed at initial and post-TERM exits", func(t *testing.T) {
		t.Parallel()
		statErrors := []struct {
			name string
			err  error
		}{
			{name: "EACCES", err: syscall.EACCES},
			{name: "EPERM", err: syscall.EPERM},
		}
		lookupModes := []struct {
			name   string
			lookup func(int) (int, error)
		}{
			{
				name: "lookupPGID matches recorded group",
				lookup: func(pid int) (int, error) {
					if pid == 101 {
						return 100, nil
					}
					return 0, syscall.ESRCH
				},
			},
			{
				name: "lookupPGID returns EPERM",
				lookup: func(pid int) (int, error) {
					if pid == 101 {
						return 0, syscall.EPERM
					}
					return 0, syscall.ESRCH
				},
			},
		}

		for _, statTC := range statErrors {
			for _, lookupTC := range lookupModes {
				t.Run("initial_"+statTC.name+"_"+lookupTC.name, func(t *testing.T) {
					t.Parallel()
					readTable := func(ctx context.Context) (processTable, error) {
						return readLinuxProcessTableWith(
							ctx,
							func() ([]os.DirEntry, error) {
								return []os.DirEntry{
									fakeProcDirEntry{name: "100"},
									fakeProcDirEntry{name: "101"},
									fakeProcDirEntry{name: "102"},
								}, nil
							},
							func(path string) ([]byte, error) {
								switch path {
								case "/proc/100/stat":
									return nil, &os.PathError{Op: "read", Path: path, Err: syscall.ESRCH}
								case "/proc/101/stat":
									return nil, &os.PathError{Op: "open", Path: path, Err: statTC.err}
								case "/proc/102/stat":
									return validLinuxProcStat(102, "defunct-child", "Z", 1, 100, "zombie-1"), nil
								default:
									return nil, syscall.ENOENT
								}
							},
						)
					}
					probeGroup := func(int) error { return nil }
					var signals []recordedSignal
					err := terminateProcessGroupWith(
						context.Background(),
						expected,
						60*time.Millisecond,
						60*time.Millisecond,
						readTable,
						absentProbe,
						probeGroup,
						lookupTC.lookup,
						func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
					)
					if err == nil {
						t.Fatal("expected error when zombie shares group with always-denied survivor, got nil")
					}
					if len(signals) != 0 {
						t.Fatalf("expected zero signals on unverified mixed group, got %+v", signals)
					}

					stopped, err := ownerStoppedWith(context.Background(), owner, readTable, absentProbe, probeGroup)
					if err != nil || stopped {
						t.Fatalf("ownerStoppedWith(mixed zombie + denied) = (%v, %v), want (false, nil)", stopped, err)
					}
				})

				t.Run("post_TERM_"+statTC.name+"_"+lookupTC.name, func(t *testing.T) {
					t.Parallel()
					scanIdx := 0
					readTable := func(ctx context.Context) (processTable, error) {
						idx := scanIdx
						scanIdx++
						return readLinuxProcessTableWith(
							ctx,
							func() ([]os.DirEntry, error) {
								return []os.DirEntry{
									fakeProcDirEntry{name: "100"},
									fakeProcDirEntry{name: "101"},
									fakeProcDirEntry{name: "102"},
								}, nil
							},
							func(path string) ([]byte, error) {
								switch path {
								case "/proc/100/stat":
									if idx < 2 {
										return validLinuxProcStat(100, "daemon", "S", 1, 100, "gen-1"), nil
									}
									return nil, &os.PathError{Op: "read", Path: path, Err: syscall.ESRCH}
								case "/proc/101/stat":
									return nil, &os.PathError{Op: "open", Path: path, Err: statTC.err}
								case "/proc/102/stat":
									return validLinuxProcStat(102, "defunct-child", "Z", 1, 100, "zombie-1"), nil
								default:
									return nil, syscall.ENOENT
								}
							},
						)
					}
					probeGroup := func(int) error { return nil }
					var signals []recordedSignal
					err := terminateProcessGroupWith(
						context.Background(),
						expected,
						60*time.Millisecond,
						60*time.Millisecond,
						readTable,
						absentProbe,
						probeGroup,
						lookupTC.lookup,
						func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
					)
					if err == nil {
						t.Fatal("expected error when zombie + denied survivor remain after TERM, got nil")
					}
					if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
						t.Fatalf("expected only initial SIGTERM to -100 and zero unverified signals, got %+v", signals)
					}

					stopped, err := ownerStoppedWith(context.Background(), owner, readTable, absentProbe, probeGroup)
					if err != nil || stopped {
						t.Fatalf("ownerStoppedWith(post-TERM mixed zombie + denied) = (%v, %v), want (false, nil)", stopped, err)
					}
				})
			}
		}

		t.Run("transient denied survivor exits during post-TERM rescan with zombie remaining", func(t *testing.T) {
			t.Parallel()
			zombie := processRecord{PID: 102, ParentPID: 1, ProcessGroupID: 100, State: "Z", StartTime: "zombie-1"}
			scans := []processTable{
				{processes: []processRecord{expected, zombie}, deniedPIDs: map[int]struct{}{101: {}}},
				{processes: []processRecord{expected, zombie}, deniedPIDs: map[int]struct{}{101: {}}},
				{processes: []processRecord{zombie}, deniedPIDs: map[int]struct{}{101: {}}},
				{processes: []processRecord{zombie}, deniedPIDs: map[int]struct{}{101: {}}},
			}
			scanIdx := 0
			lookups := 0
			var signals []recordedSignal
			err := terminateProcessGroupWith(
				context.Background(),
				expected,
				300*time.Millisecond,
				100*time.Millisecond,
				func(context.Context) (processTable, error) {
					if scanIdx >= len(scans) {
						return scans[len(scans)-1], nil
					}
					table := scans[scanIdx]
					scanIdx++
					return table, nil
				},
				absentProbe,
				func(int) error { return nil },
				func(pid int) (int, error) {
					if pid == 101 {
						lookups++
						if lookups == 1 {
							return 100, nil
						}
						return 0, syscall.ESRCH
					}
					return 0, syscall.ESRCH
				},
				func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
			)
			if err != nil {
				t.Fatalf("expected transient denied survivor settling to ESRCH to succeed, got %v", err)
			}
			if lookups != 2 {
				t.Fatalf("expected 2 lookupPGID calls (match then ESRCH), got %d", lookups)
			}
			if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
				t.Fatalf("expected single SIGTERM to -100, got %+v", signals)
			}
		})
	})

	t.Run("transient unverified group after TERM succeeds once group probe reports ESRCH", func(t *testing.T) {
		t.Parallel()
		scans := []processTable{
			{processes: []processRecord{expected}, deniedPIDs: map[int]struct{}{101: {}}},
			{processes: []processRecord{expected}, deniedPIDs: map[int]struct{}{101: {}}},
			{deniedPIDs: map[int]struct{}{101: {}}},
			{deniedPIDs: map[int]struct{}{101: {}}},
		}
		scanIdx := 0
		groupProbes := 0
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			300*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				if scanIdx >= len(scans) {
					return scans[len(scans)-1], nil
				}
				table := scans[scanIdx]
				scanIdx++
				return table, nil
			},
			absentProbe,
			func(int) error {
				groupProbes++
				if groupProbes == 1 {
					return nil
				}
				return syscall.ESRCH
			},
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err != nil {
			t.Fatalf("expected transient group probe to settle on ESRCH, got %v", err)
		}
		if groupProbes != 2 {
			t.Fatalf("expected 2 group probes (nil then ESRCH), got %d", groupProbes)
		}
		if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
			t.Fatalf("expected single SIGTERM to -100, got %+v", signals)
		}
	})

	t.Run("unrelated denied PID with absent recorded group succeeds via real scanner", func(t *testing.T) {
		t.Parallel()
		readTable := func(ctx context.Context) (processTable, error) {
			return readLinuxProcessTableWith(
				ctx,
				func() ([]os.DirEntry, error) {
					return []os.DirEntry{
						fakeProcDirEntry{name: "100"},
						fakeProcDirEntry{name: "101"},
					}, nil
				},
				func(path string) ([]byte, error) {
					switch path {
					case "/proc/100/stat":
						return nil, &os.PathError{Op: "read", Path: path, Err: syscall.ESRCH}
					case "/proc/101/stat":
						return nil, &os.PathError{Op: "open", Path: path, Err: syscall.EACCES}
					default:
						return nil, syscall.ENOENT
					}
				},
			)
		}
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			readTable,
			absentProbe,
			absentProbe,
			func(int) (int, error) { return 0, syscall.EPERM },
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err != nil {
			t.Fatalf("expected unrelated denied PID with absent group to succeed, got %v", err)
		}
		if len(signals) != 0 {
			t.Fatalf("expected zero signals, got %+v", signals)
		}

		stopped, err := ownerStoppedWith(context.Background(), owner, readTable, absentProbe, absentProbe)
		if err != nil || !stopped {
			t.Fatalf("ownerStoppedWith(unrelated denied + absent group) = (%v, %v), want (true, nil)", stopped, err)
		}
	})

	t.Run("unexpected probe errors propagate conservatively", func(t *testing.T) {
		t.Parallel()
		for _, unexpectedErr := range []error{syscall.EINVAL, syscall.EIO} {
			table := processTable{}
			var signals []recordedSignal
			if err := terminateProcessGroupWith(
				context.Background(),
				expected,
				100*time.Millisecond,
				100*time.Millisecond,
				func(context.Context) (processTable, error) { return table, nil },
				func(int) error { return unexpectedErr },
				absentProbe,
				absentLookupPGID,
				func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
			); err == nil || len(signals) != 0 {
				t.Fatalf("probePID=%v: expected error with 0 signals, got err=%v signals=%+v", unexpectedErr, err, signals)
			}
			if stopped, err := ownerStoppedWith(
				context.Background(),
				owner,
				func(context.Context) (processTable, error) { return table, nil },
				func(int) error { return unexpectedErr },
				absentProbe,
			); err == nil || stopped {
				t.Fatalf("ownerStoppedWith(probePID=%v) = (%v, %v), want (false, non-nil error)", unexpectedErr, stopped, err)
			}

			if err := terminateProcessGroupWith(
				context.Background(),
				expected,
				100*time.Millisecond,
				100*time.Millisecond,
				func(context.Context) (processTable, error) { return table, nil },
				absentProbe,
				func(int) error { return unexpectedErr },
				absentLookupPGID,
				func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
			); err == nil || len(signals) != 0 {
				t.Fatalf("probeGroup=%v: expected error with 0 signals, got err=%v signals=%+v", unexpectedErr, err, signals)
			}
			if stopped, err := ownerStoppedWith(
				context.Background(),
				owner,
				func(context.Context) (processTable, error) { return table, nil },
				absentProbe,
				func(int) error { return unexpectedErr },
			); err == nil || stopped {
				t.Fatalf("ownerStoppedWith(probeGroup=%v) = (%v, %v), want (false, non-nil error)", unexpectedErr, stopped, err)
			}
		}
	})

	t.Run("known terminal-only zombie record explains nil group probe only when denied PIDs are ruled out", func(t *testing.T) {
		t.Parallel()
		unrelatedDenied := map[int]struct{}{999: {}}
		zombieLeader := processRecord{PID: 100, ParentPID: 1, ProcessGroupID: 100, State: "Z", StartTime: "gen-1"}
		zombieChild := processRecord{PID: 101, ParentPID: 1, ProcessGroupID: 100, State: "Z", StartTime: "child-1"}
		otherGroupLookup := func(pid int) (int, error) {
			if pid == 999 {
				return 999, nil
			}
			return 0, syscall.ESRCH
		}
		epermLookup := func(pid int) (int, error) {
			if pid == 999 {
				return 0, syscall.EPERM
			}
			return 0, syscall.ESRCH
		}

		// Initial scan with zombie leader (Exit 2) and denied PID 999 proven in another group.
		var signals []recordedSignal
		if err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				return processTable{processes: []processRecord{zombieLeader}, deniedPIDs: unrelatedDenied}, nil
			},
			absentProbe,
			func(int) error { return nil },
			otherGroupLookup,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		); err != nil || len(signals) != 0 {
			t.Fatalf("zombie leader with ruled-out denied PID (other PGID): err=%v signals=%+v, want nil with 0 signals", err, signals)
		}

		// Initial scan with zombie child only (Exit 1) and denied PID 999 proven in another group or vanished (ESRCH).
		for _, tc := range []struct {
			name   string
			lookup func(int) (int, error)
		}{
			{name: "different PGID", lookup: otherGroupLookup},
			{name: "vanished ESRCH", lookup: absentLookupPGID},
		} {
			if err := terminateProcessGroupWith(
				context.Background(),
				expected,
				100*time.Millisecond,
				100*time.Millisecond,
				func(context.Context) (processTable, error) {
					return processTable{processes: []processRecord{zombieChild}, deniedPIDs: unrelatedDenied}, nil
				},
				absentProbe,
				func(int) error { return nil },
				tc.lookup,
				func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
			); err != nil || len(signals) != 0 {
				t.Fatalf("zombie child with ruled-out denied PID (%s): err=%v signals=%+v, want nil with 0 signals", tc.name, err, signals)
			}
		}

		// Indeterminate lookupPGID (EPERM) on denied PID 999 must fail closed even with a visible zombie.
		if err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				return processTable{processes: []processRecord{zombieChild}, deniedPIDs: unrelatedDenied}, nil
			},
			absentProbe,
			func(int) error { return nil },
			epermLookup,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		); err == nil || len(signals) != 0 {
			t.Fatalf("zombie child with EPERM lookupPGID: err=%v signals=%+v, want non-nil error with 0 signals", err, signals)
		}

		// EPERM group probe is never explained by a same-UID zombie and must fail closed.
		if err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				return processTable{processes: []processRecord{zombieChild}, deniedPIDs: unrelatedDenied}, nil
			},
			absentProbe,
			func(int) error { return syscall.EPERM },
			otherGroupLookup,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		); err == nil || len(signals) != 0 {
			t.Fatalf("zombie child with EPERM group probe: err=%v signals=%+v, want non-nil error with 0 signals", err, signals)
		}
	})

	t.Run("denied group leader with visible member fails closed without signalling member", func(t *testing.T) {
		t.Parallel()
		table := processTable{
			processes: []processRecord{
				{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"},
			},
			deniedPIDs: map[int]struct{}{100: {}},
		}
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) { return table, nil },
			absentProbe,
			func(int) error { return nil },
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when group leader is denied, got nil")
		}
		if len(signals) != 0 {
			t.Fatalf("expected zero signals when group leader is denied, got %+v", signals)
		}
	})

	t.Run("unconfirmed missing group leader with visible member fails closed", func(t *testing.T) {
		t.Parallel()
		for _, probeErr := range []error{syscall.EPERM, nil} {
			table := processTable{
				processes: []processRecord{
					{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"},
				},
			}
			var signals []recordedSignal
			err := terminateProcessGroupWith(
				context.Background(),
				expected,
				100*time.Millisecond,
				100*time.Millisecond,
				func(context.Context) (processTable, error) { return table, nil },
				func(pid int) error {
					if pid == 100 {
						return probeErr
					}
					return syscall.ESRCH
				},
				func(int) error { return nil },
				absentLookupPGID,
				func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
			)
			if err == nil {
				t.Fatalf("probeErr=%v: expected error when missing leader is unconfirmed, got nil", probeErr)
			}
			if len(signals) != 0 {
				t.Fatalf("probeErr=%v: expected zero signals when missing leader is unconfirmed, got %+v", probeErr, signals)
			}
		}
	})

	t.Run("previously tracked child becoming unreadable fails closed", func(t *testing.T) {
		t.Parallel()
		child := processRecord{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"}
		scans := []processTable{
			// Initial inspection scan in terminateProcessGroupWith.
			{processes: []processRecord{expected, child}},
			// First scan inside stopWithin(SIGTERM): signals -100.
			{processes: []processRecord{expected, child}},
			// Second scan inside stopWithin(SIGTERM): leader exited, child became unreadable.
			{deniedPIDs: map[int]struct{}{101: {}}},
		}
		scanIdx := 0
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			500*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				if scanIdx >= len(scans) {
					return scans[len(scans)-1], nil
				}
				table := scans[scanIdx]
				scanIdx++
				return table, nil
			},
			absentProbe,
			absentProbe,
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when previously tracked child became unreadable, got nil")
		}
		if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
			t.Fatalf("expected only initial SIGTERM to -100 before scan 3 failed closed, got %+v", signals)
		}
	})

	t.Run("unrelated denied sibling PID does not block stop or status checks", func(t *testing.T) {
		t.Parallel()
		child := processRecord{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"}
		unrelatedDenied := map[int]struct{}{999: {}}
		scans := []processTable{
			{processes: []processRecord{expected, child}, deniedPIDs: unrelatedDenied},
			{processes: []processRecord{expected, child}, deniedPIDs: unrelatedDenied},
			{deniedPIDs: unrelatedDenied},
		}
		scanIdx := 0
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			500*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				if scanIdx >= len(scans) {
					return scans[len(scans)-1], nil
				}
				table := scans[scanIdx]
				scanIdx++
				return table, nil
			},
			absentProbe,
			absentProbe,
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err != nil {
			t.Fatalf("expected stop to succeed despite unrelated denied PID 999, got %v", err)
		}
		if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
			t.Fatalf("expected single SIGTERM to -100, got %+v", signals)
		}

		stopped, err := ownerStoppedWith(
			context.Background(),
			owner,
			func(context.Context) (processTable, error) {
				return processTable{processes: []processRecord{expected}, deniedPIDs: unrelatedDenied}, nil
			},
			absentProbe,
			func(int) error { return nil },
		)
		if err != nil || stopped {
			t.Fatalf("ownerStoppedWith(live owner + unrelated denied) = (%v, %v), want (false, nil)", stopped, err)
		}

		stopped, err = ownerStoppedWith(
			context.Background(),
			owner,
			func(context.Context) (processTable, error) {
				return processTable{deniedPIDs: unrelatedDenied}, nil
			},
			absentProbe,
			absentProbe,
		)
		if err != nil || !stopped {
			t.Fatalf("ownerStoppedWith(exited owner + unrelated denied) = (%v, %v), want (true, nil)", stopped, err)
		}
	})

	t.Run("confirmed vanished leader allows stopping orphaned visible member", func(t *testing.T) {
		t.Parallel()
		orphan := processRecord{PID: 101, ParentPID: 1, ProcessGroupID: 100, State: "S", StartTime: "child-1"}
		scans := []processTable{
			{processes: []processRecord{orphan}},
			{processes: []processRecord{orphan}},
			{},
		}
		scanIdx := 0
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			500*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				if scanIdx >= len(scans) {
					return scans[len(scans)-1], nil
				}
				table := scans[scanIdx]
				scanIdx++
				return table, nil
			},
			absentProbe,
			absentProbe,
			absentLookupPGID,
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err != nil {
			t.Fatalf("expected confirmed leaderless group cleanup to succeed, got %v", err)
		}
		if len(signals) != 1 || signals[0] != (recordedSignal{target: 101, signal: syscall.SIGTERM}) {
			t.Fatalf("expected SIGTERM to orphaned member 101, got %+v", signals)
		}
	})
}
