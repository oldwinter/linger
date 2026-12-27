package lingercontext

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
)

var (
	// ErrContextConflict reports a Context that is not at the named View or
	// belongs to another owner.
	ErrContextConflict = errors.New("Context View conflicts with retained state")
	// ErrContextViewInstanceConflict reports a retained Context View owned by a
	// different (or unowned vs instanced) Assistant Workspaces instance.
	ErrContextViewInstanceConflict = errors.New("Context View belongs to another instance")
	// ErrContextClosed reports a call after the store closed.
	ErrContextClosed = errors.New("Context View store is closed")
	// ErrContextStorage wraps the SQLite cause of a failed View store operation.
	ErrContextStorage = errors.New("Context View store read failed")
	// ErrContextStorageBusy reports transient SQLite lock contention
	// (SQLITE_BUSY or SQLITE_LOCKED) that may succeed once the writer lock clears.
	ErrContextStorageBusy = errors.New("Context View store is temporarily busy")
)

func contextInstanceConflict() error {
	return fmt.Errorf("%w: %w", ErrContextConflict, ErrContextViewInstanceConflict)
}

type legacyUnownedInstanceConflictError struct {
	err error
}

func (e legacyUnownedInstanceConflictError) Error() string { return e.err.Error() }
func (e legacyUnownedInstanceConflictError) Unwrap() error { return e.err }

// IsLegacyUnownedInstanceConflict reports whether err is an
// ErrContextViewInstanceConflict caused specifically by an unowned
// pre-instance-isolation row (empty instance_id) encountered by an instanced
// ViewStore. Conflicts against rows owned by another non-empty instance (or
// instanced rows seen by an uninstanced store) return false.
func IsLegacyUnownedInstanceConflict(err error) bool {
	var legacyErr legacyUnownedInstanceConflictError
	return errors.As(err, &legacyErr)
}

func contextInstanceConflictFor(record ViewRecord, storeInstanceID, requestRunnerID, requestTenantID string) error {
	err := contextInstanceConflict()
	if strings.TrimSpace(storeInstanceID) == "" || strings.TrimSpace(record.InstanceID) != "" {
		return err
	}
	if runnerID := strings.TrimSpace(requestRunnerID); runnerID != "" && strings.TrimSpace(record.View.RunnerID) != runnerID {
		return err
	}
	if tenantID := strings.TrimSpace(requestTenantID); tenantID != "" && strings.TrimSpace(record.View.TenantID) != tenantID {
		return err
	}
	return legacyUnownedInstanceConflictError{err: err}
}

// viewReadError keeps a storage failure distinct from a missing View. Reporting
// a SQLite error as a conflict made a Run look like a permanent business
// refusal and lost its cause.
func viewReadError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return contextConflict("the Context has no retained View")
	}
	if errors.Is(err, ErrProjectionRecoveryRequired) || errors.Is(err, ErrContextConflict) {
		return err
	}
	return fmt.Errorf("%w: %w", ErrContextStorage, err)
}

// ErrInputDownloadUnavailable marks a View that could not be fetched now: the
// Agent Service, TeamHub or the network failed, or a source changed after the
// manifest named it. A later attempt with the same or a newer View may pass.
var ErrInputDownloadUnavailable = errors.New("Context file download temporarily unavailable")

// View is one Context's content as its manifest names it. ViewDigest is the
// SHA-256 of the manifest bytes the Agent Service served; it is the View's
// only identity.
type View struct {
	TenantID            string           `json:"tenant_id"`
	RunnerID            string           `json:"runner_id"`
	AgentID             string           `json:"agent_id"`
	WorkspaceGrantID    string           `json:"workspace_grant_id"`
	ExecutionContextKey string           `json:"execution_context_key"`
	RuntimeInstanceID   string           `json:"runtime_instance_id"`
	ViewDigest          string           `json:"view_digest"`
	SharedTaskScope     *SharedTaskScope `json:"shared_task_scope,omitempty"`
	Mappings            []Mapping        `json:"mappings,omitempty"`
}

type Mapping struct {
	Kind       string      `json:"kind"`
	TargetPath string      `json:"target_path"`
	Access     string      `json:"access"`
	Files      []FileInput `json:"files"`
}

type FileInput struct {
	RelativePath string `json:"relative_path"`
	MediaType    string `json:"media_type"`
	SizeBytes    int64  `json:"size_bytes"`
	SHA256       string `json:"sha256"`
	Executable   bool   `json:"executable,omitempty"`
	// source is a verified local copy, such as an extracted Skill package
	// file; without one the file is fetched from the View's content URL.
	source string
}

type ViewRecord struct {
	View                    View
	WorkspacePath           string
	VisibleWorkspacePath    string
	VisibleWorkspacePending bool
	InstanceID              string
	Unready                 bool
	Pending                 *pendingProjection
}

// EffectiveWorkspacePath returns the Context's user-visible workspace directory
// when bound, falling back to its internal Context View workspace otherwise.
func (r ViewRecord) EffectiveWorkspacePath() string {
	if strings.TrimSpace(r.VisibleWorkspacePath) != "" {
		return r.VisibleWorkspacePath
	}
	return r.WorkspacePath
}

func effectiveWorkspacePath(internalWorkspace, visibleWorkspace string) string {
	if strings.TrimSpace(visibleWorkspace) != "" {
		return visibleWorkspace
	}
	return internalWorkspace
}

// AgentContextSnapshot summarizes one retained Context View row for read-only
// storage inspection and legacy output migration.
type AgentContextSnapshot struct {
	ExecutionContextKey  string
	AgentID              string
	WorkspacePath        string
	VisibleWorkspacePath string
}

// ViewRef is the wire reference an Operation names its View by.
type ViewRef struct {
	ViewDigest string `json:"view_digest"`
}

// ViewRequest names the View one Operation of a Context needs.
type ViewRequest struct {
	TenantID            string
	RunnerID            string
	AgentID             string
	WorkspaceGrantID    string
	ExecutionContextKey string
	RuntimeInstanceID   string
	ViewDigest          string
}

// ContentSource is where a View's content comes from: the manifest and its
// files from the Agent Service, and Skill packages from TeamHub.
type ContentSource struct {
	// ContentURL is the current connection's context_content_url.
	ContentURL string
	// FetchSkillPackage downloads one Skill package archive with the Agent's
	// TeamHub credential.
	FetchSkillPackage func(ctx context.Context, manifestID string) (io.ReadCloser, error)
}

const maxManifestBytes = 16 << 20

var (
	viewDigestPattern  = regexp.MustCompile(`^[a-f0-9]{64}$`)
	packageNamePattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
	manifestIDPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
)

type ViewStore struct {
	db         *sql.DB
	path       string
	root       string
	httpClient *http.Client
	logger     *slog.Logger
	now        func() time.Time
	mu         sync.Mutex
	closed     bool
	// ensureMu serializes Ensure per Context, so one fetch serves concurrent
	// contextDirMu serializes creation of a brand-new context hash directory +
	// its initial .generation-* lease in materialize against empty-orphan
	// deletion during asynchronous RunStartupMaintenance so concurrent Ensure
	// calls never hit ENOENT on an empty context root.
	contextDirMu sync.Mutex
	// Operations of that Context, and tracks in-flight keys for hygiene.
	ensureMu       sync.Mutex
	ensureLocks    map[string]*sync.Mutex
	inFlightEnsure map[string]int
	// verifiedMu guards the verified-file cache and its read counter. Downloads
	// run without mu, so digest checks can run concurrently for different keys.
	verifiedMu                  sync.Mutex
	verifiedProjectionFiles     map[string]verifiedProjectionFile
	projectionDigestReads       uint64
	projectionFault             func(projectionMutationKind) error
	projectionSyncDir           func(*os.Root, string) error
	warm                        downloadWarmer
	shared                      sharedTaskState
	skills                      skillPackageCache
	connectedMu                 sync.Mutex
	connected                   time.Time
	instanceID                  string
	assistantWorkspaceResolver  func(agentID string) (string, error)
	assistantWorkspaceValidator func(dir string) error
	visibleCommitFault          func() error
	adoptBusyMaxAttempts        int
	adoptBusyInitialWait        time.Duration
	adoptBusyMaxWait            time.Duration
	adoptSQLiteBusyTimeout      time.Duration
}

// SetInstanceID binds this ViewStore to an active desktop/home instance ID.
// Newly written Context Views persist this instance ID and AgentContextSnapshots
// filters exclusively to rows owned by this instance when non-empty (P1-01).
func (s *ViewStore) SetInstanceID(instanceID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.instanceID = strings.TrimSpace(instanceID)
}

// LegacyInstanceOwner names the authenticated Computer and Tenant scope whose
// pre-instance-isolation (empty instance_id) Context Views belong to this
// Daemon instance when upgrading from v0.11.0 or earlier to v0.12.x.
type LegacyInstanceOwner struct {
	RunnerID  string
	TenantIDs []string
}

const (
	defaultAdoptBusyMaxAttempts   = 8
	defaultAdoptBusyInitialWait   = 25 * time.Millisecond
	defaultAdoptBusyMaxWait       = 250 * time.Millisecond
	defaultAdoptSQLiteBusyTimeout = 25 * time.Millisecond
)

type adoptLegacyConfig struct {
	instanceID        string
	maxAttempts       int
	initialWait       time.Duration
	maxWait           time.Duration
	sqliteBusyTimeout time.Duration
}

// AdoptLegacyInstanceViews atomically claims pre-instance-isolation Context
// Views (empty instance_id) owned by owner.RunnerID and any tenant in
// owner.TenantIDs into this ViewStore's active instance ID.
//
// Transient SQLite lock contention (SQLITE_BUSY / SQLITE_LOCKED) is retried
// with bounded exponential backoff while respecting ctx cancellation and
// capping each per-attempt SQLite busy_timeout without holding s.mu so
// read-only queries such as AgentContextSnapshots are never stalled. If lock
// contention persists past the retry budget, the returned error wraps
// ErrContextStorage and ErrContextStorageBusy (never ErrContextConflict).
//
// Adoption is strictly fail-closed:
//   - If this ViewStore has no non-empty instance ID, nothing is modified.
//   - If owner.RunnerID is empty or owner.TenantIDs contains no non-empty
//     tenant ID, nothing is modified.
//   - Rows already owned by another non-empty instance ID are never modified.
//   - For any (runner_id, tenant_id) pair that already has a row owned by a
//     different non-empty instance ID, unowned rows for that pair are left
//     untouched so a foreign instance sharing StateDirectory cannot claim them.
func (s *ViewStore) AdoptLegacyInstanceViews(ctx context.Context, owner LegacyInstanceOwner) (int64, error) {
	cfg, err := s.adoptLegacyConfig()
	if err != nil {
		return 0, err
	}
	runnerID := strings.TrimSpace(owner.RunnerID)
	tenants := dedupeNonEmptyStrings(owner.TenantIDs)
	if cfg.instanceID == "" || runnerID == "" || len(tenants) == 0 {
		return 0, nil
	}
	wait := cfg.initialWait
	for attempt := 1; attempt <= cfg.maxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		adopted, err := s.adoptLegacyInstanceViewsOnce(ctx, cfg.instanceID, runnerID, tenants, cfg.sqliteBusyTimeout)
		if err == nil {
			return adopted, nil
		}
		if errors.Is(err, ErrContextClosed) || s.isClosed() {
			return 0, ErrContextClosed
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return 0, err
		}
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		if isSQLiteLockError(err) {
			if attempt < cfg.maxAttempts {
				sleepFor := wait
				if deadline, ok := ctx.Deadline(); ok {
					remaining := time.Until(deadline)
					if remaining <= 0 {
						return 0, context.DeadlineExceeded
					}
					if remaining < sleepFor {
						sleepFor = remaining
					}
				}
				timer := time.NewTimer(sleepFor)
				select {
				case <-ctx.Done():
					timer.Stop()
					return 0, ctx.Err()
				case <-timer.C:
				}
				wait = min(wait*2, cfg.maxWait)
				continue
			}
			_ = s.observeStorage(ctx, "adopt_legacy_instance_views", err)
			return 0, fmt.Errorf("%w: %w: %w", ErrContextStorage, ErrContextStorageBusy, err)
		}
		_ = s.observeStorage(ctx, "adopt_legacy_instance_views", err)
		return 0, fmt.Errorf("%w: %w", ErrContextStorage, err)
	}
	return 0, nil
}

func (s *ViewStore) adoptLegacyConfig() (adoptLegacyConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return adoptLegacyConfig{}, ErrContextClosed
	}
	cfg := adoptLegacyConfig{
		instanceID:        strings.TrimSpace(s.instanceID),
		maxAttempts:       s.adoptBusyMaxAttempts,
		initialWait:       s.adoptBusyInitialWait,
		maxWait:           s.adoptBusyMaxWait,
		sqliteBusyTimeout: s.adoptSQLiteBusyTimeout,
	}
	if cfg.maxAttempts <= 0 {
		cfg.maxAttempts = defaultAdoptBusyMaxAttempts
	}
	if cfg.initialWait <= 0 {
		cfg.initialWait = defaultAdoptBusyInitialWait
	}
	if cfg.maxWait <= 0 {
		cfg.maxWait = defaultAdoptBusyMaxWait
	}
	if cfg.sqliteBusyTimeout <= 0 {
		cfg.sqliteBusyTimeout = defaultAdoptSQLiteBusyTimeout
	}
	return cfg, nil
}

func (s *ViewStore) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func (s *ViewStore) adoptLegacyInstanceViewsOnce(
	ctx context.Context,
	inst string,
	runnerID string,
	tenants []string,
	maxBusyTimeout time.Duration,
) (int64, error) {
	if s.isClosed() {
		return 0, ErrContextClosed
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	conn, err := s.db.Conn(ctx)
	if err != nil {
		if s.isClosed() || errors.Is(err, sql.ErrConnDone) {
			return 0, ErrContextClosed
		}
		return 0, err
	}
	defer func() { _ = conn.Close() }()

	// Fast WAL read pre-check avoids taking a SQLite write lock when there are
	// no adoptable unowned rows for this authenticated owner.
	hasAdoptable, err := hasAdoptableLegacyViews(ctx, conn, inst, runnerID, tenants)
	if err != nil {
		return 0, err
	}
	if !hasAdoptable {
		return 0, nil
	}

	busyTimeoutMs, err := boundedAdoptBusyTimeoutMs(ctx, maxBusyTimeout)
	if err != nil {
		return 0, err
	}
	pragmaCtx := context.WithoutCancel(ctx)
	prevTimeoutMs, err := readConnectionBusyTimeout(pragmaCtx, conn)
	if err != nil {
		return 0, err
	}
	effectiveMs := busyTimeoutMs
	if prevTimeoutMs >= 0 && prevTimeoutMs < effectiveMs {
		effectiveMs = prevTimeoutMs
	}
	if effectiveMs != prevTimeoutMs {
		if err := setConnectionBusyTimeout(pragmaCtx, conn, effectiveMs); err != nil {
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
			return 0, err
		}
		defer func() {
			// Restore the pooled connection's original busy_timeout before
			// returning it to the pool; if restoration fails, discard the
			// connection so mutated pragma state never leaks.
			if restoreErr := setConnectionBusyTimeout(pragmaCtx, conn, prevTimeoutMs); restoreErr != nil {
				_ = conn.Raw(func(any) error { return driver.ErrBadConn })
			}
		}()
	}

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	const adoptQuery = `UPDATE context_views_v3
		SET instance_id = ?
		WHERE instance_id = ''
			AND CASE WHEN json_valid(view_json) THEN json_extract(view_json, '$.runner_id') END = ?
			AND CASE WHEN json_valid(view_json) THEN json_extract(view_json, '$.tenant_id') END = ?
			AND NOT EXISTS (
				SELECT 1
				FROM context_views_v3 existing
				WHERE existing.instance_id <> ''
					AND existing.instance_id <> ?
					AND CASE WHEN json_valid(existing.view_json) THEN json_extract(existing.view_json, '$.runner_id') END = ?
					AND CASE WHEN json_valid(existing.view_json) THEN json_extract(existing.view_json, '$.tenant_id') END = ?
			)`
	var adopted int64
	for _, tenantID := range tenants {
		res, err := tx.ExecContext(ctx, adoptQuery, inst, runnerID, tenantID, inst, runnerID, tenantID)
		if err != nil {
			return 0, err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return 0, err
		}
		adopted += n
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return adopted, nil
}

func hasAdoptableLegacyViews(ctx context.Context, conn *sql.Conn, inst, runnerID string, tenants []string) (bool, error) {
	const checkQuery = `SELECT 1
		FROM context_views_v3
		WHERE instance_id = ''
			AND CASE WHEN json_valid(view_json) THEN json_extract(view_json, '$.runner_id') END = ?
			AND CASE WHEN json_valid(view_json) THEN json_extract(view_json, '$.tenant_id') END = ?
			AND NOT EXISTS (
				SELECT 1
				FROM context_views_v3 existing
				WHERE existing.instance_id <> ''
					AND existing.instance_id <> ?
					AND CASE WHEN json_valid(existing.view_json) THEN json_extract(existing.view_json, '$.runner_id') END = ?
					AND CASE WHEN json_valid(existing.view_json) THEN json_extract(existing.view_json, '$.tenant_id') END = ?
			)
		LIMIT 1`
	for _, tenantID := range tenants {
		var marker int
		err := conn.QueryRowContext(ctx, checkQuery, runnerID, tenantID, inst, runnerID, tenantID).Scan(&marker)
		if err == nil {
			return true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
	}
	return false, nil
}

func boundedAdoptBusyTimeoutMs(ctx context.Context, maxBusyTimeout time.Duration) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	budget := maxBusyTimeout
	if budget <= 0 {
		budget = defaultAdoptSQLiteBusyTimeout
	}
	if deadline, ok := ctx.Deadline(); ok {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return 0, context.DeadlineExceeded
		}
		if remaining < budget {
			budget = remaining
		}
	}
	return budget.Milliseconds(), nil
}

func readConnectionBusyTimeout(ctx context.Context, conn *sql.Conn) (int64, error) {
	var timeoutMs int64
	if err := conn.QueryRowContext(ctx, `PRAGMA busy_timeout`).Scan(&timeoutMs); err != nil {
		return 0, err
	}
	return timeoutMs, nil
}

func setConnectionBusyTimeout(ctx context.Context, conn *sql.Conn, timeoutMs int64) error {
	if timeoutMs < 0 {
		timeoutMs = 0
	}
	_, err := conn.ExecContext(ctx, "PRAGMA busy_timeout = "+strconv.FormatInt(timeoutMs, 10))
	return err
}

func dedupeNonEmptyStrings(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		trimmed := strings.TrimSpace(value)
		if trimmed == "" {
			continue
		}
		if _, exists := seen[trimmed]; exists {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}

// SetAssistantWorkspaceResolver wires the resolver used when creating a brand
// new Execution Context to bind the assistant's user-visible workspace folder.
// Existing contexts retain their previously bound path unchanged.
func (s *ViewStore) SetAssistantWorkspaceResolver(resolver func(agentID string) (string, error)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.assistantWorkspaceResolver = resolver
}

// SetAssistantWorkspaceValidator wires the validator/recreator used on same-
// digest reuse when an already-bound visible workspace directory disappeared
// externally and needs to be safely restored without rebinding to a new path.
func (s *ViewStore) SetAssistantWorkspaceValidator(validator func(dir string) error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.assistantWorkspaceValidator = validator
}

// AgentContextSnapshots returns a read-only point-in-time list of retained
// Context Views and their bound workspace paths for storage inspection. Rows
// are always filtered strictly by exact instance_id match (including empty ""
// for uninstanced stores) so shared StateDirectories never leak contexts across
// instances or between uninstanced and instanced stores (P1-01).
func (s *ViewStore) AgentContextSnapshots(ctx context.Context) ([]AgentContextSnapshot, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, ErrContextClosed
	}
	inst := strings.TrimSpace(s.instanceID)
	s.mu.Unlock()
	rows, err := s.db.QueryContext(ctx, `SELECT cv.execution_context_key, cv.view_json, cv.workspace_path,
		CASE WHEN av.status = 'bound' THEN av.visible_workspace_path ELSE '' END
		FROM context_views_v3 cv
		LEFT JOIN assistant_visible_workspaces av ON av.execution_context_key = cv.execution_context_key
		WHERE cv.instance_id = ?`, inst)
	if err != nil {
		if s.isClosed() || errors.Is(err, sql.ErrConnDone) {
			return nil, ErrContextClosed
		}
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []AgentContextSnapshot
	for rows.Next() {
		var key, viewJSON, wsPath, visPath string
		if scanErr := rows.Scan(&key, &viewJSON, &wsPath, &visPath); scanErr != nil {
			return nil, scanErr
		}
		var v struct {
			AgentID string `json:"agent_id"`
		}
		if json.Unmarshal([]byte(viewJSON), &v) != nil || v.AgentID == "" {
			continue
		}
		out = append(out, AgentContextSnapshot{
			ExecutionContextKey:  key,
			AgentID:              v.AgentID,
			WorkspacePath:        wsPath,
			VisibleWorkspacePath: visPath,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func OpenViewStore(path, root string, client *http.Client) (*ViewStore, error) {
	return openViewStoreWithOptions(path, root, client, defaultDownloadWarm, false)
}

// OpenViewStoreDeferredMaintenance opens the Context View store without running
// synchronous startup disk sweep or SQLite VACUUM hygiene so the caller can
// bind control sockets first and run RunStartupMaintenance asynchronously.
func OpenViewStoreDeferredMaintenance(path, root string, client *http.Client) (*ViewStore, error) {
	return openViewStoreWithOptions(path, root, client, defaultDownloadWarm, true)
}

func openViewStore(path, root string, client *http.Client, warm downloadWarmSettings) (*ViewStore, error) {
	return openViewStoreWithOptions(path, root, client, warm, false)
}

func openViewStoreWithOptions(path, root string, client *http.Client, warm downloadWarmSettings, deferStartupMaintenance bool) (*ViewStore, error) {
	if !filepath.IsAbs(root) {
		return nil, errors.New("Context View store requires an absolute root")
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, err
	}
	db, err := sqlitedb.Open(path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := initializeViewSchema(db, filepath.Clean(root)); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := initializeSharedTaskSchema(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	// Workspaces hold independent copies of their Skill files, so the package
	// cache only saves downloads within one Daemon process; clearing it here
	// drops crashed staging directories and package versions no View needs.
	skillPackages := filepath.Join(root, ".skill-packages")
	if err := removeGeneration(skillPackages); err != nil {
		_ = db.Close()
		return nil, err
	}
	if client == nil {
		client = defaultViewHTTPClient()
	}
	store := &ViewStore{
		db: db, path: path, root: root, httpClient: client, logger: slog.Default(), now: time.Now,
		ensureLocks:             make(map[string]*sync.Mutex),
		inFlightEnsure:          make(map[string]int),
		verifiedProjectionFiles: make(map[string]verifiedProjectionFile), connected: time.Now(),
		skills: skillPackageCache{root: skillPackages, locks: make(map[string]*sync.Mutex)},
	}
	if !deferStartupMaintenance {
		store.RunStartupMaintenance(context.Background())
	}
	store.startDownloadWarmer(warm)
	return store, nil
}

// RunStartupMaintenance executes the startup Context View staging/orphan sweep
// and shared-task link hygiene/VACUUM pass. Safe to call asynchronously after
// OpenViewStoreDeferredMaintenance and respects ctx cancellation and Close().
func (s *ViewStore) RunStartupMaintenance(ctx context.Context) {
	if s == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return
	}
	if _, sweepErr := s.sweepContextViewsStartupSafe(ctx); sweepErr != nil && !errors.Is(sweepErr, ErrContextClosed) && !errors.Is(sweepErr, context.Canceled) {
		s.logger.Warn("runner.context_view.startup_sweep_failed", "error", sweepErr)
	}
	if ctx.Err() != nil {
		return
	}
	if _, hygieneErr := s.RunSharedTaskHygiene(ctx, SharedTaskHygieneOptions{AllowVacuum: true}); hygieneErr != nil && !errors.Is(hygieneErr, ErrContextClosed) && !errors.Is(hygieneErr, context.Canceled) {
		s.logger.Warn("runner.shared_task.startup_hygiene_failed", "error", hygieneErr)
	}
}

func (s *ViewStore) isContextHashInFlight(hashName string) bool {
	s.ensureMu.Lock()
	defer s.ensureMu.Unlock()
	for key, count := range s.inFlightEnsure {
		if count > 0 {
			sum := sha256.Sum256([]byte(key))
			if hex.EncodeToString(sum[:16]) == hashName {
				return true
			}
		}
	}
	return false
}

func (s *ViewStore) isContextHashReferencedInDB(hashName string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return true
	}
	refs, err := loadReferencedContextViewHashes(s.db, filepath.Clean(s.root))
	if err != nil {
		// Fail closed when the database cannot be re-checked.
		return true
	}
	_, referenced := refs[hashName]
	return referenced
}

func (s *ViewStore) sweepContextViewsStartupSafe(ctx context.Context) (ContextViewsSweepReport, error) {
	if ctx.Err() != nil {
		return ContextViewsSweepReport{}, ctx.Err()
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return ContextViewsSweepReport{}, ErrContextClosed
	}
	referencedHashes, refErr := loadReferencedContextViewHashes(s.db, filepath.Clean(s.root))
	s.mu.Unlock()
	opts := contextViewsSweepOptions{
		ctx: ctx,
		withHashGuard: func(hashName string, sweep func(canRemoveEmptyOrphan bool)) {
			s.contextDirMu.Lock()
			defer s.contextDirMu.Unlock()
			if ctx.Err() != nil || s.isContextHashInFlight(hashName) {
				return
			}
			sweep(!s.isContextHashReferencedInDB(hashName))
		},
	}
	return sweepContextViewsStartupWithRefs(s.root, s.logger, opts, referencedHashes, refErr)
}

const (
	contextDownloadParallelism      = 16
	contextDownloadMaxInFlightBytes = int64(400 << 20)
)

type contextApplyTiming struct {
	startedAt          time.Time
	manifest           time.Duration
	skills             time.Duration
	materialize        time.Duration
	lockWait           time.Duration
	prepare            time.Duration
	admit              time.Duration
	downloadWall       time.Duration
	pendingCommit      time.Duration
	publish            time.Duration
	readyCommit        time.Duration
	cleanup            time.Duration
	fileCount          int
	totalBytes         int64
	reusedFileCount    int
	downloadFileCount  int
	localCopyFileCount int
	sharedTaskPrepare  time.Duration
	sharedTaskLink     time.Duration
}

type materializeTiming struct {
	downloadWall       time.Duration
	fileCount          int
	totalBytes         int64
	reusedFileCount    int
	downloadFileCount  int
	localCopyFileCount int
}

func defaultViewHTTPClient() *http.Client {
	transport := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		ForceAttemptHTTP2:   true,
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     90 * time.Second,
	}
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		transport = base.Clone()
		if transport.MaxIdleConns < 32 {
			transport.MaxIdleConns = 32
		}
		if transport.MaxIdleConnsPerHost < 16 {
			transport.MaxIdleConnsPerHost = 16
		}
		if transport.IdleConnTimeout < 90*time.Second {
			transport.IdleConnTimeout = 90 * time.Second
		}
	}
	return &http.Client{Timeout: 30 * time.Second, Transport: transport}
}

// initializeViewSchema keeps one row per Context. A store written before Views
// were named by digest is dropped with the workspaces its rows named; the next
// Ensure of each Context fetches its View into a fresh workspace.
func initializeViewSchema(db *sql.DB, root string) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS context_views_v3 (
		execution_context_key TEXT PRIMARY KEY,
		view_json TEXT NOT NULL,
		workspace_path TEXT NOT NULL,
		ready INTEGER NOT NULL CHECK (ready IN (0,1)),
		pending_projection_json TEXT,
		instance_id TEXT NOT NULL DEFAULT ''
	) STRICT`); err != nil {
		return err
	}
	hasInstanceCol, err := tableHasColumn(tx, "context_views_v3", "instance_id")
	if err != nil {
		return err
	}
	if !hasInstanceCol {
		if _, err := tx.Exec(`ALTER TABLE context_views_v3 ADD COLUMN instance_id TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`CREATE TABLE IF NOT EXISTS assistant_visible_workspaces (
		execution_context_key TEXT PRIMARY KEY,
		agent_id TEXT NOT NULL,
		visible_workspace_path TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'bound' CHECK (status IN ('pending', 'bound')),
		created_at_ms INTEGER NOT NULL
	) STRICT`); err != nil {
		return err
	}
	hasStatusCol, err := tableHasColumn(tx, "assistant_visible_workspaces", "status")
	if err != nil {
		return err
	}
	if !hasStatusCol {
		if _, err := tx.Exec(`ALTER TABLE assistant_visible_workspaces ADD COLUMN status TEXT NOT NULL DEFAULT 'bound'`); err != nil {
			return err
		}
	}
	var previous int
	if err := tx.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type='table' AND name='context_views_v2'`).Scan(&previous); err != nil {
		return err
	}
	if previous == 1 {
		if err := removePreviousWorkspaces(tx, root); err != nil {
			return err
		}
		if _, err := tx.Exec(`DROP TABLE context_views_v2`); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`DROP TABLE IF EXISTS context_command_outcomes`); err != nil {
		return err
	}
	return tx.Commit()
}

func removePreviousWorkspaces(tx *sql.Tx, root string) error {
	rows, err := tx.Query(`SELECT workspace_path FROM context_views_v2`)
	if err != nil {
		return err
	}
	var paths []string
	for rows.Next() {
		var path string
		if err := rows.Scan(&path); err != nil {
			_ = rows.Close()
			return err
		}
		paths = append(paths, path)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, path := range paths {
		if !strings.HasPrefix(filepath.Clean(path), root+string(filepath.Separator)) {
			continue
		}
		if err := removeGeneration(path); err != nil {
			return err
		}
	}
	return nil
}

// Ensure brings the Context's workspace to the View the request names. A ready
// View at that digest is returned without any request once its workspace
// directory, read-only links, and read-only projections are verified under the
// store root. If the view root, workspace, or a read-only projection is missing
// or relocated, Ensure logs a warning and rematerializes it; symlink, file-type,
// and permission violations fail instead of rebuilding. Otherwise the manifest
// and every file the workspace lacks are fetched and verified.
func (s *ViewStore) Ensure(ctx context.Context, request ViewRequest, source ContentSource) (ViewRecord, error) {
	if !viewDigestPattern.MatchString(request.ViewDigest) || request.ExecutionContextKey == "" {
		return ViewRecord{}, ErrContextConflict
	}
	lock := s.ensureLock(request.ExecutionContextKey)
	lock.Lock()
	defer lock.Unlock()
	s.markEnsureInFlight(request.ExecutionContextKey, 1)
	defer s.markEnsureInFlight(request.ExecutionContextKey, -1)
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return ViewRecord{}, ErrContextClosed
	}
	current, readErr := s.read(ctx, request.ExecutionContextKey)
	if readErr == nil {
		if strings.TrimSpace(current.InstanceID) != strings.TrimSpace(s.instanceID) {
			storeInst := s.instanceID
			s.mu.Unlock()
			return ViewRecord{}, contextInstanceConflictFor(current, storeInst, request.RunnerID, request.TenantID)
		}
		adopted, moved, err := s.adoptMovedWorkspace(current)
		if err != nil {
			s.mu.Unlock()
			return ViewRecord{}, err
		}
		if moved {
			current = adopted
			if err := s.write(ctx, current); err != nil {
				s.mu.Unlock()
				return ViewRecord{}, s.observeStorage(ctx, "ensure", err)
			}
		}
	}
	s.mu.Unlock()
	if readErr == nil && !current.Unready && current.View.ViewDigest == request.ViewDigest &&
		current.View.RuntimeInstanceID == request.RuntimeInstanceID && sameRequestOwner(current.View, request) {
		rebuildReason, missingErr, err := s.validateReadyWorkspace(current)
		if err != nil {
			return ViewRecord{}, err
		}
		if rebuildReason == "" {
			if err := s.refreshSharedTaskOnReuse(ctx, current); err != nil {
				return ViewRecord{}, err
			}
			s.ensureAgentProject(current)
			return current, nil
		}
		if isVisibleWorkspaceRebuildReason(rebuildReason) {
			s.sharedTaskLogger().Warn("runner.context_view.missing_visible_workspace_repair",
				"agent_id", current.View.AgentID,
				"execution_context_key", current.View.ExecutionContextKey,
				"view_digest", current.View.ViewDigest,
				"visible_workspace_path", current.VisibleWorkspacePath,
				"reason", rebuildReason,
				"error", missingErr)
			if err := s.repairBoundVisibleWorkspace(current); err != nil {
				return ViewRecord{}, err
			}
			if err := s.refreshSharedTaskOnReuse(ctx, current); err != nil {
				return ViewRecord{}, err
			}
			recheckReason, recheckMissing, recheckErr := s.validateReadyWorkspace(current)
			if recheckErr != nil {
				return ViewRecord{}, recheckErr
			}
			if recheckReason == "" {
				s.ensureAgentProject(current)
				return current, nil
			}
			rebuildReason = recheckReason
			missingErr = recheckMissing
		}
		s.sharedTaskLogger().Warn("runner.context_view.missing_workspace_rebuild",
			"agent_id", current.View.AgentID,
			"execution_context_key", current.View.ExecutionContextKey,
			"view_digest", current.View.ViewDigest,
			"workspace_path", current.WorkspacePath,
			"reason", rebuildReason,
			"error", missingErr)
	}
	if readErr != nil && !errors.Is(readErr, sql.ErrNoRows) {
		return ViewRecord{}, s.observeStorage(ctx, "ensure", readErr)
	}
	timing := contextApplyTiming{startedAt: time.Now()}
	view, skills, err := s.fetchManifest(ctx, request, source)
	timing.manifest = time.Since(timing.startedAt)
	if err != nil {
		return ViewRecord{}, err
	}
	if len(skills) > 0 {
		skillsStartedAt := time.Now()
		mapping, err := s.skillMapping(ctx, skills, source.FetchSkillPackage)
		timing.skills = time.Since(skillsStartedAt)
		if err != nil {
			return ViewRecord{}, err
		}
		view.Mappings = append(view.Mappings, mapping)
	}
	if err := validateView(view); err != nil {
		return ViewRecord{}, err
	}
	s.noteDownloadActivity(source.ContentURL)
	record, err := s.apply(ctx, view, source.ContentURL, timing)
	if err == nil {
		s.afterSharedTaskApply(record)
		s.ensureAgentProject(record)
	}
	return record, s.observeStorage(ctx, "ensure", err)
}

// contextWorkspace is the stable working directory of one Execution Context.
func contextWorkspace(viewRoot, contextKey string) string {
	sum := sha256.Sum256([]byte(contextKey))
	return filepath.Join(viewRoot, hex.EncodeToString(sum[:16]), "workspace")
}

// workspaceMoved reports whether retainedPath is the workspace that the same
// Execution Context Key now computes at workspacePath, moved with its view
// root. The final two segments are that key's hash and the fixed workspace
// name, so matching them rules out a different workspace that happens to be
// gone. A moved folder keeps its files byte-identical, so the retained file
// claims still describe the workspace at its new path.
func workspaceMoved(retainedPath, workspacePath string) bool {
	if retainedPath == "" || retainedPath == workspacePath {
		return false
	}
	if filepath.Base(retainedPath) != filepath.Base(workspacePath) ||
		filepath.Base(filepath.Dir(retainedPath)) != filepath.Base(filepath.Dir(workspacePath)) {
		return false
	}
	if _, err := os.Lstat(retainedPath); !errors.Is(err, os.ErrNotExist) {
		return false
	}
	info, err := os.Lstat(workspacePath)
	return err == nil && info.IsDir()
}

// adoptMovedWorkspace returns the record pointing at the computed workspace
// when its root moved, after re-pointing links that still name the retained
// root. The caller holds s.mu.
func (s *ViewStore) adoptMovedWorkspace(record ViewRecord) (ViewRecord, bool, error) {
	workspacePath := contextWorkspace(s.root, record.View.ExecutionContextKey)
	if !workspaceMoved(record.WorkspacePath, workspacePath) {
		return record, false, nil
	}
	if err := repairMovedWorkspaceLinks(record.WorkspacePath, workspacePath); err != nil {
		return ViewRecord{}, false, err
	}
	adopted := record
	adopted.WorkspacePath = workspacePath
	return adopted, true, nil
}

func (s *ViewStore) ensureLock(key string) *sync.Mutex {
	s.ensureMu.Lock()
	defer s.ensureMu.Unlock()
	lock, ok := s.ensureLocks[key]
	if !ok {
		lock = &sync.Mutex{}
		s.ensureLocks[key] = lock
	}
	return lock
}

func (s *ViewStore) markEnsureInFlight(key string, delta int) {
	s.ensureMu.Lock()
	defer s.ensureMu.Unlock()
	if s.inFlightEnsure == nil {
		s.inFlightEnsure = make(map[string]int)
	}
	next := s.inFlightEnsure[key] + delta
	if next <= 0 {
		delete(s.inFlightEnsure, key)
	} else {
		s.inFlightEnsure[key] = next
	}
}

type manifestDocument struct {
	Version             int              `json:"version"`
	ExecutionContextKey string           `json:"execution_context_key"`
	RuntimeInstanceID   string           `json:"runtime_instance_id"`
	SharedTaskScope     *SharedTaskScope `json:"shared_task_scope,omitempty"`
	Mappings            []Mapping        `json:"mappings"`
	Skills              []Skill          `json:"skills"`
}

// fetchManifest reads the manifest the digest names and accepts only bytes
// whose SHA-256 is that digest.
func (s *ViewStore) fetchManifest(ctx context.Context, request ViewRequest, source ContentSource) (View, []Skill, error) {
	body, err := s.get(ctx, source.ContentURL, "views/"+request.ViewDigest, maxManifestBytes)
	if err != nil {
		return View{}, nil, err
	}
	digest := sha256.Sum256(body)
	if hex.EncodeToString(digest[:]) != request.ViewDigest {
		return View{}, nil, errors.New("Context View manifest does not match its digest")
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	var manifest manifestDocument
	if err := decoder.Decode(&manifest); err != nil {
		return View{}, nil, fmt.Errorf("decode Context View manifest: %w", err)
	}
	if manifest.Version != 1 || manifest.ExecutionContextKey != request.ExecutionContextKey ||
		manifest.RuntimeInstanceID != request.RuntimeInstanceID {
		return View{}, nil, errors.New("Context View manifest names another Context")
	}
	for _, mapping := range manifest.Mappings {
		if !slices.Contains([]string{"inbox_view", "memory", "playground"}, mapping.Kind) {
			return View{}, nil, errors.New("Context View manifest mapping kind is invalid")
		}
	}
	for _, skill := range manifest.Skills {
		if !packageNamePattern.MatchString(skill.PackageName) || len(skill.PackageName) > 64 ||
			!manifestIDPattern.MatchString(skill.ManifestID) || !viewDigestPattern.MatchString(skill.PackageSHA256) {
			return View{}, nil, errors.New("Context View manifest Skill is invalid")
		}
	}
	view := View{
		TenantID: request.TenantID, RunnerID: request.RunnerID, AgentID: request.AgentID,
		WorkspaceGrantID: request.WorkspaceGrantID, ExecutionContextKey: request.ExecutionContextKey,
		RuntimeInstanceID: request.RuntimeInstanceID, ViewDigest: request.ViewDigest,
		SharedTaskScope: manifest.SharedTaskScope, Mappings: manifest.Mappings,
	}
	return view, manifest.Skills, nil
}

// get reads one content resource. Every failure that a later attempt may not
// repeat is reported as ErrInputDownloadUnavailable.
func (s *ViewStore) get(ctx context.Context, contentURL, resource string, limit int64) ([]byte, error) {
	if contentURL == "" {
		return nil, fmt.Errorf("%w: the Agent Service named no content URL", ErrInputDownloadUnavailable)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSuffix(contentURL, "/")+"/"+resource, nil)
	if err != nil {
		return nil, errors.New("Context content URL is invalid")
	}
	response, err := s.httpClient.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrInputDownloadUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w (HTTP %d)", ErrInputDownloadUnavailable, response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return nil, ErrInputDownloadUnavailable
	}
	if int64(len(body)) > limit {
		return nil, errors.New("Context content exceeds its size limit")
	}
	return body, nil
}

func (s *ViewStore) apply(ctx context.Context, view View, contentURL string, timing contextApplyTiming) (result ViewRecord, resultErr error) {
	stagedPath := ""
	var stagedLease *os.File
	cleanupPending := false
	timingActive := false
	var admitStartedAt time.Time
	defer func() {
		if !admitStartedAt.IsZero() {
			timing.admit += time.Since(admitStartedAt)
		}
		if cleanupPending {
			startedAt := time.Now()
			privatefs.ReleaseLock(stagedLease)
			stagedLease = nil
			_ = removeGeneration(stagedPath)
			timing.cleanup = time.Since(startedAt)
		} else if stagedLease != nil {
			privatefs.ReleaseLock(stagedLease)
			stagedLease = nil
		}
		if timingActive {
			s.logApplyTiming(view, timing, resultErr == nil)
		}
	}()
	lockStartedAt := time.Now()
	s.mu.Lock()
	timing.lockWait += time.Since(lockStartedAt)
	defer s.mu.Unlock()
	prepareStartedAt := time.Now()
	if s.closed {
		return ViewRecord{}, ErrContextClosed
	}
	current, readErr := s.read(ctx, view.ExecutionContextKey)
	if readErr != nil && !errors.Is(readErr, sql.ErrNoRows) {
		return ViewRecord{}, readErr
	}
	if readErr == nil && strings.TrimSpace(current.InstanceID) != strings.TrimSpace(s.instanceID) {
		return ViewRecord{}, contextInstanceConflictFor(current, s.instanceID, view.RunnerID, view.TenantID)
	}
	if readErr == nil && !sameContextOwner(current.View, view) {
		return ViewRecord{}, contextConflict("the retained View belongs to another owner")
	}
	if err := s.checkSharedTaskScope(ctx, view); err != nil {
		return ViewRecord{}, err
	}
	isNewContext := errors.Is(readErr, sql.ErrNoRows)
	retainedVisibleWorkspace := ""
	visiblePending := false
	if readErr == nil {
		retainedVisibleWorkspace = current.VisibleWorkspacePath
		visiblePending = current.VisibleWorkspacePending
	}
	visibleResolver := s.assistantWorkspaceResolver
	visibleValidator := s.assistantWorkspaceValidator
	needsVisibleBinding := (isNewContext || visiblePending) && retainedVisibleWorkspace == "" && visibleResolver != nil
	workspacePath := contextWorkspace(s.root, view.ExecutionContextKey)
	projectionPrevious := current
	if readErr == nil {
		adopted, moved, err := s.adoptMovedWorkspace(current)
		if err != nil {
			return ViewRecord{}, err
		}
		if moved {
			projectionPrevious = adopted
		}
	}
	if readErr != nil || !sameWorkspacePath(projectionPrevious.WorkspacePath, workspacePath) {
		// Another directory never inherits the old row's file claims.
		projectionPrevious = ViewRecord{}
	}
	timingActive = true
	timing.prepare = time.Since(prepareStartedAt)
	// Downloads run without the store lock so other Contexts keep applying.
	// The per-Context Ensure lock keeps this Context's row unchanged meanwhile.
	s.mu.Unlock()
	materializeStartedAt := time.Now()
	materializedPath, lease, materialized, err := s.materialize(ctx, view, projectionPrevious, contentURL)
	timing.materialize = time.Since(materializeStartedAt)
	timing.downloadWall = materialized.downloadWall
	timing.fileCount = materialized.fileCount
	timing.totalBytes = materialized.totalBytes
	timing.reusedFileCount = materialized.reusedFileCount
	timing.downloadFileCount = materialized.downloadFileCount
	timing.localCopyFileCount = materialized.localCopyFileCount
	if err == nil {
		stagedPath = materializedPath
		stagedLease = lease
		cleanupPending = true
	}
	// If an already-bound visible workspace was externally deleted alongside the
	// internal workspace, restore and verify it WITHOUT holding s.mu (no lock
	// re-entry or blocking disk I/O under s.mu) before apply re-acquires s.mu
	// and creates playground/ and shared task links. Likewise, resolve a brand-new
	// visible workspace outside s.mu so resolvers that inspect AgentContextSnapshots
	// never deadlock against s.mu.
	var visibleRestoreErr error
	var resolvedVisible string
	var visibleResolveErr error
	if err == nil {
		if retainedVisibleWorkspace != "" {
			visibleRestoreErr = restoreBoundVisibleDir(retainedVisibleWorkspace, visibleValidator)
		} else if needsVisibleBinding {
			resolvedVisible, visibleResolveErr = visibleResolver(view.AgentID)
		}
	}
	relockStartedAt := time.Now()
	s.mu.Lock()
	timing.lockWait += time.Since(relockStartedAt)
	if s.closed {
		return ViewRecord{}, ErrContextClosed
	}
	if err != nil {
		return ViewRecord{}, err
	}
	if visibleRestoreErr != nil {
		return ViewRecord{}, visibleRestoreErr
	}
	if visibleResolveErr != nil {
		return ViewRecord{}, fmt.Errorf("resolve assistant visible workspace: %w", visibleResolveErr)
	}
	admitStartedAt = time.Now()
	var sharedTasks []string
	if view.SharedTaskScope != nil {
		sharedStartedAt := time.Now()
		sharedTasks, err = s.prepareSharedTask(*view.SharedTaskScope)
		timing.sharedTaskPrepare = time.Since(sharedStartedAt)
		if err != nil {
			return ViewRecord{}, err
		}
	}
	ownership, err := retainedProjectionOwnership(workspacePath, projectionPrevious)
	if err != nil {
		return ViewRecord{}, err
	}
	err = validateProjectionUpdate(workspacePath, ownership, projectionPrevious.View.Mappings, view.Mappings)
	if errors.Is(err, ErrContextConflict) && projectionPrevious.WorkspacePath == "" {
		// No row claims this directory, so no View owns its read-only files and
		// every later View would refuse them the same way.
		orphaned, setAsideErr := setAsideOrphanedProjection(workspacePath, view.Mappings)
		if setAsideErr != nil {
			return ViewRecord{}, setAsideErr
		}
		if orphaned != "" {
			logger := s.logger
			if logger == nil {
				logger = slog.Default()
			}
			logger.Warn("runner.context_view.orphaned_projection_set_aside",
				"agent_id", view.AgentID, "view_digest", view.ViewDigest, "cause", err.Error(), "directory", orphaned)
			err = validateProjectionUpdate(workspacePath, ownership, projectionPrevious.View.Mappings, view.Mappings)
		}
	}
	if err != nil {
		return ViewRecord{}, err
	}
	if _, err := os.Lstat(workspacePath); err == nil {
		if err := validateWorkspaceLinks(workspacePath, projectionPrevious.View.Mappings); err != nil {
			return ViewRecord{}, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return ViewRecord{}, err
	}
	visibleWorkspacePath := retainedVisibleWorkspace
	if needsVisibleBinding {
		visibleWorkspacePath = strings.TrimSpace(resolvedVisible)
	}
	effectivePlaygroundRoot := effectiveWorkspacePath(workspacePath, visibleWorkspacePath)
	if visibleWorkspacePath != "" && (view.SharedTaskScope != nil || viewHasPlaygroundMapping(view.Mappings)) {
		if err := ensureRealPlaygroundDirectory(visibleWorkspacePath); err != nil {
			return ViewRecord{}, err
		}
	}
	if scope := view.SharedTaskScope; scope != nil && scope.Role == sharedTaskRoleAlterEgo {
		// A conflicting entry fails the activation before any state changes.
		// Its own pre-upgrade directory is adopted once the scope is linked.
		if _, _, _, err := s.sharedTaskLinkState(ctx, view.ExecutionContextKey, effectivePlaygroundRoot, scope.TaskID); err != nil && !errors.Is(err, errLegacyTaskDirectory) {
			return ViewRecord{}, err
		}
	}
	// The row claims the union of the old and new files until the publish
	// completes, so an interrupted publish is reconciled by the next Ensure.
	pending := projectionPrevious
	if projectionPrevious.WorkspacePath == "" {
		pending.View = view
		pending.View.Mappings = nil
	}
	pending.Unready = true
	pending.WorkspacePath = workspacePath
	pending.Pending, err = preparePendingProjection(workspacePath, projectionPrevious, view)
	if err != nil {
		return ViewRecord{}, err
	}
	timing.admit += time.Since(admitStartedAt)
	admitStartedAt = time.Time{}
	pendingCommitStartedAt := time.Now()
	pendingCommitErr := s.writePendingTx(ctx, pending, needsVisibleBinding, view.AgentID)
	timing.pendingCommit = time.Since(pendingCommitStartedAt)
	if pendingCommitErr != nil {
		return ViewRecord{}, pendingCommitErr
	}
	publishStartedAt := time.Now()
	if err := s.publishProjection(ctx, workspacePath, stagedPath, ownership, projectionPrevious.View.Mappings, view.Mappings); err != nil {
		timing.publish = time.Since(publishStartedAt)
		return ViewRecord{}, err
	}
	if err := validateWorkspaceLinks(workspacePath, view.Mappings); err != nil {
		timing.publish = time.Since(publishStartedAt)
		return ViewRecord{}, err
	}
	timing.publish = time.Since(publishStartedAt)
	if view.SharedTaskScope != nil {
		linkStartedAt := time.Now()
		err := s.linkSharedTasks(ctx, view, effectivePlaygroundRoot, sharedTasks)
		timing.sharedTaskLink = time.Since(linkStartedAt)
		if err != nil {
			return ViewRecord{}, err
		}
	}
	record := ViewRecord{
		View:                 view,
		WorkspacePath:        workspacePath,
		VisibleWorkspacePath: visibleWorkspacePath,
	}
	readyCommitStartedAt := time.Now()
	readyCommitErr := s.writeReadyTx(ctx, record, needsVisibleBinding && visibleWorkspacePath != "")
	timing.readyCommit = time.Since(readyCommitStartedAt)
	if readyCommitErr != nil {
		return ViewRecord{}, readyCommitErr
	}
	return record, nil
}

func (s *ViewStore) logApplyTiming(view View, timing contextApplyTiming, succeeded bool) {
	logger := s.logger
	if logger == nil {
		logger = slog.Default()
	}
	outcome := "failed"
	if succeeded {
		outcome = "success"
	}
	logger.Info("runner.context_view.timing",
		"runner_id", view.RunnerID, "agent_id", view.AgentID, "view_digest", view.ViewDigest, "outcome", outcome,
		"total_ms", time.Since(timing.startedAt).Milliseconds(),
		"manifest_ms", timing.manifest.Milliseconds(), "skills_ms", timing.skills.Milliseconds(),
		"lock_wait_ms", timing.lockWait.Milliseconds(),
		"prepare_ms", timing.prepare.Milliseconds(), "materialize_ms", timing.materialize.Milliseconds(),
		"admit_ms", timing.admit.Milliseconds(),
		"download_wall_ms", timing.downloadWall.Milliseconds(),
		"pending_commit_ms", timing.pendingCommit.Milliseconds(), "publish_ms", timing.publish.Milliseconds(),
		"ready_commit_ms", timing.readyCommit.Milliseconds(), "cleanup_ms", timing.cleanup.Milliseconds(),
		"file_count", timing.fileCount, "total_bytes", timing.totalBytes,
		"reused_file_count", timing.reusedFileCount, "download_file_count", timing.downloadFileCount,
		"local_copy_file_count", timing.localCopyFileCount,
		"shared_task_prepare_ms", timing.sharedTaskPrepare.Milliseconds(), "shared_task_link_ms", timing.sharedTaskLink.Milliseconds())
}

// ValidatedWorkspace returns the workspace of a Context whose ready View is
// the one the reference names.
func (s *ViewStore) ValidatedWorkspace(ctx context.Context, executionContextKey string, encoded json.RawMessage) (string, error) {
	record, err := s.ValidatedView(ctx, executionContextKey, encoded)
	if err != nil {
		return "", err
	}
	return record.WorkspacePath, nil
}

// ValidatedView is the Context's ready View that an Operation's reference
// names, read once for its workspace and its mappings.
func (s *ViewStore) ValidatedView(ctx context.Context, executionContextKey string, encoded json.RawMessage) (ViewRecord, error) {
	var ref ViewRef
	if err := json.Unmarshal(encoded, &ref); err != nil || executionContextKey == "" || !viewDigestPattern.MatchString(ref.ViewDigest) {
		return ViewRecord{}, contextConflict("the Operation names no valid View")
	}
	return s.CurrentView(ctx, executionContextKey, ref.ViewDigest)
}

// CurrentView returns the Context's ready View. A non-empty digest must match.
func (s *ViewStore) CurrentView(ctx context.Context, executionContextKey, viewDigest string) (ViewRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ViewRecord{}, ErrContextClosed
	}
	record, err := s.read(ctx, executionContextKey)
	if err != nil {
		return ViewRecord{}, viewReadError(err)
	}
	if strings.TrimSpace(record.InstanceID) != strings.TrimSpace(s.instanceID) {
		return ViewRecord{}, contextInstanceConflictFor(record, s.instanceID, "", "")
	}
	if record.Unready {
		return ViewRecord{}, contextConflict("the View is still being published")
	}
	if viewDigest != "" && record.View.ViewDigest != viewDigest {
		return ViewRecord{}, contextConflict("the workspace is at another View")
	}
	rebuildReason, missingErr, err := s.validateReadyWorkspace(record)
	if err != nil {
		return ViewRecord{}, err
	}
	if rebuildReason != "" {
		if missingErr != nil {
			return ViewRecord{}, fmt.Errorf("%w: workspace requires rebuild (%s): %w", ErrContextConflict, rebuildReason, missingErr)
		}
		return ViewRecord{}, contextConflict("workspace requires rebuild (%s)", rebuildReason)
	}
	return record, nil
}

// validateReadyWorkspace checks whether a ready View's workspace and read-only
// projections exist under s.root and pass link validation. It returns a
// non-empty rebuildReason (with nil err) only when the view root, workspace, or
// a required read-only projection is missing on disk or relocated from another
// store root and safe to rematerialize. Symlink, file-type, and permission
// violations always return a non-nil err and never trigger a rebuild.
func (s *ViewStore) validateReadyWorkspace(record ViewRecord) (rebuildReason string, missingErr error, err error) {
	expected := contextWorkspace(s.root, record.View.ExecutionContextKey)
	root, err := os.OpenRoot(s.root)
	if errors.Is(err, os.ErrNotExist) {
		return "view_root_missing", err, nil
	}
	if err != nil {
		return "", nil, err
	}
	defer root.Close()
	workspaceRelative, err := filepath.Rel(s.root, expected)
	if err != nil {
		return "", nil, err
	}
	if missing, checkErr := checkRealDirectoryPath(root, workspaceRelative); checkErr != nil {
		return "", nil, checkErr
	} else if missing != nil {
		return "workspace_missing", missing, nil
	}
	if !sameWorkspacePath(record.WorkspacePath, expected) {
		if _, statErr := os.Lstat(record.WorkspacePath); errors.Is(statErr, os.ErrNotExist) {
			return "workspace_missing", statErr, nil
		}
		return "workspace_relocated", nil, nil
	}
	if err := validateWorkspaceLinks(expected, record.View.Mappings); err != nil {
		return "", nil, err
	}
	workspaceRoot, err := root.OpenRoot(workspaceRelative)
	if errors.Is(err, os.ErrNotExist) {
		return "workspace_missing", err, nil
	}
	if err != nil {
		return "", nil, err
	}
	defer workspaceRoot.Close()
	checkedDirs := make(map[string]struct{})
	for _, mapping := range record.View.Mappings {
		if mapping.Access != "read_only" || mapping.TargetPath == "" {
			continue
		}
		targetPath, err := safeJoin(expected, mapping.TargetPath)
		if err != nil {
			return "", nil, err
		}
		targetRel, err := filepath.Rel(expected, targetPath)
		if err != nil {
			return "", nil, err
		}
		if _, ok := checkedDirs[targetRel]; !ok {
			if missing, checkErr := checkRealDirectoryPath(workspaceRoot, targetRel); checkErr != nil {
				return "", nil, checkErr
			} else if missing != nil {
				return "projection_missing", missing, nil
			}
			checkedDirs[targetRel] = struct{}{}
		}
		for _, file := range mapping.Files {
			filePath, err := safeJoin(targetPath, file.RelativePath)
			if err != nil {
				return "", nil, err
			}
			fileRel, err := filepath.Rel(expected, filePath)
			if err != nil {
				return "", nil, err
			}
			parentRel := filepath.Dir(fileRel)
			if _, ok := checkedDirs[parentRel]; !ok {
				if missing, checkErr := checkRealDirectoryPath(workspaceRoot, parentRel); checkErr != nil {
					return "", nil, checkErr
				} else if missing != nil {
					return "projection_missing", missing, nil
				}
				checkedDirs[parentRel] = struct{}{}
			}
			info, err := workspaceRoot.Lstat(fileRel)
			if errors.Is(err, os.ErrNotExist) {
				return "projection_missing", err, nil
			}
			if err != nil {
				return "", nil, err
			}
			if !info.Mode().IsRegular() {
				return "", nil, errors.New("Context read-only projection target is not a regular file")
			}
		}
	}
	if vis := strings.TrimSpace(record.VisibleWorkspacePath); vis != "" {
		visInfo, visErr := os.Lstat(vis)
		if errors.Is(visErr, os.ErrNotExist) {
			return "visible_workspace_missing", visErr, nil
		}
		if visErr != nil {
			return "", nil, visErr
		}
		if !realDirectory(visInfo) {
			return "", nil, errors.New("Context visible workspace is unsafe")
		}
		if record.View.SharedTaskScope != nil || viewHasPlaygroundMapping(record.View.Mappings) {
			pgPath := filepath.Join(vis, sharedTaskPlayground)
			pgInfo, pgErr := os.Lstat(pgPath)
			if errors.Is(pgErr, os.ErrNotExist) {
				return "visible_playground_missing", pgErr, nil
			}
			if pgErr != nil {
				return "", nil, pgErr
			}
			if !realDirectory(pgInfo) {
				return "", nil, errors.New("Context visible playground is unsafe")
			}
		}
	}
	if scope := record.View.SharedTaskScope; scope != nil && scope.Role == sharedTaskRoleAlterEgo {
		ownLink := filepath.Join(record.EffectiveWorkspacePath(), sharedTaskPlayground, scope.TaskID)
		if _, linkErr := os.Lstat(ownLink); errors.Is(linkErr, os.ErrNotExist) {
			return "shared_task_link_missing", linkErr, nil
		} else if linkErr != nil {
			return "", nil, linkErr
		}
	}
	return "", nil, nil
}

func isVisibleWorkspaceRebuildReason(reason string) bool {
	return reason == "visible_workspace_missing" ||
		reason == "visible_playground_missing" ||
		reason == "shared_task_link_missing"
}

func (s *ViewStore) repairBoundVisibleWorkspace(record ViewRecord) error {
	vis := strings.TrimSpace(record.VisibleWorkspacePath)
	if vis == "" {
		return nil
	}
	s.mu.Lock()
	validator := s.assistantWorkspaceValidator
	s.mu.Unlock()
	if err := restoreBoundVisibleDir(vis, validator); err != nil {
		return err
	}
	if record.View.SharedTaskScope != nil || viewHasPlaygroundMapping(record.View.Mappings) {
		if err := ensureRealPlaygroundDirectory(vis); err != nil {
			return err
		}
	}
	return nil
}

// restoreBoundVisibleDir validates and recreates an already-bound visible
// workspace directory without holding s.mu.
func restoreBoundVisibleDir(vis string, validator func(dir string) error) error {
	trimmed := strings.TrimSpace(vis)
	if trimmed == "" {
		return nil
	}
	if validator != nil {
		if err := validator(trimmed); err != nil {
			return fmt.Errorf("repair assistant visible workspace: %w", err)
		}
		return nil
	}
	if err := os.MkdirAll(trimmed, 0o750); err != nil {
		return err
	}
	info, err := os.Lstat(trimmed)
	if err != nil {
		return err
	}
	if !realDirectory(info) {
		return errors.New("Context visible workspace is unsafe")
	}
	return nil
}

// checkRealDirectoryPath inspects every path component of relative under root.
// Walking component by component distinguishes a missing directory from a
// regular-file or symlink intermediate component across platforms, including
// Windows where statting beneath a regular file yields ERROR_PATH_NOT_FOUND.
func checkRealDirectoryPath(root *os.Root, relative string) (missingErr error, err error) {
	current := ""
	for _, component := range strings.Split(filepath.Clean(relative), string(filepath.Separator)) {
		if component == "." {
			continue
		}
		if component == ".." || component == "" {
			return nil, errors.New("Context directory escapes its root")
		}
		current = filepath.Join(current, component)
		info, err := root.Lstat(current)
		if errors.Is(err, os.ErrNotExist) {
			return err, nil
		}
		if err != nil {
			return nil, err
		}
		if !realDirectory(info) {
			return nil, errors.New("Context directory is unsafe")
		}
	}
	return nil, nil
}

// ForgetAgent stops the shared Task discovery of a removed Agent's Views and
// evicts its active alter_ego sibling entries so subsequent tasks do not
// back-link into the forgotten Agent's workspaces. Its workspaces stay; a later
// View of the same Agent reconciles them.
func (s *ViewStore) ForgetAgent(tenantID, agentID string) {
	s.stopMetaDiscovery(func(_ string, scope SharedTaskScope) bool {
		return scope.TenantID == tenantID && scope.AgentID == agentID
	})
	s.forgetActiveAlterEgos(tenantID, agentID)
}

func (s *ViewStore) Close() error {
	s.stopDownloadWarmer()
	s.closeSharedTasks()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	return s.db.Close()
}

func (s *ViewStore) materialize(ctx context.Context, view View, previous ViewRecord, contentURL string) (string, *os.File, materializeTiming, error) {
	var timing materializeTiming
	contextDigest := sha256.Sum256([]byte(view.ExecutionContextKey))
	contextRoot := filepath.Join(s.root, hex.EncodeToString(contextDigest[:16]))
	s.contextDirMu.Lock()
	if err := os.MkdirAll(contextRoot, 0o700); err != nil {
		s.contextDirMu.Unlock()
		return "", nil, timing, err
	}
	temporary, err := os.MkdirTemp(contextRoot, ".generation-*")
	if err != nil {
		s.contextDirMu.Unlock()
		return "", nil, timing, err
	}
	lease, err := acquireGenerationLease(temporary)
	s.contextDirMu.Unlock()
	if err != nil {
		_ = os.RemoveAll(temporary)
		return "", nil, timing, err
	}
	committed := false
	defer func() {
		if !committed {
			privatefs.ReleaseLock(lease)
			_ = os.RemoveAll(temporary)
		}
	}()
	seen := make(map[string]string)
	var downloads []downloadJob
	for _, mapping := range view.Mappings {
		mappingRoot, err := safeJoin(temporary, mapping.TargetPath)
		if err != nil {
			return "", nil, timing, err
		}
		if err := os.MkdirAll(mappingRoot, 0o700); err != nil {
			return "", nil, timing, err
		}
		for _, input := range mapping.Files {
			target, err := safeJoin(mappingRoot, input.RelativePath)
			if err != nil {
				return "", nil, timing, err
			}
			if digest, duplicate := seen[target]; duplicate {
				if digest != input.SHA256 {
					return "", nil, timing, errors.New("Context View maps multiple files to one path")
				}
				continue
			}
			seen[target] = input.SHA256
			timing.fileCount++
			timing.totalBytes += input.SizeBytes
			workspaceFile, joinErr := workspaceMappingFile(previous.WorkspacePath, mapping.TargetPath, input.RelativePath)
			previousInput, previouslyCommitted := previousFileInput(previous.View.Mappings, mapping, input.RelativePath)
			// Publication may retain a read-only file without a staged source
			// only when the completed projection already owns that version.
			canRetain := mapping.Access == "read_write" || (previouslyCommitted && sameProjectionContent(previousInput, input))
			if canRetain && joinErr == nil && s.fileHasDigest(workspaceFile, input.SHA256, input.SizeBytes) {
				timing.reusedFileCount++
				continue
			}
			downloads = append(downloads, downloadJob{input: input, target: target, contentURL: contentURL})
		}
	}
	if len(downloads) > 0 {
		sources := s.localCopySources(ctx, view, downloads)
		for index := range downloads {
			downloads[index].sources = sources[downloads[index].input.SHA256]
		}
	}
	downloadStartedAt := time.Now()
	downloadErr := s.downloadAll(ctx, downloads)
	timing.downloadWall = time.Since(downloadStartedAt)
	for _, job := range downloads {
		if job.localCopy {
			timing.localCopyFileCount++
		}
	}
	timing.downloadFileCount = len(downloads) - timing.localCopyFileCount
	if downloadErr != nil {
		return "", nil, timing, downloadErr
	}
	committed = true
	return temporary, lease, timing, nil
}

// downloadAll fills every job's target. A job satisfied by a verified local copy
// sets job.localCopy in jobs; the slice element is written before its completion
// is sent and read only after that receive.
func (s *ViewStore) downloadAll(ctx context.Context, jobs []downloadJob) error {
	if len(jobs) == 0 {
		return nil
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type completedDownload struct {
		weight int64
		err    error
	}
	completed := make(chan completedDownload, contextDownloadParallelism)
	nextJob := 0
	activeCount := 0
	activeBytes := int64(0)
	var firstErr error
	for nextJob < len(jobs) || activeCount > 0 {
		for firstErr == nil && nextJob < len(jobs) && activeCount < contextDownloadParallelism {
			if err := ctx.Err(); err != nil {
				firstErr = err
				break
			}
			job := jobs[nextJob]
			weight := downloadInFlightWeight(job.input.SizeBytes)
			if activeCount > 0 && activeBytes+weight > contextDownloadMaxInFlightBytes {
				break
			}
			index := nextJob
			nextJob++
			activeCount++
			activeBytes += weight
			go func() {
				local, err := s.fetch(ctx, job)
				jobs[index].localCopy = local
				completed <- completedDownload{weight: weight, err: err}
			}()
		}
		if activeCount == 0 {
			break
		}
		result := <-completed
		activeCount--
		activeBytes -= result.weight
		if result.err != nil && firstErr == nil {
			firstErr = result.err
			cancel()
		}
	}
	if firstErr != nil {
		return firstErr
	}
	return ctx.Err()
}

func downloadInFlightWeight(sizeBytes int64) int64 {
	if sizeBytes <= 0 {
		return 0
	}
	if sizeBytes > contextDownloadMaxInFlightBytes {
		return contextDownloadMaxInFlightBytes
	}
	return sizeBytes
}

func (s *ViewStore) download(ctx context.Context, job downloadJob) error {
	input := job.input
	if input.SizeBytes < 0 || !viewDigestPattern.MatchString(input.SHA256) {
		return errors.New("Context file metadata is invalid")
	}
	if input.source != "" {
		source, err := os.Open(input.source)
		if err != nil {
			return err
		}
		defer source.Close()
		return writeVerifiedFile(job.target, source, input)
	}
	if job.contentURL == "" {
		return fmt.Errorf("%w: the Agent Service named no content URL", ErrInputDownloadUnavailable)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSuffix(job.contentURL, "/")+"/files/"+input.SHA256, nil)
	if err != nil {
		return errors.New("Context content URL is invalid")
	}
	response, err := s.httpClient.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrInputDownloadUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		// The Agent Service refuses a file whose source changed since the
		// manifest named it; the next View names the new content.
		return fmt.Errorf("%w (HTTP %d)", ErrInputDownloadUnavailable, response.StatusCode)
	}
	if err := writeVerifiedFile(job.target, response.Body, input); err != nil {
		return fmt.Errorf("%w: %w", ErrInputDownloadUnavailable, err)
	}
	return nil
}

// writeVerifiedFile writes exactly input.SizeBytes from body to a new target and
// accepts it only when the SHA-256 matches. Any mismatch removes the target.
func writeVerifiedFile(target string, body io.Reader, input FileInput) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	file, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	hash := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(file, hash), io.LimitReader(body, input.SizeBytes+1))
	syncErr := file.Sync()
	closeErr := file.Close()
	if copyErr != nil || syncErr != nil || closeErr != nil || written != input.SizeBytes || hex.EncodeToString(hash.Sum(nil)) != input.SHA256 {
		_ = os.Remove(target)
		return errors.New("Context file size or digest mismatch")
	}
	mode := os.FileMode(0o600)
	if input.Executable {
		mode = 0o700
	}
	return os.Chmod(target, mode)
}

func (s *ViewStore) read(ctx context.Context, key string) (ViewRecord, error) {
	record, err := s.readOnce(ctx, key)
	if _, ok := sqliteResultCode(err); !ok {
		return record, err
	}
	if s.storageFault(ctx, "read", err) {
		if record, err = s.readOnce(ctx, key); err == nil {
			return record, nil
		}
		s.storageFault(ctx, "read_retry", err)
	}
	return ViewRecord{}, observedStorageError{err}
}

func (s *ViewStore) readOnce(ctx context.Context, key string) (ViewRecord, error) {
	var encoded string
	var record ViewRecord
	var ready int
	var pending sql.NullString
	var visiblePath string
	var visibleStatus string
	err := s.db.QueryRowContext(ctx, `SELECT cv.view_json, cv.workspace_path, cv.ready, cv.pending_projection_json,
		cv.instance_id, COALESCE(av.visible_workspace_path, ''), COALESCE(av.status, '')
		FROM context_views_v3 cv
		LEFT JOIN assistant_visible_workspaces av ON av.execution_context_key = cv.execution_context_key
		WHERE cv.execution_context_key=?`, key).
		Scan(&encoded, &record.WorkspacePath, &ready, &pending, &record.InstanceID, &visiblePath, &visibleStatus)
	if err != nil {
		return ViewRecord{}, err
	}
	if visibleStatus == "pending" {
		record.VisibleWorkspacePending = true
	} else {
		record.VisibleWorkspacePath = visiblePath
	}
	if err := json.Unmarshal([]byte(encoded), &record.View); err != nil {
		return ViewRecord{}, err
	}
	record.Unready = ready == 0
	if pending.Valid {
		decoder := json.NewDecoder(strings.NewReader(pending.String))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&record.Pending); err != nil {
			return ViewRecord{}, ErrProjectionRecoveryRequired
		}
		if err := validatePendingProjection(record); err != nil {
			return ViewRecord{}, err
		}
	}
	if record.Unready && record.Pending == nil {
		return ViewRecord{}, ErrProjectionRecoveryRequired
	}
	return record, nil
}

func tableHasColumn(tx *sql.Tx, table, column string) (bool, error) {
	rows, err := tx.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		return false, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			return false, err
		}
		if name == column {
			return true, nil
		}
	}
	return false, rows.Err()
}

func viewHasPlaygroundMapping(mappings []Mapping) bool {
	for _, mapping := range mappings {
		target := strings.Trim(strings.TrimSpace(mapping.TargetPath), "/")
		if target == sharedTaskPlayground || strings.HasPrefix(target, sharedTaskPlayground+"/") {
			return true
		}
	}
	return false
}

func ensureRealPlaygroundDirectory(visibleRoot string) error {
	info, err := os.Lstat(visibleRoot)
	if err != nil || !realDirectory(info) {
		return fmt.Errorf("%w: visible workspace root %s", ErrSharedTaskPathConflict, visibleRoot)
	}
	playground := filepath.Join(visibleRoot, sharedTaskPlayground)
	if err := os.Mkdir(playground, 0o750); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	pgInfo, err := os.Lstat(playground)
	if err != nil {
		return err
	}
	if !realDirectory(pgInfo) {
		return fmt.Errorf("%w: %s", ErrSharedTaskPathConflict, playground)
	}
	return nil
}

func (s *ViewStore) writePendingTx(ctx context.Context, record ViewRecord, markVisiblePending bool, agentID string) error {
	if !markVisiblePending {
		return s.write(ctx, record)
	}
	encoded, err := json.Marshal(record.View)
	if err != nil {
		return err
	}
	pending, err := encodePendingProjection(record.Pending)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	inst := strings.TrimSpace(s.instanceID)
	res, err := tx.ExecContext(ctx, `INSERT INTO context_views_v3(execution_context_key,view_json,workspace_path,ready,pending_projection_json,instance_id)
		VALUES(?,?,?,?,?,?) ON CONFLICT(execution_context_key) DO UPDATE SET view_json=excluded.view_json,
		workspace_path=excluded.workspace_path,ready=excluded.ready,pending_projection_json=excluded.pending_projection_json
		WHERE context_views_v3.instance_id = excluded.instance_id`,
		record.View.ExecutionContextKey, string(encoded), record.WorkspacePath, boolInt(!record.Unready), pending, inst)
	if err != nil {
		return err
	}
	rowsAffected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if rowsAffected == 0 {
		return contextInstanceConflict()
	}
	nowMs := s.now().UnixMilli()
	if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO assistant_visible_workspaces(execution_context_key, agent_id, visible_workspace_path, status, created_at_ms)
		VALUES(?,?,?,?,?)`, record.View.ExecutionContextKey, agentID, "", "pending", nowMs); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *ViewStore) writeReadyTx(ctx context.Context, record ViewRecord, bindVisible bool) error {
	if !bindVisible {
		return s.write(ctx, record)
	}
	encoded, err := json.Marshal(record.View)
	if err != nil {
		return err
	}
	pending, err := encodePendingProjection(record.Pending)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	inst := strings.TrimSpace(s.instanceID)
	res, err := tx.ExecContext(ctx, `INSERT INTO context_views_v3(execution_context_key,view_json,workspace_path,ready,pending_projection_json,instance_id)
		VALUES(?,?,?,?,?,?) ON CONFLICT(execution_context_key) DO UPDATE SET view_json=excluded.view_json,
		workspace_path=excluded.workspace_path,ready=excluded.ready,pending_projection_json=excluded.pending_projection_json
		WHERE context_views_v3.instance_id = excluded.instance_id`,
		record.View.ExecutionContextKey, string(encoded), record.WorkspacePath, boolInt(!record.Unready), pending, inst)
	if err != nil {
		return err
	}
	rowsAffected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if rowsAffected == 0 {
		return contextInstanceConflict()
	}
	if s.visibleCommitFault != nil {
		if faultErr := s.visibleCommitFault(); faultErr != nil {
			return faultErr
		}
	}
	nowMs := s.now().UnixMilli()
	if _, err := tx.ExecContext(ctx, `INSERT INTO assistant_visible_workspaces(execution_context_key, agent_id, visible_workspace_path, status, created_at_ms)
		VALUES(?,?,?,'bound',?)
		ON CONFLICT(execution_context_key) DO UPDATE SET
			visible_workspace_path = CASE WHEN assistant_visible_workspaces.status = 'pending' THEN excluded.visible_workspace_path ELSE assistant_visible_workspaces.visible_workspace_path END,
			status = 'bound'`,
		record.View.ExecutionContextKey, record.View.AgentID, record.VisibleWorkspacePath, nowMs); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *ViewStore) write(ctx context.Context, record ViewRecord) error {
	encoded, err := json.Marshal(record.View)
	if err != nil {
		return err
	}
	pending, err := encodePendingProjection(record.Pending)
	if err != nil {
		return err
	}
	inst := strings.TrimSpace(s.instanceID)
	res, err := s.db.ExecContext(ctx, `INSERT INTO context_views_v3(execution_context_key,view_json,workspace_path,ready,pending_projection_json,instance_id)
		VALUES(?,?,?,?,?,?) ON CONFLICT(execution_context_key) DO UPDATE SET view_json=excluded.view_json,
		workspace_path=excluded.workspace_path,ready=excluded.ready,pending_projection_json=excluded.pending_projection_json
		WHERE context_views_v3.instance_id = excluded.instance_id`,
		record.View.ExecutionContextKey, string(encoded), record.WorkspacePath, boolInt(!record.Unready), pending, inst)
	if err != nil {
		return err
	}
	rowsAffected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if rowsAffected == 0 {
		return contextInstanceConflict()
	}
	return nil
}

func sameContextOwner(current, next View) bool {
	return current.TenantID == next.TenantID && current.RunnerID == next.RunnerID && current.AgentID == next.AgentID && current.WorkspaceGrantID == next.WorkspaceGrantID && current.ExecutionContextKey == next.ExecutionContextKey
}

func sameRequestOwner(current View, request ViewRequest) bool {
	return current.TenantID == request.TenantID && current.RunnerID == request.RunnerID && current.AgentID == request.AgentID && current.WorkspaceGrantID == request.WorkspaceGrantID && current.ExecutionContextKey == request.ExecutionContextKey
}

func validateView(view View) error {
	if err := validatePlatformMappings(view.Mappings); err != nil {
		return err
	}
	if err := validateSharedTaskScope(view); err != nil {
		return err
	}
	if view.TenantID == "" || view.RunnerID == "" || view.AgentID == "" || view.WorkspaceGrantID == "" ||
		view.ExecutionContextKey == "" || view.RuntimeInstanceID == "" || !viewDigestPattern.MatchString(view.ViewDigest) {
		return ErrContextConflict
	}
	for _, mapping := range view.Mappings {
		if mapping.TargetPath == "" || (mapping.Access != "read_only" && mapping.Access != "read_write") {
			return ErrContextConflict
		}
		for _, file := range mapping.Files {
			if file.SizeBytes < 0 || !viewDigestPattern.MatchString(file.SHA256) {
				return ErrContextConflict
			}
		}
	}
	return nil
}

func safeJoin(root, relative string) (string, error) {
	if err := validatePlatformRelativePath(relative); err != nil {
		return "", err
	}
	if relative == "" || filepath.IsAbs(relative) || strings.Contains(relative, "\\") {
		return "", errors.New("Context path is invalid")
	}
	clean := filepath.Clean(relative)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", errors.New("Context path escapes its workspace")
	}
	joined := filepath.Join(root, clean)
	if !strings.HasPrefix(joined, root+string(filepath.Separator)) {
		return "", errors.New("Context path escapes its workspace")
	}
	return joined, nil
}

func removeGeneration(root string) error {
	if err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if directoryLink(info) {
			// Never follow a link or junction out of a generation.
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if info.IsDir() {
			return os.Chmod(path, 0o700) //nolint:gosec // owner-only directory mode; gosec expects a file mode for Chmod
		}
		return os.Chmod(path, 0o600)
	}); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.RemoveAll(root)
}

func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}
