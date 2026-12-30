package localvault

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf8"
)

var sensitiveVaultExactNames = map[string]bool{
	"id_rsa":               true,
	"id_dsa":               true,
	"id_ecdsa":             true,
	"id_ed25519":           true,
	"id_xmss":              true,
	"authorized_keys":      true,
	"known_hosts":          true,
	"credentials":          true,
	"credentials.json":     true,
	"service-account.json": true,
	"kubeconfig":           true,
	"shadow":               true,
	"passwd":               true,
	"master.key":           true,
	"local-identity.key":   true,
	"cookies.sqlite":       true,
	"logins.json":          true,
}

var sensitiveVaultExtensions = map[string]bool{
	".pem":      true,
	".key":      true,
	".p12":      true,
	".pfx":      true,
	".jks":      true,
	".keystore": true,
	".kdbx":     true,
	".ppk":      true,
	".der":      true,
	".crt":      true,
	".cer":      true,
	".sqlite":   true,
	".sqlite3":  true,
	".db":       true,
	".db-wal":   true,
	".db-shm":   true,
	".env":      true,
	".asc":      true,
	".gpg":      true,
	".pgp":      true,
}

// isSensitiveVaultPath blocks hidden dotfiles/dot-directories, SSH private key
// filenames, and non-Markdown key/cert/database extensions without blocking
// ordinary Markdown notes (e.g. "Key Takeaways.md", "Author Notes.md",
// "Token Economics.md") or ordinary folders (e.g. "Vault/", "Sessions/").
func isSensitiveVaultPath(candidate string) bool {
	norm := strings.ReplaceAll(strings.TrimSpace(candidate), `\`, "/")
	if norm == "" {
		return false
	}
	parts := strings.Split(norm, "/")
	for _, seg := range parts {
		trimmed := strings.TrimSpace(seg)
		if trimmed == "" || trimmed == "." || trimmed == ".." {
			continue
		}
		if strings.HasPrefix(trimmed, ".") {
			return true
		}
	}
	base := strings.ToLower(strings.TrimRight(strings.TrimSpace(path.Base(norm)), ". "))
	if sensitiveVaultExactNames[base] {
		return true
	}
	if strings.HasPrefix(base, ".env") {
		return true
	}
	ext := strings.ToLower(path.Ext(base))
	stem := strings.TrimSuffix(base, ext)
	switch stem {
	case "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_xmss":
		return true
	}
	if sensitiveVaultExtensions[ext] {
		return true
	}
	for _, suffix := range []string{".db-wal", ".db-shm"} {
		if strings.HasSuffix(base, suffix) {
			return true
		}
	}
	return false
}

var posixBlockedSystemRoots = []string{
	"/etc",
	"/private/etc",
	"/System",
	"/Library",
	"/usr",
	"/bin",
	"/sbin",
	"/boot",
	"/dev",
	"/proc",
	"/sys",
	"/root",
	"/Applications",
	"/var/db",
	"/private/var/db",
	"/var/root",
	"/private/var/root",
}

var homeSensitiveSubpaths = []string{
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".docker",
	".azure",
	".config/gcloud",
	".config/gh",
	".linger",
	".lingerx",
	".simplexai",
	"Library/Keychains",
	"Library/Application Support/Linger",
	"Library/Application Support/LingerX",
	"Library/Application Support/SimplexAI",
	".config/Linger",
	".config/LingerX",
	".local/share/Linger",
	".local/share/LingerX",
	"AppData/Roaming/Linger",
	"AppData/Roaming/LingerX",
	"AppData/Local/Linger",
	"AppData/Local/LingerX",
}

var homeExactProtectedContainers = []string{
	"Library",
	"Library/Application Support",
	"AppData",
	"AppData/Roaming",
	"AppData/Local",
}

var ignoredDirNames = map[string]bool{
	".obsidian":    true,
	".trash":       true,
	".git":         true,
	".hg":          true,
	".svn":         true,
	"node_modules": true,
	".ds_store":    true,
}

// MountValidationOptions overrides host roots for deterministic testing.
type MountValidationOptions struct {
	HomeDir        string
	TempDir        string
	ProtectedPaths []string
}

// IsIgnoredDirName reports whether a directory inside a vault must never be indexed or traversed.
func IsIgnoredDirName(name string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return true
	}
	lower := strings.ToLower(trimmed)
	if ignoredDirNames[lower] {
		return true
	}
	// Ignore all hidden dot-directories (including .obsidian, .linger*, .git, etc.).
	return strings.HasPrefix(trimmed, ".")
}

// isWindowsReservedDeviceName reports whether a path segment matches a
// reserved Windows DOS device name (CON, PRN, AUX, NUL, CONIN, CONOUT,
// CONIN$, CONOUT$, COM0-COM9, LPT0-LPT9, including Win32 superscript digits
// 1-3), bare or with extensions, colons, or trailing ASCII spaces/dots before
// the stem.
func isWindowsReservedDeviceName(seg string) bool {
	trimmed := strings.TrimRight(strings.TrimSpace(seg), ". ")
	if trimmed == "" {
		return false
	}
	stem, _, _ := strings.Cut(trimmed, ".")
	stem, _, _ = strings.Cut(stem, ":")
	stem = strings.TrimRight(stem, " ")
	upper := strings.ToUpper(stem)
	switch upper {
	case "CON", "PRN", "AUX", "NUL", "CONIN", "CONOUT", "CONIN$", "CONOUT$":
		return true
	}
	runes := []rune(upper)
	if len(runes) == 4 && (strings.HasPrefix(upper, "COM") || strings.HasPrefix(upper, "LPT")) {
		d := runes[3]
		return (d >= '0' && d <= '9') || d == '\u00b9' || d == '\u00b2' || d == '\u00b3'
	}
	return false
}

// IsMarkdownFile reports whether a filename is an indexable Markdown note.
func IsMarkdownFile(name string) bool {
	if name == "" || strings.HasSuffix(name, " ") || strings.HasSuffix(name, ".") {
		return false
	}
	for _, seg := range strings.Split(strings.ReplaceAll(name, `\`, "/"), "/") {
		if isWindowsReservedDeviceName(seg) {
			return false
		}
	}
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" || strings.HasPrefix(lower, ".") {
		return false
	}
	return strings.HasSuffix(lower, ".md") || strings.HasSuffix(lower, ".markdown")
}

func hasControlChars(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func isCaseInsensitiveHostOS() bool {
	return runtime.GOOS == "darwin" || runtime.GOOS == "windows"
}

func splitHostPathSegments(rest string) []string {
	parts := strings.FieldsFunc(rest, func(r rune) bool {
		return r == filepath.Separator || r == '/' || (runtime.GOOS == "windows" && r == '\\')
	})
	return parts
}

func isPathWithinRootFold(root, target string, caseInsensitive bool) bool {
	cleanRoot := filepath.Clean(root)
	cleanTarget := filepath.Clean(target)
	if !caseInsensitive {
		rel, err := filepath.Rel(cleanRoot, cleanTarget)
		if err != nil {
			return false
		}
		if rel == "." {
			return true
		}
		if rel == ".." || filepath.IsAbs(rel) {
			return false
		}
		return !strings.HasPrefix(rel, ".."+string(filepath.Separator))
	}
	rootVol := filepath.VolumeName(cleanRoot)
	targetVol := filepath.VolumeName(cleanTarget)
	if !strings.EqualFold(rootVol, targetVol) {
		return false
	}
	if filepath.IsAbs(cleanRoot) != filepath.IsAbs(cleanTarget) {
		return false
	}
	rootSegs := splitHostPathSegments(strings.TrimPrefix(cleanRoot, rootVol))
	targetSegs := splitHostPathSegments(strings.TrimPrefix(cleanTarget, targetVol))
	if len(targetSegs) < len(rootSegs) {
		return false
	}
	for i := range rootSegs {
		if !strings.EqualFold(rootSegs[i], targetSegs[i]) {
			return false
		}
	}
	return true
}

func sameHostPathFold(left, right string, caseInsensitive bool) bool {
	cl := filepath.Clean(left)
	cr := filepath.Clean(right)
	if caseInsensitive {
		return strings.EqualFold(cl, cr)
	}
	return cl == cr
}

func relativePathWithinRootFold(root, target string, caseInsensitive bool) (string, bool) {
	cleanRoot := filepath.Clean(root)
	cleanTarget := filepath.Clean(target)
	if !caseInsensitive {
		rel, err := filepath.Rel(cleanRoot, cleanTarget)
		if err != nil || rel == "." || rel == ".." || filepath.IsAbs(rel) || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return "", false
		}
		return filepath.ToSlash(rel), true
	}
	rootVol := filepath.VolumeName(cleanRoot)
	targetVol := filepath.VolumeName(cleanTarget)
	if !strings.EqualFold(rootVol, targetVol) {
		return "", false
	}
	if filepath.IsAbs(cleanRoot) != filepath.IsAbs(cleanTarget) {
		return "", false
	}
	rootSegs := splitHostPathSegments(strings.TrimPrefix(cleanRoot, rootVol))
	targetSegs := splitHostPathSegments(strings.TrimPrefix(cleanTarget, targetVol))
	if len(targetSegs) <= len(rootSegs) {
		return "", false
	}
	for i := range rootSegs {
		if !strings.EqualFold(rootSegs[i], targetSegs[i]) {
			return "", false
		}
	}
	return strings.Join(targetSegs[len(rootSegs):], "/"), true
}

func sameHostPath(left, right string) bool {
	return sameHostPathFold(left, right, isCaseInsensitiveHostOS())
}

func isFilesystemRoot(cleaned string) bool {
	if runtime.GOOS == "windows" {
		vol := filepath.VolumeName(cleaned)
		trimmed := strings.TrimRight(cleaned, `\/`)
		return trimmed == "" || strings.EqualFold(trimmed, vol)
	}
	return cleaned == "/"
}

func describeSafeFSError(err error, fallback string) string {
	switch {
	case errors.Is(err, os.ErrNotExist):
		return fallback + " (not found)."
	case errors.Is(err, os.ErrPermission):
		return fallback + " (permission denied)."
	default:
		return fallback + "."
	}
}

// ValidateMountRoot validates a user-chosen local vault directory and returns
// its canonical realpath. Rejects roots, $HOME, OS system directories, and
// credential/LingerX internal state directories before and after symlink resolution.
func ValidateMountRoot(rawPath string, opts ...MountValidationOptions) (string, error) {
	var opt MountValidationOptions
	if len(opts) > 0 {
		opt = opts[0]
	}
	if rawPath == "" || len(rawPath) > MaxVaultPathLength || hasControlChars(rawPath) {
		return "", newVaultError(ErrCodeInvalidPath, "Vault path is invalid.", http.StatusBadRequest)
	}
	if strings.HasPrefix(rawPath, `\\`) || strings.HasPrefix(rawPath, "//") {
		return "", newVaultError(ErrCodeInvalidPath, "Network UNC paths are not allowed for local vaults.", http.StatusBadRequest)
	}
	if !filepath.IsAbs(rawPath) {
		return "", newVaultError(ErrCodeInvalidPath, "Vault path must be an absolute directory path.", http.StatusBadRequest)
	}
	cleanedRaw := filepath.Clean(rawPath)
	if err := checkPolicyPath(cleanedRaw, opt); err != nil {
		return "", err
	}
	linfo, lerr := os.Lstat(cleanedRaw)
	if lerr != nil {
		if errors.Is(lerr, os.ErrNotExist) {
			return "", newVaultError(ErrCodeInvalidPath, "Vault directory does not exist.", http.StatusBadRequest)
		}
		return "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(lerr, "Cannot inspect vault directory"), http.StatusBadRequest)
	}
	directLink := isMountEntryLinkOrReparse(cleanedRaw, linfo)
	if !directLink && !linfo.IsDir() {
		return "", newVaultError(ErrCodeInvalidPath, "Vault path must be a directory.", http.StatusBadRequest)
	}

	resolved, err := filepath.EvalSymlinks(cleanedRaw)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", newVaultError(ErrCodeInvalidPath, "Vault directory does not exist.", http.StatusBadRequest)
		}
		if directLink && errors.Is(err, os.ErrPermission) {
			return "", newVaultError(ErrCodeSensitivePath, "Refusing to mount a symlink, junction, or reparse point directory as a vault.", http.StatusForbidden)
		}
		return "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot resolve vault directory"), http.StatusBadRequest)
	}
	resolved = filepath.Clean(resolved)
	if err := checkPolicyPath(resolved, opt); err != nil {
		return "", err
	}

	finalPath, finalErr := resolveFinalMountRootPath(cleanedRaw)
	if finalErr != nil {
		if directLink {
			return "", newVaultError(ErrCodeSensitivePath, "Refusing to mount a symlink, junction, or reparse point directory as a vault.", http.StatusForbidden)
		}
		if errors.Is(finalErr, os.ErrNotExist) {
			return "", newVaultError(ErrCodeInvalidPath, "Vault directory does not exist.", http.StatusBadRequest)
		}
		return "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(finalErr, "Cannot resolve vault directory"), http.StatusBadRequest)
	}
	if finalPath != "" {
		if strings.HasPrefix(finalPath, `\\`) || strings.HasPrefix(finalPath, "//") {
			return "", newVaultError(ErrCodeInvalidPath, "Network UNC paths are not allowed for local vaults.", http.StatusBadRequest)
		}
		finalPath = filepath.Clean(finalPath)
		if err := checkPolicyPath(finalPath, opt); err != nil {
			return "", err
		}
		resolved = finalPath
	}

	if directLink {
		return "", newVaultError(ErrCodeSensitivePath, "Refusing to mount a symlink, junction, or reparse point directory as a vault.", http.StatusForbidden)
	}
	if err := rejectMountAncestorsLinkOrReparse(cleanedRaw); err != nil {
		return "", err
	}

	info, err := os.Lstat(resolved)
	if err != nil {
		return "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot inspect vault directory"), http.StatusBadRequest)
	}
	if isMountEntryLinkOrReparse(resolved, info) {
		return "", newVaultError(ErrCodeSensitivePath, "Refusing to mount a symlink, junction, or reparse point directory as a vault.", http.StatusForbidden)
	}
	if !info.IsDir() {
		return "", newVaultError(ErrCodeInvalidPath, "Vault path must be a directory.", http.StatusBadRequest)
	}
	if _, err := captureVerifiedRootIdentity(resolved, opt); err != nil {
		return "", err
	}
	return resolved, nil
}

func checkPolicyPath(candidate string, opt MountValidationOptions) error {
	return checkPolicyPathWithCaseFold(candidate, opt, isCaseInsensitiveHostOS())
}

func checkPolicyPathWithCaseFold(candidate string, opt MountValidationOptions, caseInsensitive bool) error {
	cleaned := filepath.Clean(candidate)
	if isFilesystemRoot(cleaned) {
		return newVaultError(ErrCodeSensitivePath, "Refusing to mount filesystem root as a vault.", http.StatusForbidden)
	}
	homeDir := opt.HomeDir
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	var homes []string
	if homeDir != "" && filepath.IsAbs(homeDir) {
		cleanHome := filepath.Clean(homeDir)
		homes = append(homes, cleanHome)
		if realHome, err := filepath.EvalSymlinks(cleanHome); err == nil {
			realHome = filepath.Clean(realHome)
			if !sameHostPathFold(realHome, cleanHome, caseInsensitive) {
				homes = append(homes, realHome)
			}
		}
	}
	for _, h := range homes {
		if sameHostPathFold(cleaned, h, caseInsensitive) || isPathWithinRootFold(cleaned, h, caseInsensitive) {
			return newVaultError(ErrCodeSensitivePath, "Refusing to mount the home directory or an ancestor directory containing it as a vault.", http.StatusForbidden)
		}
	}

	tempDir := opt.TempDir
	if tempDir == "" {
		tempDir = os.TempDir()
	}
	var cleanTemp string
	if tempDir != "" && filepath.IsAbs(tempDir) {
		cleanTemp = filepath.Clean(tempDir)
		if realTemp, err := filepath.EvalSymlinks(cleanTemp); err == nil {
			cleanTemp = filepath.Clean(realTemp)
		}
	}

	var blocked []string
	if runtime.GOOS == "windows" {
		sysRoot := os.Getenv("SystemRoot")
		if sysRoot == "" {
			sysRoot = `C:\Windows`
		}
		sysDrive := os.Getenv("SystemDrive")
		if sysDrive == "" {
			sysDrive = "C:"
		}
		blocked = append(blocked,
			sysRoot,
			filepath.Join(sysDrive+`\`, "Program Files"),
			filepath.Join(sysDrive+`\`, "Program Files (x86)"),
			filepath.Join(sysDrive+`\`, "ProgramData"),
			filepath.Join(sysDrive+`\`, "System Volume Information"),
		)
		for _, envKey := range []string{"APPDATA", "LOCALAPPDATA"} {
			if val := os.Getenv(envKey); val != "" && filepath.IsAbs(val) {
				if sameHostPathFold(cleaned, val, caseInsensitive) {
					return newVaultError(ErrCodeSensitivePath, "Refusing to mount sensitive application data directory as a vault.", http.StatusForbidden)
				}
				blocked = append(blocked,
					filepath.Join(val, "Linger"),
					filepath.Join(val, "LingerX"),
					filepath.Join(val, "SimplexAI"),
				)
			}
		}
	} else {
		blocked = append(blocked, posixBlockedSystemRoots...)
	}

	for _, h := range homes {
		for _, exact := range homeExactProtectedContainers {
			target := filepath.Join(h, filepath.FromSlash(exact))
			if sameHostPathFold(cleaned, target, caseInsensitive) {
				return newVaultError(ErrCodeSensitivePath, "Refusing to mount sensitive system container directory as a vault.", http.StatusForbidden)
			}
		}
		for _, sub := range homeSensitiveSubpaths {
			blocked = append(blocked, filepath.Join(h, filepath.FromSlash(sub)))
		}
	}
	appendBlockedWithReal := func(p string) {
		cleanP := filepath.Clean(p)
		blocked = append(blocked, cleanP)
		if realP, err := filepath.EvalSymlinks(cleanP); err == nil {
			realP = filepath.Clean(realP)
			if !sameHostPathFold(realP, cleanP, caseInsensitive) {
				blocked = append(blocked, realP)
			}
		}
	}
	if lingerHome := strings.TrimSpace(os.Getenv("LINGER_HOME")); lingerHome != "" && filepath.IsAbs(lingerHome) {
		appendBlockedWithReal(lingerHome)
	}
	for _, extra := range opt.ProtectedPaths {
		if extra != "" && filepath.IsAbs(extra) {
			appendBlockedWithReal(extra)
		}
	}

	for _, b := range blocked {
		if !filepath.IsAbs(b) {
			continue
		}
		cb := filepath.Clean(b)
		if isPathWithinRootFold(cb, cleaned, caseInsensitive) {
			// Allow isolated test temp directories located under a protected directory.
			if opt.HomeDir == "" && cleanTemp != "" &&
				!sameHostPathFold(cb, cleaned, caseInsensitive) &&
				isPathWithinRootFold(cb, cleanTemp, caseInsensitive) &&
				isPathWithinRootFold(cleanTemp, cleaned, caseInsensitive) {
				continue
			}
			return newVaultError(ErrCodeSensitivePath, "Refusing to mount sensitive system or credential directory as a vault.", http.StatusForbidden)
		}
		// Reject ancestor directories that enclose a protected system or credential subtree
		// (for example /Users, /home, C:\Users, /var, /private).
		if isPathWithinRootFold(cleaned, cb, caseInsensitive) {
			return newVaultError(ErrCodeSensitivePath, "Refusing to mount an ancestor directory containing sensitive system or credential paths as a vault.", http.StatusForbidden)
		}
	}
	return nil
}

// ValidateRelativePath validates a vault-relative POSIX path, rejecting
// absolute paths, drive letters, backslashes, UNC prefixes, traversal (".."),
// hidden/ignored directories, and sensitive secret filenames.
func ValidateRelativePath(raw string) (string, error) {
	if raw == "" || len(raw) > 1024 || hasControlChars(raw) {
		return "", newVaultError(ErrCodeInvalidPath, "Relative path is invalid.", http.StatusBadRequest)
	}
	if strings.Contains(raw, `\`) || strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "~") {
		return "", newVaultError(ErrCodeInvalidPath, "Vault path must be a relative POSIX path.", http.StatusBadRequest)
	}
	if strings.ContainsRune(raw, ':') {
		return "", newVaultError(ErrCodeInvalidPath, "Colon characters and drive/stream-qualified paths are not allowed.", http.StatusBadRequest)
	}
	segments := strings.Split(raw, "/")
	cleanParts := make([]string, 0, len(segments))
	for _, seg := range segments {
		trimmed := strings.TrimSpace(seg)
		winTrimmed := strings.TrimRight(trimmed, ". ")
		if trimmed == "" || trimmed == "." || trimmed == ".." || winTrimmed == "" || winTrimmed == "." || winTrimmed == ".." {
			return "", newVaultError(ErrCodeInvalidPath, "Path traversal and empty segments are not allowed.", http.StatusBadRequest)
		}
		if strings.HasPrefix(trimmed, ".") || ignoredDirNames[strings.ToLower(trimmed)] || ignoredDirNames[strings.ToLower(winTrimmed)] {
			return "", newVaultError(ErrCodeSensitivePath, "Hidden or ignored vault paths are not accessible.", http.StatusForbidden)
		}
		if strings.HasSuffix(seg, " ") || strings.HasSuffix(seg, ".") {
			return "", newVaultError(ErrCodeInvalidPath, "Path segments must not end with a space or dot.", http.StatusBadRequest)
		}
		if isWindowsReservedDeviceName(seg) {
			return "", newVaultError(ErrCodeInvalidPath, "Reserved Windows device names are not allowed in vault paths.", http.StatusBadRequest)
		}
		cleanParts = append(cleanParts, seg)
	}
	normalized := path.Join(cleanParts...)
	if isSensitiveVaultPath(normalized) {
		return "", newVaultError(ErrCodeSensitivePath, "Sensitive credential or database files are blocked.", http.StatusForbidden)
	}
	return normalized, nil
}

// ValidateWritableSubpath validates a relative inbox folder configured for append_inbox mode.
func ValidateWritableSubpath(rootReal, rawSubpath string) (string, error) {
	trimmed := strings.Trim(strings.TrimSpace(rawSubpath), "/")
	if trimmed == "" {
		return "", newVaultError(ErrCodeInvalidInput, "append_inbox mode requires a non-empty writable_subpath (for example, Inbox or LingerX).", http.StatusBadRequest)
	}
	normalized, err := ValidateRelativePath(trimmed)
	if err != nil {
		return "", err
	}
	// If the subpath or any existing prefix already exists on disk, confirm it is not a symlink escaping rootReal.
	parts := strings.Split(normalized, "/")
	cur := rootReal
	for _, p := range parts {
		cur = filepath.Join(cur, p)
		info, lerr := os.Lstat(cur)
		if errors.Is(lerr, os.ErrNotExist) {
			break
		}
		if lerr != nil {
			return "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(lerr, "Cannot inspect writable subpath"), http.StatusBadRequest)
		}
		if isMountEntryLinkOrReparse(cur, info) {
			return "", newVaultError(ErrCodeSymlinkEscape, "Writable inbox subpath must not contain symlinks or reparse points.", http.StatusForbidden)
		}
		if !info.IsDir() {
			return "", newVaultError(ErrCodeInvalidPath, "Writable inbox subpath must be a directory.", http.StatusBadRequest)
		}
	}
	return normalized, nil
}

// DetectObsidianVault performs a strictly read-only check for <root>/.obsidian.
// It never reads plugin files or workspace secrets inside .obsidian.
func DetectObsidianVault(rootReal string) (bool, string) {
	vaultName := filepath.Base(filepath.Clean(rootReal))
	if vaultName == "" || vaultName == "." || vaultName == string(filepath.Separator) {
		vaultName = "Vault"
	}
	obsidianPath := filepath.Join(rootReal, ".obsidian")
	info, err := os.Lstat(obsidianPath)
	if err != nil {
		return false, vaultName
	}
	return info.IsDir() && !isMountEntryLinkOrReparse(obsidianPath, info), vaultName
}

func excludedPathError() error {
	return newVaultError(ErrCodeSensitivePath, "This vault path is excluded.", http.StatusForbidden)
}

func safeOpenFileInVerifiedRoot(
	rootReal string,
	expectedID rootDirIdentity,
	policyOpt *MountValidationOptions,
	relPath string,
	exclude []string,
) (root *os.Root, f *os.File, finfo os.FileInfo, normRel, realTarget string, err error) {
	normRel, err = ValidateRelativePath(relPath)
	if err != nil {
		return nil, nil, nil, "", "", err
	}
	if excluded(normRel, exclude) {
		return nil, nil, nil, "", "", excludedPathError()
	}
	if !IsMarkdownFile(path.Base(normRel)) {
		return nil, nil, nil, "", "", newVaultError(ErrCodeInvalidPath, "Only Markdown (.md / .markdown) files are accessible.", http.StatusBadRequest)
	}
	if policyOpt == nil {
		defaultOpt := MountValidationOptions{}
		policyOpt = &defaultOpt
	}
	expectedCanon := ""
	if expectedID.valid {
		expectedCanon = filepath.Clean(rootReal)
	}
	root, canonicalRoot, _, err := openVerifiedVaultRoot(rootReal, rootVerifyConfig{
		expectedCanonical: expectedCanon,
		expectedID:        expectedID,
		policyOpt:         policyOpt,
	})
	if err != nil {
		return nil, nil, nil, "", "", err
	}
	closeRoot := func() {
		_ = root.Close()
	}

	// Walk every path component strictly inside the verified opened *os.Root handle.
	var prefix string
	var lastInfo os.FileInfo
	segs := strings.Split(normRel, "/")
	for i, seg := range segs {
		prefix = path.Join(prefix, seg)
		info, lerr := root.Lstat(prefix)
		if errors.Is(lerr, os.ErrNotExist) {
			closeRoot()
			return nil, nil, nil, "", "", newVaultError(ErrCodeFileNotFound, fmt.Sprintf("Vault note not found: %s", normRel), http.StatusNotFound)
		}
		if lerr != nil {
			closeRoot()
			return nil, nil, nil, "", "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(lerr, "Cannot inspect vault note"), http.StatusBadRequest)
		}
		if isFileInfoLinkOrReparse(info) {
			closeRoot()
			return nil, nil, nil, "", "", newVaultError(ErrCodeSymlinkEscape, "Symlinks and reparse points inside local vaults are blocked.", http.StatusForbidden)
		}
		if i < len(segs)-1 && !info.IsDir() {
			closeRoot()
			return nil, nil, nil, "", "", newVaultError(ErrCodeInvalidPath, "Vault path prefix must be a directory.", http.StatusBadRequest)
		}
		lastInfo = info
	}
	if lastInfo == nil || !lastInfo.Mode().IsRegular() {
		closeRoot()
		return nil, nil, nil, "", "", newVaultError(ErrCodeInvalidPath, "Vault target must be a regular file.", http.StatusBadRequest)
	}

	f, err = root.Open(normRel)
	if err != nil {
		closeRoot()
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, nil, "", "", newVaultError(ErrCodeFileNotFound, fmt.Sprintf("Vault note not found: %s", normRel), http.StatusNotFound)
		}
		return nil, nil, nil, "", "", newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Refused to open vault note"), http.StatusForbidden)
	}
	closeAll := func() {
		_ = f.Close()
		_ = root.Close()
	}

	finfo, err = f.Stat()
	if err != nil {
		closeAll()
		return nil, nil, nil, "", "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot stat vault note"), http.StatusBadRequest)
	}
	if !finfo.Mode().IsRegular() {
		closeAll()
		return nil, nil, nil, "", "", newVaultError(ErrCodeInvalidPath, "Vault target must be a regular file.", http.StatusBadRequest)
	}
	if !singleLinkFile(f) {
		closeAll()
		return nil, nil, nil, "", "", newVaultError(ErrCodeSymlinkEscape, "Hard-linked files inside local vaults are blocked.", http.StatusForbidden)
	}
	if err := verifyOpenedFileFinalPath(f, canonicalRoot); err != nil {
		closeAll()
		return nil, nil, nil, "", "", newVaultError(ErrCodeSymlinkEscape, "Resolved file path escapes mounted vault root.", http.StatusForbidden)
	}

	targetPath := filepath.Join(canonicalRoot, filepath.FromSlash(normRel))
	realTarget, err = filepath.EvalSymlinks(targetPath)
	if err != nil {
		closeAll()
		return nil, nil, nil, "", "", newVaultError(ErrCodeSymlinkEscape, "Cannot verify canonical path of vault note.", http.StatusForbidden)
	}
	realTarget = filepath.Clean(realTarget)
	canonRel, ok := relativePathWithinRootFold(canonicalRoot, realTarget, isCaseInsensitiveHostOS())
	if !ok {
		closeAll()
		return nil, nil, nil, "", "", newVaultError(ErrCodeSymlinkEscape, "Resolved file path escapes mounted vault root.", http.StatusForbidden)
	}
	if excluded(canonRel, exclude) {
		closeAll()
		return nil, nil, nil, "", "", excludedPathError()
	}
	if isSensitiveVaultPath(canonRel) {
		closeAll()
		return nil, nil, nil, "", "", newVaultError(ErrCodeSensitivePath, "Sensitive file is blocked.", http.StatusForbidden)
	}
	for _, seg := range strings.Split(canonRel, "/") {
		trimmed := strings.TrimSpace(seg)
		winTrimmed := strings.TrimRight(trimmed, ". ")
		if strings.HasSuffix(seg, " ") || strings.HasSuffix(seg, ".") {
			closeAll()
			return nil, nil, nil, "", "", newVaultError(ErrCodeInvalidPath, "Path segments must not end with a space or dot.", http.StatusBadRequest)
		}
		if isWindowsReservedDeviceName(seg) {
			closeAll()
			return nil, nil, nil, "", "", newVaultError(ErrCodeInvalidPath, "Reserved Windows device names are not allowed in vault paths.", http.StatusBadRequest)
		}
		if isSensitiveVaultPath(seg) || ignoredDirNames[strings.ToLower(trimmed)] || ignoredDirNames[strings.ToLower(winTrimmed)] {
			closeAll()
			return nil, nil, nil, "", "", newVaultError(ErrCodeSensitivePath, "Sensitive file is blocked.", http.StatusForbidden)
		}
	}
	if statTarget, serr := os.Lstat(realTarget); serr != nil || isMountEntryLinkOrReparse(realTarget, statTarget) || !os.SameFile(finfo, statTarget) {
		closeAll()
		return nil, nil, nil, "", "", newVaultError(ErrCodeSymlinkEscape, "Vault target changed while resolving.", http.StatusForbidden)
	}
	return root, f, finfo, normRel, realTarget, nil
}

func safeResolveFileVerified(
	rootReal string,
	expectedID rootDirIdentity,
	policyOpt *MountValidationOptions,
	relPath string,
	exclude ...string,
) (string, string, error) {
	root, f, _, normRel, realTarget, err := safeOpenFileInVerifiedRoot(rootReal, expectedID, policyOpt, relPath, exclude)
	if err != nil {
		return "", "", err
	}
	_ = f.Close()
	_ = root.Close()
	return normRel, realTarget, nil
}

// SafeResolveFile verifies that relPath refers to an existing regular single-link
// Markdown file strictly inside a verified opened rootReal handle without
// following any symlink, junction, or reparse point.
func SafeResolveFile(rootReal, relPath string, exclude ...string) (string, string, error) {
	return safeResolveFileVerified(rootReal, rootDirIdentity{}, nil, relPath, exclude...)
}

func safeReadFileVerified(
	rootReal string,
	expectedID rootDirIdentity,
	policyOpt *MountValidationOptions,
	relPath string,
	maxBytes int64,
	exclude ...string,
) ([]byte, string, error) {
	if maxBytes <= 0 {
		maxBytes = MaxNoteFileBytes
	}
	root, f, info, normRel, _, err := safeOpenFileInVerifiedRoot(rootReal, expectedID, policyOpt, relPath, exclude)
	if err != nil {
		return nil, "", err
	}
	defer root.Close()
	defer f.Close()

	if info.Size() > maxBytes {
		return nil, "", newVaultError(ErrCodeFileTooLarge, fmt.Sprintf("Vault note exceeds %d bytes.", maxBytes), http.StatusRequestEntityTooLarge)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Failed to read vault note"), http.StatusInternalServerError)
	}
	if int64(len(data)) > maxBytes {
		return nil, "", newVaultError(ErrCodeFileTooLarge, fmt.Sprintf("Vault note exceeds %d bytes.", maxBytes), http.StatusRequestEntityTooLarge)
	}
	if bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return nil, "", newVaultError(ErrCodeBinaryFile, "Binary or non-UTF-8 files are not readable as vault notes.", http.StatusUnsupportedMediaType)
	}
	return data, normRel, nil
}

// SafeReadFile reads a bounded UTF-8 Markdown file strictly inside a verified
// opened os.Root handle with single-link enforcement and zero path reopen TOCTOU.
func SafeReadFile(rootReal, relPath string, maxBytes int64, exclude ...string) ([]byte, string, error) {
	return safeReadFileVerified(rootReal, rootDirIdentity{}, nil, relPath, maxBytes, exclude...)
}
