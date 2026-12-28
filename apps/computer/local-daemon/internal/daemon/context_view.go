package daemon

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// skillPackageClient fetches Skill packages from TeamHub. A package is at most
// 32 MiB, so the timeout leaves room for a slow link.
var skillPackageClient = &http.Client{Timeout: 2 * time.Minute}

// ensureContextView brings the command's Context to the View the reference
// names, fetching what the workspace lacks from the current connection.
// A Daemon without a View store runs Operations where its resolver places
// them, so it has no View to bring current.
func (d *Daemon) ensureContextView(ctx context.Context, command protocol.Command, encoded json.RawMessage) error {
	if d.contextViews == nil {
		return nil
	}
	// The content URL is valid only for the connection that sent it, so a
	// fetch ends with that connection or a drain.
	if dispatch := d.dispatcher.Load(); dispatch != nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithCancel(ctx)
		defer cancel()
		defer context.AfterFunc(dispatch.ctx, cancel)()
	}
	var ref lingercontext.ViewRef
	if err := json.Unmarshal(encoded, &ref); err != nil {
		return lingercontext.ErrContextConflict
	}
	contentURL := ""
	if current := d.contentURL.Load(); current != nil {
		contentURL = *current
	}
	startedAt := time.Now()
	req := lingercontext.ViewRequest{
		TenantID: command.TenantID, RunnerID: command.RunnerID, AgentID: command.AgentID,
		WorkspaceGrantID: command.WorkspaceGrantID, ExecutionContextKey: command.ExecutionContextKey,
		RuntimeInstanceID: command.RuntimeInstanceID, ViewDigest: ref.ViewDigest,
	}
	source := lingercontext.ContentSource{
		ContentURL:        contentURL,
		FetchSkillPackage: d.skillPackageFetcher(command.TenantID, command.AgentID),
	}
	_, err := d.contextViews.Ensure(ctx, req, source)
	if lingercontext.IsLegacyUnownedInstanceConflict(err) {
		if owner, ok := d.legacyContextViewOwnerFor(command); ok {
			adopted, adoptErr := d.contextViews.AdoptLegacyInstanceViews(ctx, owner)
			if adoptErr != nil {
				slog.Warn("runner.context_view.legacy_instance_adopt_failed",
					"command_id", command.CommandID, "agent_id", command.AgentID, "error", adoptErr.Error())
				err = adoptErr
			} else {
				if adopted > 0 {
					slog.Info("runner.context_view.legacy_instance_adopted",
						"command_id", command.CommandID, "agent_id", command.AgentID, "adopted_count", adopted)
				}
				_, err = d.contextViews.Ensure(ctx, req, source)
			}
		}
	}
	attributes := []any{"command_id", command.CommandID, "agent_id", command.AgentID,
		"view_digest", ref.ViewDigest, "duration_ms", time.Since(startedAt).Milliseconds(), "ok", err == nil}
	if err != nil {
		attributes = append(attributes, "error", err.Error())
	}
	slog.Info("runner.context_view.ensured", attributes...)
	return err
}

func (d *Daemon) legacyContextViewOwnerFor(command protocol.Command) (lingercontext.LegacyInstanceOwner, bool) {
	runnerID := strings.TrimSpace(d.computerID)
	if runnerID == "" || strings.TrimSpace(command.RunnerID) != runnerID {
		return lingercontext.LegacyInstanceOwner{}, false
	}
	commandTenant := strings.TrimSpace(command.TenantID)
	if commandTenant == "" {
		return lingercontext.LegacyInstanceOwner{}, false
	}
	for _, owner := range d.owners {
		if strings.TrimSpace(owner.TenantID) == commandTenant {
			return lingercontext.LegacyInstanceOwner{
				RunnerID:  runnerID,
				TenantIDs: []string{commandTenant},
			}, true
		}
	}
	return lingercontext.LegacyInstanceOwner{}, false
}

// contextViewFailure reports why an Operation could not get its View. Only a
// fetch that a later attempt may pass is retryable.
func contextViewFailure(err error) map[string]any {
	code := "CONTEXT_VIEW_FAILED"
	if errors.Is(err, lingercontext.ErrProjectionRecoveryRequired) {
		code = "CONTEXT_RECOVERY_REQUIRED"
	} else if errors.Is(err, lingercontext.ErrSkillPackageUnavailable) {
		code = "SKILL_PACKAGE_UNAVAILABLE"
	}
	reason := preAdmissionFailureReason(err, "ensure_failed")
	return map[string]any{
		"code":      code,
		"message":   boundOperationFailureMessage(preAdmissionPublicMessage(code, "context_view", reason), code),
		"retryable": errors.Is(err, lingercontext.ErrInputDownloadUnavailable) || errors.Is(err, lingercontext.ErrContextStorageBusy),
	}
}

func (d *Daemon) finishContextViewFailure(ctx context.Context, stream transport.Stream, command protocol.Command, cause error) error {
	payload := contextViewFailure(cause)
	code, _ := payload["code"].(string)
	message, _ := payload["message"].(string)
	reason := preAdmissionFailureReason(cause, "ensure_failed")
	slog.Warn("runner.operation.pre_admission_failed",
		"operation_id", command.OperationID,
		"command_id", command.CommandID,
		"agent_id", command.AgentID,
		"runtime_type", command.RuntimeType,
		"stage", "context_view",
		"code", code,
		"reason", reason,
		"error", message,
	)
	if retryable, _ := payload["retryable"].(bool); !retryable {
		d.attachPreAdmissionFailure(payload, command.RuntimeType, "context_view", code, reason)
	}
	event := withOperationIdentity(protocol.Event{
		Type: protocol.EventOperationFailed, Stage: "operation_admission", SentAt: time.Now().UTC(),
		Payload: mustJSON(payload),
	}, command)
	persisted, err := d.ledger.Complete(ctx, operationIdentity(command), event)
	if err != nil {
		return err
	}
	return stream.Send(ctx, downgradeUnsupportedFailurePayload(persisted, d.failurePayloadFeatures()))
}

var supportedWireRuntimeTypes = map[string]struct{}{
	"codex":       {},
	"claude":      {},
	"pi":          {},
	"antigravity": {},
	"gemini":      {},
	"cursor":      {},
	"opencode":    {},
	"hermes":      {},
	"dsh":         {},
	"acp":         {},
}

func isSupportedWireRuntimeType(runtimeType string) bool {
	_, ok := supportedWireRuntimeTypes[runtimeType]
	return ok
}

func (d *Daemon) reportedRuntimeVersion(runtimeType string) string {
	if d == nil || runtimeType == "" {
		return ""
	}
	d.inventoryMu.RLock()
	raw := append(json.RawMessage(nil), d.runtimeDiagnostics...)
	d.inventoryMu.RUnlock()
	if len(raw) == 0 {
		return ""
	}
	var diagnostics []struct {
		Type    string `json:"type"`
		Version string `json:"version"`
	}
	if json.Unmarshal(raw, &diagnostics) != nil {
		return ""
	}
	for _, diagnostic := range diagnostics {
		if diagnostic.Type == runtimeType {
			return diagnostic.Version
		}
	}
	return ""
}

// attachPreAdmissionFailure populates payload["failure"] with a canonical,
// schema-valid, whitelist-only RuntimeExecutionFailure for a non-retryable
// operation.failed emitted before operation.accepted. Delivery and replay paths
// downgrade unsupported fields (such as failure.detail) per connection features.
func (d *Daemon) attachPreAdmissionFailure(payload map[string]any, runtimeType, stage, code, reason string) {
	if failure, ok := d.preAdmissionFailure(runtimeType, stage, code, reason); ok {
		payload["failure"] = failure
	}
}

func (d *Daemon) preAdmissionFailure(runtimeType, stage, code, reason string) (provider.RuntimeExecutionFailure, bool) {
	if d == nil || !isSupportedWireRuntimeType(runtimeType) {
		return provider.RuntimeExecutionFailure{}, false
	}
	version := d.reportedRuntimeVersion(runtimeType)
	return provider.NewPreAdmissionExecutionFailure(runtimeType, version, stage, code, reason), true
}

func preAdmissionFailureReason(err error, fallback string) string {
	switch {
	case err == nil:
		return fallback
	case errors.Is(err, lingercontext.ErrProjectionRecoveryRequired):
		return "projection_recovery_required"
	case errors.Is(err, lingercontext.ErrSkillPackageUnavailable):
		return "skill_package_unavailable"
	case errors.Is(err, lingercontext.ErrContextConflict):
		return "context_conflict"
	case errors.Is(err, lingercontext.ErrContextStorageBusy):
		return "storage_busy"
	case errors.Is(err, lingercontext.ErrContextStorage):
		return "storage_failed"
	case errors.Is(err, lingercontext.ErrInputDownloadUnavailable):
		return "input_download_unavailable"
	case errors.Is(err, clicredential.ErrNotInstalled):
		return "cli_credential_not_installed"
	case errors.Is(err, clicredential.ErrRunTokenExchangeFailed):
		return "run_token_exchange_failed"
	case errors.Is(err, provider.ErrRuntimeExecutableChanged):
		return "runtime_executable_changed"
	case errors.Is(err, provider.ErrRuntimeExecutableUnavailable):
		return "runtime_executable_unavailable"
	case errors.Is(err, os.ErrPermission):
		return "permission_denied"
	case errors.Is(err, os.ErrNotExist):
		return "not_found"
	case errors.Is(err, context.DeadlineExceeded):
		return "deadline_exceeded"
	case errors.Is(err, context.Canceled):
		return "canceled"
	default:
		return fallback
	}
}

// contextHasActiveOperation reports whether an Operation of the Context runs
// or is prepared; its View must not change under it.
func (d *Daemon) contextHasActiveOperation(command protocol.Command) bool {
	_, busy := d.operationOccupancy(OperationIdentity{
		TenantID: command.TenantID, ExecutionContextKey: command.ExecutionContextKey, OperationID: command.OperationID,
	})
	return busy
}

// skillPackageFetcher downloads Skill packages with the Agent's TeamHub CLI
// credential, the one the Agent Service already pushed to this Computer.
func (d *Daemon) skillPackageFetcher(tenantID, agentID string) func(context.Context, string) (io.ReadCloser, error) {
	return func(ctx context.Context, manifestID string) (io.ReadCloser, error) {
		if d.cliCredentials == nil {
			return nil, fmt.Errorf("%w: TeamHub CLI credentials are unavailable", lingercontext.ErrSkillPackageUnavailable)
		}
		installation, err := d.cliCredentials.Lookup(tenantID, agentID)
		if errors.Is(err, clicredential.ErrNotInstalled) {
			return nil, fmt.Errorf("%w: %w", lingercontext.ErrInputDownloadUnavailable, err)
		}
		if err != nil {
			return nil, err
		}
		token, err := os.ReadFile(installation.CredentialPath)
		if err != nil {
			return nil, err
		}
		route := strings.TrimSuffix(installation.Profile.URL, "/") + "/api/agent/v1/skills/packages/" + manifestID
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, route, nil)
		if err != nil {
			return nil, err
		}
		request.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(token)))
		response, err := skillPackageClient.Do(request)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, lingercontext.ErrInputDownloadUnavailable
		}
		if response.StatusCode == http.StatusOK {
			return skillPackageArchive(route, response)
		}
		_ = response.Body.Close()
		if response.StatusCode == http.StatusForbidden || response.StatusCode == http.StatusNotFound {
			return nil, fmt.Errorf("%w (HTTP %d)", lingercontext.ErrSkillPackageUnavailable, response.StatusCode)
		}
		return nil, fmt.Errorf("%w (HTTP %d)", lingercontext.ErrInputDownloadUnavailable, response.StatusCode)
	}
}

// skillPackageArchive returns the body of a TeamHub Skill package response.
// Any other 200, such as a Web host's SPA page for a URL that does not reach
// TeamHub, names the route and what it returned instead of a ZIP error.
func skillPackageArchive(route string, response *http.Response) (io.ReadCloser, error) {
	contentType := response.Header.Get("Content-Type")
	mediaType, _, _ := mime.ParseMediaType(contentType)
	body := bufio.NewReader(response.Body)
	magic, _ := body.Peek(4)
	if mediaType == "application/zip" && bytes.Equal(magic, []byte("PK\x03\x04")) {
		return struct {
			io.Reader
			io.Closer
		}{body, response.Body}, nil
	}
	_ = response.Body.Close()
	if contentType == "" {
		contentType = "no Content-Type"
	} else {
		contentType = truncateWireText(strings.TrimSpace(contentType), maxSkillArchiveContentTypeRunes)
	}
	return nil, fmt.Errorf("Skill package download GET %s returned HTTP 200 %s, not a ZIP archive; the TeamHub CLI URL may not reach the Agent API", route, contentType)
}

const maxSkillArchiveContentTypeRunes = 200

func operationAcceptedEvent(command protocol.Command) protocol.Event {
	return withOperationIdentity(protocol.Event{
		Type: protocol.EventOperationAccepted, ProtocolVersion: command.ProtocolVersion,
		SentAt: time.Now().UTC(), Payload: mustJSON(map[string]any{
			"runner_pid": os.Getpid(), "operation_kind": command.OperationKind,
		}),
	}, command)
}
