//go:build !unix

package localmedia

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

var errDescriptorInsecure = errors.New("gateway descriptor has unsafe path, type, permissions, or size")

// readDescriptorFile opens a loopback gateway descriptor file after verifying
// that it is an absolute, non-traversal regular file and bounds the read size.
func readDescriptorFile(descPath string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 || !filepath.IsAbs(descPath) || strings.ContainsRune(descPath, '\x00') {
		return nil, errDescriptorInsecure
	}
	for _, seg := range strings.Split(filepath.ToSlash(descPath), "/") {
		if seg == ".." {
			return nil, errDescriptorInsecure
		}
	}
	cleanPath := filepath.Clean(descPath)
	linfo, err := os.Lstat(cleanPath)
	if err != nil || !linfo.Mode().IsRegular() || linfo.Size() > maxBytes {
		return nil, errDescriptorInsecure
	}
	f, err := os.Open(cleanPath)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()

	finfo, err := f.Stat()
	if err != nil || !finfo.Mode().IsRegular() || !os.SameFile(linfo, finfo) || finfo.Size() > maxBytes {
		return nil, errDescriptorInsecure
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errDescriptorInsecure
	}
	return data, nil
}
