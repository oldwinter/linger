//go:build darwin || linux

package sandbox

import (
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
)

func resolveCommandPath(cmd *exec.Cmd) (string, []string, error) {
	program := strings.TrimSpace(cmd.Path)
	if program == "" && len(cmd.Args) > 0 {
		program = strings.TrimSpace(cmd.Args[0])
	}
	if program == "" {
		return "", nil, errors.New("sandbox command has empty executable path")
	}
	if !filepath.IsAbs(program) {
		if lookedUp, err := exec.LookPath(program); err == nil {
			program = lookedUp
		}
	}
	var tail []string
	if len(cmd.Args) > 1 {
		tail = append([]string(nil), cmd.Args[1:]...)
	}
	return program, tail, nil
}

// resolvePathPreserveMissing canonicalizes the deepest existing ancestor of
// path via filepath.EvalSymlinks while preserving any not-yet-created suffix.
// On macOS this maps /var/folders/... to /private/var/folders/... so Seatbelt
// rules always match kernel vnode paths.
func resolvePathPreserveMissing(path string) string {
	clean := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	var tail []string
	cur := clean
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return clean
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil && resolved != "" {
			parts := make([]string, 0, 1+len(tail))
			parts = append(parts, filepath.Clean(resolved))
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Join(parts...)
		}
	}
}
