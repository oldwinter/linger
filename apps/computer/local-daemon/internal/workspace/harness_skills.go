package workspace

import (
	"errors"
	"fmt"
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
	label  string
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
	add := func(dir, label, source string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		specs = append(specs, harnessSkillRoot{dir: dir, label: label, source: source})
	}

	switch runtimeType {
	case "pi":
		if piAgentDir != "" {
			add(filepath.Join(piAgentDir, "skills"), "$PI_CODING_AGENT_DIR/skills", "pi")
		} else if userHome != "" {
			add(filepath.Join(userHome, ".pi", "agent", "skills"), "~/.pi/agent/skills", "pi")
		}
		add(sharedAgents, "~/.agents/skills", "user")
	case "antigravity":
		if userHome != "" {
			add(filepath.Join(userHome, ".gemini", "config", "skills"), "~/.gemini/config/skills", "antigravity")
			add(filepath.Join(userHome, ".gemini", "antigravity", "skills"), "~/.gemini/antigravity/skills", "antigravity")
		}
		add(sharedAgents, "~/.agents/skills", "user")
	case "gemini":
		if userHome != "" {
			add(filepath.Join(userHome, ".gemini", "skills"), "~/.gemini/skills", "gemini")
		}
		add(sharedAgents, "~/.agents/skills", "user")
	case "cursor":
		if userHome != "" {
			add(filepath.Join(userHome, ".cursor", "skills"), "~/.cursor/skills", "cursor")
		}
		add(sharedAgents, "~/.agents/skills", "user")
	case "opencode":
		if userHome != "" {
			add(filepath.Join(userHome, ".config", "opencode", "skills"), "~/.config/opencode/skills", "opencode")
		}
		add(sharedAgents, "~/.agents/skills", "user")
	case "hermes":
		if userHome != "" {
			add(filepath.Join(userHome, ".hermes", "skills"), "~/.hermes/skills", "hermes")
		}
		add(sharedAgents, "~/.agents/skills", "user")
	case "dsh":
		if userHome != "" {
			add(filepath.Join(userHome, ".dsh", "skills"), "~/.dsh/skills", "dsh")
		}
		add(sharedAgents, "~/.agents/skills", "user")
	}
	return specs
}

// DiscoverHarnessSkills reads user-owned Skill trees for a Runtime harness
// without importing their files. Hidden directories are skipped, symlink
// escapes outside the allowed Skill roots or non-regular SKILL.md targets are
// rejected, and valid cross-root links are deduplicated by canonical path.
func DiscoverHarnessSkills(runtimeType, userHome, piAgentDir string) ([]HarnessSkill, error) {
	specs := harnessSkillRootSpecs(runtimeType, userHome, piAgentDir)
	if len(specs) == 0 {
		return nil, nil
	}
	allowedCanonicalRoots := make([]string, 0, len(specs))
	for _, spec := range specs {
		resolved, err := resolveRealDirPath(spec.dir)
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
	scan := func(root, source, rootLabel string) error {
		resolvedRoot, resolveErr := resolveRealDirPath(root)
		if errors.Is(resolveErr, os.ErrNotExist) {
			return nil
		}
		if resolveErr != nil {
			if isPermissionError(resolveErr) {
				return ErrSkillDirectoryUnreadable
			}
			return nil
		}
		resolvedRoot = filepath.Clean(resolvedRoot)
		entries, exceeded, err := readBoundedDirEntries(resolvedRoot, MaxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return err
		}
		if exceeded {
			return fmt.Errorf("%w (%d entries in %s)", ErrSkillScanLimitExceeded, MaxCodexSkillScanEntries, rootLabel)
		}
		scannedEntries += len(entries)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			entryPath := filepath.Join(resolvedRoot, entry.Name())
			entryInfo, lstatErr := os.Lstat(entryPath)
			if lstatErr != nil {
				if isPermissionError(lstatErr) {
					return ErrSkillDirectoryUnreadable
				}
				continue
			}
			if entryInfo.Mode()&os.ModeIrregular != 0 && !isLinkFileInfo(entryInfo) {
				continue
			}
			canonicalDir, err := resolveDirEntryLinkTarget(entryPath, entryInfo)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				continue
			}
			canonicalDir = filepath.Clean(canonicalDir)
			if !isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) {
				continue
			}
			dirInfo, err := os.Stat(canonicalDir)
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
			meta, ok := parseSkillFrontmatter(raw)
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
				Name:        meta.Name,
				Description: meta.Description,
				Path:        canonicalManifest,
				Source:      source,
				Enabled:     true,
			})
		}
		return nil
	}
	for _, spec := range specs {
		if err := scan(spec.dir, spec.source, spec.label); err != nil {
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

func readConfinedSkillManifestChecked(canonicalDir string) ([]byte, bool, error) {
	dirRoot, _, err := openDirRootNonBlocking(canonicalDir, nil)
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
	if isLinkFileInfo(info) || !info.Mode().IsRegular() || info.Size() > 64*1024 {
		return nil, false, nil
	}
	file, err := dirRoot.OpenFile("SKILL.md", antigravitySeedReadFlags|nonBlockOpenFlag, 0)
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
	raw, err := io.ReadAll(io.LimitReader(file, 64*1024+1))
	if err != nil || len(raw) > 64*1024 {
		return nil, false, nil
	}
	return raw, true, nil
}
