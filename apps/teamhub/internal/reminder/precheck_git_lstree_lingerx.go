package reminder

import (
	"bytes"
	"path/filepath"
	"strings"
)

func filterProtectedGitLsTreeOutput(raw []byte, truncated bool, args []string, resolvedRoot string) []byte {
	if len(raw) == 0 {
		return nil
	}
	inv, ok := parseReadOnlyGitInvocation(args)
	if !ok {
		return nil
	}
	nulDelim := false
	nameOnly := false
	for _, a := range inv.subArgs {
		if a == "--" {
			break
		}
		if a == "-z" {
			nulDelim = true
			continue
		}
		if strings.HasPrefix(a, "--") {
			flagName, _, hasEq := strings.Cut(a, "=")
			if !hasEq && len(flagName) >= 8 {
				for _, opt := range []string{"--name-only", "--name-status"} {
					if strings.HasPrefix(opt, flagName) {
						nameOnly = true
						break
					}
				}
			}
			continue
		}
		if strings.HasPrefix(a, "-") && strings.ContainsRune(a[1:], 'z') {
			nulDelim = true
		}
	}

	relPrefix := ""
	if resolvedRoot != "" && len(inv.globalCDirs) > 0 {
		relPrefix = filepath.ToSlash(filepath.Clean(filepath.Join(inv.globalCDirs...)))
		if relPrefix == "." {
			relPrefix = ""
		}
	}
	treePathPrefix := ""
	if len(inv.preDoubleDashArgs) > 0 {
		if _, p, _, isRevPath := splitGitRevPathSpec(inv.preDoubleDashArgs[0]); isRevPath {
			treePathPrefix = strings.TrimLeft(filepath.ToSlash(p), "/")
		}
	}

	delim := byte('\n')
	if nulDelim {
		delim = 0
	}

	// Drop any incomplete trailing fragment when truncated so partial protected
	// paths can never leak into Detail.
	work := raw
	hadTrailingDelim := len(work) > 0 && work[len(work)-1] == delim
	if truncated && !hadTrailingDelim {
		last := bytes.LastIndexByte(work, delim)
		if last < 0 {
			return nil
		}
		work = work[:last+1]
	}

	var out bytes.Buffer
	out.Grow(len(work))
	for _, rec := range bytes.Split(bytes.TrimSuffix(work, []byte{delim}), []byte{delim}) {
		if len(rec) == 0 {
			continue
		}
		entryPath := string(rec)
		if !nameOnly {
			if _, afterTab, hasTab := strings.Cut(entryPath, "\t"); hasTab {
				entryPath = afterTab
			}
		}
		if !nulDelim {
			entryPath = strings.TrimSuffix(entryPath, "\r")
		}
		if isProtectedGitLsTreeEntry(entryPath, relPrefix, treePathPrefix) {
			continue
		}
		out.Write(rec)
		out.WriteByte(delim)
	}
	return out.Bytes()
}

func isProtectedGitLsTreeEntry(entryPath, relPrefix, treePathPrefix string) bool {
	if isProtectedPrecheckPath(entryPath) {
		return true
	}
	if relPrefix != "" && isProtectedPrecheckPath(relPrefix+"/"+entryPath) {
		return true
	}
	if treePathPrefix != "" && isProtectedPrecheckPath(treePathPrefix+"/"+entryPath) {
		return true
	}
	return false
}
