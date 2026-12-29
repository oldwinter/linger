package opscanvas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

var canvasColorPattern = regexp.MustCompile(`^(?:[1-6]|#[0-9A-Fa-f]{6})$`)

type persistedLayoutEnvelope struct {
	SchemaVersion int    `json:"schemaVersion"`
	TenantID      string `json:"tenantId"`
	AccountID     string `json:"accountId"`
	Layout        Layout `json:"layout"`
}

type persistedQueueRule struct {
	RuleID         string          `json:"ruleId"`
	AccountID      string          `json:"accountId,omitempty"`
	HumanActorID   string          `json:"humanActorId,omitempty"`
	OperationID    string          `json:"operationId"`
	WaitForNodeID  string          `json:"waitForNodeId"`
	QueuedNodeID   string          `json:"queuedNodeId"`
	Status         QueueRuleStatus `json:"status"`
	Note           string          `json:"note,omitempty"`
	CreatedAt      time.Time       `json:"createdAt"`
	UpdatedAt      time.Time       `json:"updatedAt"`
	TriggeredAt    *time.Time      `json:"triggeredAt,omitempty"`
	CancelledAt    *time.Time      `json:"cancelledAt,omitempty"`
	ClaimToken     string          `json:"claimToken,omitempty"`
	ClaimOwner     string          `json:"claimOwner,omitempty"`
	ClaimExpiresAt *time.Time      `json:"claimExpiresAt,omitempty"`
}

type persistedQueueRulesEnvelope struct {
	SchemaVersion int                  `json:"schemaVersion"`
	TenantID      string               `json:"tenantId"`
	Rules         []persistedQueueRule `json:"rules"`
}

// sidecarStore persists per-tenant/account canvas layouts and per-tenant
// queue-after rules locally with 0700 directory, 0600 atomic file writes, and
// cross-process file locking (flock on POSIX, LockFileEx on Windows).
// When root is empty, layouts are kept in an in-memory map guarded by mu so
// GET/PUT parity and conditional CAS remain consistent even without disk storage.
type sidecarStore struct {
	root                       string
	mu                         sync.RWMutex
	memLayouts                 map[string]Layout
	fileLocksMu                sync.Mutex
	fileLocks                  map[string]*sync.Mutex
	layoutLocksMu              sync.Mutex
	layoutLocks                map[string]chan struct{}
	wireLocksMu                sync.Mutex
	wireLocks                  map[string]chan struct{}
	onLayoutLockBeforeFileLock func()
	onLayoutLockAcquiredHook   func()
}

func newSidecarStore(root string) *sidecarStore {
	return &sidecarStore{
		root:        strings.TrimSpace(root),
		memLayouts:  make(map[string]Layout),
		fileLocks:   make(map[string]*sync.Mutex),
		layoutLocks: make(map[string]chan struct{}),
		wireLocks:   make(map[string]chan struct{}),
	}
}

func (s *sidecarStore) layoutSemaphore(key string) chan struct{} {
	s.layoutLocksMu.Lock()
	defer s.layoutLocksMu.Unlock()
	if s.layoutLocks == nil {
		s.layoutLocks = make(map[string]chan struct{})
	}
	sem, ok := s.layoutLocks[key]
	if !ok {
		sem = make(chan struct{}, 1)
		s.layoutLocks[key] = sem
	}
	return sem
}

func (s *sidecarStore) pathMutex(key string) *sync.Mutex {
	s.fileLocksMu.Lock()
	defer s.fileLocksMu.Unlock()
	mu, ok := s.fileLocks[key]
	if !ok {
		mu = &sync.Mutex{}
		s.fileLocks[key] = mu
	}
	return mu
}

// withQueueLock serializes both concurrent goroutines in this process and
// concurrent TeamHub processes accessing tenantID's queue-after sidecar file.
func (s *sidecarStore) withQueueLock(tenantID string, fn func() error) error {
	if s == nil {
		return fn()
	}
	mu := s.pathMutex("queue:" + tenantID)
	mu.Lock()
	defer mu.Unlock()
	if s.root == "" {
		return fn()
	}
	return withExclusiveFileLock(s.queueRulesPath(tenantID), fn)
}

// withLayoutLock serializes writes to a (tenantID, accountID) layout file
// across goroutines and processes.
func (s *sidecarStore) withLayoutLock(tenantID, accountID string, fn func() error) error {
	return s.withLayoutLockCtx(context.Background(), tenantID, accountID, fn)
}

// withLayoutLockCtx serializes reads-check-writes on a (tenantID, accountID)
// layout file across goroutines, multiple *Service/*App instances sharing root,
// and separate OS processes while honoring ctx cancellation on both the
// in-process lock and the cross-process file lock.
func (s *sidecarStore) withLayoutLockCtx(ctx context.Context, tenantID, accountID string, fn func() error) error {
	if s == nil {
		return fn()
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	sem := s.layoutSemaphore("layout:" + tenantID + "\x00" + accountID)
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	runLocked := func() error {
		if s.onLayoutLockAcquiredHook != nil {
			s.onLayoutLockAcquiredHook()
		}
		return fn()
	}
	if s.root == "" {
		return runLocked()
	}
	if s.onLayoutLockBeforeFileLock != nil {
		s.onLayoutLockBeforeFileLock()
	}
	return withExclusiveFileLockCtx(ctx, s.layoutPath(tenantID, accountID), runLocked)
}

// DefaultLayout returns an empty normalized layout snapshot.
func DefaultLayout(now time.Time) Layout {
	return Layout{
		Version:   1,
		ViewMode:  ViewModeTopology,
		Nodes:     map[string]NodeGeometry{},
		Groups:    []GroupGeometry{},
		UpdatedAt: now.UTC(),
	}
}

func (s *sidecarStore) layoutPath(tenantID, accountID string) string {
	sum := sha256.Sum256([]byte("layout\x00" + tenantID + "\x00" + accountID))
	return filepath.Join(s.root, "layouts", hex.EncodeToString(sum[:])+".json")
}

func (s *sidecarStore) queueRulesPath(tenantID string) string {
	sum := sha256.Sum256([]byte("queue-rules\x00" + tenantID))
	return filepath.Join(s.root, "queue-rules", hex.EncodeToString(sum[:])+".json")
}

// LoadLayout returns the persisted layout for (tenantID, accountID), or a clean
// empty default when none has been saved yet.
func (s *sidecarStore) LoadLayout(tenantID, accountID string, now time.Time) (Layout, error) {
	if s == nil {
		return DefaultLayout(now), nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.root == "" {
		if saved, ok := s.memLayouts[tenantID+"\x00"+accountID]; ok {
			return normalizeStoredLayout(saved, now), nil
		}
		return DefaultLayout(now), nil
	}

	raw, err := os.ReadFile(s.layoutPath(tenantID, accountID))
	if errors.Is(err, os.ErrNotExist) {
		return DefaultLayout(now), nil
	}
	if err != nil {
		return Layout{}, fmt.Errorf("read ops canvas layout: %w", err)
	}
	var env persistedLayoutEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return Layout{}, fmt.Errorf("decode ops canvas layout: %w", err)
	}
	if env.TenantID != tenantID || env.AccountID != accountID {
		return DefaultLayout(now), nil
	}
	return normalizeStoredLayout(env.Layout, now), nil
}

// SaveLayout validates and atomically persists a layout file with 0600 mode.
func (s *sidecarStore) SaveLayout(tenantID, accountID string, input Layout, now time.Time) (Layout, error) {
	normalized, encoded, err := prepareEncodedLayout(tenantID, accountID, input, now)
	if err != nil {
		return Layout{}, err
	}
	if s == nil {
		return normalized, nil
	}
	if err := s.withLayoutLock(tenantID, accountID, func() error {
		return s.writePreparedLayoutLocked(tenantID, accountID, normalized, encoded)
	}); err != nil {
		return Layout{}, err
	}
	return cloneLayout(normalized), nil
}

func prepareEncodedLayout(tenantID, accountID string, input Layout, now time.Time) (Layout, []byte, error) {
	normalized, err := ValidateAndNormalizeLayout(input, now)
	if err != nil {
		return Layout{}, nil, err
	}
	env := persistedLayoutEnvelope{
		SchemaVersion: 1,
		TenantID:      tenantID,
		AccountID:     accountID,
		Layout:        normalized,
	}
	encoded, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return Layout{}, nil, fmt.Errorf("encode ops canvas layout: %w", err)
	}
	if len(encoded) > MaxLayoutBodyBytes*2 {
		return Layout{}, nil, ErrPayloadTooLarge
	}
	encoded = append(encoded, '\n')
	return normalized, encoded, nil
}

func (s *sidecarStore) writePreparedLayoutLocked(tenantID, accountID string, normalized Layout, encoded []byte) error {
	if s == nil {
		return nil
	}
	if s.root == "" {
		s.mu.Lock()
		if s.memLayouts == nil {
			s.memLayouts = make(map[string]Layout)
		}
		s.memLayouts[tenantID+"\x00"+accountID] = cloneLayout(normalized)
		s.mu.Unlock()
		return nil
	}
	return writeFileAtomic0600(s.layoutPath(tenantID, accountID), encoded)
}

// LoadQueueRulesLocked reads the tenant's queue-after rules; caller holds lock
// or calls via LoadQueueRules.
func (s *sidecarStore) LoadQueueRules(tenantID string) ([]QueueRule, error) {
	if s == nil || s.root == "" {
		return []QueueRule{}, nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.readQueueRulesUnlocked(tenantID)
}

func (s *sidecarStore) readQueueRulesUnlocked(tenantID string) ([]QueueRule, error) {
	if s == nil || s.root == "" {
		return []QueueRule{}, nil
	}
	raw, err := os.ReadFile(s.queueRulesPath(tenantID))
	if errors.Is(err, os.ErrNotExist) {
		return []QueueRule{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read ops canvas queue rules: %w", err)
	}
	var env persistedQueueRulesEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, fmt.Errorf("decode ops canvas queue rules: %w", err)
	}
	if env.TenantID != tenantID {
		return []QueueRule{}, nil
	}
	out := make([]QueueRule, 0, len(env.Rules))
	for _, r := range env.Rules {
		out = append(out, cloneQueueRule(QueueRule{
			RuleID:         r.RuleID,
			TenantID:       tenantID,
			AccountID:      r.AccountID,
			HumanActorID:   r.HumanActorID,
			OperationID:    r.OperationID,
			WaitForNodeID:  r.WaitForNodeID,
			QueuedNodeID:   r.QueuedNodeID,
			Status:         r.Status,
			Note:           r.Note,
			CreatedAt:      r.CreatedAt,
			UpdatedAt:      r.UpdatedAt,
			TriggeredAt:    r.TriggeredAt,
			CancelledAt:    r.CancelledAt,
			ClaimToken:     r.ClaimToken,
			ClaimOwner:     r.ClaimOwner,
			ClaimExpiresAt: r.ClaimExpiresAt,
		}))
	}
	return out, nil
}

func (s *sidecarStore) writeQueueRulesUnlocked(tenantID string, rules []QueueRule) error {
	if s == nil || s.root == "" {
		return nil
	}
	persisted := make([]persistedQueueRule, len(rules))
	for i := range rules {
		c := cloneQueueRule(rules[i])
		persisted[i] = persistedQueueRule{
			RuleID:         c.RuleID,
			AccountID:      c.AccountID,
			HumanActorID:   c.HumanActorID,
			OperationID:    c.OperationID,
			WaitForNodeID:  c.WaitForNodeID,
			QueuedNodeID:   c.QueuedNodeID,
			Status:         c.Status,
			Note:           c.Note,
			CreatedAt:      c.CreatedAt,
			UpdatedAt:      c.UpdatedAt,
			TriggeredAt:    c.TriggeredAt,
			CancelledAt:    c.CancelledAt,
			ClaimToken:     c.ClaimToken,
			ClaimOwner:     c.ClaimOwner,
			ClaimExpiresAt: c.ClaimExpiresAt,
		}
	}
	env := persistedQueueRulesEnvelope{
		SchemaVersion: 1,
		TenantID:      tenantID,
		Rules:         persisted,
	}
	encoded, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return fmt.Errorf("encode ops canvas queue rules: %w", err)
	}
	encoded = append(encoded, '\n')
	return writeFileAtomic0600(s.queueRulesPath(tenantID), encoded)
}

// ValidateAndNormalizeLayout checks geometry bounds, node/group limits, and
// redacts user-supplied group labels before persisting.
func ValidateAndNormalizeLayout(input Layout, now time.Time) (Layout, error) {
	if len(input.Nodes) > MaxLayoutNodes {
		return Layout{}, fmt.Errorf("%w: nodes count %d exceeds %d", ErrLayoutLimitExceeded, len(input.Nodes), MaxLayoutNodes)
	}
	if len(input.Groups) > MaxLayoutGroups {
		return Layout{}, fmt.Errorf("%w: groups count %d exceeds %d", ErrLayoutLimitExceeded, len(input.Groups), MaxLayoutGroups)
	}
	version := input.Version
	if version == 0 {
		version = 1
	}
	if version < 1 {
		return Layout{}, fmt.Errorf("%w: layout version must be >= 1", ErrInvalidInput)
	}
	viewMode := input.ViewMode
	if viewMode == "" {
		viewMode = ViewModeTopology
	}
	if !ValidViewMode(viewMode) {
		return Layout{}, fmt.Errorf("%w: unsupported viewMode %q", ErrInvalidInput, viewMode)
	}

	nodes := make(map[string]NodeGeometry, len(input.Nodes))
	for rawID, geom := range input.Nodes {
		nodeID := strings.TrimSpace(rawID)
		if !validOpaqueID(nodeID, MaxNodeIDLength) {
			return Layout{}, fmt.Errorf("%w: invalid layout node id", ErrInvalidInput)
		}
		if _, dup := nodes[nodeID]; dup {
			return Layout{}, fmt.Errorf("%w: duplicate layout node id %q", ErrInvalidInput, nodeID)
		}
		if err := validateFiniteRange(geom.X, MinCoord, MaxCoord, "x"); err != nil {
			return Layout{}, err
		}
		if err := validateFiniteRange(geom.Y, MinCoord, MaxCoord, "y"); err != nil {
			return Layout{}, err
		}
		if err := validateFiniteRange(geom.Width, MinNodeSize, MaxNodeSize, "width"); err != nil {
			return Layout{}, err
		}
		if err := validateFiniteRange(geom.Height, MinNodeSize, MaxNodeSize, "height"); err != nil {
			return Layout{}, err
		}
		nodes[nodeID] = NodeGeometry{
			X:      geom.X,
			Y:      geom.Y,
			Width:  geom.Width,
			Height: geom.Height,
		}
	}

	seenGroups := make(map[string]struct{}, len(input.Groups))
	groups := make([]GroupGeometry, 0, len(input.Groups))
	for _, g := range input.Groups {
		gid := strings.TrimSpace(g.ID)
		if !validOpaqueID(gid, 128) {
			return Layout{}, fmt.Errorf("%w: invalid group id", ErrInvalidInput)
		}
		if _, dup := seenGroups[gid]; dup {
			return Layout{}, fmt.Errorf("%w: duplicate group id %q", ErrInvalidInput, gid)
		}
		seenGroups[gid] = struct{}{}

		label := SanitizeSingleLine(g.Label, MaxTitleRunes)
		if label == "" {
			return Layout{}, fmt.Errorf("%w: group %q label is required", ErrInvalidInput, gid)
		}
		if err := validateFiniteRange(g.X, MinCoord, MaxCoord, "group.x"); err != nil {
			return Layout{}, err
		}
		if err := validateFiniteRange(g.Y, MinCoord, MaxCoord, "group.y"); err != nil {
			return Layout{}, err
		}
		if err := validateFiniteRange(g.Width, MinGroupSize, MaxGroupSize, "group.width"); err != nil {
			return Layout{}, err
		}
		if err := validateFiniteRange(g.Height, MinGroupSize, MaxGroupSize, "group.height"); err != nil {
			return Layout{}, err
		}
		color := strings.TrimSpace(g.Color)
		if color != "" && !canvasColorPattern.MatchString(color) {
			return Layout{}, fmt.Errorf("%w: invalid group color %q", ErrInvalidInput, color)
		}
		if len(g.NodeIDs) > MaxGroupNodeIDs {
			return Layout{}, fmt.Errorf("%w: group %q nodeIds exceeds %d", ErrLayoutLimitExceeded, gid, MaxGroupNodeIDs)
		}
		var nodeIDs []string
		if len(g.NodeIDs) > 0 {
			seenMembers := make(map[string]struct{}, len(g.NodeIDs))
			nodeIDs = make([]string, 0, len(g.NodeIDs))
			for _, member := range g.NodeIDs {
				id := strings.TrimSpace(member)
				if !validOpaqueID(id, MaxNodeIDLength) {
					return Layout{}, fmt.Errorf("%w: invalid group member node id", ErrInvalidInput)
				}
				if _, dup := seenMembers[id]; dup {
					continue
				}
				seenMembers[id] = struct{}{}
				nodeIDs = append(nodeIDs, id)
			}
			sort.Strings(nodeIDs)
		}
		groups = append(groups, GroupGeometry{
			ID:      gid,
			Label:   label,
			X:       g.X,
			Y:       g.Y,
			Width:   g.Width,
			Height:  g.Height,
			Color:   color,
			NodeIDs: nodeIDs,
		})
	}
	sort.Slice(groups, func(i, j int) bool {
		return groups[i].ID < groups[j].ID
	})

	var viewport *Viewport
	if input.Viewport != nil {
		if err := validateFiniteRange(input.Viewport.X, MinCoord, MaxCoord, "viewport.x"); err != nil {
			return Layout{}, err
		}
		if err := validateFiniteRange(input.Viewport.Y, MinCoord, MaxCoord, "viewport.y"); err != nil {
			return Layout{}, err
		}
		if err := validateFiniteRange(input.Viewport.Zoom, MinZoom, MaxZoom, "viewport.zoom"); err != nil {
			return Layout{}, err
		}
		vp := *input.Viewport
		viewport = &vp
	}

	return Layout{
		Version:   version,
		ViewMode:  viewMode,
		Nodes:     nodes,
		Groups:    groups,
		Viewport:  viewport,
		UpdatedAt: now.UTC(),
	}, nil
}

func normalizeStoredLayout(layout Layout, now time.Time) Layout {
	if layout.Version < 1 {
		layout.Version = 1
	}
	if !ValidViewMode(layout.ViewMode) {
		layout.ViewMode = ViewModeTopology
	}
	if layout.Nodes == nil {
		layout.Nodes = map[string]NodeGeometry{}
	}
	if layout.Groups == nil {
		layout.Groups = []GroupGeometry{}
	}
	if layout.UpdatedAt.IsZero() {
		layout.UpdatedAt = now.UTC()
	} else {
		layout.UpdatedAt = layout.UpdatedAt.UTC()
	}
	return cloneLayout(layout)
}

func cloneLayout(in Layout) Layout {
	out := Layout{
		Version:   in.Version,
		ViewMode:  in.ViewMode,
		Nodes:     make(map[string]NodeGeometry, len(in.Nodes)),
		Groups:    make([]GroupGeometry, len(in.Groups)),
		UpdatedAt: in.UpdatedAt.UTC(),
	}
	for k, v := range in.Nodes {
		out.Nodes[k] = v
	}
	for i, g := range in.Groups {
		copied := g
		if len(g.NodeIDs) > 0 {
			copied.NodeIDs = append([]string(nil), g.NodeIDs...)
		}
		out.Groups[i] = copied
	}
	if in.Viewport != nil {
		vp := *in.Viewport
		out.Viewport = &vp
	}
	return out
}

func cloneQueueRule(in QueueRule) QueueRule {
	out := in
	out.CreatedAt = in.CreatedAt.UTC()
	out.UpdatedAt = in.UpdatedAt.UTC()
	if in.TriggeredAt != nil {
		ts := in.TriggeredAt.UTC()
		out.TriggeredAt = &ts
	}
	if in.CancelledAt != nil {
		ts := in.CancelledAt.UTC()
		out.CancelledAt = &ts
	}
	if in.ClaimExpiresAt != nil {
		ts := in.ClaimExpiresAt.UTC()
		out.ClaimExpiresAt = &ts
	}
	return out
}

func validateFiniteRange(v, minVal, maxVal float64, field string) error {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return fmt.Errorf("%w: %s must be finite", ErrInvalidInput, field)
	}
	if v < minVal || v > maxVal {
		return fmt.Errorf("%w: %s out of bounds [%g, %g]", ErrInvalidInput, field, minVal, maxVal)
	}
	return nil
}

func validOpaqueID(id string, maxLen int) bool {
	if id == "" || len(id) > maxLen {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if c < 0x20 || c == 0x7f || c == '\r' || c == '\n' {
			return false
		}
	}
	return true
}

// writeFileAtomic0600 writes data to a temporary sibling file with 0600 mode,
// calls fsync before renaming into place, and syncs the parent directory.
func writeFileAtomic0600(targetPath string, data []byte) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create ops canvas storage dir: %w", err)
	}

	tmpFile, err := os.CreateTemp(dir, ".ops-canvas-*.tmp")
	if err != nil {
		return fmt.Errorf("create ops canvas temp file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("chmod ops canvas temp file: %w", err)
	}
	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("write ops canvas temp file: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("fsync ops canvas temp file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close ops canvas temp file: %w", err)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("atomic rename ops canvas file: %w", err)
	}
	cleanup = false
	_ = os.Chmod(targetPath, 0o600)
	syncDirectoryBestEffort(dir)
	return nil
}

func syncDirectoryBestEffort(dir string) {
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = f.Sync()
	_ = f.Close()
}
