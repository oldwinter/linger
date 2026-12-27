package dshplugins

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	yaml "gopkg.in/yaml.v3"
)

// pinnedSemverTagRe accepts ONLY exact SemVer release tags prefixed with `v`
// (for example `v1.2.3` or `v1.2.3-rc.1`), optionally prefixed with `refs/tags/`.
// Floating branch names (`main`, `master`, `dev`, `HEAD`, `latest`), partial
// tags (`v1`, `v1.2`), and short SHAs are strictly rejected.
var pinnedSemverTagRe = regexp.MustCompile(`^(?:refs/tags/)?(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?)$`)

const maxLockfileReadBytes = 8 * 1024 * 1024

func parsePinnedGitRef(ref string) (kind string, normalized string, semverBody string, ok bool) {
	trimmed := strings.TrimSpace(ref)
	if isValidCommitSHA(trimmed) {
		return "commit", trimmed, "", true
	}
	if m := pinnedSemverTagRe.FindStringSubmatch(trimmed); len(m) == 2 {
		tag := m[1]
		return "tag", tag, strings.TrimPrefix(tag, "v"), true
	}
	return "", "", "", false
}

func validatePublicGitRepoURL(rawURL string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !u.IsAbs() || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		!gitRepoPathRe.MatchString(u.Path) || tarballSuffixRe.MatchString(u.Path) {
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "Git extension repository URL is invalid.", nil)
	}
	if err := netaddr.ValidatePublicHostSyntax(u.Hostname()); err != nil {
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "Git extension repository host must be a public hostname.", err)
	}
	return u, nil
}

func buildPinnedGitSpec(rawURL, commit, subPath string) (string, string, error) {
	u, err := validatePublicGitRepoURL(rawURL)
	if err != nil {
		return "", "", err
	}
	commit = strings.TrimSpace(commit)
	if !isValidCommitSHA(commit) {
		return "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension sources must pin a lowercase 40-character commit hash.", nil)
	}
	spec := "git+" + u.String() + "#" + commit
	if trimmedPath := strings.TrimSpace(subPath); trimmedPath != "" {
		if !isValidRelativePackagePath(trimmedPath) {
			return "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension subpath is invalid.", nil)
		}
		spec += "&path:/" + trimmedPath
	}
	return spec, u.Hostname(), nil
}

func parsePinnedGitSpec(rawSpec string) (repoURL *url.URL, refKind, refValue, tagSemver, subPath string, err error) {
	if !strings.HasPrefix(rawSpec, "git+https://") {
		return nil, "", "", "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension sources must use a pinned git+https:// URL.", nil)
	}
	basePart, frag, hasFrag := strings.Cut(rawSpec[len("git+"):], "#")
	if !hasFrag {
		return nil, "", "", "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension sources must pin a 40-character commit hash or exact release tag (for example v1.2.3).", nil)
	}
	u, uErr := validatePublicGitRepoURL(basePart)
	if uErr != nil {
		return nil, "", "", "", "", uErr
	}
	refPart, extraPart, hasExtra := strings.Cut(frag, "&")
	kind, normRef, semverVal, ok := parsePinnedGitRef(refPart)
	if !ok {
		return nil, "", "", "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension sources must pin a lowercase 40-character commit hash or exact SemVer release tag (for example v1.2.3).", nil)
	}
	if hasExtra {
		if !strings.HasPrefix(extraPart, "path:/") || !isValidRelativePackagePath(strings.TrimPrefix(extraPart, "path:/")) {
			return nil, "", "", "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension subpath is invalid.", nil)
		}
		subPath = strings.TrimPrefix(extraPart, "path:/")
	}
	return u, kind, normRef, semverVal, subPath, nil
}

func validateAndBuildInstallSpec(req InstallRequest, dshVersion string) (validatedInstallSpec, error) {
	rawSpec := strings.TrimSpace(req.Spec)
	pkgName := strings.TrimSpace(req.PackageName)
	version := strings.TrimSpace(req.Version)
	registry := strings.TrimSpace(req.Registry)

	var regHost string
	if registry != "" {
		u, err := url.Parse(registry)
		if err != nil || !u.IsAbs() || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Registry address must be a valid HTTP(S) URL without credentials.", nil)
		}
		if err := netaddr.ValidatePublicHostSyntax(u.Hostname()); err != nil {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Registry host must be a public hostname.", err)
		}
		registry = u.String()
		regHost = u.Hostname()
	}

	// Reject shell metacharacters, flags, whitespace, or control bytes everywhere.
	for _, field := range []string{specWithoutGitSubpath(rawSpec), pkgName, version} {
		if strings.HasPrefix(field, "-") || containsUnsafeArgChars(field) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "The extension identifier contains unsupported characters.", nil)
		}
	}

	// Case 1: Pinned Git install spec (`git+https://host/org/repo.git#<40-hex-commit|vX.Y.Z>[&path:/sub/dir]`).
	if strings.HasPrefix(rawSpec, "git+https://") {
		u, refKind, normRef, tagSemver, subPath, err := parsePinnedGitSpec(rawSpec)
		if err != nil {
			return validatedInstallSpec{}, err
		}
		if pkgName != "" && !isValidNPMPackageName(pkgName) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "The extension package name is invalid.", nil)
		}
		if version != "" && !isValidExactSemver(version) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Extension version must be an exact version number (for example 1.0.0).", nil)
		}
		if version == "" && refKind == "tag" && isValidExactSemver(tagSemver) {
			version = tagSemver
		}
		canonicalSpec := "git+" + u.String() + "#" + normRef
		if subPath != "" {
			canonicalSpec += "&path:/" + subPath
		}
		out := validatedInstallSpec{
			PackageName:   pkgName,
			PinnedVersion: version,
			InstallSpec:   canonicalSpec,
			SourceType:    "git",
			GitURL:        u.String(),
			GitHost:       u.Hostname(),
			GitPath:       subPath,
		}
		if refKind == "commit" {
			out.CommitSHA = normRef
		} else {
			out.PinnedTag = normRef
		}
		return out, nil
	}

	// Case 2: npm package spec (`pkg` or `pkg@exactVersion`).
	if pkgName == "" && rawSpec != "" {
		namePart, verPart := splitNPMPackageAndVersion(rawSpec)
		pkgName = namePart
		if version == "" {
			version = verPart
		}
	}
	if !isValidNPMPackageName(pkgName) {
		return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Enter a valid extension package name.", nil)
	}
	if version != "" && !isValidExactSemver(version) {
		return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Extension version must be an exact version number (for example 1.0.0).", nil)
	}
	if version == "" && strings.HasPrefix(pkgName, "@deepseek-ai/dsh-") && isValidExactSemver(dshVersion) {
		version = dshVersion
	}

	installSpec := pkgName
	if version != "" {
		installSpec = pkgName + "@" + version
	}
	reqSource := strings.ToLower(strings.TrimSpace(req.SourceType))
	srcType := "npm"
	if strings.HasPrefix(pkgName, "@deepseek-ai/dsh-") && isTrustedOfficialRegistry(registry) && reqSource != "npm" && reqSource != "git" {
		srcType = "official"
	}
	return validatedInstallSpec{
		PackageName:   pkgName,
		PinnedVersion: version,
		InstallSpec:   installSpec,
		SourceType:    srcType,
		Registry:      registry,
		RegistryHost:  regHost,
	}, nil
}

// verifyPinnedDependencySpec enforces fail-closed version/commit/tag pinning
// on a dependency entry stored inside `package.json`. It rejects floating npm
// ranges (`^`, `~`, `*`, `latest`, `workspace:`), local filesystem links
// (`file:`, `link:`, `portal:`), insecure VCS schemes (`git://`, `git+ssh://`,
// `http://`, `github:`), unpinned Git branches (`#main`, `#HEAD`), and private
// or loopback Git hosts.
func verifyPinnedDependencySpec(pkgName, depSpec string, expected *validatedInstallSpec) error {
	trimmed := strings.TrimSpace(depSpec)
	if trimmed == "" || containsUnsafeArgChars(specWithoutGitSubpath(trimmed)) || strings.HasPrefix(trimmed, "-") {
		return newCodedError(ErrCodeInvalidPackageSpec, fmt.Sprintf("Extension %s has an empty or invalid dependency specification.", pkgName), nil)
	}
	if isValidExactSemver(trimmed) {
		if expected != nil && expected.PinnedVersion != "" && trimmed != expected.PinnedVersion {
			return newCodedError(
				ErrCodeInvalidPackageSpec,
				fmt.Sprintf("Extension %s resolved dependency version (%s) did not match the pinned version (%s).", pkgName, trimmed, expected.PinnedVersion),
				nil,
			)
		}
		return nil
	}
	if strings.HasPrefix(trimmed, "git+https://") {
		u, refKind, normRef, _, subPath, err := parsePinnedGitSpec(trimmed)
		if err != nil {
			return newCodedError(
				ErrCodeInvalidPackageSpec,
				fmt.Sprintf("Extension %s uses an unpinned or invalid Git reference and was rejected.", pkgName),
				err,
			)
		}
		if expected != nil && expected.SourceType == "git" {
			if expected.GitURL != "" && !strings.EqualFold(canonicalGitRepoURL(u.String()), canonicalGitRepoURL(expected.GitURL)) {
				return newCodedError(
					ErrCodeInvalidPackageSpec,
					fmt.Sprintf("Extension %s recorded a different Git repository URL than requested.", pkgName),
					nil,
				)
			}
			if expected.CommitSHA != "" && (refKind != "commit" || normRef != expected.CommitSHA) {
				return newCodedError(
					ErrCodeInvalidPackageSpec,
					fmt.Sprintf("Extension %s recorded Git ref %q instead of pinned commit %s.", pkgName, normRef, expected.CommitSHA),
					nil,
				)
			}
			if expected.PinnedTag != "" && (refKind != "tag" || normRef != expected.PinnedTag) {
				if refKind != "commit" {
					return newCodedError(
						ErrCodeInvalidPackageSpec,
						fmt.Sprintf("Extension %s recorded Git ref %q instead of pinned tag %s.", pkgName, normRef, expected.PinnedTag),
						nil,
					)
				}
			}
			if subPath != expected.GitPath {
				return newCodedError(
					ErrCodeInvalidPackageSpec,
					fmt.Sprintf("Extension %s recorded unexpected Git subpath %q.", pkgName, subPath),
					nil,
				)
			}
		}
		return nil
	}
	return newCodedError(
		ErrCodeInvalidPackageSpec,
		fmt.Sprintf("Extension %s dependency %q must pin an exact version, 40-character commit hash, or exact SemVer release tag.", pkgName, sanitizeProbeSample(trimmed)),
		nil,
	)
}

func canonicalGitRepoURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimRight(trimmed, "/")
	trimmed = strings.TrimSuffix(trimmed, ".git")
	return strings.ToLower(trimmed)
}

// verifyManagedProfileDependenciesPinned verifies that every non-core
// dependency in `<profileDir>/package.json` uses a strictly pinned version,
// 40-character commit hash, or exact SemVer release tag.
func verifyManagedProfileDependenciesPinned(profileDir string) error {
	manifest, _, err := readManagedProfileManifest(profileDir)
	if err != nil {
		return err
	}
	for depName, depSpec := range manifest.Dependencies {
		if protectedCoreBundles[depName] {
			continue
		}
		if err := verifyPinnedDependencySpec(depName, depSpec, nil); err != nil {
			return err
		}
	}
	return nil
}

// verifyInstalledDependencyPinning checks both `package.json` dependency
// pinning and (when `pnpm-lock.yaml` exists) lockfile git commit consistency.
func verifyInstalledDependencyPinning(profileDir, installedPkg, depSpec string, expected *validatedInstallSpec) error {
	if err := verifyPinnedDependencySpec(installedPkg, depSpec, expected); err != nil {
		return err
	}
	if err := verifyManagedProfileDependenciesPinned(profileDir); err != nil {
		return err
	}
	if expected != nil && expected.SourceType == "git" {
		if err := verifyLockfileGitPin(profileDir, installedPkg, expected.CommitSHA); err != nil {
			return err
		}
	}
	return nil
}

// verifyLockfileGitPin inspects pnpm-lock.yaml (when present) and ensures any
// recorded git resolution for pkgName resolves to a valid 40-char commit SHA
// matching expectedCommit (when expectedCommit is specified).
func verifyLockfileGitPin(profileDir, pkgName, expectedCommit string) error {
	lockPath := filepath.Join(profileDir, "pnpm-lock.yaml")
	raw, err := readBoundedRegularFile(lockPath, maxLockfileReadBytes)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return newCodedError(ErrCodeStateCorrupt, "Failed to read extension lockfile for commit pin verification.", err)
	}
	var doc map[string]any
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return newCodedError(ErrCodeStateCorrupt, "Extension lockfile is not valid YAML.", err)
	}
	checkResolution := func(entryKey string, entryVal any) error {
		obj, ok := entryVal.(map[string]any)
		if !ok {
			return nil
		}
		res, ok := obj["resolution"].(map[string]any)
		if !ok {
			return nil
		}
		resType, _ := res["type"].(string)
		commitVal, hasCommit := res["commit"].(string)
		if !strings.EqualFold(strings.TrimSpace(resType), "git") && !hasCommit {
			return nil
		}
		// Match lockfile package key by package name prefix (e.g. `pkg@git+...` or `pkg@1.2.3`).
		if !lockfileEntryMatchesPackage(entryKey, pkgName) {
			return nil
		}
		commitVal = strings.TrimSpace(commitVal)
		if !isValidCommitSHA(commitVal) {
			return newCodedError(
				ErrCodeInvalidPackageSpec,
				fmt.Sprintf("Lockfile Git resolution for %s is missing a valid 40-character commit hash.", pkgName),
				nil,
			)
		}
		if expectedCommit != "" && commitVal != expectedCommit {
			return newCodedError(
				ErrCodeInvalidPackageSpec,
				fmt.Sprintf("Lockfile resolved Git commit (%s) for %s did not match pinned commit (%s).", commitVal, pkgName, expectedCommit),
				nil,
			)
		}
		return nil
	}

	if pkgs, ok := doc["packages"].(map[string]any); ok {
		for k, v := range pkgs {
			if err := checkResolution(k, v); err != nil {
				return err
			}
		}
	}
	return nil
}

func lockfileEntryMatchesPackage(entryKey, pkgName string) bool {
	trimmed := strings.TrimPrefix(strings.TrimSpace(entryKey), "/")
	if trimmed == pkgName {
		return true
	}
	if strings.HasPrefix(trimmed, pkgName+"@") {
		return true
	}
	return false
}

func splitNPMPackageAndVersion(spec string) (name, version string) {
	if strings.HasPrefix(spec, "@") {
		slash := strings.IndexByte(spec, '/')
		if slash < 0 {
			return spec, ""
		}
		at := strings.IndexByte(spec[slash+1:], '@')
		if at < 0 {
			return spec, ""
		}
		splitIdx := slash + 1 + at
		return spec[:splitIdx], spec[splitIdx+1:]
	}
	name, version, _ = strings.Cut(spec, "@")
	return name, version
}

// The single &path:/ separator is part of a pinned Git spec. Validate its
// suffix separately so ordinary arguments still reject ampersands.
func specWithoutGitSubpath(spec string) string {
	if strings.HasPrefix(spec, "git+https://") {
		if base, subdir, ok := strings.Cut(spec, "&path:/"); ok && strings.Contains(base, "#") && isValidRelativePackagePath(subdir) {
			return base
		}
	}
	return spec
}

func containsUnsafeArgChars(s string) bool {
	for _, r := range s {
		if r <= 0x20 || r == 0x7f || strings.ContainsRune(";&|`$(){}[]<>\"'\\*?!\n\r\t", r) {
			return true
		}
	}
	return false
}

func normalizeRegistryURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	u, err := url.Parse(trimmed)
	if err != nil || !u.IsAbs() || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("invalid registry url")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	u.Host = strings.ToLower(u.Host)
	u.Path = strings.TrimRight(u.Path, "/")
	return u.String(), nil
}

func isTrustedOfficialRegistry(registry string) bool {
	norm, err := normalizeRegistryURL(registry)
	if err != nil {
		return false
	}
	return norm == "" || norm == "https://registry.npmjs.org"
}

// isTrustedOfficialSource verifies BOTH that pkgName is in the offline
// `@deepseek-ai/dsh-official-bundles` catalog AND that its installation source
// is trusted (never a git repo or third-party registry masquerading under an
// official package name).
func isTrustedOfficialSource(pkgName, sourceType, registry, gitURL string, cat officialCatalog) bool {
	if !isOfficialPackageName(pkgName, cat) {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(sourceType), "git") || strings.TrimSpace(gitURL) != "" {
		return false
	}
	return isTrustedOfficialRegistry(registry)
}

func isOfficialPackageName(pkgName string, cat officialCatalog) bool {
	for _, entry := range cat.Builtins {
		if entry.PackageName == pkgName {
			return true
		}
	}
	for _, entry := range cat.Connectors {
		if entry.PackageName == pkgName {
			return true
		}
	}
	for _, entry := range cat.OnDemand {
		if entry.PackageName == pkgName {
			return true
		}
	}
	return false
}
