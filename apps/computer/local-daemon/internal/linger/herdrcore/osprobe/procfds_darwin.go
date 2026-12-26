//go:build darwin

package osprobe

import (
	"context"
	"encoding/binary"
	"errors"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	// XNU bsd/sys/proc_info.h call numbers and flavors.
	procInfoCallPIDInfo   = 2
	procInfoCallPIDFDInfo = 3

	procPIDListFDs       = 1
	procPIDFDVnodePath   = 2
	proxFDTypeVnode      = 1
	sizeOfProcFDInfo     = 8
	sizeOfVnodeFDPath    = 1200
	vnodeFDPathOffset    = 176
	vnodeFDPathMaxLength = 1024
	maxPIDFDsToInspect   = 4096
	maxPIDFDBufBytes     = 256 << 10
)

// OpenFilePaths returns absolute filesystem paths currently held open by pid
// using Darwin's native proc_info kernel interface (zero subprocess forks,
// CGO_ENABLED=0 compatible).
func OpenFilePaths(ctx context.Context, pid int32) ([]string, error) {
	if pid <= 0 {
		return nil, errors.New("pid must be positive")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	// Query required buffer size first by passing NULL buffer.
	needed, _, errno := unix.Syscall6(
		unix.SYS_PROC_INFO,
		procInfoCallPIDInfo,
		uintptr(pid),
		procPIDListFDs,
		0,
		0,
		0,
	)
	if errno != 0 {
		return nil, errno
	}
	if needed == 0 {
		return nil, nil
	}
	bufSize := int(needed) + 16*sizeOfProcFDInfo
	if bufSize > maxPIDFDBufBytes {
		bufSize = maxPIDFDBufBytes
	}
	buf := make([]byte, bufSize)
	n, _, errno := unix.Syscall6(
		unix.SYS_PROC_INFO,
		procInfoCallPIDInfo,
		uintptr(pid),
		procPIDListFDs,
		0,
		uintptr(unsafe.Pointer(&buf[0])), //nolint:gosec // G103: Darwin proc_info kernel ABI requires buffer pointer.
		uintptr(len(buf)),
	)
	if errno != 0 {
		return nil, errno
	}

	count := int(n) / sizeOfProcFDInfo
	if count > maxPIDFDsToInspect {
		count = maxPIDFDsToInspect
	}
	if count == 0 {
		return nil, nil
	}

	var vnodeBuf [sizeOfVnodeFDPath]byte
	paths := make([]string, 0, min(count, 64))
	seen := make(map[string]struct{}, min(count, 64))

	for i := range count {
		if ctx.Err() != nil {
			return paths, ctx.Err()
		}
		off := i * sizeOfProcFDInfo
		fd := int32(binary.LittleEndian.Uint32(buf[off : off+4]))
		fdType := binary.LittleEndian.Uint32(buf[off+4 : off+8])
		if fdType != proxFDTypeVnode || fd < 0 {
			continue
		}
		got, _, fdErrno := unix.Syscall6(
			unix.SYS_PROC_INFO,
			procInfoCallPIDFDInfo,
			uintptr(pid),
			procPIDFDVnodePath,
			uintptr(uint64(fd)),
			uintptr(unsafe.Pointer(&vnodeBuf[0])), //nolint:gosec // G103: Darwin proc_info kernel ABI requires struct pointer.
			uintptr(len(vnodeBuf)),
		)
		if fdErrno != 0 {
			if fdErrno == syscall.EBADF || fdErrno == syscall.ENOENT || fdErrno == syscall.EPERM {
				continue
			}
			continue
		}
		if int(got) < vnodeFDPathOffset+1 {
			continue
		}
		pathBytes := vnodeBuf[vnodeFDPathOffset : vnodeFDPathOffset+vnodeFDPathMaxLength]
		pathStr := cStringBytes(pathBytes)
		if pathStr == "" || pathStr[0] != '/' {
			continue
		}
		if _, dup := seen[pathStr]; dup {
			continue
		}
		seen[pathStr] = struct{}{}
		paths = append(paths, pathStr)
	}
	return paths, nil
}

func cStringBytes(buf []byte) string {
	for i, b := range buf {
		if b == 0 {
			return string(buf[:i])
		}
	}
	return string(buf)
}
