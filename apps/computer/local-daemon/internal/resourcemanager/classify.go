package resourcemanager

import (
	"path/filepath"
	"strings"
)

func classifyManagedCategory(p rawOSProcess, localModelsRoot string) string {
	joined := strings.ToLower(p.Name + " " + p.ExecPath + " " + strings.Join(p.Args, " "))
	if localModelsRoot != "" && targetsDirectory(p, localModelsRoot) {
		return CategoryLocalModels
	}
	for _, marker := range []string{"omlx", "llama-server", "llama.cpp", "mlx_lm", "whisper", "kokoro", "sherpa", "local-speech", "local-tts"} {
		if strings.Contains(joined, marker) {
			return CategoryLocalModels
		}
	}
	return CategoryCoreEngine
}

func classifyProcessRole(p rawOSProcess, category string) string {
	if category == CategoryOrphans {
		return RoleOrphan
	}
	if category == CategoryLocalModels {
		return RoleModel
	}
	if category == CategoryParkedResidents {
		return RoleResident
	}
	name := strings.ToLower(p.Name)
	joined := strings.ToLower(p.Name + " " + p.ExecPath + " " + strings.Join(p.Args, " "))
	switch {
	case strings.Contains(joined, "chromium") || strings.Contains(joined, "chrome") || strings.Contains(joined, "playwright") || strings.Contains(joined, "webkit"):
		return RoleBrowser
	case strings.Contains(joined, "claude") || strings.Contains(joined, "codex") || strings.Contains(joined, "antigravity") || strings.Contains(joined, "pi-coding"):
		return RoleHarness
	case name == "sh" || name == "zsh" || name == "bash" || name == "fish" || name == "cmd.exe" || name == "pwsh":
		return RoleShell
	case strings.Contains(joined, "vite") || strings.Contains(joined, "tsc") || strings.Contains(joined, "esbuild") || strings.Contains(joined, "webpack") || strings.Contains(joined, "cargo") || strings.Contains(joined, "go test") || strings.Contains(joined, "vitest") || strings.Contains(joined, "jest") || strings.Contains(joined, "rustc"):
		return RoleBuild
	case category == CategoryActiveTasks:
		return RoleAgent
	default:
		return RoleHelper
	}
}

func targetsDirectory(p rawOSProcess, root string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	check := func(candidate string) bool {
		return isWithinDir(candidate, root)
	}
	if check(p.CWD) || check(envVal(p, "PWD")) || check(p.ExecPath) {
		return true
	}
	for _, arg := range p.Args {
		if check(arg) {
			return true
		}
		if _, rhs, ok := strings.Cut(arg, "="); ok && check(rhs) {
			return true
		}
	}
	return false
}

func targetsWorkitemWorktree(p rawOSProcess, root string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	check := func(candidate string) bool {
		if !isWithinDir(candidate, root) {
			return false
		}
		parts := strings.Split(filepath.ToSlash(filepath.Clean(candidate)), "/")
		for i := 0; i+1 < len(parts); i++ {
			seg := parts[i]
			if strings.HasPrefix(seg, "workitem_") &&
				len(seg) > len("workitem_") &&
				parts[i+1] == "wt" {
				return true
			}
		}
		return false
	}
	if check(p.CWD) || check(envVal(p, "PWD")) || check(p.ExecPath) {
		return true
	}
	for _, arg := range p.Args {
		if check(arg) {
			return true
		}
		if _, rhs, ok := strings.Cut(arg, "="); ok && check(rhs) {
			return true
		}
	}
	return false
}

func isWithinDir(candidate, root string) bool {
	candidate = strings.TrimSpace(candidate)
	root = strings.TrimSpace(root)
	if candidate == "" || root == "" {
		return false
	}
	cleanRoot := filepath.Clean(root)
	roots := []string{cleanRoot}
	if resolved, err := filepath.EvalSymlinks(cleanRoot); err == nil && resolved != "" && filepath.Clean(resolved) != cleanRoot {
		roots = append(roots, filepath.Clean(resolved))
	}
	cleanCand := filepath.Clean(candidate)
	cands := []string{cleanCand}
	if resolved, err := filepath.EvalSymlinks(cleanCand); err == nil && resolved != "" && filepath.Clean(resolved) != cleanCand {
		cands = append(cands, filepath.Clean(resolved))
	}
	for _, r := range roots {
		for _, c := range cands {
			rel, err := filepath.Rel(r, c)
			if err != nil {
				continue
			}
			if rel == "." {
				return true
			}
			if rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				return true
			}
		}
	}
	return false
}
