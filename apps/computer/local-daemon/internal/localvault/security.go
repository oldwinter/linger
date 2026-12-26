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
	"sync"
	"unicode/utf8"
)

const (
	maxAppendHeadingRunes = 200
	maxAppendInboxRetries = 4
)

type pathLockEntry struct {
	mu   sync.Mutex
	refs int
}

type pathLockTable struct {
	mu    sync.Mutex
	locks map[string]*pathLockEntry
}

func (t *pathLockTable) lock(key string) func() {
	t.mu.Lock()
	if t.locks == nil {
		t.locks = make(map[string]*pathLockEntry)
	}
	entry, ok := t.locks[key]
	if !ok {
		entry = &pathLockEntry{}
		t.locks[key] = entry
	}
	entry.refs++
	t.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		t.mu.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(t.locks, key)
		}
		t.mu.Unlock()
	}
}

var inboxWriteLocks pathLockTable

func inboxLockKey(rootReal, finalRelPath string) string {
	canonicalRoot := filepath.Clean(rootReal)
	if resolved, err := filepath.EvalSymlinks(canonicalRoot); err == nil {
		canonicalRoot = filepath.Clean(resolved)
	}
	key := filepath.Join(canonicalRoot, filepath.FromSlash(finalRelPath))
	if isCaseInsensitiveHostOS() {
		key = strings.ToLower(key)
	}
	return key
}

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

// IsMarkdownFile reports whether a filename is an indexable Markdown note.
func IsMarkdownFile(name string) bool {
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
	if err := checkPolicyPath(rawPath, opt); err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(rawPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", newVaultError(ErrCodeInvalidPath, "Vault directory does not exist.", http.StatusBadRequest)
		}
		return "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot resolve vault directory"), http.StatusBadRequest)
	}
	resolved = filepath.Clean(resolved)
	if err := checkPolicyPath(resolved, opt); err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot inspect vault directory"), http.StatusBadRequest)
	}
	if !info.IsDir() {
		return "", newVaultError(ErrCodeInvalidPath, "Vault path must be a directory.", http.StatusBadRequest)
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
		if info.Mode()&os.ModeSymlink != 0 {
			return "", newVaultError(ErrCodeSymlinkEscape, "Writable inbox subpath must not contain symlinks.", http.StatusForbidden)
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
	info, err := os.Lstat(filepath.Join(rootReal, ".obsidian"))
	if err != nil {
		return false, vaultName
	}
	return info.IsDir() && info.Mode()&os.ModeSymlink == 0, vaultName
}

// SafeResolveFile verifies that relPath refers to an existing regular Markdown
// file strictly inside rootReal without following any symlink outside rootReal.
func SafeResolveFile(rootReal, relPath string) (string, string, error) {
	normRel, err := ValidateRelativePath(relPath)
	if err != nil {
		return "", "", err
	}
	if !IsMarkdownFile(path.Base(normRel)) {
		return "", "", newVaultError(ErrCodeInvalidPath, "Only Markdown (.md / .markdown) files are accessible.", http.StatusBadRequest)
	}
	// Walk every path component under rootReal using Lstat to block symlink hops.
	cur := rootReal
	var lastInfo os.FileInfo
	for _, seg := range strings.Split(normRel, "/") {
		cur = filepath.Join(cur, seg)
		info, lerr := os.Lstat(cur)
		if errors.Is(lerr, os.ErrNotExist) {
			return "", "", newVaultError(ErrCodeFileNotFound, fmt.Sprintf("Vault note not found: %s", normRel), http.StatusNotFound)
		}
		if lerr != nil {
			return "", "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(lerr, "Cannot inspect vault note"), http.StatusBadRequest)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", "", newVaultError(ErrCodeSymlinkEscape, "Symlinks inside local vaults are blocked.", http.StatusForbidden)
		}
		lastInfo = info
	}
	if lastInfo == nil || !lastInfo.Mode().IsRegular() {
		return "", "", newVaultError(ErrCodeInvalidPath, "Vault target must be a regular file.", http.StatusBadRequest)
	}
	realTarget, err := filepath.EvalSymlinks(cur)
	if err != nil {
		return "", "", newVaultError(ErrCodeSymlinkEscape, "Cannot verify canonical path of vault note.", http.StatusForbidden)
	}
	realTarget = filepath.Clean(realTarget)
	canonRel, ok := relativePathWithinRootFold(rootReal, realTarget, isCaseInsensitiveHostOS())
	if !ok {
		return "", "", newVaultError(ErrCodeSymlinkEscape, "Resolved file path escapes mounted vault root.", http.StatusForbidden)
	}
	if isSensitiveVaultPath(canonRel) {
		return "", "", newVaultError(ErrCodeSensitivePath, "Sensitive file is blocked.", http.StatusForbidden)
	}
	for _, seg := range strings.Split(canonRel, "/") {
		trimmed := strings.TrimSpace(seg)
		winTrimmed := strings.TrimRight(trimmed, ". ")
		if isSensitiveVaultPath(seg) || ignoredDirNames[strings.ToLower(trimmed)] || ignoredDirNames[strings.ToLower(winTrimmed)] {
			return "", "", newVaultError(ErrCodeSensitivePath, "Sensitive file is blocked.", http.StatusForbidden)
		}
	}
	return normRel, realTarget, nil
}

// SafeReadFile reads a bounded UTF-8 Markdown file strictly inside rootReal
// using Go's kernel-confined os.OpenRoot.
func SafeReadFile(rootReal, relPath string, maxBytes int64) ([]byte, string, error) {
	if maxBytes <= 0 {
		maxBytes = MaxNoteFileBytes
	}
	normRel, _, err := SafeResolveFile(rootReal, relPath)
	if err != nil {
		return nil, "", err
	}
	root, err := os.OpenRoot(rootReal)
	if err != nil {
		return nil, "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot open vault root"), http.StatusInternalServerError)
	}
	defer root.Close()

	f, err := root.Open(normRel)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", newVaultError(ErrCodeFileNotFound, fmt.Sprintf("Vault note not found: %s", normRel), http.StatusNotFound)
		}
		return nil, "", newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Refused to open vault note"), http.StatusForbidden)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot stat vault note"), http.StatusBadRequest)
	}
	if !info.Mode().IsRegular() {
		return nil, "", newVaultError(ErrCodeInvalidPath, "Vault target must be a regular file.", http.StatusBadRequest)
	}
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

// SafeAppendInboxFile writes or appends Markdown content strictly inside
// <rootReal>/<writableSubpath>/ using kernel-confined os.OpenRoot.
func SafeAppendInboxFile(
	rootReal, writableSubpath, rawRelPath, content, mode, heading string,
) (finalRelPath string, bytesWritten int, created bool, err error) {
	if writableSubpath == "" {
		return "", 0, false, newVaultError(ErrCodeReadOnly, "This vault does not have an authorized writable inbox directory.", http.StatusForbidden)
	}
	if mode == "" {
		mode = "append"
	}
	if mode != "append" && mode != "create_only" {
		return "", 0, false, newVaultError(ErrCodeInvalidInput, "mode must be append or create_only.", http.StatusBadRequest)
	}
	if len(content) == 0 {
		return "", 0, false, newVaultError(ErrCodeInvalidInput, "content must not be empty.", http.StatusBadRequest)
	}
	if len(content) > MaxAppendBytes || !utf8.ValidString(content) || strings.ContainsRune(content, 0) {
		return "", 0, false, newVaultError(ErrCodeInvalidInput, "content must be valid UTF-8 within 256 KiB.", http.StatusBadRequest)
	}
	trimmedHeading := strings.TrimSpace(heading)
	if trimmedHeading != "" {
		if len([]rune(trimmedHeading)) > maxAppendHeadingRunes || hasControlChars(trimmedHeading) || !utf8.ValidString(trimmedHeading) {
			return "", 0, false, newVaultError(ErrCodeInvalidInput, "heading must be single-line UTF-8 within 200 characters.", http.StatusBadRequest)
		}
	}

	normSub, err := ValidateWritableSubpath(rootReal, writableSubpath)
	if err != nil {
		return "", 0, false, err
	}
	trimmedRel := strings.TrimSpace(rawRelPath)
	// Strip a redundant leading "<writableSubpath>/" prefix if caller included it.
	if strings.HasPrefix(trimmedRel, normSub+"/") {
		trimmedRel = strings.TrimPrefix(trimmedRel, normSub+"/")
	}
	normTarget, err := ValidateRelativePath(trimmedRel)
	if err != nil {
		var ve *VaultError
		if errors.As(err, &ve) && ve.Code == ErrCodeInvalidPath {
			return "", 0, false, newVaultError(ErrCodeWriteOutsideInbox, "Target path must stay strictly inside the authorized writable inbox subpath.", http.StatusForbidden)
		}
		return "", 0, false, err
	}
	if !IsMarkdownFile(path.Base(normTarget)) {
		return "", 0, false, newVaultError(ErrCodeInvalidPath, "Inbox writes only support .md or .markdown files.", http.StatusBadRequest)
	}

	finalRelPath = path.Join(normSub, normTarget)
	unlock := inboxWriteLocks.lock(inboxLockKey(rootReal, finalRelPath))
	defer unlock()

	return safeAppendInboxUnlocked(rootReal, normSub, normTarget, finalRelPath, content, mode, trimmedHeading)
}

func safeAppendInboxUnlocked(
	rootReal, normSub, normTarget, finalRelPath, content, mode, trimmedHeading string,
) (string, int, bool, error) {
	root, err := os.OpenRoot(rootReal)
	if err != nil {
		return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot open vault root"), http.StatusInternalServerError)
	}
	defer root.Close()

	if err := root.MkdirAll(normSub, 0o755); err != nil {
		return "", 0, false, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Cannot prepare authorized inbox directory"), http.StatusForbidden)
	}
	subRoot, err := root.OpenRoot(normSub)
	if err != nil {
		return "", 0, false, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Cannot open authorized inbox directory"), http.StatusForbidden)
	}
	defer subRoot.Close()

	if dir := path.Dir(normTarget); dir != "." && dir != "" {
		if err := subRoot.MkdirAll(dir, 0o755); err != nil {
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Cannot create subdirectory inside inbox"), http.StatusForbidden)
		}
	}

	for attempt := 0; attempt < maxAppendInboxRetries; attempt++ {
		// Verify target is not an existing symlink or non-regular file.
		existingInfo, lerr := subRoot.Lstat(normTarget)
		exists := lerr == nil
		if lerr != nil && !errors.Is(lerr, os.ErrNotExist) {
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(lerr, "Cannot inspect target file"), http.StatusForbidden)
		}
		if exists {
			if existingInfo.Mode()&os.ModeSymlink != 0 || !existingInfo.Mode().IsRegular() {
				return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink or non-regular file.", http.StatusForbidden)
			}
			if mode == "create_only" {
				return "", 0, false, newVaultError(ErrCodeFileAlreadyExists, fmt.Sprintf("Inbox note already exists: %s", finalRelPath), http.StatusConflict)
			}
		}

		if !exists {
			var nextBody string
			if trimmedHeading != "" {
				nextBody = fmt.Sprintf("## %s\n\n%s", trimmedHeading, content)
			} else {
				nextBody = content
			}
			if !strings.HasSuffix(nextBody, "\n") {
				nextBody += "\n"
			}
			f, ferr := subRoot.OpenFile(normTarget, os.O_CREATE|os.O_EXCL|os.O_WRONLY|os.O_APPEND, 0o644)
			if ferr != nil {
				if errors.Is(ferr, os.ErrExist) {
					if mode == "create_only" {
						return "", 0, false, newVaultError(ErrCodeFileAlreadyExists, fmt.Sprintf("Inbox note already exists: %s", finalRelPath), http.StatusConflict)
					}
					// Target was created concurrently (e.g., by an external process);
					// re-verify it is a regular non-symlink file and fall back to append.
					continue
				}
				return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(ferr, "Failed to create inbox note"), http.StatusInternalServerError)
			}
			n, werr := f.WriteString(nextBody)
			cerr := f.Close()
			if werr != nil || cerr != nil {
				return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(errors.Join(werr, cerr), "Failed to write inbox note"), http.StatusInternalServerError)
			}
			return finalRelPath, n, true, nil
		}

		// Existing file append inside subRoot.
		rf, rerr := subRoot.Open(normTarget)
		if rerr != nil {
			if errors.Is(rerr, os.ErrNotExist) {
				continue
			}
			if linfo, lchk := subRoot.Lstat(normTarget); lchk == nil && (linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular()) {
				return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink or non-regular file.", http.StatusForbidden)
			}
			return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(rerr, "Failed to read existing inbox note"), http.StatusInternalServerError)
		}
		rinfo, serr := rf.Stat()
		if serr != nil || !rinfo.Mode().IsRegular() {
			_ = rf.Close()
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink or non-regular file.", http.StatusForbidden)
		}
		if rinfo.Size() > MaxNoteFileBytes {
			_ = rf.Close()
			return "", 0, false, newVaultError(ErrCodeFileTooLarge, "Appending would exceed maximum note size.", http.StatusRequestEntityTooLarge)
		}
		prevBytes, rerr := io.ReadAll(io.LimitReader(rf, MaxNoteFileBytes))
		_ = rf.Close()
		if rerr != nil {
			return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(rerr, "Failed to read existing inbox note"), http.StatusInternalServerError)
		}
		if int64(len(prevBytes)+len(content)+len(trimmedHeading)+64) > MaxNoteFileBytes {
			return "", 0, false, newVaultError(ErrCodeFileTooLarge, "Appending would exceed maximum note size.", http.StatusRequestEntityTooLarge)
		}
		prev := string(prevBytes)
		var addition strings.Builder
		if prev != "" && !strings.HasSuffix(prev, "\n") {
			addition.WriteString("\n")
		}
		if prev != "" {
			addition.WriteString("\n")
		}
		if trimmedHeading != "" {
			addition.WriteString("## ")
			addition.WriteString(trimmedHeading)
			addition.WriteString("\n\n")
		}
		addition.WriteString(content)
		if !strings.HasSuffix(content, "\n") {
			addition.WriteString("\n")
		}
		chunk := addition.String()

		linfo, lchk := subRoot.Lstat(normTarget)
		if lchk != nil {
			if errors.Is(lchk, os.ErrNotExist) {
				continue
			}
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(lchk, "Cannot inspect target file"), http.StatusForbidden)
		}
		if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink or non-regular file.", http.StatusForbidden)
		}

		wf, werr := subRoot.OpenFile(normTarget, os.O_WRONLY|os.O_APPEND, 0o644)
		if werr != nil {
			if errors.Is(werr, os.ErrNotExist) {
				continue
			}
			return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(werr, "Failed to open inbox note for append"), http.StatusInternalServerError)
		}
		winfo, wserr := wf.Stat()
		if wserr != nil || !winfo.Mode().IsRegular() {
			_ = wf.Close()
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink or non-regular file.", http.StatusForbidden)
		}
		n, werr := wf.WriteString(chunk)
		cerr := wf.Close()
		if werr != nil || cerr != nil {
			return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(errors.Join(werr, cerr), "Failed to append inbox note"), http.StatusInternalServerError)
		}
		return finalRelPath, n, false, nil
	}

	return "", 0, false, newVaultError(ErrCodeInternal, "Inbox note changed concurrently while appending; please retry.", http.StatusInternalServerError)
}
