//go:build darwin

package process

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

const (
	envExecGateFD = "LINGERX_INTERNAL_EXEC_GATE_FD"
	envExecAckFD  = "LINGERX_INTERNAL_EXEC_ACK_FD"
)

type execGatePayload struct {
	Path string   `json:"path"`
	Args []string `json:"args"`
	Env  []string `json:"env"`
}

type execGateAck struct {
	Errno   int    `json:"errno"`
	Message string `json:"message,omitempty"`
}

func init() {
	rawGate := os.Getenv(envExecGateFD)
	if rawGate == "" {
		return
	}
	runDarwinExecGateChild(rawGate, os.Getenv(envExecAckFD))
}

func runDarwinExecGateChild(rawGate, rawAck string) {
	gateFD, err1 := strconv.Atoi(rawGate)
	ackFD, err2 := strconv.Atoi(rawAck)
	if err1 != nil || err2 != nil || gateFD < 3 || ackFD < 3 {
		os.Exit(127)
	}
	// Ensure ackFD closes automatically on successful syscall.Exec so the
	// parent observes EOF immediately without waiting for child exit.
	unix.CloseOnExec(ackFD)

	gateFile := os.NewFile(uintptr(gateFD), "exec-gate-read")
	data, readErr := io.ReadAll(gateFile)
	_ = gateFile.Close()
	if readErr != nil || len(data) == 0 {
		writeExecGateAck(ackFD, syscall.EIO, "exec gate read failed")
		os.Exit(127)
	}
	var payload execGatePayload
	if err := json.Unmarshal(data, &payload); err != nil || payload.Path == "" {
		writeExecGateAck(ackFD, syscall.EINVAL, "exec gate payload invalid")
		os.Exit(127)
	}
	args := payload.Args
	if len(args) == 0 {
		args = []string{payload.Path}
	}
	env := payload.Env
	if env == nil {
		env = stripExecGateEnv(os.Environ())
	}
	// Replace process image in-place, preserving exact PID, PGID, birth
	// StartToken, and the parent's already-attached kqueue EVFILT_PROC watch.
	execErr := syscall.Exec(payload.Path, args, env)
	var errno syscall.Errno
	if !errors.As(execErr, &errno) {
		errno = syscall.ENOEXEC
	}
	writeExecGateAck(ackFD, errno, execErr.Error())
	os.Exit(127)
}

func writeExecGateAck(ackFD int, errno syscall.Errno, msg string) {
	ackFile := os.NewFile(uintptr(ackFD), "exec-gate-ack")
	if ackFile == nil {
		return
	}
	raw, _ := json.Marshal(execGateAck{Errno: int(errno), Message: msg})
	_, _ = ackFile.Write(raw)
	_ = ackFile.Close()
}

func stripExecGateEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		if k, _, ok := strings.Cut(entry, "="); ok && (k == envExecGateFD || k == envExecAckFD) {
			continue
		}
		out = append(out, entry)
	}
	return out
}

func execGateLineageEnv(origEnv []string, gateChildFD, ackChildFD int) []string {
	// Pass only the minimal lineage tags + gate FD numbers to the short-lived
	// gate stub so secrets stay strictly on the anonymous pipe while
	// trackLineageProcessPlatform still sees exact launch ownership tags.
	out := make([]string, 0, 10)
	for _, entry := range origEnv {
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
	gateR          *os.File
	gateW          *os.File
	ackR           *os.File
	ackW           *os.File
	payload        []byte
	active         bool
}

// prepareStartGatePlatform installs a controlled 2-pipe exec gate on Darwin
// for tracked launches so the child stays alive and blocked on gateR until the
// parent has captured its birth StartToken and attached kqueue EVFILT_PROC
// (eliminating ESRCH on fast-exiting roots such as /usr/bin/true).
func prepareStartGatePlatform(cmd *exec.Cmd, tracked bool) *startGate {
	if !tracked || cmd == nil || cmd.Err != nil || cmd.Path == "" {
		return nil
	}
	if cmd.SysProcAttr != nil && (cmd.SysProcAttr.Credential != nil || cmd.SysProcAttr.Chroot != "") {
		return nil
	}
	selfExe, err := os.Executable()
	if err != nil || selfExe == "" {
		return nil
	}
	origArgs := slices.Clone(cmd.Args)
	if len(origArgs) == 0 {
		origArgs = []string{cmd.Path}
	}
	origEnv := slices.Clone(cmd.Env)
	payloadBytes, err := json.Marshal(execGatePayload{
		Path: cmd.Path,
		Args: origArgs,
		Env:  origEnv,
	})
	if err != nil {
		return nil
	}
	gateR, gateW, err := os.Pipe()
	if err != nil {
		return nil
	}
	ackR, ackW, err := os.Pipe()
	if err != nil {
		_ = gateR.Close()
		_ = gateW.Close()
		return nil
	}

	origExtra := cmd.ExtraFiles
	gateChildFD := 3 + len(origExtra)
	ackChildFD := gateChildFD + 1

	g := &startGate{
		origPath:       cmd.Path,
		origArgs:       cmd.Args,
		origEnv:        cmd.Env,
		origExtraFiles: origExtra,
		gateR:          gateR,
		gateW:          gateW,
		ackR:           ackR,
		ackW:           ackW,
		payload:        payloadBytes,
		active:         true,
	}

	cmd.Path = selfExe
	cmd.Args = []string{selfExe}
	cmd.Env = execGateLineageEnv(origEnv, gateChildFD, ackChildFD)
	nextExtra := make([]*os.File, len(origExtra)+2)
	copy(nextExtra, origExtra)
	nextExtra[len(origExtra)] = gateR
	nextExtra[len(origExtra)+1] = ackW
	cmd.ExtraFiles = nextExtra
	return g
}

func (g *startGate) afterStart(cmd *exec.Cmd, startErr error) {
	if g == nil || !g.active {
		return
	}
	cmd.Path = g.origPath
	cmd.Args = g.origArgs
	cmd.Env = g.origEnv
	cmd.ExtraFiles = g.origExtraFiles
	if g.gateR != nil {
		_ = g.gateR.Close()
		g.gateR = nil
	}
	if g.ackW != nil {
		_ = g.ackW.Close()
		g.ackW = nil
	}
	if startErr != nil {
		g.abort()
	}
}

func (g *startGate) release() error {
	if g == nil || !g.active {
		return nil
	}
	g.active = false
	_, _ = g.gateW.Write(g.payload)
	_ = g.gateW.Close()
	g.gateW = nil

	ackBytes, _ := io.ReadAll(g.ackR)
	_ = g.ackR.Close()
	g.ackR = nil

	if len(ackBytes) > 0 {
		var ack execGateAck
		if json.Unmarshal(ackBytes, &ack) == nil && ack.Errno != 0 {
			return &os.PathError{
				Op:   "fork/exec",
				Path: g.origPath,
				Err:  syscall.Errno(ack.Errno),
			}
		}
		return &os.PathError{
			Op:   "fork/exec",
			Path: g.origPath,
			Err:  syscall.ENOEXEC,
		}
	}
	return nil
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
}
