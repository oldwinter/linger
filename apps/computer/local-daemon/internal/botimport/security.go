// Package botimport safely discovers, previews, redacts, and prepares external
// Bot configurations from OpenClaw, Hermes, and Orca for migration into Linger.
// All filesystem reads are fail-closed against credentials, databases, keys,
// and symlink escapes, and all imported text is scanned and redacted for secret
// patterns before leaving this package.
package botimport

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const (
	// MaxImportedFileBytes bounds any single imported Markdown or metadata file.
	MaxImportedFileBytes int64 = 256 * 1024
)

var (
	// ErrSensitivePathBlocked reports that a path matched a fail-closed secret,
	// credential, key, or database deny rule and was refused before opening.
	ErrSensitivePathBlocked = errors.New("sensitive file or directory is blocked from import")
	// ErrSymlinkEscapeBlocked reports that a symlink resolved outside the
	// discovered Bot root directory.
	ErrSymlinkEscapeBlocked = errors.New("symlink resolves outside bot root")
	// ErrHardlinkBlocked reports that a regular file has multiple hard links
	// (nlink > 1) and could alias a file outside the bot root or a sensitive path.
	ErrHardlinkBlocked = errors.New("hard-linked file is blocked from import")
	// ErrFileTooLarge reports that a file exceeded MaxImportedFileBytes.
	ErrFileTooLarge = errors.New("file exceeds maximum import size")
	// ErrBinaryFile reports that a file contains binary NUL bytes.
	ErrBinaryFile = errors.New("binary file is not supported for import")
)

var sensitiveDirNames = map[string]bool{
	".git":                 true,
	".ssh":                 true,
	".gnupg":               true,
	".aws":                 true,
	".kube":                true,
	"credentials":          true,
	"credential":           true,
	"secrets":              true,
	"secret":               true,
	"tokens":               true,
	"token":                true,
	"auth":                 true,
	"vault":                true,
	"devices":              true,
	"sessions":             true,
	"mcp-tokens":           true,
	"node_modules":         true,
	"cookies":              true,
	"keychain":             true,
	"bot-tool-credentials": true,
}

var sensitiveFileSubstrings = []string{
	"secret",
	"token",
	"key",
	"auth",
	"credential",
	"password",
	"passwd",
	"cookie",
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
	"authorized_keys",
	"known_hosts",
	"bot-tools.json",
	"settings.local.json",
}

var sensitiveFileExtensions = []string{
	".sqlite",
	".sqlite3",
	".sqlite-wal",
	".sqlite-shm",
	".sqlite-journal",
	".db",
	".db-wal",
	".db-shm",
	".db-journal",
	".pem",
	".p12",
	".pfx",
	".jks",
	".crt",
	".cer",
	".der",
	".kdbx",
	".env",
	".netrc",
	".npmrc",
	".pypirc",
	".dockercfg",
}

// IsSensitiveDirectoryName reports whether a directory name must never be
// entered or read during Bot import.
func IsSensitiveDirectoryName(name string) bool {
	return isSensitiveDirectoryNameHardened(name)
}

// IsSensitivePath reports whether any path segment, filename, or extension in
// relPath matches the fail-closed sensitive file and directory blacklist.
func IsSensitivePath(relPath string) bool {
	return isSensitivePathHardened(relPath)
}

func isSensitiveBaseName(lower string) bool {
	if lower == ".env" || strings.HasPrefix(lower, ".env.") ||
		lower == ".netrc" || lower == ".npmrc" || lower == ".pypirc" || lower == ".dockercfg" {
		return true
	}
	for _, ext := range sensitiveFileExtensions {
		if strings.HasSuffix(lower, ext) {
			return true
		}
	}
	for _, sub := range sensitiveFileSubstrings {
		if strings.Contains(lower, sub) {
			return true
		}
	}
	return false
}

// SafeReadWithinRoot validates that targetPath stays strictly inside rootDir
// after resolving symlinks, rejects any path matching IsSensitivePath before or
// after symlink resolution, and reads bounded UTF-8 text bytes.
func SafeReadWithinRoot(rootDir, targetPath string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = MaxImportedFileBytes
	}
	if hasControlOrNUL(rootDir) || hasControlOrNUL(targetPath) {
		return nil, ErrSensitivePathBlocked
	}
	realRoot, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		return nil, sanitizeReadError(err)
	}
	realRoot = filepath.Clean(realRoot)

	// Check logical relative path before resolving symlinks (fail closed).
	logicalRel, relErr := filepath.Rel(filepath.Clean(rootDir), filepath.Clean(targetPath))
	if relErr != nil || escapesRoot(logicalRel) {
		return nil, ErrSymlinkEscapeBlocked
	}
	if IsSensitivePath(logicalRel) {
		return nil, ErrSensitivePathBlocked
	}

	// Check lstat and resolve symlinks to block escapes, special files, and symlinked secrets.
	lstatInfo, err := os.Lstat(targetPath)
	if err != nil {
		return nil, classifyFailedSymlinkRead(rootDir, realRoot, targetPath, err)
	}
	if logicalRel == "." {
		return nil, ErrSymlinkEscapeBlocked
	}
	if lstatInfo.Mode()&os.ModeSymlink == 0 && !lstatInfo.Mode().IsRegular() {
		if lstatInfo.Mode()&os.ModeIrregular != 0 || isReparsePoint(targetPath, lstatInfo) {
			return nil, ErrSymlinkEscapeBlocked
		}
		return nil, ErrSensitivePathBlocked
	}
	realTarget, err := filepath.EvalSymlinks(targetPath)
	if err != nil {
		return nil, classifyFailedSymlinkRead(rootDir, realRoot, targetPath, err)
	}
	realTarget = filepath.Clean(realTarget)
	realRel, err := filepath.Rel(realRoot, realTarget)
	if err != nil || escapesRoot(realRel) || realRel == "." {
		return nil, ErrSymlinkEscapeBlocked
	}
	if IsSensitivePath(realRel) || IsSensitivePath(filepath.Base(realTarget)) {
		return nil, ErrSensitivePathBlocked
	}

	root, file, _, err := openAndVerifyConfinedRegularFile(realRoot, realRel, maxBytes)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	defer file.Close()

	data, err := io.ReadAll(io.LimitReader(file, boundedReadLimit(maxBytes)))
	if err != nil {
		return nil, sanitizeReadError(err)
	}
	if int64(len(data)) > maxBytes {
		return nil, ErrFileTooLarge
	}
	if bytes.IndexByte(data, 0) >= 0 {
		return nil, ErrBinaryFile
	}
	return data, nil
}

func escapesRoot(rel string) bool {
	return escapesRootHardened(rel)
}

type secretDetector struct {
	kind    string
	pattern *regexp.Regexp
}

var secretDetectors = []secretDetector{
	{
		kind:    "pem_private_key",
		pattern: regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----.*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----`),
	},
	{
		kind:    "pem_private_key_unclosed",
		pattern: regexp.MustCompile(`(?m)-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:\r?\n[A-Za-z][A-Za-z0-9-]*:[ \t]*[A-Za-z0-9+/= \t:,.-]{2,}\r?$)*(?:\r?\n[ \t]*\r?$)?(?:\r?\n[A-Za-z0-9+/= \t:-]{8,}["']?\r?$)+`),
	},
	{
		kind:    "pem_private_key_header",
		pattern: regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----`),
	},
	{
		kind:    "url_credentials",
		pattern: regexp.MustCompile(`(?i)\b(?:postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|https?|wss?|ftps?|sftp|ssh|smtps?|imaps?|nats|clickhouse|mssql|sqlserver|ldaps?)://[^/\s:@?#"'\x60]*:[^/\s@?#"'\x60]+@`),
	},
	{
		kind:    "anthropic_key",
		pattern: regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{12,}`),
	},
	{
		kind:    "openai_key",
		pattern: regexp.MustCompile(`\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}`),
	},
	{
		kind:    "stripe_key",
		pattern: regexp.MustCompile(`\b(?:(?:sk_live_|rk_live_)[A-Za-z0-9_]{12,}|whsec_(?:[A-Za-z0-9_+/-]{12,}=*|[A-Za-z0-9_+/-]{10,11}={1,2}))`),
	},
	{
		kind:    "github_token",
		pattern: regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}`),
	},
	{
		kind:    "gitlab_token",
		pattern: regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{16,}`),
	},
	{
		kind:    "slack_token",
		pattern: regexp.MustCompile(`\b(?:xox[bpeaors]|xapp)-[A-Za-z0-9-]{10,}`),
	},
	{
		kind:    "aws_access_key",
		pattern: regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`),
	},
	{
		kind:    "google_api_key",
		pattern: regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}`),
	},
	{
		kind:    "telegram_bot_token",
		pattern: regexp.MustCompile(`\b\d{8,10}:[A-Za-z0-9_-]{35}`),
	},
	{
		kind:    "jwt",
		pattern: regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`),
	},
	{
		kind:    "bearer_token",
		pattern: regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*`),
	},
	{
		kind:    "basic_auth",
		pattern: regexp.MustCompile(`(?i)\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}`),
	},
	{
		kind:    "inline_secret_assignment",
		pattern: regexp.MustCompile(`(?i)["']?(?:(?:[A-Za-z0-9_-]*?[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bot[_-]?token|session[_-]?token|client[_-]?secret|app[_-]?secret|webhook[_-]?secret|signing[_-]?secret|private[_-]?key|secret[_-]?key|secret[_-]?access[_-]?key|password|passwd)|pgpassword)["']?\s*[:=]\s*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|` + "`[^`\\r\\n]{8,}`" + `|` + bracketedSecretValuePattern + `|[^\s"'\x60,;]{8,})`),
	},
}

// RedactionResult reports the sanitized text and the counts and categories of
// secret patterns replaced.
type RedactionResult struct {
	Text  string
	Count int
	Kinds []string
}

// RedactSecrets scans input for credential patterns and replaces every match
// with a deterministic [REDACTED:<kind>] placeholder. It repeats passes up to a
// bounded fixed point so redacting one secret cannot leave an adjacent secret
// exposed behind a newly formed boundary.
func RedactSecrets(input string) RedactionResult {
	current := input
	total := 0
	var kindSet map[string]bool
	maxPasses := len(combinedSecretDetectors) + 1
	for range maxPasses {
		passMatches := 0
		for _, detector := range combinedSecretDetectors {
			next, count := applySecretDetector(current, detector)
			if count == 0 {
				continue
			}
			passMatches += count
			total += count
			if kindSet == nil {
				kindSet = make(map[string]bool, 4)
			}
			kindSet[detector.kind] = true
			current = next
		}
		if passMatches == 0 {
			break
		}
	}
	if total == 0 {
		return RedactionResult{Text: current, Kinds: []string{}}
	}
	kinds := make([]string, 0, len(kindSet))
	for kind := range kindSet {
		kinds = append(kinds, kind)
	}
	slices.Sort(kinds)
	return RedactionResult{
		Text:  current,
		Count: total,
		Kinds: kinds,
	}
}
