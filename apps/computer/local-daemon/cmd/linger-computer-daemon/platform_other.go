//go:build !windows

package main

// platformExecEntry handles Windows-only isolated child execution.
func platformExecEntry([]string) (int, bool, error) { return 0, false, nil }

// platformEntry handles the Windows-only helper subcommands; elsewhere every
// argument list is a Daemon launch.
func platformEntry([]string) (bool, error) { return false, nil }

// protectDesktopDirectories strips inherited Windows ACLs from Desktop-written
// config and credential directories; POSIX relies on owner-only mode bits.
func protectDesktopDirectories(string, string) error { return nil }
