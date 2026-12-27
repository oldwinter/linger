package integration_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

type wikiRollbackHTTPResponse struct {
	Status  string `json:"status"`
	Version struct {
		ID                 string  `json:"id"`
		DocumentID         string  `json:"document_id"`
		VersionNumber      int     `json:"version_number"`
		SHA256             string  `json:"sha256"`
		SizeBytes          int64   `json:"size_bytes"`
		Source             string  `json:"source"`
		BaseVersionID      *string `json:"base_version_id"`
		SourceInvocationID *string `json:"source_invocation_id"`
	} `json:"version"`
	RestoredFromVersionID     string `json:"restored_from_version_id"`
	RestoredFromVersionNumber int    `json:"restored_from_version_number"`
	WikiRevisionID            string `json:"wiki_revision_id"`
}

type wikiRollbackErrorResponse struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Details []struct {
			Field  string `json:"field"`
			Reason string `json:"reason"`
		} `json:"details"`
	} `json:"error"`
}

type wikiDocumentCapabilityResponse struct {
	ID                     string `json:"id"`
	CanRollbackWikiVersion *bool  `json:"can_rollback_wiki_version"`
	Capabilities           struct {
		Read  bool `json:"read"`
		Write bool `json:"write"`
	} `json:"capabilities"`
}

func TestPersonalWikiVersionRollbackIntegration(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 16<<20)
	if err != nil {
		t.Fatalf("open local artifact store: %v", err)
	}

	wikiID := "wiki_rb_" + suffix
	initialRevisionID := "wiki_rev_init_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO personal_wikis(
		id,tenant_id,owner_actor_id,current_revision_id,published_generation,published_at
	) VALUES($1,$2,'actor_acme_alice',$3,1,clock_timestamp())`,
		wikiID, acmeTenant, initialRevisionID); err != nil {
		t.Fatalf("seed personal wiki: %v", err)
	}

	putMarkdownObject := func(markdown string) (artifactstore.Object, string) {
		t.Helper()
		digest := sha256.Sum256([]byte(markdown))
		key := "object_" + hex.EncodeToString(digest[:16])
		obj, _, putErr := objects.PutIfAbsent(ctx, key, bytes.NewReader([]byte(markdown)), int64(len(markdown)), digest)
		if putErr != nil {
			t.Fatalf("put markdown object: %v", putErr)
		}
		return obj, hex.EncodeToString(digest[:])
	}

	seedWikiPageWithVersions := func(docID, pageKey string, contents []string) (versionIDs []string, objectKeys []string) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, `INSERT INTO documents(
			id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status
		) VALUES($1,$2,$3,'markdown','actor_acme_official','agent','actor_acme_official','agent','active')`,
			docID, acmeTenant, pageKey); err != nil {
			t.Fatalf("seed wiki document %s: %v", docID, err)
		}
		var prevID *string
		for idx, markdown := range contents {
			obj, shaHex := putMarkdownObject(markdown)
			vID := fmt.Sprintf("%s_v%d", docID, idx+1)
			if _, err := env.pool.Exec(ctx, `INSERT INTO document_versions(
				id,tenant_id,document_id,version_number,base_version_id,filename,representation_format,
				media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id
			) VALUES($1,$2,$3,$4,$5,'architecture.md','markdown','text/markdown',$6,$7,$8,'wiki_page','actor_acme_official')`,
				vID, acmeTenant, docID, idx+1, prevID, obj.Size, shaHex, obj.Key); err != nil {
				t.Fatalf("seed version %s: %v", vID, err)
			}
			versionIDs = append(versionIDs, vID)
			objectKeys = append(objectKeys, obj.Key)
			nextPrev := vID
			prevID = &nextPrev
		}
		if _, err := env.pool.Exec(ctx, `UPDATE documents SET current_version_id=$2 WHERE id=$1`,
			docID, versionIDs[len(versionIDs)-1]); err != nil {
			t.Fatalf("update current version %s: %v", docID, err)
		}
		if _, err := env.pool.Exec(ctx, `INSERT INTO document_context_bindings(
			id,tenant_id,document_id,binding_kind,wiki_id,status,role
		) VALUES($1,$2,$3,'wiki_page',$4,'active','viewer')`,
			"binding_"+docID, acmeTenant, docID, wikiID); err != nil {
			t.Fatalf("seed wiki binding %s: %v", docID, err)
		}
		if _, err := env.pool.Exec(ctx, `INSERT INTO document_wiki_pages(
			wiki_id,tenant_id,page_key,document_id
		) VALUES($1,$2,$3,$4)`, wikiID, acmeTenant, pageKey, docID); err != nil {
			t.Fatalf("seed wiki page %s: %v", docID, err)
		}
		return versionIDs, objectKeys
	}

	postRollback := func(client *http.Client, tenantID, docID, targetVersionID, expectedCurrentVersionID, idemKey string) (int, []byte) {
		t.Helper()
		path := fmt.Sprintf("/v0/tenants/%s/personal-wiki/documents/%s/versions/%s/rollback",
			tenantID, docID, targetVersionID)
		status, _, body := env.request(client, http.MethodPost, path, map[string]any{
			"expected_current_version_id": expectedCurrentVersionID,
		}, idemKey)
		return status, body
	}

	mainDocID := "doc_wiki_rb_main_" + suffix
	mainVersions, mainObjectKeys := seedWikiPageWithVersions(mainDocID, "architecture/main.md", []string{
		"# Architecture\n\nClean baseline v1.\n",
		"# Architecture\n\nNoisy draft v2.\n",
	})
	v1ID, v2ID := mainVersions[0], mainVersions[1]

	// Grant Bob direct viewer access to Alice's wiki page so Bob can GET it as a read-only viewer.
	if _, err := env.pool.Exec(ctx, `INSERT INTO document_direct_collaborators(
		id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version
	) VALUES($1,$2,$3,'actor_acme_bob','viewer','active','actor_acme_alice',1)`,
		"collab_rb_bob_"+suffix, acmeTenant, mainDocID); err != nil {
		t.Fatalf("grant bob viewer access: %v", err)
	}

	// Ordinary non-wiki document owned by Alice.
	ordinaryDoc := uploadTestDocument(t, env, alice, "rb-ordinary-"+suffix, "ordinary.txt", "plain_text", "text/plain", "Ordinary document content\n")

	// 1. UI capability DTO check: owner gets can_rollback_wiki_version=true; viewer and non-wiki doc get false.
	t.Run("capability DTO distinguishes wiki owner from read-only viewer and non-wiki documents", func(t *testing.T) {
		status, _, body := env.request(alice, http.MethodGet, "/v0/documents/"+mainDocID, nil, "")
		if status != http.StatusOK {
			t.Fatalf("owner GET wiki doc status=%d body=%s", status, body)
		}
		var ownerDoc wikiDocumentCapabilityResponse
		decode(t, body, &ownerDoc)
		if !ownerDoc.Capabilities.Read || ownerDoc.Capabilities.Write {
			t.Fatalf("owner capabilities=%+v want read=true write=false", ownerDoc.Capabilities)
		}
		if ownerDoc.CanRollbackWikiVersion == nil || !*ownerDoc.CanRollbackWikiVersion {
			t.Fatalf("owner can_rollback_wiki_version=%v want true", ownerDoc.CanRollbackWikiVersion)
		}

		status, _, body = env.request(bob, http.MethodGet, "/v0/documents/"+mainDocID, nil, "")
		if status != http.StatusOK {
			t.Fatalf("viewer GET wiki doc status=%d body=%s", status, body)
		}
		var viewerDoc wikiDocumentCapabilityResponse
		decode(t, body, &viewerDoc)
		if !viewerDoc.Capabilities.Read || viewerDoc.Capabilities.Write {
			t.Fatalf("viewer capabilities=%+v want read=true write=false", viewerDoc.Capabilities)
		}
		if viewerDoc.CanRollbackWikiVersion == nil || *viewerDoc.CanRollbackWikiVersion {
			t.Fatalf("viewer can_rollback_wiki_version=%v want false", viewerDoc.CanRollbackWikiVersion)
		}

		status, _, body = env.request(alice, http.MethodGet, "/v0/documents/"+ordinaryDoc.ID, nil, "")
		if status != http.StatusOK {
			t.Fatalf("owner GET ordinary doc status=%d body=%s", status, body)
		}
		var regularDoc wikiDocumentCapabilityResponse
		decode(t, body, &regularDoc)
		if regularDoc.CanRollbackWikiVersion == nil || *regularDoc.CanRollbackWikiVersion {
			t.Fatalf("ordinary doc can_rollback_wiki_version=%v want false", regularDoc.CanRollbackWikiVersion)
		}
	})

	// 2. Authorization & isolation (all 404 NOT_FOUND).
	t.Run("rejects non-owner cross-tenant non-wiki trashed retired and foreign versions with 404", func(t *testing.T) {
		// Non-owner same tenant (Bob, even with direct read access).
		status, body := postRollback(bob, acmeTenant, mainDocID, v1ID, v2ID, "rb-nonowner-"+suffix)
		if status != http.StatusNotFound {
			t.Fatalf("non-owner status=%d want 404 body=%s", status, body)
		}

		// Cross-tenant caller (Carol in another tenant).
		otherTenantID := "tenant_rb_other_" + suffix
		carolAccountID := "account_rb_carol_" + suffix
		carolEmail := "carol-rb-" + suffix + "@example.com"
		carolPassword := "teamhub-dev-carol"
		if _, err := env.pool.Exec(ctx, `INSERT INTO accounts(id,email,password_hash) VALUES($1,$2,$3)`,
			carolAccountID, carolEmail, lowCostIntegrationPasswordHash(carolEmail, carolPassword)); err != nil {
			t.Fatalf("seed carol account: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,account_id)
			VALUES($1,$2,'human','Carol',$3)`, "actor_rb_carol_"+suffix, otherTenantID, carolAccountID); err != nil {
			t.Fatalf("seed carol actor: %v", err)
		}
		carol := env.login(carolEmail, carolPassword)
		status, body = postRollback(carol, acmeTenant, mainDocID, v1ID, v2ID, "rb-xtenant-"+suffix)
		if status != http.StatusNotFound {
			t.Fatalf("cross-tenant status=%d want 404 body=%s", status, body)
		}

		// Non-wiki regular document.
		status, body = postRollback(alice, acmeTenant, ordinaryDoc.ID, ordinaryDoc.CurrentVersion.ID,
			ordinaryDoc.CurrentVersion.ID, "rb-nonwiki-"+suffix)
		if status != http.StatusNotFound {
			t.Fatalf("non-wiki doc status=%d want 404 body=%s", status, body)
		}

		// Target version belonging to a different document.
		otherWikiDocID := "doc_wiki_rb_other_" + suffix
		otherVersions, _ := seedWikiPageWithVersions(otherWikiDocID, "architecture/other.md", []string{"# Other\n"})
		status, body = postRollback(alice, acmeTenant, mainDocID, otherVersions[0], v2ID, "rb-foreign-ver-"+suffix)
		if status != http.StatusNotFound {
			t.Fatalf("foreign version status=%d want 404 body=%s", status, body)
		}

		// Retired (suspended binding) wiki page -> 404.
		retiredDocID := "doc_wiki_rb_retired_" + suffix
		retiredVersions, _ := seedWikiPageWithVersions(retiredDocID, "architecture/retired.md", []string{"# Retired 1\n", "# Retired 2\n"})
		if _, err := env.pool.Exec(ctx, `UPDATE document_context_bindings
			SET status='suspended',access_epoch=access_epoch+1,updated_at=clock_timestamp()
			WHERE document_id=$1 AND binding_kind='wiki_page'`, retiredDocID); err != nil {
			t.Fatalf("suspend retired binding: %v", err)
		}
		status, body = postRollback(alice, acmeTenant, retiredDocID, retiredVersions[0], retiredVersions[1], "rb-retired-"+suffix)
		if status != http.StatusNotFound {
			t.Fatalf("retired wiki doc status=%d want 404 body=%s", status, body)
		}

		// Trashed wiki page -> 404.
		trashedDocID := "doc_wiki_rb_trashed_" + suffix
		trashedVersions, _ := seedWikiPageWithVersions(trashedDocID, "architecture/trashed.md", []string{"# Trashed 1\n", "# Trashed 2\n"})
		if _, err := env.pool.Exec(ctx, `UPDATE documents SET status='trashed',trashed_at=clock_timestamp()
			WHERE id=$1`, trashedDocID); err != nil {
			t.Fatalf("trash wiki doc: %v", err)
		}
		status, body = postRollback(alice, acmeTenant, trashedDocID, trashedVersions[0], trashedVersions[1], "rb-trashed-"+suffix)
		if status != http.StatusNotFound {
			t.Fatalf("trashed wiki doc status=%d want 404 body=%s", status, body)
		}
	})

	// 3. Optimistic lock (CAS) conflict.
	t.Run("returns 409 DOCUMENT_VERSION_CONFLICT on stale expected_current_version_id without mutating", func(t *testing.T) {
		status, body := postRollback(alice, acmeTenant, mainDocID, v1ID, v1ID, "rb-cas-stale-"+suffix)
		if status != http.StatusConflict {
			t.Fatalf("stale CAS status=%d want 409 body=%s", status, body)
		}
		var errResp wikiRollbackErrorResponse
		decode(t, body, &errResp)
		if errResp.Error.Code != "DOCUMENT_VERSION_CONFLICT" {
			t.Fatalf("error code=%q want DOCUMENT_VERSION_CONFLICT", errResp.Error.Code)
		}
		var sawVersionID, sawVersionNum bool
		for _, d := range errResp.Error.Details {
			if d.Field == "expected_current_version_id" && d.Reason == v2ID {
				sawVersionID = true
			}
			if d.Field == "current_version_number" && d.Reason == "2" {
				sawVersionNum = true
			}
		}
		if !sawVersionID || !sawVersionNum {
			t.Fatalf("missing conflict details: %+v", errResp.Error.Details)
		}
		if got := countRows(t, env, `SELECT count(*) FROM document_versions WHERE document_id=$1`, mainDocID); got != 2 {
			t.Fatalf("version count after CAS conflict=%d want 2", got)
		}
	})

	// 4. Refresh-in-progress guard: staging row, pending wiki.refresh_followup River job, and concurrent lock/snapshot race.
	t.Run("returns 409 WIKI_REFRESH_IN_PROGRESS for staging refresh pending followup and concurrent lock race", func(t *testing.T) {
		stagingRefreshID := "refresh_staging_" + suffix
		if _, err := env.pool.Exec(ctx, `INSERT INTO document_wiki_refreshes(
			id,tenant_id,wiki_id,generator_agent_actor_id,status
		) VALUES($1,$2,$3,'actor_acme_official','staging')`, stagingRefreshID, acmeTenant, wikiID); err != nil {
			t.Fatalf("insert staging refresh: %v", err)
		}
		status, body := postRollback(alice, acmeTenant, mainDocID, v1ID, v2ID, "rb-staging-"+suffix)
		if status != http.StatusConflict {
			t.Fatalf("staging refresh status=%d want 409 body=%s", status, body)
		}
		var errResp wikiRollbackErrorResponse
		decode(t, body, &errResp)
		if errResp.Error.Code != "WIKI_REFRESH_IN_PROGRESS" {
			t.Fatalf("staging error code=%q want WIKI_REFRESH_IN_PROGRESS", errResp.Error.Code)
		}

		// Settle the refresh row, then enqueue a pending document.wiki_refresh_followup River job.
		if _, err := env.pool.Exec(ctx, `UPDATE document_wiki_refreshes
			SET status='settled',result_wiki_revision_id=$2,outcome='applied' WHERE id=$1`,
			stagingRefreshID, initialRevisionID); err != nil {
			t.Fatalf("settle refresh: %v", err)
		}
		insertWikiRefreshFollowupForTest(t, env.pool, stagingRefreshID)
		status, body = postRollback(alice, acmeTenant, mainDocID, v1ID, v2ID, "rb-followup-"+suffix)
		if status != http.StatusConflict {
			t.Fatalf("pending followup status=%d want 409 body=%s", status, body)
		}
		decode(t, body, &errResp)
		if errResp.Error.Code != "WIKI_REFRESH_IN_PROGRESS" {
			t.Fatalf("followup error code=%q want WIKI_REFRESH_IN_PROGRESS", errResp.Error.Code)
		}
		if _, err := env.pool.Exec(ctx, `UPDATE river_job SET state='completed',finalized_at=clock_timestamp()
			WHERE kind='document.wiki_refresh_followup' AND args->>'refresh_id'=$1`, stagingRefreshID); err != nil {
			t.Fatalf("complete followup job: %v", err)
		}

		// Concurrent snapshot race: hold personal_wikis FOR UPDATE, let rollback block on it,
		// insert a new staging refresh and commit -> rollback MUST observe it and return 409!
		tx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin concurrent lock tx: %v", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		var lockedID string
		if err := tx.QueryRow(ctx, `SELECT id FROM personal_wikis WHERE id=$1 FOR UPDATE`, wikiID).Scan(&lockedID); err != nil {
			t.Fatalf("lock personal wiki: %v", err)
		}

		type rollbackCallResult struct {
			status int
			body   []byte
		}
		doneCh := make(chan rollbackCallResult, 1)
		go func() {
			st, b := postRollback(alice, acmeTenant, mainDocID, v1ID, v2ID, "rb-concurrent-race-"+suffix)
			doneCh <- rollbackCallResult{status: st, body: b}
		}()

		// Give rollback time to acquire idempotency.Lock and block on personal_wikis FOR UPDATE.
		time.Sleep(120 * time.Millisecond)

		raceRefreshID := "refresh_race_" + suffix
		if _, err := tx.Exec(ctx, `INSERT INTO document_wiki_refreshes(
			id,tenant_id,wiki_id,generator_agent_actor_id,status
		) VALUES($1,$2,$3,'actor_acme_official','staging')`, raceRefreshID, acmeTenant, wikiID); err != nil {
			t.Fatalf("insert concurrent staging refresh: %v", err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatalf("commit concurrent staging refresh: %v", err)
		}

		res := <-doneCh
		if res.status != http.StatusConflict {
			t.Fatalf("concurrent race status=%d want 409 body=%s", res.status, res.body)
		}
		decode(t, res.body, &errResp)
		if errResp.Error.Code != "WIKI_REFRESH_IN_PROGRESS" {
			t.Fatalf("concurrent race error code=%q want WIKI_REFRESH_IN_PROGRESS", errResp.Error.Code)
		}
		if got := countRows(t, env, `SELECT count(*) FROM document_versions WHERE document_id=$1`, mainDocID); got != 2 {
			t.Fatalf("version count after concurrent race=%d want 2", got)
		}
		// Clean up the staging row for subsequent tests.
		if _, err := env.pool.Exec(ctx, `UPDATE document_wiki_refreshes
			SET status='settled',result_wiki_revision_id=$2,outcome='applied' WHERE id=$1`,
			raceRefreshID, initialRevisionID); err != nil {
			t.Fatalf("settle race refresh: %v", err)
		}
	})

	// 5. Same-content short-circuit (200 already_current, no duplicate version row).
	t.Run("short-circuits identical content as 200 already_current without appending a version", func(t *testing.T) {
		sameDocID := "doc_wiki_rb_same_" + suffix
		sameVersions, _ := seedWikiPageWithVersions(sameDocID, "architecture/same.md", []string{
			"# Same Content\n\nIdentical body.\n",
			"# Same Content\n\nIdentical body.\n",
		})
		status, body := postRollback(alice, acmeTenant, sameDocID, sameVersions[0], sameVersions[1], "rb-same-sha-"+suffix)
		if status != http.StatusOK {
			t.Fatalf("same-content status=%d want 200 body=%s", status, body)
		}
		var resp wikiRollbackHTTPResponse
		decode(t, body, &resp)
		if resp.Status != "already_current" || resp.Version.ID != sameVersions[1] ||
			resp.RestoredFromVersionID != sameVersions[0] || resp.RestoredFromVersionNumber != 1 ||
			resp.WikiRevisionID != initialRevisionID {
			t.Fatalf("unexpected already_current response: %+v", resp)
		}
		if got := countRows(t, env, `SELECT count(*) FROM document_versions WHERE document_id=$1`, sameDocID); got != 2 {
			t.Fatalf("same-content version count=%d want 2", got)
		}
	})

	// 6. Happy-path lossless append + provenance + revision/generation + event + River job + idempotency replay & retirement replay.
	t.Run("appends lossless version with provenance event graph job and replays after retirement or trash", func(t *testing.T) {
		idemKey := "rb-happy-" + suffix
		status, body := postRollback(alice, acmeTenant, mainDocID, v1ID, v2ID, idemKey)
		if status != http.StatusCreated {
			t.Fatalf("happy rollback status=%d want 201 body=%s", status, body)
		}
		var first wikiRollbackHTTPResponse
		decode(t, body, &first)
		if first.Status != "restored" || first.Version.VersionNumber != 3 ||
			first.RestoredFromVersionID != v1ID || first.RestoredFromVersionNumber != 1 ||
			first.Version.Source != "wiki_page" || first.WikiRevisionID == "" || first.WikiRevisionID == initialRevisionID {
			t.Fatalf("unexpected happy rollback response: %+v", first)
		}
		if first.Version.BaseVersionID == nil || *first.Version.BaseVersionID != v1ID {
			t.Fatalf("base_version_id=%v want %q", first.Version.BaseVersionID, v1ID)
		}
		if first.Version.SourceInvocationID == nil || *first.Version.SourceInvocationID != "wiki_rollback_v1" {
			t.Fatalf("source_invocation_id=%v want wiki_rollback_v1", first.Version.SourceInvocationID)
		}

		// Verify DB state: content_object_id reused, documents.current_version_id updated,
		// personal_wikis revision/generation bumped, document.version_created emitted, graph update job queued.
		var storedObjKey, docCurrentVersionID, wikiRevID string
		var publishedGen int64
		if err := env.pool.QueryRow(ctx, `SELECT content_object_id FROM document_versions WHERE id=$1`,
			first.Version.ID).Scan(&storedObjKey); err != nil {
			t.Fatalf("query stored object key: %v", err)
		}
		if storedObjKey != mainObjectKeys[0] {
			t.Fatalf("reused content_object_id=%q want %q", storedObjKey, mainObjectKeys[0])
		}
		if err := env.pool.QueryRow(ctx, `SELECT current_version_id FROM documents WHERE id=$1`,
			mainDocID).Scan(&docCurrentVersionID); err != nil || docCurrentVersionID != first.Version.ID {
			t.Fatalf("documents.current_version_id=%q want %q err=%v", docCurrentVersionID, first.Version.ID, err)
		}
		if err := env.pool.QueryRow(ctx, `SELECT current_revision_id, published_generation FROM personal_wikis WHERE id=$1`,
			wikiID).Scan(&wikiRevID, &publishedGen); err != nil {
			t.Fatalf("query personal_wikis: %v", err)
		}
		if wikiRevID != first.WikiRevisionID || publishedGen != 2 {
			t.Fatalf("personal_wikis revision=%q gen=%d want %q gen=2", wikiRevID, publishedGen, first.WikiRevisionID)
		}
		if events := countRows(t, env, `SELECT count(*) FROM document_events
			WHERE tenant_id=$1 AND document_id=$2 AND event_type='document.version_created'
			  AND resource_kind='document_version' AND resource_id=$3`,
			acmeTenant, mainDocID, first.Version.ID); events != 1 {
			t.Fatalf("document.version_created events=%d want 1", events)
		}
		if jobsCount := countRows(t, env, `SELECT count(*) FROM river_job
			WHERE kind='document.personal_wiki_graph_update'
			  AND args->>'wiki_id'=$1 AND args->>'wiki_revision_id'=$2`,
			wikiID, first.WikiRevisionID); jobsCount != 1 {
			t.Fatalf("personal_wiki_graph_update River jobs=%d want 1", jobsCount)
		}

		// Exact replay returns committed 201 receipt without creating a 4th version.
		replayStatus, replayBody := postRollback(alice, acmeTenant, mainDocID, v1ID, v2ID, idemKey)
		if replayStatus != http.StatusCreated {
			t.Fatalf("exact replay status=%d want 201 body=%s", replayStatus, replayBody)
		}
		var replayed wikiRollbackHTTPResponse
		decode(t, replayBody, &replayed)
		if replayed.Version.ID != first.Version.ID || replayed.WikiRevisionID != first.WikiRevisionID {
			t.Fatalf("replay mismatch got=%+v want=%+v", replayed, first)
		}
		if got := countRows(t, env, `SELECT count(*) FROM document_versions WHERE document_id=$1`, mainDocID); got != 3 {
			t.Fatalf("version count after replay=%d want 3", got)
		}

		// Reusing same Idempotency-Key with mutated payload returns 409 IDEMPOTENCY_KEY_REUSED.
		conflictStatus, conflictBody := postRollback(alice, acmeTenant, mainDocID, v2ID, v2ID, idemKey)
		if conflictStatus != http.StatusConflict {
			t.Fatalf("idempotency reuse status=%d want 409 body=%s", conflictStatus, conflictBody)
		}
		var errResp wikiRollbackErrorResponse
		decode(t, conflictBody, &errResp)
		if errResp.Error.Code != "IDEMPOTENCY_KEY_REUSED" {
			t.Fatalf("idempotency reuse code=%q want IDEMPOTENCY_KEY_REUSED", errResp.Error.Code)
		}

		// P3-3: Retire and trash the page, then retry with the original Idempotency-Key -> still replays 201 receipt!
		if _, err := env.pool.Exec(ctx, `UPDATE document_context_bindings
			SET status='suspended',access_epoch=access_epoch+1,updated_at=clock_timestamp()
			WHERE document_id=$1 AND binding_kind='wiki_page'`, mainDocID); err != nil {
			t.Fatalf("retire main doc binding: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `UPDATE documents SET status='trashed',trashed_at=clock_timestamp()
			WHERE id=$1`, mainDocID); err != nil {
			t.Fatalf("trash main doc: %v", err)
		}
		postRetireStatus, postRetireBody := postRollback(alice, acmeTenant, mainDocID, v1ID, v2ID, idemKey)
		if postRetireStatus != http.StatusCreated {
			t.Fatalf("replay after retire/trash status=%d want 201 body=%s", postRetireStatus, postRetireBody)
		}
		var postRetireResp wikiRollbackHTTPResponse
		decode(t, postRetireBody, &postRetireResp)
		if postRetireResp.Version.ID != first.Version.ID {
			t.Fatalf("post-retire replay version=%q want %q", postRetireResp.Version.ID, first.Version.ID)
		}
	})

	// 7. Pruned-object safety: missing object in artifact store fails cleanly with 404 and zero DB mutation.
	t.Run("fails cleanly without DB mutation when target artifact object is missing from object storage", func(t *testing.T) {
		prunedDocID := "doc_wiki_rb_pruned_" + suffix
		prunedVersions, prunedObjKeys := seedWikiPageWithVersions(prunedDocID, "architecture/pruned.md", []string{
			"# Pruned Target v1\n\nMissing object body.\n",
			"# Pruned Current v2\n\nPresent body.\n",
		})
		// Remove v1's physical object from the local artifact store.
		removed := false
		if walkErr := filepath.Walk(env.artifactRoot, func(path string, info os.FileInfo, entryErr error) error {
			if entryErr != nil {
				return entryErr
			}
			if info.IsDir() {
				return nil
			}
			if info.Name() == prunedObjKeys[0] || filepath.Base(path) == prunedObjKeys[0] {
				if rmErr := os.Remove(path); rmErr != nil {
					return rmErr
				}
				removed = true
			}
			return nil
		}); walkErr != nil {
			t.Fatalf("walk artifact root: %v", walkErr)
		}
		if !removed {
			t.Fatalf("failed to locate and remove target object %s under %s", prunedObjKeys[0], env.artifactRoot)
		}

		status, body := postRollback(alice, acmeTenant, prunedDocID, prunedVersions[0], prunedVersions[1], "rb-pruned-"+suffix)
		if status != http.StatusNotFound {
			t.Fatalf("pruned object rollback status=%d want 404 body=%s", status, body)
		}
		if got := countRows(t, env, `SELECT count(*) FROM document_versions WHERE document_id=$1`, prunedDocID); got != 2 {
			t.Fatalf("pruned object rollback mutated version count=%d want 2", got)
		}
	})

	// 8. Rolling-upgrade dual-read: persisted legacy NUL-joined request_hash replays cleanly while mutated payloads return 409.
	t.Run("replays persisted legacy NUL-joined request_hash row cleanly and rejects mutated payloads with 409", func(t *testing.T) {
		legacyDocID := "doc_wiki_rb_legacy_" + suffix
		legacyVersions, _ := seedWikiPageWithVersions(legacyDocID, "architecture/legacy.md", []string{
			"# Legacy Rollback v1\n\nBaseline content.\n",
			"# Legacy Rollback v2\n\nUpdated content.\n",
		})
		legacyV1, legacyV2 := legacyVersions[0], legacyVersions[1]
		idemKey := "rb-legacy-hash-" + suffix

		status, body := postRollback(alice, acmeTenant, legacyDocID, legacyV1, legacyV2, idemKey)
		if status != http.StatusCreated {
			t.Fatalf("initial rollback status=%d want 201 body=%s", status, body)
		}
		var first wikiRollbackHTTPResponse
		decode(t, body, &first)

		legacyDigest := sha256.Sum256([]byte(strings.Join([]string{
			acmeTenant,
			legacyDocID,
			legacyV1,
			legacyV2,
		}, "\x00")))

		var storedScope string
		var storedHash []byte
		if err := env.pool.QueryRow(ctx, `SELECT scope, request_hash
			FROM command_replays
			WHERE operation='document.wiki.version.rollback' AND key=$1`,
			idemKey).Scan(&storedScope, &storedHash); err != nil {
			t.Fatalf("query persisted command_replays row: %v", err)
		}
		if bytes.Equal(storedHash, legacyDigest[:]) {
			t.Fatalf("new command_replays write unexpectedly stored legacy NUL-joined hash instead of canonical length-prefixed hash")
		}

		tag, err := env.pool.Exec(ctx, `UPDATE command_replays
			SET request_hash=$1
			WHERE scope=$2 AND operation='document.wiki.version.rollback' AND key=$3`,
			legacyDigest[:], storedScope, idemKey)
		if err != nil {
			t.Fatalf("rewrite command_replays row to legacy request_hash: %v", err)
		}
		if tag.RowsAffected() != 1 {
			t.Fatalf("rewrote %d command_replays rows, want 1", tag.RowsAffected())
		}

		// Identical validated retry must replay the committed receipt without appending a duplicate version.
		replayStatus, replayBody := postRollback(alice, acmeTenant, legacyDocID, legacyV1, legacyV2, idemKey)
		if replayStatus != http.StatusCreated {
			t.Fatalf("legacy-hash replay status=%d want 201 body=%s", replayStatus, replayBody)
		}
		var replayed wikiRollbackHTTPResponse
		decode(t, replayBody, &replayed)
		if replayed.Version.ID != first.Version.ID || replayed.WikiRevisionID != first.WikiRevisionID ||
			replayed.RestoredFromVersionID != legacyV1 || replayed.Status != "restored" {
			t.Fatalf("legacy-hash replay mismatch got=%+v want=%+v", replayed, first)
		}
		if got := countRows(t, env, `SELECT count(*) FROM document_versions WHERE document_id=$1`, legacyDocID); got != 3 {
			t.Fatalf("version count after legacy-hash replay=%d want 3", got)
		}

		// Same Idempotency-Key with different target_version_id must still fail with 409 IDEMPOTENCY_KEY_REUSED.
		diffTargetStatus, diffTargetBody := postRollback(alice, acmeTenant, legacyDocID, legacyV2, legacyV2, idemKey)
		if diffTargetStatus != http.StatusConflict {
			t.Fatalf("legacy-hash different target status=%d want 409 body=%s", diffTargetStatus, diffTargetBody)
		}
		var errResp wikiRollbackErrorResponse
		decode(t, diffTargetBody, &errResp)
		if errResp.Error.Code != "IDEMPOTENCY_KEY_REUSED" {
			t.Fatalf("legacy-hash different target error code=%q want IDEMPOTENCY_KEY_REUSED", errResp.Error.Code)
		}

		// Same Idempotency-Key with different expected_current_version_id must still fail with 409 IDEMPOTENCY_KEY_REUSED.
		diffExpectedStatus, diffExpectedBody := postRollback(alice, acmeTenant, legacyDocID, legacyV1, legacyV1, idemKey)
		if diffExpectedStatus != http.StatusConflict {
			t.Fatalf("legacy-hash different expected version status=%d want 409 body=%s", diffExpectedStatus, diffExpectedBody)
		}
		errResp = wikiRollbackErrorResponse{}
		decode(t, diffExpectedBody, &errResp)
		if errResp.Error.Code != "IDEMPOTENCY_KEY_REUSED" {
			t.Fatalf("legacy-hash different expected version error code=%q want IDEMPOTENCY_KEY_REUSED", errResp.Error.Code)
		}
		if got := countRows(t, env, `SELECT count(*) FROM document_versions WHERE document_id=$1`, legacyDocID); got != 3 {
			t.Fatalf("version count after legacy-hash conflict checks=%d want 3", got)
		}
	})
}
