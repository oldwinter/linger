//go:build darwin

package process

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	envExecGateFD = "LINGERX_INTERNAL_EXEC_GATE_FD"
	envExecAckFD  = "LINGERX_INTERNAL_EXEC_ACK_FD"

	execGateFrameMagic = "LXG1"
	execGateMagicReady = "LXG1R"
	execGateMagicExec  = "LXG1E"
	execGateMagicErr   = "LXG1X"

	darwinMaxExecGatePayloadBytes  = 16 << 20
	darwinExecGateHandshakeTimeout = 5 * time.Second
)

func init() {
	rawGate := os.Getenv(envExecGateFD)
	if rawGate == "" {
		return
	}
	runDarwinExecGateChild(rawGate, os.Getenv(envExecAckFD))
}

func writeFullFD(fd int, data []byte) error {
	for len(data) > 0 {
		n, err := unix.Write(fd, data)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			return err
		}
		if n <= 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}

func readFullFD(fd int, buf []byte) error {
	for len(buf) > 0 {
		n, err := unix.Read(fd, buf)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			return err
		}
		if n <= 0 {
			return io.ErrUnexpectedEOF
		}
		buf = buf[n:]
	}
	return nil
}

func writeFullFile(f *os.File, data []byte) error {
	for len(data) > 0 {
		n, err := f.Write(data)
		if n > 0 {
			data = data[n:]
		}
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}

func writeExecGateAckErrFD(ackFD int, errno syscall.Errno) {
	var msg [9]byte
	copy(msg[:5], execGateMagicErr)
	binary.BigEndian.PutUint32(msg[5:9], uint32(errno))
	_ = writeFullFD(ackFD, msg[:])
	_ = unix.Close(ackFD)
}

func parseExecGateErrTail(tail []byte) (syscall.Errno, bool) {
	if len(tail) >= 9 && string(tail[:5]) == execGateMagicErr {
		return syscall.Errno(binary.BigEndian.Uint32(tail[5:9])), true
	}
	if len(tail) >= 14 && string(tail[:5]) == execGateMagicExec && string(tail[5:10]) == execGateMagicErr {
		return syscall.Errno(binary.BigEndian.Uint32(tail[10:14])), true
	}
	return 0, false
}

func hasNulByte(s string) bool {
	return strings.IndexByte(s, 0) >= 0
}

func hasAnyNulByte(values []string) bool {
	for _, v := range values {
		if hasNulByte(v) {
			return true
		}
	}
	return false
}

// stripReservedExecGateEnv removes the internal start-gate variables from env
// without altering ordering or deduplication of other keys (used for bypass
// launches that delegate directly to os/exec).
func stripReservedExecGateEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		eq := strings.IndexByte(kv, '=')
		if eq > 0 {
			k := kv[:eq]
			if k == envExecGateFD || k == envExecAckFD {
				continue
			}
		}
		out = append(out, kv)
	}
	return out
}

func envHasReservedExecGateKey(env []string) bool {
	for _, kv := range env {
		eq := strings.IndexByte(kv, '=')
		if eq > 0 {
			k := kv[:eq]
			if k == envExecGateFD || k == envExecAckFD {
				return true
			}
		}
	}
	return false
}

// dedupEnvUnix normalizes environment entries using os/exec's POSIX last-wins
// semantics for duplicate keys and unconditionally strips the reserved
// internal start-gate variables so target processes never observe them.
func dedupEnvUnix(env []string) []string {
	out := make([]string, 0, len(env))
	saw := make(map[string]int, len(env))
	for _, kv := range env {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			out = append(out, kv)
			continue
		}
		k := kv[:eq]
		if k == envExecGateFD || k == envExecAckFD {
			continue
		}
		if idx, dup := saw[k]; dup {
			out[idx] = kv
			continue
		}
		saw[k] = len(out)
		out = append(out, kv)
	}
	return out
}

func encodeExecGatePayload(path string, args []string, env []string, hasEnv bool) ([]byte, error) {
	bodyLen := 4 + len(path) + 4 + 1
	for _, a := range args {
		bodyLen += 4 + len(a)
		if bodyLen > darwinMaxExecGatePayloadBytes {
			return nil, errors.New("exec gate payload exceeds size limit")
		}
	}
	if hasEnv {
		bodyLen += 4
		for _, e := range env {
			bodyLen += 4 + len(e)
			if bodyLen > darwinMaxExecGatePayloadBytes {
				return nil, errors.New("exec gate payload exceeds size limit")
			}
		}
	}
	if bodyLen > darwinMaxExecGatePayloadBytes {
		return nil, errors.New("exec gate payload exceeds size limit")
	}

	buf := make([]byte, 8+bodyLen)
	copy(buf[:4], execGateFrameMagic)
	binary.BigEndian.PutUint32(buf[4:8], uint32(bodyLen))
	pos := 8
	writeBytes := func(s string) {
		binary.BigEndian.PutUint32(buf[pos:pos+4], uint32(len(s)))
		pos += 4
		copy(buf[pos:pos+len(s)], s)
		pos += len(s)
	}
	writeBytes(path)
	binary.BigEndian.PutUint32(buf[pos:pos+4], uint32(len(args)))
	pos += 4
	for _, a := range args {
		writeBytes(a)
	}
	if hasEnv {
		buf[pos] = 1
		pos++
		binary.BigEndian.PutUint32(buf[pos:pos+4], uint32(len(env)))
		pos += 4
		for _, e := range env {
			writeBytes(e)
		}
	} else {
		buf[pos] = 0
		pos++
	}
	return buf, nil
}

func decodeExecGatePayload(body []byte) (path string, args []string, env []string, hasEnv bool, ok bool) {
	pos := 0
	readU32 := func() (uint32, bool) {
		if len(body)-pos < 4 {
			return 0, false
		}
		v := binary.BigEndian.Uint32(body[pos : pos+4])
		pos += 4
		return v, true
	}
	readStr := func() (string, bool) {
		n, valid := readU32()
		if !valid || uint64(n) > uint64(len(body)-pos) {
			return "", false
		}
		s := string(body[pos : pos+int(n)])
		pos += int(n)
		return s, true
	}
	path, ok = readStr()
	if !ok || path == "" {
		return "", nil, nil, false, false
	}
	argc, valid := readU32()
	if !valid || int(argc) > len(body) {
		return "", nil, nil, false, false
	}
	args = make([]string, int(argc))
	for i := range args {
		args[i], valid = readStr()
		if !valid {
			return "", nil, nil, false, false
		}
	}
	if len(body)-pos < 1 {
		return "", nil, nil, false, false
	}
	flag := body[pos]
	pos++
	switch flag {
	case 0:
		hasEnv = false
	case 1:
		hasEnv = true
		envc, validEnv := readU32()
		if !validEnv || int(envc) > len(body) {
			return "", nil, nil, false, false
		}
		env = make([]string, int(envc))
		for i := range env {
			env[i], validEnv = readStr()
			if !validEnv {
				return "", nil, nil, false, false
			}
		}
	default:
		return "", nil, nil, false, false
	}
	if pos != len(body) {
		return "", nil, nil, false, false
	}
	return path, args, env, hasEnv, true
}

func runDarwinExecGateChild(rawGate, rawAck string) {
	gateFD, err1 := strconv.Atoi(rawGate)
	ackFD, err2 := strconv.Atoi(rawAck)
	if err1 != nil || err2 != nil || gateFD < 3 || ackFD < 3 || gateFD == ackFD {
		os.Exit(127)
	}
	// Mark both pipe FDs close-on-exec so successful syscall.Exec closes ackFD
	// atomically (signaling confirmed transition to the parent) and never leaks
	// internal gate descriptors into the target executable.
	unix.CloseOnExec(gateFD)
	unix.CloseOnExec(ackFD)

	// Stage 1: emit validated ready marker proving the gate helper initialized
	// with valid descriptors before waiting for the parent's payload.
	if err := writeFullFD(ackFD, []byte(execGateMagicReady)); err != nil {
		_ = unix.Close(gateFD)
		_ = unix.Close(ackFD)
		os.Exit(127)
	}

	var hdr [8]byte
	if err := readFullFD(gateFD, hdr[:]); err != nil {
		_ = unix.Close(gateFD)
		writeExecGateAckErrFD(ackFD, syscall.EIO)
		os.Exit(127)
	}
	if string(hdr[:4]) != execGateFrameMagic {
		_ = unix.Close(gateFD)
		writeExecGateAckErrFD(ackFD, syscall.EINVAL)
		os.Exit(127)
	}
	bodyLen := binary.BigEndian.Uint32(hdr[4:8])
	if bodyLen == 0 || bodyLen > darwinMaxExecGatePayloadBytes {
		_ = unix.Close(gateFD)
		writeExecGateAckErrFD(ackFD, syscall.EINVAL)
		os.Exit(127)
	}
	body := make([]byte, bodyLen)
	if err := readFullFD(gateFD, body); err != nil {
		_ = unix.Close(gateFD)
		writeExecGateAckErrFD(ackFD, syscall.EIO)
		os.Exit(127)
	}
	_ = unix.Close(gateFD)

	path, args, env, hasEnv, ok := decodeExecGatePayload(body)
	if !ok || hasNulByte(path) || hasAnyNulByte(args) || hasAnyNulByte(env) {
		writeExecGateAckErrFD(ackFD, syscall.EINVAL)
		os.Exit(127)
	}
	if len(args) == 0 {
		args = []string{path}
	}
	if !hasEnv {
		env = os.Environ()
	}
	env = dedupEnvUnix(env)

	// Stage 2: emit exec-transition marker immediately prior to syscall.Exec.
	// A parent observing READY + EXEC + clean EOF knows syscall.Exec replaced
	// the image; a helper killed pre-exec yields READY without EXEC and fails.
	if err := writeFullFD(ackFD, []byte(execGateMagicExec)); err != nil {
		_ = unix.Close(ackFD)
		os.Exit(127)
	}

	// Replace process image in-place, preserving exact PID, PGID, birth
	// StartToken, and the parent's already-attached kqueue EVFILT_PROC watch.
	execErr := syscall.Exec(path, args, env)
	var errno syscall.Errno
	if !errors.As(execErr, &errno) {
		errno = syscall.ENOEXEC
	}
	writeExecGateAckErrFD(ackFD, errno)
	os.Exit(127)
}

func execGateLineageEnv(normEnv []string, gateChildFD, ackChildFD int) []string {
	// Pass only the minimal lineage tags + gate FD numbers to the short-lived
	// gate stub so secrets stay strictly on the anonymous pipe while
	// trackLineageProcessPlatform still sees exact launch ownership tags.
	out := make([]string, 0, 10)
	for _, entry := range normEnv {
		k, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if IsExactLineageEnvKey(k) {
			out = append(out, entry)
		}
	}
	out = append(out,
		envExecGateFD+"="+strconv.Itoa(gateChildFD),
		envExecAckFD+"="+strconv.Itoa(ackChildFD),
	)
	return out
}

type startGate struct {
	origPath       string
	origArgs       []string
	origEnv        []string
	origExtraFiles []*os.File
	origStdin      io.Reader
	swappedStdin   bool
	restoreEnvOnly bool
	stdinR         *os.File
	stdinW         *os.File
	gateR          *os.File
	gateW          *os.File
	ackR           *os.File
	ackW           *os.File
	payload        []byte
	active         bool
}

func prepareBypassEnvSanitize(cmd *exec.Cmd) *startGate {
	effectiveEnv := cmd.Env
	if effectiveEnv == nil {
		effectiveEnv = os.Environ()
	}
	if !envHasReservedExecGateKey(effectiveEnv) {
		return nil
	}
	origEnv := cmd.Env
	cmd.Env = stripReservedExecGateEnv(effectiveEnv)
	return &startGate{
		origEnv:        origEnv,
		restoreEnvOnly: true,
	}
}

// prepareStartGatePlatform validates command NUL bytes, strips reserved
// internal start-gate variables from ALL launches (including untracked,
// Credential, and inherited-environment bypasses), and installs a controlled
// 2-pipe exec gate on Darwin for tracked launches so the child stays alive and
// blocked on gateR until the parent has captured its birth StartToken and
// attached kqueue EVFILT_PROC.
func prepareStartGatePlatform(cmd *exec.Cmd, tracked bool) (*startGate, error) {
	if cmd == nil || cmd.Path == "" {
		return nil, nil
	}
	if cmd.Err != nil {
		return nil, cmd.Err
	}
	// Reject NUL bytes consistently across Path, Args, and Env with a
	// fork/exec *os.PathError wrapping syscall.EINVAL before spawning.
	if hasNulByte(cmd.Path) || hasAnyNulByte(cmd.Args) || hasAnyNulByte(cmd.Env) {
		return nil, &os.PathError{
			Op:   "fork/exec",
			Path: cmd.Path,
			Err:  syscall.EINVAL,
		}
	}
	return buildStartGatePlatform(cmd, tracked), nil
}

func buildStartGatePlatform(cmd *exec.Cmd, tracked bool) *startGate {
	if !tracked || (cmd.SysProcAttr != nil && (cmd.SysProcAttr.Credential != nil || cmd.SysProcAttr.Chroot != "")) {
		return prepareBypassEnvSanitize(cmd)
	}
	selfExe, err := os.Executable()
	if err != nil || selfExe == "" {
		return prepareBypassEnvSanitize(cmd)
	}
	origArgs := slices.Clone(cmd.Args)
	if len(origArgs) == 0 {
		origArgs = []string{cmd.Path}
	}
	hasEnv := cmd.Env != nil
	var normEnv []string
	if hasEnv {
		normEnv = dedupEnvUnix(cmd.Env)
	}
	payloadBytes, err := encodeExecGatePayload(cmd.Path, origArgs, normEnv, hasEnv)
	if err != nil {
		return prepareBypassEnvSanitize(cmd)
	}
	gateR, gateW, err := os.Pipe()
	if err != nil {
		return prepareBypassEnvSanitize(cmd)
	}
	ackR, ackW, err := os.Pipe()
	if err != nil {
		_ = gateR.Close()
		_ = gateW.Close()
		return prepareBypassEnvSanitize(cmd)
	}

	var stdinR, stdinW *os.File
	var origStdin io.Reader
	swappedStdin := false
	if cmd.Stdin != nil {
		if _, isFile := cmd.Stdin.(*os.File); !isFile {
			// Defer reading from arbitrary io.Reader stdin (such as an unread
			// io.Pipe) until exec confirmation succeeds so failed starts like
			// ENOENT never block in os/exec's stdin copier goroutine.
			stdinR, stdinW, err = os.Pipe()
			if err != nil {
				_ = gateR.Close()
				_ = gateW.Close()
				_ = ackR.Close()
				_ = ackW.Close()
				return prepareBypassEnvSanitize(cmd)
			}
			origStdin = cmd.Stdin
			swappedStdin = true
		}
	}

	origExtra := cmd.ExtraFiles
	gateChildFD := 3 + len(origExtra)
	ackChildFD := gateChildFD + 1

	g := &startGate{
		origPath:       cmd.Path,
		origArgs:       cmd.Args,
		origEnv:        cmd.Env,
		origExtraFiles: origExtra,
		origStdin:      origStdin,
		swappedStdin:   swappedStdin,
		stdinR:         stdinR,
		stdinW:         stdinW,
		gateR:          gateR,
		gateW:          gateW,
		ackR:           ackR,
		ackW:           ackW,
		payload:        payloadBytes,
		active:         true,
	}

	cmd.Path = selfExe
	cmd.Args = []string{selfExe}
	cmd.Env = execGateLineageEnv(normEnv, gateChildFD, ackChildFD)
	if swappedStdin {
		cmd.Stdin = stdinR
	}
	nextExtra := make([]*os.File, len(origExtra)+2)
	copy(nextExtra, origExtra)
	nextExtra[len(origExtra)] = gateR
	nextExtra[len(origExtra)+1] = ackW
	cmd.ExtraFiles = nextExtra
	return g
}

func (g *startGate) afterStart(cmd *exec.Cmd, startErr error) {
	if g == nil {
		return
	}
	if g.restoreEnvOnly {
		cmd.Env = g.origEnv
		g.restoreEnvOnly = false
		return
	}
	if !g.active {
		return
	}
	cmd.Path = g.origPath
	cmd.Args = g.origArgs
	cmd.Env = g.origEnv
	cmd.ExtraFiles = g.origExtraFiles
	if g.swappedStdin {
		cmd.Stdin = g.origStdin
	}
	if g.gateR != nil {
		_ = g.gateR.Close()
		g.gateR = nil
	}
	if g.ackW != nil {
		_ = g.ackW.Close()
		g.ackW = nil
	}
	if g.stdinR != nil {
		_ = g.stdinR.Close()
		g.stdinR = nil
	}
	if startErr != nil {
		g.abort()
	}
}

func isSkipStdinCopyErr(err error) bool {
	if err == nil {
		return true
	}
	return errors.Is(err, syscall.EPIPE) || errors.Is(err, os.ErrClosed)
}

func newDeferredStdinCopy(writer *os.File) *deferredStdinCopy {
	return &deferredStdinCopy{
		writer: writer,
		done:   make(chan struct{}),
	}
}

func (sc *deferredStdinCopy) setErr(err error) {
	if sc == nil || err == nil {
		return
	}
	sc.mu.Lock()
	if sc.err == nil {
		sc.err = err
	}
	sc.mu.Unlock()
}

func (g *startGate) release(ctx context.Context, pid int) (*deferredStdinCopy, error) {
	if g == nil || !g.active {
		return nil, nil
	}
	g.active = false
	gateW := g.gateW
	ackR := g.ackR
	g.gateW = nil
	g.ackR = nil
	defer func() {
		if gateW != nil {
			_ = gateW.Close()
		}
		if ackR != nil {
			_ = ackR.Close()
		}
	}()

	closeDeferredStdin := func() {
		if g.stdinW != nil {
			_ = g.stdinW.Close()
			g.stdinW = nil
		}
	}

	if ctx == nil {
		ctx = context.Background()
	}
	handshakeCtx, cancel := context.WithTimeout(ctx, darwinExecGateHandshakeTimeout)
	defer cancel()

	if err := handshakeCtx.Err(); err != nil {
		if pid > 1 {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		closeDeferredStdin()
		return nil, context.Cause(handshakeCtx)
	}

	done := make(chan struct{})
	watchDone := make(chan struct{})
	var abortedByCtx atomic.Bool
	go func() {
		defer close(watchDone)
		select {
		case <-handshakeCtx.Done():
			abortedByCtx.Store(true)
			if pid > 1 {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
			now := time.Now()
			_ = gateW.SetWriteDeadline(now)
			_ = ackR.SetReadDeadline(now)
		case <-done:
		}
	}()

	var readyBuf [len(execGateMagicReady)]byte
	_, readyErr := io.ReadFull(ackR, readyBuf[:])
	if readyErr != nil || string(readyBuf[:]) != execGateMagicReady {
		close(done)
		<-watchDone
		if pid > 1 {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		closeDeferredStdin()
		if err := handshakeCtx.Err(); err != nil {
			return nil, context.Cause(handshakeCtx)
		}
		return nil, &os.PathError{
			Op:   "fork/exec",
			Path: g.origPath,
			Err:  syscall.EPIPE,
		}
	}

	writeErr := writeFullFile(gateW, g.payload)
	ackTail, readErr := io.ReadAll(io.LimitReader(ackR, 32))

	close(done)
	<-watchDone

	if errno, hasErr := parseExecGateErrTail(ackTail); hasErr {
		closeDeferredStdin()
		return nil, &os.PathError{
			Op:   "fork/exec",
			Path: g.origPath,
			Err:  errno,
		}
	}
	if abortedByCtx.Load() || handshakeCtx.Err() != nil {
		if pid > 1 {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		closeDeferredStdin()
		return nil, context.Cause(handshakeCtx)
	}
	if writeErr != nil || readErr != nil || string(ackTail) != execGateMagicExec {
		if pid > 1 {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		closeDeferredStdin()
		return nil, &os.PathError{
			Op:   "fork/exec",
			Path: g.origPath,
			Err:  syscall.EPIPE,
		}
	}

	// Exec transition confirmed: now begin copying deferred non-file stdin,
	// tracked on the ownership lease so Wait/Release always close stdinW
	// promptly and surface non-EPIPE reader errors.
	if g.stdinW != nil {
		origStdin := g.origStdin
		stdinW := g.stdinW
		g.stdinW = nil
		sc := newDeferredStdinCopy(stdinW)
		go func() {
			defer func() {
				sc.closeWriter()
				close(sc.done)
			}()
			var buf [32 * 1024]byte
			for {
				nr, rerr := origStdin.Read(buf[:])
				if nr > 0 {
					if werr := writeFullFile(stdinW, buf[:nr]); werr != nil {
						if !isSkipStdinCopyErr(werr) {
							sc.setErr(werr)
						}
						return
					}
				}
				if rerr != nil {
					if rerr != io.EOF {
						sc.setErr(rerr)
					}
					return
				}
			}
		}()
		return sc, nil
	}
	return nil, nil
}

func (g *startGate) abort() {
	if g == nil {
		return
	}
	g.active = false
	if g.gateR != nil {
		_ = g.gateR.Close()
		g.gateR = nil
	}
	if g.gateW != nil {
		_ = g.gateW.Close()
		g.gateW = nil
	}
	if g.ackR != nil {
		_ = g.ackR.Close()
		g.ackR = nil
	}
	if g.ackW != nil {
		_ = g.ackW.Close()
		g.ackW = nil
	}
	if g.stdinR != nil {
		_ = g.stdinR.Close()
		g.stdinR = nil
	}
	if g.stdinW != nil {
		_ = g.stdinW.Close()
		g.stdinW = nil
	}
}
