// Package lingercontext projects Room context, Skills and files into a Computer workspace and serves them to local runtimes.
package lingercontext

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

const maxCLIRunContextBytes = 16 * 1024

const (
	cliDirectory      = ".teamhub/cli"
	cliConfigFile     = ".teamhub/cli/config.json"
	cliRunFile        = ".teamhub/cli/run.json"
	cliTokenFile      = ".teamhub/cli/token" //nolint:gosec // relative file path constant, not a credential
	cliTokenFileLocal = "token"
)

var cliScopeIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

// CLICredentialLookup finds the Agent-level TeamHub CLI credential that the
// Daemon stored for the Agent.
type CLICredentialLookup interface {
	Lookup(tenantID, agentID string) (clicredential.Installation, error)
}

// CLIRunTokenExchanger exchanges the Daemon-private bootstrap credential for a
// short-lived server-signed th_run_* Run Token.
type CLIRunTokenExchanger interface {
	ExchangeRunToken(ctx context.Context, req clicredential.RunTokenRequest) (clicredential.IssuedRunToken, error)
}

// PreparedRunCLI describes the isolated Run Token materialization prepared for
// an active Run so the Daemon can silently renew it while the Run stays active.
type PreparedRunCLI struct {
	Communication *runcommunication.Client `json:"-"`
	Workspace     string
	Request       clicredential.RunTokenRequest
	ExpiresAt     time.Time
}

// CanRenew reports whether PreparedRunCLI represents an active Run Token that
// can be renewed during long-running Operations.
func (p PreparedRunCLI) CanRenew() bool {
	return p.Workspace != "" && p.Request.RunID != "" && !p.ExpiresAt.IsZero()
}

// CLIScope is the resource that a Run's TeamHub CLI calls act on.
type CLIScope struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

// ParseCLIRunContext extracts the optional per-run `cli_run_context` object of
// a run.start payload. It returns the run.json content without the scope, and
// the scope when present. An absent field yields `{}` so a previous Run's
// values never leak forward.
func ParseCLIRunContext(payload json.RawMessage) (json.RawMessage, *CLIScope, error) {
	var request struct {
		CLIRunContext json.RawMessage `json:"cli_run_context"`
	}
	if err := json.Unmarshal(payload, &request); err != nil {
		return nil, nil, fmt.Errorf("decode semantic Operation request: %w", err)
	}
	if request.CLIRunContext == nil {
		return json.RawMessage(`{}`), nil, nil
	}
	if len(request.CLIRunContext) > maxCLIRunContextBytes {
		return nil, nil, errors.New("cli_run_context exceeds 16 KiB")
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(request.CLIRunContext, &object); err != nil || object == nil {
		return nil, nil, errors.New("cli_run_context must be a JSON object")
	}
	var scope *CLIScope
	if raw, ok := object["scope"]; ok {
		var parsed CLIScope
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return nil, nil, errors.New("cli_run_context scope is invalid")
		}
		switch parsed.Kind {
		case "room", "task", "document":
		default:
			return nil, nil, errors.New("cli_run_context scope kind is invalid")
		}
		if !cliScopeIDPattern.MatchString(parsed.ID) {
			return nil, nil, errors.New("cli_run_context scope id is invalid")
		}
		scope = &parsed
		delete(object, "scope")
	}
	content, err := json.Marshal(object)
	if err != nil {
		return nil, nil, err
	}
	return content, scope, nil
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
// A scoped Run (or a read_only_sweep Look Around Run) exchanges the Daemon's
// private th_agent_* bootstrap credential for a short-lived server-signed
// th_run_* token, writes ONLY the th_run_* token to .teamhub/cli/token (mode
// 0600), points config.json at that isolated relative token file, and writes
// run.json without the scope. A Run without a scope gets none of these files.
// Symbolic links in the workspace path are refused and never followed.
func PrepareRunCLI(workspace, tenantID, agentID string, credentials CLICredentialLookup, payload json.RawMessage) error {
	_, err := PrepareRunCLIWithContext(context.Background(), workspace, tenantID, agentID, credentials, payload)
	return err
}

// PrepareRunCLIWithContext prepares the isolated per-Run TeamHub CLI token and
// config files using ctx for the th_run_* exchange request and returns renewal
// metadata for long-running Operations.
func PrepareRunCLIWithContext(
	ctx context.Context,
	workspace, tenantID, agentID string,
	credentials CLICredentialLookup,
	payload json.RawMessage,
) (PreparedRunCLI, error) {
	runContent, scope, err := ParseCLIRunContext(payload)
	if err != nil {
		return PreparedRunCLI{}, err
	}
	meta := parseRunContextMetadata(payload, runContent)
	if scope == nil && meta.policyMode == "read_only_sweep" && meta.runID != "" {
		scope = &CLIScope{Kind: "look_around", ID: meta.runID}
		if string(runContent) == "{}" {
			if encoded, marshalErr := json.Marshal(map[string]string{"run_id": meta.runID}); marshalErr == nil {
				runContent = encoded
			}
		}
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return PreparedRunCLI{}, err
	}
	defer root.Close()
	_, _ = repairLegacyCLIDirectory(workspace, false)
	if scope == nil {
		return PreparedRunCLI{}, removeCLIRunFiles(root)
	}
	if credentials == nil {
		return PreparedRunCLI{}, clicredential.ErrNotInstalled
	}
	exchanger, ok := credentials.(CLIRunTokenExchanger)
	if !ok {
		return PreparedRunCLI{}, clicredential.ErrRunTokenExchangeFailed
	}
	effectiveRunID := meta.runID
	if effectiveRunID == "" {
		effectiveRunID = "run_" + scope.Kind + "_" + scope.ID
	}
	effectivePolicy := meta.policyMode
	if effectivePolicy == "" {
		effectivePolicy = "default"
	}
	if scope.Kind == "look_around" {
		effectivePolicy = "read_only_sweep"
	}
	tokenReq := clicredential.RunTokenRequest{
		TenantID:    tenantID,
		AgentID:     agentID,
		RunID:       effectiveRunID,
		ContextKind: scope.Kind,
		ContextID:   scope.ID,
		PolicyMode:  effectivePolicy,
	}
	issued, err := exchanger.ExchangeRunToken(ctx, tokenReq)
	if err != nil {
		return PreparedRunCLI{}, err
	}
	if !clicredential.ValidRunToken(issued.AccessToken) {
		return PreparedRunCLI{}, clicredential.ErrRunTokenExchangeFailed
	}
	effectiveScope := *scope
	if issued.ContextKind != "" && issued.ContextID != "" {
		effectiveScope = CLIScope{Kind: issued.ContextKind, ID: issued.ContextID}
	}
	config, err := json.Marshal(cliConfigDocument{
		Version:        1,
		DefaultProfile: "runtime",
		Profiles: map[string]cliProfile{"runtime": {
			URL:       issued.Profile.URL,
			TenantID:  issued.Profile.TenantID,
			AgentID:   issued.Profile.AgentID,
			TokenFile: cliTokenFileLocal,
			Scope:     effectiveScope,
		}},
	})
	if err != nil {
		return PreparedRunCLI{}, err
	}
	// Write the isolated Run Token first (mode 0600), then config.json pointing
	// strictly to the local relative "token" file (never the Daemon's private
	// bootstrap credential path), then run.json.
	if err := writeCLIFile(ctx, root, cliTokenFile, []byte(issued.AccessToken+"\n")); err != nil {
		return PreparedRunCLI{}, fmt.Errorf("write TeamHub CLI run token: %w", err)
	}
	if err := writeCLIFile(ctx, root, cliConfigFile, append(config, '\n')); err != nil {
		return PreparedRunCLI{}, fmt.Errorf("write TeamHub CLI configuration: %w", err)
	}
	if err := writeCLIFile(ctx, root, cliRunFile, append(runContent, '\n')); err != nil {
		return PreparedRunCLI{}, fmt.Errorf("write TeamHub CLI run context: %w", err)
	}
	return PreparedRunCLI{
		Communication: runcommunication.New(tokenReq, issued),
		Workspace:     workspace,
		Request:       tokenReq,
		ExpiresAt:     issued.ExpiresAt,
	}, nil
}

// RenewRunCLIToken atomically replaces the workspace's .teamhub/cli/token file
// with a freshly exchanged th_run_* token while a Run remains active.
func RenewRunCLIToken(ctx context.Context, prepared PreparedRunCLI, exchanger CLIRunTokenExchanger) (time.Time, error) {
	if !prepared.CanRenew() || exchanger == nil {
		return time.Time{}, nil
	}
	issued, err := exchanger.ExchangeRunToken(ctx, prepared.Request)
	if err != nil {
		return time.Time{}, err
	}
	if !clicredential.ValidRunToken(issued.AccessToken) {
		return time.Time{}, clicredential.ErrRunTokenExchangeFailed
	}
	root, err := os.OpenRoot(prepared.Workspace)
	if err != nil {
		return time.Time{}, err
	}
	defer root.Close()
	if err := writeCLIFile(ctx, root, cliTokenFile, []byte(issued.AccessToken+"\n")); err != nil {
		return time.Time{}, err
	}
	if prepared.Communication != nil {
		prepared.Communication.Renew(issued)
	}
	return issued.ExpiresAt, nil
}

type runContextMetadata struct {
	runID      string
	policyMode string
}

func parseRunContextMetadata(payload, runContent json.RawMessage) runContextMetadata {
	var parsed struct {
		RunContext struct {
			ExecutionRunRef string `json:"execution_run_ref"`
			PolicyMode      string `json:"policy_mode"`
		} `json:"run_context"`
	}
	_ = json.Unmarshal(payload, &parsed)
	var cliRun struct {
		RunID string `json:"run_id"`
	}
	_ = json.Unmarshal(runContent, &cliRun)
	runID := strings.TrimSpace(cliRun.RunID)
	if runID == "" {
		runID = strings.TrimSpace(parsed.RunContext.ExecutionRunRef)
	}
	return runContextMetadata{
		runID:      runID,
		policyMode: strings.TrimSpace(parsed.RunContext.PolicyMode),
	}
}

// PrepareCLIDirectory reserves the read-only sandbox root for a cold provider
// without issuing a token or changing any per-Run files.
func PrepareCLIDirectory(workspace string) error {
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer root.Close()
	_, err = checkCLIDirectory(root, true)
	return err
}

// checkCLIDirectory rejects links and non-directories at either component,
// including when another writer wins a concurrent mkdir.
func checkCLIDirectory(root *os.Root, create bool) (bool, error) {
	for _, directory := range []string{".teamhub", cliDirectory} {
		info, err := root.Lstat(directory)
		if errors.Is(err, fs.ErrNotExist) {
			if !create {
				return false, nil
			}
			if err := root.Mkdir(directory, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
				return false, err
			}
			info, err = root.Lstat(directory)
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
	exists, err := checkCLIDirectory(root, false)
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
func writeCLIFile(ctx context.Context, root *os.Root, relative string, content []byte) error {
	if _, err := checkCLIDirectory(root, true); err != nil {
		return err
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
		err = replaceProjectionFile(ctx, root, temporary, relative)
	}
	if err != nil {
		if cleanupErr := removeTemporaryCLIFile(root, temporary); cleanupErr != nil {
			slog.Warn("linger.context.cli_temp_cleanup_failed",
				"target", relative,
				"error", cleanupErr,
			)
			return errors.Join(err, fmt.Errorf("remove temporary TeamHub CLI file: %w", cleanupErr))
		}
		return err
	}
	return syncDirectory(root, cliDirectory)
}
