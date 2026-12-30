//go:build !windows

package mcpproxy

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
)

type spillFileIdentity struct {
	dev uint64
	ino uint64
}

func captureSpillFileIdentity(file *os.File) (spillFileIdentity, fs.FileInfo, error) {
	if file == nil {
		return spillFileIdentity{}, nil, errors.New("spill file handle is nil")
	}
	info, err := file.Stat()
	if err != nil {
		return spillFileIdentity{}, nil, err
	}
	if !info.Mode().IsRegular() {
		return spillFileIdentity{}, nil, errors.New("spill artifact is not a regular file")
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return spillFileIdentity{}, nil, errors.New("spill artifact stat metadata is unavailable")
	}
	if stat.Nlink != 1 {
		return spillFileIdentity{}, nil, errors.New("spill artifact must have a single link")
	}
	return spillFileIdentity{
		dev: statFieldUint64(stat.Dev),
		ino: statFieldUint64(stat.Ino),
	}, info, nil
}

func statFieldUint64[T ~int32 | ~int64 | ~uint16 | ~uint32 | ~uint64](v T) uint64 {
	return uint64(v)
}
