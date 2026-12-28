package permission

import (
	"os"
	stdpath "path"
	"path/filepath"
	"runtime"
	"strings"
)

// CodexTaskLink is the Context's own shared Task link: its workspace-relative Path
// and the real Task directory it must point at.
type CodexTaskLink struct {
	Path   string
	Target string
}

var patchHeaders = []string{"*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: "}

// CodexPatchAllowed reports whether an apply_patch call only adds, edits, moves,
// or deletes ordinary files inside the workspace, which Claude's acceptEdits
// allows too. Paths are resolved against the turn's cwd; any path outside the
// workspace, through a symlink, or into a protected entry sends the patch to
// the judge, as does a patch whose headers cannot be read. The one exception
// is taskLinks: the shared Task links the daemon owns for this Context, which a
// patch may pass through only while each still points at its own Task.
func CodexPatchAllowed(patch, cwd, workspace string, taskLinks ...CodexTaskLink) bool {
	if workspace == "" || !filepath.IsAbs(workspace) {
		return false
	}
	if cwd == "" {
		cwd = workspace
	}
	paths := 0
	for _, line := range strings.Split(patch, "\n") {
		line = strings.TrimRight(line, "\r")
		if !strings.HasPrefix(line, "*** ") || line == "*** Begin Patch" || line == "*** End Patch" || line == "*** End of File" {
			continue
		}
		path, known := "", false
		for _, header := range patchHeaders {
			if strings.HasPrefix(line, header) {
				path, known = strings.TrimSpace(strings.TrimPrefix(line, header)), true
			}
		}
		if !known || path == "" || !ordinaryWorkspacePath(path, cwd, workspace, taskLinks) {
			return false
		}
		paths++
	}
	return paths > 0
}

var windowsReservedDeviceNames = map[string]bool{
	"con":       true,
	"prn":       true,
	"aux":       true,
	"nul":       true,
	"conin$":    true,
	"conout$":   true,
	"com0":      true,
	"com1":      true,
	"com2":      true,
	"com3":      true,
	"com4":      true,
	"com5":      true,
	"com6":      true,
	"com7":      true,
	"com8":      true,
	"com9":      true,
	"com\u00b9": true,
	"com\u00b2": true,
	"com\u00b3": true,
	"lpt0":      true,
	"lpt1":      true,
	"lpt2":      true,
	"lpt3":      true,
	"lpt4":      true,
	"lpt5":      true,
	"lpt6":      true,
	"lpt7":      true,
	"lpt8":      true,
	"lpt9":      true,
	"lpt\u00b9": true,
	"lpt\u00b2": true,
	"lpt\u00b3": true,
}

func isWindowsUNCOrDevicePath(p string) bool {
	return strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, "//")
}

// isWindowsReservedDeviceSegment reports whether a single path segment maps to
// a Windows kernel DOS device name (or consists solely of trailing dots/spaces
// other than "." / "..").
func isWindowsReservedDeviceSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return false
	}
	trimmed := strings.TrimRight(seg, ". ")
	if trimmed == "" {
		return true
	}
	stem := trimmed
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	stem = strings.TrimRight(stem, ". ")
	if stem == "" {
		return false
	}
	return windowsReservedDeviceNames[strings.ToLower(stem)]
}

func hasWindowsReservedDeviceSegment(slashed string) bool {
	for _, seg := range strings.Split(slashed, "/") {
		if isWindowsReservedDeviceSegment(seg) {
			return true
		}
	}
	return false
}

func ordinaryWorkspacePath(path, cwd, workspace string, taskLinks []CodexTaskLink) bool {
	if path == "" || cwd == "" || workspace == "" || !filepath.IsAbs(workspace) || !filepath.IsAbs(cwd) {
		return false
	}
	if strings.ContainsRune(path, '\x00') || isWindowsUNCOrDevicePath(path) {
		return false
	}
	// Reject Windows root-relative ("\Windows\..."), POSIX root-relative on
	// Windows ("/tmp/..." where filepath.IsAbs is false), and Windows
	// drive-relative ("D:evil.txt") or cross-OS drive paths before joining cwd.
	if strings.HasPrefix(path, `\`) {
		return false
	}
	if strings.HasPrefix(path, "/") && !filepath.IsAbs(path) {
		return false
	}
	if (hasWindowsDrivePrefix(path) || filepath.VolumeName(path) != "") && !filepath.IsAbs(path) {
		return false
	}

	resolved := path
	if !filepath.IsAbs(path) {
		if strings.ContainsRune(path, ':') {
			return false
		}
		rawSlash := strings.ReplaceAll(path, `\`, "/")
		if hasProtectedSegment(rawSlash, false) || hasWindowsReservedDeviceSegment(rawSlash) {
			return false
		}
		resolved = filepath.Join(cwd, filepath.FromSlash(rawSlash))
	} else if !validateAbsCodexPatchPath(path, workspace) {
		return false
	}

	relative, err := filepath.Rel(workspace, filepath.Clean(resolved))
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return false
	}
	if strings.ContainsRune(relative, ':') {
		return false
	}
	slashRel := strings.ReplaceAll(relative, `\`, "/")
	cleanSlashRel := stdpath.Clean(slashRel)
	if cleanSlashRel == "" || cleanSlashRel == "." || cleanSlashRel == ".." ||
		strings.HasPrefix(cleanSlashRel, "../") || strings.HasPrefix(cleanSlashRel, "/") {
		return false
	}
	if filepath.Separator == '/' && strings.ContainsRune(relative, '\\') {
		return false
	}
	if hasWindowsReservedDeviceSegment(slashRel) || hasWindowsReservedDeviceSegment(cleanSlashRel) {
		return false
	}
	if IsProtectedWorkspacePath(relative) {
		return false
	}
	parts := strings.Split(cleanSlashRel, "/")
	current := workspace
	for idx, part := range parts {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			// The rest of the path is created by the patch itself.
			continue
		}
		if err != nil {
			return false
		}
		if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || isSweepPlatformReparsePoint(current, info) {
			if !taskLink(workspace, current, taskLinks) {
				return false
			}
			continue
		}
		if !info.IsDir() {
			if idx < len(parts)-1 {
				return false
			}
			if !codexPatchTargetSafeLinkCount(current, info) {
				return false
			}
		}
	}
	return true
}

func hasRawParentTraversalSegment(slashed string) bool {
	for _, seg := range strings.Split(slashed, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

// validateAbsCodexPatchPath checks raw pre-clean segments of an absolute patch
// path against the workspace prefix so paths such as "C:\ws\.git\..\safe.txt"
// or "/ws/nul/../safe.txt" are rejected consistently with relative paths
// without rejecting benign parent directories above workspace.
func validateAbsCodexPatchPath(rawPath, workspace string) bool {
	rawSlash := strings.ReplaceAll(rawPath, `\`, "/")
	wsSlash := strings.TrimRight(strings.ReplaceAll(filepath.Clean(workspace), `\`, "/"), "/")
	if wsSlash == "" {
		return false
	}
	hasPrefix := false
	if len(rawSlash) > len(wsSlash) && rawSlash[len(wsSlash)] == '/' {
		if runtime.GOOS == "windows" || hasValidWindowsDriveRoot(wsSlash) {
			hasPrefix = strings.EqualFold(rawSlash[:len(wsSlash)], wsSlash)
		} else {
			hasPrefix = rawSlash[:len(wsSlash)] == wsSlash
		}
	}
	if hasPrefix {
		tail := rawSlash[len(wsSlash)+1:]
		if strings.ContainsRune(tail, ':') {
			return false
		}
		return !hasRawParentTraversalSegment(tail) &&
			!hasProtectedSegment(tail, false) &&
			!hasWindowsReservedDeviceSegment(tail)
	}
	if hasSweepNTFSADSColon(rawPath) {
		return false
	}
	return !hasRawParentTraversalSegment(rawSlash)
}

func taskLink(workspace, path string, taskLinks []CodexTaskLink) bool {
	for _, link := range taskLinks {
		if link.Path == "" || link.Target == "" || filepath.Join(workspace, link.Path) != path {
			continue
		}
		// A link the Agent swapped for one to elsewhere is no longer its Task.
		target, err := os.Readlink(path)
		return err == nil && filepath.Clean(target) == filepath.Clean(link.Target)
	}
	return false
}
