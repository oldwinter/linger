package opscanvas

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// Hard safety limits for declarative .linger-workflow.yaml documents.
const (
	MaxWorkflowYAMLBytes       = 256 * 1024 // 256 KiB strict ceiling
	MaxWorkflowSteps           = 50
	MaxWorkflowHandoffs        = 100
	MaxWorkflowStepIDLength    = 64
	MaxWorkflowIDLength        = 128
	MaxWorkflowNameRunes       = 120
	MaxWorkflowDescRunes       = 500
	MaxWorkflowRoleRunes       = 80
	MaxWorkflowHintRunes       = 128
	MaxWorkflowOutcomeRunes    = 80
	MaxWorkflowOutcomesPerStep = 10
	MaxWorkflowToolsPerStep    = 20
	MaxWorkflowPermsPerStep    = 20
	MaxWorkflowYAMLDepth       = 16
	MaxWorkflowYAMLNodes       = 4096
	WorkflowSchemaVersionV1    = "1"
	WorkflowExportFilename     = ".linger-workflow.yaml"
)

// WorkflowHandInKind classifies the everyday collaboration deliverable a step produces.
type WorkflowHandInKind string

const (
	// WorkflowHandInDocument represents a collaborative Document deliverable.
	WorkflowHandInDocument WorkflowHandInKind = "document"
	// WorkflowHandInNote represents a structured Note or brief deliverable.
	WorkflowHandInNote WorkflowHandInKind = "note"
	// WorkflowHandInOutcome represents a decision or structured outcome deliverable.
	WorkflowHandInOutcome WorkflowHandInKind = "outcome"
)

// WorkflowDiffRiskLevel classifies the security risk tier of a template update.
type WorkflowDiffRiskLevel string

const (
	// WorkflowDiffRiskLow indicates wording/prompt tweaks with intact review gates and unchanged privileges.
	WorkflowDiffRiskLow WorkflowDiffRiskLevel = "low"
	// WorkflowDiffRiskElevated indicates weakened review gates, added tools/permissions, or expanded limits.
	WorkflowDiffRiskElevated WorkflowDiffRiskLevel = "elevated"
)

// Workflow template sentinel errors mapped to stable HTTP error codes by internal/app.
var (
	ErrWorkflowInvalid         = errors.New("workflow template validation failed")
	ErrWorkflowPayloadTooLarge = fmt.Errorf("%w: workflow YAML exceeds %d byte limit", ErrPayloadTooLarge, MaxWorkflowYAMLBytes)
)

// WorkflowValidationIssue reports one structured schema or safety validation failure.
type WorkflowValidationIssue struct {
	Field   string `json:"field"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// WorkflowValidationError aggregates one or more fail-closed validation issues.
type WorkflowValidationError struct {
	Issues []WorkflowValidationIssue
}

// Error formats the first validation issue alongside the total issue count.
func (e *WorkflowValidationError) Error() string {
	if e == nil || len(e.Issues) == 0 {
		return ErrWorkflowInvalid.Error()
	}
	first := e.Issues[0]
	if len(e.Issues) == 1 {
		return fmt.Sprintf("%s (%s): %s", ErrWorkflowInvalid.Error(), first.Field, first.Message)
	}
	return fmt.Sprintf("%s (%d issues; first at %s: %s)", ErrWorkflowInvalid.Error(), len(e.Issues), first.Field, first.Message)
}

// Unwrap allows callers to match WorkflowValidationError against ErrWorkflowInvalid.
func (e *WorkflowValidationError) Unwrap() error {
	return ErrWorkflowInvalid
}

// Everyday collaboration tool allowlist mapped to privilege tier (1=read/draft, 2=workspace write, 3=external/action).
var allowedWorkflowTools = map[string]int{
	"read_notes":            1,
	"read_documents":        1,
	"search_workspace":      1,
	"search_wiki":           1,
	"summarize":             1,
	"draft_note":            1,
	"draft_document":        1,
	"create_checklist":      1,
	"schedule_reminder":     2,
	"edit_document":         2,
	"share_document":        2,
	"send_message":          2,
	"create_calendar_event": 2,
	"post_channel":          3,
	"send_email":            3,
	"external_webhook":      3,
	"connector_write":       3,
	"browser_action":        3,
}

// Everyday collaboration permission allowlist mapped to privilege tier (1=read, 2=workspace write, 3=external/elevated).
var allowedWorkflowPermissions = map[string]int{
	"read_room":             1,
	"read_wiki":             1,
	"read_documents":        1,
	"write_draft":           1,
	"post_room_message":     2,
	"edit_shared_document":  2,
	"manage_calendar":       2,
	"send_external_message": 3,
	"invoke_connector":      3,
	"publish_external":      3,
}

// forbiddenDeveloperVocabularyKeys explicitly identifies non-everyday software/infrastructure
// vocabulary that is forbidden in .linger-workflow.yaml schemas, tools, and permissions.
var forbiddenDeveloperVocabularyKeys = map[string]struct{}{
	"git":             {},
	"worktree":        {},
	"worktrees":       {},
	"branch":          {},
	"branches":        {},
	"repo":            {},
	"repository":      {},
	"ssh":             {},
	"shell":           {},
	"bash":            {},
	"exec":            {},
	"code_paths":      {},
	"code_path":       {},
	"allowlist_paths": {},
	"filepath":        {},
	"filesystem":      {},
}

// WorkflowStep defines one everyday collaboration step in .linger-workflow.yaml.
type WorkflowStep struct {
	ID            string             `json:"id" yaml:"id"`
	Name          string             `json:"name" yaml:"name"`
	Description   string             `json:"description,omitempty" yaml:"description,omitempty"`
	AgentRole     string             `json:"agentRole,omitempty" yaml:"agent_role,omitempty"`
	AssigneeHint  string             `json:"assigneeHint,omitempty" yaml:"assignee_hint,omitempty"`
	HandIn        WorkflowHandInKind `json:"handIn" yaml:"hand_in"`
	YouReview     bool               `json:"youReview" yaml:"you_review"`
	SendBackLimit int                `json:"sendBackLimit" yaml:"send_back_limit"`
	Outcomes      []string           `json:"outcomes,omitempty" yaml:"outcomes,omitempty"`
	Prompt        string             `json:"prompt" yaml:"prompt"`
	Tools         []string           `json:"tools,omitempty" yaml:"tools,omitempty"`
	Permissions   []string           `json:"permissions,omitempty" yaml:"permissions,omitempty"`
}

// WorkflowHandoff defines one directed handoff connecting two steps in .linger-workflow.yaml.
type WorkflowHandoff struct {
	From          string         `json:"from" yaml:"from"`
	To            string         `json:"to" yaml:"to"`
	Trigger       HandoffTrigger `json:"trigger" yaml:"trigger"`
	Prompt        string         `json:"prompt,omitempty" yaml:"prompt,omitempty"`
	YouReview     *bool          `json:"youReview,omitempty" yaml:"you_review,omitempty"`
	SendBackLimit *int           `json:"sendBackLimit,omitempty" yaml:"send_back_limit,omitempty"`
	MaxHops       int            `json:"maxHops" yaml:"max_hops"`
	WhenOutcome   string         `json:"whenOutcome,omitempty" yaml:"when_outcome,omitempty"`
}

// WorkflowTemplate is the normalized domain representation of .linger-workflow.yaml.
type WorkflowTemplate struct {
	SchemaVersion string            `json:"schemaVersion" yaml:"schema_version"`
	ID            string            `json:"id" yaml:"id"`
	Name          string            `json:"name" yaml:"name"`
	Description   string            `json:"description,omitempty" yaml:"description,omitempty"`
	Steps         []WorkflowStep    `json:"steps" yaml:"steps"`
	Handoffs      []WorkflowHandoff `json:"handoffs" yaml:"handoffs"`
}

// WorkflowExportResult holds a deterministic exported .linger-workflow.yaml document.
type WorkflowExportResult struct {
	Filename  string           `json:"filename"`
	SHA256    string           `json:"sha256"`
	SizeBytes int              `json:"sizeBytes"`
	YAML      string           `json:"yaml"`
	Template  WorkflowTemplate `json:"template"`
}

// WorkflowValidateResult holds structured validation output for a candidate .linger-workflow.yaml.
type WorkflowValidateResult struct {
	Valid          bool                      `json:"valid"`
	SizeBytes      int                       `json:"sizeBytes"`
	SHA256         string                    `json:"sha256,omitempty"`
	NormalizedYAML string                    `json:"normalizedYaml,omitempty"`
	Template       *WorkflowTemplate         `json:"template,omitempty"`
	Errors         []WorkflowValidationIssue `json:"errors"`
}

// WorkflowImportInput carries a .linger-workflow.yaml payload and optional live node bindings.
type WorkflowImportInput struct {
	OperationID     string
	YAML            string
	StepBindings    map[string]HandoffEndpoint
	ReplaceExisting bool
	DryRun          bool
}

// WorkflowImportResult reports instantiated wires and template metadata.
type WorkflowImportResult struct {
	Template         WorkflowTemplate `json:"template"`
	NormalizedYAML   string           `json:"normalizedYaml"`
	SHA256           string           `json:"sha256"`
	Wires            []HandoffWire    `json:"wires"`
	CreatedWireCount int              `json:"createdWireCount"`
	UpdatedWireCount int              `json:"updatedWireCount"`
	RemovedWireCount int              `json:"removedWireCount"`
	DryRun           bool             `json:"dryRun"`
	IdempotentReplay bool             `json:"idempotentReplay"`
}

// WorkflowDiffInput compares two .linger-workflow.yaml documents (or current canvas vs nextYaml).
type WorkflowDiffInput struct {
	PreviousYAML string
	NextYAML     string
}

// WorkflowDiffReason explains one risk-tier escalation factor in machine- and human-readable form.
type WorkflowDiffReason struct {
	Code       string                `json:"code"`
	Severity   WorkflowDiffRiskLevel `json:"severity"`
	StepID     string                `json:"stepId,omitempty"`
	HandoffKey string                `json:"handoffKey,omitempty"`
	Field      string                `json:"field,omitempty"`
	Message    string                `json:"message"`
}

// WorkflowDiffChange records one structured change between previous and next templates.
type WorkflowDiffChange struct {
	Kind        string                `json:"kind"` // step_added, step_removed, step_modified, handoff_added, handoff_removed, handoff_modified, metadata_modified
	StepID      string                `json:"stepId,omitempty"`
	HandoffKey  string                `json:"handoffKey,omitempty"`
	Field       string                `json:"field,omitempty"`
	BeforeValue string                `json:"beforeValue,omitempty"`
	AfterValue  string                `json:"afterValue,omitempty"`
	RiskImpact  WorkflowDiffRiskLevel `json:"riskImpact"`
	Message     string                `json:"message"`
}

// WorkflowDiffSummary aggregates change counts for quick UI display.
type WorkflowDiffSummary struct {
	StepsAdded          int `json:"stepsAdded"`
	StepsRemoved        int `json:"stepsRemoved"`
	StepsModified       int `json:"stepsModified"`
	HandoffsAdded       int `json:"handoffsAdded"`
	HandoffsRemoved     int `json:"handoffsRemoved"`
	HandoffsModified    int `json:"handoffsModified"`
	ElevatedReasonCount int `json:"elevatedReasonCount"`
}

// WorkflowDiffResult is the complete risk-tiered diff output.
type WorkflowDiffResult struct {
	RiskLevel      WorkflowDiffRiskLevel `json:"riskLevel"`
	PreviousSHA256 string                `json:"previousSha256"`
	NextSHA256     string                `json:"nextSha256"`
	Reasons        []WorkflowDiffReason  `json:"reasons"`
	Changes        []WorkflowDiffChange  `json:"changes"`
	Summary        WorkflowDiffSummary   `json:"summary"`
}

// ValidWorkflowHandInKind reports whether kind is a supported everyday deliverable type.
func ValidWorkflowHandInKind(kind WorkflowHandInKind) bool {
	switch kind {
	case WorkflowHandInDocument, WorkflowHandInNote, WorkflowHandInOutcome:
		return true
	default:
		return false
	}
}

// forbiddenWorkflowContentPattern matches whole-word engineering/infrastructure
// tokens forbidden inside everyday collaboration workflow content fields
// (name, description, agent_role, outcomes, prompt) without false-positiving
// on ordinary English words like "digital", "report", or "reposition".
var forbiddenWorkflowContentPattern = regexp.MustCompile(
	`(?i)(?:^|[^a-z0-9])(git|worktrees?|ssh|repos?|repositor(?:y|ies)|branch(?:es)?|code[-_ ]?path(?:s)?(?:[-_ ]?allowlist)?|allowlist[-_ ]?paths?|(?:git|ssh|worktree|repo|shell|bash)[-_][a-z0-9_-]+|kubectl|terraform|dockerfile)(?:$|[^a-z0-9])`,
)

func isForbiddenDevVocabulary(raw string) bool {
	norm := strings.ToLower(strings.TrimSpace(raw))
	if _, bad := forbiddenDeveloperVocabularyKeys[norm]; bad {
		return true
	}
	for _, prefix := range []string{"git_", "git-", "ssh_", "ssh-", "worktree_", "repo_", "shell_", "code_path"} {
		if strings.HasPrefix(norm, prefix) {
			return true
		}
	}
	return false
}

// findForbiddenEngineeringTerm returns the first whole-word forbidden
// engineering term found inside a workflow text field, or "" when clean.
func findForbiddenEngineeringTerm(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	match := forbiddenWorkflowContentPattern.FindStringSubmatch(raw)
	if len(match) >= 2 {
		return strings.ToLower(strings.TrimSpace(match[1]))
	}
	return ""
}
