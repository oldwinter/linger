//go:build !unix

package process

import "syscall"

func isETXTBSY(error) bool { return false }

func cloneSysProcAttr(attr *syscall.SysProcAttr) *syscall.SysProcAttr {
	if attr == nil {
		return nil
	}
	copied := *attr
	return &copied
}
