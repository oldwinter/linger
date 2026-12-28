package process

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ErrCleanupUnconfirmed reports that owned command teardown could not prove
// every descendant exited (for example after a synchronous deadline or a
// process-observation gap).
var ErrCleanupUnconfirmed = errors.New("owned command cleanup could not be confirmed")

const (
	// EnvManaged marks subprocesses spawned for a LingerX work Operation.
	EnvManaged = "LINGERX_MANAGED"
	// EnvDaemonInstance uniquely identifies the local-daemon process instance.
	EnvDaemonInstance = "LINGERX_DAEMON_INSTANCE"
	// EnvDaemonPID records the owning local-daemon OS process ID.
	EnvDaemonPID = "LINGERX_DAEMON_PID"
	// EnvOperationID identifies the Operation that spawned the process tree.
	EnvOperationID = "LINGERX_OP_ID"
	// EnvLaunchID uniquely identifies one Start/Run launch within an Operation
	// so helper teardown never reaps live sibling launches sharing LINGERX_OP_ID.
	EnvLaunchID = "LINGERX_LAUNCH_ID"
	// EnvAgentID identifies the Agent owning the Operation.
	EnvAgentID = "LINGERX_AGENT_ID"
	// EnvWorkitemID identifies the Workitem when the Operation runs in a workitem context.
	EnvWorkitemID = "LINGERX_WORKITEM_ID"
)

var (
	daemonInstanceOnce sync.Once
	daemonInstanceID   string
	launchNonceOnce    sync.Once
	launchNonce        string
	nextLaunchSeq      atomic.Uint64
	nextGuardID        atomic.Uint64
)

func currentLaunchNonce() string {
	launchNonceOnce.Do(func() {
		var raw [8]byte
		if _, err := rand.Read(raw[:]); err == nil {
			launchNonce = hex.EncodeToString(raw[:])
			return
		}
		launchNonce = strconv.FormatInt(time.Now().UTC().UnixNano(), 16)
	})
	return launchNonce
}

func newLaunchID() string {
	return fmt.Sprintf("launch-%s-%d-%d", currentLaunchNonce(), os.Getpid(), nextLaunchSeq.Add(1))
}

func withEnvOverride(env []string, key, value string) []string {
	out := make([]string, 0, len(env)+1)
	for _, entry := range env {
		if k, _, ok := strings.Cut(entry, "="); ok && strings.EqualFold(k, key) {
			continue
		}
		out = append(out, entry)
	}
	return append(out, key+"="+value)
}

// launchGuardState holds launch-scoped PGID taint, one-time orphan-sweep,
// monotonic snapshot generation, disputed orphan-entry keys, and
// process-observation-gap state. It lives on the *ownership lease rather than
// in a permanent global map and is retired after unregistering the watcher and
// joining all in-flight scans.
type launchGuardState struct {
	id                uint64
	scanMu            sync.Mutex
	nextGen           atomic.Uint64
	lastCommittedGen  uint64
	tainted           bool
	orphanSweepClosed bool
	retired           bool
	retiredAtomic     atomic.Bool
	orphanEntryKeys   map[string]bool
	revokedOrphanKeys map[string]bool
	observationGap    atomic.Bool
	gapReason         atomic.Value
}

func newLaunchGuardState() *launchGuardState {
	return &launchGuardState{id: nextGuardID.Add(1)}
}

func (g *launchGuardState) isRetired() bool {
	return g != nil && g.retiredAtomic.Load()
}

func (g *launchGuardState) markObservationGap(reason string) {
	if g == nil {
		return
	}
	if !g.observationGap.Swap(true) && reason != "" {
		g.gapReason.Store(reason)
	}
}

func (g *launchGuardState) hasObservationGap() bool {
	return g != nil && g.observationGap.Load()
}

// CurrentDaemonInstanceID returns a process-stable unique identifier for the
// running local-daemon instance.
func CurrentDaemonInstanceID() string {
	daemonInstanceOnce.Do(func() {
		var raw [6]byte
		if _, err := rand.Read(raw[:]); err == nil {
			daemonInstanceID = fmt.Sprintf("daemon-%d-%s", os.Getpid(), hex.EncodeToString(raw[:]))
			return
		}
		daemonInstanceID = fmt.Sprintf("daemon-%d-%d", os.Getpid(), time.Now().UTC().UnixNano())
	})
	return daemonInstanceID
}

// IsLineageEnvKey reports whether name is one of the per-Operation LingerX
// lineage tracking environment variables (case-insensitive for cross-platform
// stripping, never trimming whitespace).
func IsLineageEnvKey(name string) bool {
	switch strings.ToUpper(name) {
	case EnvManaged, EnvDaemonInstance, EnvDaemonPID, EnvOperationID, EnvLaunchID, EnvAgentID, EnvWorkitemID:
		return true
	default:
		return false
	}
}

// IsExactLineageEnvKey reports whether name is an exact POSIX LingerX lineage
// tracking environment variable name (exact casing, no whitespace trimming).
func IsExactLineageEnvKey(name string) bool {
	switch name {
	case EnvManaged, EnvDaemonInstance, EnvDaemonPID, EnvOperationID, EnvLaunchID, EnvAgentID, EnvWorkitemID:
		return true
	default:
		return false
	}
}

// RecordPOSIXTrackedEnvEntry parses one NUL-delimited POSIX "KEY=VALUE" entry
// into dst without trimming whitespace from KEY. Malformed entries and
// non-exact whitespace/case-spoofed LINGERX_* keys mark envOK=false without
// inserting or overwriting canonical tags. Duplicate exact LINGERX_* keys with
// different values preserve the first value and mark conflict=true + envOK=false
// so downstream authorization unconditionally vetoes the target.
func RecordPOSIXTrackedEnvEntry(entry string, dst *map[string]string, envOK, conflict *bool) {
	k, v, ok := strings.Cut(entry, "=")
	if !ok || k == "" || strings.TrimSpace(k) == "" {
		*envOK = false
		return
	}
	if IsExactLineageEnvKey(k) {
		if *dst == nil {
			*dst = make(map[string]string, 7)
		}
		if prev, exists := (*dst)[k]; exists {
			if prev != v {
				*conflict = true
				*envOK = false
			}
			return
		}
		(*dst)[k] = v
		return
	}
	if k == "PWD" {
		if *dst == nil {
			*dst = make(map[string]string, 7)
		}
		(*dst)[k] = v
		return
	}
	if IsLineageEnvKey(strings.TrimSpace(k)) {
		*envOK = false
	}
}

// LineageTags holds the lineage metadata injected into Operation child processes.
type LineageTags struct {
	DaemonInstance string
	DaemonPID      int
	OperationID    string
	LaunchID       string
	AgentID        string
	WorkitemID     string
}

// InjectLineageEnv returns a copy of env annotated with LingerX lineage variables.
func InjectLineageEnv(env map[string]string, tags LineageTags) map[string]string {
	out := make(map[string]string, len(env)+7)
	for k, v := range env {
		out[k] = v
	}
	instance := strings.TrimSpace(tags.DaemonInstance)
	if instance == "" {
		instance = CurrentDaemonInstanceID()
	}
	daemonPID := tags.DaemonPID
	if daemonPID <= 0 {
		daemonPID = os.Getpid()
	}
	out[EnvManaged] = "1"
	out[EnvDaemonInstance] = instance
	out[EnvDaemonPID] = strconv.Itoa(daemonPID)
	if opID := strings.TrimSpace(tags.OperationID); opID != "" {
		out[EnvOperationID] = opID
	}
	if launchID := strings.TrimSpace(tags.LaunchID); launchID != "" {
		out[EnvLaunchID] = launchID
	}
	if agentID := strings.TrimSpace(tags.AgentID); agentID != "" {
		out[EnvAgentID] = agentID
	}
	if workitemID := strings.TrimSpace(tags.WorkitemID); workitemID != "" {
		out[EnvWorkitemID] = workitemID
	}
	return out
}

// ExtractWorkitemID extracts a workitem_<id> token from candidate paths or
// execution context keys, returning empty string when none is present.
func ExtractWorkitemID(candidates ...string) string {
	for _, raw := range candidates {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		fields := strings.FieldsFunc(raw, func(r rune) bool {
			return r == '/' || r == '\\' || r == ':' || r == ' ' || r == '\t' || r == '\n'
		})
		for _, segment := range fields {
			if strings.HasPrefix(segment, "workitem_") && len(segment) > len("workitem_") {
				return segment
			}
		}
	}
	return ""
}

// OwnershipSource identifies how LingerX established association with a process.
// Only OwnershipManagedEnv, OwnershipNativeLease, and OwnershipDaemonDescendant
// constitute killable ownership; OwnershipPathHint and OwnershipPGIDHint are
// display-only and MUST NOT be killed or auto-reaped.
type OwnershipSource string

// OwnershipSource values distinguishing killable LingerX ownership from
// display-only correlation hints.
const (
	OwnershipNone             OwnershipSource = ""
	OwnershipManagedEnv       OwnershipSource = "managed_env"
	OwnershipNativeLease      OwnershipSource = "native_lease"
	OwnershipDaemonDescendant OwnershipSource = "daemon_descendant"
	OwnershipPGIDHint         OwnershipSource = "pgid_hint"
	OwnershipPathHint         OwnershipSource = "path_hint"
)

// IsKillableOwnership reports whether source proves explicit LingerX-managed
// ownership rather than display-only path or process-group correlation.
func IsKillableOwnership(source OwnershipSource) bool {
	switch source {
	case OwnershipManagedEnv, OwnershipNativeLease, OwnershipDaemonDescendant:
		return true
	default:
		return false
	}
}

// TrackedLineageEntry exposes a persisted PID+StartToken ownership record from
// the daemon lineage registry (surviving macOS SIP envp stripping).
type TrackedLineageEntry struct {
	PID            int
	StartToken     string
	OperationID    string
	LaunchID       string
	DaemonInstance string
	DaemonPID      int
}

// SnapshotTrackedLineageEntries returns a point-in-time snapshot of tracked
// LingerX process lineage entries.
func SnapshotTrackedLineageEntries() []TrackedLineageEntry {
	return snapshotTrackedLineageEntriesPlatform()
}

type trackedLineageVisitor = func([]TrackedLineageEntry)

// SnapshotTrackedLineageWith invokes fn while holding the lineage registry
// mutex, passing a point-in-time snapshot of tracked lineage entries. Callers
// use this to read live active operations inside the exact same critical
// section as the registry snapshot so no concurrent registration can interleave
// between the two reads. Lock ordering invariant: lineageRegistry.mu ->
// activeOperations (never acquire lineageRegistry.mu inside fn).
func SnapshotTrackedLineageWith(fn func(entries []TrackedLineageEntry)) {
	snapshotTrackedLineageWithPlatform(fn)
}

// ExecuteAtomicVerifiedSignal runs allow (final lineage registry + live
// active-operation + live-resident checks) and send (microsecond non-blocking
// signal delivery) inside the exact same lineageRegistry.mu critical section.
//
// Callers MUST finish all slow OS inspection (procfs/sysctl/pidfd_open) before
// calling ExecuteAtomicVerifiedSignal and MUST NOT sleep or block inside allow
// or send. Lock ordering invariant: lineageRegistry.mu -> activeOperations /
// liveResidents (never reversed).
func ExecuteAtomicVerifiedSignal(
	allow func(entries []TrackedLineageEntry, activeOps map[string]bool) bool,
	send func() error,
) (sent bool, err error) {
	return ExecuteAtomicVerifiedSignalWith(nil, nil, allow, send)
}

// ExecuteAtomicVerifiedSignalWith is the injectable form of
// ExecuteAtomicVerifiedSignal for callers (such as Resource Manager and unit
// tests) that supply custom synchronized registry-lock or active-op providers.
func ExecuteAtomicVerifiedSignalWith(
	snapshotWith func(fn func(entries []TrackedLineageEntry)),
	activeOpsFn func() map[string]bool,
	allow func(entries []TrackedLineageEntry, activeOps map[string]bool) bool,
	send func() error,
) (sent bool, err error) {
	if send == nil {
		return false, nil
	}
	if snapshotWith == nil {
		snapshotWith = SnapshotTrackedLineageWith
	}
	if activeOpsFn == nil {
		activeOpsFn = currentActiveOperationIDs
	}
	snapshotWith(func(entries []TrackedLineageEntry) {
		liveActive := activeOpsFn()
		if allow != nil && !allow(entries, liveActive) {
			return
		}
		sent = true
		err = send()
	})
	return sent, err
}

// PruneDeadLineageEntries removes confirmed-dead entries from the persisted
// lineage registry after Resource Manager or hygiene reaping confirms exit.
func PruneDeadLineageEntries(entries []TrackedLineageEntry) {
	if len(entries) == 0 {
		return
	}
	pruneDeadLineageEntriesPlatform(entries)
}

// ProcessProbeStatus represents the tri-state result of probing whether an
// exact (pid, start_token/start_time_ns) process instance is still running.
type ProcessProbeStatus int

const (
	// ProbeUnknown indicates the target could not be conclusively verified due
	// to a read/permission/parse error or missing birth identity. Callers must
	// never treat ProbeUnknown as exited.
	ProbeUnknown ProcessProbeStatus = iota
	// ProbeAlive confirms the exact (pid, birth identity) process is still alive.
	ProbeAlive
	// ProbeExited confirms the original process is gone (ESRCH/ENOENT,
	// zombie/dead state, or the PID now belongs to a different birth identity).
	ProbeExited
)

// ProtectedResidentChecker reports whether a candidate target PID (with its
// live opID and live ancestor PIDs) is currently protected by an active or
// parked provider resident lease.
type ProtectedResidentChecker func(pid int, opID string, ancestorPIDs []int) bool

var protectedResidentChecker atomic.Pointer[ProtectedResidentChecker]

// SetProtectedResidentChecker installs a process-wide live-resident guard used
// by lineage reaping right before every signal. Passing nil clears the guard.
func SetProtectedResidentChecker(fn ProtectedResidentChecker) {
	if fn == nil {
		protectedResidentChecker.Store(nil)
		return
	}
	protectedResidentChecker.Store(&fn)
}

func isProtectedByLiveResident(pid int, opID string, ancestorPIDs []int) bool {
	ptr := protectedResidentChecker.Load()
	if ptr == nil || *ptr == nil {
		return false
	}
	return (*ptr)(pid, opID, ancestorPIDs)
}

// LiveResidentPIDsProvider returns the OS PIDs of currently live (parked or
// actively leased) provider resident processes so PGID exclusivity checks never
// miss an unenumerated live resident.
type LiveResidentPIDsProvider func() []int

var liveResidentPIDsProvider atomic.Pointer[LiveResidentPIDsProvider]

// SetLiveResidentPIDsProvider installs a process-wide lookup of live provider
// resident PIDs. Passing nil clears the provider.
func SetLiveResidentPIDsProvider(fn LiveResidentPIDsProvider) {
	if fn == nil {
		liveResidentPIDsProvider.Store(nil)
		return
	}
	liveResidentPIDsProvider.Store(&fn)
}

func currentLiveResidentPIDs() []int {
	ptr := liveResidentPIDsProvider.Load()
	if ptr == nil || *ptr == nil {
		return nil
	}
	return (*ptr)()
}

// ActiveOperationsProvider returns the set of currently active operation IDs
// owned by the local daemon so lineage selection and pre-signal revalidation
// never target a process belonging to another live operation.
type ActiveOperationsProvider func() map[string]bool

var activeOperationsProvider atomic.Pointer[ActiveOperationsProvider]

// SetActiveOperationsProvider installs a process-wide live active-operation
// lookup used during lineage selection and right before every termination
// signal. Passing nil clears the provider.
func SetActiveOperationsProvider(fn ActiveOperationsProvider) {
	if fn == nil {
		activeOperationsProvider.Store(nil)
		return
	}
	activeOperationsProvider.Store(&fn)
}

func currentActiveOperationIDs() map[string]bool {
	ptr := activeOperationsProvider.Load()
	if ptr == nil || *ptr == nil {
		return nil
	}
	return (*ptr)()
}

func isOperationActive(opID string) bool {
	if opID == "" {
		return false
	}
	active := currentActiveOperationIDs()
	return active[opID]
}

// ReapSurvivor identifies a target process that remained alive or could not be
// confirmed exited after reaping.
type ReapSurvivor struct {
	PID        int
	StartToken string
	Status     ProcessProbeStatus
	Code       string
	Reason     string
}

// ReapReport summarizes the outcome of a lineage or orphan reaping pass.
type ReapReport struct {
	Matched   int
	Signaled  int
	Killed    int
	Skipped   int
	Remaining int
	Survivors []ReapSurvivor
}

type lineageProcessInfo struct {
	PID            int
	PPID           int
	PGID           int
	UID            uint32
	StartToken     string
	Name           string
	ExecPath       string
	Args           []string
	Env            map[string]string
	EnvReadFailed  bool
	EnvTagConflict bool
	CWD            string
}

func (p lineageProcessInfo) envKnown() bool {
	return !p.EnvReadFailed && !p.EnvTagConflict
}

type lineageSnapshotResult struct {
	processes  []lineageProcessInfo
	incomplete bool
}

func (p lineageProcessInfo) isManaged() bool {
	return p.Env != nil && strings.TrimSpace(p.Env[EnvManaged]) == "1"
}

func (p lineageProcessInfo) envValue(key string) string {
	if p.Env == nil {
		return ""
	}
	return strings.TrimSpace(p.Env[key])
}

func (p lineageProcessInfo) isDaemonBinary() bool {
	if isFullDaemonExecutableName(p.ExecPath) {
		return true
	}
	if len(p.Args) > 0 && isFullDaemonExecutableName(p.Args[0]) {
		return true
	}
	// Only fall back to kernel-truncated comm names when ExecPath is unavailable,
	// preventing an unrelated binary from spoofing a daemon name via comm.
	if p.ExecPath != "" {
		return false
	}
	return isDaemonExecutableName(p.Name)
}

func isFullDaemonExecutableName(value string) bool {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return false
	}
	base := strings.ToLower(filepath.Base(trimmed))
	base = strings.TrimSuffix(base, ".exe")
	return base == "linger-computer-daemon" || strings.HasPrefix(base, "linger-computer-daemon-")
}

func isDaemonExecutableName(value string) bool {
	if isFullDaemonExecutableName(value) {
		return true
	}
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return false
	}
	base := strings.ToLower(filepath.Base(trimmed))
	base = strings.TrimSuffix(base, ".exe")
	// Kernel comm fields truncate executable names to 16 chars on macOS
	// ("linger-computer-") and 15 chars on Linux ("linger-computer").
	return base == "linger-computer-" || base == "linger-computer"
}

// SetLineageRegistryDir configures the directory where tracked process lineage
// identities (PID + StartToken + owner daemon/operation) are persisted so
// restart orphan cleanup survives macOS SIP envp stripping on Apple binaries.
func SetLineageRegistryDir(dir string) {
	setLineageRegistryDirPlatform(strings.TrimSpace(dir))
}

// TrackOperationProcess records a live process's PID and kernel start token
// under opID so ReapOperationLineage and ReapStaleOrphans can still verify and
// reap it and its descendants when macOS SIP strips envp from system binaries.
func TrackOperationProcess(opID string, pid int) {
	opID = strings.TrimSpace(opID)
	if opID == "" || pid <= 1 {
		return
	}
	trackLineageProcessPlatform(pid, "", LineageTags{
		DaemonInstance: CurrentDaemonInstanceID(),
		DaemonPID:      os.Getpid(),
		OperationID:    opID,
	})
}

// SnapshotOperationLineage scans the live process table for opID (matching
// env-tagged and already-tracked processes), expands their PPID descendants,
// and records each descendant's verified PID+StartToken in the lineage registry
// before parent processes exit and reparent SIP-stripped children to PID 1.
func SnapshotOperationLineage(opID string) {
	opID = strings.TrimSpace(opID)
	if opID == "" {
		return
	}
	snapshotOperationLineagePlatform(opID)
}

func extractLineageTagsFromEnv(env []string) (LineageTags, bool) {
	var tags LineageTags
	managed := false
	seen := make(map[string]string, 6)
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if !ok || k == "" {
			continue
		}
		canon := strings.ToUpper(k)
		if !IsLineageEnvKey(k) {
			continue
		}
		v = strings.TrimSpace(v)
		if prev, exists := seen[canon]; exists {
			if prev != v {
				return LineageTags{}, false
			}
			continue
		}
		seen[canon] = v
		switch canon {
		case EnvManaged:
			if v == "1" {
				managed = true
			}
		case EnvDaemonInstance:
			tags.DaemonInstance = v
		case EnvDaemonPID:
			if parsed, err := strconv.Atoi(v); err == nil && parsed > 1 {
				tags.DaemonPID = parsed
			}
		case EnvOperationID:
			tags.OperationID = v
		case EnvLaunchID:
			tags.LaunchID = v
		case EnvAgentID:
			tags.AgentID = v
		case EnvWorkitemID:
			tags.WorkitemID = v
		}
	}
	if !managed {
		return LineageTags{}, false
	}
	if tags.DaemonInstance == "" {
		tags.DaemonInstance = CurrentDaemonInstanceID()
	}
	if tags.DaemonPID <= 1 {
		tags.DaemonPID = os.Getpid()
	}
	return tags, true
}

// ReapOperationLineage terminates any surviving same-UID processes with
// verifiable LingerX ownership for opID (explicit LINGERX_MANAGED=1 with
// LINGERX_OP_ID=opID or persisted PID/StartToken registry entries for opID)
// and their direct descendants. Untagged path-only processes are never reaped.
func ReapOperationLineage(opID, worktreePath string) ReapReport {
	opID = strings.TrimSpace(opID)
	if opID == "" {
		return ReapReport{}
	}
	return reapOperationLineagePlatform(opID, strings.TrimSpace(worktreePath))
}

// ReapDaemonLineage terminates any surviving same-UID processes tagged with
// LINGERX_MANAGED=1 owned by the specified daemon instance and PID.
func ReapDaemonLineage(daemonInstance string, daemonPID int, scopes ...LineageScope) ReapReport {
	daemonInstance = strings.TrimSpace(daemonInstance)
	if daemonInstance == "" || daemonPID <= 1 {
		return ReapReport{}
	}
	return reapDaemonLineagePlatform(daemonInstance, daemonPID, scopes...)
}

// LineageScope is an additional restriction, never evidence of ownership.
// All supplied scopes must accept the same PID and process birth token.
type LineageScope func(pid int, startToken string) bool

// ReapStaleOrphans safely reaps orphaned child trees left behind by previously
// exited daemon instances while strictly preserving any live daemon instance
// (including an active old daemon during L1 Keep-Alive Hot Update).
func ReapStaleOrphans(currentInstance string, currentPID int, taskWorkspacesRoot string, scopes ...LineageScope) ReapReport {
	if currentPID <= 0 {
		currentPID = os.Getpid()
	}
	return reapStaleOrphansPlatform(strings.TrimSpace(currentInstance), currentPID, strings.TrimSpace(taskWorkspacesRoot), scopes...)
}

func isManagedWorktreePath(candidate, root string) bool {
	candidate = strings.TrimSpace(candidate)
	root = strings.TrimSpace(root)
	if candidate == "" || root == "" {
		return false
	}
	roots := uniqueCleanRoots(root)
	cleanCandidate := filepath.Clean(candidate)
	candidates := []string{cleanCandidate}
	if resolved, err := filepath.EvalSymlinks(cleanCandidate); err == nil && resolved != "" && resolved != cleanCandidate {
		candidates = append(candidates, filepath.Clean(resolved))
	}
	for _, r := range roots {
		for _, c := range candidates {
			rel, err := filepath.Rel(r, c)
			if err != nil {
				continue
			}
			if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				continue
			}
			if hasWorkitemWtSegment(rel) {
				return true
			}
		}
	}
	return false
}

func uniqueCleanRoots(root string) []string {
	clean := filepath.Clean(root)
	out := []string{clean}
	resolved, err := filepath.EvalSymlinks(clean)
	if err == nil && resolved != "" {
		resolvedClean := filepath.Clean(resolved)
		if resolvedClean != clean {
			out = append(out, resolvedClean)
		}
	}
	return out
}

func hasWorkitemWtSegment(relPath string) bool {
	parts := strings.Split(filepath.ToSlash(relPath), "/")
	for i := 0; i+1 < len(parts); i++ {
		if strings.HasPrefix(parts[i], "workitem_") && len(parts[i]) > len("workitem_") && parts[i+1] == "wt" {
			return true
		}
	}
	return false
}
