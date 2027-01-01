//go:build windows

package multimodal

import "os/exec"

func configureDetachedSessionAttr(_ *exec.Cmd) {}
