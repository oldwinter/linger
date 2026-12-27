package opscanvas

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"
)

const maxWorkflowImportReceiptsRetained = 100

type persistedWorkflowImportReceipt struct {
	OperationID      string    `json:"operationId"`
	RequestHash      string    `json:"requestHash"`
	TemplateSHA256   string    `json:"templateSha256"`
	CreatedWireCount int       `json:"createdWireCount"`
	UpdatedWireCount int       `json:"updatedWireCount"`
	RemovedWireCount int       `json:"removedWireCount"`
	WireIDs          []string  `json:"wireIds"`
	ImportedAt       time.Time `json:"importedAt"`
}

type persistedWorkflowState struct {
	SchemaVersion  int                              `json:"schemaVersion"`
	TenantID       string                           `json:"tenantId"`
	AccountID      string                           `json:"accountId"`
	ActiveTemplate *WorkflowTemplate                `json:"activeTemplate,omitempty"`
	ActiveSHA256   string                           `json:"activeSha256,omitempty"`
	StepBindings   map[string]HandoffEndpoint       `json:"stepBindings,omitempty"`
	ImportReceipts []persistedWorkflowImportReceipt `json:"importReceipts,omitempty"`
	UpdatedAt      time.Time                        `json:"updatedAt"`
}

func (s *sidecarStore) workflowTemplatePath(tenantID, accountID string) string {
	sum := sha256.Sum256([]byte("workflow-template\x00" + tenantID + "\x00" + accountID))
	return filepath.Join(s.root, "workflow-templates", hex.EncodeToString(sum[:])+".json")
}

func (s *sidecarStore) withWorkflowLock(tenantID, accountID string, fn func() error) error {
	if s == nil {
		return fn()
	}
	mu := s.pathMutex("workflow:" + tenantID + "\x00" + accountID)
	mu.Lock()
	defer mu.Unlock()
	if s.root == "" {
		return fn()
	}
	return withExclusiveFileLock(s.workflowTemplatePath(tenantID, accountID), fn)
}

func (s *sidecarStore) readWorkflowStateUnlocked(tenantID, accountID string) (persistedWorkflowState, error) {
	empty := persistedWorkflowState{
		SchemaVersion: 1,
		TenantID:      tenantID,
		AccountID:     accountID,
	}
	if s == nil || s.root == "" {
		return empty, nil
	}
	raw, err := os.ReadFile(s.workflowTemplatePath(tenantID, accountID))
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return persistedWorkflowState{}, fmt.Errorf("read ops canvas workflow template: %w", err)
	}
	var env persistedWorkflowState
	if err := json.Unmarshal(raw, &env); err != nil {
		return persistedWorkflowState{}, fmt.Errorf("decode ops canvas workflow template: %w", err)
	}
	if env.TenantID != tenantID || env.AccountID != accountID {
		return empty, nil
	}
	return env, nil
}

func (s *sidecarStore) writeWorkflowStateUnlocked(tenantID, accountID string, state persistedWorkflowState) error {
	if s == nil || s.root == "" {
		return nil
	}
	state.SchemaVersion = 1
	state.TenantID = tenantID
	state.AccountID = accountID
	if len(state.ImportReceipts) > maxWorkflowImportReceiptsRetained {
		sort.Slice(state.ImportReceipts, func(i, j int) bool {
			if !state.ImportReceipts[i].ImportedAt.Equal(state.ImportReceipts[j].ImportedAt) {
				return state.ImportReceipts[i].ImportedAt.After(state.ImportReceipts[j].ImportedAt)
			}
			return state.ImportReceipts[i].OperationID > state.ImportReceipts[j].OperationID
		})
		state.ImportReceipts = state.ImportReceipts[:maxWorkflowImportReceiptsRetained]
	}
	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return fmt.Errorf("encode ops canvas workflow template: %w", err)
	}
	encoded = append(encoded, '\n')
	return writeFileAtomic0600(s.workflowTemplatePath(tenantID, accountID), encoded)
}
