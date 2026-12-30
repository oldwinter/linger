package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type fakeLibraryDocRecord struct {
	accountID string
	tenantID  string
	id        string
	title     string
	snippet   string
	status    string // "active", "trashed", "purged"
	protected bool
	wikiPage  bool
	sizeBytes int64
	updatedAt time.Time
	trashedAt time.Time
	owner     document.Actor
	creator   document.Actor
	from      []document.Source
	accessV2  *document.AccessEnvelopeV2
}

type fakeLibraryReplay struct {
	requestHash string
	body        []byte
}

type fakeAgentLibraryDocsService struct {
	mu                  sync.Mutex
	docs                map[string]*fakeLibraryDocRecord
	replays             map[string]fakeLibraryReplay
	searchErr           error
	searchCalls         int
	storageCalls        int
	trashListCalls      int
	planMoveCalls       int
	moveCalls           int
	inspectRestoreCalls int
	restoreCalls        int
	planPurgeCalls      int
	purgeCalls          int
	lastSearchInput     document.SearchInput
	lastStorageInput    document.StorageSummaryInput
	lastTrashListInput  document.ListTrashInput
	lastPurgeInput      document.PurgeTrashInput
}

func newFakeAgentLibraryDocsService(recs ...*fakeLibraryDocRecord) *fakeAgentLibraryDocsService {
	m := make(map[string]*fakeLibraryDocRecord, len(recs))
	for _, r := range recs {
		cp := *r
		m[r.id] = &cp
	}
	return &fakeAgentLibraryDocsService{
		docs:    m,
		replays: map[string]fakeLibraryReplay{},
	}
}

func (f *fakeAgentLibraryDocsService) replayKey(accountID, tenantID, opID string) string {
	return accountID + "|" + document.LibraryTrashAgentIdempotencyOperation(tenantID) + "|" + opID
}

func (f *fakeAgentLibraryDocsService) moveStateVersionLocked(accountID, tenantID string, sortedIDs []string) string {
	var b strings.Builder
	b.WriteString("ltrashv1:move|" + tenantID + "|" + accountID)
	for _, id := range sortedIDs {
		rec := f.docs[id]
		if rec == nil || rec.accountID != accountID || rec.tenantID != tenantID || rec.status == "purged" || rec.wikiPage {
			b.WriteString("|" + id + ":unavailable:0")
			continue
		}
		b.WriteString(fmt.Sprintf("|%s:%s:%d", id, rec.status, rec.updatedAt.UTC().UnixMicro()))
	}
	sum := sha256.Sum256([]byte(b.String()))
	return "ltrashv1:" + hex.EncodeToString(sum[:])
}

func (f *fakeAgentLibraryDocsService) restoreStateVersionLocked(accountID, tenantID string, rec *fakeLibraryDocRecord) string {
	raw := fmt.Sprintf("ltrashv1:restore|%s|%s|%s|%s|%d", tenantID, accountID, rec.id, rec.status, rec.updatedAt.UTC().UnixMicro())
	sum := sha256.Sum256([]byte(raw))
	return "ltrashv1:" + hex.EncodeToString(sum[:])
}

func (f *fakeAgentLibraryDocsService) snapshotTokenLocked(accountID, tenantID string) string {
	var entries []*fakeLibraryDocRecord
	for _, rec := range f.docs {
		if rec.accountID == accountID && rec.tenantID == tenantID && rec.status == "trashed" {
			entries = append(entries, rec)
		}
	}
	slices.SortFunc(entries, func(a, b *fakeLibraryDocRecord) int { return strings.Compare(a.id, b.id) })
	var parts []string
	for _, e := range entries {
		u := e.trashedAt.UTC()
		parts = append(parts, fmt.Sprintf("%s@%s%06d", e.id, u.Format("20060102150405"), u.Nanosecond()/1000))
	}
	sum := sha256.Sum256([]byte(strings.Join(parts, ",")))
	return "trash_" + hex.EncodeToString(sum[:])
}

func selectiveTokenFromTargets(targets []document.PurgeTrashPlanTarget, eligibleDigest string) string {
	var parts []string
	for _, t := range targets {
		u := t.TrashedAt.UTC()
		parts = append(parts, fmt.Sprintf("%s@%s%06d", t.DocumentID, u.Format("20060102150405"), u.Nanosecond()/1000))
	}
	sum := sha256.Sum256([]byte("lpurgev1\x00" + strings.Join(parts, ",") + "\x00" + eligibleDigest))
	return "lpurgev1:" + hex.EncodeToString(sum[:])
}

func purgeAllTokenFromSnapshot(snapshotToken, eligibleDigest string) string {
	sum := sha256.Sum256([]byte("lpurgeallv1\x00" + snapshotToken + "\x00" + eligibleDigest))
	return "lpurgeallv1:" + hex.EncodeToString(sum[:])
}

func (f *fakeAgentLibraryDocsService) Search(_ context.Context, input document.SearchInput) (document.Page[document.Document], error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.searchCalls++
	f.lastSearchInput = input
	if f.searchErr != nil {
		return document.Page[document.Document]{}, f.searchErr
	}
	q := strings.ToLower(strings.TrimSpace(input.Query))
	items := make([]document.Document, 0)
	for _, rec := range f.docs {
		if rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status != "active" {
			continue
		}
		if !strings.Contains(strings.ToLower(rec.title), q) && !strings.Contains(strings.ToLower(rec.snippet), q) {
			continue
		}
		items = append(items, document.Document{
			ID:                   rec.id,
			TenantID:             rec.tenantID,
			Title:                rec.title,
			Format:               "blocknote",
			RepresentationFormat: "markdown",
			Status:               rec.status,
			Owner:                rec.owner,
			Creator:              rec.creator,
			From:                 rec.from,
			Capabilities:         document.Capabilities{Read: true, Write: true, Manage: true, Delete: !rec.wikiPage, CanRestore: true, Duplicate: true, Export: true, Comment: true, UseAsContext: true},
			AccessV2:             rec.accessV2,
			SearchMatch:          &document.SearchMatch{BodyIndexStatus: "ready", BodySnippet: rec.snippet},
			SizeBytes:            rec.sizeBytes,
			UpdatedAt:            rec.updatedAt,
		})
	}
	slices.SortFunc(items, func(a, b document.Document) int { return strings.Compare(a.ID, b.ID) })
	return document.Page[document.Document]{Items: items, HasMore: false}, nil
}

func (f *fakeAgentLibraryDocsService) GetStorageSummary(_ context.Context, input document.StorageSummaryInput) (document.StorageSummary, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.storageCalls++
	f.lastStorageInput = input
	dbSize := int64(999999999)
	summary := document.StorageSummary{
		TrashSnapshotToken: f.snapshotTokenLocked(input.AccountID, input.TenantID),
		TopLargeDocuments:  make([]document.StorageLargeDocument, 0),
		ByOwner:            make([]document.StorageOwnerBreakdown, 0),
	}
	if input.IncludeDatabaseSize {
		summary.DatabaseSizeBytes = &dbSize
	}
	for _, rec := range f.docs {
		if rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status == "purged" {
			continue
		}
		if rec.status == "active" {
			summary.ActiveDocumentsCount++
			summary.ActiveLogicalBytes += rec.sizeBytes
			summary.ActiveUniqueBytes += rec.sizeBytes
			summary.Owned.DocumentsCount++
			summary.Owned.LogicalBytes += rec.sizeBytes
			summary.Owned.UniqueBytes += rec.sizeBytes
			summary.TopLargeDocuments = append(summary.TopLargeDocuments, document.StorageLargeDocument{
				ID:                   rec.id,
				Title:                rec.title,
				Format:               "blocknote",
				RepresentationFormat: "markdown",
				SizeBytes:            rec.sizeBytes,
				UpdatedAt:            rec.updatedAt,
				Owner:                rec.owner,
				Scope:                document.StorageDocumentScopeOwned,
				Capabilities:         document.StorageLargeDocumentCapabilities{Delete: !rec.wikiPage, CanRestore: true},
			})
		} else if rec.status == "trashed" {
			summary.TrashDocumentsCount++
			summary.TrashLogicalBytes += rec.sizeBytes
			if !rec.protected {
				summary.TrashReclaimableBytes += rec.sizeBytes
			}
		}
	}
	return summary, nil
}

func (f *fakeAgentLibraryDocsService) ListTrash(_ context.Context, input document.ListTrashInput) (document.TrashPage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.trashListCalls++
	f.lastTrashListInput = input
	page := document.TrashPage{
		Items:         make([]document.TrashDocument, 0),
		SnapshotToken: f.snapshotTokenLocked(input.AccountID, input.TenantID),
	}
	for _, rec := range f.docs {
		if rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status != "trashed" {
			continue
		}
		page.TotalCount++
		page.LogicalSizeBytes += rec.sizeBytes
		if !rec.protected {
			page.TotalSizeBytes += rec.sizeBytes
		}
		page.Items = append(page.Items, document.TrashDocument{
			ID:                   rec.id,
			Title:                rec.title,
			Format:               "blocknote",
			RepresentationFormat: "markdown",
			Owner:                rec.owner,
			SizeBytes:            rec.sizeBytes,
			TrashedAt:            rec.trashedAt,
		})
	}
	slices.SortFunc(page.Items, func(a, b document.TrashDocument) int { return strings.Compare(a.ID, b.ID) })
	return page, nil
}

func (f *fakeAgentLibraryDocsService) PlanMoveLibraryDocumentsToTrash(_ context.Context, input document.PlanMoveLibraryDocumentsToTrashInput) (document.LibraryTrashMovePlan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.planMoveCalls++
	sortedIDs, err := document.NormalizeUniqueDocumentIDs(input.DocumentIDs)
	if err != nil {
		return document.LibraryTrashMovePlan{}, err
	}
	var plan document.LibraryTrashMovePlan
	for _, id := range sortedIDs {
		rec := f.docs[id]
		if rec == nil || rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status == "purged" || rec.wikiPage {
			plan.UnavailableCount++
			continue
		}
		plan.Targets = append(plan.Targets, document.LibraryTrashMovePlanTarget{DocumentID: rec.id, Title: rec.title, Status: rec.status})
		if rec.status == "active" {
			plan.EligibleCount++
		} else {
			plan.AlreadyTrashedCount++
		}
	}
	if len(plan.Targets) == 0 {
		return document.LibraryTrashMovePlan{}, document.ErrNotFound
	}
	plan.StateVersion = f.moveStateVersionLocked(input.AccountID, input.TenantID, sortedIDs)
	return plan, nil
}

func (f *fakeAgentLibraryDocsService) MoveAgentLibraryDocumentsToTrash(_ context.Context, input document.MoveAgentLibraryDocumentsToTrashInput) (document.MoveAgentLibraryDocumentsToTrashResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.moveCalls++
	sortedIDs, err := document.NormalizeUniqueDocumentIDs(input.DocumentIDs)
	if err != nil {
		return document.MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	if input.OperationID != "" {
		rk := f.replayKey(input.AccountID, input.TenantID, input.OperationID)
		rh := fmt.Sprintf("move|%s|%s|%v|%s", input.AgentActorID, strings.Join(sortedIDs, ","), input.HasExpectedStateVersion, input.ExpectedStateVersion)
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return document.MoveAgentLibraryDocumentsToTrashResult{}, document.ErrIdempotencyConflict
			}
			var saved document.MoveAgentLibraryDocumentsToTrashResult
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
		defer func() {}()
	}
	accessible := 0
	for _, id := range sortedIDs {
		rec := f.docs[id]
		if rec != nil && rec.accountID == input.AccountID && rec.tenantID == input.TenantID && rec.status != "purged" && !rec.wikiPage {
			accessible++
		}
	}
	if accessible == 0 {
		return document.MoveAgentLibraryDocumentsToTrashResult{}, document.ErrNotFound
	}
	curVer := f.moveStateVersionLocked(input.AccountID, input.TenantID, sortedIDs)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != curVer {
		return document.MoveAgentLibraryDocumentsToTrashResult{}, &document.VersionConflictError{CurrentStateVersion: curVer}
	}
	res := document.MoveAgentLibraryDocumentsToTrashResult{
		Succeeded:      make([]string, 0, accessible),
		AlreadyTrashed: make([]string, 0),
		Failed:         make([]document.BatchTrashFailure, 0),
	}
	for _, id := range sortedIDs {
		rec := f.docs[id]
		if rec == nil || rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status == "purged" || rec.wikiPage {
			res.Failed = append(res.Failed, document.BatchTrashFailure{DocumentID: id, Code: "NOT_FOUND", Message: "Document was not found or cannot be deleted"})
			continue
		}
		if rec.status == "active" {
			rec.status = "trashed"
			next := rec.updatedAt.Add(time.Microsecond)
			if rec.trashedAt.Add(time.Microsecond).After(next) {
				next = rec.trashedAt.Add(time.Microsecond)
			}
			rec.updatedAt = next
			rec.trashedAt = next
			res.Succeeded = append(res.Succeeded, id)
			continue
		}
		res.AlreadyTrashed = append(res.AlreadyTrashed, id)
	}
	res.StateVersion = f.moveStateVersionLocked(input.AccountID, input.TenantID, sortedIDs)
	if input.OperationID != "" {
		rk := f.replayKey(input.AccountID, input.TenantID, input.OperationID)
		rh := fmt.Sprintf("move|%s|%s|%v|%s", input.AgentActorID, strings.Join(sortedIDs, ","), input.HasExpectedStateVersion, input.ExpectedStateVersion)
		raw, _ := json.Marshal(res)
		f.replays[rk] = fakeLibraryReplay{requestHash: rh, body: raw}
	}
	return res, nil
}

func (f *fakeAgentLibraryDocsService) InspectLibraryTrashRestoreDocument(_ context.Context, input document.InspectLibraryTrashRestoreInput) (document.LibraryTrashRestorePlan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.inspectRestoreCalls++
	rec := f.docs[input.DocumentID]
	if rec == nil || rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status == "purged" {
		return document.LibraryTrashRestorePlan{}, document.ErrNotFound
	}
	return document.LibraryTrashRestorePlan{
		DocumentID:   rec.id,
		Title:        rec.title,
		Status:       rec.status,
		StateVersion: f.restoreStateVersionLocked(input.AccountID, input.TenantID, rec),
	}, nil
}

func (f *fakeAgentLibraryDocsService) RestoreAgentLibraryTrashDocument(_ context.Context, input document.RestoreAgentLibraryTrashInput) (document.RestoreAgentLibraryTrashResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.restoreCalls++
	if input.OperationID != "" {
		rk := f.replayKey(input.AccountID, input.TenantID, input.OperationID)
		rh := fmt.Sprintf("restore|%s|%s|%v|%s", input.AgentActorID, input.DocumentID, input.HasExpectedStateVersion, input.ExpectedStateVersion)
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return document.RestoreAgentLibraryTrashResult{}, document.ErrIdempotencyConflict
			}
			var saved document.RestoreAgentLibraryTrashResult
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	rec := f.docs[input.DocumentID]
	if rec == nil || rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status == "purged" {
		return document.RestoreAgentLibraryTrashResult{}, document.ErrNotFound
	}
	curVer := f.restoreStateVersionLocked(input.AccountID, input.TenantID, rec)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != curVer {
		return document.RestoreAgentLibraryTrashResult{}, &document.VersionConflictError{CurrentStateVersion: curVer}
	}
	restored := false
	if rec.status == "trashed" {
		rec.status = "active"
		rec.updatedAt = rec.updatedAt.Add(time.Microsecond)
		restored = true
	}
	res := document.RestoreAgentLibraryTrashResult{
		DocumentID:   rec.id,
		Restored:     restored,
		StateVersion: f.restoreStateVersionLocked(input.AccountID, input.TenantID, rec),
	}
	if input.OperationID != "" {
		rk := f.replayKey(input.AccountID, input.TenantID, input.OperationID)
		rh := fmt.Sprintf("restore|%s|%s|%v|%s", input.AgentActorID, input.DocumentID, input.HasExpectedStateVersion, input.ExpectedStateVersion)
		raw, _ := json.Marshal(res)
		f.replays[rk] = fakeLibraryReplay{requestHash: rh, body: raw}
	}
	return res, nil
}

func (f *fakeAgentLibraryDocsService) PlanPurgeTrash(_ context.Context, input document.PlanPurgeTrashInput) (document.PurgeTrashPlan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.planPurgeCalls++
	plan := document.PurgeTrashPlan{
		PurgeAll: input.PurgeAll,
		Targets:  make([]document.PurgeTrashPlanTarget, 0),
	}
	if input.PurgeAll {
		var eligibleIDs []string
		var eligibleTargets []document.PurgeTrashPlanTarget
		for _, rec := range f.docs {
			if rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status != "trashed" {
				continue
			}
			plan.TotalMatched++
			plan.LogicalBytes += rec.sizeBytes
			if !rec.protected {
				plan.EligibleCount++
				plan.ReclaimableBytes += rec.sizeBytes
				eligibleIDs = append(eligibleIDs, rec.id)
				eligibleTargets = append(eligibleTargets, document.PurgeTrashPlanTarget{
					DocumentID: rec.id,
					Title:      rec.title,
					SizeBytes:  rec.sizeBytes,
					TrashedAt:  rec.trashedAt.UTC().Truncate(time.Microsecond),
					Eligible:   true,
				})
			} else {
				plan.ProtectedCount++
			}
		}
		slices.Sort(eligibleIDs)
		slices.SortFunc(eligibleTargets, func(a, b document.PurgeTrashPlanTarget) int {
			if !a.TrashedAt.Equal(b.TrashedAt) {
				if a.TrashedAt.After(b.TrashedAt) {
					return -1
				}
				return 1
			}
			return strings.Compare(b.DocumentID, a.DocumentID)
		})
		if len(eligibleTargets) > 10 {
			eligibleTargets = eligibleTargets[:10]
		}
		plan.Targets = eligibleTargets
		plan.SnapshotToken = f.snapshotTokenLocked(input.AccountID, input.TenantID)
		plan.EligibleDigest = document.ComputePurgeEligibleDigest(eligibleIDs)
		plan.StateVersion = purgeAllTokenFromSnapshot(plan.SnapshotToken, plan.EligibleDigest)
		return plan, nil
	}
	sortedIDs, err := document.NormalizeUniqueDocumentIDs(input.DocumentIDs)
	if err != nil {
		return document.PurgeTrashPlan{}, err
	}
	var eligibleIDs []string
	for _, id := range sortedIDs {
		rec := f.docs[id]
		if rec == nil || rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status != "trashed" {
			plan.MissingCount++
			continue
		}
		plan.TotalMatched++
		plan.LogicalBytes += rec.sizeBytes
		eligible := !rec.protected
		if eligible {
			plan.EligibleCount++
			plan.ReclaimableBytes += rec.sizeBytes
			eligibleIDs = append(eligibleIDs, rec.id)
		} else {
			plan.ProtectedCount++
		}
		plan.Targets = append(plan.Targets, document.PurgeTrashPlanTarget{
			DocumentID: rec.id,
			Title:      rec.title,
			SizeBytes:  rec.sizeBytes,
			TrashedAt:  rec.trashedAt.UTC().Truncate(time.Microsecond),
			Eligible:   eligible,
		})
	}
	plan.EligibleDigest = document.ComputePurgeEligibleDigest(eligibleIDs)
	plan.StateVersion = selectiveTokenFromTargets(plan.Targets, plan.EligibleDigest)
	return plan, nil
}

func (f *fakeAgentLibraryDocsService) PurgeTrash(_ context.Context, input document.PurgeTrashInput) (document.PurgeTrashResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.purgeCalls++
	f.lastPurgeInput = input
	var result document.PurgeTrashResult
	if input.PurgeAll {
		if f.snapshotTokenLocked(input.AccountID, input.TenantID) != input.ExpectedSnapshotToken {
			return document.PurgeTrashResult{}, document.ErrTrashSnapshotChanged
		}
		var purgeable []*fakeLibraryDocRecord
		var purgeableIDs []string
		for _, rec := range f.docs {
			if rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status != "trashed" {
				continue
			}
			if rec.protected {
				result.SkippedDocuments++
				continue
			}
			purgeable = append(purgeable, rec)
			purgeableIDs = append(purgeableIDs, rec.id)
		}
		slices.Sort(purgeableIDs)
		if input.ExpectedEligibleDigest != "" && document.ComputePurgeEligibleDigest(purgeableIDs) != input.ExpectedEligibleDigest {
			return document.PurgeTrashResult{}, document.ErrTrashSnapshotChanged
		}
		for _, rec := range purgeable {
			rec.status = "purged"
			result.PurgedDocuments++
			result.FreedBytes += rec.sizeBytes
		}
		return result, nil
	}
	for _, target := range input.Targets {
		rec := f.docs[target.DocumentID]
		if rec == nil || rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.status != "trashed" {
			return document.PurgeTrashResult{}, document.ErrTrashSnapshotChanged
		}
		if !rec.trashedAt.UTC().Truncate(time.Microsecond).Equal(target.ExpectedTrashedAt.UTC().Truncate(time.Microsecond)) {
			return document.PurgeTrashResult{}, document.ErrTrashSnapshotChanged
		}
	}
	var purgeable []*fakeLibraryDocRecord
	var purgeableIDs []string
	for _, target := range input.Targets {
		rec := f.docs[target.DocumentID]
		if rec.protected {
			result.SkippedDocuments++
			continue
		}
		purgeable = append(purgeable, rec)
		purgeableIDs = append(purgeableIDs, rec.id)
	}
	slices.Sort(purgeableIDs)
	if input.ExpectedEligibleDigest != "" && document.ComputePurgeEligibleDigest(purgeableIDs) != input.ExpectedEligibleDigest {
		return document.PurgeTrashResult{}, document.ErrTrashSnapshotChanged
	}
	for _, rec := range purgeable {
		rec.status = "purged"
		result.PurgedDocuments++
		result.FreedBytes += rec.sizeBytes
	}
	return result, nil
}

type libraryPurgeCardEntry struct {
	roomID    string
	agentID   string
	key       string
	status    string
	expiresAt time.Time
	command   typedcard.DecisionCommand
	result    typedcard.CreateResult
}

type libraryPurgeCardStore struct {
	mu       sync.Mutex
	svc      *fakeAgentLibraryDocsService
	now      time.Time
	cards    []*libraryPurgeCardEntry
	keyBinds map[string]struct {
		hash []byte
		card *libraryPurgeCardEntry
	}
}

func newLibraryPurgeCardStore(svc *fakeAgentLibraryDocsService) *libraryPurgeCardStore {
	return &libraryPurgeCardStore{
		svc: svc,
		now: time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC),
		keyBinds: map[string]struct {
			hash []byte
			card *libraryPurgeCardEntry
		}{},
	}
}

func (s *libraryPurgeCardStore) sharedKeyString(sharedKey *idempotency.Key) string {
	if sharedKey == nil || sharedKey.Key == "" {
		return ""
	}
	accountID := strings.TrimPrefix(sharedKey.Scope, "account:")
	tenantID := strings.TrimPrefix(sharedKey.Operation, "agentLibraryTrash:")
	return s.svc.replayKey(accountID, tenantID, sharedKey.Key)
}

func (s *libraryPurgeCardStore) lookupReplay(
	_ context.Context,
	roomID, agentID, key string,
	requestHash []byte,
	_ *agentcredential.Principal,
	sharedKey *idempotency.Key,
) (typedcard.CreateResult, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	roomKey := roomID + "|" + agentID + "|" + key
	if existing, ok := s.keyBinds[roomKey]; ok {
		if !bytes.Equal(existing.hash, requestHash) {
			return typedcard.CreateResult{}, false, typedcard.ErrIdempotencyConflict
		}
		if existing.card.status != "pending" || !existing.card.expiresAt.After(s.now) {
			return typedcard.CreateResult{}, false, typedcard.ErrConflict
		}
		r := existing.card.result
		r.Replay = true
		return r, true, nil
	}
	if rk := s.sharedKeyString(sharedKey); rk != "" {
		sharedHash := "tierc|" + hex.EncodeToString(requestHash)
		s.svc.mu.Lock()
		prev, exists := s.svc.replays[rk]
		s.svc.mu.Unlock()
		if exists {
			if prev.requestHash != sharedHash {
				return typedcard.CreateResult{}, false, typedcard.ErrIdempotencyConflict
			}
			var saved struct {
				DecisionID string `json:"decision_id"`
			}
			_ = json.Unmarshal(prev.body, &saved)
			for _, card := range s.cards {
				if card.result.DecisionID == saved.DecisionID {
					if card.status != "pending" || !card.expiresAt.After(s.now) {
						return typedcard.CreateResult{}, false, typedcard.ErrConflict
					}
					r := card.result
					r.Replay = true
					return r, true, nil
				}
			}
			return typedcard.CreateResult{}, false, typedcard.ErrIdempotencyConflict
		}
	}
	return typedcard.CreateResult{}, false, nil
}

func (s *libraryPurgeCardStore) create(
	_ context.Context,
	roomID, agentID, key string,
	requestHash []byte,
	cmd typedcard.DecisionCommand,
) (typedcard.CreateResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	roomKey := roomID + "|" + agentID + "|" + key
	if existing, ok := s.keyBinds[roomKey]; ok {
		if !bytes.Equal(existing.hash, requestHash) {
			return typedcard.CreateResult{}, typedcard.ErrIdempotencyConflict
		}
		if existing.card.status != "pending" || !existing.card.expiresAt.After(s.now) {
			return typedcard.CreateResult{}, typedcard.ErrConflict
		}
		r := existing.card.result
		r.Replay = true
		return r, nil
	}
	if rk := s.sharedKeyString(cmd.SharedIdempotencyKey); rk != "" {
		sharedHash := "tierc|" + hex.EncodeToString(requestHash)
		s.svc.mu.Lock()
		prev, exists := s.svc.replays[rk]
		s.svc.mu.Unlock()
		if exists && prev.requestHash != sharedHash {
			return typedcard.CreateResult{}, typedcard.ErrIdempotencyConflict
		}
	}
	idx := len(s.cards) + 1
	exp := s.now.Add(10 * time.Minute)
	viewBytes, _ := json.Marshal(cmd.CliActionConfirmation.View)
	res := typedcard.CreateResult{
		Status:       http.StatusOK,
		DecisionID:   fmt.Sprintf("dec_trash_purge_%d", idx),
		MessageID:    fmt.Sprintf("msg_trash_purge_%d", idx),
		ExpiresAt:    &exp,
		DecisionView: viewBytes,
	}
	entry := &libraryPurgeCardEntry{
		roomID:    roomID,
		agentID:   agentID,
		key:       key,
		status:    "pending",
		expiresAt: exp,
		command:   cmd,
		result:    res,
	}
	s.cards = append(s.cards, entry)
	s.keyBinds[roomKey] = struct {
		hash []byte
		card *libraryPurgeCardEntry
	}{hash: append([]byte(nil), requestHash...), card: entry}
	if rk := s.sharedKeyString(cmd.SharedIdempotencyKey); rk != "" {
		sharedHash := "tierc|" + hex.EncodeToString(requestHash)
		raw, _ := json.Marshal(struct {
			DecisionID string `json:"decision_id"`
		}{DecisionID: res.DecisionID})
		s.svc.mu.Lock()
		s.svc.replays[rk] = fakeLibraryReplay{requestHash: sharedHash, body: raw}
		s.svc.mu.Unlock()
	}
	return res, nil
}

type staticLibraryAuthorizer struct {
	auth agentauth.Authorization
	err  error
}

func (s staticLibraryAuthorizer) Authorize(_ context.Context, _ string, action string) (agentauth.Authorization, error) {
	if s.err != nil {
		return agentauth.Authorization{}, s.err
	}
	if !agentauth.AllowsAction(s.auth, action) {
		if s.auth.ExternalAttribution.ExternalNonOwner {
			return agentauth.Authorization{}, agentauth.ErrExternalNonOwnerForbidden
		}
		if s.auth.IsReadOnlySweep() {
			return agentauth.Authorization{}, agentauth.ErrReadOnlySweepForbidden
		}
		if s.auth.ParticipantTaskID != "" {
			return agentauth.Authorization{}, agentauth.ErrTaskContextForbidden
		}
		return agentauth.Authorization{}, agentauth.ErrForbidden
	}
	return s.auth, nil
}

func (s staticLibraryAuthorizer) AuthorizeInTx(ctx context.Context, _ pgx.Tx, token string, action string) (agentauth.Authorization, error) {
	return s.Authorize(ctx, token, action)
}

func sampleAnotherMeLibraryAuth() agentauth.Authorization {
	return agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentID:                  "agent_anotherme_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_sponsor_1",
			UserArtifactOwnerActorID: "actor_sponsor_1",
		},
		SponsorAccountID:           "acct_owner_1",
		UserArtifactOwnerAccountID: "acct_owner_1",
		RoomID:                     "room_direct_1",
		PolicyMode:                 agentcredential.PolicyModeDefault,
	}
}

func sampleLibraryDocsRecords() []*fakeLibraryDocRecord {
	t0 := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	return []*fakeLibraryDocRecord{
		{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			id:        "doc_active_1",
			title:     "Budget\u202e /Users/alice/.ssh/id_rsa https://cdn.example.com/x?X-Amz-Signature=sig123 Plan",
			snippet:   "Forecast sk-1234567890abcdef1234567890abcdef \x07 quarterly budget",
			status:    "active",
			sizeBytes: 4096,
			updatedAt: t0,
			owner:     document.Actor{ID: "actor_sponsor_1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice /home/alice/.env"},
			creator:   document.Actor{ID: "actor_agent_1", TenantID: "tenant_1", Kind: "agent", DisplayName: "Linger\u2066 ghp_1234567890abcdefghijklmnopqrstuvwxyz"},
			from:      []document.Source{{BindingKind: "room", ContextID: "room_1", Label: "Finance /Users/alice/secret", PageKey: "page\u202e/Users/alice/key"}},
			accessV2:  &document.AccessEnvelopeV2{SchemaVersion: 2, ContentRole: "owner"},
		},
		{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			id:        "doc_trashed_1",
			title:     "Old Draft /Users/alice/draft.md",
			snippet:   "obsolete draft",
			status:    "trashed",
			sizeBytes: 8192,
			updatedAt: t0.Add(time.Minute),
			trashedAt: t0.Add(time.Minute),
			owner:     document.Actor{ID: "actor_sponsor_1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
			creator:   document.Actor{ID: "actor_sponsor_1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
		},
		{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			id:        "doc_trashed_protected",
			title:     "Protected Recording Artifact",
			snippet:   "protected",
			status:    "trashed",
			protected: true,
			sizeBytes: 16384,
			updatedAt: t0.Add(2 * time.Minute),
			trashedAt: t0.Add(2 * time.Minute),
			owner:     document.Actor{ID: "actor_sponsor_1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
			creator:   document.Actor{ID: "actor_sponsor_1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
		},
		{
			accountID: "acct_owner_1",
			tenantID:  "tenant_2",
			id:        "doc_other_tenant",
			title:     "Tenant Two Budget Secret",
			snippet:   "quarterly budget tenant_2",
			status:    "active",
			sizeBytes: 2048,
			updatedAt: t0,
			owner:     document.Actor{ID: "actor_sponsor_t2", TenantID: "tenant_2", Kind: "human", DisplayName: "Alice T2"},
			creator:   document.Actor{ID: "actor_sponsor_t2", TenantID: "tenant_2", Kind: "human", DisplayName: "Alice T2"},
		},
		{
			accountID: "acct_owner_1",
			tenantID:  "tenant_2",
			id:        "doc_trashed_other_tenant",
			title:     "Tenant Two Trashed",
			snippet:   "other tenant trash",
			status:    "trashed",
			sizeBytes: 2048,
			updatedAt: t0,
			trashedAt: t0,
			owner:     document.Actor{ID: "actor_sponsor_t2", TenantID: "tenant_2", Kind: "human", DisplayName: "Alice T2"},
			creator:   document.Actor{ID: "actor_sponsor_t2", TenantID: "tenant_2", Kind: "human", DisplayName: "Alice T2"},
		},
	}
}

func newAgentLibraryDocsTestHarness(t *testing.T, svc *fakeAgentLibraryDocsService, authz agentauth.Authorizer) (*App, *gin.Engine, *libraryPurgeCardStore) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	cardStore := newLibraryPurgeCardStore(svc)
	application := &App{
		logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		signingKey:       []byte("0123456789abcdef0123456789abcdef"),
		agentAuth:        authz,
		agentLibraryDocs: svc,
		cliActions:       NewCliActionRegistry(),
		cliConfirmationRoom: func(_ context.Context, auth agentauth.Authorization) (string, error) {
			if auth.RoomID != "" {
				return auth.RoomID, nil
			}
			return "room_direct_1", nil
		},
		cliOwnershipVerifier: func(_ context.Context, _, _, sponsorActorID, _ string) error {
			if sponsorActorID != "actor_sponsor_1" {
				return typedcard.ErrForbidden
			}
			return nil
		},
	}
	application.cliCreateDecision = cardStore.create
	application.cliActions.replayLookup = cardStore.lookupReplay
	application.registerLibraryTrashCliActionHandlers()

	engine := gin.New()
	engine.Use(application.agentLibraryGalleryNoStoreMiddleware(), application.rejectURLNULMiddleware())
	mountRouteGroup(engine, routeGroup{
		contract: "teamhub-agent-api",
		paramError: func(c *gin.Context, _ reflect.Type, _ error) {
			application.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent API request parameters are invalid")
		},
		middleware: []gin.HandlerFunc{application.agentAPITarget},
		routes: []contractRoute{
			route(http.MethodGet, "/api/agent/v1/library/documents/search", teamhubagentapi.SearchAgentLibraryDocumentsParams{}, application.searchAgentLibraryDocuments),
			route(http.MethodGet, "/api/agent/v1/library/storage/summary", nil, application.getAgentLibraryStorageSummary),
			route(http.MethodGet, "/api/agent/v1/library/trash", teamhubagentapi.ListAgentLibraryTrashParams{}, application.listAgentLibraryTrash),
			route(http.MethodPost, "/api/agent/v1/library/trash/move", nil, application.moveAgentLibraryDocumentsToTrash),
			route(http.MethodPost, "/api/agent/v1/library/trash/restore", nil, application.restoreAgentLibraryTrashDocument),
			route(http.MethodPost, "/api/agent/v1/library/trash/purge", nil, application.purgeAgentLibraryTrash),
		},
	})
	return application, engine, cardStore
}

func doLibraryReq(engine *gin.Engine, method, target, token, body string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

func TestAgentLibraryDocsAuthzIsolationAndStorageInvariants(t *testing.T) {
	t.Parallel()

	endpoints := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/agent/v1/library/documents/search?q=budget", ""},
		{http.MethodGet, "/api/agent/v1/library/storage/summary", ""},
		{http.MethodGet, "/api/agent/v1/library/trash", ""},
		{http.MethodPost, "/api/agent/v1/library/trash/move", `{"document_ids":["doc_active_1"]}`},
		{http.MethodPost, "/api/agent/v1/library/trash/restore", `{"document_id":"doc_trashed_1"}`},
		{http.MethodPost, "/api/agent/v1/library/trash/purge", `{"purge_all":true,"rationale":"cleanup"}`},
	}

	// 1. Unauthenticated / human cookie rejected 401 with Cache-Control: no-store.
	svc := newFakeAgentLibraryDocsService(sampleLibraryDocsRecords()...)
	_, engine, _ := newAgentLibraryDocsTestHarness(t, svc, staticLibraryAuthorizer{auth: sampleAnotherMeLibraryAuth()})
	for _, ep := range endpoints {
		rec := doLibraryReq(engine, ep.method, ep.path, "", ep.body, map[string]string{"Cookie": "linger_session=human_cookie"})
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauth %s %s: status=%d want 401 body=%s", ep.method, ep.path, rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("unauth %s %s: missing Cache-Control: no-store", ep.method, ep.path)
		}
	}

	// 2. General Agent, unbound owner, cross-owner mismatch, ExternalTaint, and Task context rejected 403 on all 6.
	deniedProfiles := []struct {
		name string
		auth agentauth.Authorization
	}{
		{
			name: "general_agent",
			auth: func() agentauth.Authorization {
				a := sampleAnotherMeLibraryAuth()
				p := *a.Principal
				p.AgentType = "general"
				a.Principal = &p
				return a
			}(),
		},
		{
			name: "unbound_owner",
			auth: func() agentauth.Authorization {
				a := sampleAnotherMeLibraryAuth()
				p := *a.Principal
				p.UserArtifactOwnerActorID = ""
				a.Principal = &p
				a.UserArtifactOwnerAccountID = ""
				return a
			}(),
		},
		{
			name: "cross_owner_conflict",
			auth: func() agentauth.Authorization {
				a := sampleAnotherMeLibraryAuth()
				p := *a.Principal
				p.SponsorActorID = "actor_other_human"
				a.Principal = &p
				return a
			}(),
		},
		{
			name: "external_taint",
			auth: func() agentauth.Authorization {
				a := sampleAnotherMeLibraryAuth()
				a.ExternalAttribution = agentauth.ExternalAttribution{ExternalNonOwner: true}
				return a
			}(),
		},
		{
			name: "task_context",
			auth: func() agentauth.Authorization {
				a := sampleAnotherMeLibraryAuth()
				a.ParticipantTaskID = "task_123"
				return a
			}(),
		},
	}
	for _, prof := range deniedProfiles {
		svcCase := newFakeAgentLibraryDocsService(sampleLibraryDocsRecords()...)
		_, engCase, cards := newAgentLibraryDocsTestHarness(t, svcCase, staticLibraryAuthorizer{auth: prof.auth})
		for _, ep := range endpoints {
			rec := doLibraryReq(engCase, ep.method, ep.path, "th_agent_test", ep.body, nil)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s %s %s: status=%d want 403 body=%s", prof.name, ep.method, ep.path, rec.Code, rec.Body.String())
			}
		}
		if len(cards.cards) != 0 {
			t.Fatalf("%s must create 0 confirmation cards, got %d", prof.name, len(cards.cards))
		}
	}

	// 3. Mismatched SponsorAccountID rejected 403 on library_trash_purge with 0 cards.
	mismatchAuth := sampleAnotherMeLibraryAuth()
	mismatchAuth.SponsorAccountID = "acct_other_sponsor"
	svcMismatch := newFakeAgentLibraryDocsService(sampleLibraryDocsRecords()...)
	_, engMismatch, cardsMismatch := newAgentLibraryDocsTestHarness(t, svcMismatch, staticLibraryAuthorizer{auth: mismatchAuth})
	recMismatch := doLibraryReq(engMismatch, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test", `{"purge_all":true}`, nil)
	if recMismatch.Code != http.StatusForbidden || len(cardsMismatch.cards) != 0 {
		t.Fatalf("mismatched sponsor account: status=%d cards=%d body=%s", recMismatch.Code, len(cardsMismatch.cards), recMismatch.Body.String())
	}

	// 4. read_only_sweep: GET 200, writes 403 with 0 cards.
	sweepAuth := sampleAnotherMeLibraryAuth()
	sweepAuth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	svcSweep := newFakeAgentLibraryDocsService(sampleLibraryDocsRecords()...)
	_, engSweep, cardsSweep := newAgentLibraryDocsTestHarness(t, svcSweep, staticLibraryAuthorizer{auth: sweepAuth})
	for _, ep := range endpoints {
		rec := doLibraryReq(engSweep, ep.method, ep.path, "th_agent_test", ep.body, nil)
		if ep.method == http.MethodGet && rec.Code != http.StatusOK {
			t.Fatalf("read_only_sweep GET %s: status=%d want 200 body=%s", ep.path, rec.Code, rec.Body.String())
		}
		if ep.method == http.MethodPost && rec.Code != http.StatusForbidden {
			t.Fatalf("read_only_sweep POST %s: status=%d want 403 body=%s", ep.path, rec.Code, rec.Body.String())
		}
	}
	if len(cardsSweep.cards) != 0 {
		t.Fatalf("read_only_sweep must create 0 cards, got %d", len(cardsSweep.cards))
	}

	// 5. Storage summary hardcodes IncludeDatabaseSize=false and omits database_size_bytes.
	recStorage := doLibraryReq(engine, http.MethodGet, "/api/agent/v1/library/storage/summary", "th_agent_test", "", nil)
	if recStorage.Code != http.StatusOK {
		t.Fatalf("storage summary: status=%d body=%s", recStorage.Code, recStorage.Body.String())
	}
	if svc.lastStorageInput.IncludeDatabaseSize {
		t.Fatalf("IncludeDatabaseSize must be hardcoded false")
	}
	if svc.lastStorageInput.TenantID != "tenant_1" {
		t.Fatalf("TenantID must be server-pinned to tenant_1, got %q", svc.lastStorageInput.TenantID)
	}
	var storageMap map[string]any
	if err := json.Unmarshal(recStorage.Body.Bytes(), &storageMap); err != nil {
		t.Fatalf("decode storage summary: %v", err)
	}
	if _, exists := storageMap["database_size_bytes"]; exists {
		t.Fatalf("database_size_bytes must NEVER appear in Agent storage summary: %s", recStorage.Body.String())
	}

	// 6. Cross-tenant isolation and zero existence oracle across all 6 routes.
	recTenantParam := doLibraryReq(engine, http.MethodGet, "/api/agent/v1/library/documents/search?q=budget&tenant_id=tenant_2", "th_agent_test", "", nil)
	if recTenantParam.Code != http.StatusBadRequest {
		t.Fatalf("caller-supplied tenant_id must fail 400, got %d", recTenantParam.Code)
	}
	recSearch := doLibraryReq(engine, http.MethodGet, "/api/agent/v1/library/documents/search?q=budget", "th_agent_test", "", nil)
	if recSearch.Code != http.StatusOK || strings.Contains(recSearch.Body.String(), "doc_other_tenant") {
		t.Fatalf("search leaked cross-tenant doc or failed: status=%d body=%s", recSearch.Code, recSearch.Body.String())
	}
	recMoveCross := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test", `{"document_ids":["doc_other_tenant"]}`, nil)
	recMoveMissing := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test", `{"document_ids":["doc_nonexistent_xyz"]}`, nil)
	if recMoveCross.Code != http.StatusNotFound || recMoveMissing.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant move=%d missing move=%d, both want 404", recMoveCross.Code, recMoveMissing.Code)
	}
	recRestoreCross := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/restore", "th_agent_test", `{"document_id":"doc_trashed_other_tenant"}`, nil)
	recRestoreMissing := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/restore", "th_agent_test", `{"document_id":"doc_nonexistent_xyz"}`, nil)
	if recRestoreCross.Code != http.StatusNotFound || recRestoreMissing.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant restore=%d missing restore=%d, both want 404", recRestoreCross.Code, recRestoreMissing.Code)
	}
	recPurgeCross := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test", `{"document_ids":["doc_trashed_other_tenant"]}`, nil)
	recPurgeMissing := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test", `{"document_ids":["doc_nonexistent_xyz"]}`, nil)
	if recPurgeCross.Code != http.StatusConflict || recPurgeMissing.Code != http.StatusConflict {
		t.Fatalf("cross-tenant purge=%d missing purge=%d, both want 409", recPurgeCross.Code, recPurgeMissing.Code)
	}
}

func TestAgentLibraryDocsValidationSanitizationAndTimeout(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentLibraryDocsService(sampleLibraryDocsRecords()...)
	_, engine, _ := newAgentLibraryDocsTestHarness(t, svc, staticLibraryAuthorizer{auth: sampleAnotherMeLibraryAuth()})

	// Sanitization: search response strips bidi, host paths, signed URLs, secrets, and omits access_v2.
	rec := doLibraryReq(engine, http.MethodGet, "/api/agent/v1/library/documents/search?q=budget", "th_agent_test", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("search status=%d body=%s", rec.Code, rec.Body.String())
	}
	raw := rec.Body.String()
	for _, forbidden := range []string{"/Users/alice", "/home/alice", "X-Amz-Signature", "sk-1234567890", "ghp_1234567890", "\u202e", "\u2066", "access_v2", "account_id"} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("search response leaked %q: %s", forbidden, raw)
		}
	}

	// Search timeout maps to lowercase 503 dependency_unavailable.
	svc.searchErr = &pgconn.PgError{Code: "57014", Message: "canceling statement due to statement timeout"}
	recTimeout := doLibraryReq(engine, http.MethodGet, "/api/agent/v1/library/documents/search?q=budget", "th_agent_test", "", nil)
	if recTimeout.Code != http.StatusServiceUnavailable {
		t.Fatalf("timeout status=%d want 503 body=%s", recTimeout.Code, recTimeout.Body.String())
	}
	var env teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recTimeout.Body.Bytes(), &env); err != nil || env.Error.Code != teamhubagentapi.AgentApiErrorCodeDependencyUnavailable {
		t.Fatalf("timeout error envelope=%+v err=%v", env, err)
	}
	svc.searchErr = nil

	// Strict JSON validation across move / restore / purge.
	badBodies := []struct {
		path string
		body string
	}{
		{"/api/agent/v1/library/trash/move", `null`},
		{"/api/agent/v1/library/trash/move", `[]`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":["doc_active_1"]}{"extra":1}`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":["doc_active_1"],"document_ids":["doc_active_1"]}`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":["doc_active_1"],"Document_Ids":["doc_active_1"]}`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":[null]}`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":["doc_active_1"],"dry_run":null}`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":["doc_active_1"],"unknown_key":true}`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":["doc_active_1"],"execution_run_id":"run_spoof"}`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":[]}`},
		{"/api/agent/v1/library/trash/move", `{"document_ids":["doc_active_1","doc_active_1"]}`},
		{"/api/agent/v1/library/trash/restore", `{"document_id":"doc_trashed_1\u0000"}`},
		{"/api/agent/v1/library/trash/purge", `{}`},
		{"/api/agent/v1/library/trash/purge", `{"purge_all":false}`},
		{"/api/agent/v1/library/trash/purge", `{"purge_all":true,"document_ids":["doc_trashed_1"]}`},
		{"/api/agent/v1/library/trash/purge", `{"document_ids":["doc_trashed_1","doc_trashed_1"]}`},
		{"/api/agent/v1/library/trash/purge", `{"purge_all":true,"rationale":"   "}`},
	}
	for _, tc := range badBodies {
		r := doLibraryReq(engine, http.MethodPost, tc.path, "th_agent_test", tc.body, nil)
		if r.Code != http.StatusBadRequest {
			t.Fatalf("POST %s body=%s: status=%d want 400 resp=%s", tc.path, tc.body, r.Code, r.Body.String())
		}
	}

	// operation_id header-vs-body mismatch fails closed 400.
	recMismatch := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test",
		`{"document_ids":["doc_active_1"],"operation_id":"op_body"}`,
		map[string]string{"X-TeamHub-Operation-Id": "op_header"})
	if recMismatch.Code != http.StatusBadRequest {
		t.Fatalf("operation_id mismatch status=%d want 400 body=%s", recMismatch.Code, recMismatch.Body.String())
	}
}

func TestAgentLibraryTrashTierBAndTierCLifecycle(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentLibraryDocsService(sampleLibraryDocsRecords()...)
	application, engine, cardStore := newAgentLibraryDocsTestHarness(t, svc, staticLibraryAuthorizer{auth: sampleAnotherMeLibraryAuth()})

	// 1. Tier B move --dry-run: 0 mutations, 0 idempotency records, returns ltrashv1 token.
	recDryMove := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test",
		`{"document_ids":["doc_active_1"],"dry_run":true,"operation_id":"op_dry_ignored"}`, nil)
	if recDryMove.Code != http.StatusOK {
		t.Fatalf("move dry-run status=%d body=%s", recDryMove.Code, recDryMove.Body.String())
	}
	var movePlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(recDryMove.Body.Bytes(), &movePlan); err != nil {
		t.Fatalf("decode move plan: %v", err)
	}
	if !movePlan.DryRun || movePlan.AffectedCount != 1 || !strings.HasPrefix(movePlan.ExpectedStateVersion, "ltrashv1:") {
		t.Fatalf("unexpected move plan: %+v", movePlan)
	}
	if svc.docs["doc_active_1"].status != "active" || len(svc.replays) != 0 {
		t.Fatalf("dry-run must not mutate or save idempotency records")
	}

	// 2. Stale expected_state_version fails 409 version_conflict with fresh current_state_version.
	recStaleMove := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test",
		`{"document_ids":["doc_active_1"],"expected_state_version":"ltrashv1:stale000"}`, nil)
	if recStaleMove.Code != http.StatusConflict {
		t.Fatalf("stale move status=%d want 409 body=%s", recStaleMove.Code, recStaleMove.Body.String())
	}
	var staleEnv teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recStaleMove.Body.Bytes(), &staleEnv); err != nil ||
		staleEnv.Error.Code != teamhubagentapi.AgentApiErrorCodeVersionConflict ||
		staleEnv.Error.Details == nil || staleEnv.Error.Details.CurrentStateVersion == nil ||
		*staleEnv.Error.Details.CurrentStateVersion != movePlan.ExpectedStateVersion {
		t.Fatalf("stale move must return fresh current_state_version=%q, got %+v", movePlan.ExpectedStateVersion, staleEnv)
	}

	// 3. Apply move with matching version + operation_id -> succeeds; replay after restore still returns original result!
	moveBody := fmt.Sprintf(`{"document_ids":["doc_active_1"],"expected_state_version":%q,"operation_id":"op_shared_1"}`, movePlan.ExpectedStateVersion)
	recMove := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test", moveBody, nil)
	if recMove.Code != http.StatusOK || svc.docs["doc_active_1"].status != "trashed" {
		t.Fatalf("move apply failed: status=%d doc_status=%q body=%s", recMove.Code, svc.docs["doc_active_1"].status, recMove.Body.String())
	}

	// Restore doc_active_1 via a different operation_id so live state changes, then replay op_shared_1.
	recRestore := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/restore", "th_agent_test",
		`{"document_id":"doc_active_1","operation_id":"op_restore_1"}`, nil)
	if recRestore.Code != http.StatusOK || svc.docs["doc_active_1"].status != "active" {
		t.Fatalf("restore failed: status=%d body=%s", recRestore.Code, recRestore.Body.String())
	}
	recMoveReplay := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test", moveBody, nil)
	if recMoveReplay.Code != http.StatusOK || recMoveReplay.Body.String() != recMove.Body.String() {
		t.Fatalf("Tier B replay after state drift failed: status=%d body=%s want=%s", recMoveReplay.Code, recMoveReplay.Body.String(), recMove.Body.String())
	}
	if svc.docs["doc_active_1"].status != "active" {
		t.Fatalf("replaying move must not re-mutate live state")
	}

	// 4. Cross-tier operation_id reuse (move -> restore and move -> purge) fails closed 409 idempotency_conflict!
	recCrossRestore := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/restore", "th_agent_test",
		`{"document_id":"doc_trashed_1","operation_id":"op_shared_1"}`, nil)
	if recCrossRestore.Code != http.StatusConflict {
		t.Fatalf("cross-op restore status=%d want 409", recCrossRestore.Code)
	}
	recCrossPurge := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"purge_all":true,"operation_id":"op_shared_1"}`, nil)
	if recCrossPurge.Code != http.StatusConflict || len(cardStore.cards) != 0 {
		t.Fatalf("cross-tier purge status=%d cards=%d want 409/0 body=%s", recCrossPurge.Code, len(cardStore.cards), recCrossPurge.Body.String())
	}
	var crossEnv teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recCrossPurge.Body.Bytes(), &crossEnv); err != nil || crossEnv.Error.Code != teamhubagentapi.AgentApiErrorCodeIdempotencyConflict {
		t.Fatalf("cross-tier purge code=%q want idempotency_conflict", crossEnv.Error.Code)
	}

	// 5. All-protected selective purge fails 409 version_conflict with 0 cards!
	recAllProtected := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"document_ids":["doc_trashed_protected"],"rationale":"try protected"}`, nil)
	if recAllProtected.Code != http.StatusConflict || len(cardStore.cards) != 0 {
		t.Fatalf("all-protected purge: status=%d cards=%d want 409/0 body=%s", recAllProtected.Code, len(cardStore.cards), recAllProtected.Body.String())
	}

	// 6. Selective purge dry-run surfaces eligible_count=1, protected_count=1, reclaimable_bytes=8192, lpurgev1 token.
	recDryPurge := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"document_ids":["doc_trashed_1","doc_trashed_protected"],"dry_run":true}`, nil)
	if recDryPurge.Code != http.StatusOK {
		t.Fatalf("purge dry-run status=%d body=%s", recDryPurge.Code, recDryPurge.Body.String())
	}
	var purgePlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(recDryPurge.Body.Bytes(), &purgePlan); err != nil {
		t.Fatalf("decode purge plan: %v", err)
	}
	if purgePlan.AffectedCount != 1 || !purgePlan.RequiresConfirmation || !strings.HasPrefix(purgePlan.ExpectedStateVersion, "lpurgev1:") {
		t.Fatalf("unexpected purge plan: %+v", purgePlan)
	}

	// 7. Real selective purge creates critical + irreversible confirmation card with frozen targets.
	purgeReqBody := fmt.Sprintf(`{"document_ids":["doc_trashed_1","doc_trashed_protected"],"rationale":"Reclaim /Users/alice/secret space","expected_state_version":%q,"operation_id":"op_purge_sel_1"}`, purgePlan.ExpectedStateVersion)
	recPurge := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test", purgeReqBody, nil)
	if recPurge.Code != http.StatusOK || len(cardStore.cards) != 1 {
		t.Fatalf("purge card creation failed: status=%d cards=%d body=%s", recPurge.Code, len(cardStore.cards), recPurge.Body.String())
	}
	card := cardStore.cards[0]
	view := card.command.CliActionConfirmation.View
	if view.ActionCode != "docs.trash.purge" || view.RiskLevel != typedcard.CliActionRiskLevelCritical ||
		!slices.Contains(view.RiskFlags, typedcard.CliActionRiskFlagIrreversible) || view.CanRemember {
		t.Fatalf("unexpected Tier C card view: %+v", view)
	}
	if strings.Contains(view.AgentRationale, "/Users/alice") {
		t.Fatalf("rationale host path was not sanitized: %q", view.AgentRationale)
	}

	// 8. #3226 replay-before-live-state: even after doc_trashed_1 is restored+re-trashed (drifting trashed_at & state version!),
	// replaying the EXACT same selective purge request with op_purge_sel_1 still returns the pending 200 receipt!
	savedTrashedAt := svc.docs["doc_trashed_1"].trashedAt
	svc.docs["doc_trashed_1"].trashedAt = savedTrashedAt.Add(5 * time.Second)
	recReplayAfterDrift := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test", purgeReqBody, nil)
	if recReplayAfterDrift.Code != http.StatusOK || len(cardStore.cards) != 1 {
		t.Fatalf("#3226 replay after drift failed: status=%d cards=%d body=%s", recReplayAfterDrift.Code, len(cardStore.cards), recReplayAfterDrift.Body.String())
	}

	// 9. TOCTOU check MUST fail closed when doc_trashed_1 was restored+re-trashed (trashed_at drifted)!
	handler, ok := application.cliActions.Lookup("docs.trash.purge")
	if !ok {
		t.Fatalf("docs.trash.purge executor not registered")
	}
	if err := handler.CheckTOCTOU(context.Background(), card.command.CliActionConfirmation.Request); !errors.Is(err, ErrCliActionStateConflict) {
		t.Fatalf("selective TOCTOU after restore+re-trash: err=%v want ErrCliActionStateConflict", err)
	}
	// Direct execute with drifted trashed_at also fails closed via PurgeTrash ErrTrashSnapshotChanged -> state_conflict.
	resDrifted, err := handler.Execute(context.Background(), typedcard.ClaimedDecision{TenantID: "tenant_1"}, card.command.CliActionConfirmation.Request)
	if err != nil || resDrifted.Status != "failed" || !strings.Contains(resDrifted.Outcome, "state_conflict") {
		t.Fatalf("execute after drift must fail state_conflict: res=%+v err=%v", resDrifted, err)
	}

	// 10. Restore original trashed_at -> Sponsor approval succeeds and skips protected item!
	svc.docs["doc_trashed_1"].trashedAt = savedTrashedAt
	if err := handler.CheckTOCTOU(context.Background(), card.command.CliActionConfirmation.Request); err != nil {
		t.Fatalf("selective TOCTOU should pass when unchanged: %v", err)
	}
	// Non-Sponsor rejection via ownership verifier.
	if err := application.cliOwnershipVerifier(context.Background(), "tenant_1", "actor_agent_1", "actor_not_sponsor", ""); !errors.Is(err, typedcard.ErrForbidden) {
		t.Fatalf("non-sponsor ownership check must fail ErrForbidden, got %v", err)
	}
	resExec, err := handler.Execute(context.Background(), typedcard.ClaimedDecision{TenantID: "tenant_1"}, card.command.CliActionConfirmation.Request)
	if err != nil || resExec.Status != "succeeded" {
		t.Fatalf("Sponsor approval execution failed: res=%+v err=%v", resExec, err)
	}
	dataMap, ok := resExec.Data.(map[string]any)
	if !ok || dataMap["purged_documents"] != 1 || dataMap["skipped_documents"] != 1 || dataMap["freed_bytes"] != int64(8192) {
		t.Fatalf("unexpected purge execution data: %+v", resExec.Data)
	}
	if svc.docs["doc_trashed_1"].status != "purged" || svc.docs["doc_trashed_protected"].status != "trashed" {
		t.Fatalf("expected eligible doc purged and protected doc preserved")
	}

	// 11. purge_all TOCTOU conflict when SnapshotToken drifts.
	svc.docs["doc_active_1"].status = "trashed"
	svc.docs["doc_active_1"].trashedAt = time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)
	recPurgeAll := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"purge_all":true,"rationale":"empty trash","operation_id":"op_purge_all_1"}`, nil)
	if recPurgeAll.Code != http.StatusOK || len(cardStore.cards) != 2 {
		t.Fatalf("purge_all card failed: status=%d cards=%d body=%s", recPurgeAll.Code, len(cardStore.cards), recPurgeAll.Body.String())
	}
	cardAll := cardStore.cards[1]
	// Drift SnapshotToken by adding a new trashed doc.
	svc.docs["doc_new_trashed"] = &fakeLibraryDocRecord{
		accountID: "acct_owner_1",
		tenantID:  "tenant_1",
		id:        "doc_new_trashed",
		title:     "Newly Trashed",
		status:    "trashed",
		sizeBytes: 1024,
		trashedAt: time.Date(2026, 12, 30, 9, 5, 0, 0, time.UTC),
	}
	if err := handler.CheckTOCTOU(context.Background(), cardAll.command.CliActionConfirmation.Request); !errors.Is(err, ErrCliActionStateConflict) {
		t.Fatalf("purge_all TOCTOU after trash snapshot drift: err=%v want ErrCliActionStateConflict", err)
	}
	resAllDrifted, err := handler.Execute(context.Background(), typedcard.ClaimedDecision{TenantID: "tenant_1"}, cardAll.command.CliActionConfirmation.Request)
	if err != nil || resAllDrifted.Status != "failed" || !strings.Contains(resAllDrifted.Outcome, "state_conflict") {
		t.Fatalf("purge_all execute after drift must fail state_conflict: res=%+v err=%v", resAllDrifted, err)
	}
}

func TestAgentLibraryTrashR1ReviewRegressions(t *testing.T) {
	t.Parallel()

	// 1. Finding 1 [P1]: Protection expiry without trashed_at change fails closed in CheckTOCTOU AND Execute with 0 deletions for BOTH purge_all and selective modes.
	svc := newFakeAgentLibraryDocsService(sampleLibraryDocsRecords()...)
	application, engine, cardStore := newAgentLibraryDocsTestHarness(t, svc, staticLibraryAuthorizer{auth: sampleAnotherMeLibraryAuth()})
	handler, ok := application.cliActions.Lookup("docs.trash.purge")
	if !ok {
		t.Fatalf("docs.trash.purge executor missing")
	}

	recCardAll := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"purge_all":true,"rationale":"empty trash","operation_id":"op_r1_all"}`, nil)
	if recCardAll.Code != http.StatusOK {
		t.Fatalf("purge_all card: status=%d body=%s", recCardAll.Code, recCardAll.Body.String())
	}
	recCardSel := doLibraryReq(engine, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"document_ids":["doc_trashed_1","doc_trashed_protected"],"rationale":"purge sel","operation_id":"op_r1_sel"}`, nil)
	if recCardSel.Code != http.StatusOK {
		t.Fatalf("selective card: status=%d body=%s", recCardSel.Code, recCardSel.Body.String())
	}

	// Expire protection on doc_trashed_protected WITHOUT changing trashed_at!
	svc.docs["doc_trashed_protected"].protected = false
	for idx, label := range []string{"purge_all", "selective"} {
		card := cardStore.cards[idx]
		if err := handler.CheckTOCTOU(context.Background(), card.command.CliActionConfirmation.Request); !errors.Is(err, ErrCliActionStateConflict) {
			t.Fatalf("%s CheckTOCTOU after protection expiry: err=%v want ErrCliActionStateConflict", label, err)
		}
		execRes, err := handler.Execute(context.Background(), typedcard.ClaimedDecision{TenantID: "tenant_1"}, card.command.CliActionConfirmation.Request)
		if err != nil || execRes.Status != "failed" || !strings.Contains(execRes.Outcome, "state_conflict") {
			t.Fatalf("%s Execute after protection expiry: res=%+v err=%v", label, execRes, err)
		}
	}
	if svc.docs["doc_trashed_1"].status != "trashed" || svc.docs["doc_trashed_protected"].status != "trashed" {
		t.Fatalf("eligibility drift must delete 0 documents: d1=%q dp=%q", svc.docs["doc_trashed_1"].status, svc.docs["doc_trashed_protected"].status)
	}

	// 2. Finding 2 [P2]: Protected document titles are NEVER included in dry-run or FrozenDiff purged titles,
	//    and (+N more) reflects exact full plan.EligibleCount even when sample targets are capped at 10.
	t0 := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	manyRecs := make([]*fakeLibraryDocRecord, 0, 14)
	for i := 0; i < 12; i++ {
		manyRecs = append(manyRecs, &fakeLibraryDocRecord{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			id:        fmt.Sprintf("doc_el_%02d", i),
			title:     fmt.Sprintf("Eligible Doc %02d", i),
			status:    "trashed",
			sizeBytes: 1024,
			updatedAt: t0.Add(time.Duration(i) * time.Minute),
			trashedAt: t0.Add(time.Duration(i) * time.Minute),
		})
	}
	manyRecs = append(manyRecs, &fakeLibraryDocRecord{
		accountID: "acct_owner_1",
		tenantID:  "tenant_1",
		id:        "doc_prot_top",
		title:     "Protected Secret DoNotPurge",
		status:    "trashed",
		protected: true,
		sizeBytes: 2048,
		updatedAt: t0.Add(30 * time.Minute),
		trashedAt: t0.Add(30 * time.Minute),
	})
	svcMany := newFakeAgentLibraryDocsService(manyRecs...)
	_, engMany, cardsMany := newAgentLibraryDocsTestHarness(t, svcMany, staticLibraryAuthorizer{auth: sampleAnotherMeLibraryAuth()})
	recDryMany := doLibraryReq(engMany, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"purge_all":true,"dry_run":true}`, nil)
	if recDryMany.Code != http.StatusOK {
		t.Fatalf("dry-run many: status=%d body=%s", recDryMany.Code, recDryMany.Body.String())
	}
	if strings.Contains(recDryMany.Body.String(), "Protected Secret DoNotPurge") {
		t.Fatalf("protected doc title leaked into dry-run purged titles: %s", recDryMany.Body.String())
	}
	if !strings.Contains(recDryMany.Body.String(), "(+7 more)") {
		t.Fatalf("dry-run purged titles must show accurate full count (+7 more for 12 eligible - 5 shown): %s", recDryMany.Body.String())
	}
	recCardMany := doLibraryReq(engMany, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"purge_all":true,"operation_id":"op_many_1"}`, nil)
	if recCardMany.Code != http.StatusOK || len(cardsMany.cards) != 1 {
		t.Fatalf("card many: status=%d cards=%d body=%s", recCardMany.Code, len(cardsMany.cards), recCardMany.Body.String())
	}
	diffJSON, _ := json.Marshal(cardsMany.cards[0].command.CliActionConfirmation.View.FrozenDiff)
	if strings.Contains(string(diffJSON), "Protected Secret DoNotPurge") || !strings.Contains(string(diffJSON), "(+7 more)") {
		t.Fatalf("card FrozenDiff must exclude protected titles and keep full (+7 more) count: %s", string(diffJSON))
	}

	// 3. Finding 3 [P2]: Zero-eligible --dry-run on docs.trash.purge fails closed with HTTP 409 consistently with apply.
	svcZero := newFakeAgentLibraryDocsService(
		&fakeLibraryDocRecord{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			id:        "doc_only_prot",
			title:     "Only Protected",
			status:    "trashed",
			protected: true,
			sizeBytes: 4096,
			trashedAt: t0,
		},
	)
	_, engZero, _ := newAgentLibraryDocsTestHarness(t, svcZero, staticLibraryAuthorizer{auth: sampleAnotherMeLibraryAuth()})
	for _, body := range []string{
		`{"purge_all":true,"dry_run":true}`,
		`{"document_ids":["doc_only_prot"],"dry_run":true}`,
		`{"document_ids":["doc_nonexistent"],"dry_run":true}`,
	} {
		r := doLibraryReq(engZero, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test", body, nil)
		if r.Code != http.StatusConflict {
			t.Fatalf("zero-eligible dry-run body=%s: status=%d want 409 resp=%s", body, r.Code, r.Body.String())
		}
	}
	svcEmpty := newFakeAgentLibraryDocsService()
	_, engEmpty, _ := newAgentLibraryDocsTestHarness(t, svcEmpty, staticLibraryAuthorizer{auth: sampleAnotherMeLibraryAuth()})
	if r := doLibraryReq(engEmpty, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test", `{"purge_all":true,"dry_run":true}`, nil); r.Code != http.StatusConflict {
		t.Fatalf("empty trash dry-run: status=%d want 409 resp=%s", r.Code, r.Body.String())
	}

	// 4. Finding 4 [P2]: target_id and target_name are paired from the SAME matched/eligible document.
	svcPair := newFakeAgentLibraryDocsService(sampleLibraryDocsRecords()...)
	_, engPair, _ := newAgentLibraryDocsTestHarness(t, svcPair, staticLibraryAuthorizer{auth: sampleAnotherMeLibraryAuth()})
	recMovePair := doLibraryReq(engPair, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test",
		`{"document_ids":["doc_000_missing","doc_active_1"],"dry_run":true}`, nil)
	if recMovePair.Code != http.StatusOK {
		t.Fatalf("move pair dry-run: status=%d body=%s", recMovePair.Code, recMovePair.Body.String())
	}
	var movePairPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(recMovePair.Body.Bytes(), &movePairPlan); err != nil {
		t.Fatalf("decode move pair plan: %v", err)
	}
	if movePairPlan.FrozenDiff.TargetId != "doc_active_1" || !strings.Contains(derefString(movePairPlan.FrozenDiff.TargetName), "Budget") {
		t.Fatalf("move dry-run target_id/target_name mismatch: id=%q name=%q", movePairPlan.FrozenDiff.TargetId, derefString(movePairPlan.FrozenDiff.TargetName))
	}

	recPurgePair := doLibraryReq(engPair, http.MethodPost, "/api/agent/v1/library/trash/purge", "th_agent_test",
		`{"document_ids":["doc_000_missing","doc_trashed_protected","doc_trashed_1"],"dry_run":true}`, nil)
	if recPurgePair.Code != http.StatusOK {
		t.Fatalf("purge pair dry-run: status=%d body=%s", recPurgePair.Code, recPurgePair.Body.String())
	}
	var purgePairPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(recPurgePair.Body.Bytes(), &purgePairPlan); err != nil {
		t.Fatalf("decode purge pair plan: %v", err)
	}
	if purgePairPlan.FrozenDiff.TargetId != "doc_trashed_1" || !strings.Contains(derefString(purgePairPlan.FrozenDiff.TargetName), "Old Draft") {
		t.Fatalf("purge dry-run target_id/target_name must pair from first eligible doc: id=%q name=%q", purgePairPlan.FrozenDiff.TargetId, derefString(purgePairPlan.FrozenDiff.TargetName))
	}

	// 5. Finding 5 [P2]: Already-trashed no-ops in docs trash move (--dry-run and execute + replay).
	recDryNoop := doLibraryReq(engPair, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test",
		`{"document_ids":["doc_trashed_1"],"dry_run":true}`, nil)
	if recDryNoop.Code != http.StatusOK {
		t.Fatalf("move already-trashed dry-run: status=%d body=%s", recDryNoop.Code, recDryNoop.Body.String())
	}
	var noopPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(recDryNoop.Body.Bytes(), &noopPlan); err != nil {
		t.Fatalf("decode noop plan: %v", err)
	}
	if noopPlan.AffectedCount != 0 || len(noopPlan.RiskFlags) != 0 ||
		derefString(noopPlan.FrozenDiff.StateBefore) != "trashed" || derefString(noopPlan.FrozenDiff.StateAfter) != "trashed" ||
		len(noopPlan.FrozenDiff.Changes) != 0 || !strings.Contains(noopPlan.FrozenDiff.Summary, "0 active Document(s) to move") {
		t.Fatalf("already-trashed dry-run must report unchanged trashed no-op: %+v", noopPlan)
	}

	recExecMixed := doLibraryReq(engPair, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test",
		`{"document_ids":["doc_active_1","doc_trashed_1","doc_missing_9"],"operation_id":"op_mixed_1"}`, nil)
	if recExecMixed.Code != http.StatusOK {
		t.Fatalf("move mixed execute: status=%d body=%s", recExecMixed.Code, recExecMixed.Body.String())
	}
	var mixedRes teamhubagentapi.AgentLibraryTrashMoveResult
	if err := json.Unmarshal(recExecMixed.Body.Bytes(), &mixedRes); err != nil {
		t.Fatalf("decode mixed move result: %v", err)
	}
	if !slices.Equal(mixedRes.Succeeded, []string{"doc_active_1"}) ||
		!slices.Equal(mixedRes.AlreadyTrashed, []string{"doc_trashed_1"}) ||
		len(mixedRes.Failed) != 1 || mixedRes.Failed[0].DocumentId != "doc_missing_9" {
		t.Fatalf("mixed move result must separate newly moved vs already trashed vs failed: %+v", mixedRes)
	}
	// Replay must return identical already_trashed + succeeded arrays.
	recReplayMixed := doLibraryReq(engPair, http.MethodPost, "/api/agent/v1/library/trash/move", "th_agent_test",
		`{"document_ids":["doc_active_1","doc_trashed_1","doc_missing_9"],"operation_id":"op_mixed_1"}`, nil)
	if recReplayMixed.Code != http.StatusOK || recReplayMixed.Body.String() != recExecMixed.Body.String() {
		t.Fatalf("mixed move replay mismatch: got=%s want=%s", recReplayMixed.Body.String(), recExecMixed.Body.String())
	}
}

func TestFormatSampleDocumentTitlesPreservesCompleteMoreSuffix(t *testing.T) {
	t.Parallel()

	// 1. Five 42-rune titles (218 runes joined) + totalCount=20 previously overflowed 220
	//    and clipped "(+15 more)" mid-suffix. Must stop at 4 titles and preserve complete "(+16 more)".
	titles42 := []string{
		strings.Repeat("A", 42),
		strings.Repeat("B", 42),
		strings.Repeat("C", 42),
		strings.Repeat("D", 42),
		strings.Repeat("E", 42),
	}
	got42 := formatSampleDocumentTitles(titles42, 20)
	if len([]rune(got42)) > 220 {
		t.Fatalf("exceeded 220 runes: len=%d got=%q", len([]rune(got42)), got42)
	}
	if !strings.HasSuffix(got42, " (+16 more)") {
		t.Fatalf("must preserve intact (+16 more) suffix for 4 shown of 20, got=%q", got42)
	}
	if strings.Contains(got42, "EEEEE") {
		t.Fatalf("5th overflowing title must not be included when suffix reports (+16 more), got=%q", got42)
	}

	// 2. Five 40-rune titles (208 runes joined) + " (+15 more)" (11 runes) = 219 <= 220 -> all 5 fit intact.
	titles40 := []string{
		strings.Repeat("A", 40),
		strings.Repeat("B", 40),
		strings.Repeat("C", 40),
		strings.Repeat("D", 40),
		strings.Repeat("E", 40),
	}
	got40 := formatSampleDocumentTitles(titles40, 20)
	if len([]rune(got40)) > 220 || !strings.HasSuffix(got40, " (+15 more)") || !strings.Contains(got40, "EEEEE") {
		t.Fatalf("5 titles totaling 208 runes should fit with complete (+15 more), got=%q (runes=%d)", got40, len([]rune(got40)))
	}

	// 3. Five 41-rune titles (213 runes joined) + " (+15 more)" (11 runes) = 224 > 220 -> 4 shown + " (+16 more)".
	titles41 := []string{
		strings.Repeat("A", 41),
		strings.Repeat("B", 41),
		strings.Repeat("C", 41),
		strings.Repeat("D", 41),
		strings.Repeat("E", 41),
	}
	got41 := formatSampleDocumentTitles(titles41, 20)
	if len([]rune(got41)) > 220 || !strings.HasSuffix(got41, " (+16 more)") {
		t.Fatalf("5x41-rune titles must fall back to 4 shown + (+16 more), got=%q (runes=%d)", got41, len([]rune(got41)))
	}

	// 4. Single very long title with totalCount > 1 under tight budget clips title and preserves complete suffix.
	gotTight := formatSampleDocumentTitlesWithBudget([]string{strings.Repeat("Z", 120)}, 5, 30)
	if len([]rune(gotTight)) > 30 || !strings.HasSuffix(gotTight, " (+4 more)") {
		t.Fatalf("tight budget single title must preserve intact (+4 more), got=%q (runes=%d)", gotTight, len([]rune(gotTight)))
	}

	// 4b. When suffix alone exhausts a tiny budget (0 title runes fit), report all 5 as remaining — never count an empty title as shown.
	gotZeroFit := formatSampleDocumentTitlesWithBudget([]string{"Very Long Title"}, 5, 10)
	if gotZeroFit != "(+5 more)" {
		t.Fatalf("tiny budget with 0 titles fitting must report (+5 more), got=%q", gotZeroFit)
	}

	// 5. Exact fit without extra items emits no (+N more) suffix.
	gotExact := formatSampleDocumentTitles([]string{"Alpha", "Beta"}, 2)
	if gotExact != "Alpha, Beta" {
		t.Fatalf("exact match unexpected: got=%q", gotExact)
	}
}
