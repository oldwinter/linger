// Package osprobe provides zero-fork OS inspection primitives for herdr-core
// transcript discovery and multi-instance disambiguation.
package osprobe

import "time"

// ProcessInfo describes one live host process observed without spawning ps,
// pgrep, or lsof.
type ProcessInfo struct {
	PID       int32
	PPID      int32
	UID       uint32
	Comm      string
	Argv      []string
	StartTime time.Time
}

// DirEntry holds file metadata enumerated from a single directory scan.
type DirEntry struct {
	Name    string
	IsDir   bool
	IsReg   bool
	IsLink  bool
	Size    int64
	ModTime time.Time
	Inode   uint64
}
