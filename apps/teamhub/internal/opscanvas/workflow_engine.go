package opscanvas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
)

// ValidateWorkflow parses and validates a candidate .linger-workflow.yaml
// document without mutating any persisted state. Oversized inputs (> 256 KiB)
// fail closed with ErrWorkflowPayloadTooLarge.
func (s *Service) ValidateWorkflow(_ context.Context, rawYAML string) (WorkflowValidateResult, error) {
	if len(rawYAML) > MaxWorkflowYAMLBytes {
		return WorkflowValidateResult{}, ErrWorkflowPayloadTooLarge
	}
	tpl, err := ParseWorkflowYAML(rawYAML)
	if err != nil {
		var valErr *WorkflowValidationError
		if errors.As(err, &valErr) {
			return WorkflowValidateResult{
				Valid:     false,
				SizeBytes: len(rawYAML),
				Errors:    valErr.Issues,
			}, nil
		}
		return WorkflowValidateResult{}, err
	}
	normalized, sum, err := MarshalWorkflowYAML(tpl)
	if err != nil {
		return WorkflowValidateResult{}, err
	}
	return WorkflowValidateResult{
		Valid:          true,
		SizeBytes:      len(rawYAML),
		SHA256:         sum,
		NormalizedYAML: normalized,
		Template:       &tpl,
		Errors:         []WorkflowValidationIssue{},
	}, nil
}

// ExportWorkflow exports the signed-in owner's current Ops Canvas workflow
// (live handoff wires + stored workflow template metadata + visible entities)
// into a deterministic, redacted, round-trip-safe .linger-workflow.yaml payload.
func (s *Service) ExportWorkflow(ctx context.Context, scope Scope) (WorkflowExportResult, error) {
	if s == nil || s.reader == nil || s.store == nil || s.handoff == nil {
		return WorkflowExportResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return WorkflowExportResult{}, err
	}

	now := s.now().UTC()
	raw, err := s.reader.LoadRawState(ctx, scope, now)
	if err != nil {
		return WorkflowExportResult{}, err
	}
	wires, err := s.handoff.ListWiresForAccountContext(ctx, scope)
	if err != nil {
		return WorkflowExportResult{}, err
	}

	var stored persistedWorkflowState
	if lockErr := s.store.withWorkflowLockCtx(ctx, scope.TenantID, scope.AccountID, func() error {
		var readErr error
		stored, readErr = s.store.readWorkflowStateUnlocked(scope.TenantID, scope.AccountID)
		return readErr
	}); lockErr != nil {
		return WorkflowExportResult{}, lockErr
	}

	tpl := buildExportWorkflowTemplate(scope, raw, wires, stored)
	yamlStr, sum, err := MarshalWorkflowYAML(tpl)
	if err != nil {
		return WorkflowExportResult{}, err
	}
	// Re-parse our own export as a round-trip invariant check.
	verified, err := ParseWorkflowYAML(yamlStr)
	if err != nil {
		return WorkflowExportResult{}, fmt.Errorf("verify exported workflow round-trip: %w", err)
	}
	return WorkflowExportResult{
		Filename:  WorkflowExportFilename,
		SHA256:    sum,
		SizeBytes: len(yamlStr),
		YAML:      yamlStr,
		Template:  verified,
	}, nil
}

// ImportWorkflow validates a .linger-workflow.yaml payload and atomically
// instantiates or updates the owner's Ops Canvas live handoff wires with
// full DAG acyclicity, visibility, and idempotency enforcement.
func (s *Service) ImportWorkflow(ctx context.Context, scope Scope, input WorkflowImportInput) (WorkflowImportResult, error) {
	if s == nil || s.reader == nil || s.store == nil || s.handoff == nil {
		return WorkflowImportResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return WorkflowImportResult{}, err
	}
	opID := strings.TrimSpace(input.OperationID)
	if opID != "" && (len(opID) > MaxOperationIDLength || !operationIDPattern.MatchString(opID)) {
		return WorkflowImportResult{}, fmt.Errorf("%w: operationId is invalid", ErrInvalidInput)
	}

	tpl, err := ParseWorkflowYAML(input.YAML)
	if err != nil {
		return WorkflowImportResult{}, err
	}
	normalizedYAML, tplSHA, err := MarshalWorkflowYAML(tpl)
	if err != nil {
		return WorkflowImportResult{}, err
	}

	raw, visibleNodes, err := s.loadVisibleState(ctx, scope)
	if err != nil {
		return WorkflowImportResult{}, err
	}

	// Resolve and authorize every step binding against caller's visible Ops Canvas nodes.
	stepByID := make(map[string]WorkflowStep, len(tpl.Steps))
	for _, st := range tpl.Steps {
		stepByID[st.ID] = st
	}
	bindings, err := resolveAndAuthorizeWorkflowBindings(tpl, input.StepBindings, visibleNodes)
	if err != nil {
		return WorkflowImportResult{}, err
	}

	reqHash := computeWorkflowImportHash(tplSHA, bindings, input.ReplaceExisting)

	// Build candidate wires for every declared handoff.
	specs := make([]candidateWireSpec, 0, len(tpl.Handoffs))
	for _, h := range tpl.Handoffs {
		srcEp, hasSrc := bindings[h.From]
		if !hasSrc || !srcEp.ValidSource() {
			return WorkflowImportResult{}, fmt.Errorf("%w: step %q must bind to a visible room, agent, or task", ErrNodeNotFound, h.From)
		}
		dstEp, hasDst := bindings[h.To]
		if !hasDst || !dstEp.ValidTarget() {
			return WorkflowImportResult{}, fmt.Errorf("%w: target step %q must bind to a visible room or agent", ErrNodeNotFound, h.To)
		}
		srcStep := stepByID[h.From]
		dstStep := stepByID[h.To]
		prompt := strings.TrimSpace(h.Prompt)
		if prompt == "" {
			prompt = dstStep.Prompt
		}
		if prompt == "" {
			prompt = srcStep.Prompt
		}
		prompt, err := validateHandoffPrompt(prompt)
		if err != nil {
			return WorkflowImportResult{}, err
		}
		// Defense-in-depth monotonic review gate: a handoff may add you_review,
		// never override and disable a source step's you_review: true.
		youReview := srcStep.YouReview || (h.YouReview != nil && *h.YouReview)
		sendBackLimit := clampSendBackLimit(srcStep.SendBackLimit)
		if h.SendBackLimit != nil {
			sendBackLimit = clampSendBackLimit(*h.SendBackLimit)
		}
		specs = append(specs, candidateWireSpec{
			handoff:       h,
			source:        srcEp.Normalize(),
			target:        dstEp.Normalize(),
			prompt:        prompt,
			youReview:     youReview,
			sendBackLimit: sendBackLimit,
			maxHops:       clampHandoffHops(h.MaxHops),
			handIn:        string(srcStep.HandIn),
		})
	}

	aliases := buildTargetCompletionAliases(raw)
	for _, sp := range specs {
		srcKey := sp.source.CanonicalNodeID()
		dstKey := sp.target.CanonicalNodeID()
		if srcKey == dstKey {
			return WorkflowImportResult{}, &WireCycleError{
				SelfLoop: true,
				Path:     []string{srcKey, dstKey},
			}
		}
		if containsString(aliases[dstKey], srcKey) {
			return WorkflowImportResult{}, &WireCycleError{
				SelfLoop: true,
				Path:     sanitizeCyclePathForCaller([]string{srcKey, dstKey, srcKey}, visibleNodes),
			}
		}
	}
	if err := validateUniqueCandidateWireSpecs(specs); err != nil {
		return WorkflowImportResult{}, err
	}

	var result WorkflowImportResult
	err = s.store.withWorkflowLockCtx(ctx, scope.TenantID, scope.AccountID, func() error {
		wfState, readWfErr := s.store.readWorkflowStateUnlocked(scope.TenantID, scope.AccountID)
		if readWfErr != nil {
			return readWfErr
		}

		// Idempotency check by (tenantId, accountId, operationId) for non-dry-run imports.
		if opID != "" && !input.DryRun {
			for _, rec := range wfState.ImportReceipts {
				if rec.OperationID != opID {
					continue
				}
				if rec.RequestHash != reqHash {
					return ErrIdempotencyConflict
				}
				ownedWires, listErr := s.handoff.ListWiresForAccountContext(ctx, scope)
				if listErr != nil {
					return listErr
				}
				filtered := filterWiresByIDs(ownedWires, rec.WireIDs)
				result = WorkflowImportResult{
					Template:         tpl,
					NormalizedYAML:   normalizedYAML,
					SHA256:           tplSHA,
					Wires:            filtered,
					CreatedWireCount: rec.CreatedWireCount,
					UpdatedWireCount: rec.UpdatedWireCount,
					RemovedWireCount: rec.RemovedWireCount,
					DryRun:           false,
					IdempotentReplay: true,
				}
				return nil
			}
		}

		return s.store.withWireLockCtx(ctx, scope.TenantID, func() error {
			lookupCtx, cancelLookup := s.handoff.withInLockLookupTimeout(ctx)
			defer cancelLookup()

			boundEndpoints := make([]HandoffEndpoint, 0, len(bindings)+len(specs)*2)
			for _, ep := range bindings {
				boundEndpoints = append(boundEndpoints, ep)
			}
			for _, sp := range specs {
				boundEndpoints = append(boundEndpoints, sp.source, sp.target)
			}
			if len(boundEndpoints) > 0 {
				authMap, authErr := s.handoff.authorizeEndpointsForMutation(lookupCtx, scope, visibleNodes, boundEndpoints...)
				if authErr != nil {
					return authErr
				}
				for _, ep := range boundEndpoints {
					if !authMap[ep.Normalize().CanonicalNodeID()] {
						return fmt.Errorf("%w: %s", ErrNodeNotFound, ep.Normalize().CanonicalNodeID())
					}
				}
			}

			wireState, readWireErr := s.store.readHandoffStateUnlocked(scope.TenantID)
			if readWireErr != nil {
				return readWireErr
			}
			now := s.now().UTC()

			reconciled, recErr := reconcileWorkflowImportWires(
				scope,
				tpl.ID,
				specs,
				wireState.Wires,
				wireState.DeletedTombstones,
				input.ReplaceExisting,
				now,
			)
			if recErr != nil {
				return recErr
			}

			// Validate acyclicity on the complete final graph so genuine cycles
			// fail closed atomically without false rejections on rewired DAGs.
			for _, w := range reconciled.nextWires {
				if w.AccountID != scope.AccountID || !w.Enabled || !containsString(reconciled.touchedIDs, w.WireID) {
					continue
				}
				if cycle, selfLoop := findWireCyclePath(reconciled.nextWires, w.WireID, w.Source.CanonicalNodeID(), w.Target.CanonicalNodeID(), aliases); len(cycle) > 0 {
					sanitizedPath, sanitizeErr := s.handoff.sanitizeCyclePath(lookupCtx, scope, cycle, visibleNodes)
					if sanitizeErr != nil {
						return sanitizeErr
					}
					return &WireCycleError{
						SelfLoop: selfLoop,
						Path:     sanitizedPath,
					}
				}
			}

			outWires := make([]HandoffWire, 0, len(reconciled.touchedIDs))
			for _, w := range reconciled.nextWires {
				if w.AccountID == scope.AccountID && containsString(reconciled.touchedIDs, w.WireID) {
					outWires = append(outWires, w.toDomain(scope.TenantID))
				}
			}
			sortHandoffWires(outWires)

			if !input.DryRun {
				// Capture prior handoff sidecar bytes under withWireLock BEFORE
				// writing so any failure while persisting the workflow sidecar
				// deterministically rolls back the handoff sidecar with zero
				// orphaned partial wires.
				var (
					priorWireBytes []byte
					hadPriorFile   bool
				)
				if s.store != nil && s.store.root != "" {
					rawPrior, readPriorErr := os.ReadFile(s.store.handoffWiresPath(scope.TenantID))
					switch {
					case readPriorErr == nil:
						priorWireBytes = rawPrior
						hadPriorFile = true
					case errors.Is(readPriorErr, os.ErrNotExist):
						hadPriorFile = false
					default:
						return fmt.Errorf("snapshot prior handoff wires before workflow import: %w", readPriorErr)
					}
				}

				wireState.Wires = reconciled.nextWires
				wireState.DeletedTombstones = reconciled.tombstones
				if writeErr := s.store.writeHandoffStateUnlocked(scope.TenantID, wireState); writeErr != nil {
					return writeErr
				}
				copiedTpl := tpl
				wfState.ActiveTemplate = &copiedTpl
				wfState.ActiveSHA256 = tplSHA
				wfState.StepBindings = cloneStepBindings(bindings)
				wfState.UpdatedAt = now
				if opID != "" {
					wfState.ImportReceipts = append(wfState.ImportReceipts, persistedWorkflowImportReceipt{
						OperationID:      opID,
						RequestHash:      reqHash,
						TemplateSHA256:   tplSHA,
						CreatedWireCount: reconciled.createdCount,
						UpdatedWireCount: reconciled.updatedCount,
						RemovedWireCount: reconciled.removedCount,
						WireIDs:          reconciled.touchedIDs,
						ImportedAt:       now,
					})
				}
				if writeErr := s.store.writeWorkflowStateUnlocked(scope.TenantID, scope.AccountID, wfState); writeErr != nil {
					if s.store != nil && s.store.root != "" {
						var rollbackErr error
						if hadPriorFile {
							rollbackErr = writeFileAtomic0600(s.store.handoffWiresPath(scope.TenantID), priorWireBytes)
						} else if rmErr := os.Remove(s.store.handoffWiresPath(scope.TenantID)); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
							rollbackErr = rmErr
						}
						if rollbackErr != nil {
							return errors.Join(writeErr, fmt.Errorf("rollback handoff wires after workflow write failure: %w", rollbackErr))
						}
					}
					return writeErr
				}
			}

			result = WorkflowImportResult{
				Template:         tpl,
				NormalizedYAML:   normalizedYAML,
				SHA256:           tplSHA,
				Wires:            outWires,
				CreatedWireCount: reconciled.createdCount,
				UpdatedWireCount: reconciled.updatedCount,
				RemovedWireCount: reconciled.removedCount,
				DryRun:           input.DryRun,
				IdempotentReplay: false,
			}
			return nil
		})
	})
	if err != nil {
		return WorkflowImportResult{}, err
	}

	if !input.DryRun && !result.IdempotentReplay && s.publisher != nil {
		s.publisher(ctx, scope.TenantID)
	}
	return result, nil
}

// DiffWorkflow computes a risk-tiered diff between previousYaml (or the
// caller's exported active Ops Canvas workflow when previousYaml is omitted)
// and nextYaml.
func (s *Service) DiffWorkflow(ctx context.Context, scope Scope, input WorkflowDiffInput) (WorkflowDiffResult, error) {
	if s == nil {
		return WorkflowDiffResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return WorkflowDiffResult{}, err
	}

	nextTpl, err := ParseWorkflowYAML(input.NextYAML)
	if err != nil {
		return WorkflowDiffResult{}, err
	}
	_, nextSHA, err := MarshalWorkflowYAML(nextTpl)
	if err != nil {
		return WorkflowDiffResult{}, err
	}

	var (
		prevTpl WorkflowTemplate
		prevSHA string
	)
	if strings.TrimSpace(input.PreviousYAML) != "" {
		prevTpl, err = ParseWorkflowYAML(input.PreviousYAML)
		if err != nil {
			return WorkflowDiffResult{}, err
		}
		_, prevSHA, err = MarshalWorkflowYAML(prevTpl)
		if err != nil {
			return WorkflowDiffResult{}, err
		}
	} else {
		exported, expErr := s.ExportWorkflow(ctx, scope)
		if expErr != nil {
			return WorkflowDiffResult{}, expErr
		}
		prevTpl = exported.Template
		prevSHA = exported.SHA256
	}

	return DiffWorkflowTemplates(prevTpl, nextTpl, prevSHA, nextSHA), nil
}

func resolveAndAuthorizeWorkflowBindings(
	tpl WorkflowTemplate,
	explicit map[string]HandoffEndpoint,
	visibleNodes map[string]Node,
) (map[string]HandoffEndpoint, error) {
	resolved := make(map[string]HandoffEndpoint, len(tpl.Steps))
	for _, st := range tpl.Steps {
		if ep, ok := explicit[st.ID]; ok {
			norm := ep.Normalize()
			if !norm.ValidSource() {
				return nil, fmt.Errorf("%w: stepBindings[%q] has invalid endpoint kind or id", ErrInvalidInput, st.ID)
			}
			if visibleNodes != nil {
				if _, vis := resolveVisibleEndpointNode(visibleNodes, norm); !vis {
					return nil, fmt.Errorf("%w: step %q bound to invisible node %s", ErrNodeNotFound, st.ID, norm.CanonicalNodeID())
				}
			}
			resolved[st.ID] = norm
			continue
		}
		if ep, ok := parseEndpointFromAssigneeHint(st.AssigneeHint); ok {
			if visibleNodes != nil {
				if _, vis := resolveVisibleEndpointNode(visibleNodes, ep); !vis {
					return nil, fmt.Errorf("%w: step %q assignee_hint references invisible node %s", ErrNodeNotFound, st.ID, ep.CanonicalNodeID())
				}
			}
			resolved[st.ID] = ep
		}
	}
	return resolved, nil
}

func parseEndpointFromAssigneeHint(hint string) (HandoffEndpoint, bool) {
	trimmed := strings.TrimSpace(hint)
	kindStr, id, ok := strings.Cut(trimmed, ":")
	if !ok {
		return HandoffEndpoint{}, false
	}
	ep := HandoffEndpoint{
		Kind: HandoffEndpointKind(strings.ToLower(strings.TrimSpace(kindStr))),
		ID:   strings.TrimSpace(id),
	}
	if !ep.ValidSource() {
		return HandoffEndpoint{}, false
	}
	return ep, true
}

func computeWorkflowImportHash(tplSHA string, bindings map[string]HandoffEndpoint, replaceExisting bool) string {
	keys := make([]string, 0, len(bindings))
	for k := range bindings {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	type pair struct {
		Step     string          `json:"step"`
		Endpoint HandoffEndpoint `json:"endpoint"`
	}
	ordered := make([]pair, 0, len(keys))
	for _, k := range keys {
		ordered = append(ordered, pair{Step: k, Endpoint: bindings[k].Normalize()})
	}
	payload, _ := json.Marshal(struct {
		SHA     string `json:"sha"`
		Bind    []pair `json:"bind"`
		Replace bool   `json:"replace"`
	}{
		SHA:     tplSHA,
		Bind:    ordered,
		Replace: replaceExisting,
	})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func cloneStepBindings(in map[string]HandoffEndpoint) map[string]HandoffEndpoint {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]HandoffEndpoint, len(in))
	for k, v := range in {
		out[k] = v.Normalize()
	}
	return out
}

func filterWiresByIDs(wires []HandoffWire, ids []string) []HandoffWire {
	if len(ids) == 0 {
		return []HandoffWire{}
	}
	set := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		set[id] = struct{}{}
	}
	out := make([]HandoffWire, 0, len(ids))
	for _, w := range wires {
		if _, ok := set[w.WireID]; ok {
			out = append(out, w)
		}
	}
	sortHandoffWires(out)
	return out
}
