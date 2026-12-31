//go:build !windows

package storage

import "syscall"

const blobOpenNoFollowFlag = syscall.O_NOFOLLOW
