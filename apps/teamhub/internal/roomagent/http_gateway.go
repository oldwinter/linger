package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	agentapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

var opaqueIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)

// HTTPGateway adapts TeamHub's Agent management commands to AgentManagement's HTTP contract.
type HTTPGateway struct {
	client        *agentapi.ClientWithResponses
	browserClient *agentapi.ClientWithResponses
	toolClient    *agentapi.ClientWithResponses
	// localModelsClient waits out a local-models action acknowledgement.
	localModelsClient *agentapi.ClientWithResponses
	// localTtsSynthesizeClient covers Node Services' 60s local TTS synthesis budget.
	localTtsSynthesizeClient *agentapi.ClientWithResponses
	// modelSourceClient waits out a model-source switch.
	modelSourceClient *agentapi.ClientWithResponses
}

const agentManagementRequestTimeout = 15 * time.Second

// localBrowserConnectionRequestTimeout covers the Computer's one-minute
// browser verification at the Gateway.
const localBrowserConnectionRequestTimeout = 65 * time.Second

// localTtsSynthesizeRequestTimeout covers Node Services' 60-second local TTS
// cold-start load and synthesis budget at the Gateway.
const localTtsSynthesizeRequestTimeout = 65 * time.Second

// localComputerToolRequestTimeout covers the longest deadline a Computer tool
// call may name, two minutes, at the Gateway.
const localComputerToolRequestTimeout = 125 * time.Second

// NewHTTPGateway validates the service endpoint and creates an AgentManagement client.
func NewHTTPGateway(baseURL, token string, client *http.Client) (*HTTPGateway, error) {
	if client == nil {
		client = &http.Client{Timeout: agentManagementRequestTimeout}
	}
	generatedClient, err := NewAgentManagementClient(baseURL, token, client)
	if err != nil {
		return nil, err
	}
	// Keep the browser verification budget separate from ordinary management calls.
	browserHTTPClient := *client
	browserHTTPClient.Timeout = localBrowserConnectionRequestTimeout
	browserClient, err := NewAgentManagementClient(baseURL, token, &browserHTTPClient)
	if err != nil {
		return nil, fmt.Errorf("create browser connection contract client: %w", err)
	}
	toolHTTPClient := *client
	toolHTTPClient.Timeout = localComputerToolRequestTimeout
	toolClient, err := NewAgentManagementClient(baseURL, token, &toolHTTPClient)
	if err != nil {
		return nil, fmt.Errorf("create Computer tool contract client: %w", err)
	}
	localModelsHTTPClient := *client
	localModelsHTTPClient.Timeout = localModelsActionRequestTimeout
	localModelsClient, err := NewAgentManagementClient(baseURL, token, &localModelsHTTPClient)
	if err != nil {
		return nil, fmt.Errorf("create local models contract client: %w", err)
	}
	localTtsSynthesizeHTTPClient := *client
	localTtsSynthesizeHTTPClient.Timeout = localTtsSynthesizeRequestTimeout
	localTtsSynthesizeClient, err := NewAgentManagementClient(baseURL, token, &localTtsSynthesizeHTTPClient)
	if err != nil {
		return nil, fmt.Errorf("create local TTS synthesize contract client: %w", err)
	}
	modelSourceHTTPClient := *client
	modelSourceHTTPClient.Timeout = localModelSourceRequestTimeout
	modelSourceClient, err := NewAgentManagementClient(baseURL, token, &modelSourceHTTPClient)
	if err != nil {
		return nil, fmt.Errorf("create model source contract client: %w", err)
	}
	return &HTTPGateway{
		client:                   generatedClient,
		browserClient:            browserClient,
		toolClient:               toolClient,
		localModelsClient:        localModelsClient,
		localTtsSynthesizeClient: localTtsSynthesizeClient,
		modelSourceClient:        modelSourceClient,
	}, nil
}

// NewAgentManagementClient validates the Agent Service origin and creates a
// generated AgentManagement client that sends the service token.
func NewAgentManagementClient(baseURL, token string, client *http.Client) (*agentapi.ClientWithResponses, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.User != nil || (parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, errors.New("invalid AgentManagement base URL")
	}
	if strings.TrimSpace(token) == "" || strings.ContainsAny(token, "\r\n") {
		return nil, errors.New("AgentManagement service token is required")
	}
	if client == nil {
		client = &http.Client{Timeout: agentManagementRequestTimeout}
	}
	authorize := agentapi.WithRequestEditorFn(func(_ context.Context, request *http.Request) error {
		request.Header.Set("Authorization", "Bearer "+token)
		return nil
	})
	generatedClient, err := agentapi.NewClientWithResponses(
		strings.TrimRight(baseURL, "/"), agentapi.WithHTTPClient(client), authorize,
	)
	if err != nil {
		return nil, fmt.Errorf("create AgentManagement contract client: %w", err)
	}
	return generatedClient, nil
}

// NotifyAgentRegistrationChanged wakes Agent Service after TeamHub committed
// a change to one Agent registration.
func (g *HTTPGateway) NotifyAgentRegistrationChanged(ctx context.Context, agentID string) error {
	if !opaqueIDPattern.MatchString(agentID) {
		return errors.New("invalid AgentManagement Agent ID")
	}
	response, err := g.client.NotifyAgentRegistrationChangedWithResponse(ctx, agentID)
	if err != nil {
		return fmt.Errorf("send Agent registration change: %w", err)
	}
	if response.StatusCode() != http.StatusNoContent {
		return fmt.Errorf("AgentManagement returned status %d: %s", response.StatusCode(), truncateUTF8(string(response.Body), 2000))
	}
	return nil
}

// ReadRuntimeHistory reads one page of sanitized native Runtime history for a
// Context; Message Activities filter it to one Message's run.
func (g *HTTPGateway) ReadRuntimeHistory(ctx context.Context, target RuntimeContextTarget, options RuntimeHistoryReadOptions) (RuntimeHistory, error) {
	ref, err := runtimeContextRef(target)
	if err != nil {
		return RuntimeHistory{}, err
	}
	body := agentapi.AgentDebugHistoryRequest{
		TenantId:   target.TenantID,
		ContextKey: target.ContextKey,
		Ref:        ref,
		Cursor:     options.Cursor,
		Limit:      options.Limit,
	}
	response, err := g.client.ReadAgentDebugContextHistoryWithResponse(ctx, body)
	if err != nil {
		return RuntimeHistory{}, fmt.Errorf("read Runtime history: %w", err)
	}
	if response.StatusCode() != http.StatusOK || response.JSON200 == nil {
		return RuntimeHistory{}, fmt.Errorf("AgentManagement returned Runtime history status %d", response.StatusCode())
	}
	upstream := response.JSON200
	if !validRuntimeHistoryStatus(string(upstream.Status)) || strings.TrimSpace(upstream.ProviderKind) == "" {
		return RuntimeHistory{}, errors.New("AgentManagement returned invalid Runtime history")
	}
	result := RuntimeHistory{
		Status: string(upstream.Status), ProviderKind: upstream.ProviderKind,
		Records: make([]RuntimeHistoryRecord, 0, len(upstream.Records)),
	}
	if upstream.Instructions.Status != "" {
		instructions := &RuntimeHistoryInstructions{
			Status: string(upstream.Instructions.Status),
			Source: string(upstream.Instructions.Source),
			Blocks: make([]RuntimeHistoryInstructionBlock, 0, len(upstream.Instructions.Blocks)),
		}
		if upstream.Instructions.Reason != nil {
			instructions.Reason = *upstream.Instructions.Reason
		}
		for _, block := range upstream.Instructions.Blocks {
			item := RuntimeHistoryInstructionBlock{
				RecordOrdinal:  block.RecordOrdinal,
				RecordType:     block.RecordType,
				Field:          block.Field,
				ContentOrdinal: block.ContentOrdinal,
				Timestamp:      block.Timestamp,
				Text:           block.Text,
			}
			instructions.Blocks = append(instructions.Blocks, item)
		}
		result.Instructions = instructions
	}
	if upstream.Reason != nil {
		result.Reason = *upstream.Reason
	}
	if upstream.PreviousCursor != nil {
		result.PreviousCursor = *upstream.PreviousCursor
	}
	for _, record := range upstream.Records {
		item := RuntimeHistoryRecord{
			Ordinal: record.Ordinal, Timestamp: record.Timestamp, Category: string(record.Category),
			NativeType: record.NativeType, NativeRecord: record.NativeRecord,
			RedactedFields: make([]RuntimeHistoryRedactedField, 0, len(record.RedactedFields)),
		}
		if record.TurnId != nil {
			item.TurnID = *record.TurnId
		}
		if record.ToolCallId != nil {
			item.ToolCallID = *record.ToolCallId
		}
		if record.ToolName != nil {
			item.ToolName = *record.ToolName
		}
		if record.Role != nil {
			item.Role = *record.Role
		}
		if record.Phase != nil {
			item.Phase = *record.Phase
		}
		for _, redacted := range record.RedactedFields {
			item.RedactedFields = append(item.RedactedFields, RuntimeHistoryRedactedField{
				Path: redacted.Path, Reason: string(redacted.Reason), ByteCount: redacted.ByteCount,
			})
		}
		result.Records = append(result.Records, item)
	}
	return result, nil
}

func runtimeContextRef(target RuntimeContextTarget) (agentapi.AgentRuntimeContextRef, error) {
	var ref agentapi.AgentRuntimeContextRef
	if !opaqueIDPattern.MatchString(target.TenantID) || target.ContextKey == "" || len(target.ContextKey) > 1000 || !opaqueIDPattern.MatchString(target.Ref.AgentID) {
		return ref, errors.New("invalid Runtime Context target")
	}
	var err error
	switch target.Ref.Kind {
	case "meta":
		if target.Ref.TaskID != "" || !opaqueIDPattern.MatchString(target.Ref.RoomID) {
			return ref, errors.New("invalid meta Runtime Context target")
		}
		err = ref.FromAgentRuntimeContextRef0(agentapi.AgentRuntimeContextRef0{
			Kind: "meta", AgentId: target.Ref.AgentID, RoomId: target.Ref.RoomID,
		})
	case "alter_ego":
		if target.Ref.RoomID != "" || !opaqueIDPattern.MatchString(target.Ref.TaskID) {
			return ref, errors.New("invalid alter_ego Runtime Context target")
		}
		err = ref.FromAgentRuntimeContextRef1(agentapi.AgentRuntimeContextRef1{
			Kind: "alter_ego", AgentId: target.Ref.AgentID, TaskId: target.Ref.TaskID,
		})
	case "document":
		if target.Ref.RoomID != "" || target.Ref.TaskID != "" || !opaqueIDPattern.MatchString(target.Ref.DocumentID) {
			return ref, errors.New("invalid document Runtime Context target")
		}
		err = ref.FromAgentRuntimeContextRef2(agentapi.AgentRuntimeContextRef2{
			Kind: "document", AgentId: target.Ref.AgentID, DocumentId: target.Ref.DocumentID,
		})
	default:
		return ref, errors.New("invalid Runtime Context kind")
	}
	return ref, err
}

func validRuntimeHistoryStatus(value string) bool {
	return value == "available" || value == "unsupported" || value == "unavailable"
}

// RemoveLocalComputer revokes one owner-scoped Computer after Agent Service verifies it has no current work.
func (g *HTTPGateway) RemoveLocalComputer(ctx context.Context, tenantID, ownerActorID, computerID string) error {
	if !opaqueIDPattern.MatchString(tenantID) || !opaqueIDPattern.MatchString(ownerActorID) || !opaqueIDPattern.MatchString(computerID) {
		return ErrLocalComputerNotFound
	}
	response, err := g.client.RemoveLocalComputerWithResponse(ctx, tenantID, ownerActorID, computerID)
	if err != nil {
		return fmt.Errorf("remove Local Computer: %w", err)
	}
	switch response.StatusCode() {
	case http.StatusNoContent:
		return nil
	case http.StatusNotFound:
		return ErrLocalComputerNotFound
	case http.StatusConflict:
		if response.JSON409 != nil && response.JSON409.Error.Code == "local_computer_busy" {
			return ErrLocalComputerBusy
		}
		return ErrLocalComputerHasAgents
	default:
		return fmt.Errorf("AgentManagement returned status %d: %s", response.StatusCode(), truncateUTF8(string(response.Body), 2000))
	}
}

// ScanLocalSkills asks the owner-scoped Computer to inspect its local Runtime catalog.
func (g *HTTPGateway) ScanLocalSkills(ctx context.Context, command LocalSkillScanCommand) (LocalSkillScan, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) {
		return LocalSkillScan{}, ErrLocalComputerNotFound
	}
	request := agentapi.LocalSkillScanCommandRequest{
		RequestId: command.CommandID, ScanId: command.ScanID,
		RuntimeType: agentapi.LocalSkillScanCommandRequestRuntimeType(command.RuntimeType),
		ExpiresAt:   command.ExpiresAt,
	}
	response, err := g.client.ScanLocalComputerSkillsWithResponse(
		ctx, command.TenantID, command.OwnerActorID, command.ComputerID, request,
	)
	if err != nil {
		return LocalSkillScan{}, fmt.Errorf("scan Local Skills: %w", err)
	}
	if response.StatusCode() != http.StatusOK || response.JSON200 == nil {
		return LocalSkillScan{}, localSkillGatewayError(response.StatusCode(), response.Body)
	}
	result := response.JSON200
	if result.ScanId != command.ScanID || result.ComputerId != command.ComputerID ||
		string(result.RuntimeType) != command.RuntimeType || !result.ExpiresAt.Equal(command.ExpiresAt) {
		return LocalSkillScan{}, errors.New("AgentManagement returned invalid Local Skill scan identity")
	}
	items := make([]LocalSkillCandidate, 0, len(result.Items))
	for _, item := range result.Items {
		if !opaqueIDPattern.MatchString(item.CandidateRef) || strings.TrimSpace(item.Name) == "" ||
			strings.TrimSpace(item.Description) == "" || len(item.PackageSha256) != 64 ||
			(item.Importability != agentapi.LocalSkillCandidateReady &&
				item.Importability != agentapi.LocalSkillCandidateUnsupported) {
			return LocalSkillScan{}, errors.New("AgentManagement returned invalid Local Skill candidate")
		}
		errorCode := ""
		if item.ErrorCode != nil {
			errorCode = *item.ErrorCode
		}
		errorDetail := ""
		if item.ErrorDetail != nil {
			errorDetail = *item.ErrorDetail
		}
		manifestExcerpt := ""
		if item.ManifestExcerpt != nil {
			manifestExcerpt = *item.ManifestExcerpt
		}
		normalizations := make([]string, len(item.Normalizations))
		copy(normalizations, item.Normalizations)
		riskFlags := make([]string, len(item.RiskFlags))
		copy(riskFlags, item.RiskFlags)
		items = append(items, LocalSkillCandidate{
			NativeSource: item.NativeSource, NativeEnabled: item.NativeEnabled,
			CandidateRef: item.CandidateRef, Name: item.Name, Description: item.Description,
			PackageSHA256: item.PackageSha256, FileCount: item.FileCount, SizeBytes: item.SizeBytes,
			Normalizations: normalizations,
			RiskFlags:      riskFlags,
			Importability:  string(item.Importability), ErrorCode: errorCode,
			ErrorDetail: errorDetail, ManifestExcerpt: manifestExcerpt,
		})
	}
	return LocalSkillScan{
		ScanID: result.ScanId, ComputerID: result.ComputerId,
		RuntimeType: string(result.RuntimeType), ExpiresAt: result.ExpiresAt, Items: items,
	}, nil
}

var agentManagementErrorCodePattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,63}$`)

func parseAgentManagementError(body []byte) (upperCode string, message string, hasCode bool) {
	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return "", "", false
	}
	rawCode := strings.TrimSpace(envelope.Error.Code)
	message = strings.TrimSpace(envelope.Error.Message)
	if rawCode == "" {
		return "", message, false
	}
	if !agentManagementErrorCodePattern.MatchString(rawCode) {
		return "LOCAL_SKILL_OPERATION_FAILED", "", true
	}
	return strings.ToUpper(rawCode), message, true
}

func localSkillGatewayError(status int, body []byte) error {
	upperCode, _, hasCode := parseAgentManagementError(body)
	switch upperCode {
	case "LOCAL_COMPUTER_NOT_FOUND", "LOCAL_COMPUTER_OFFLINE":
		return ErrLocalComputerNotFound
	case "LOCAL_RUNTIME_UNAVAILABLE":
		return ErrLocalRuntimeUnavailable
	case "LOCAL_SKILL_CAPABILITY_UNAVAILABLE":
		return ErrLocalSkillCapabilityUnavailable
	}
	switch status {
	case http.StatusNotFound, http.StatusServiceUnavailable:
		return ErrLocalComputerNotFound
	case http.StatusConflict:
		if !hasCode {
			// Legacy Agent Service builds returned HTTP 409 without a structured
			// error code when an outdated Daemon lacked local Skill support.
			return ErrLocalSkillCapabilityUnavailable
		}
		return &LocalSkillGatewayError{Status: status, Code: upperCode}
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge:
		if hasCode {
			return &LocalSkillGatewayError{Status: status, Code: upperCode}
		}
		return fmt.Errorf("AgentManagement returned status %d: %s", status, truncateUTF8(string(body), 2000))
	default:
		return fmt.Errorf("AgentManagement returned status %d: %s", status, truncateUTF8(string(body), 2000))
	}
}

// PackageLocalSkill asks the owner-scoped Computer to validate and package one
// whitelisted local Runtime Skill directory for import into TeamHub.
func (g *HTTPGateway) PackageLocalSkill(ctx context.Context, command LocalSkillPackageCommand) (LocalSkillPackageArchive, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) {
		return LocalSkillPackageArchive{}, ErrLocalComputerNotFound
	}
	request := agentapi.LocalSkillPackageCommandRequest{
		RequestId:   command.CommandID,
		RuntimeType: agentapi.LocalSkillPackageCommandRequestRuntimeType(command.RuntimeType),
		SkillName:   command.SkillName,
		ExpiresAt:   command.ExpiresAt,
	}
	if command.ExpectedPackageSHA256 != "" {
		sha := command.ExpectedPackageSHA256
		request.ExpectedPackageSha256 = &sha
	}
	response, err := g.client.PackageLocalComputerSkillWithResponse(
		ctx, command.TenantID, command.OwnerActorID, command.ComputerID, request,
	)
	if err != nil {
		return LocalSkillPackageArchive{}, fmt.Errorf("package Local Skill: %w", err)
	}
	if response.StatusCode() != http.StatusOK || response.JSON200 == nil {
		return LocalSkillPackageArchive{}, localSkillPackageGatewayError(response.StatusCode(), response.Body)
	}
	result := response.JSON200
	if result.ComputerId != command.ComputerID ||
		string(result.RuntimeType) != command.RuntimeType ||
		result.SkillName != command.SkillName ||
		len(result.PackageSha256) != 64 ||
		strings.TrimSpace(result.ArchiveZipBase64) == "" {
		return LocalSkillPackageArchive{}, errors.New("AgentManagement returned invalid Local Skill package archive")
	}
	riskFlags := make([]string, len(result.RiskFlags))
	copy(riskFlags, result.RiskFlags)
	return LocalSkillPackageArchive{
		ComputerID:       result.ComputerId,
		RuntimeType:      string(result.RuntimeType),
		SkillName:        result.SkillName,
		Description:      result.Description,
		PackageSHA256:    result.PackageSha256,
		FileCount:        result.FileCount,
		SizeBytes:        result.SizeBytes,
		RiskFlags:        riskFlags,
		ArchiveZIPBase64: result.ArchiveZipBase64,
	}, nil
}

func localSkillPackageGatewayError(status int, body []byte) error {
	upperCode, message, hasCode := parseAgentManagementError(body)
	switch {
	case upperCode == "LOCAL_SKILL_CAPABILITY_UNAVAILABLE":
		return ErrLocalSkillCapabilityUnavailable
	case upperCode == "LOCAL_RUNTIME_UNAVAILABLE":
		return ErrLocalRuntimeUnavailable
	case upperCode == "LOCAL_COMPUTER_NOT_FOUND" || upperCode == "LOCAL_COMPUTER_OFFLINE":
		return ErrLocalComputerNotFound
	case upperCode == "LOCAL_SKILL_NOT_FOUND":
		return ErrLocalSkillNotFound
	case upperCode == "LOCAL_SKILL_LIMIT_EXCEEDED" || status == http.StatusRequestEntityTooLarge:
		return ErrLocalSkillPackageTooLarge
	case hasCode && (status == http.StatusBadRequest || status == http.StatusConflict):
		return &LocalSkillPackageError{Status: status, Code: upperCode, Message: message}
	default:
		return localSkillGatewayError(status, body)
	}
}

// CancelRun idempotently asks Agent Service to stop one admitted Run.
func (g *HTTPGateway) CancelRun(ctx context.Context, command RunCancelCommand) (RunCancelResult, error) {
	if !opaqueIDPattern.MatchString(command.RunID) {
		return RunCancelResult{}, errors.New("invalid Run cancel Run ID")
	}
	request := agentapi.CancelAgentRunRequest{RequestId: command.RequestID, RunId: command.RunID}
	if command.AgentID != "" || command.RoomID != "" {
		if !opaqueIDPattern.MatchString(command.AgentID) || !opaqueIDPattern.MatchString(command.RoomID) {
			return RunCancelResult{}, errors.New("invalid Run cancel Context")
		}
		var ref agentapi.AgentRuntimeContextRef
		if err := ref.FromAgentRuntimeContextRef0(agentapi.AgentRuntimeContextRef0{
			Kind: "meta", AgentId: command.AgentID, RoomId: command.RoomID,
		}); err != nil {
			return RunCancelResult{}, err
		}
		request.ContextRef = &ref
	}
	response, err := g.client.CancelAgentRunWithResponse(ctx, command.RunID, request)
	if err != nil {
		return RunCancelResult{}, fmt.Errorf("send Agent Run cancel: %w", err)
	}
	if response.StatusCode() != http.StatusOK || response.JSON200 == nil || response.JSON200.RunId != command.RunID {
		return RunCancelResult{}, fmt.Errorf("AgentManagement returned status %d: %s", response.StatusCode(), truncateUTF8(string(response.Body), 2000))
	}
	return RunCancelResult{RunID: response.JSON200.RunId, Status: string(response.JSON200.Status)}, nil
}

func truncateUTF8(value string, maximumBytes int) string {
	if maximumBytes <= 0 {
		return ""
	}
	value = strings.ReplaceAll(value, "\x00", "\uFFFD")
	value = strings.ToValidUTF8(value, "\uFFFD")
	if len(value) <= maximumBytes {
		return value
	}
	value = value[:maximumBytes]
	for !utf8.ValidString(value) {
		value = value[:len(value)-1]
	}
	return value
}

// JudgeProactiveEvent asks the Agent Service for the rules a Human's
// AnotherMe judges one outside event by.
func (g *HTTPGateway) JudgeProactiveEvent(ctx context.Context, params *agentapi.JudgeProactiveEventParams, request agentapi.ProactiveEventJudgeRequest) (agentapi.ProactiveEventJudgement, error) {
	response, err := g.client.JudgeProactiveEventWithResponse(ctx, params, request)
	if err != nil {
		return agentapi.ProactiveEventJudgement{}, fmt.Errorf("judge proactive event: %w", err)
	}
	if response.JSON200 == nil {
		return agentapi.ProactiveEventJudgement{}, fmt.Errorf("Agent Service judged proactive event with HTTP %d", response.StatusCode())
	}
	return *response.JSON200, nil
}
