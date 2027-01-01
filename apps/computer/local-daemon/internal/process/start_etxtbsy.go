package process

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"reflect"
	"time"
	"unsafe"
)

// etxtbsyRetries bounds how many times Start calls exec.Cmd.Start again after
// Unix returns ETXTBSY. The window is a sibling fork that briefly inherits a
// writer's O_CLOEXEC descriptor before its own execve closes it
// (golang/go#22315).
const etxtbsyRetries = 8

func etxtbsyBackoff(attempt int) time.Duration {
	delay := time.Millisecond << attempt
	if delay > 50*time.Millisecond {
		return 50 * time.Millisecond
	}
	return delay
}

// startPreparedProcess starts cmd, retrying only a transient ETXTBSY that left
// the command reusable. The snapshot is taken before the platform start gate
// mutates Path, Args, Env, Stdin, and ExtraFiles. A retry never copies a live
// exec.Cmd: os/exec's watchCtx and pipe-copy goroutines keep the pointer they
// were started with, so adopting a clone would race Wait.
func startPreparedProcess(ctx context.Context, cmd *exec.Cmd, tracked bool) (*startGate, error) {
	if cmd == nil {
		return nil, errors.New("start owned command: nil command")
	}
	launch := snapshotExecLaunch(cmd)
	var gate *startGate
	var err error
	for attempt := 0; attempt <= etxtbsyRetries; attempt++ {
		if attempt > 0 {
			if !waitETXTBSYBackoff(ctx, attempt-1) {
				return gate, err
			}
			if !execLaunchReusable(launch) {
				return gate, err
			}
			restoreExecLaunch(cmd, launch)
			if !resetExecStartCalled(cmd) {
				return gate, err
			}
		}
		gate = prepareStartGatePlatform(cmd, tracked)
		err = cmd.Start()
		gate.afterStart(cmd, err)
		if err == nil || !isETXTBSY(err) {
			return gate, err
		}
		if !execLaunchReusable(launch) {
			return gate, err
		}
	}
	return gate, err
}

func waitETXTBSYBackoff(ctx context.Context, attempt int) bool {
	timer := time.NewTimer(etxtbsyBackoff(attempt))
	defer timer.Stop()
	if ctx == nil || ctx.Done() == nil {
		<-timer.C
		return true
	}
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

type execLaunch struct {
	path       string
	args       []string
	env        []string
	dir        string
	stdin      any
	stdout     any
	stderr     any
	extraFiles []*os.File
	waitDelay  time.Duration
}

func snapshotExecLaunch(cmd *exec.Cmd) execLaunch {
	return execLaunch{
		path:       cmd.Path,
		args:       append([]string(nil), cmd.Args...),
		env:        append([]string(nil), cmd.Env...),
		dir:        cmd.Dir,
		stdin:      cmd.Stdin,
		stdout:     cmd.Stdout,
		stderr:     cmd.Stderr,
		extraFiles: append([]*os.File(nil), cmd.ExtraFiles...),
		waitDelay:  cmd.WaitDelay,
	}
}

func restoreExecLaunch(cmd *exec.Cmd, launch execLaunch) {
	cmd.Path = launch.path
	cmd.Args = append([]string(nil), launch.args...)
	cmd.Env = append([]string(nil), launch.env...)
	cmd.Dir = launch.dir
	cmd.Stdin, _ = launch.stdin.(io.Reader)
	cmd.Stdout, _ = launch.stdout.(io.Writer)
	cmd.Stderr, _ = launch.stderr.(io.Writer)
	cmd.ExtraFiles = append([]*os.File(nil), launch.extraFiles...)
	cmd.WaitDelay = launch.waitDelay
	cmd.Process = nil
	cmd.ProcessState = nil
	cmd.Err = nil
}

// execLaunchReusable reports whether another Start on the same command can
// run. StdinPipe, StdoutPipe, and StderrPipe close their child-end files on
// any Start error, including ETXTBSY, so a retry would pass a closed
// descriptor. CommandContext is reusable: its watcher goroutine starts only
// after Start succeeds, and the unexported context stays on this pointer.
func execLaunchReusable(launch execLaunch) bool {
	return filesStillOpen(launch.stdin, launch.stdout, launch.stderr) && filesStillOpen(fileSlice(launch.extraFiles)...)
}

func fileSlice(files []*os.File) []any {
	out := make([]any, len(files))
	for i, file := range files {
		out[i] = file
	}
	return out
}

func filesStillOpen(values ...any) bool {
	for _, value := range values {
		file, ok := value.(*os.File)
		if !ok || file == nil {
			continue
		}
		if file.Fd() == ^uintptr(0) {
			return false
		}
	}
	return true
}

// resetExecStartCalled clears os/exec's one-shot start flag after a failed
// Start. The flag is set before pipes are created and the failure path closes
// those pipes, so the next Start allocates a fresh child.
func resetExecStartCalled(cmd *exec.Cmd) bool {
	field := reflect.ValueOf(cmd).Elem().FieldByName("startCalled")
	if !field.IsValid() || field.Kind() != reflect.Int32 {
		return false
	}
	// startCalled is unexported and not settable. A new exec.Cmd would drop
	// the context watcher and pipe goroutines that already captured this
	// pointer, so the retry clears the one-shot flag on the same command.
	ptr := (*int32)(unsafe.Pointer(field.UnsafeAddr())) //nolint:gosec // unexported startCalled has no setter
	*ptr = 0
	return true
}
