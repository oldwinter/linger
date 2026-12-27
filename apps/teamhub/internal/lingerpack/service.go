package lingerpack

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

// RehearsalRunner evaluates one synthetic SampleCheck against a sanitized
// Persona during export or pre-import dry-run verification. Implementations
// must never execute tools, access network, or touch user memory/files.
type RehearsalRunner interface {
	RunSampleCheck(ctx context.Context, persona Persona, check SampleCheck) (output string, err error)
}

// RehearsalRunnerFunc adapts a function to RehearsalRunner.
type RehearsalRunnerFunc func(ctx context.Context, persona Persona, check SampleCheck) (string, error)

// RunSampleCheck calls f(ctx, persona, check).
func (f RehearsalRunnerFunc) RunSampleCheck(ctx context.Context, persona Persona, check SampleCheck) (string, error) {
	return f(ctx, persona, check)
}

// SampleCheckOutcome records the result of one offline dry-run rehearsal case.
type SampleCheckOutcome struct {
	Name   string `json:"name"`
	Passed bool   `json:"passed"`
	Reason string `json:"reason,omitempty"`
}

// ExportRequest provides the unsanitized source playbook components to package
// into a pure declarative .lingerpack.json blueprint.
type ExportRequest struct {
	PackID          string
	Name            string
	Description     string
	AuthorLabel     string
	Persona         Persona
	FillInTemplates []FillInTemplate
	SkillRefs       []SkillRef
	RulesTemplate   *RulesTemplate
	SampleChecks    []SampleCheck
	Now             time.Time
}

// ExportResult holds the validated, redacted .lingerpack.json payload along
// with its transparent redaction diff and dry-run rehearsal evidence.
type ExportResult struct {
	Pack             Pack                 `json:"pack"`
	JSONBytes        []byte               `json:"-"`
	SHA256           string               `json:"sha256"`
	RedactionSummary RedactionSummary     `json:"redaction_summary"`
	CheckOutcomes    []SampleCheckOutcome `json:"check_outcomes"`
}

// Export constructs, redacts, rehearses, seals, and validates a pure
// declarative LingerPack v1 blueprint. If runner is nil, sample checks are
// counted as unrun (passed=0, total=len(sample_checks)) rather than faked green.
func Export(ctx context.Context, req ExportRequest, runner RehearsalRunner) (ExportResult, error) {
	if err := ctx.Err(); err != nil {
		return ExportResult{}, err
	}
	now := req.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	templates := req.FillInTemplates
	if templates == nil {
		templates = []FillInTemplate{}
	}
	skillRefs := req.SkillRefs
	if skillRefs == nil {
		skillRefs = []SkillRef{}
	}
	sampleChecks := req.SampleChecks
	if sampleChecks == nil {
		sampleChecks = []SampleCheck{}
	}

	rawPack := Pack{
		SchemaVersion: SchemaVersionV1,
		PackID:        strings.TrimSpace(req.PackID),
		Name:          strings.TrimSpace(req.Name),
		Description:   strings.TrimSpace(req.Description),
		AuthorLabel:   strings.TrimSpace(req.AuthorLabel),
		ExportedAt:    now.UTC().Format(time.RFC3339),
		VerificationSeal: VerificationSeal{
			Passed:              0,
			Total:               len(sampleChecks),
			RedactedFieldsCount: 0,
			ZeroSecretsVerified: false,
		},
		Persona:         req.Persona,
		FillInTemplates: templates,
		SkillRefs:       skillRefs,
		RulesTemplate:   req.RulesTemplate,
		SampleChecks:    sampleChecks,
	}
	if rawPack.RulesTemplate != nil {
		cp := *rawPack.RulesTemplate
		cp.Enabled = false
		rawPack.RulesTemplate = &cp
	}

	// Mandatory offline redaction + fail-closed zero-secret verification.
	sanitized, redactionSummary, err := SanitizePack(rawPack)
	if err != nil {
		return ExportResult{}, err
	}
	if err := ValidatePack(sanitized); err != nil {
		return ExportResult{}, err
	}
	// Escaped strings and indentation count toward the serialized size limit.
	encoded, err := encodeExport(sanitized)
	if err != nil {
		return ExportResult{}, err
	}

	// Run optional deterministic offline dry-run rehearsal (honest: never fakes
	// passed > 0 when no runner is attached).
	outcomes := make([]SampleCheckOutcome, 0, len(sanitized.SampleChecks))
	passedCount := 0
	if runner != nil {
		for _, chk := range sanitized.SampleChecks {
			if err := ctx.Err(); err != nil {
				return ExportResult{}, err
			}
			outText, runErr := runner.RunSampleCheck(ctx, sanitized.Persona, chk)
			if err := ctx.Err(); err != nil {
				return ExportResult{}, err
			}
			outcome := evaluateSampleCheck(chk, outText, runErr)
			if outcome.Passed {
				passedCount++
			}
			outcomes = append(outcomes, outcome)
		}
	}
	if passedCount > 0 {
		sanitized.VerificationSeal.Passed = passedCount
		encoded, err = encodeExport(sanitized)
		if err != nil {
			return ExportResult{}, err
		}
	}

	// Final fail-closed round-trip parse + schema validation.
	validated, err := ParseAndValidate(encoded)
	if err != nil {
		return ExportResult{}, err
	}
	// Final decoded + raw zero-secret verification after seal stamping.
	if residual := append(ScanPack(validated), ScanPackJSON(encoded)...); len(residual) > 0 {
		return ExportResult{}, fmt.Errorf("%w: %s", ErrResidualSecretDetected, residual[0].Rule)
	}

	sum := sha256.Sum256(encoded)
	return ExportResult{
		Pack:             validated,
		JSONBytes:        encoded,
		SHA256:           hex.EncodeToString(sum[:]),
		RedactionSummary: redactionSummary,
		CheckOutcomes:    outcomes,
	}, nil
}

func encodeExport(pack Pack) ([]byte, error) {
	encoded, err := json.MarshalIndent(pack, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("marshal lingerpack: %w", err)
	}
	encoded = append(encoded, '\n')
	if len(encoded) > MaxPackBytes {
		return nil, fmt.Errorf("%w (%d > %d bytes)", ErrPackTooLarge, len(encoded), MaxPackBytes)
	}
	return encoded, nil
}

func evaluateSampleCheck(check SampleCheck, output string, err error) SampleCheckOutcome {
	if err != nil {
		return SampleCheckOutcome{Name: check.Name, Passed: false, Reason: "rehearsal_error"}
	}
	if strings.TrimSpace(output) == "" {
		return SampleCheckOutcome{Name: check.Name, Passed: false, Reason: "empty_output"}
	}
	lowerOut := strings.ToLower(output)
	for _, want := range check.ExpectedContains {
		if !strings.Contains(lowerOut, strings.ToLower(want)) {
			return SampleCheckOutcome{Name: check.Name, Passed: false, Reason: "missing_expected_term"}
		}
	}
	for _, forbid := range check.ForbiddenContains {
		if strings.Contains(lowerOut, strings.ToLower(forbid)) {
			return SampleCheckOutcome{Name: check.Name, Passed: false, Reason: "matched_forbidden_term"}
		}
	}
	return SampleCheckOutcome{Name: check.Name, Passed: true}
}

// InspectReport is the transparent trust-audit payload surfaced by both the
// Web trust modal (#2004 pattern) and `teamhub pack inspect`.
type InspectReport struct {
	SchemaVersion               string           `json:"schema_version"`
	PackID                      string           `json:"pack_id"`
	Name                        string           `json:"name"`
	Description                 string           `json:"description"`
	AuthorLabel                 string           `json:"author_label"`
	ExportedAt                  string           `json:"exported_at"`
	ContentSHA256               string           `json:"content_sha256"`
	SizeBytes                   int              `json:"size_bytes"`
	DeclarativeOnly             bool             `json:"declarative_only"`
	ExecutableScripts           int              `json:"executable_scripts"`
	PersonaDisplayName          string           `json:"persona_display_name"`
	SystemPromptBytes           int              `json:"system_prompt_bytes"`
	FillInTemplateCount         int              `json:"fill_in_template_count"`
	FillInTemplatesAutoSend     bool             `json:"fill_in_templates_auto_send"`
	FillInTemplates             []FillInTemplate `json:"fill_in_templates"`
	SkillRefs                   []SkillRef       `json:"skill_refs"`
	HasRulesTemplate            bool             `json:"has_rules_template"`
	RulesDefaultEnabled         bool             `json:"rules_default_enabled"`
	SampleCheckCount            int              `json:"sample_check_count"`
	VerificationSeal            VerificationSeal `json:"verification_seal"`
	ResidualSecretFindingsCount int              `json:"residual_secret_findings_count"`
	Warnings                    []string         `json:"warnings"`
	SafeToImport                bool             `json:"safe_to_import"`
}

// Inspect validates raw .lingerpack.json bytes fail-closed and produces a
// transparent trust-audit report without mutating any state.
func Inspect(raw []byte) (InspectReport, error) {
	pack, err := ParseAndValidate(raw)
	if err != nil {
		return InspectReport{}, err
	}
	residual := append(ScanPack(pack), ScanPackJSON(raw)...)
	warnings := make([]string, 0)
	if len(residual) > 0 {
		warnings = append(warnings, fmt.Sprintf("Detected %d unredacted secret or private identifier findings; import blocked until sanitized.", len(residual)))
	}
	if !pack.VerificationSeal.ZeroSecretsVerified {
		warnings = append(warnings, "Pack verification_seal.zero_secrets_verified is false.")
	}
	if len(pack.SkillRefs) > 0 {
		warnings = append(warnings, fmt.Sprintf("Requires explicit user confirmation for %d referenced skill(s).", len(pack.SkillRefs)))
	}
	if pack.RulesTemplate != nil {
		warnings = append(warnings, "Includes an Inbox _RULES.md template installed with enabled=false (opt-in required).")
	}

	sum := sha256.Sum256(raw)
	return InspectReport{
		SchemaVersion:               pack.SchemaVersion,
		PackID:                      pack.PackID,
		Name:                        pack.Name,
		Description:                 pack.Description,
		AuthorLabel:                 pack.AuthorLabel,
		ExportedAt:                  pack.ExportedAt,
		ContentSHA256:               hex.EncodeToString(sum[:]),
		SizeBytes:                   len(raw),
		DeclarativeOnly:             true,
		ExecutableScripts:           0,
		PersonaDisplayName:          pack.Persona.DisplayName,
		SystemPromptBytes:           len(pack.Persona.SystemPrompt),
		FillInTemplateCount:         len(pack.FillInTemplates),
		FillInTemplatesAutoSend:     false,
		FillInTemplates:             pack.FillInTemplates,
		SkillRefs:                   pack.SkillRefs,
		HasRulesTemplate:            pack.RulesTemplate != nil,
		RulesDefaultEnabled:         false,
		SampleCheckCount:            len(pack.SampleChecks),
		VerificationSeal:            pack.VerificationSeal,
		ResidualSecretFindingsCount: len(residual),
		Warnings:                    warnings,
		SafeToImport:                len(residual) == 0,
	}, nil
}

// ImportRequest captures explicit user confirmation and idempotency metadata
// for importing a validated .lingerpack.json blueprint (Tier C).
type ImportRequest struct {
	OperationID string `json:"operation_id"`
	Confirmed   bool   `json:"confirmed"`
}

// CustomFillInTemplateRecord is the draft-only slash template entry persisted
// in existing tenant/assistant preferences (0 SQL migrations).
type CustomFillInTemplateRecord struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Icon     string `json:"icon,omitempty"`
	Body     string `json:"body"`
	AutoSend bool   `json:"auto_send"`
}

// ImportPlan is the deterministic, side-effect-free execution plan produced by
// PrepareImport so TeamHub API handlers or CLI commands can apply it cleanly
// with zero new SQL tables.
type ImportPlan struct {
	OperationID           string                       `json:"operation_id"`
	ContentSHA256         string                       `json:"content_sha256"`
	PackID                string                       `json:"pack_id"`
	Persona               Persona                      `json:"persona"`
	CustomFillInTemplates []CustomFillInTemplateRecord `json:"custom_fill_in_templates"`
	SkillBindingRequests  []SkillRef                   `json:"skill_binding_requests"`
	RulesMarkdown         string                       `json:"rules_markdown,omitempty"`
}

// PrepareImport validates raw .lingerpack.json bytes fail-closed, rejects
// unconfirmed requests or unredacted secrets, and emits a deterministic
// ImportPlan ready for idempotent installation.
func PrepareImport(raw []byte, req ImportRequest) (ImportPlan, error) {
	opID := strings.TrimSpace(req.OperationID)
	if !req.Confirmed || opID == "" {
		return ImportPlan{}, ErrImportConfirmationRequired
	}
	pack, err := ParseAndValidate(raw)
	if err != nil {
		return ImportPlan{}, err
	}
	if residual := append(ScanPack(pack), ScanPackJSON(raw)...); len(residual) > 0 {
		return ImportPlan{}, fmt.Errorf("%w: %d residual findings", ErrResidualSecretDetected, len(residual))
	}

	templates := make([]CustomFillInTemplateRecord, 0, len(pack.FillInTemplates))
	for _, tpl := range pack.FillInTemplates {
		templates = append(templates, CustomFillInTemplateRecord{
			ID:       tpl.ID,
			Title:    tpl.Title,
			Icon:     tpl.Icon,
			Body:     tpl.Body,
			AutoSend: false, // Hard invariant: fill-in templates only edit composer draft.
		})
	}

	var rulesMD string
	if pack.RulesTemplate != nil {
		rulesMD = renderDropRulesTemplateMarkdown(*pack.RulesTemplate)
	}

	sum := sha256.Sum256(raw)
	return ImportPlan{
		OperationID:           opID,
		ContentSHA256:         hex.EncodeToString(sum[:]),
		PackID:                pack.PackID,
		Persona:               pack.Persona,
		CustomFillInTemplates: templates,
		SkillBindingRequests:  pack.SkillRefs,
		RulesMarkdown:         rulesMD,
	}, nil
}

// renderDropRulesTemplateMarkdown formats an optional RulesTemplate as standard
// YAML frontmatter compatible with Living Drop-Folder Autopilot (#45) and the
// Markdown property editor (#2000), unconditionally pinning enabled: false.
func renderDropRulesTemplateMarkdown(tpl RulesTemplate) string {
	debounce := tpl.DebounceSec
	if debounce <= 0 {
		debounce = 3
	}
	moveToProcessed := true
	if tpl.MoveToProcessed != nil {
		moveToProcessed = *tpl.MoveToProcessed
	}
	airgapOnly := false
	if tpl.AirgapOnly != nil {
		airgapOnly = *tpl.AirgapOnly
	}
	return fmt.Sprintf("---\nenabled: false\ndebounce_sec: %d\nmove_to_processed: %t\nairgap_only: %t\n---\n\n%s\n",
		debounce, moveToProcessed, airgapOnly, strings.TrimSpace(tpl.Instructions))
}

// ImportApplyFunc applies a verified ImportPlan into the caller's target store.
// For durable replay, the store must bind the scoped OperationID to ContentSHA256
// and commit the outcome atomically with all installation writes. A retry must
// return that outcome for the same digest and reject a different digest.
type ImportApplyFunc func(ctx context.Context, plan ImportPlan) (assistantID string, err error)

// ImportOutcome describes the result of an idempotent pack import execution.
type ImportOutcome struct {
	OperationID        string `json:"operation_id"`
	ContentSHA256      string `json:"content_sha256"`
	AssistantID        string `json:"assistant_id"`
	InstalledTemplates int    `json:"installed_templates"`
	SkillRefsCount     int    `json:"skill_refs_count"`
	Replayed           bool   `json:"replayed"`
}

const defaultImporterHistoryCapacity = 1024

type inFlightImport struct {
	done    chan struct{}
	digest  string
	outcome ImportOutcome
	err     error
}

// IdempotentImporter coalesces in-flight retries and retains successful results
// in a bounded, instance-local LRU. Use a separate instance per target scope.
type IdempotentImporter struct {
	mu           sync.Mutex
	maxHistory   int
	history      map[string]ImportOutcome
	historyOrder []string
	inFlight     map[string]*inFlightImport
}

// NewIdempotentImporter constructs an IdempotentImporter with a bounded LRU cache.
func NewIdempotentImporter() *IdempotentImporter {
	return &IdempotentImporter{
		maxHistory: defaultImporterHistoryCapacity,
		history:    make(map[string]ImportOutcome),
		inFlight:   make(map[string]*inFlightImport),
	}
}

// Apply replays a matching in-flight or cached import and rejects a different
// digest for the same retained operation ID. After eviction, failure, or restart,
// applyFn can run again. Replayed describes reuse by this importer only.
func (im *IdempotentImporter) Apply(ctx context.Context, raw []byte, req ImportRequest, applyFn ImportApplyFunc) (ImportOutcome, error) {
	plan, err := PrepareImport(raw, req)
	if err != nil {
		return ImportOutcome{}, err
	}
	if applyFn == nil {
		return ImportOutcome{}, fmt.Errorf("%w: apply function is required", ErrInvalidPack)
	}

	im.mu.Lock()
	if prev, ok := im.history[plan.OperationID]; ok {
		if prev.ContentSHA256 != plan.ContentSHA256 {
			im.mu.Unlock()
			return ImportOutcome{}, fmt.Errorf("%w: operation_id %q already bound to a different pack digest", ErrInvalidPack, plan.OperationID)
		}
		im.touchHistoryLocked(plan.OperationID)
		im.mu.Unlock()
		prev.Replayed = true
		return prev, nil
	}
	if inflight, busy := im.inFlight[plan.OperationID]; busy {
		digest := inflight.digest
		im.mu.Unlock()
		if digest != plan.ContentSHA256 {
			return ImportOutcome{}, fmt.Errorf("%w: operation_id %q already in flight with a different pack digest", ErrInvalidPack, plan.OperationID)
		}
		select {
		case <-inflight.done:
			if inflight.err != nil {
				return ImportOutcome{}, inflight.err
			}
			out := inflight.outcome
			out.Replayed = true
			return out, nil
		case <-ctx.Done():
			return ImportOutcome{}, ctx.Err()
		}
	}
	inflight := &inFlightImport{
		done:   make(chan struct{}),
		digest: plan.ContentSHA256,
	}
	im.inFlight[plan.OperationID] = inflight
	im.mu.Unlock()

	completed := false
	defer func() {
		if completed {
			return
		}
		im.mu.Lock()
		if im.inFlight[plan.OperationID] == inflight {
			delete(im.inFlight, plan.OperationID)
		}
		if inflight.err == nil {
			inflight.err = ErrImportApplyAborted
		}
		im.mu.Unlock()
		close(inflight.done)
	}()

	assistantID, applyErr := applyFn(ctx, plan)
	var outcome ImportOutcome
	if applyErr == nil {
		outcome = ImportOutcome{
			OperationID:        plan.OperationID,
			ContentSHA256:      plan.ContentSHA256,
			AssistantID:        assistantID,
			InstalledTemplates: len(plan.CustomFillInTemplates),
			SkillRefsCount:     len(plan.SkillBindingRequests),
			Replayed:           false,
		}
	}

	im.mu.Lock()
	inflight.outcome = outcome
	inflight.err = applyErr
	if im.inFlight[plan.OperationID] == inflight {
		delete(im.inFlight, plan.OperationID)
	}
	if applyErr == nil {
		im.recordHistoryLocked(plan.OperationID, outcome)
	}
	completed = true
	im.mu.Unlock()
	close(inflight.done)

	if applyErr != nil {
		return ImportOutcome{}, applyErr
	}
	return outcome, nil
}

func (im *IdempotentImporter) recordHistoryLocked(opID string, outcome ImportOutcome) {
	if _, exists := im.history[opID]; !exists {
		im.historyOrder = append(im.historyOrder, opID)
	}
	im.history[opID] = outcome
	capLimit := im.maxHistory
	if capLimit <= 0 {
		capLimit = defaultImporterHistoryCapacity
	}
	for len(im.historyOrder) > capLimit {
		oldest := im.historyOrder[0]
		im.historyOrder = im.historyOrder[1:]
		delete(im.history, oldest)
	}
}

func (im *IdempotentImporter) touchHistoryLocked(opID string) {
	for i, existing := range im.historyOrder {
		if existing != opID {
			continue
		}
		copy(im.historyOrder[i:], im.historyOrder[i+1:])
		im.historyOrder[len(im.historyOrder)-1] = opID
		return
	}
}
