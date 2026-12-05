// Package lingercontext projects Room context, Skills and files into a Computer workspace and serves them to local runtimes.
package lingercontext

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
)

const maxCLIRunContextBytes = 16 * 1024

const (
	cliDirectory         = ".teamhub/cli"
	cliConfigFile        = ".teamhub/cli/config.json"
	cliRunFile           = ".teamhub/cli/run.json"
	cliTokenFile         = ".teamhub/cli/token" //nolint:gosec // G101: relative path to per-run token file, not a credential
	cliTokenRelativeFile = "token"
)

var cliScopeIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

// ErrRunTokenRequired indicates a scoped Run attempted to prepare TeamHub CLI
// configuration without a short-lived server-signed th_run_* Run Token.
// Workspace subprocesses must never receive the daemon-only th_agent_* path.
var ErrRunTokenRequired = errors.New("short-lived Run Token (th_run_*) is required for TeamHub CLI access")

// CLICredentialLookup finds the Agent-level TeamHub CLI metadata stored by the
// Daemon for an Agent. Workspace preparation uses only the Profile fields and
// never copies Installation.CredentialPath into `.teamhub/cli/config.json`.
type CLICredentialLookup interface {
	Lookup(tenantID, agentID string) (clicredential.Installation, error)
}

// CLIScope is the resource that a Run's TeamHub CLI calls act on.
type CLIScope struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

// ParsedCLIRunContext holds the validated fields extracted from `cli_run_context`.
// RunJSON never contains `scope`, `run_token`, or `run_token_expires_at`.
type ParsedCLIRunContext struct {
	RunJSON           json.RawMessage
	Scope             *CLIScope
	RunID             string
	RunToken          string
	RunTokenExpiresAt time.Time
}

// ParseCLIRunContextDetails extracts and validates the optional per-run
// `cli_run_context` object of a run.start payload. Secret `run_token` and
// `run_token_expires_at` fields are stripped from RunJSON so they never land
// in `.teamhub/cli/run.json`.
func ParseCLIRunContextDetails(payload json.RawMessage) (ParsedCLIRunContext, error) {
	var request struct {
		CLIRunContext json.RawMessage `json:"cli_run_context"`
	}
	if err := json.Unmarshal(payload, &request); err != nil {
		return ParsedCLIRunContext{}, fmt.Errorf("decode semantic Operation request: %w", err)
	}
	if request.CLIRunContext == nil {
		return ParsedCLIRunContext{RunJSON: json.RawMessage(`{}`)}, nil
	}
	if len(request.CLIRunContext) > maxCLIRunContextBytes {
		return ParsedCLIRunContext{}, errors.New("cli_run_context exceeds 16 KiB")
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(request.CLIRunContext, &object); err != nil || object == nil {
		return ParsedCLIRunContext{}, errors.New("cli_run_context must be a JSON object")
	}
	parsed := ParsedCLIRunContext{}
	if raw, ok := object["run_id"]; ok {
		var runID string
		if err := json.Unmarshal(raw, &runID); err != nil || !cliScopeIDPattern.MatchString(runID) {
			return ParsedCLIRunContext{}, errors.New("cli_run_context run_id is invalid")
		}
		parsed.RunID = runID
	}
	if raw, ok := object["run_token"]; ok {
		var token string
		if err := json.Unmarshal(raw, &token); err != nil || !clicredential.ValidateRunToken(token) {
			return ParsedCLIRunContext{}, errors.New("cli_run_context run_token is invalid")
		}
		parsed.RunToken = token
		delete(object, "run_token")
	}
	if raw, ok := object["run_token_expires_at"]; ok {
		var rawTime string
		if err := json.Unmarshal(raw, &rawTime); err != nil {
			return ParsedCLIRunContext{}, errors.New("cli_run_context run_token_expires_at is invalid")
		}
		expiresAt, err := time.Parse(time.RFC3339, strings.TrimSpace(rawTime))
		if err != nil {
			return ParsedCLIRunContext{}, errors.New("cli_run_context run_token_expires_at is invalid")
		}
		parsed.RunTokenExpiresAt = expiresAt.UTC()
		delete(object, "run_token_expires_at")
	}
	if raw, ok := object["scope"]; ok {
		var scope CLIScope
		if err := json.Unmarshal(raw, &scope); err != nil {
			return ParsedCLIRunContext{}, errors.New("cli_run_context scope is invalid")
		}
		switch scope.Kind {
		case "room", "task", "document", "look_around":
		default:
			return ParsedCLIRunContext{}, errors.New("cli_run_context scope kind is invalid")
		}
		if !cliScopeIDPattern.MatchString(scope.ID) {
			return ParsedCLIRunContext{}, errors.New("cli_run_context scope id is invalid")
		}
		parsed.Scope = &scope
		delete(object, "scope")
	}
	content, err := json.Marshal(object)
	if err != nil {
		return ParsedCLIRunContext{}, err
	}
	parsed.RunJSON = content
	return parsed, nil
}

// ParseCLIRunContext extracts the optional per-run `cli_run_context` object of
// a run.start payload. It returns the run.json content without the scope or
// token fields, and the scope when present. An absent field yields `{}` so a
// previous Run's values never leak forward.
func ParseCLIRunContext(payload json.RawMessage) (json.RawMessage, *CLIScope, error) {
	parsed, err := ParseCLIRunContextDetails(payload)
	if err != nil {
		return nil, nil, err
	}
	return parsed.RunJSON, parsed.Scope, nil
}

type cliConfigDocument struct {
	Version        int                   `json:"version"`
	DefaultProfile string                `json:"default_profile"`
	Profiles       map[string]cliProfile `json:"profiles"`
}

type cliProfile struct {
	URL       string   `json:"url"`
	TenantID  string   `json:"tenant_id"`
	AgentID   string   `json:"agent_id"`
	TokenFile string   `json:"token_file"`
	Scope     CLIScope `json:"scope"`
}

// PrepareRunCLI prepares a Context workspace's TeamHub CLI files for one
// run.start. It runs before any Provider starts or reuses a process.
//
// A Run with a scope requires a valid short-lived th_run_* token (carried in
// `cli_run_context.run_token`). It writes the token privately (`0600`) to
// `.teamhub/cli/token`, writes `config.json` with `token_file: "token"` (never
// pointing at the daemon-only th_agent_* path), and writes `run.json` without
// `scope` or `run_token`. A Run without a scope removes all CLI run files.
// Symbolic links in the workspace path are refused and never followed.
func PrepareRunCLI(workspace, tenantID, agentID string, credentials CLICredentialLookup, payload json.RawMessage) error {
	_, err := PrepareRunCLIWithToken(workspace, tenantID, agentID, credentials, payload, "", time.Time{})
	return err
}

// PrepareRunCLIWithToken behaves like PrepareRunCLI and allows the Daemon to
// supply a freshly minted th_run_* token (and expiry) obtained via bootstrap
// refresh when `cli_run_context.run_token` was omitted.
func PrepareRunCLIWithToken(
	workspace, tenantID, agentID string,
	credentials CLICredentialLookup,
	payload json.RawMessage,
	overrideRunToken string,
	overrideExpiresAt time.Time,
) (ParsedCLIRunContext, error) {
	parsed, err := ParseCLIRunContextDetails(payload)
	if err != nil {
		return ParsedCLIRunContext{}, err
	}
	if parsed.RunToken == "" && overrideRunToken != "" {
		if !clicredential.ValidateRunToken(overrideRunToken) {
			return ParsedCLIRunContext{}, errors.New("override run_token is invalid")
		}
		parsed.RunToken = overrideRunToken
		if !overrideExpiresAt.IsZero() {
			parsed.RunTokenExpiresAt = overrideExpiresAt.UTC()
		}
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return ParsedCLIRunContext{}, err
	}
	defer root.Close()
	if parsed.Scope == nil {
		if err := removeCLIRunFiles(root); err != nil {
			return ParsedCLIRunContext{}, err
		}
		return parsed, nil
	}
	if credentials == nil {
		return ParsedCLIRunContext{}, clicredential.ErrNotInstalled
	}
	installation, err := credentials.Lookup(tenantID, agentID)
	if err != nil {
		return ParsedCLIRunContext{}, err
	}
	if !clicredential.ValidateRunToken(parsed.RunToken) {
		return ParsedCLIRunContext{}, ErrRunTokenRequired
	}
	if err := writeCLIFile(root, cliTokenFile, []byte(parsed.RunToken+"\n")); err != nil {
		return ParsedCLIRunContext{}, fmt.Errorf("write TeamHub CLI run token: %w", err)
	}
	config, err := json.Marshal(cliConfigDocument{
		Version:        1,
		DefaultProfile: "runtime",
		Profiles: map[string]cliProfile{"runtime": {
			URL:       installation.Profile.URL,
			TenantID:  installation.Profile.TenantID,
			AgentID:   installation.Profile.AgentID,
			TokenFile: cliTokenRelativeFile,
			Scope:     *parsed.Scope,
		}},
	})
	if err != nil {
		return ParsedCLIRunContext{}, err
	}
	if err := writeCLIFile(root, cliConfigFile, append(config, '\n')); err != nil {
		return ParsedCLIRunContext{}, fmt.Errorf("write TeamHub CLI configuration: %w", err)
	}
	if err := writeCLIFile(root, cliRunFile, append(parsed.RunJSON, '\n')); err != nil {
		return ParsedCLIRunContext{}, fmt.Errorf("write TeamHub CLI run context: %w", err)
	}
	return parsed, nil
}

// UpdateRunCLIToken atomically replaces `.teamhub/cli/token` (`0600`) for an
// active Run during silent Run Token refresh without exposing the daemon-only
// bootstrap credential.
func UpdateRunCLIToken(workspace, runToken string) error {
	if !clicredential.ValidateRunToken(runToken) {
		return errors.New("refreshed run_token is invalid")
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := writeCLIFile(root, cliTokenFile, []byte(runToken+"\n")); err != nil {
		return fmt.Errorf("refresh TeamHub CLI run token: %w", err)
	}
	return nil
}

// cliDirectoryExists reports whether .teamhub/cli exists. A symbolic link or a
// non-directory on the path is an error, so writes never leave the workspace.
func cliDirectoryExists(root *os.Root) (bool, error) {
	for _, directory := range []string{".teamhub", cliDirectory} {
		info, err := root.Lstat(directory)
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return false, errors.New("TeamHub CLI configuration directory is invalid")
		}
	}
	return true, nil
}

func removeCLIRunFiles(root *os.Root) error {
	exists, err := cliDirectoryExists(root)
	if err != nil || !exists {
		return err
	}
	for _, name := range []string{cliConfigFile, cliRunFile, cliTokenFile} {
		if err := root.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}

// writeCLIFile atomically publishes an owner-only file under .teamhub/cli.
func writeCLIFile(root *os.Root, relative string, content []byte) error {
	exists, err := cliDirectoryExists(root)
	if err != nil {
		return err
	}
	if !exists {
		for _, directory := range []string{".teamhub", cliDirectory} {
			if err := root.Mkdir(directory, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
		}
	}
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		return err
	}
	temporary := cliDirectory + "/.publish-" + hex.EncodeToString(suffix[:])
	file, err := root.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = file.Write(bytes.TrimSpace(content))
	if err == nil {
		_, err = file.Write([]byte("\n"))
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = replaceProjectionFile(root, temporary, relative)
	}
	if err != nil {
		_ = root.Remove(temporary)
		return err
	}
	return syncDirectory(root, cliDirectory)
}
