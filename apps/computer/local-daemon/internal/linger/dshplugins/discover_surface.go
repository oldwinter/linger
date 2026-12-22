package dshplugins

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"

	yaml "gopkg.in/yaml.v3"
)

const (
	maxPatchInspectBytes = 256 * 1024
	maxSkillInspectBytes = 64 * 1024
)

type cordisPatchRow struct {
	ID       string           `yaml:"id"`
	Name     string           `yaml:"name"`
	Disabled any              `yaml:"disabled"`
	Config   map[string]any   `yaml:"config"`
	Insert   []cordisPatchRow `yaml:"insert"`
}

// discoverExtensionSurface safely inspects enabled bundles in `linger-acp`
// (and optional host `cordis.patch.yml` when host extension reuse is enabled)
// using `os.OpenRoot` + `Lstat` regular-file checks (no symlink traversal) to
// extract read-only, secret-redacted MCP server summaries and Skill summaries.
func discoverExtensionSurface(
	managedProfileDir string,
	install dshInstallInfo,
	enabledBundles []string,
	titles map[string][2]string,
	hostDSHHome string,
	allowHostPlugins bool,
) ([]ExtensionMCPServer, []ExtensionSkill, error) {
	mcpMap := map[string]ExtensionMCPServer{}
	skillMap := map[string]ExtensionSkill{}

	// Inspect each enabled user bundle inside managedProfileDir/node_modules or
	// install.PackageRoot/node_modules.
	for _, pkgName := range enabledBundles {
		if pkgName == CoreProfileBaseBundle || pkgName == CoreProfileACPBundle || !isValidNPMPackageName(pkgName) {
			continue
		}
		t := titles[pkgName]
		titleEn, titleZh := t[0], t[1]
		if titleEn == "" {
			titleEn = humanizeBundleName(pkgName)
		}

		pkgDir, err := resolveSafeBundleDirectoryWithErr(managedProfileDir, install.PackageRoot, pkgName)
		if err != nil {
			return nil, nil, fmt.Errorf("inspect enabled extension %s: %w", pkgName, err)
		}
		if pkgDir == "" {
			continue
		}
		if err := inspectBundlePackageDir(pkgDir, pkgName, titleEn, titleZh, mcpMap, skillMap); err != nil {
			return nil, nil, fmt.Errorf("inspect enabled extension %s surface: %w", pkgName, err)
		}
	}

	// Inspect profile-level cordis.patch.yml for user-configured mcp-manager entries.
	if managedProfileDir != "" {
		if err := inspectPatchFileInRoot(managedProfileDir, "cordis.patch.yml", "linger-acp", "DeepSeek Harness", "DeepSeek Harness", mcpMap); err != nil {
			return nil, nil, fmt.Errorf("inspect managed profile patch: %w", err)
		}
	}
	if allowHostPlugins && hostDSHHome != "" {
		if err := inspectPatchFileInRoot(filepath.Join(hostDSHHome, "profiles", "acp"), "cordis.patch.yml", "host-acp", "Local DeepSeek Environment", "\u672c\u5730 DeepSeek \u73af\u5883", mcpMap); err != nil {
			return nil, nil, fmt.Errorf("inspect host acp patch: %w", err)
		}
		if err := inspectPatchFileInRoot(hostDSHHome, "cordis.patch.yml", "host-dsh", "Local DeepSeek Environment", "\u672c\u5730 DeepSeek \u73af\u5883", mcpMap); err != nil {
			return nil, nil, fmt.Errorf("inspect host dsh patch: %w", err)
		}
	}

	mcps := make([]ExtensionMCPServer, 0, len(mcpMap))
	for _, srv := range mcpMap {
		mcps = append(mcps, srv)
	}
	sort.Slice(mcps, func(i, j int) bool {
		if mcps[i].Name != mcps[j].Name {
			return mcps[i].Name < mcps[j].Name
		}
		return mcps[i].SourceExtension < mcps[j].SourceExtension
	})

	skills := make([]ExtensionSkill, 0, len(skillMap))
	for _, sk := range skillMap {
		skills = append(skills, sk)
	}
	sort.Slice(skills, func(i, j int) bool {
		if skills[i].Name != skills[j].Name {
			return skills[i].Name < skills[j].Name
		}
		return skills[i].SourceExtension < skills[j].SourceExtension
	})

	return mcps, skills, nil
}

func resolveSafeBundleDirectoryWithErr(managedProfileDir, installPkgRoot, pkgName string) (string, error) {
	rel := packageNodeModulesRelPath(pkgName)
	if rel == "" {
		return "", nil
	}
	candidates := []string{}
	if managedProfileDir != "" {
		candidates = append(candidates, filepath.Join(managedProfileDir, rel))
	}
	if installPkgRoot != "" {
		candidates = append(candidates, filepath.Join(installPkgRoot, rel))
	}
	for _, candidate := range candidates {
		resolved, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return "", err
		}
		info, err := os.Stat(resolved)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return "", err
		}
		if !info.IsDir() {
			continue
		}
		raw, err := readBoundedRegularFile(filepath.Join(resolved, "package.json"), maxManifestReadBytes)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return "", err
		}
		var manifest dshPackageManifestJSON
		if json.Unmarshal(raw, &manifest) == nil && manifest.Name == pkgName {
			return resolved, nil
		}
	}
	return "", nil
}

func inspectBundlePackageDir(
	pkgDir string,
	pkgName string,
	titleEn string,
	titleZh string,
	mcpMap map[string]ExtensionMCPServer,
	skillMap map[string]ExtensionSkill,
) error {
	root, err := os.OpenRoot(pkgDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()

	// 1. Inspect bundle patch file(s) declared in package.json for MCP servers.
	manifestRaw, err := readBoundedFromRoot(root, "package.json", maxManifestReadBytes)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil {
		var manifest dshPackageManifestJSON
		if json.Unmarshal(manifestRaw, &manifest) == nil && manifest.DSH != nil && manifest.DSH.Bundle != nil {
			for _, relPatch := range extractBundlePatchPaths(manifest.DSH.Bundle.Patch) {
				rawPatch, pErr := readBoundedFromRoot(root, relPatch, maxPatchInspectBytes)
				if pErr != nil {
					if errors.Is(pErr, os.ErrNotExist) {
						continue
					}
					return pErr
				}
				collectMCPFromPatchBytes(rawPatch, pkgName, titleEn, titleZh, mcpMap)
			}
		}
	}

	// 2. Inspect bundled skills/<skill-dir>/SKILL.md safely via OpenRoot (O_NOFOLLOW semantics).
	return collectSkillsFromRoot(root, "skills", pkgName, titleEn, titleZh, skillMap)
}

func inspectPatchFileInRoot(
	dir string,
	fileName string,
	sourcePkg string,
	titleEn string,
	titleZh string,
	mcpMap map[string]ExtensionMCPServer,
) error {
	if strings.TrimSpace(dir) == "" {
		return nil
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()
	raw, err := readBoundedFromRoot(root, fileName, maxPatchInspectBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	collectMCPFromPatchBytes(raw, sourcePkg, titleEn, titleZh, mcpMap)
	return nil
}

func extractBundlePatchPaths(patch any) []string {
	var rawPaths []string
	switch v := patch.(type) {
	case string:
		rawPaths = []string{v}
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok {
				rawPaths = append(rawPaths, s)
			}
		}
	}
	out := make([]string, 0, len(rawPaths))
	for _, p := range rawPaths {
		cleaned := filepath.Clean(strings.TrimPrefix(strings.TrimSpace(p), "./"))
		if cleaned == "" || cleaned == "." || strings.HasPrefix(cleaned, "..") || filepath.IsAbs(cleaned) {
			continue
		}
		out = append(out, cleaned)
	}
	return out
}

func collectMCPFromPatchBytes(
	raw []byte,
	sourcePkg string,
	titleEn string,
	titleZh string,
	mcpMap map[string]ExtensionMCPServer,
) {
	var rows []cordisPatchRow
	if err := yaml.Unmarshal(raw, &rows); err != nil {
		return
	}
	var visit func(list []cordisPatchRow)
	visit = func(list []cordisPatchRow) {
		for _, row := range list {
			if len(row.Insert) > 0 {
				visit(row.Insert)
			}
			rowDisabled, _ := row.Disabled.(bool)
			if row.Name == "@deepseek-ai/dsh-mcp-manager/server" && row.Config != nil {
				serverName, _ := row.Config["serverName"].(string)
				serverName = strings.TrimSpace(serverName)
				if serverName == "" {
					continue
				}
				transport, _ := row.Config["transport"].(string)
				endpoint := redactMCPEndpoint(transport, row.Config)
				mcpMap[serverName+"\x00"+sourcePkg] = ExtensionMCPServer{
					Name:                   serverName,
					Transport:              normalizeMCPTransport(transport),
					Endpoint:               endpoint,
					SourceExtension:        sourcePkg,
					SourceExtensionTitle:   titleEn,
					SourceExtensionTitleZh: titleZh,
					Enabled:                !rowDisabled,
				}
			}
			if (row.ID == "mcp-manager" || row.Name == "@deepseek-ai/dsh-mcp-manager") && row.Config != nil {
				serversRaw, ok := row.Config["servers"].(map[string]any)
				if !ok {
					continue
				}
				for serverName, rawSpec := range serversRaw {
					trimmedName := strings.TrimSpace(serverName)
					spec, ok := rawSpec.(map[string]any)
					if trimmedName == "" || !ok {
						continue
					}
					enabled := !rowDisabled
					if en, hasEn := spec["enabled"].(bool); hasEn {
						enabled = enabled && en
					}
					transport, _ := spec["transport"].(string)
					endpoint := redactMCPEndpoint(transport, spec)
					mcpMap[trimmedName+"\x00"+sourcePkg] = ExtensionMCPServer{
						Name:                   trimmedName,
						Transport:              normalizeMCPTransport(transport),
						Endpoint:               endpoint,
						SourceExtension:        sourcePkg,
						SourceExtensionTitle:   titleEn,
						SourceExtensionTitleZh: titleZh,
						Enabled:                enabled,
					}
				}
			}
		}
	}
	visit(rows)
}

func normalizeMCPTransport(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "stdio":
		return "stdio"
	case "sse":
		return "sse"
	case "streamable-http", "streamable_http", "http":
		return "streamable_http"
	default:
		return "streamable_http"
	}
}

// redactMCPEndpoint returns a safe deduplication endpoint (scheme://host[:port]/path
// without credentials/query/fragment for HTTP, or command basename for stdio)
// so secrets, tokens, headers, and raw arguments never leave the Daemon.
func redactMCPEndpoint(transport string, cfg map[string]any) string {
	norm := normalizeMCPTransport(transport)
	if norm == "stdio" {
		cmd, _ := cfg["command"].(string)
		cmd = strings.TrimSpace(cmd)
		if cmd == "" {
			return ""
		}
		return filepath.Base(cmd)
	}
	rawURL, _ := cfg["url"].(string)
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || parsed.Host == "" {
		return ""
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	host := strings.ToLower(parsed.Host)
	if scheme == "http" {
		host = strings.TrimSuffix(host, ":80")
	} else if scheme == "https" {
		host = strings.TrimSuffix(host, ":443")
	}
	path := strings.TrimRight(parsed.Path, "/")
	return scheme + "://" + host + path
}

func collectSkillsFromRoot(
	root *os.Root,
	skillsRelDir string,
	sourcePkg string,
	titleEn string,
	titleZh string,
	skillMap map[string]ExtensionSkill,
) error {
	info, err := root.Lstat(skillsRelDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if !info.IsDir() {
		return nil
	}
	dirFile, err := root.Open(skillsRelDir)
	if err != nil {
		return err
	}
	defer dirFile.Close()
	entries, err := dirFile.ReadDir(128)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == "" || strings.HasPrefix(name, ".") {
			continue
		}
		childRel := filepath.Join(skillsRelDir, name)
		childInfo, err := root.Lstat(childRel)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return err
		}
		if !childInfo.IsDir() {
			continue
		}
		skillFileRel := filepath.Join(childRel, "SKILL.md")
		raw, err := readBoundedFromRoot(root, skillFileRel, maxSkillInspectBytes)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return err
		}
		skillName, skillDesc := parseSkillFrontmatter(string(raw), name)
		if skillName == "" {
			continue
		}
		key := strings.ToLower(skillName) + "\x00" + sourcePkg
		skillMap[key] = ExtensionSkill{
			Name:                   skillName,
			Description:            skillDesc,
			SourceExtension:        sourcePkg,
			SourceExtensionTitle:   titleEn,
			SourceExtensionTitleZh: titleZh,
		}
	}
	return nil
}

func parseSkillFrontmatter(content, fallbackName string) (name, description string) {
	name = strings.TrimSpace(fallbackName)
	trimmed := strings.TrimPrefix(content, "\ufeff")
	if !strings.HasPrefix(trimmed, "---\n") && !strings.HasPrefix(trimmed, "---\r\n") {
		return name, ""
	}
	rest := trimmed[3:]
	rest = strings.TrimPrefix(rest, "\r")
	rest = strings.TrimPrefix(rest, "\n")
	endIdx := strings.Index(rest, "\n---")
	if endIdx < 0 {
		return name, ""
	}
	var fm struct {
		Name        string `yaml:"name"`
		Description string `yaml:"description"`
	}
	if yaml.Unmarshal([]byte(rest[:endIdx]), &fm) == nil {
		if strings.TrimSpace(fm.Name) != "" {
			name = strings.TrimSpace(fm.Name)
		}
		description = strings.TrimSpace(fm.Description)
	}
	return name, description
}
