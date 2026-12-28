//go:build !darwin

package process

import (
	"context"
	"os/exec"
)

type startGate struct{}

func prepareStartGatePlatform(*exec.Cmd, bool) *startGate { return nil }
func (*startGate) afterStart(*exec.Cmd, error)            {}
func (*startGate) release(context.Context, int) error     { return nil }
func (*startGate) abort()                                 {}
