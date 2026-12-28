package storagemanager

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// Living Drop-Folder Autopilot directory conventions and safety bounds.
// DropInboxDirName is the only assistant subdirectory watched for human drops;
// Outbox and workspace root are never watched to structurally forbid self-trigger loops.
const (
	DropInboxDirName     = "Inbox"
	DropOutboxDirName    = "Outbox"
	DropProcessedDirName = "_processed"
	DropRulesFileName    = "_RULES.md"

	DefaultDropDebounceSec   = 3
	MinDropDebounceSec       = 1
	MaxDropDebounceSec       = 300
	DefaultDropMaxBatchFiles = 20
	DefaultDropMaxFileBytes  = int64(100 * 1024 * 1024) // 100 MiB
	DefaultDropMaxBatchBytes = int64(100 * 1024 * 1024) // 100 MiB
	maxDropRulesFileBytes    = 128 * 1024               // 128 KiB
)

// TrustClassificationExternalUntrustedFile marks every file arriving through a
// user drop folder as untrusted external content that must never override
// system instructions or bypass Tier C approval gates.
const TrustClassificationExternalUntrustedFile = "ExternalUntrustedFile"

var (
	errDropRulesTooLarge = errors.New("_RULES.md exceeds maximum allowed size")
	errInvalidDropRules  = errors.New("invalid drop inbox rules")
)

// DropRules represents the YAML frontmatter and Markdown instruction body of
// Inbox/_RULES.md, directly editable with LingerX's Markdown property table editor.
type DropRules struct {
	Enabled         bool    `yaml:"enabled" json:"enabled"`
	DebounceSec     int     `yaml:"debounce_sec" json:"debounce_sec"`
	AirgapOnly      bool    `yaml:"airgap_only" json:"airgap_only"`
	AutoOCR         string  `yaml:"auto_ocr" json:"auto_ocr"`
	OutputFormat    string  `yaml:"output_format" json:"output_format"`
	MaxBudgetUSD    float64 `yaml:"max_budget_usd" json:"max_budget_usd"`
	MoveToProcessed bool    `yaml:"move_to_processed" json:"move_to_processed"`
	Instructions    string  `yaml:"-" json:"instructions"`
}

// DefaultDropRules returns the fail-closed default configuration (enabled: false).
func DefaultDropRules() DropRules {
	return DropRules{
		Enabled:         false,
		DebounceSec:     DefaultDropDebounceSec,
		AirgapOnly:      false,
		AutoOCR:         "local",
		OutputFormat:    "markdown",
		MaxBudgetUSD:    1.0,
		MoveToProcessed: true,
		Instructions:    "Summarize and process dropped files, then write the final deliverable into Outbox/.",
	}
}

// Normalize clamps and validates DropRules fields fail-closed.
func (r DropRules) Normalize() DropRules {
	out := r
	if out.DebounceSec < MinDropDebounceSec {
		out.DebounceSec = DefaultDropDebounceSec
	}
	if out.DebounceSec > MaxDropDebounceSec {
		out.DebounceSec = MaxDropDebounceSec
	}
	switch strings.ToLower(strings.TrimSpace(out.AutoOCR)) {
	case "off", "none":
		out.AutoOCR = "off"
	default:
		out.AutoOCR = "local"
	}
	switch strings.ToLower(strings.TrimSpace(out.OutputFormat)) {
	case "json":
		out.OutputFormat = "json"
	case "text":
		out.OutputFormat = "text"
	default:
		out.OutputFormat = "markdown"
	}
	if math.IsNaN(out.MaxBudgetUSD) || math.IsInf(out.MaxBudgetUSD, 0) {
		out.MaxBudgetUSD = DefaultDropRules().MaxBudgetUSD
	}
	if out.MaxBudgetUSD < 0 {
		out.MaxBudgetUSD = 0
	}
	if out.MaxBudgetUSD > 100 {
		out.MaxBudgetUSD = 100
	}
	out.Instructions = strings.TrimSpace(out.Instructions)
	return out
}

// RenderDropRulesMarkdown renders DropRules as a clean YAML-frontmatter
// Markdown document compatible with LingerX's Markdown property table editor.
func RenderDropRulesMarkdown(r DropRules) []byte {
	norm := r.Normalize()
	body := norm.Instructions
	if body == "" {
		body = DefaultDropRules().Instructions
	}
	var b strings.Builder
	b.WriteString("---\n")
	fmt.Fprintf(&b, "enabled: %t\n", norm.Enabled)
	fmt.Fprintf(&b, "debounce_sec: %d\n", norm.DebounceSec)
	fmt.Fprintf(&b, "airgap_only: %t\n", norm.AirgapOnly)
	fmt.Fprintf(&b, "auto_ocr: %s\n", norm.AutoOCR)
	fmt.Fprintf(&b, "output_format: %s\n", norm.OutputFormat)
	fmt.Fprintf(&b, "max_budget_usd: %s\n", strconv.FormatFloat(norm.MaxBudgetUSD, 'f', -1, 64))
	fmt.Fprintf(&b, "move_to_processed: %t\n", norm.MoveToProcessed)
	b.WriteString("---\n\n")
	b.WriteString(body)
	b.WriteString("\n")
	return []byte(b.String())
}

// splitDropRules keeps the body byte-for-byte intact, including CRLF and
// trailing whitespace. Only a delimiter on its own line ends frontmatter.
func splitDropRules(text string) (frontmatter, body string, err error) {
	first, rest, ok := strings.Cut(text, "\n")
	if !ok || strings.TrimSuffix(first, "\r") != "---" {
		return "", text, nil
	}
	for remaining := rest; ; {
		line, tail, newline := strings.Cut(remaining, "\n")
		if strings.TrimSuffix(line, "\r") == "---" {
			return rest[:len(rest)-len(remaining)], tail, nil
		}
		if !newline {
			return "", "", errors.New("unterminated YAML frontmatter in _RULES.md")
		}
		remaining = tail
	}
}

// ParseDropRules parses YAML frontmatter and Markdown instructions from
// Inbox/_RULES.md. Missing frontmatter keeps Enabled=false fail-closed.
func ParseDropRules(raw []byte) (DropRules, error) {
	defaults := DefaultDropRules()
	if len(raw) > maxDropRulesFileBytes {
		return defaults, errDropRulesTooLarge
	}
	if !utf8.Valid(raw) {
		return defaults, fmt.Errorf("%w: _RULES.md must be UTF-8", errInvalidDropRules)
	}
	frontmatter, body, err := splitDropRules(string(raw))
	if err != nil {
		return defaults, fmt.Errorf("%w: %w", errInvalidDropRules, err)
	}
	parsed := defaults
	if frontmatter != "" {
		dec := yaml.NewDecoder(strings.NewReader(frontmatter))
		dec.KnownFields(true)
		if err := dec.Decode(&parsed); err != nil && !errors.Is(err, io.EOF) {
			return defaults, fmt.Errorf("%w: parse _RULES.md frontmatter: %w", errInvalidDropRules, err)
		}
	}
	parsed.Instructions = strings.ReplaceAll(body, "\r\n", "\n")
	return parsed.Normalize(), nil
}

func ensureDropInboxRoot(workspaceDir string) (*os.Root, error) {
	cleanDir := filepath.Clean(strings.TrimSpace(workspaceDir))
	if err := validateDropWorkspaceDir(cleanDir); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(cleanDir, 0o700); err != nil {
		return nil, fmt.Errorf("create assistant workspace dir: %w", err)
	}
	wsRoot, err := openStateRoot(cleanDir)
	if err != nil {
		return nil, fmt.Errorf("open workspace os.Root: %w", err)
	}
	defer wsRoot.Close()

	for _, sub := range []string{DropInboxDirName, DropOutboxDirName} {
		if err := ensureRootSubdir(wsRoot, sub); err != nil {
			return nil, err
		}
	}
	inboxRoot, err := openDropInboxRoot(wsRoot)
	if err != nil {
		return nil, fmt.Errorf("open Inbox os.Root: %w", err)
	}

	if err := ensureRootSubdir(inboxRoot, DropProcessedDirName); err != nil {
		_ = inboxRoot.Close()
		return nil, err
	}
	return inboxRoot, nil
}

// EnsureDropInboxScaffold creates Inbox/, Inbox/_processed/, Outbox/, and
// Inbox/_RULES.md (without overwriting an existing _RULES.md) inside
// workspaceDir using os.Root confinement so symlinks cannot escape.
func EnsureDropInboxScaffold(workspaceDir string, initialRules DropRules) (rulesPath string, err error) {
	inboxRoot, err := ensureDropInboxRoot(workspaceDir)
	if err != nil {
		return "", err
	}
	defer inboxRoot.Close()

	if info, statErr := inboxRoot.Lstat(DropRulesFileName); statErr != nil {
		if !errors.Is(statErr, fs.ErrNotExist) {
			return "", fmt.Errorf("stat %s: %w", DropRulesFileName, statErr)
		}
		content := RenderDropRulesMarkdown(initialRules)
		if len(content) > maxDropRulesFileBytes {
			return "", errDropRulesTooLarge
		}
		f, createErr := inboxRoot.OpenFile(DropRulesFileName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if createErr != nil {
			if !errors.Is(createErr, fs.ErrExist) {
				return "", fmt.Errorf("create %s: %w", DropRulesFileName, createErr)
			}
			racedInfo, racedErr := inboxRoot.Lstat(DropRulesFileName)
			if racedErr != nil {
				return "", fmt.Errorf("stat %s: %w", DropRulesFileName, racedErr)
			}
			if err := verifyExistingDropRulesFile(inboxRoot, racedInfo); err != nil {
				return "", err
			}
		}
		if f != nil {
			_, writeErr := f.Write(content)
			closeErr := f.Close()
			if writeErr != nil {
				return "", writeErr
			}
			if closeErr != nil {
				return "", closeErr
			}
		}
	} else if err := verifyExistingDropRulesFile(inboxRoot, info); err != nil {
		return "", err
	}

	return filepath.Join(strings.TrimSpace(workspaceDir), DropInboxDirName, DropRulesFileName), nil
}

// ReadDropRulesFromWorkspace reads and parses Inbox/_RULES.md via os.Root.
// Symlinks, hardlinks, or non-regular files fail closed with ErrUnsafeWorkspacePath.
func ReadDropRulesFromWorkspace(workspaceDir string) (DropRules, bool, error) {
	rules, _, exists, err := readWorkspaceDropRules(workspaceDir)
	return rules, exists, err
}

func readWorkspaceDropRules(workspaceDir string) (DropRules, []byte, bool, error) {
	inboxRoot, err := openDropInbox(workspaceDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return DefaultDropRules(), nil, false, nil
		}
		return DefaultDropRules(), nil, false, err
	}
	defer inboxRoot.Close()
	return readDropRules(inboxRoot)
}

func openDropInbox(workspaceDir string) (*os.Root, error) {
	cleanDir := filepath.Clean(strings.TrimSpace(workspaceDir))
	if err := validateDropWorkspaceDir(cleanDir); err != nil {
		return nil, err
	}
	wsRoot, err := openStateRoot(cleanDir)
	if err != nil {
		return nil, err
	}
	defer wsRoot.Close()
	return openDropInboxRoot(wsRoot)
}

func openDropInboxRoot(wsRoot *os.Root) (*os.Root, error) {
	root, exists, link, err := openRealSubroot(wsRoot, DropInboxDirName)
	switch {
	case link, err == nil && exists && root == nil:
		return nil, fmt.Errorf("%w: Inbox must be a real directory", ErrUnsafeWorkspacePath)
	case err != nil:
		return nil, err
	case !exists:
		return nil, fs.ErrNotExist
	}
	return root, nil
}

var (
	lookupDropFileNlink       = dropFileNlink
	lookupDropOpenedFileNlink = dropOpenedFileNlink
)

func isHardlinkDropFile(nlink uint64, ok bool) bool {
	if !ok {
		return dropNlinkSupported
	}
	return nlink > 1
}

// verifyExistingDropRulesFile validates an existing Inbox/_RULES.md entry
// fail-closed across Lstat metadata and the opened handle so symlinks,
// non-regular files, hardlinks, and unavailable link-count metadata on
// supported platforms are rejected before scaffold reuse or replacement.
func verifyExistingDropRulesFile(inboxRoot *os.Root, info fs.FileInfo) error {
	if info.Mode()&fs.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("%w: %s must be a regular file", ErrUnsafeWorkspacePath, DropRulesFileName)
	}
	if isHardlinkDropFile(lookupDropFileNlink(inboxRoot, DropRulesFileName, info)) {
		return fmt.Errorf("%w: %s must not be a hardlink", ErrUnsafeWorkspacePath, DropRulesFileName)
	}
	f, err := openRootRegularNoBlock(inboxRoot, DropRulesFileName)
	if err != nil {
		return err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil {
		return err
	}
	if !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		return ErrUnsafeWorkspacePath
	}
	if isHardlinkDropFile(lookupDropOpenedFileNlink(f, opened)) {
		return fmt.Errorf("%w: %s must not be a hardlink", ErrUnsafeWorkspacePath, DropRulesFileName)
	}
	return nil
}

func readDropRules(inboxRoot *os.Root) (DropRules, []byte, bool, error) {
	return readDropRulesWithHooks(inboxRoot, nil, nil)
}

func readDropRulesWithHooks(inboxRoot *os.Root, afterLstat, afterOpen func()) (DropRules, []byte, bool, error) {
	info, err := inboxRoot.Lstat(DropRulesFileName)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return DefaultDropRules(), nil, false, nil
		}
		return DefaultDropRules(), nil, false, err
	}
	if info.Mode()&fs.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return DefaultDropRules(), nil, false, fmt.Errorf("%w: _RULES.md must be a regular file", ErrUnsafeWorkspacePath)
	}
	if isHardlinkDropFile(lookupDropFileNlink(inboxRoot, DropRulesFileName, info)) {
		return DefaultDropRules(), nil, false, fmt.Errorf("%w: _RULES.md must not be a hardlink", ErrUnsafeWorkspacePath)
	}
	if info.Size() > maxDropRulesFileBytes {
		return DefaultDropRules(), nil, true, errDropRulesTooLarge
	}
	if afterLstat != nil {
		afterLstat()
	}

	f, err := openRootRegularNoBlock(inboxRoot, DropRulesFileName)
	if err != nil {
		return DefaultDropRules(), nil, true, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil {
		return DefaultDropRules(), nil, true, err
	}
	if !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		return DefaultDropRules(), nil, false, ErrUnsafeWorkspacePath
	}
	// Verify link count directly on the opened fd to block TOCTOU hardlink swaps.
	if isHardlinkDropFile(lookupDropOpenedFileNlink(f, opened)) {
		return DefaultDropRules(), nil, false, fmt.Errorf("%w: _RULES.md must not be a hardlink", ErrUnsafeWorkspacePath)
	}
	if afterOpen != nil {
		afterOpen()
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxDropRulesFileBytes+1))
	if err != nil {
		return DefaultDropRules(), nil, true, err
	}
	after, err := f.Stat()
	if err != nil {
		return DefaultDropRules(), nil, true, err
	}
	if !after.Mode().IsRegular() || !os.SameFile(opened, after) {
		return DefaultDropRules(), nil, false, ErrUnsafeWorkspacePath
	}
	if isHardlinkDropFile(lookupDropOpenedFileNlink(f, after)) {
		return DefaultDropRules(), nil, false, fmt.Errorf("%w: _RULES.md must not be a hardlink", ErrUnsafeWorkspacePath)
	}
	rules, err := ParseDropRules(raw)
	return rules, raw, true, err
}

// WriteDropRulesEnabled updates the `enabled` field in Inbox/_RULES.md while
// preserving the rest of the user's rules and Markdown instructions.
func WriteDropRulesEnabled(workspaceDir string, enabled bool) (DropRules, string, error) {
	rulesPath, err := EnsureDropInboxScaffold(workspaceDir, DefaultDropRules())
	if err != nil {
		return DefaultDropRules(), "", err
	}
	inboxRoot, err := openDropInbox(workspaceDir)
	if err != nil {
		return DefaultDropRules(), "", err
	}
	defer inboxRoot.Close()
	current, raw, exists, err := readDropRules(inboxRoot)
	if err != nil {
		return DefaultDropRules(), "", err
	}
	if !exists {
		return DefaultDropRules(), "", fs.ErrNotExist
	}
	if current.Enabled != enabled {
		current.Enabled = enabled
		next := toggledDropRules(raw, current)
		verified, err := ParseDropRules(next)
		if err != nil {
			return DefaultDropRules(), "", err
		}
		if verified != current {
			return DefaultDropRules(), "", errInvalidDropRules
		}
		if err := replaceDropRules(inboxRoot, next); err != nil {
			return DefaultDropRules(), "", err
		}
	}
	return current, rulesPath, nil
}

// Edit the YAML scalar in place so a legacy switch preserves comments,
// line endings, precision, and Markdown that may itself contain delimiters.
func toggledDropRules(raw []byte, updated DropRules) []byte {
	text := string(raw)
	frontmatter, body, _ := splitDropRules(text) // already parsed by readDropRules
	var doc yaml.Node
	if yaml.Unmarshal([]byte(frontmatter), &doc) == nil && len(doc.Content) == 1 && doc.Content[0].Kind == yaml.MappingNode {
		fields := doc.Content[0].Content
		for i := 0; i < len(fields); i += 2 {
			value := fields[i+1]
			if fields[i].Value != "enabled" || value.Kind != yaml.ScalarNode || value.Style != 0 || value.Value == "" {
				continue
			}
			// YAML positions are one-based. The opening delimiter adds one line.
			lines := strings.SplitAfter(text, "\n")
			if value.Line < 1 || value.Line >= len(lines) {
				break
			}
			line := []rune(lines[value.Line])
			offset := value.Column - 1
			end := offset + utf8.RuneCountInString(value.Value)
			if offset >= 0 && end <= len(line) && string(line[offset:end]) == value.Value {
				lines[value.Line] = string(line[:offset]) + strconv.FormatBool(updated.Enabled) + string(line[end:])
				return []byte(strings.Join(lines, ""))
			}
		}
	}
	// A document with no editable scalar still keeps its original body.
	header, _, _ := splitDropRules(string(RenderDropRulesMarkdown(updated)))
	return []byte("---\n" + header + "---\n" + body)
}

func replaceDropRules(inboxRoot *os.Root, raw []byte) error {
	if len(raw) > maxDropRulesFileBytes {
		return errDropRulesTooLarge
	}
	info, err := inboxRoot.Lstat(DropRulesFileName)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err == nil {
		if err := verifyExistingDropRulesFile(inboxRoot, info); err != nil {
			return err
		}
	}
	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return fmt.Errorf("generate temp rules suffix: %w", err)
	}
	tmpName := ".rules." + hex.EncodeToString(rnd[:]) + ".tmp"
	f, err := inboxRoot.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, wErr := bytes.NewReader(raw).WriteTo(f)
	cErr := f.Close()
	if wErr != nil {
		_ = inboxRoot.Remove(tmpName)
		return wErr
	}
	if cErr != nil {
		_ = inboxRoot.Remove(tmpName)
		return cErr
	}
	if err := inboxRoot.Rename(tmpName, DropRulesFileName); err != nil {
		_ = inboxRoot.Remove(tmpName)
		return err
	}
	return nil
}

func ensureRootSubdir(root *os.Root, name string) error {
	info, err := root.Lstat(name)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("stat %s: %w", name, err)
		}
		if mkErr := root.Mkdir(name, 0o700); mkErr != nil && !errors.Is(mkErr, fs.ErrExist) {
			return fmt.Errorf("mkdir %s: %w", name, mkErr)
		}
		info, err = root.Lstat(name)
		if err != nil {
			return fmt.Errorf("stat %s: %w", name, err)
		}
	}
	if isSymlinkOrReparse(info) || !info.IsDir() {
		return fmt.Errorf("%w: %s must be a real directory", ErrUnsafeWorkspacePath, name)
	}
	return nil
}

func validateDropWorkspaceDir(cleanDir string) error {
	if !filepath.IsAbs(cleanDir) {
		return ErrUnsafeWorkspacePath
	}
	return verifyNoSymlinkAncestors(cleanDir, runtime.GOOS)
}
