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
	"strings"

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
	fmt.Fprintf(&b, "max_budget_usd: %.2f\n", norm.MaxBudgetUSD)
	fmt.Fprintf(&b, "move_to_processed: %t\n", norm.MoveToProcessed)
	b.WriteString("---\n\n")
	b.WriteString(body)
	b.WriteString("\n")
	return []byte(b.String())
}

// ParseDropRules parses YAML frontmatter and Markdown instructions from
// Inbox/_RULES.md. Missing frontmatter keeps Enabled=false fail-closed.
func ParseDropRules(raw []byte) (DropRules, error) {
	if len(raw) > maxDropRulesFileBytes {
		return DefaultDropRules(), errors.New("_RULES.md exceeds maximum allowed size")
	}
	defaults := DefaultDropRules()
	text := strings.ReplaceAll(string(raw), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		defaults.Instructions = strings.TrimSpace(text)
		return defaults.Normalize(), nil
	}
	rest := text[len("---\n"):]
	endIdx := strings.Index(rest, "\n---\n")
	var frontmatter, body string
	if endIdx >= 0 {
		frontmatter = rest[:endIdx]
		body = rest[endIdx+len("\n---\n"):]
	} else if strings.HasSuffix(rest, "\n---") {
		frontmatter = strings.TrimSuffix(rest, "\n---")
	} else {
		return defaults, errors.New("unterminated YAML frontmatter in _RULES.md")
	}

	parsed := defaults
	dec := yaml.NewDecoder(strings.NewReader(frontmatter))
	dec.KnownFields(true)
	if err := dec.Decode(&parsed); err != nil && !errors.Is(err, io.EOF) {
		return defaults, fmt.Errorf("parse _RULES.md frontmatter: %w", err)
	}
	parsed.Instructions = strings.TrimSpace(body)
	return parsed.Normalize(), nil
}

// EnsureDropInboxScaffold creates Inbox/, Inbox/_processed/, Outbox/, and
// Inbox/_RULES.md (without overwriting an existing _RULES.md) inside
// workspaceDir using os.Root confinement so symlinks cannot escape.
func EnsureDropInboxScaffold(workspaceDir string, initialRules DropRules) (rulesPath string, err error) {
	cleanDir := filepath.Clean(strings.TrimSpace(workspaceDir))
	if err := validateDropWorkspaceDir(cleanDir); err != nil {
		return "", err
	}
	if err := os.MkdirAll(cleanDir, 0o700); err != nil {
		return "", fmt.Errorf("create assistant workspace dir: %w", err)
	}
	wsRoot, err := openStateRoot(cleanDir)
	if err != nil {
		return "", fmt.Errorf("open workspace os.Root: %w", err)
	}
	defer wsRoot.Close()

	for _, sub := range []string{DropInboxDirName, DropOutboxDirName} {
		if err := ensureRootSubdir(wsRoot, sub); err != nil {
			return "", err
		}
	}
	inboxRoot, err := openDropInboxRoot(wsRoot)
	if err != nil {
		return "", fmt.Errorf("open Inbox os.Root: %w", err)
	}
	defer inboxRoot.Close()

	if err := ensureRootSubdir(inboxRoot, DropProcessedDirName); err != nil {
		return "", err
	}

	if info, statErr := inboxRoot.Lstat(DropRulesFileName); statErr != nil {
		if !errors.Is(statErr, fs.ErrNotExist) {
			return "", fmt.Errorf("stat %s: %w", DropRulesFileName, statErr)
		}
		content := RenderDropRulesMarkdown(initialRules)
		if len(content) > maxDropRulesFileBytes {
			return "", errors.New("_RULES.md exceeds maximum allowed size")
		}
		f, createErr := inboxRoot.OpenFile(DropRulesFileName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if createErr != nil && !errors.Is(createErr, fs.ErrExist) {
			return "", fmt.Errorf("create %s: %w", DropRulesFileName, createErr)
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
	} else if info.Mode()&fs.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "", fmt.Errorf("%w: %s must be a regular file", ErrUnsafeWorkspacePath, DropRulesFileName)
	}

	return filepath.Join(cleanDir, DropInboxDirName, DropRulesFileName), nil
}

// ReadDropRulesFromWorkspace reads and parses Inbox/_RULES.md via os.Root.
// Symlinks or non-regular files fail closed with ErrUnsafeWorkspacePath.
func ReadDropRulesFromWorkspace(workspaceDir string) (DropRules, bool, error) {
	inboxRoot, err := openDropInbox(workspaceDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return DefaultDropRules(), false, nil
		}
		return DefaultDropRules(), false, err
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

func readDropRules(inboxRoot *os.Root) (DropRules, bool, error) {
	info, err := inboxRoot.Lstat(DropRulesFileName)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return DefaultDropRules(), false, nil
		}
		return DefaultDropRules(), false, err
	}
	if info.Mode()&fs.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return DefaultDropRules(), false, fmt.Errorf("%w: _RULES.md must be a regular file", ErrUnsafeWorkspacePath)
	}
	if info.Size() > maxDropRulesFileBytes {
		return DefaultDropRules(), true, errors.New("_RULES.md exceeds maximum allowed size")
	}

	f, err := inboxRoot.Open(DropRulesFileName)
	if err != nil {
		return DefaultDropRules(), true, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil {
		return DefaultDropRules(), true, err
	}
	if !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		return DefaultDropRules(), true, ErrUnsafeWorkspacePath
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxDropRulesFileBytes+1))
	if err != nil {
		return DefaultDropRules(), true, err
	}
	rules, err := ParseDropRules(raw)
	return rules, true, err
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
	current, _, err := readDropRules(inboxRoot)
	if err != nil {
		return DefaultDropRules(), "", err
	}
	current.Enabled = enabled
	rendered := RenderDropRulesMarkdown(current)

	if len(rendered) > maxDropRulesFileBytes {
		return DefaultDropRules(), "", errors.New("_RULES.md exceeds maximum allowed size")
	}

	info, err := inboxRoot.Lstat(DropRulesFileName)
	if err != nil {
		return DefaultDropRules(), "", err
	}
	if !info.Mode().IsRegular() {
		return DefaultDropRules(), "", fmt.Errorf("%w: _RULES.md must be a regular file", ErrUnsafeWorkspacePath)
	}
	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return DefaultDropRules(), "", fmt.Errorf("generate temp rules suffix: %w", err)
	}
	tmpName := ".rules." + hex.EncodeToString(rnd[:]) + ".tmp"
	f, err := inboxRoot.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return DefaultDropRules(), "", err
	}
	_, wErr := bytes.NewReader(rendered).WriteTo(f)
	cErr := f.Close()
	if wErr != nil {
		_ = inboxRoot.Remove(tmpName)
		return DefaultDropRules(), "", wErr
	}
	if cErr != nil {
		_ = inboxRoot.Remove(tmpName)
		return DefaultDropRules(), "", cErr
	}
	if err := inboxRoot.Rename(tmpName, DropRulesFileName); err != nil {
		_ = inboxRoot.Remove(tmpName)
		return DefaultDropRules(), "", err
	}
	return current.Normalize(), rulesPath, nil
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
