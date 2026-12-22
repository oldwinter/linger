package dshplugins

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	maxManifestReadBytes = 512 * 1024
	maxBundleJSReadBytes = 2 * 1024 * 1024
)

// connectorOverlapHints maps official DeepSeek connector packages to the
// overlapping native LingerX channel or connected-app key so the UI can warn
// against running duplicate bots or duplicate bindings at the same time.
var connectorOverlapHints = map[string]string{
	"@deepseek-ai/dsh-feishu":   "feishu",
	"@deepseek-ai/dsh-dingtalk": "dingtalk",
	"@deepseek-ai/dsh-wecom":    "wecom",
	"@deepseek-ai/dsh-notion":   "notion",
	"@deepseek-ai/dsh-linear":   "linear",
}

// protectedCoreBundles cannot be disabled or uninstalled from linger-acp.
var protectedCoreBundles = map[string]bool{
	CoreProfileBaseBundle:                  true,
	CoreProfileACPBundle:                   true,
	"@deepseek-ai/dsh-plugin-manager":      true,
	"@deepseek-ai/dsh-tools":               true,
	"@deepseek-ai/cordis-plugin-loader":    true,
	"@deepseek-ai/cordis-plugin-include":   true,
	"@deepseek-ai/dsh-acp":                 true,
	"@deepseek-ai/dsh-agent":               true,
	"@deepseek-ai/dsh-agent-loop":          true,
	"@deepseek-ai/dsh-sandbox-policy":      true,
	"@deepseek-ai/dsh-user-approval":       true,
	"@deepseek-ai/dsh-skill-filesystem":    true,
	"@deepseek-ai/dsh-session-store":       true,
	"@deepseek-ai/dsh-session-persistence": true,
}

// dshInstallInfo captures the resolved local DeepSeek Harness binary,
// installation package root, and runtime version.
type dshInstallInfo struct {
	Installed   bool
	BinaryPath  string
	PackageRoot string
	Version     string
}

// officialCatalog holds offline-discovered official optional, on-demand, and
// connector extension entries parsed from `@deepseek-ai/dsh-official-bundles`.
type officialCatalog struct {
	DSHVersion string
	Builtins   []ExtensionEntry
	Connectors []ExtensionEntry
	OnDemand   []ExtensionEntry
	Hidden     map[string]bool
}

type dshPackageManifestJSON struct {
	Name             string            `json:"name"`
	Version          string            `json:"version"`
	Description      string            `json:"description"`
	Icon             string            `json:"icon"`
	Dependencies     map[string]string `json:"dependencies"`
	PeerDependencies map[string]string `json:"peerDependencies"`
	Engines          struct {
		DSH string `json:"dsh"`
	} `json:"engines"`
	DSH *struct {
		ManifestVersion *int `json:"manifestVersion"`
		Bundle          *struct {
			Platforms       []string `json:"platforms"`
			Patch           any      `json:"patch"`
			ListedByDefault *bool    `json:"listedByDefault"`
		} `json:"bundle"`
		Profile *struct {
			Bundles []string `json:"bundles"`
		} `json:"profile"`
		Client *struct {
			Platform string `json:"platform"`
		} `json:"client"`
	} `json:"dsh"`
}

func resolveDSHInstallation(explicitBinary, explicitPkgRoot, explicitVersion string, env map[string]string) dshInstallInfo {
	if trimmedRoot := strings.TrimSpace(explicitPkgRoot); trimmedRoot != "" {
		ver := strings.TrimSpace(explicitVersion)
		if ver == "" {
			ver = readPackageVersionFromDir(trimmedRoot)
		}
		return dshInstallInfo{
			Installed:   ver != "" || fileExists(filepath.Join(trimmedRoot, "package.json")),
			BinaryPath:  strings.TrimSpace(explicitBinary),
			PackageRoot: filepath.Clean(trimmedRoot),
			Version:     ver,
		}
	}

	binPath := strings.TrimSpace(explicitBinary)
	if binPath != "" {
		info, err := os.Stat(binPath)
		if err != nil || info.IsDir() {
			return dshInstallInfo{}
		}
		binPath = filepath.Clean(binPath)
	} else {
		binPath = locateDSHBinary(env)
	}
	if binPath == "" {
		return dshInstallInfo{}
	}

	pkgRoot := findDSHPackageRootFromBinary(binPath)
	ver := strings.TrimSpace(explicitVersion)
	if ver == "" && pkgRoot != "" {
		ver = readPackageVersionFromDir(pkgRoot)
	}
	return dshInstallInfo{
		Installed:   true,
		BinaryPath:  binPath,
		PackageRoot: pkgRoot,
		Version:     ver,
	}
}

func locateDSHBinary(env map[string]string) string {
	// Honor LINGER_DSH_PATH identically to computerconfig.SelectedRuntimePath
	// and provider/discovery.go before falling back to app bundles or PATH.
	if selected := lookupEnvCaseInsensitive(env, "LINGER_DSH_PATH"); selected != "" {
		if info, err := os.Stat(selected); err == nil && !info.IsDir() {
			return filepath.Clean(selected)
		}
		return ""
	}
	home := lookupEnvCaseInsensitive(env, "HOME")
	if home == "" {
		home = lookupEnvCaseInsensitive(env, "USERPROFILE")
	}
	for _, candidate := range native.DSHAppBundleCandidates(runtime.GOOS, "/", home, env) {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	if pathVal := lookupEnvCaseInsensitive(env, "PATH"); pathVal != "" {
		for _, dir := range filepath.SplitList(pathVal) {
			if strings.TrimSpace(dir) == "" {
				continue
			}
			for _, name := range dshExecutableNames() {
				candidate := filepath.Join(dir, name)
				if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
					return candidate
				}
			}
		}
	}
	if p, err := exec.LookPath("dsh"); err == nil && strings.TrimSpace(p) != "" {
		return p
	}
	return ""
}

func dshExecutableNames() []string {
	if runtime.GOOS == "windows" {
		return []string{"dsh.exe", "dsh.cmd", "dsh"}
	}
	return []string{"dsh"}
}

func findDSHPackageRootFromBinary(binPath string) string {
	resolved := binPath
	if eval, err := filepath.EvalSymlinks(binPath); err == nil && eval != "" {
		resolved = eval
	}
	dir := filepath.Dir(resolved)
	for range 6 {
		manifestPath := filepath.Join(dir, "package.json")
		if raw, err := readBoundedRegularFile(manifestPath, maxManifestReadBytes); err == nil {
			var pkg dshPackageManifestJSON
			if json.Unmarshal(raw, &pkg) == nil && pkg.Name == "@deepseek-ai/dsh" {
				return dir
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return ""
}

func readPackageVersionFromDir(dir string) string {
	raw, err := readBoundedRegularFile(filepath.Join(dir, "package.json"), maxManifestReadBytes)
	if err != nil {
		return ""
	}
	var pkg dshPackageManifestJSON
	if json.Unmarshal(raw, &pkg) != nil {
		return ""
	}
	return strings.TrimSpace(pkg.Version)
}

func loadOfficialCatalogOffline(install dshInstallInfo, hostPlatform string) officialCatalog {
	if hostPlatform == "" {
		hostPlatform = currentNodePlatform()
	}
	cat := officialCatalog{
		DSHVersion: install.Version,
		Hidden:     map[string]bool{},
	}
	if install.PackageRoot == "" {
		cat.Connectors = fallbackOfficialConnectors(install.Version)
		return cat
	}

	root, err := os.OpenRoot(install.PackageRoot)
	if err != nil {
		cat.Connectors = fallbackOfficialConnectors(install.Version)
		return cat
	}
	defer root.Close()

	bundlesRel := filepath.Join("node_modules", "@deepseek-ai", "dsh-official-bundles", "lib", "index.js")
	rawJS, err := readBoundedFromRoot(root, bundlesRel, maxBundleJSReadBytes)
	if err != nil {
		cat.Connectors = fallbackOfficialConnectors(install.Version)
		return cat
	}
	jsText := string(rawJS)

	optionalNames := extractJSStringArray(jsText, "OPTIONAL_BUNDLES")
	hiddenNames := extractJSStringSet(jsText, "HIDDEN_BUNDLES")
	desktopOnlyNames := extractJSStringSet(jsText, "DESKTOP_ONLY_BUNDLES")
	experimentalNames := extractJSStringSet(jsText, "EXPERIMENTAL_BUNDLES")
	cat.Hidden = hiddenNames

	// Parse offline built-in optional bundles shipped inside `@deepseek-ai/dsh`.
	seenBuiltin := map[string]bool{}
	for _, pkgName := range optionalNames {
		if pkgName == "" || seenBuiltin[pkgName] || hiddenNames[pkgName] || desktopOnlyNames[pkgName] {
			continue
		}
		// Skip pure Web-UI-only helper bundles that offer no ACP runtime behavior.
		if strings.HasPrefix(pkgName, "@deepseek-ai/dsh-client-ui-") {
			continue
		}
		seenBuiltin[pkgName] = true
		entry := readShippedOptionalBundleMeta(root, pkgName, install.Version, hostPlatform, experimentalNames[pkgName])
		if entry != nil {
			cat.Builtins = append(cat.Builtins, *entry)
		}
	}

	// Parse offline official connector catalog embedded in `dsh-official-bundles`.
	connectors := extractOfficialCatalogEntries(jsText, "OFFICIAL_CONNECTOR_CATALOG", CategoryConnector, install.Version)
	if len(connectors) == 0 {
		connectors = fallbackOfficialConnectors(install.Version)
	}
	cat.Connectors = connectors

	// Parse offline on-demand catalog entries (e.g. Claude Code / Codex subagents).
	cat.OnDemand = extractOfficialCatalogEntries(jsText, "OFFICIAL_ON_DEMAND_CATALOG", CategoryOnDemand, install.Version)
	return cat
}

func readShippedOptionalBundleMeta(
	installRoot *os.Root,
	pkgName string,
	dshVersion string,
	hostPlatform string,
	experimental bool,
) *ExtensionEntry {
	pkgRelDir := packageNodeModulesRelPath(pkgName)
	if pkgRelDir == "" {
		return nil
	}
	manifestRaw, err := readBoundedFromRoot(installRoot, filepath.Join(pkgRelDir, "package.json"), maxManifestReadBytes)
	if err != nil {
		return nil
	}
	var manifest dshPackageManifestJSON
	if json.Unmarshal(manifestRaw, &manifest) != nil {
		return nil
	}
	// Only surface bundles that declare a patch and are not hidden by default.
	if manifest.DSH == nil || manifest.DSH.Bundle == nil || manifest.DSH.Bundle.Patch == nil {
		return nil
	}
	if manifest.DSH.Bundle.ListedByDefault != nil && !*manifest.DSH.Bundle.ListedByDefault {
		return nil
	}
	manifestVersion := 1
	if manifest.DSH.ManifestVersion != nil {
		manifestVersion = *manifest.DSH.ManifestVersion
	}

	titleEn := humanizeBundleName(pkgName)
	titleZh := ""
	descEn := strings.TrimSpace(manifest.Description)
	descZh := ""

	if locEn := readBundleLocaleMeta(installRoot, pkgRelDir, "en"); locEn != nil {
		if locEn.Title != "" {
			titleEn = locEn.Title
		}
		if locEn.Description != "" {
			descEn = locEn.Description
		}
	}
	if locZh := readBundleLocaleMeta(installRoot, pkgRelDir, "zh"); locZh != nil {
		if locZh.Title != "" {
			titleZh = locZh.Title
		}
		if locZh.Description != "" {
			descZh = locZh.Description
		}
	}

	status := "disabled"
	if err := validateManifestCompatibility(&manifest, dshVersion, hostPlatform); err != nil {
		status = "incompatible"
	}

	return &ExtensionEntry{
		PackageName:      pkgName,
		Category:         CategoryBuiltin,
		Title:            titleEn,
		TitleZh:          titleZh,
		Description:      descEn,
		DescriptionZh:    descZh,
		Platforms:        append([]string(nil), manifest.DSH.Bundle.Platforms...),
		EnginesDSH:       strings.TrimSpace(manifest.Engines.DSH),
		ManifestVersion:  manifestVersion,
		Experimental:     experimental,
		Installed:        true,
		Enabled:          false,
		Status:           status,
		InstalledVersion: strings.TrimSpace(manifest.Version),
		AvailableVersion: strings.TrimSpace(manifest.Version),
		ProbeStatus:      "unknown",
		Official:         true,
		SourceType:       "official",
		CanUninstall:     false,
	}
}

type bundleLocaleFile struct {
	Meta struct {
		Title       string `json:"title"`
		Description string `json:"description"`
	} `json:"meta"`
}

func readBundleLocaleMeta(root *os.Root, pkgRelDir, lang string) *struct{ Title, Description string } {
	raw, err := readBoundedFromRoot(root, filepath.Join(pkgRelDir, "locale", lang+".json"), 64*1024)
	if err != nil {
		return nil
	}
	var parsed bundleLocaleFile
	if json.Unmarshal(raw, &parsed) != nil {
		return nil
	}
	return &struct{ Title, Description string }{
		Title:       strings.TrimSpace(parsed.Meta.Title),
		Description: strings.TrimSpace(parsed.Meta.Description),
	}
}

func packageNodeModulesRelPath(pkgName string) string {
	trimmed := strings.TrimSpace(pkgName)
	if !isValidNPMPackageName(trimmed) {
		return ""
	}
	parts := strings.Split(trimmed, "/")
	elems := append([]string{"node_modules"}, parts...)
	return filepath.Join(elems...)
}

var jsConstArrayStringRe = regexp.MustCompile(`"([^"]+)"`)

func extractJSStringArray(jsText, constName string) []string {
	idx := strings.Index(jsText, "const "+constName+" = [")
	if idx < 0 {
		return nil
	}
	sub := jsText[idx:]
	start := strings.IndexByte(sub, '[')
	end := strings.Index(sub, "];")
	if start < 0 || end < 0 || end <= start {
		return nil
	}
	block := sub[start : end+1]
	matches := jsConstArrayStringRe.FindAllStringSubmatch(block, -1)
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if len(m) == 2 && strings.TrimSpace(m[1]) != "" {
			out = append(out, m[1])
		}
	}
	return out
}

func extractJSStringSet(jsText, constName string) map[string]bool {
	idx := strings.Index(jsText, "const "+constName+" = new Set([")
	if idx < 0 {
		return map[string]bool{}
	}
	sub := jsText[idx:]
	start := strings.IndexByte(sub, '[')
	end := strings.Index(sub, "]);")
	if start < 0 || end < 0 || end <= start {
		return map[string]bool{}
	}
	block := sub[start : end+1]
	matches := jsConstArrayStringRe.FindAllStringSubmatch(block, -1)
	out := make(map[string]bool, len(matches))
	for _, m := range matches {
		if len(m) == 2 && strings.TrimSpace(m[1]) != "" {
			out[m[1]] = true
		}
	}
	return out
}

var (
	catalogPkgRe  = regexp.MustCompile(`packageName:\s*"([^"]+)"`)
	catalogEnRe   = regexp.MustCompile(`"en":\s*"((?:[^"\\]|\\.)*)"`)
	catalogZhRe   = regexp.MustCompile(`"zh":\s*"((?:[^"\\]|\\.)*)"`)
	catalogIconRe = regexp.MustCompile(`icon:\s*"(data:image/[^"]+)"`)
)

func extractOfficialCatalogEntries(jsText, constName string, category ExtensionCategory, dshVersion string) []ExtensionEntry {
	idx := strings.Index(jsText, "const "+constName+" = [")
	if idx < 0 {
		return nil
	}
	sub := jsText[idx:]
	end := strings.Index(sub, "\n];")
	if end < 0 {
		end = strings.Index(sub, "];")
	}
	if end < 0 {
		return nil
	}
	block := sub[:end]
	pkgMatches := catalogPkgRe.FindAllStringSubmatchIndex(block, -1)
	if len(pkgMatches) == 0 {
		return nil
	}
	entries := make([]ExtensionEntry, 0, len(pkgMatches))
	for i, loc := range pkgMatches {
		chunkStart := loc[0]
		chunkEnd := len(block)
		if i+1 < len(pkgMatches) {
			chunkEnd = pkgMatches[i+1][0]
		}
		chunk := block[chunkStart:chunkEnd]
		pkgName := block[loc[2]:loc[3]]
		if !isValidNPMPackageName(pkgName) {
			continue
		}

		titleBlock := sliceBetween(chunk, "title:", "description:")
		descBlock := sliceBetween(chunk, "description:", "icon:")

		titleEn := unescapeJSONStringLiteral(firstSubmatch(catalogEnRe, titleBlock))
		if titleEn == "" {
			titleEn = humanizeBundleName(pkgName)
		}
		titleZh := unescapeJSONStringLiteral(firstSubmatch(catalogZhRe, titleBlock))
		descEn := unescapeJSONStringLiteral(firstSubmatch(catalogEnRe, descBlock))
		descZh := unescapeJSONStringLiteral(firstSubmatch(catalogZhRe, descBlock))
		icon := firstSubmatch(catalogIconRe, chunk)

		entries = append(entries, ExtensionEntry{
			PackageName:      pkgName,
			Category:         category,
			Title:            titleEn,
			TitleZh:          titleZh,
			Description:      descEn,
			DescriptionZh:    descZh,
			Icon:             icon,
			ManifestVersion:  1,
			Installed:        false,
			Enabled:          false,
			Status:           "not_installed",
			AvailableVersion: dshVersion,
			ProbeStatus:      "unknown",
			OverlapHint:      connectorOverlapHints[pkgName],
			Official:         true,
			SourceType:       "official",
			CanUninstall:     true,
		})
	}
	return entries
}

func sliceBetween(s, startMarker, endMarker string) string {
	start := strings.Index(s, startMarker)
	if start < 0 {
		return ""
	}
	rest := s[start+len(startMarker):]
	if endMarker != "" {
		if end := strings.Index(rest, endMarker); end >= 0 {
			return rest[:end]
		}
	}
	return rest
}

func firstSubmatch(re *regexp.Regexp, s string) string {
	m := re.FindStringSubmatch(s)
	if len(m) >= 2 {
		return m[1]
	}
	return ""
}

func unescapeJSONStringLiteral(raw string) string {
	if raw == "" {
		return ""
	}
	var out string
	if err := json.Unmarshal([]byte(`"`+raw+`"`), &out); err == nil {
		return out
	}
	return raw
}

func fallbackOfficialConnectors(dshVersion string) []ExtensionEntry {
	ver := strings.TrimSpace(dshVersion)
	return []ExtensionEntry{
		{
			PackageName:      "@deepseek-ai/dsh-feishu",
			Category:         CategoryConnector,
			Title:            "Feishu",
			TitleZh:          "\u98de\u4e66",
			Description:      "Use Feishu documents, messages, and other authorized features in conversations.",
			DescriptionZh:    "\u5728\u5bf9\u8bdd\u4e2d\u4f7f\u7528\u98de\u4e66\u6587\u6863\u3001\u6d88\u606f\u53ca\u5176\u4ed6\u5df2\u6388\u6743\u7684\u529f\u80fd\u3002",
			Status:           "not_installed",
			AvailableVersion: ver,
			OverlapHint:      "feishu",
			Official:         true,
			SourceType:       "official",
			CanUninstall:     true,
		},
		{
			PackageName:      "@deepseek-ai/dsh-wecom",
			Category:         CategoryConnector,
			Title:            "WeCom",
			TitleZh:          "\u4f01\u4e1a\u5fae\u4fe1",
			Description:      "Use WeCom docs, calendar, meetings, to-dos, and messages in conversations.",
			DescriptionZh:    "\u5728\u5bf9\u8bdd\u4e2d\u4f7f\u7528\u4f01\u4e1a\u5fae\u4fe1\u7684\u6587\u6863\u3001\u65e5\u7a0b\u3001\u4f1a\u8bae\u3001\u5f85\u529e\u548c\u6d88\u606f\u3002",
			Status:           "not_installed",
			AvailableVersion: ver,
			OverlapHint:      "wecom",
			Official:         true,
			SourceType:       "official",
			CanUninstall:     true,
		},
		{
			PackageName:      "@deepseek-ai/dsh-dingtalk",
			Category:         CategoryConnector,
			Title:            "DingTalk",
			TitleZh:          "\u9489\u9489",
			Description:      "Use DingTalk calendar, to-dos, docs, AI tables, group chats, and contacts in conversations.",
			DescriptionZh:    "\u5728\u5bf9\u8bdd\u4e2d\u4f7f\u7528\u9489\u9489\u7684\u65e5\u7a0b\u3001\u5f85\u529e\u3001\u6587\u6863\u3001AI \u8868\u683c\u3001\u7fa4\u804a\u548c\u901a\u8baf\u5f55\u3002",
			Status:           "not_installed",
			AvailableVersion: ver,
			OverlapHint:      "dingtalk",
			Official:         true,
			SourceType:       "official",
			CanUninstall:     true,
		},
		{
			PackageName:      "@deepseek-ai/dsh-tencent-meeting",
			Category:         CategoryConnector,
			Title:            "Tencent Meeting",
			TitleZh:          "\u817e\u8baf\u4f1a\u8bae",
			Description:      "Use Tencent Meeting meetings, recordings, minutes, and meeting reports in conversations.",
			DescriptionZh:    "\u5728\u5bf9\u8bdd\u4e2d\u4f7f\u7528\u817e\u8baf\u4f1a\u8bae\u7684\u4f1a\u8bae\u3001\u5f55\u5236\u3001\u7eaa\u8981\u548c\u4f1a\u8bae\u62a5\u544a\u3002",
			Status:           "not_installed",
			AvailableVersion: ver,
			Official:         true,
			SourceType:       "official",
			CanUninstall:     true,
		},
		{
			PackageName:      "@deepseek-ai/dsh-notion",
			Category:         CategoryConnector,
			Title:            "Notion",
			TitleZh:          "Notion",
			Description:      "Use Notion pages, databases, and other authorized content in conversations.",
			DescriptionZh:    "\u5728\u5bf9\u8bdd\u4e2d\u4f7f\u7528 Notion \u9875\u9762\u3001\u6570\u636e\u5e93\u53ca\u5176\u4ed6\u5df2\u6388\u6743\u7684\u5185\u5bb9\u3002",
			Status:           "not_installed",
			AvailableVersion: ver,
			OverlapHint:      "notion",
			Official:         true,
			SourceType:       "official",
			CanUninstall:     true,
		},
		{
			PackageName:      "@deepseek-ai/dsh-tencent-docs",
			Category:         CategoryConnector,
			Title:            "Tencent Docs",
			TitleZh:          "\u817e\u8baf\u6587\u6863",
			Description:      "Use the Tencent Docs content you can access in conversations.",
			DescriptionZh:    "\u5728\u5bf9\u8bdd\u4e2d\u4f7f\u7528\u4f60\u6709\u6743\u9650\u7684\u817e\u8baf\u6587\u6863\u5185\u5bb9\u3002",
			Status:           "not_installed",
			AvailableVersion: ver,
			Official:         true,
			SourceType:       "official",
			CanUninstall:     true,
		},
		{
			PackageName:      "@deepseek-ai/dsh-linear",
			Category:         CategoryConnector,
			Title:            "Linear",
			TitleZh:          "Linear",
			Description:      "Use Linear issues, projects, and comments in conversations.",
			DescriptionZh:    "\u5728\u5bf9\u8bdd\u4e2d\u4f7f\u7528 Linear \u7684\u8bae\u9898\u3001\u9879\u76ee\u4e0e\u8bc4\u8bba\u3002",
			Status:           "not_installed",
			AvailableVersion: ver,
			OverlapHint:      "linear",
			Official:         true,
			SourceType:       "official",
			CanUninstall:     true,
		},
	}
}

func humanizeBundleName(pkgName string) string {
	s := pkgName
	if idx := strings.LastIndex(s, "/"); idx >= 0 {
		s = s[idx+1:]
	}
	s = strings.TrimPrefix(s, "dsh-experimental-")
	s = strings.TrimPrefix(s, "dsh-")
	s = strings.TrimSuffix(s, "-bundle")
	parts := strings.Split(s, "-")
	for i, part := range parts {
		if part != "" {
			parts[i] = strings.ToUpper(part[:1]) + part[1:]
		}
	}
	return strings.Join(parts, " ")
}

func currentNodePlatform() string {
	switch runtime.GOOS {
	case "windows":
		return "win32"
	default:
		return runtime.GOOS
	}
}

func validateManifestCompatibility(manifest *dshPackageManifestJSON, dshVersion, hostPlatform string) error {
	if manifest == nil {
		return nil
	}
	if manifest.DSH != nil && manifest.DSH.ManifestVersion != nil && *manifest.DSH.ManifestVersion != 1 {
		return newCodedError(
			ErrCodeManifestVersionInvalid,
			"This extension uses an unsupported package format version.",
			nil,
		)
	}
	if manifest.DSH != nil && manifest.DSH.Bundle != nil && len(manifest.DSH.Bundle.Platforms) > 0 {
		if err := validateBundlePlatforms(manifest.DSH.Bundle.Platforms, hostPlatform); err != nil {
			return err
		}
	}
	trimmedDSHVer := strings.TrimSpace(dshVersion)
	if trimmedDSHVer == "" || !isValidExactSemver(trimmedDSHVer) {
		return newCodedError(
			ErrCodeIncompatibleRuntime,
			"Could not confirm the installed DeepSeek Harness runtime version.",
			nil,
		)
	}
	if req := strings.TrimSpace(manifest.Engines.DSH); req != "" {
		if strings.HasPrefix(req, "workspace:") || !isValidSemverRange(req) {
			return newCodedError(ErrCodeIncompatibleRuntime, "This extension declares an invalid runtime version requirement.", nil)
		}
		if !SatisfiesSemverRange(trimmedDSHVer, req) {
			return newCodedError(
				ErrCodeIncompatibleRuntime,
				"This extension is not compatible with the installed DeepSeek Harness version.",
				nil,
			)
		}
	}
	return nil
}

var validNodePlatforms = map[string]bool{
	"aix": true, "android": true, "darwin": true, "freebsd": true,
	"haiku": true, "linux": true, "openbsd": true, "sunos": true,
	"win32": true, "cygwin": true, "netbsd": true, "wsl": true,
}

func validateBundlePlatforms(platforms []string, hostPlatform string) error {
	if len(platforms) == 0 {
		return nil
	}
	if hostPlatform == "" {
		hostPlatform = currentNodePlatform()
	}
	matched := false
	for _, p := range platforms {
		if !validNodePlatforms[p] {
			return newCodedError(ErrCodeUnsupportedPlatform, "This extension declares an unrecognized operating system target.", nil)
		}
		if p == hostPlatform {
			matched = true
		}
	}
	if !matched {
		return newCodedError(
			ErrCodeUnsupportedPlatform,
			"This extension does not support this computer's operating system.",
			nil,
		)
	}
	return nil
}

func readBoundedRegularFile(path string, maxBytes int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, errors.New("not a bounded regular file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errors.New("file exceeds read limit")
	}
	return data, nil
}

func readBoundedFromRoot(root *os.Root, relPath string, maxBytes int64) ([]byte, error) {
	if root == nil || strings.TrimSpace(relPath) == "" {
		return nil, errors.New("invalid root read path")
	}
	info, err := root.Lstat(relPath)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, errors.New("not a bounded regular file inside root")
	}
	f, err := root.Open(relPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errors.New("file exceeds read limit")
	}
	return data, nil
}

func fileExistsOrErr(path string) (bool, error) {
	_, err := os.Stat(path)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return false, err
}

func fileExists(path string) bool {
	ok, _ := fileExistsOrErr(path)
	return ok
}

func lookupEnvCaseInsensitive(env map[string]string, key string) string {
	if v, ok := env[key]; ok {
		return strings.TrimSpace(v)
	}
	for k, v := range env {
		if strings.EqualFold(k, key) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
