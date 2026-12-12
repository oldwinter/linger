package workspace

import (
	"errors"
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
	}
	return specs
}

// DiscoverHarnessSkills reads user-owned Skill trees for a Runtime harness
// without importing their files. Hidden directories are skipped, and symlinks
// are deduplicated by canonical SKILL.md path.
func DiscoverHarnessSkills(runtimeType, userHome, piAgentDir string) ([]HarnessSkill, error) {
	specs := harnessSkillRootSpecs(runtimeType, userHome, piAgentDir)
	if len(specs) == 0 {
		return nil, nil
	}
	var result []HarnessSkill
	seen := map[string]bool{}
	scan := func(root, source string) error {
		entries, err := os.ReadDir(root)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if len(result) >= 256 {
				return errors.New("Harness Skill catalog exceeds 256 entries")
			}
			if strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			path := filepath.Join(root, entry.Name(), "SKILL.md")
			info, err := os.Stat(path)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			if !info.Mode().IsRegular() || info.Size() > 64*1024 {
				continue
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			meta, ok := parseSkillFrontmatter(raw)
			if !ok {
				continue
			}
			canonical, err := filepath.EvalSymlinks(path)
			if err != nil {
				return err
			}
			if seen[canonical] {
				continue
			}
			seen[canonical] = true
			result = append(result, HarnessSkill{
				Name:        meta.Name,
				Description: meta.Description,
				Path:        canonical,
				Source:      source,
				Enabled:     true,
			})
		}
		return nil
	}
	for _, spec := range specs {
		if err := scan(spec.dir, spec.source); err != nil {
			return nil, err
		}
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result, nil
}
