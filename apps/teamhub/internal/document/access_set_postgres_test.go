package document

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func setupIsolatedAccessSetPool(tb testing.TB) *pgxpool.Pool {
	tb.Helper()
	pool, _ := setupIsolatedAccessSetPoolWithURL(tb)
	return pool
}

func closePGConn(c *pgx.Conn) {
	if c != nil && !c.IsClosed() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = c.Close(closeCtx)
	}
}

func validateAccessSetControlDB(ctx context.Context) (string, error) {
	controlCfg, err := testdb.ControlConfig(ctx)
	if err != nil {
		return "", fmt.Errorf("validate test control database: %w", err)
	}
	return controlCfg.ConnString(), nil
}

func setupIsolatedAccessSetPoolWithURL(tb testing.TB) (*pgxpool.Pool, string) {
	tb.Helper()
	if strings.TrimSpace(os.Getenv("TEST_DATABASE_URL")) == "" {
		tb.Skip("TEST_DATABASE_URL not set")
	}
	ctx := tb.Context()
	controlURL, err := validateAccessSetControlDB(ctx)
	if err != nil {
		tb.Fatal(err)
	}
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		tb.Fatalf("connect control db: %v", err)
	}
	tb.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		tb.Fatalf("rand db suffix: %v", err)
	}
	dbName := "doc_access_set_" + hex.EncodeToString(randBuf[:])
	tb.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err := controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)"); err != nil {
			tb.Errorf("drop temp db %s: %v", dbName, err)
		}
	})
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		tb.Fatalf("create isolated test db %s: %v", dbName, err)
	}

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		tb.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(ctx, testDBURL); err != nil {
		tb.Fatalf("migrations.Up(%s): %v", dbName, err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		tb.Fatalf("connect isolated test db: %v", err)
	}
	tb.Cleanup(pool.Close)
	return pool, testDBURL
}

type resolvedAccessRow struct {
	DocumentID       string          `json:"document_id"`
	TenantID         string          `json:"tenant_id"`
	ActorID          string          `json:"actor_id"`
	ActorKind        string          `json:"actor_kind"`
	ActorDisplayName string          `json:"actor_display_name"`
	CanRead          bool            `json:"can_read"`
	CanWrite         bool            `json:"can_write"`
	CanManage        bool            `json:"can_manage"`
	CanComment       bool            `json:"can_comment"`
	ContentRole      string          `json:"content_role"`
	AccessSources    json.RawMessage `json:"access_sources"`
}

func canonicalSHA256(tb testing.TB, value any) string {
	tb.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		tb.Fatalf("marshal for sha256: %v", err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func querySingleRowResolverAll(ctx context.Context, tb testing.TB, pool *pgxpool.Pool, accountID string, filterIDs []string) []resolvedAccessRow {
	tb.Helper()
	var (
		rows pgx.Rows
		err  error
	)
	if filterIDs == nil {
		rows, err = pool.Query(ctx, `
			SELECT d.id, a.tenant_id, a.actor_id, a.actor_kind, a.actor_display_name,
			       a.can_read, a.can_write, a.can_manage, a.can_comment, a.content_role, a.access_sources
			FROM documents d
			CROSS JOIN LATERAL resolve_human_document_access_v2($1, d.id) a
			ORDER BY d.id ASC
		`, accountID)
	} else {
		rows, err = pool.Query(ctx, `
			SELECT d.id, a.tenant_id, a.actor_id, a.actor_kind, a.actor_display_name,
			       a.can_read, a.can_write, a.can_manage, a.can_comment, a.content_role, a.access_sources
			FROM (SELECT DISTINCT id FROM unnest($2::text[]) AS u(id) WHERE u.id IS NOT NULL) req
			JOIN documents d ON d.id = req.id
			CROSS JOIN LATERAL resolve_human_document_access_v2($1, d.id) a
			ORDER BY d.id ASC
		`, accountID, filterIDs)
	}
	if err != nil {
		tb.Fatalf("query single-row resolver(%q): %v", accountID, err)
	}
	defer rows.Close()
	return scanResolvedAccessRows(tb, rows)
}

func querySetResolver(ctx context.Context, tb testing.TB, pool *pgxpool.Pool, accountID string, filterIDs []string, passNull bool) []resolvedAccessRow {
	tb.Helper()
	var (
		rows pgx.Rows
		err  error
	)
	if passNull {
		rows, err = pool.Query(ctx, `
			SELECT document_id, tenant_id, actor_id, actor_kind, actor_display_name,
			       can_read, can_write, can_manage, can_comment, content_role, access_sources
			FROM resolve_human_documents_access_v2($1)
			ORDER BY document_id ASC
		`, accountID)
	} else {
		rows, err = pool.Query(ctx, `
			SELECT document_id, tenant_id, actor_id, actor_kind, actor_display_name,
			       can_read, can_write, can_manage, can_comment, content_role, access_sources
			FROM resolve_human_documents_access_v2($1, $2::text[])
			ORDER BY document_id ASC
		`, accountID, filterIDs)
	}
	if err != nil {
		tb.Fatalf("query set resolver(%q): %v", accountID, err)
	}
	defer rows.Close()
	return scanResolvedAccessRows(tb, rows)
}

func scanResolvedAccessRows(tb testing.TB, rows pgx.Rows) []resolvedAccessRow {
	tb.Helper()
	out := make([]resolvedAccessRow, 0)
	for rows.Next() {
		var r resolvedAccessRow
		var src []byte
		if err := rows.Scan(
			&r.DocumentID, &r.TenantID, &r.ActorID, &r.ActorKind, &r.ActorDisplayName,
			&r.CanRead, &r.CanWrite, &r.CanManage, &r.CanComment, &r.ContentRole, &src,
		); err != nil {
			tb.Fatalf("scan resolved access row: %v", err)
		}
		var normalized any
		if err := json.Unmarshal(src, &normalized); err != nil {
			tb.Fatalf("unmarshal access_sources: %v", err)
		}
		canon, err := json.Marshal(normalized)
		if err != nil {
			tb.Fatalf("marshal access_sources: %v", err)
		}
		r.AccessSources = canon
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		tb.Fatalf("rows.Err: %v", err)
	}
	return out
}

func assertResolvedParity(tb testing.TB, label string, want, got []resolvedAccessRow) {
	tb.Helper()
	wantHash := canonicalSHA256(tb, want)
	gotHash := canonicalSHA256(tb, got)
	if wantHash != gotHash || len(want) != len(got) {
		tb.Fatalf("%s parity mismatch: len(want)=%d len(got)=%d want_sha=%s got_sha=%s\nwant=%+v\ngot=%+v",
			label, len(want), len(got), wantHash, gotHash, want, got)
	}
}

// Legacy single-row baseline queries kept inside tests for differential parity
// and Before-vs-After PG17 scale benchmarking.
const legacySharedTreeSQL = `
	WITH principal AS (
		SELECT actor.id,actor.tenant_id FROM actors actor
		WHERE actor.account_id=$1 AND actor.tenant_id=$2 AND actor.kind='human'
	), accessible AS (
		SELECT document.id,document.tenant_id,principal.id actor_id,
		       document.title,document.format,
		       CASE WHEN document.format='blocknote' THEN coalesce(document.native_representation_format,'markdown') ELSE document.format END representation_format,
		       document.status,owner.id owner_id,owner.kind owner_kind,owner.display_name owner_name,
		       access.can_read,access.can_write,access.can_manage,access.can_read AS can_comment,
		       (access.content_role IN ('owner','manager')
		        AND NOT EXISTS (SELECT 1 FROM document_context_bindings page
		          WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id AND page.binding_kind='wiki_page')) AS can_delete,
		       (` + effectiveDocumentOwnerSQL + `
		        AND NOT EXISTS (SELECT 1 FROM document_context_bindings page
		          WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id AND page.binding_kind='wiki_page')) AS can_restore,
		       NOT EXISTS (SELECT 1 FROM document_context_bindings page
		         WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id AND page.binding_kind='wiki_page') AS can_duplicate,
		       access.access_sources,
		       EXISTS(SELECT 1 FROM document_bodies body WHERE body.document_id=document.id) draft_available,
		       ` + documentSizeBytesExprSQL + ` size_bytes,
		       greatest(document.updated_at,(SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id)) document_updated_at
		FROM principal JOIN documents document ON document.tenant_id=principal.tenant_id
		JOIN LATERAL resolve_human_document_access_v2($1,document.id) access ON true
		JOIN actors owner ON owner.id=document.owner_actor_id AND owner.tenant_id=document.tenant_id
		WHERE document.status='active' AND document.owner_actor_id<>principal.id AND access.can_read
		` + excludeMeetingDocumentsSQL + `
		  AND NOT EXISTS (SELECT 1 FROM document_context_bindings wiki_binding
		    WHERE wiki_binding.document_id=document.id AND wiki_binding.tenant_id=document.tenant_id
		      AND wiki_binding.binding_kind='wiki_page' AND wiki_binding.status='active')
	), nodes AS (
		SELECT folder.id,'folder'::text node_kind,folder.name,''::text document_id,
		       folder.parent_id,folder.sort_key,folder.created_at,folder.updated_at,
		       ''::text title,''::text format,''::text representation_format,''::text status,
		       ''::text owner_id,''::text owner_kind,''::text owner_name,
		       false can_read,false can_write,false can_manage,false can_comment,
		       false can_delete,false can_restore,false can_duplicate,
		       '[]'::jsonb access_sources,false draft_available,0::bigint size_bytes,folder.updated_at document_updated_at
		FROM document_placements folder JOIN principal ON principal.id=folder.owner_human_actor_id AND principal.tenant_id=folder.tenant_id
		WHERE folder.scope_kind='shared' AND folder.node_kind='folder' AND folder.deleted_at IS NULL
		UNION ALL
		SELECT coalesce(mapping.id,'shared_document_'||md5(accessible.actor_id||E'\\000'||accessible.id)),
		       'document','',accessible.id,mapping.parent_id,coalesce(mapping.sort_key,accessible.id),
		       coalesce(mapping.created_at,document.created_at),coalesce(mapping.updated_at,greatest(document.updated_at,(SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id))),
		       accessible.title,accessible.format,accessible.representation_format,accessible.status,
		       accessible.owner_id,accessible.owner_kind,accessible.owner_name,
		       accessible.can_read,accessible.can_write,accessible.can_manage,accessible.can_comment,
		       accessible.can_delete,accessible.can_restore,accessible.can_duplicate,
		       accessible.access_sources,accessible.draft_available,accessible.size_bytes,accessible.document_updated_at
		FROM accessible JOIN documents document ON document.id=accessible.id AND document.tenant_id=accessible.tenant_id
		LEFT JOIN document_placements mapping ON mapping.scope_kind='shared' AND mapping.node_kind='document'
		 AND mapping.tenant_id=accessible.tenant_id AND mapping.deleted_at IS NULL
		 AND mapping.owner_human_actor_id=accessible.actor_id AND mapping.document_id=accessible.id
	)
	SELECT id,node_kind,name,document_id,parent_id,sort_key,created_at,updated_at,
	       title,format,representation_format,status,owner_id,owner_kind,owner_name,
	       can_read,can_write,can_manage,can_comment,can_delete,can_restore,can_duplicate,
	       access_sources,draft_available,size_bytes,document_updated_at FROM nodes
	ORDER BY coalesce(parent_id,''),sort_key,id`

const legacyAccessibleActiveDocsCTE = `
	WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id),
	accessible_docs AS (
		SELECT document.id,document.tenant_id,document.title,document.format,
		       CASE WHEN document.format='blocknote' THEN COALESCE(document.native_representation_format,'markdown') ELSE document.format END AS representation_format,
		       document.current_version_id,document.owner_actor_id,
		       GREATEST(document.updated_at,COALESCE((SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id),document.updated_at)) AS effective_updated_at,
		       (document.owner_actor_id = principal.id) AS is_owned,
		       ` + documentSizeBytesExprSQL + ` AS size_bytes,
		       access.content_role,
		       ` + effectiveDocumentOwnerSQL + ` AS is_effective_owner,
		       EXISTS(SELECT 1 FROM document_context_bindings b WHERE b.document_id=document.id AND b.tenant_id=document.tenant_id AND b.binding_kind='wiki_page') AS has_any_wiki_page_binding,
		       EXISTS(SELECT 1 FROM document_context_bindings b WHERE b.document_id=document.id AND b.tenant_id=document.tenant_id AND b.binding_kind='wiki_page' AND b.status='active') AS is_active_wiki_page
		FROM documents document CROSS JOIN principal
		JOIN LATERAL resolve_human_document_access_v2($3,document.id) access ON access.can_read
		WHERE document.tenant_id=principal.tenant_id AND document.status='active' AND document.purged_at IS NULL
	)`

const legacyPayloadUnitsCTE = `, payload_units AS (
		SELECT d.id AS document_id, d.owner_actor_id, d.is_owned, COALESCE(NULLIF(v.content_object_id,''),'docver:'||v.id) AS dedup_key, v.size_bytes::bigint AS size_bytes
		FROM accessible_docs d JOIN document_versions v ON v.id=d.current_version_id AND v.tenant_id=d.tenant_id
		UNION ALL
		SELECT d.id AS document_id, d.owner_actor_id, d.is_owned, 'body:'||b.document_id AS dedup_key, octet_length(b.state)::bigint AS size_bytes
		FROM accessible_docs d JOIN document_bodies b ON b.document_id=d.id WHERE d.current_version_id IS NULL
		UNION ALL
		SELECT d.id AS document_id, d.owner_actor_id, d.is_owned, COALESCE(NULLIF(a.content_object_id,''),'docasset:'||a.id) AS dedup_key, a.size_bytes::bigint AS size_bytes
		FROM accessible_docs d JOIN document_assets a ON a.document_id=d.id AND a.tenant_id=d.tenant_id WHERE a.status IN ('stored','available')
	)`

const legacyStorageTotalsSQL = legacyAccessibleActiveDocsCTE + legacyPayloadUnitsCTE + `
	SELECT (SELECT COUNT(*)::int FROM accessible_docs),
	       COALESCE((SELECT SUM(size_bytes)::bigint FROM accessible_docs),0),
	       COALESCE((SELECT SUM(u.size_bytes)::bigint FROM (SELECT dedup_key,MAX(size_bytes)::bigint AS size_bytes FROM payload_units GROUP BY dedup_key) u),0),
	       (SELECT COUNT(*)::int FROM accessible_docs WHERE is_owned),
	       COALESCE((SELECT SUM(size_bytes)::bigint FROM accessible_docs WHERE is_owned),0),
	       COALESCE((SELECT SUM(u.size_bytes)::bigint FROM (SELECT dedup_key,MAX(size_bytes)::bigint AS size_bytes FROM payload_units WHERE is_owned GROUP BY dedup_key) u),0),
	       (SELECT COUNT(*)::int FROM accessible_docs WHERE NOT is_owned),
	       COALESCE((SELECT SUM(size_bytes)::bigint FROM accessible_docs WHERE NOT is_owned),0),
	       COALESCE((SELECT SUM(u.size_bytes)::bigint FROM (SELECT dedup_key,MAX(size_bytes)::bigint AS size_bytes FROM payload_units WHERE NOT is_owned GROUP BY dedup_key) u),0)`

const legacyStorageTopSQL = legacyAccessibleActiveDocsCTE + `
	SELECT d.id,d.title,d.format,d.representation_format,d.size_bytes,d.effective_updated_at,
	       owner.id,owner.kind,owner.display_name,d.is_owned,d.content_role,d.is_effective_owner,
	       d.has_any_wiki_page_binding,d.is_active_wiki_page
	FROM accessible_docs d JOIN actors owner ON owner.id=d.owner_actor_id AND owner.tenant_id=d.tenant_id
	ORDER BY d.size_bytes DESC,d.effective_updated_at DESC,d.id ASC LIMIT $4`

const legacyStorageByOwnerSQL = legacyAccessibleActiveDocsCTE + legacyPayloadUnitsCTE + `
	, owner_logical AS (
		SELECT d.owner_actor_id,BOOL_OR(d.is_owned) AS is_owned,COUNT(*)::int AS documents_count,COALESCE(SUM(d.size_bytes),0)::bigint AS logical_bytes
		FROM accessible_docs d GROUP BY d.owner_actor_id
	), owner_unique AS (
		SELECT u.owner_actor_id,COALESCE(SUM(u.size_bytes),0)::bigint AS unique_bytes
		FROM (SELECT owner_actor_id,dedup_key,MAX(size_bytes)::bigint AS size_bytes FROM payload_units GROUP BY owner_actor_id,dedup_key) u
		GROUP BY u.owner_actor_id
	)
	SELECT owner.id,owner.kind,owner.display_name,ol.is_owned,ol.documents_count,ol.logical_bytes,COALESCE(ou.unique_bytes,0)::bigint AS unique_bytes
	FROM owner_logical ol JOIN actors owner ON owner.id=ol.owner_actor_id AND owner.tenant_id=$2
	LEFT JOIN owner_unique ou ON ou.owner_actor_id=ol.owner_actor_id
	ORDER BY unique_bytes DESC,ol.logical_bytes DESC,ol.documents_count DESC,owner.id ASC`

const legacyListIDsSQL = `
	SELECT document.id,
	       CASE WHEN $2='recent' THEN recent.last_opened_at ELSE greatest(document.updated_at,(SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id)) END AS sort_time
	FROM documents document
	JOIN actors principal ON principal.account_id=$1 AND principal.kind='human' AND principal.tenant_id=document.tenant_id
	JOIN LATERAL resolve_human_document_access_v2($1,document.id) access ON access.can_read
	LEFT JOIN document_recent_opens recent ON recent.document_id=document.id
	WHERE document.status='active'
	  AND ($2<>'recent' OR (recent.document_id IS NOT NULL ` + recentDocumentSQL + `))
	  AND ($2<>'owned' OR document.owner_actor_id=principal.id)
	  AND ($2 NOT IN ('owned','unfiled') OR (true ` + excludeWikiSourceItemsSQL + `))
	  AND ($2<>'shared' OR document.owner_actor_id<>principal.id)
	  AND ($2<>'shared' OR (true ` + excludeMeetingDocumentsSQL + `))
	  AND ($2<>'shared' OR NOT EXISTS (SELECT 1 FROM document_context_bindings wiki_binding WHERE wiki_binding.document_id=document.id AND wiki_binding.tenant_id=document.tenant_id AND wiki_binding.binding_kind='wiki_page' AND wiki_binding.status='active'))
	  AND ($2<>'shareable' OR NOT EXISTS (SELECT 1 FROM document_context_bindings wiki_binding WHERE wiki_binding.document_id=document.id AND wiki_binding.tenant_id=document.tenant_id AND wiki_binding.binding_kind='wiki_page'))
	  AND ($2<>'unfiled' OR (document.owner_actor_id=principal.id AND NOT EXISTS (SELECT 1 FROM document_placements placement WHERE placement.document_id=document.id AND placement.scope_kind='personal' AND placement.owner_human_actor_id=principal.id AND placement.deleted_at IS NULL)))
	  AND ($4::timestamptz IS NULL OR (CASE WHEN $2='recent' THEN recent.last_opened_at ELSE greatest(document.updated_at,(SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id)) END, document.id)<($4,$5))
	ORDER BY sort_time DESC,document.id DESC LIMIT $3`

const legacySearchHitsSQL = `
	WITH page AS (
	    SELECT document.id,greatest(document.updated_at,(SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id)) AS updated_at
	    FROM documents document
	    JOIN actors principal ON principal.account_id=$1 AND principal.kind='human' AND principal.tenant_id=document.tenant_id
	    JOIN LATERAL resolve_human_document_access_v2($1,document.id) access ON access.can_read
	    JOIN actors owner ON owner.id=document.owner_actor_id AND owner.tenant_id=document.tenant_id
	    JOIN actors creator ON creator.id=document.creator_actor_id AND creator.tenant_id=document.tenant_id
	    WHERE document.status='active' AND ($6::text IS NULL OR document.tenant_id=$6)
	      AND ($3::timestamptz IS NULL OR (greatest(document.updated_at,(SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id)),document.id)<($3,$4))
	      AND (strpos(lower(document.title),lower($2))>0 OR strpos(lower(owner.display_name),lower($2))>0 OR strpos(lower(creator.display_name),lower($2))>0
	        OR EXISTS (SELECT 1 FROM document_context_bindings binding
	            LEFT JOIN rooms room ON room.id=binding.room_id AND room.tenant_id=binding.tenant_id
	            LEFT JOIN work_items item ON item.id=binding.work_item_id AND item.tenant_id=binding.tenant_id
	            WHERE binding.document_id=document.id AND binding.tenant_id=document.tenant_id AND binding.status='active'
	              AND ((binding.binding_kind='room' AND room.deletion_started_at IS NULL) OR binding.binding_kind='task')
	              AND strpos(lower(coalesce(room.name,item.title)),lower($2))>0)
	        OR EXISTS (SELECT 1 FROM document_texts search_text WHERE search_text.document_id=document.id AND strpos(lower(search_text.search_text),lower($2))>0))
	    ORDER BY greatest(document.updated_at,(SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id)) DESC,document.id DESC LIMIT $5)
	SELECT page.id,page.updated_at,coalesce(search_text.status,'pending'),
	       coalesce(substr(search_text.search_text,snippet.start,snippet.span),''),
	       coalesce(snippet.start>1,false),coalesce(snippet.start+snippet.span<=length(search_text.search_text),false)
	FROM page LEFT JOIN document_texts search_text ON search_text.document_id=page.id
	LEFT JOIN LATERAL (SELECT greatest(body_hit.position-$7::int,1) AS start,2*$7::int+length($2) AS span
	    FROM (SELECT strpos(lower(search_text.search_text),lower($2)) AS position) body_hit WHERE body_hit.position>0) snippet ON true
	ORDER BY page.updated_at DESC,page.id DESC`

const legacyEffectiveDocumentsSQL = effectiveDocumentSelectSQL + `
FROM unnest($2::text[]) WITH ORDINALITY AS requested(id,ord)
JOIN documents document ON document.id=requested.id
CROSS JOIN LATERAL resolve_human_document_access_v2($1,document.id) access
JOIN actors owner ON owner.id=document.owner_actor_id AND owner.tenant_id=document.tenant_id
JOIN actors creator ON creator.id=document.creator_actor_id AND creator.tenant_id=document.tenant_id
LEFT JOIN document_versions version ON version.id=document.current_version_id AND version.tenant_id=document.tenant_id
WHERE document.status='active' AND access.can_read ORDER BY requested.ord`

func runLegacySharedTree(ctx context.Context, tb testing.TB, pool *pgxpool.Pool, accountID, tenantID string) []Placement {
	tb.Helper()
	rows, err := pool.Query(ctx, legacySharedTreeSQL, accountID, tenantID)
	if err != nil {
		tb.Fatalf("legacySharedTree: %v", err)
	}
	defer rows.Close()
	items := []Placement{}
	for rows.Next() {
		var item Placement
		var title, format, representation, status, ownerID, ownerKind, ownerName string
		var canRead, canWrite, canManage, canComment, canDelete, canRestore, canDuplicate, draftAvailable bool
		var accessSourcesJSON []byte
		var sizeBytes int64
		var documentUpdatedAt time.Time
		if err := rows.Scan(&item.ID, &item.NodeKind, &item.Name, &item.DocumentID, &item.ParentID, &item.SortKey, &item.CreatedAt, &item.UpdatedAt,
			&title, &format, &representation, &status, &ownerID, &ownerKind, &ownerName,
			&canRead, &canWrite, &canManage, &canComment, &canDelete, &canRestore, &canDuplicate,
			&accessSourcesJSON, &draftAvailable, &sizeBytes, &documentUpdatedAt); err != nil {
			tb.Fatalf("scan legacySharedTree: %v", err)
		}
		if item.NodeKind == "document" {
			var accessSources []AccessSourceV2
			if err := json.Unmarshal(accessSourcesJSON, &accessSources); err != nil {
				tb.Fatalf("unmarshal legacySharedTree accessSources: %v", err)
			}
			active := status == "active"
			item.Document = &PlacementDocumentSummary{
				ID: item.DocumentID, Title: title, Format: format, RepresentationFormat: representation,
				Status: status, Owner: Actor{ID: ownerID, TenantID: tenantID, Kind: ownerKind, DisplayName: ownerName},
				Capabilities: Capabilities{Read: canRead, Write: canWrite, Manage: canManage,
					Delete: active && canDelete, CanRestore: active && canRestore,
					Duplicate: active && canRead && canDuplicate, Export: active && canRead,
					Comment: canComment, UseAsContext: active && canRead},
				CanEditNativeContent: format == "blocknote" && draftAvailable,
				AccessSources:        accessSources, SizeBytes: sizeBytes, UpdatedAt: documentUpdatedAt,
			}
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		tb.Fatalf("legacySharedTree rows.Err: %v", err)
	}
	return items
}

func runLegacyStorageSummary(ctx context.Context, tb testing.TB, pool *pgxpool.Pool, accountID, actorID, tenantID string) StorageSummary {
	tb.Helper()
	summary := StorageSummary{
		TopLargeDocuments: make([]StorageLargeDocument, 0),
		ByOwner:           make([]StorageOwnerBreakdown, 0),
	}
	if err := pool.QueryRow(ctx, legacyStorageTotalsSQL, actorID, tenantID, accountID).Scan(
		&summary.ActiveDocumentsCount, &summary.ActiveLogicalBytes, &summary.ActiveUniqueBytes,
		&summary.Owned.DocumentsCount, &summary.Owned.LogicalBytes, &summary.Owned.UniqueBytes,
		&summary.Shared.DocumentsCount, &summary.Shared.LogicalBytes, &summary.Shared.UniqueBytes,
	); err != nil {
		tb.Fatalf("legacyStorageTotals: %v", err)
	}
	topRows, err := pool.Query(ctx, legacyStorageTopSQL, actorID, tenantID, accountID, maxTopLargeDocuments)
	if err != nil {
		tb.Fatalf("legacyStorageTop: %v", err)
	}
	for topRows.Next() {
		var item StorageLargeDocument
		var isOwned, isEffectiveOwner, hasAnyWiki, isActiveWiki bool
		var contentRole string
		item.Owner.TenantID = tenantID
		if err := topRows.Scan(&item.ID, &item.Title, &item.Format, &item.RepresentationFormat, &item.SizeBytes, &item.UpdatedAt,
			&item.Owner.ID, &item.Owner.Kind, &item.Owner.DisplayName, &isOwned, &contentRole, &isEffectiveOwner, &hasAnyWiki, &isActiveWiki); err != nil {
			topRows.Close()
			tb.Fatalf("scan legacyStorageTop: %v", err)
		}
		item.Scope = StorageDocumentScopeShared
		if isOwned {
			item.Scope = StorageDocumentScopeOwned
		}
		canManageOrOwn := contentRole == "owner" || contentRole == "manager"
		item.Capabilities = StorageLargeDocumentCapabilities{
			Delete:     !isActiveWiki && !hasAnyWiki && canManageOrOwn,
			CanRestore: !isActiveWiki && !hasAnyWiki && isEffectiveOwner,
		}
		summary.TopLargeDocuments = append(summary.TopLargeDocuments, item)
	}
	if err := topRows.Err(); err != nil {
		topRows.Close()
		tb.Fatalf("legacyStorageTop rows.Err: %v", err)
	}
	topRows.Close()
	ownerRows, err := pool.Query(ctx, legacyStorageByOwnerSQL, actorID, tenantID, accountID)
	if err != nil {
		tb.Fatalf("legacyStorageByOwner: %v", err)
	}
	for ownerRows.Next() {
		var row StorageOwnerBreakdown
		var isOwned bool
		row.Owner.TenantID = tenantID
		if err := ownerRows.Scan(&row.Owner.ID, &row.Owner.Kind, &row.Owner.DisplayName, &isOwned, &row.DocumentsCount, &row.LogicalBytes, &row.UniqueBytes); err != nil {
			ownerRows.Close()
			tb.Fatalf("scan legacyStorageByOwner: %v", err)
		}
		row.Scope = StorageDocumentScopeShared
		if isOwned {
			row.Scope = StorageDocumentScopeOwned
		}
		summary.ByOwner = append(summary.ByOwner, row)
	}
	if err := ownerRows.Err(); err != nil {
		ownerRows.Close()
		tb.Fatalf("legacyStorageByOwner rows.Err: %v", err)
	}
	ownerRows.Close()
	return summary
}

func runLegacyListIDs(ctx context.Context, tb testing.TB, pool *pgxpool.Pool, input ListInput, cursor *cursorState) []listedDocument {
	tb.Helper()
	var cu, cid any
	if cursor != nil {
		cu, cid = cursor.Updated, cursor.ID
	}
	rows, err := pool.Query(ctx, legacyListIDsSQL, input.AccountID, string(input.View), input.Limit+1, cu, cid)
	if err != nil {
		tb.Fatalf("legacyListIDs(%s): %v", input.View, err)
	}
	defer rows.Close()
	out := make([]listedDocument, 0)
	for rows.Next() {
		var item listedDocument
		if err := rows.Scan(&item.ID, &item.SortTime); err != nil {
			tb.Fatalf("scan legacyListIDs: %v", err)
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		tb.Fatalf("legacyListIDs rows.Err: %v", err)
	}
	return out
}

func runLegacySearchHits(ctx context.Context, tb testing.TB, pool *pgxpool.Pool, input SearchInput, cursor *cursorState) []searchHit {
	tb.Helper()
	var cu, cid any
	if cursor != nil {
		cu, cid = cursor.Updated, cursor.ID
	}
	rows, err := pool.Query(ctx, legacySearchHitsSQL, input.AccountID, input.Query, cu, cid, input.Limit+1, optionalSearchValue(input.TenantID), searchSnippetContextChars)
	if err != nil {
		tb.Fatalf("legacySearchHits(%q): %v", input.Query, err)
	}
	defer rows.Close()
	out := make([]searchHit, 0)
	for rows.Next() {
		var hit searchHit
		var snippet string
		var cutBefore, cutAfter bool
		if err := rows.Scan(&hit.ID, &hit.UpdatedAt, &hit.Match.BodyIndexStatus, &snippet, &cutBefore, &cutAfter); err != nil {
			tb.Fatalf("scan legacySearchHits: %v", err)
		}
		if snippet != "" {
			hit.Match.BodySnippet = strings.TrimSpace(snippet)
			if cutBefore {
				hit.Match.BodySnippet = "\u2026" + hit.Match.BodySnippet
			}
			if cutAfter {
				hit.Match.BodySnippet += "\u2026"
			}
		}
		out = append(out, hit)
	}
	if err := rows.Err(); err != nil {
		tb.Fatalf("legacySearchHits rows.Err: %v", err)
	}
	return out
}

func TestResolveHumanDocumentsAccessV2DifferentialParityPostgres(t *testing.T) {
	ctx := context.Background()
	pool := setupIsolatedAccessSetPool(t)
	svc := New(pool)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	const (
		tenA, tenB                           = "ten_diff_a", "ten_diff_b"
		accAlice, accBob, accAdmin, accZero  = "acc_diff_alice", "acc_diff_bob", "acc_diff_admin", "acc_diff_zero"
		accMallory                           = "acc_diff_mallory"
		actAlice, actBob, actAdmin, actZero  = "act_diff_alice", "act_diff_bob", "act_diff_admin", "act_diff_zero"
		actMallory                           = "act_diff_mallory"
		agAnotherMe, agGeneral, agRevoked    = "ag_diff_am", "ag_diff_gen", "ag_diff_rev"
		roomActive, roomDeleting, roomNoJoin = "rm_diff_act", "rm_diff_del", "rm_diff_no"
		wikiActive, wikiDeleted              = "wk_diff_act", "wk_diff_del"
	)

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,$1||'@ex.com','x'),($2,$2||'@ex.com','x'),($3,$3||'@ex.com','x'),($4,$4||'@ex.com','x'),($5,$5||'@ex.com','x')`,
		accAlice, accBob, accAdmin, accZero, accMallory)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$6,'human','Alice Alpha',$11,NULL),($2,$6,'human','Bob Bravo',$12,NULL),
		($3,$6,'human','Admin Charlie',$13,NULL),($4,$6,'human','Zero Delta',$14,NULL),
		($5,$7,'human','Mallory Cross',$15,NULL),($8,$6,'agent','Alice AnotherMe',NULL,'am-diff'),
		($9,$6,'agent','Alice Helper',NULL,'gen-diff'),($10,$6,'agent','Revoked Helper',NULL,'rev-diff')`,
		actAlice, actBob, actAdmin, actZero, actMallory, tenA, tenB, agAnotherMe, agGeneral, agRevoked,
		accAlice, accBob, accAdmin, accZero, accMallory)

	// Enterprise agent ownership variants (AnotherMe provisioned by admin, general created_by fallback, revoked agent).
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
		agent_type,represented_human_actor_id,user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id
	) VALUES
		($1,$4,'mgmt_am','active','i','m',$5,'anotherme',$6,$6,'c1','codex','g1'),
		($2,$4,'mgmt_gen','active','i','m',$6,'general',NULL,NULL,'c1','codex','g1'),
		($3,$4,'mgmt_rev','revoked','i','m',$6,'general',NULL,$6,NULL,NULL,NULL)`,
		agAnotherMe, agGeneral, agRevoked, tenA, actAdmin, actAlice)
	// BEFORE INSERT trigger initialize_agent_user_artifact_owner backfills
	// user_artifact_owner_actor_id from created_by_actor_id on INSERT. Clear it
	// afterward and assert both owner columns are NULL so COALESCE(..., created_by_actor_id)
	// fallback is genuinely exercised.
	mustExec(`UPDATE agent_registrations SET user_artifact_owner_actor_id=NULL WHERE actor_id=$1 AND tenant_id=$2`, agGeneral, tenA)
	var genArtifactOwner, genRepresented *string
	var genCreator string
	if err := pool.QueryRow(ctx, `SELECT user_artifact_owner_actor_id,represented_human_actor_id,created_by_actor_id
		FROM agent_registrations WHERE actor_id=$1 AND tenant_id=$2`, agGeneral, tenA).Scan(&genArtifactOwner, &genRepresented, &genCreator); err != nil {
		t.Fatalf("verify agGeneral creator fallback precondition: %v", err)
	}
	if genArtifactOwner != nil || genRepresented != nil || genCreator != actAlice {
		t.Fatalf("agGeneral precondition failed: artifact_owner=%v represented=%v created_by=%q want nil, nil, %q",
			genArtifactOwner, genRepresented, genCreator, actAlice)
	}

	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,deletion_started_at,deletion_started_by_actor_id) VALUES
		($1,$4,'Phoenix Strategy Room',$5,NULL,NULL),($2,$4,'Deleting Room',$5,now(),$5),($3,$4,'Bob Private Room',$6,NULL,NULL)`,
		roomActive, roomDeleting, roomNoJoin, tenA, actAlice, actBob)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$4,$5,'owner',$5),($1,$4,$6,'member',$5),($2,$4,$5,'owner',$5),($3,$4,$6,'owner',$6)`,
		roomActive, roomDeleting, roomNoJoin, tenA, actAlice, actBob)
	mustExec(`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id,deleted_at) VALUES($1,$3,$4,NULL),($2,$3,$4,now())`,
		wikiActive, wikiDeleted, tenA, actAlice)

	for i, spec := range []struct{ id, creator, title string }{
		{"wi_creator", actAlice, "Creator Task Needle"},
		{"wi_assign", actBob, "Assigned Task"},
		{"wi_desc", actBob, "Desc Ref Task"},
		{"wi_comment", actBob, "Comment Ref Task"},
		{"wi_grant", actBob, "Grant Task"},
		{"wi_private", actBob, "Bob Private Task"},
	} {
		mustExec(`INSERT INTO work_items(id,tenant_id,number,kind,title,created_by_actor_id,updated_by_actor_id)
			VALUES($1,$2,$3,'task',$4,$5,$5)`, spec.id, tenA, i+1, spec.title, spec.creator)
	}
	mustExec(`INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id) VALUES('wi_assign',$1,$2,$3)`, tenA, actAlice, actBob)
	mustExec(`INSERT INTO work_item_description_references(work_item_id,tenant_id,actor_id,ordinal) VALUES('wi_desc',$1,$2,0)`, tenA, actAlice)
	mustExec(`INSERT INTO work_item_comments(id,work_item_id,tenant_id,author_actor_id,body,segments) VALUES('wic_1','wi_comment',$1,$2,'hello','[]'::jsonb)`, tenA, actBob)
	mustExec(`INSERT INTO work_item_comment_references(comment_id,work_item_id,tenant_id,actor_id) VALUES('wic_1','wi_comment',$1,$2)`, tenA, actAlice)
	mustExec(`INSERT INTO work_item_access_grants(work_item_id,tenant_id,actor_id,granted_by_actor_id) VALUES('wi_grant',$1,$2,$3)`, tenA, actAlice, actBob)

	baseTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	sha64 := strings.Repeat("a", 64)
	allDocIDs := make([]string, 0, 32)
	addDoc := func(id, tenant, title, format, ownerID, ownerKind string, trash bool, verSize int64, objKey string, bodyLen, step int) {
		t.Helper()
		allDocIDs = append(allDocIDs, id)
		ts := baseTime.Add(time.Duration(step) * time.Minute)
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status,created_at,updated_at)
			VALUES($1,$2,$3,$4,$5,$6,$5,$6,'active',$7,$7)`, id, tenant, title, format, ownerID, ownerKind, ts)
		if verSize > 0 {
			verID := "ver_" + id
			mustExec(`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
				VALUES($1,$2,$3,1,$4,'pdf','application/pdf',$5,$6,$7,'ordinary_upload',$8)`, verID, tenant, id, title, verSize, sha64, objKey, ownerID)
			mustExec(`UPDATE documents SET current_version_id=$1 WHERE id=$2`, verID, id)
		}
		if bodyLen > 0 {
			mustExec(`INSERT INTO document_bodies(document_id,seq,state,state_vector,updated_at) VALUES($1,1,$2,$3,$4)`,
				id, make([]byte, bodyLen), []byte{1}, ts.Add(30*time.Second))
		}
		if trash {
			mustExec(`UPDATE documents SET status='trashed',trashed_at=$2,updated_at=$2 WHERE id=$1`, id, ts.Add(time.Second))
		}
	}

	addDoc("d_own_placed", tenA, "Alice Placed Note", "blocknote", actAlice, "human", false, 0, "", 2048, 1)
	addDoc("d_own_unfiled", tenA, "Alice Unfiled PDF", "pdf", actAlice, "human", false, 4096, "obj_shared_dup", 0, 2)
	addDoc("d_own_dup", tenA, "Alice Dup PDF", "pdf", actAlice, "human", false, 4096, "obj_shared_dup", 0, 3)
	addDoc("d_own_wiki_susp", tenA, "Alice Suspended Wiki Page", "markdown", actAlice, "human", false, 1024, "obj_ws", 0, 4)
	addDoc("d_own_wiki_src_item", tenA, "Imported Mail Source", "markdown", actAlice, "human", false, 512, "obj_mail", 0, 5)
	addDoc("d_own_trashed", tenA, "Alice Trashed", "pdf", actAlice, "human", true, 9000, "obj_tr", 0, 6)
	addDoc("d_ag_am", tenA, "AnotherMe Brief", "pdf", agAnotherMe, "agent", false, 8000, "obj_am", 0, 7)
	addDoc("d_ag_gen", tenA, "General Helper Doc", "blocknote", agGeneral, "agent", false, 0, "", 1500, 8)
	addDoc("d_ag_rev", tenA, "Revoked Agent Artifact", "pdf", agRevoked, "agent", false, 3000, "obj_rev", 0, 9)
	addDoc("d_col_view", tenA, "Collab Viewer", "pdf", actBob, "human", false, 1100, "obj_cv", 0, 10)
	addDoc("d_col_edit", tenA, "Collab Editor", "pdf", actBob, "human", false, 1200, "obj_ce", 0, 11)
	addDoc("d_col_mgr", tenA, "Collab Manager", "pdf", actBob, "human", false, 1300, "obj_cm", 0, 12)
	addDoc("d_col_revoked", tenA, "Collab Revoked Secret", "pdf", actBob, "human", false, 7777, "obj_cr", 0, 13)
	addDoc("d_rm_active", tenA, "Room Shared Doc", "pdf", actBob, "human", false, 5000, "obj_ra", 0, 14)
	addDoc("d_rm_susp", tenA, "Room Suspended Binding", "pdf", actBob, "human", false, 5001, "obj_rs", 0, 15)
	addDoc("d_rm_deleting", tenA, "Deleting Room Doc", "pdf", actBob, "human", false, 5002, "obj_rd", 0, 16)
	addDoc("d_rm_nojoin", tenA, "Non-Member Room Doc", "pdf", actBob, "human", false, 5003, "obj_rn", 0, 17)
	addDoc("d_task_creator", tenA, "Task Creator Doc", "pdf", actBob, "human", false, 2100, "obj_tc", 0, 18)
	addDoc("d_task_assign", tenA, "Task Assign Doc", "pdf", actBob, "human", false, 2200, "obj_ta", 0, 19)
	addDoc("d_task_desc", tenA, "Task Desc Ref Doc", "pdf", actBob, "human", false, 2300, "obj_td", 0, 20)
	addDoc("d_task_comment", tenA, "Task Comment Ref Doc", "pdf", actBob, "human", false, 2400, "obj_tcm", 0, 21)
	addDoc("d_task_grant", tenA, "Task Grant Doc", "pdf", actBob, "human", false, 2500, "obj_tg", 0, 22)
	addDoc("d_task_susp", tenA, "Task Suspended Doc", "pdf", actBob, "human", false, 2600, "obj_ts", 0, 23)
	addDoc("d_task_priv", tenA, "Task Private Doc", "pdf", actBob, "human", false, 2700, "obj_tp", 0, 24)
	addDoc("d_wiki_src", tenA, "Wiki Source Doc", "markdown", actBob, "human", false, 3100, "obj_wsrc", 0, 25)
	addDoc("d_wiki_page", tenA, "Wiki Page Active", "markdown", actBob, "human", false, 3200, "obj_wpg", 0, 26)
	addDoc("d_wiki_deleted", tenA, "Deleted Wiki Doc", "markdown", actBob, "human", false, 3300, "obj_wdel", 0, 27)
	addDoc("d_mix_mgr", tenA, "Mixed Precedence Mgr", "pdf", actBob, "human", false, 6100, "obj_mm", 0, 28)
	addDoc("d_mix_owner", tenA, "Mixed Precedence Owner", "pdf", actBob, "human", false, 6200, "obj_mo", 0, 29)
	addDoc("d_rm_susp_wp", tenA, "Room Doc With Suspended WP", "markdown", actBob, "human", false, 6300, "obj_rswp", 0, 30)
	addDoc("d_bob_private", tenA, "Bob Private Secret", "pdf", actBob, "human", false, 9999, "obj_bp", 0, 31)
	addDoc("d_tenant_b", tenB, "Mallory Cross Tenant", "pdf", actMallory, "human", false, 8888, "obj_tb", 0, 32)

	mustExec(`INSERT INTO document_assets(id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status,deleted_at) VALUES
		('ast_1',$1,'d_own_placed',$2,'a.png','image/png',$3,700,'obj_ast_1','stored',NULL),
		('ast_2',$1,'d_own_placed',$2,'b.png','image/png',$3,300,'obj_ast_2','available',NULL),
		('ast_3',$1,'d_own_placed',$2,'c.png','image/png',$3,999,'obj_ast_3','planned',NULL),
		('ast_4',$1,'d_rm_active',$2,'d.png','image/png',$3,450,'obj_ast_4','available',NULL),
		('ast_5',$1,'d_rm_active',$2,'e.png','image/png',$3,888,'obj_ast_5','deleted',now())`, tenA, actAlice, sha64)
	mustExec(`INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,document_id,sort_key)
		VALUES('pl_pers_1',$1,'personal',$2,'document','d_own_placed','d_own_placed')`, tenA, actAlice)
	mustExec(`INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,name,sort_key)
		VALUES('fld_sh_1',$1,'shared',$2,'folder','Shared Folder','a_folder')`, tenA, actAlice)
	mustExec(`INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,parent_id,document_id,sort_key)
		VALUES('map_sh_1',$1,'shared',$2,'document','fld_sh_1','d_rm_active','d_rm_active')`, tenA, actAlice)
	mustExec(`INSERT INTO wiki_source_items(tenant_id,owner_actor_id,source_key,content_sha256,document_id,document_version_id)
		VALUES($1,$2,'mail:1',$3,'d_own_wiki_src_item','ver_d_own_wiki_src_item')`, tenA, actAlice, sha64)
	mustExec(`INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version,revoked_at) VALUES
		('c1',$1,'d_col_view',$2,'viewer','active',$3,1,NULL),('c2',$1,'d_col_edit',$2,'editor','active',$3,1,NULL),
		('c3',$1,'d_col_mgr',$2,'manager','active',$3,1,NULL),('c4',$1,'d_col_revoked',$2,'manager','revoked',$3,1,now()),
		('c5',$1,'d_mix_mgr',$2,'viewer','active',$3,1,NULL)`, tenA, actAlice, actBob)
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,work_item_id,wiki_id,role,status) VALUES
		('b_rm_act',$1,'d_rm_active','room',$2,NULL,NULL,'editor','active'),
		('b_rm_susp',$1,'d_rm_susp','room',$2,NULL,NULL,'editor','suspended'),
		('b_rm_del',$1,'d_rm_deleting','room',$3,NULL,NULL,'manager','active'),
		('b_rm_no',$1,'d_rm_nojoin','room',$4,NULL,NULL,'manager','active'),
		('b_tc',$1,'d_task_creator','task',NULL,'wi_creator',NULL,'manager','active'),
		('b_ta',$1,'d_task_assign','task',NULL,'wi_assign',NULL,'editor','active'),
		('b_td',$1,'d_task_desc','task',NULL,'wi_desc',NULL,'viewer','active'),
		('b_tcm',$1,'d_task_comment','task',NULL,'wi_comment',NULL,'editor','active'),
		('b_tg',$1,'d_task_grant','task',NULL,'wi_grant',NULL,'manager','active'),
		('b_ts',$1,'d_task_susp','task',NULL,'wi_creator',NULL,'manager','suspended'),
		('b_tp',$1,'d_task_priv','task',NULL,'wi_private',NULL,'manager','active'),
		('b_wsrc',$1,'d_wiki_src','wiki_source',NULL,NULL,$5,'editor','active'),
		('b_wpg',$1,'d_wiki_page','wiki_page',NULL,NULL,$5,'viewer','active'),
		('b_wdel',$1,'d_wiki_deleted','wiki_source',NULL,NULL,$6,'editor','active'),
		('b_owp_susp',$1,'d_own_wiki_susp','wiki_page',NULL,NULL,$5,'viewer','suspended'),
		('b_mm_rm',$1,'d_mix_mgr','room',$2,NULL,NULL,'editor','active'),
		('b_mm_tk',$1,'d_mix_mgr','task',NULL,'wi_grant',NULL,'manager','active'),
		('b_mo_rm',$1,'d_mix_owner','room',$2,NULL,NULL,'manager','active'),
		('b_mo_ws',$1,'d_mix_owner','wiki_source',NULL,NULL,$5,'editor','active'),
		('b_rswp_rm',$1,'d_rm_susp_wp','room',$2,NULL,NULL,'manager','active'),
		('b_rswp_wp',$1,'d_rm_susp_wp','wiki_page',NULL,NULL,$5,'viewer','suspended')`,
		tenA, roomActive, roomDeleting, roomNoJoin, wikiActive, wikiDeleted)

	for i, docID := range []string{"d_own_placed", "d_own_unfiled", "d_rm_active", "d_wiki_page", "d_bob_private", "d_own_wiki_src_item"} {
		mustExec(`INSERT INTO document_recent_opens(tenant_id,document_id,last_opened_at) VALUES($1,$2,$3)`,
			tenA, docID, baseTime.Add(time.Duration(100+i)*time.Minute))
	}
	mustExec(`INSERT INTO document_texts(document_id,tenant_id,status,markdown,markdown_sha256,search_text,longest_line_bytes,source_kind,source_id) VALUES
		('d_col_edit',$1,'ready','body with unique_body_needle inside',$2,'body with unique_body_needle inside',35,'file_version','ver_d_col_edit'),
		('d_bob_private',$1,'ready','secret unique_body_needle',$2,'secret unique_body_needle',25,'file_version','ver_d_bob_private')`, tenA, sha64)

	// Small subset (<= 200 branch): explicitly covers independent grants for
	// creator fallback (d_ag_gen), direct collaborators, room, every task branch
	// (creator, assignment, description ref, comment ref, access grant), and
	// personal wiki (wiki_source & wiki_page), while deliberately omitting
	// readable docs (d_own_unfiled, d_own_dup) to prove subset filtering.
	smallSubset := []string{
		"d_own_placed", "d_own_placed", "d_own_wiki_susp", "d_own_trashed",
		"d_ag_am", "d_ag_gen", "d_ag_rev",
		"d_col_view", "d_col_edit", "d_col_mgr", "d_col_revoked",
		"d_rm_active", "d_rm_susp", "d_rm_deleting", "d_rm_nojoin",
		"d_task_creator", "d_task_assign", "d_task_desc", "d_task_comment", "d_task_grant", "d_task_susp", "d_task_priv",
		"d_wiki_src", "d_wiki_page", "d_wiki_deleted",
		"d_mix_mgr", "d_mix_owner", "d_rm_susp_wp",
		"d_bob_private", "d_tenant_b", "missing_doc",
	}

	// Exact 200 / 201 branch boundary plus large subset (> 200) that deliberately
	// excludes readable IDs (d_own_unfiled, d_own_dup, d_col_view) to prove the
	// >200 inverted-join branch intersects requested IDs instead of returning all.
	excludedReadable := map[string]bool{
		"d_own_unfiled": true,
		"d_own_dup":     true,
		"d_col_view":    true,
	}
	boundary200 := make([]string, 0, 200)
	for _, id := range allDocIDs {
		if excludedReadable[id] {
			continue
		}
		boundary200 = append(boundary200, id)
	}
	boundary200 = append(boundary200, "d_mix_owner", "d_mix_mgr")
	for len(boundary200) < 200 {
		boundary200 = append(boundary200, fmt.Sprintf("pad_boundary_%03d", len(boundary200)))
	}
	if len(boundary200) != 200 {
		t.Fatalf("len(boundary200)=%d want 200", len(boundary200))
	}
	boundary201 := append(append([]string(nil), boundary200...), "pad_boundary_201")
	if len(boundary201) != 201 {
		t.Fatalf("len(boundary201)=%d want 201", len(boundary201))
	}
	largeSubset := append(append([]string(nil), boundary201...), "pad_large_202", "pad_large_203", "pad_large_204", "pad_large_205")

	for _, acc := range []string{accAlice, accBob, accAdmin, accZero, accMallory, "", "nonexistent_account"} {
		fullGot := querySetResolver(ctx, t, pool, acc, nil, true)
		assertResolvedParity(t, "full/"+acc, querySingleRowResolverAll(ctx, t, pool, acc, nil), fullGot)
		assertResolvedParity(t, "empty_arr/"+acc, []resolvedAccessRow{}, querySetResolver(ctx, t, pool, acc, []string{}, false))
		smallGot := querySetResolver(ctx, t, pool, acc, smallSubset, false)
		assertResolvedParity(t, "small_subset/"+acc, querySingleRowResolverAll(ctx, t, pool, acc, smallSubset), smallGot)
		b200Got := querySetResolver(ctx, t, pool, acc, boundary200, false)
		assertResolvedParity(t, "boundary_200/"+acc, querySingleRowResolverAll(ctx, t, pool, acc, boundary200), b200Got)
		b201Got := querySetResolver(ctx, t, pool, acc, boundary201, false)
		assertResolvedParity(t, "boundary_201/"+acc, querySingleRowResolverAll(ctx, t, pool, acc, boundary201), b201Got)
		assertResolvedParity(t, "boundary_200_vs_201/"+acc, b200Got, b201Got)
		largeGot := querySetResolver(ctx, t, pool, acc, largeSubset, false)
		assertResolvedParity(t, "large_subset/"+acc, querySingleRowResolverAll(ctx, t, pool, acc, largeSubset), largeGot)

		if acc == accAlice {
			roleMap := func(rows []resolvedAccessRow) map[string]string {
				m := make(map[string]string, len(rows))
				for _, r := range rows {
					m[r.DocumentID] = r.ContentRole
				}
				return m
			}
			fullRoles := roleMap(fullGot)
			smallRoles := roleMap(smallGot)
			largeRoles := roleMap(largeGot)
			for docID, wantRole := range map[string]string{
				"d_ag_gen":       "owner",
				"d_task_creator": "manager",
				"d_task_assign":  "editor",
				"d_task_desc":    "viewer",
				"d_task_comment": "editor",
				"d_task_grant":   "manager",
				"d_wiki_src":     "owner",
				"d_wiki_page":    "viewer",
			} {
				if smallRoles[docID] != wantRole {
					t.Fatalf("small_subset Alice role[%s]=%q want %q", docID, smallRoles[docID], wantRole)
				}
				if largeRoles[docID] != wantRole {
					t.Fatalf("large_subset Alice role[%s]=%q want %q", docID, largeRoles[docID], wantRole)
				}
			}
			for exclID := range excludedReadable {
				if fullRoles[exclID] == "" {
					t.Fatalf("precondition failed: excluded readable doc %s missing from Alice full set", exclID)
				}
				if _, leaked := largeRoles[exclID]; leaked {
					t.Fatalf("large_subset leaked excluded readable doc %s", exclID)
				}
			}
		}
		if acc == accAdmin {
			for _, r := range fullGot {
				if r.DocumentID == "d_ag_am" || r.DocumentID == "d_ag_gen" {
					t.Fatalf("Admin unexpectedly gained access to Alice agent doc %s", r.DocumentID)
				}
			}
		}
	}

	var nullCount int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM resolve_human_documents_access_v2(NULL::text, NULL::text[])`).Scan(&nullCount); err != nil || nullCount != 0 {
		t.Fatalf("NULL account returned count=%d err=%v want 0, nil", nullCount, err)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM resolve_human_documents_access_v2($1, ARRAY[NULL]::text[])`, accAlice).Scan(&nullCount); err != nil || nullCount != 0 {
		t.Fatalf("ARRAY[NULL] returned count=%d err=%v want 0, nil", nullCount, err)
	}

	for _, tc := range []struct{ acc, actor, tenant string }{
		{accAlice, actAlice, tenA},
		{accBob, actBob, tenA},
		{accZero, actZero, tenA},
	} {
		gotTree, err := svc.GetSharedTree(ctx, tc.acc, tc.tenant)
		if err != nil {
			t.Fatalf("GetSharedTree(%s): %v", tc.acc, err)
		}
		wantTree := runLegacySharedTree(ctx, t, pool, tc.acc, tc.tenant)
		if canonicalSHA256(t, wantTree) != canonicalSHA256(t, gotTree) {
			t.Fatalf("GetSharedTree(%s) parity mismatch:\nwant=%+v\ngot=%+v", tc.acc, wantTree, gotTree)
		}

		gotSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{AccountID: tc.acc, TenantID: tc.tenant})
		if err != nil {
			t.Fatalf("GetStorageSummary(%s): %v", tc.acc, err)
		}
		wantSummary := runLegacyStorageSummary(ctx, t, pool, tc.acc, tc.actor, tc.tenant)
		gotSummary.TrashDocumentsCount, gotSummary.TrashReclaimableBytes, gotSummary.TrashLogicalBytes, gotSummary.TrashSnapshotToken = 0, 0, 0, ""
		if canonicalSHA256(t, wantSummary) != canonicalSHA256(t, gotSummary) {
			t.Fatalf("GetStorageSummary(%s) parity mismatch:\nwant=%+v\ngot=%+v", tc.acc, wantSummary, gotSummary)
		}
	}

	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	for _, view := range []View{ViewRecent, ViewOwned, ViewShared, ViewUnfiled, ViewShareable} {
		for _, acc := range []string{accAlice, accBob, accZero} {
			in := ListInput{AccountID: acc, View: view, Limit: 50}
			got, listErr := listIDs(ctx, tx, in, nil)
			if listErr != nil {
				t.Fatalf("listIDs(%s,%s): %v", acc, view, listErr)
			}
			want := runLegacyListIDs(ctx, t, pool, in, nil)
			if canonicalSHA256(t, want) != canonicalSHA256(t, got) {
				t.Fatalf("listIDs(%s,%s) mismatch:\nwant=%+v\ngot=%+v", acc, view, want, got)
			}
			if len(got) > 1 {
				cur := &cursorState{Updated: got[0].SortTime, ID: got[0].ID}
				gotPage2, p2Err := listIDs(ctx, tx, in, cur)
				if p2Err != nil {
					t.Fatalf("listIDs page2(%s,%s): %v", acc, view, p2Err)
				}
				wantPage2 := runLegacyListIDs(ctx, t, pool, in, cur)
				if canonicalSHA256(t, wantPage2) != canonicalSHA256(t, gotPage2) {
					t.Fatalf("listIDs page2(%s,%s) mismatch:\nwant=%+v\ngot=%+v", acc, view, wantPage2, gotPage2)
				}
			}
		}
	}

	for _, q := range []SearchInput{
		{AccountID: accAlice, Query: "alice", Limit: 50},
		{AccountID: accAlice, Query: "bob bravo", Limit: 50},
		{AccountID: accAlice, Query: "phoenix strategy", Limit: 50},
		{AccountID: accAlice, Query: "creator task needle", Limit: 50},
		{AccountID: accAlice, Query: "unique_body_needle", Limit: 50},
		{AccountID: accAlice, Query: "phoenix", TenantID: tenA, Limit: 50},
		{AccountID: accAlice, Query: "phoenix", TenantID: tenB, Limit: 50},
		{AccountID: accZero, Query: "alice", Limit: 50},
	} {
		gotHits, searchErr := searchHits(ctx, tx, q, nil)
		if searchErr != nil {
			t.Fatalf("searchHits(%+v): %v", q, searchErr)
		}
		wantHits := runLegacySearchHits(ctx, t, pool, q, nil)
		if canonicalSHA256(t, wantHits) != canonicalSHA256(t, gotHits) {
			t.Fatalf("searchHits(%+v) mismatch:\nwant=%+v\ngot=%+v", q, wantHits, gotHits)
		}
	}

	hydrateIDs := []string{"d_mix_owner", "d_own_placed", "d_rm_active", "d_ag_am", "d_own_wiki_susp"}
	gotDocs, err := getMany(ctx, tx, accAlice, hydrateIDs)
	if err != nil {
		t.Fatalf("getMany: %v", err)
	}
	legacyRows, err := tx.Query(ctx, legacyEffectiveDocumentsSQL, accAlice, hydrateIDs)
	if err != nil {
		t.Fatalf("legacyEffectiveDocumentsSQL: %v", err)
	}
	wantDocs := make([]Document, 0, len(hydrateIDs))
	for legacyRows.Next() {
		doc, scanErr := scanEffectiveDocument(legacyRows)
		if scanErr != nil {
			legacyRows.Close()
			t.Fatalf("scan legacy effective doc: %v", scanErr)
		}
		wantDocs = append(wantDocs, doc)
	}
	if err := legacyRows.Err(); err != nil {
		legacyRows.Close()
		t.Fatalf("legacyEffectiveDocumentsSQL rows.Err: %v", err)
	}
	legacyRows.Close()
	for i := range wantDocs {
		wantDocs[i].readAt = time.Time{}
		wantDocs[i].From = nil
		gotDocs[i].readAt = time.Time{}
		gotDocs[i].From = nil
	}
	if canonicalSHA256(t, wantDocs) != canonicalSHA256(t, gotDocs) {
		t.Fatalf("effectiveDocumentsSQL parity mismatch:\nwant=%+v\ngot=%+v", wantDocs, gotDocs)
	}
}

func TestResolveHumanDocumentsAccessV2ControlDBGuardRejectsUnmanagedURL(t *testing.T) {
	for _, tc := range []struct{ name, url, token, want string }{
		{"empty_url", "", "tok", "TEST_DATABASE_URL is required"},
		{"missing_token", "postgres://teamhub:teamhub@127.0.0.1:5432/teamhub_test_control?sslmode=disable", "", "TEAMHUB_TEST_RUN_TOKEN is required"},
		{"non_control_db", "postgres://teamhub:teamhub@127.0.0.1:5432/linger_dev?sslmode=disable", "tok", `refusing non-test control database "linger_dev"`},
		{"default_postgres_db", "postgres://teamhub:teamhub@127.0.0.1:5432/postgres?sslmode=disable", "tok", `refusing non-test control database "postgres"`},
		{"malformed_url", "://bad-url", "tok", "parse test control database URL"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("TEST_DATABASE_URL", tc.url)
			t.Setenv("TEAMHUB_TEST_RUN_TOKEN", tc.token)
			if _, err := validateAccessSetControlDB(t.Context()); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("validateAccessSetControlDB() err=%v, want substring %q", err, tc.want)
			}
		})
	}
}
