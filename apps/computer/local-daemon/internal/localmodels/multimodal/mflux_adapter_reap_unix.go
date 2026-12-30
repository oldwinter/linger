//go:build !windows

package multimodal

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const maxZombieReapGrace = 200 * time.Millisecond

type pipeInodeID struct {
	dev   uint64
	ino   uint64
	valid bool
}

type managedCommandTracker struct {
	mu             sync.Mutex
	pgid           int
	rootReaped     bool
	procRoot       string
	origStdout     io.Writer
	origStderr     io.Writer
	origExtraLen   int
	outR           *os.File
	outW           *os.File
	outPipeID      pipeInodeID
	outPipeLink    string
	outCopyDone    chan struct{}
	leaseR         *os.File
	leaseW         *os.File
	leasePipeID    pipeInodeID
	leasePipeLink  string
	leaseDrainDone chan struct{}
}

var managedLaunchTrackers sync.Map // *exec.Cmd -> *managedCommandTracker

func extractFilePipeInode(f *os.File) (pipeInodeID, string, bool) {
	if f == nil {
		return pipeInodeID{}, "", false
	}
	fi, err := f.Stat()
	if err != nil {
		return pipeInodeID{}, "", false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Ino == 0 {
		return pipeInodeID{}, "", false
	}
	dev, ino := statDevIno(st)
	return pipeInodeID{dev: dev, ino: ino, valid: true}, fmt.Sprintf("pipe:[%d]", ino), true
}

func prepareManagedCommandTracker(cmd *exec.Cmd) *managedCommandTracker {
	if cmd == nil {
		return nil
	}
	tracker := &managedCommandTracker{
		origStdout:   cmd.Stdout,
		origStderr:   cmd.Stderr,
		origExtraLen: len(cmd.ExtraFiles),
	}
	if outR, outW, err := os.Pipe(); err == nil {
		tracker.outR = outR
		tracker.outW = outW
		cmd.Stdout = outW
		cmd.Stderr = outW
	}
	preparePlatformCommandPipes(cmd, tracker)
	managedLaunchTrackers.Store(cmd, tracker)
	return tracker
}

func afterStartManagedCommandTracker(
	cmd *exec.Cmd,
	tracker *managedCommandTracker,
	outputBuf io.Writer,
	startErr error,
) {
	if tracker == nil {
		return
	}
	if tracker.outW != nil {
		_ = tracker.outW.Close()
		tracker.outW = nil
	}
	if tracker.leaseW != nil {
		_ = tracker.leaseW.Close()
		tracker.leaseW = nil
	}
	if startErr != nil {
		if cmd != nil {
			cmd.Stdout = tracker.origStdout
			cmd.Stderr = tracker.origStderr
			if len(cmd.ExtraFiles) > tracker.origExtraLen {
				cmd.ExtraFiles = cmd.ExtraFiles[:tracker.origExtraLen]
			}
		}
		if tracker.outR != nil {
			_ = tracker.outR.Close()
			tracker.outR = nil
		}
		if tracker.leaseR != nil {
			_ = tracker.leaseR.Close()
			tracker.leaseR = nil
		}
		if cmd != nil {
			managedLaunchTrackers.Delete(cmd)
		}
		return
	}

	tracker.mu.Lock()
	if cmd != nil && cmd.Process != nil && cmd.Process.Pid > 1 {
		tracker.pgid = cmd.Process.Pid
	}
	if tracker.outR != nil {
		if id, link, ok := extractFilePipeInode(tracker.outR); ok {
			tracker.outPipeID = id
			tracker.outPipeLink = link
		}
	}
	if tracker.leaseR != nil {
		if id, link, ok := extractFilePipeInode(tracker.leaseR); ok {
			tracker.leasePipeID = id
			tracker.leasePipeLink = link
		}
	}
	outR := tracker.outR
	leaseR := tracker.leaseR
	if outR != nil {
		tracker.outCopyDone = make(chan struct{})
	}
	if leaseR != nil {
		tracker.leaseDrainDone = make(chan struct{})
	}
	outDone := tracker.outCopyDone
	leaseDone := tracker.leaseDrainDone
	tracker.mu.Unlock()

	if outR != nil {
		dst := outputBuf
		if dst == nil {
			dst = io.Discard
		}
		go func() {
			_, _ = io.Copy(dst, outR)
			close(outDone)
		}()
	}
	if leaseR != nil {
		go func() {
			_, _ = io.Copy(io.Discard, leaseR)
			close(leaseDone)
		}()
	}
}

func signalManagedCommandGroup(cmd *exec.Cmd, sig syscall.Signal) {
	if cmd == nil {
		return
	}
	v, ok := managedLaunchTrackers.Load(cmd)
	if !ok {
		return
	}
	tracker := v.(*managedCommandTracker)
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	if tracker.rootReaped || tracker.pgid <= 1 {
		return
	}
	err := syscall.Kill(-tracker.pgid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return
	}
}

func waitManagedCommand(cmd *exec.Cmd) error {
	var tracker *managedCommandTracker
	if cmd != nil {
		if v, ok := managedLaunchTrackers.Load(cmd); ok {
			tracker = v.(*managedCommandTracker)
		}
	}
	if tracker != nil {
		tracker.mu.Lock()
		pgid := tracker.pgid
		alreadyReaped := tracker.rootReaped
		tracker.mu.Unlock()

		// On Linux, waitid(WNOWAIT) blocks until rootPID enters zombie state
		// WITHOUT reaping it, allowing an atomic PID-reuse-free SIGKILL of the
		// dedicated Setpgid group before cmd.Wait() consumes the zombie.
		if !alreadyReaped && pgid > 1 && waitPlatformRootExitedBeforeReap(pgid) {
			tracker.mu.Lock()
			if !tracker.rootReaped {
				_ = syscall.Kill(-pgid, syscall.SIGKILL)
				tracker.rootReaped = true
			}
			tracker.mu.Unlock()
		}
	}

	waitErr := process.Wait(cmd)

	if tracker != nil {
		tracker.mu.Lock()
		tracker.rootReaped = true
		tracker.mu.Unlock()
	}
	return waitErr
}

func reapManagedCommandPlatform(cmd *exec.Cmd, budget time.Duration) {
	if cmd == nil {
		return
	}
	v, ok := managedLaunchTrackers.Load(cmd)
	if !ok {
		return
	}
	tracker := v.(*managedCommandTracker)
	tracker.mu.Lock()
	tracker.rootReaped = true
	ops := procPipeReapOps{
		procRoot:  tracker.procRoot,
		selfPID:   os.Getpid(),
		ownUID:    uint32(os.Getuid()),
		outPipe:   tracker.outPipeID,
		outLink:   tracker.outPipeLink,
		leasePipe: tracker.leasePipeID,
		leaseLink: tracker.leasePipeLink,
	}
	tracker.mu.Unlock()

	if ops.procRoot == "" || (!ops.outPipe.valid && !ops.leasePipe.valid) {
		return
	}
	reapProcPipeWriteHolders(ops, budget)
}

func releaseManagedCommandTracker(cmd *exec.Cmd, drainBudget time.Duration) {
	if cmd == nil {
		return
	}
	v, ok := managedLaunchTrackers.LoadAndDelete(cmd)
	if !ok {
		return
	}
	tracker := v.(*managedCommandTracker)
	tracker.mu.Lock()
	tracker.rootReaped = true
	outR := tracker.outR
	outDone := tracker.outCopyDone
	leaseR := tracker.leaseR
	leaseDone := tracker.leaseDrainDone
	tracker.outR = nil
	tracker.leaseR = nil
	tracker.mu.Unlock()

	if outDone != nil {
		timer := time.NewTimer(max(drainBudget, 0))
		select {
		case <-outDone:
			timer.Stop()
		case <-timer.C:
			if outR != nil {
				_ = outR.Close()
			}
			<-outDone
		}
	}
	if outR != nil {
		_ = outR.Close()
	}
	if leaseR != nil {
		_ = leaseR.Close()
	}
	if leaseDone != nil {
		<-leaseDone
	}
}

type procPipeReapOps struct {
	procRoot   string
	selfPID    int
	ownUID     uint32
	outPipe    pipeInodeID
	outLink    string
	leasePipe  pipeInodeID
	leaseLink  string
	signalKill func(pid int, startToken string, verifyLiveHolder func() bool) bool
}

func parseProcStatStateAndStart(raw string) (state, startToken string, ok bool) {
	openIdx := strings.IndexByte(raw, '(')
	closeIdx := strings.LastIndexByte(raw, ')')
	if openIdx < 0 || closeIdx <= openIdx || closeIdx+2 >= len(raw) {
		return "", "", false
	}
	fields := strings.Fields(raw[closeIdx+2:])
	if len(fields) < 20 || fields[0] == "" || fields[19] == "" {
		return "", "", false
	}
	return fields[0], fields[19], true
}

func isReadOnlyFDInfoFile(fdinfoPath string) bool {
	raw, err := os.ReadFile(fdinfoPath)
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(raw), "\n") {
		key, val, ok := strings.Cut(line, ":")
		if !ok || strings.TrimSpace(key) != "flags" {
			continue
		}
		flags, parseErr := strconv.ParseUint(strings.TrimSpace(val), 8, 64)
		if parseErr != nil {
			return false
		}
		return (flags & 0o3) == 0
	}
	return false
}

func reapProcPipeWriteHolders(ops procPipeReapOps, budget time.Duration) []int {
	if ops.procRoot == "" || (!ops.outPipe.valid && !ops.leasePipe.valid) {
		return nil
	}
	isRealProc := ops.procRoot == "/proc"

	fdMatchesWritePipe := func(pidDir, fdName string) bool {
		fdPath := filepath.Join(pidDir, "fd", fdName)
		link, err := os.Readlink(fdPath)
		if err != nil {
			return false
		}
		if isRealProc {
			matchesOut := ops.outPipe.valid && ops.outLink != "" && link == ops.outLink
			matchesLease := ops.leasePipe.valid && ops.leaseLink != "" && link == ops.leaseLink
			if !matchesOut && !matchesLease {
				return false
			}
		}
		lfi, err := os.Lstat(fdPath)
		if err != nil || lfi.Mode()&0o200 == 0 {
			return false
		}
		if !isRealProc && isReadOnlyFDInfoFile(filepath.Join(pidDir, "fdinfo", fdName)) {
			return false
		}
		fi, err := os.Stat(fdPath)
		if err != nil {
			return false
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			return false
		}
		dev, ino := statDevIno(st)
		return (ops.outPipe.valid && dev == ops.outPipe.dev && ino == ops.outPipe.ino) ||
			(ops.leasePipe.valid && dev == ops.leasePipe.dev && ino == ops.leasePipe.ino)
	}

	pidHoldsWritePipe := func(pid int) bool {
		pidDir := filepath.Join(ops.procRoot, strconv.Itoa(pid))
		entries, err := os.ReadDir(filepath.Join(pidDir, "fd"))
		if err != nil {
			return false
		}
		for _, entry := range entries {
			if fdMatchesWritePipe(pidDir, entry.Name()) {
				return true
			}
		}
		return false
	}

	inspectCandidate := func(pid int) (state, startToken string, ok bool) {
		if pid <= 1 || pid == ops.selfPID {
			return "", "", false
		}
		procDir := filepath.Join(ops.procRoot, strconv.Itoa(pid))
		fi, err := os.Stat(procDir)
		if err != nil {
			return "", "", false
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != ops.ownUID {
			return "", "", false
		}
		statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
		if err != nil {
			return "", "", false
		}
		return parseProcStatStateAndStart(string(statBytes))
	}

	signalFn := ops.signalKill
	if signalFn == nil {
		signalFn = func(pid int, expectedToken string, verifyLiveHolder func() bool) bool {
			return signalPlatformVerifiedPID(pid, syscall.SIGKILL, func() bool {
				stState, curTok, ok := inspectCandidate(pid)
				return ok && stState != "Z" && stState != "X" && curTok == expectedToken && verifyLiveHolder()
			})
		}
	}

	scanAndSignalPass := func(pending map[int]string, signaledOrder *[]int, signaledSeen map[int]bool) int {
		entries, err := os.ReadDir(ops.procRoot)
		if err != nil {
			return 0
		}
		liveFound := 0
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			pid, convErr := strconv.Atoi(entry.Name())
			if convErr != nil || pid <= 1 || pid == ops.selfPID {
				continue
			}
			stState, startToken, ok := inspectCandidate(pid)
			if !ok || stState == "Z" || stState == "X" {
				continue
			}
			if !pidHoldsWritePipe(pid) {
				continue
			}
			liveFound++
			if signalFn(pid, startToken, func() bool { return pidHoldsWritePipe(pid) }) {
				pending[pid] = startToken
				if !signaledSeen[pid] {
					signaledSeen[pid] = true
					*signaledOrder = append(*signaledOrder, pid)
				}
			}
		}
		return liveFound
	}

	deadline := time.Now().Add(max(budget, 0))
	pending := make(map[int]string)
	zombieSince := make(map[int]time.Time)
	signaledSeen := make(map[int]bool)
	var signaledOrder []int

	for {
		_ = scanAndSignalPass(pending, &signaledOrder, signaledSeen)

		now := time.Now()
		for pid, tok := range pending {
			procDir := filepath.Join(ops.procRoot, strconv.Itoa(pid))
			if _, statErr := os.Stat(procDir); errors.Is(statErr, os.ErrNotExist) {
				delete(pending, pid)
				delete(zombieSince, pid)
				continue
			}
			stState, curTok, ok := inspectCandidate(pid)
			if !ok {
				if _, statErr := os.Stat(procDir); errors.Is(statErr, os.ErrNotExist) {
					delete(pending, pid)
					delete(zombieSince, pid)
				}
				continue
			}
			if curTok != tok || stState == "X" {
				delete(pending, pid)
				delete(zombieSince, pid)
				continue
			}
			if stState == "Z" {
				firstZ, seen := zombieSince[pid]
				if !seen {
					zombieSince[pid] = now
				} else if now.Sub(firstZ) >= maxZombieReapGrace {
					delete(pending, pid)
					delete(zombieSince, pid)
				}
				continue
			}
			_ = signalFn(pid, tok, func() bool { return pidHoldsWritePipe(pid) })
		}

		if len(pending) == 0 {
			if scanAndSignalPass(pending, &signaledOrder, signaledSeen) == 0 && len(pending) == 0 {
				return signaledOrder
			}
		}
		if !time.Now().Before(deadline) {
			return signaledOrder
		}
		time.Sleep(5 * time.Millisecond)
	}
}
