package opscanvas

import (
	"context"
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

func (s *sidecarStore) workflowLockChan(tenantID, accountID string) chan struct{} {
	key := "workflow:" + tenantID + "\x00" + accountID
	s.wireLocksMu.Lock()
	defer s.wireLocksMu.Unlock()
	if s.wireLocks == nil {
		s.wireLocks = make(map[string]chan struct{})
	}
	ch, ok := s.wireLocks[key]
	if !ok {
		ch = make(chan struct{}, 1)
		s.wireLocks[key] = ch
	}
	return ch
}

func (s *sidecarStore) withWorkflowLockCtx(ctx context.Context, tenantID, accountID string, fn func() error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if s == nil {
		return fn()
	}
	lockCh := s.workflowLockChan(tenantID, accountID)
	select {
	case lockCh <- struct{}{}:
		defer func() { <-lockCh }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.root == "" {
		return fn()
	}
	return withExclusiveFileLockCtx(ctx, s.workflowTemplatePath(tenantID, accountID), func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		return fn()
	})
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
