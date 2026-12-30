package workspace

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// HarnessSkill is local discovery metadata for a user-installed Skill owned by
// a non-Codex/non-Claude Runtime harness (such as Pi, Antigravity, Gemini CLI,
// Cursor, OpenCode, or Hermes). Path never crosses the wire.
type HarnessSkill struct {
	Name, Description, Path, Source string
	Enabled                         bool
}

type harnessSkillRoot struct {
	dir    string
	source string
}

// HarnessSkillRoots returns the ordered local Skill roots for a harness Runtime.
func HarnessSkillRoots(runtimeType, userHome, piAgentDir string) []string {
	specs := harnessSkillRootSpecs(runtimeType, userHome, piAgentDir)
	roots := make([]string, 0, len(specs))
	for _, spec := range specs {
		roots = append(roots, spec.dir)
	}
	return roots
}

func harnessSkillRootSpecs(runtimeType, userHome, piAgentDir string) []harnessSkillRoot {
	userHome = strings.TrimSpace(userHome)
	piAgentDir = strings.TrimSpace(piAgentDir)
	sharedAgents := ""
	if userHome != "" {
		sharedAgents = filepath.Join(userHome, ".agents", "skills")
	}

	var specs []harnessSkillRoot
	add := func(dir, source string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		specs = append(specs, harnessSkillRoot{dir: dir, source: source})
	}

	switch runtimeType {
	case "pi":
		if piAgentDir != "" {
			add(filepath.Join(piAgentDir, "skills"), "pi")
		} else if userHome != "" {
			add(filepath.Join(userHome, ".pi", "agent", "skills"), "pi")
		}
		add(sharedAgents, "user")
	case "antigravity":
		if userHome != "" {
			add(filepath.Join(userHome, ".gemini", "config", "skills"), "antigravity")
			add(filepath.Join(userHome, ".gemini", "antigravity", "skills"), "antigravity")
		}
		add(sharedAgents, "user")
	case "gemini":
		if userHome != "" {
			add(filepath.Join(userHome, ".gemini", "skills"), "gemini")
		}
		add(sharedAgents, "user")
	case "cursor":
		if userHome != "" {
			add(filepath.Join(userHome, ".cursor", "skills"), "cursor")
		}
		add(sharedAgents, "user")
	case "opencode":
		if userHome != "" {
			add(filepath.Join(userHome, ".config", "opencode", "skills"), "opencode")
		}
		add(sharedAgents, "user")
	case "hermes":
		if userHome != "" {
			add(filepath.Join(userHome, ".hermes", "skills"), "hermes")
		}
		add(sharedAgents, "user")
	case "dsh":
		if userHome != "" {
			add(filepath.Join(userHome, ".dsh", "skills"), "dsh")
		}
		add(sharedAgents, "user")
	}
	return specs
}

// DiscoverHarnessSkills reads user-owned Skill trees for a Runtime harness
// without importing their files. Hidden directories are skipped, symlink
// escapes outside the allowed Skill roots or non-regular/hard-linked SKILL.md
// targets are rejected, and valid cross-root links are deduplicated by
// canonical path.
func DiscoverHarnessSkills(runtimeType, userHome, piAgentDir string) ([]HarnessSkill, error) {
	specs := harnessSkillRootSpecs(runtimeType, userHome, piAgentDir)
	if len(specs) == 0 {
		return nil, nil
	}
	allowedCanonicalRoots := make([]string, 0, len(specs))
	for _, spec := range specs {
		resolved, err := resolveDirectoryLinkPath(spec.dir)
		if err != nil {
			if isPermissionError(err) {
				return nil, ErrSkillDirectoryUnreadable
			}
			continue
		}
		allowedCanonicalRoots = append(allowedCanonicalRoots, filepath.Clean(resolved))
	}
	var result []HarnessSkill
	seen := map[string]bool{}
	scannedEntries := 0
	scan := func(root, source, scopeLabel string) error {
		entries, exceeded, err := readBoundedDirEntries(root, MaxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return err
		}
		if exceeded {
			return skillScanLimitError(scopeLabel)
		}
		scannedEntries += len(entries)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") || !safeSkillDiscoveryComponent(entry.Name()) {
				continue
			}
			entryPath := filepath.Join(root, entry.Name())
			entryInfo, lstatErr := lstatSkillPath(entryPath)
			if lstatErr != nil {
				if isPermissionError(lstatErr) {
					return ErrSkillDirectoryUnreadable
				}
				continue
			}
			isLink := isDirectoryLinkMode(entryInfo.Mode())
			if entryInfo.Mode().IsRegular() || (!entryInfo.IsDir() && !isLink) {
				continue
			}
			canonicalDir, err := resolveDirectoryLinkPath(entryPath)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				// Per-entry fault tolerance (matching DiscoverClaudeSkills): reject
				// individual ELOOP/invalid reparse entries without wiping valid sibling
				// skills; root EACCES and scan limits still fail closed.
				continue
			}
			canonicalDir = filepath.Clean(canonicalDir)
			if !isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) || !safeSkillDiscoveryComponent(filepath.Base(canonicalDir)) {
				continue
			}
			dirInfo, err := statSkillPath(canonicalDir)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				continue
			}
			if !dirInfo.IsDir() {
				continue
			}
			raw, ok, permErr := readConfinedSkillManifestChecked(canonicalDir)
			if permErr != nil {
				return ErrSkillDirectoryUnreadable
			}
			if !ok {
				continue
			}
			metaName, metaDesc, ok := ParseHarnessSkillManifest(raw)
			if !ok {
				continue
			}
			canonicalManifest := filepath.Join(canonicalDir, "SKILL.md")
			if seen[canonicalManifest] {
				continue
			}
			if len(result) >= 256 {
				return errors.New("Harness Skill catalog exceeds 256 entries")
			}
			seen[canonicalManifest] = true
			result = append(result, HarnessSkill{
				Name:        metaName,
				Description: metaDesc,
				Path:        canonicalManifest,
				Source:      source,
				Enabled:     true,
			})
		}
		return nil
	}
	for _, spec := range specs {
		scopeLabel := spec.source + " skills"
		if spec.source == "user" {
			scopeLabel = "~/.agents/skills"
		}
		if err := scan(spec.dir, spec.source, scopeLabel); err != nil {
			return nil, err
		}
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result, nil
}

func isWithinAnyCanonicalRoot(roots []string, target string) bool {
	for _, root := range roots {
		rel, err := filepath.Rel(root, target)
		if err != nil {
			continue
		}
		if rel != "." && rel != ".." && !filepath.IsAbs(rel) && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

// ParseHarnessSkillManifest validates and parses raw SKILL.md bytes using the
// exact 64 KiB size cap, frontmatter parser, and Skill component rules
// enforced by DiscoverHarnessSkills.
func ParseHarnessSkillManifest(raw []byte) (name, description string, ok bool) {
	if len(raw) == 0 || len(raw) > 64*1024 {
		return "", "", false
	}
	meta, valid := parseSkillFrontmatter(raw)
	if !valid || !safeSkillDiscoveryComponent(meta.Name) {
		return "", "", false
	}
	return meta.Name, meta.Description, true
}

func readConfinedSkillManifestChecked(canonicalDir string) ([]byte, bool, error) {
	dirRoot, err := openSkillRoot(canonicalDir)
	if err != nil {
		if isPermissionError(err) {
			return nil, false, err
		}
		return nil, false, nil
	}
	defer dirRoot.Close()
	info, err := dirRoot.Lstat("SKILL.md")
	if err != nil {
		if isPermissionError(err) {
			return nil, false, err
		}
		return nil, false, nil
	}
	if !info.Mode().IsRegular() || info.Size() > 64*1024 {
		return nil, false, nil
	}
	file, err := dirRoot.OpenFile("SKILL.md", antigravitySeedReadFlags, 0)
	if err != nil {
		if isPermissionError(err) {
			return nil, false, err
		}
		return nil, false, nil
	}
	defer file.Close()
	statInfo, err := file.Stat()
	if err != nil || !statInfo.Mode().IsRegular() || statInfo.Size() > 64*1024 || !os.SameFile(info, statInfo) {
		return nil, false, nil
	}
	if err := verifySingleLinkFile(file); err != nil {
		return nil, false, nil
	}
	raw, err := io.ReadAll(io.LimitReader(file, 64*1024+1))
	if err != nil || len(raw) > 64*1024 {
		return nil, false, nil
	}
	return raw, true, nil
}
