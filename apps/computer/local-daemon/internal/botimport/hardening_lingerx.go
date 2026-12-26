package botimport

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

const maxSymlinkResolutionHops = 40

var extraSensitiveDirNames = map[string]bool{
	".docker": true,
	".azure":  true,
	".gcloud": true,
	".pki":    true,
}

var windowsReservedDeviceNames = map[string]bool{
	"con":  true,
	"prn":  true,
	"aux":  true,
	"nul":  true,
	"com1": true,
	"com2": true,
	"com3": true,
	"com4": true,
	"com5": true,
	"com6": true,
	"com7": true,
	"com8": true,
	"com9": true,
	"lpt1": true,
	"lpt2": true,
	"lpt3": true,
	"lpt4": true,
	"lpt5": true,
	"lpt6": true,
	"lpt7": true,
	"lpt8": true,
	"lpt9": true,
}

var pemEscapedDetector = secretDetector{
	kind:    "pem_private_key_escaped",
	pattern: regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:\\r)?\\n[A-Za-z0-9+/= \t:,.-]{4,})+`),
}

var extraSecretDetectors = []secretDetector{
	{
		kind:    "huggingface_token",
		pattern: regexp.MustCompile(`\bhf_[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "groq_api_key",
		pattern: regexp.MustCompile(`\bgsk_[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "perplexity_api_key",
		pattern: regexp.MustCompile(`\bpplx-[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "npm_token",
		pattern: regexp.MustCompile(`\bnpm_[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "pypi_token",
		pattern: regexp.MustCompile(`\bpypi-[A-Za-z0-9_-]{20,}`),
	},
	{
		kind:    "sendgrid_api_key",
		pattern: regexp.MustCompile(`\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`),
	},
	{
		kind:    "linear_api_key",
		pattern: regexp.MustCompile(`\blin_api_[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "slack_webhook",
		pattern: regexp.MustCompile(`https://hooks\.slack\.com/services/T[A-Z0-9]{8,}/B[A-Z0-9]{8,}/[A-Za-z0-9]{16,}`),
	},
	{
		kind:    "discord_webhook",
		pattern: regexp.MustCompile(`https://(?:ptb\.|canary\.)?discord(?:app)?\.com/api/webhooks/\d{16,20}/[A-Za-z0-9_-]{30,}`),
	},
	{
		kind:    "age_secret_key",
		pattern: regexp.MustCompile(`\bAGE-SECRET-KEY-1[A-Z0-9]{40,}\b`),
	},
	{
		kind:    "auth_header_token",
		pattern: regexp.MustCompile(`(?i)\bAuthorization\s*:\s*(?:Token|ApiKey|Api-Key)\s+[A-Za-z0-9._~+/-]{12,}=*`),
	},
	{
		kind:    "inline_secret_assignment",
		pattern: regexp.MustCompile(`(?i)(?:["'](?:[A-Za-z0-9_-]+[_-])?(?:token|secret)["']\s*[:=]|(?:[A-Za-z0-9_-]+[_-])(?:token|secret)\s*[:=]|\b(?:token|secret)\s*=|["']?(?:(?:[A-Za-z0-9_-]*?[_-])?(?:encryption[_-]?key|master[_-]?key|signing[_-]?key|passphrase))["']?\s*[:=])\s*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|` + "`[^`\\r\\n]{8,}`" + `|[^\s"'\x60,;]{8,})`),
	},
}

type guardedSecretDetector struct {
	secretDetector
	mayMatch func(string) bool
}

var combinedSecretDetectors = buildCombinedSecretDetectors()

func containsASCIIFold(s, lowerNeedle string) bool {
	n := len(lowerNeedle)
	if n == 0 || len(s) < n {
		return false
	}
	first := lowerNeedle[0]
	firstUpper := first
	if first >= 'a' && first <= 'z' {
		firstUpper = first - ('a' - 'A')
	}
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		c := s[i]
		if c != first && c != firstUpper {
			continue
		}
		matched := true
		for j := 1; j < n; j++ {
			b := s[i+j]
			if b >= 'A' && b <= 'Z' {
				b += 'a' - 'A'
			}
			if b != lowerNeedle[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func detectorPrefilter(kind string) func(string) bool {
	switch kind {
	case "pem_private_key", "pem_private_key_unclosed", "pem_private_key_escaped", "pem_private_key_header":
		return func(s string) bool { return strings.Contains(s, "PRIVATE KEY") }
	case "url_credentials":
		return func(s string) bool { return strings.Contains(s, "://") && strings.IndexByte(s, '@') >= 0 }
	case "anthropic_key":
		return func(s string) bool { return strings.Contains(s, "sk-ant-") }
	case "openai_key":
		return func(s string) bool { return strings.Contains(s, "sk-") }
	case "stripe_key":
		return func(s string) bool {
			return strings.Contains(s, "sk_live_") || strings.Contains(s, "rk_live_") || strings.Contains(s, "whsec_")
		}
	case "github_token":
		return func(s string) bool { return strings.Contains(s, "gh") || strings.Contains(s, "github_pat_") }
	case "gitlab_token":
		return func(s string) bool { return strings.Contains(s, "glpat-") }
	case "slack_token":
		return func(s string) bool { return strings.Contains(s, "xox") || strings.Contains(s, "xapp-") }
	case "aws_access_key":
		return func(s string) bool { return strings.Contains(s, "AKIA") || strings.Contains(s, "ASIA") }
	case "google_api_key":
		return func(s string) bool { return strings.Contains(s, "AIza") }
	case "telegram_bot_token":
		return func(s string) bool { return strings.IndexByte(s, ':') >= 0 }
	case "jwt":
		return func(s string) bool { return strings.Contains(s, "eyJ") }
	case "bearer_token":
		return func(s string) bool { return containsASCIIFold(s, "bearer") }
	case "basic_auth":
		return func(s string) bool { return containsASCIIFold(s, "basic") }
	case "huggingface_token":
		return func(s string) bool { return strings.Contains(s, "hf_") }
	case "groq_api_key":
		return func(s string) bool { return strings.Contains(s, "gsk_") }
	case "perplexity_api_key":
		return func(s string) bool { return strings.Contains(s, "pplx-") }
	case "npm_token":
		return func(s string) bool { return strings.Contains(s, "npm_") }
	case "pypi_token":
		return func(s string) bool { return strings.Contains(s, "pypi-") }
	case "sendgrid_api_key":
		return func(s string) bool { return strings.Contains(s, "SG.") }
	case "linear_api_key":
		return func(s string) bool { return strings.Contains(s, "lin_api_") }
	case "slack_webhook":
		return func(s string) bool { return strings.Contains(s, "hooks.slack.com/services/") }
	case "discord_webhook":
		return func(s string) bool { return strings.Contains(s, "/api/webhooks/") }
	case "age_secret_key":
		return func(s string) bool { return strings.Contains(s, "AGE-SECRET-KEY-1") }
	case "auth_header_token":
		return func(s string) bool { return strings.IndexByte(s, ':') >= 0 && containsASCIIFold(s, "authorization") }
	case "inline_secret_assignment":
		return func(s string) bool { return strings.ContainsAny(s, ":=") }
	default:
		return nil
	}
}

func buildCombinedSecretDetectors() []guardedSecretDetector {
	raw := make([]secretDetector, 0, len(secretDetectors)+len(extraSecretDetectors)+1)
	for _, det := range secretDetectors {
		if det.kind == "pem_private_key_header" {
			raw = append(raw, pemEscapedDetector)
		}
		if det.kind == "inline_secret_assignment" {
			raw = append(raw, extraSecretDetectors[:len(extraSecretDetectors)-1]...)
			raw = append(raw, det, extraSecretDetectors[len(extraSecretDetectors)-1])
			continue
		}
		raw = append(raw, det)
	}
	out := make([]guardedSecretDetector, len(raw))
	for i, det := range raw {
		out[i] = guardedSecretDetector{
			secretDetector: det,
			mayMatch:       detectorPrefilter(det.kind),
		}
	}
	return out
}

func isASCII(s string) bool {
	for i := range len(s) {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func hasControlOrNUL(s string) bool {
	for i := range len(s) {
		b := s[i]
		if b < 0x20 || b == 0x7f {
			return true
		}
	}
	return false
}

func hasWindowsDriveOrUNC(s string) bool {
	if strings.HasPrefix(s, `\\`) || strings.HasPrefix(s, "//") {
		return true
	}
	if len(s) >= 2 && s[1] == ':' {
		c := s[0]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') {
			return true
		}
	}
	return false
}

// normalizeSensitiveToken applies NFKC normalization, removes invisible
// Unicode format runes (zero-width spaces, BOM, bidi overrides), lowercases,
// and folds Turkish dotted-I decomposition so obfuscated filenames cannot
// bypass sensitive-path rules.
func normalizeSensitiveToken(raw string) string {
	if isASCII(raw) {
		return strings.ToLower(strings.TrimSpace(raw))
	}
	nfkc := norm.NFKC.String(raw)
	var b strings.Builder
	b.Grow(len(nfkc))
	for _, r := range nfkc {
		if unicode.Is(unicode.Cf, r) {
			continue
		}
		b.WriteRune(r)
	}
	lower := strings.ToLower(strings.TrimSpace(b.String()))
	// Go lowercases U+0130 ('İ') to "i\u0307"; fold combining dot above after 'i'.
	return strings.ReplaceAll(lower, "i\u0307", "i")
}

func stripNTFSStreamAndTrailingDots(seg string) string {
	base := seg
	if idx := strings.IndexByte(base, ':'); idx >= 0 {
		base = base[:idx]
	}
	if base == "." || base == ".." {
		return base
	}
	return strings.TrimRight(base, ". ")
}

func isWindowsReservedDeviceName(seg string) bool {
	if seg == "" {
		return false
	}
	stem := seg
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	return windowsReservedDeviceNames[stem]
}

func isSensitiveDirectoryNameHardened(name string) bool {
	if hasControlOrNUL(name) {
		return true
	}
	lower := stripNTFSStreamAndTrailingDots(normalizeSensitiveToken(name))
	if lower == "" {
		return false
	}
	if sensitiveDirNames[lower] || extraSensitiveDirNames[lower] || isWindowsReservedDeviceName(lower) {
		return true
	}
	return strings.Contains(lower, "secret") ||
		strings.Contains(lower, "credential") ||
		strings.Contains(lower, "token") ||
		strings.Contains(lower, "keychain")
}

func isExtraSensitiveBaseName(lower string) bool {
	if lower == ".envrc" || lower == ".pgpass" || lower == ".htpasswd" || lower == ".my.cnf" {
		return true
	}
	if strings.HasPrefix(lower, ".env-") || strings.HasPrefix(lower, ".env_") || strings.HasPrefix(lower, ".env~") {
		return true
	}
	return isWindowsReservedDeviceName(lower)
}

func isSensitivePathHardened(relPath string) bool {
	if relPath == "" {
		return false
	}
	if hasControlOrNUL(relPath) {
		return true
	}
	if hasWindowsDriveOrUNC(relPath) {
		return true
	}
	slashed := strings.ReplaceAll(relPath, "\\", "/")
	if hasWindowsDriveOrUNC(slashed) {
		return true
	}
	if !isASCII(slashed) {
		nfkcSlashed := strings.ReplaceAll(norm.NFKC.String(slashed), "\\", "/")
		if hasWindowsDriveOrUNC(nfkcSlashed) {
			return true
		}
	}

	rawParts := strings.Split(slashed, "/")
	lastNonEmpty := -1
	for i := len(rawParts) - 1; i >= 0; i-- {
		if strings.TrimSpace(rawParts[i]) != "" {
			lastNonEmpty = i
			break
		}
	}
	if lastNonEmpty < 0 {
		return false
	}

	for i, part := range rawParts {
		normPart := normalizeSensitiveToken(part)
		if normPart == "" || normPart == "." {
			continue
		}
		if normPart == ".." {
			return true
		}
		if strings.Contains(normPart, "::$data") {
			return true
		}
		cleaned := stripNTFSStreamAndTrailingDots(normPart)
		if cleaned == ".." {
			return true
		}
		if isSensitiveDirectoryNameHardened(cleaned) || isWindowsReservedDeviceName(cleaned) {
			return true
		}
		if i == lastNonEmpty {
			if isSensitiveBaseName(cleaned) || isExtraSensitiveBaseName(cleaned) {
				return true
			}
			if cleaned != normPart && (isSensitiveBaseName(normPart) || isExtraSensitiveBaseName(normPart)) {
				return true
			}
		}
	}
	return false
}

func escapesRootHardened(rel string) bool {
	if rel == "" {
		return false
	}
	if hasControlOrNUL(rel) || filepath.IsAbs(rel) || hasWindowsDriveOrUNC(rel) {
		return true
	}
	slashed := strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(slashed, "/") || hasWindowsDriveOrUNC(slashed) {
		return true
	}
	cleaned := path.Clean(slashed)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return true
	}
	if isASCII(slashed) {
		return false
	}
	nfkcCleaned := path.Clean(strings.ReplaceAll(norm.NFKC.String(slashed), "\\", "/"))
	return nfkcCleaned == ".." || strings.HasPrefix(nfkcCleaned, "../")
}

// sanitizeReadError removes filesystem host paths from OS path errors while
// preserving sentinel errors (ErrNotExist, ErrPermission, package sentinels).
func sanitizeReadError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, ErrSensitivePathBlocked),
		errors.Is(err, ErrSymlinkEscapeBlocked),
		errors.Is(err, ErrFileTooLarge),
		errors.Is(err, ErrBinaryFile):
		return err
	case isSymlinkLoopErr(err) || strings.Contains(strings.ToLower(err.Error()), "too many links"):
		return ErrSymlinkEscapeBlocked
	}
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		if pathErr.Err != nil {
			return fmt.Errorf("%s failed: %w", pathErr.Op, pathErr.Err)
		}
		return fmt.Errorf("%s failed", pathErr.Op)
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		if linkErr.Err != nil {
			return fmt.Errorf("%s failed: %w", linkErr.Op, linkErr.Err)
		}
		return fmt.Errorf("%s failed", linkErr.Op)
	}
	return err
}

func pathWithinAnyRoot(roots []string, candidate string) (string, bool) {
	cleaned := filepath.Clean(candidate)
	for _, root := range roots {
		rel, err := filepath.Rel(root, cleaned)
		if err == nil && !escapesRoot(rel) {
			return rel, true
		}
	}
	return "", false
}

// classifyFailedSymlinkRead inspects a failed symlink or path resolution under
// rootDir/realRoot to classify escaping symlinks, symlink cycles, and dangling
// symlinks to sensitive paths without leaking host filesystem paths.
func classifyFailedSymlinkRead(rootDir, realRoot, targetPath string, cause error) error {
	if isSymlinkLoopErr(cause) || strings.Contains(strings.ToLower(cause.Error()), "too many links") {
		return ErrSymlinkEscapeBlocked
	}
	roots := []string{filepath.Clean(realRoot)}
	if cleanRoot := filepath.Clean(rootDir); cleanRoot != roots[0] {
		roots = append(roots, cleanRoot)
	}

	cur := filepath.Clean(targetPath)
	visited := make(map[string]bool, 8)
	for range maxSymlinkResolutionHops {
		info, lerr := os.Lstat(cur)
		if lerr != nil {
			rel, inside := pathWithinAnyRoot(roots, cur)
			if !inside || rel == "." {
				return ErrSymlinkEscapeBlocked
			}
			if IsSensitivePath(rel) || IsSensitivePath(filepath.Base(cur)) {
				return ErrSensitivePathBlocked
			}
			return sanitizeReadError(cause)
		}
		if info.Mode()&os.ModeSymlink == 0 {
			if !info.Mode().IsRegular() {
				return ErrSensitivePathBlocked
			}
			return sanitizeReadError(cause)
		}
		if visited[cur] {
			return ErrSymlinkEscapeBlocked
		}
		visited[cur] = true

		linkTarget, rerr := os.Readlink(cur)
		if rerr != nil {
			return sanitizeReadError(rerr)
		}
		var next string
		if filepath.IsAbs(linkTarget) {
			next = filepath.Clean(linkTarget)
		} else {
			next = filepath.Clean(filepath.Join(filepath.Dir(cur), linkTarget))
		}
		rel, inside := pathWithinAnyRoot(roots, next)
		if !inside || rel == "." {
			return ErrSymlinkEscapeBlocked
		}
		if IsSensitivePath(rel) || IsSensitivePath(filepath.Base(next)) {
			return ErrSensitivePathBlocked
		}
		cur = next
	}
	return ErrSymlinkEscapeBlocked
}

func openAndVerifyConfinedRegularFile(realRoot, realRel string, maxBytes int64) (*os.Root, *os.File, os.FileInfo, error) {
	root, err := os.OpenRoot(realRoot)
	if err != nil {
		return nil, nil, nil, sanitizeReadError(err)
	}
	relSlash := filepath.ToSlash(realRel)

	// Pre-open Lstat rejects FIFOs, sockets, devices, directories, and
	// race-swapped symlinks without risking a blocking open(2) call.
	linfo, err := root.Lstat(relSlash)
	if err != nil {
		_ = root.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	if !linfo.Mode().IsRegular() {
		_ = root.Close()
		return nil, nil, nil, ErrSensitivePathBlocked
	}
	if linfo.Size() > maxBytes {
		_ = root.Close()
		return nil, nil, nil, ErrFileTooLarge
	}

	file, err := openRootFileNonBlocking(root, relSlash)
	if err != nil {
		_ = root.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		_ = root.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	if !info.Mode().IsRegular() || !os.SameFile(linfo, info) {
		_ = file.Close()
		_ = root.Close()
		return nil, nil, nil, ErrSensitivePathBlocked
	}
	if info.Size() > maxBytes {
		_ = file.Close()
		_ = root.Close()
		return nil, nil, nil, ErrFileTooLarge
	}
	return root, file, info, nil
}

func validateHomeDirectory(rawHome string) (string, error) {
	homeDir := strings.TrimSpace(rawHome)
	if homeDir == "" {
		return "", errors.New("home directory is required")
	}
	if hasControlOrNUL(homeDir) {
		return "", errors.New("home directory contains invalid control characters")
	}
	realHome, err := filepath.EvalSymlinks(homeDir)
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", sanitizeReadError(err))
	}
	realHome = filepath.Clean(realHome)
	info, err := os.Stat(realHome)
	if err != nil {
		return "", fmt.Errorf("stat home directory: %w", sanitizeReadError(err))
	}
	if !info.IsDir() {
		return "", errors.New("home directory must be a directory")
	}
	return realHome, nil
}

func dedupeSourceKinds(sources []SourceKind) []SourceKind {
	seen := make(map[SourceKind]bool, len(sources))
	out := make([]SourceKind, 0, len(sources))
	for _, src := range sources {
		if seen[src] {
			continue
		}
		seen[src] = true
		out = append(out, src)
	}
	return out
}

func canonicalCollisionKey(slashRel string) string {
	if isASCII(slashRel) {
		return strings.ToLower(slashRel)
	}
	return strings.ToLower(norm.NFC.String(slashRel))
}

func sanitizeDisplayText(s string) string {
	return RedactSecrets(s).Text
}

func appendUniqueBoundedWarning(warnings []string, msg string, limit int) []string {
	clean := sanitizeDisplayText(msg)
	if slices.Contains(warnings, clean) {
		return warnings
	}
	if len(warnings) >= limit {
		return warnings
	}
	return append(warnings, clean)
}

// sanitizeCandidateForApply redacts a local copy of the selected candidate so
// caller-supplied or round-tripped ImportPreview structs can never smuggle raw
// secrets past the ApplyImport boundary, without mutating opts.Preview.
func sanitizeCandidateForApply(selected ImportCandidate) ImportCandidate {
	cand := selected
	extraRedactions := 0

	rName := RedactSecrets(cand.Name)
	cand.Name = rName.Text
	extraRedactions += rName.Count

	rDesc := RedactSecrets(cand.Description)
	cand.Description = rDesc.Text
	extraRedactions += rDesc.Count

	rInst := RedactSecrets(cand.CompiledInstructions)
	cand.CompiledInstructions = rInst.Text
	extraRedactions += rInst.Count

	rMem := RedactSecrets(cand.MemorySeed)
	cand.MemorySeed = rMem.Text
	extraRedactions += rMem.Count

	if len(selected.Warnings) > 0 {
		warnings := make([]string, len(selected.Warnings))
		for i, w := range selected.Warnings {
			rw := RedactSecrets(w)
			warnings[i] = rw.Text
			extraRedactions += rw.Count
		}
		cand.Warnings = warnings
	} else {
		cand.Warnings = slices.Clone(selected.Warnings)
	}
	cand.TotalRedactions += extraRedactions
	return cand
}
