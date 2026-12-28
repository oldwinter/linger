//go:build !darwin

package process

import (
	"context"
	"os/exec"
)

type startGate struct{}

func prepareStartGatePlatform(*exec.Cmd, bool) (*startGate, error) { return nil, nil }
func (*startGate) afterStart(*exec.Cmd, error)                     {}
func (*startGate) release(context.Context, int) (*deferredStdinCopy, error) {
	return nil, nil
}
func (*startGate) abort() {}
