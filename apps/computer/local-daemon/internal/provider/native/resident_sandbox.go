package native

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// residentSandboxFingerprint hashes the persistent OS sandbox confinement of a
// resident process so a run.start never adopts a parked process launched with a
// weaker or mismatched sandbox boundary (for example an unsandboxed prestart or
// different writable/read-only/denied roots). Unsandboxed profiles return the
// empty string (matching Go's zero value for resident struct fields), while any
// sandboxed profile returns a non-empty "sha256:..." digest. Transient
// per-operation temp directories allocated under profile.TempBase are excluded
// because a reused resident keeps the spawning operation's retained temp
// directory across turns.
func residentSandboxFingerprint(profile Profile) string {
	if profile.SandboxPolicy == nil {
		return ""
	}
	policy := *profile.SandboxPolicy
	tempBase := ""
	if trimmed := strings.TrimSpace(profile.TempBase); trimmed != "" && filepath.IsAbs(trimmed) {
		tempBase = filepath.Clean(trimmed)
	}
	transientTemps := map[string]struct{}{}
	for _, key := range []string{"TMPDIR", "TMP", "TEMP", "GOTMPDIR", "CLAUDE_CODE_TMPDIR"} {
		for k, v := range profile.Env {
			if !strings.EqualFold(k, key) {
				continue
			}
			trimmed := strings.TrimSpace(v)
			if trimmed == "" || !filepath.IsAbs(trimmed) {
				continue
			}
			clean := filepath.Clean(trimmed)
			if isTransientOperationTempPath(clean, tempBase) {
				transientTemps[clean] = struct{}{}
			}
		}
	}

	sum := sha256.New()
	writeField := func(label, value string) {
		var n [8]byte
		binary.BigEndian.PutUint64(n[:], uint64(len(label)))
		_, _ = sum.Write(n[:])
		_, _ = sum.Write([]byte(label))
		binary.BigEndian.PutUint64(n[:], uint64(len(value)))
		_, _ = sum.Write(n[:])
		_, _ = sum.Write([]byte(value))
	}
	writePaths := func(label string, paths []string, skipTransient bool) {
		normalized := make([]string, 0, len(paths))
		for _, raw := range paths {
			trimmed := strings.TrimSpace(raw)
			if trimmed == "" {
				continue
			}
			clean := filepath.Clean(trimmed)
			if skipTransient {
				if _, skip := transientTemps[clean]; skip {
					continue
				}
			}
			if !slices.Contains(normalized, clean) {
				normalized = append(normalized, clean)
			}
		}
		slices.Sort(normalized)
		for _, p := range normalized {
			writeField(label, p)
		}
	}

	writeField("enforced", "true")
	writeField("require_enforcement", strconv.FormatBool(profile.SandboxApplyOptions.RequireEnforcement))
	writeField("read_only_sweep", strconv.FormatBool(policy.ReadOnlySweep))
	writeField("allow_network_outbound", strconv.FormatBool(policy.AllowNetworkOutbound))
	writePaths("read_only", policy.ReadOnlyPaths, false)
	writePaths("sealed_files_in_writable_dirs", policy.SealedFilesInWritableDirs, false)
	writePaths("readable", policy.ReadablePaths, false)
	writePaths("writable", policy.WritablePaths, true)
	writePaths("denied", policy.DeniedPaths, false)
	writePaths("denied_unix", policy.DeniedUnixSockets, false)
	return "sha256:" + hex.EncodeToString(sum.Sum(nil))
}

func isTransientOperationTempPath(cleanPath, cleanTempBase string) bool {
	base := filepath.Base(cleanPath)
	if !strings.HasPrefix(base, localworkspace.TaskTempDirPrefix) {
		return false
	}
	if cleanTempBase != "" {
		return filepath.Clean(filepath.Dir(cleanPath)) == cleanTempBase
	}
	return true
}
