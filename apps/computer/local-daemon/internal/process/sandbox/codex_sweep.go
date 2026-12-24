package sandbox

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// Keep the identities captured at exclusive creation. A different, otherwise
// valid UUID file must not inherit the grant when the profile is compiled.
type sweepInstallationID struct {
	path, temp, value       string
	file, parent, operation os.FileInfo
}

var errSweepStorage = errors.New("Codex sweep requires private operation storage and an exclusive installation_id")

// HasSweepInstallationID reports whether the daemon prepared a one-shot Codex ID.
func (p Policy) HasSweepInstallationID() bool { return p.installationID != nil }

// WithCodexSweepInstallationID never adopts an existing file, including in a
// previously used sweep home. The caller owns cleanup of the entire projection.
func (p Policy) WithCodexSweepInstallationID(home, temp string) (Policy, error) {
	if p.installationID != nil || !strings.HasPrefix(filepath.Base(home), ".evicting-codex-sweep-") ||
		filepath.Base(filepath.Dir(home)) != "codex" || filepath.Clean(home) != home || p.Validate() != nil {
		return Policy{}, errSweepStorage
	}
	id := &sweepInstallationID{path: filepath.Join(home, "installation_id"), temp: temp}
	if err := id.checkRoots(p); err != nil {
		return Policy{}, err
	}
	var err error
	if id.parent, err = os.Lstat(home); err != nil {
		return Policy{}, errSweepStorage
	}
	if id.operation, err = os.Lstat(temp); err != nil {
		return Policy{}, errSweepStorage
	}
	value, err := uuid.NewRandom()
	if err != nil {
		return Policy{}, errSweepStorage
	}
	id.value = value.String()
	root, err := os.OpenRoot(home)
	if err != nil {
		return Policy{}, errSweepStorage
	}
	defer root.Close()
	if info, err := root.Stat("."); err != nil || !os.SameFile(info, id.parent) {
		return Policy{}, errSweepStorage
	}
	file, err := root.OpenFile("installation_id", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return Policy{}, errSweepStorage
	}
	// Codex 0.180.0 tries to repair any other mode. Set the exact mode on
	// our newly created descriptor inside the private 0700 projection so the
	// child never needs chmod, even when the daemon runs with umask 077.
	_, writeErr := file.WriteString(id.value)
	modeErr := file.Chmod(0o644)
	id.file, err = file.Stat()
	if closeErr := file.Close(); err != nil || writeErr != nil || modeErr != nil || closeErr != nil {
		return Policy{}, errSweepStorage
	}
	p.installationID = id
	if err := p.Validate(); err != nil {
		return Policy{}, err
	}
	return p, nil
}

func (id *sweepInstallationID) checkRoots(p Policy) error {
	home := filepath.Dir(id.path)
	if runtime.GOOS != "darwin" || !p.ReadOnlySweep || !slices.Contains(p.ReadOnlyPaths, home) ||
		len(p.WritablePaths) != 1 || p.WritablePaths[0] != id.temp ||
		sweepPathWithin(home, id.temp) || sweepPathWithin(id.temp, home) {
		return errSweepStorage
	}
	for _, path := range []string{filepath.Dir(home), home, id.temp} {
		if !filepath.IsAbs(path) || strings.ContainsAny(path, "\x00\r\n") || privatefs.CheckPath(path, "directory", true) != nil {
			return errSweepStorage
		}
		if resolved, err := filepath.EvalSymlinks(path); err != nil || resolved != path {
			return errSweepStorage
		}
	}
	// The home is the only read-only boundary this exception can cross.
	// Reject an overlapping workspace, credential path or control socket.
	protected := slices.Concat(p.ReadOnlyPaths, p.DeniedPaths, p.DeniedUnixSockets)
	homeIndex := slices.Index(p.ReadOnlyPaths, home)
	for i, path := range protected {
		if i == homeIndex {
			continue
		}
		resolved, err := filepath.EvalSymlinks(path)
		// Before exclusive creation only the leaf can be missing from an
		// alias of the ID. Resolve its existing parent without creating it.
		if errors.Is(err, os.ErrNotExist) && filepath.Base(path) == "installation_id" {
			resolved, err = filepath.EvalSymlinks(filepath.Dir(filepath.Clean(path)))
			resolved = filepath.Join(resolved, "installation_id")
		}
		if sweepPathWithin(id.path, path) || (err == nil && sweepPathWithin(id.path, resolved)) {
			return errSweepStorage
		}
	}
	return nil
}

func (id *sweepInstallationID) validate(p Policy) error {
	if err := id.checkRoots(p); err != nil {
		return err
	}
	for path, want := range map[string]os.FileInfo{filepath.Dir(id.path): id.parent, id.temp: id.operation, id.path: id.file} {
		if info, err := os.Lstat(path); err != nil || want == nil || !os.SameFile(info, want) {
			return errSweepStorage
		}
	}
	// OpenRead rejects symlinks, non-regular files, other owners and hard links.
	file, err := privatefs.OpenRead(id.path, false)
	if err != nil {
		return errSweepStorage
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !os.SameFile(id.file, info) || info.Mode() != 0o644 {
		return errSweepStorage
	}
	data, err := io.ReadAll(io.LimitReader(file, 37))
	if err != nil || string(data) != id.value {
		return errSweepStorage
	}
	return nil
}

func sweepPathWithin(path, parent string) bool {
	rel, err := filepath.Rel(parent, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
