//go:build !darwin && !linux

package sandbox

import (
	"context"
	"fmt"
	"os/exec"
	"runtime"
)

// Probe reports OS sandbox availability on non-Darwin/non-Linux platforms.
// Windows relies on per-file read-only DACLs and Job Objects until Restricted
// Token / AppContainer wrapping is added.
func Probe() Capabilities {
	return Capabilities{
		Available:      false,
		Backend:        BackendNone,
		DegradedReason: fmt.Sprintf("OS process sandbox wrapper is not implemented on %s", runtime.GOOS),
	}
}

// WrapCommand returns ErrSandboxUnavailable on platforms without a process
// sandbox wrapper.
func WrapCommand(_ context.Context, policy Policy, _ string, _ ...string) (*exec.Cmd, error) {
	if err := policy.Validate(); err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("%w: unsupported platform %s", ErrSandboxUnavailable, runtime.GOOS)
}

// ApplyCurrentProcess returns ErrApplySelfUnsupported on platforms without
// in-process OS sandboxing.
func ApplyCurrentProcess(policy Policy) error {
	if err := policy.Validate(); err != nil {
		return err
	}
	return ErrApplySelfUnsupported
}

// ExecSandboxed returns ErrSandboxUnavailable on platforms without in-process
// OS sandboxing.
func ExecSandboxed(policy Policy, _ string, _ []string, _ []string) error {
	if err := policy.Validate(); err != nil {
		return err
	}
	return fmt.Errorf("%w: unsupported platform %s", ErrSandboxUnavailable, runtime.GOOS)
}
