package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

// CompanionWikiPageWrite describes one synced Living Wiki page upsert or
// deletion applied from E2EE Companion synchronization.
type CompanionWikiPageWrite struct {
	PageKey  string
	Markdown []byte
	Deleted  bool
}

// ApplyCompanionWikiPages atomically applies synced Living Wiki page upserts
// and deletions directly to the Human's published Personal Wiki revision,
// automatically initializing the Personal Wiki root when a new device does not
// have one yet. Every page written here is immediately visible to
// GetCurrentWikiDocumentRevision and OpenWikiDocumentVersion.
func (s *Service) ApplyCompanionWikiPages(
	ctx context.Context,
	tenantID, accountID string,
	pages []CompanionWikiPageWrite,
) error {
	if s == nil || s.pool == nil || s.objects == nil || tenantID == "" || accountID == "" {
		return ErrInvalidInput
	}
	if len(pages) == 0 {
		return nil
	}

	normalizedByKey := make(map[string]CompanionWikiPageWrite, len(pages))
	for _, raw := range pages {
		cleanKey, ok := normalizeCompanionWikiPageKey(raw.PageKey)
		if !ok {
			continue
		}
		if !raw.Deleted && !utf8.Valid(raw.Markdown) {
			return ErrInvalidInput
		}
		normalizedByKey[cleanKey] = CompanionWikiPageWrite{
			PageKey:  cleanKey,
			Markdown: slices.Clone(raw.Markdown),
			Deleted:  raw.Deleted,
		}
	}
	if len(normalizedByKey) == 0 {
		return nil
	}

	keys := make([]string, 0, len(normalizedByKey))
	for k := range normalizedByKey {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	preparedObjects := make(map[string]artifactObjectWrite, len(keys))
	preparedMeta := make(map[string]wikiPageObject, len(keys))
	for _, k := range keys {
		w := normalizedByKey[k]
		if w.Deleted {
			continue
		}
		digest := sha256.Sum256(w.Markdown)
		sha := hex.EncodeToString(digest[:])
		objKey := stableCreateID("object_", "wiki_page", tenantID, sha)
		preparedObjects[k] = artifactObjectWrite{
			Key:      objKey,
			Contents: w.Markdown,
			Digest:   digest,
		}
		preparedMeta[k] = wikiPageObject{Key: objKey, SHA256: sha, SizeBytes: int64(len(w.Markdown))}
	}

	return retryWikiTransaction(ctx, func() error {
		return s.applyCompanionWikiPagesOnce(ctx, tenantID, accountID, keys, normalizedByKey, preparedObjects, preparedMeta)
	})
}

func normalizeCompanionWikiPageKey(raw string) (string, bool) {
	cleaned := strings.ToLower(strings.TrimLeft(strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/")), "/"))
	if cleaned == "" || len(cleaned) > 512 || strings.Contains(cleaned, "//") {
		return "", false
	}
	for _, seg := range strings.Split(cleaned, "/") {
		if seg == "." || seg == ".." || seg == "" {
			return "", false
		}
	}
	if !wikiPageKeyPattern.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

func (s *Service) applyCompanionWikiPagesOnce(
	ctx context.Context,
	tenantID, accountID string,
	keys []string,
	writes map[string]CompanionWikiPageWrite,
	preparedObjects map[string]artifactObjectWrite,
	objects map[string]wikiPageObject,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return err
	}
	wikiID, err := EnsurePersonalWikiRoot(ctx, tx, tenantID, ownerActorID)
	if err != nil {
		return err
	}

	var (
		currentRevisionID   string
		publishedGeneration int64
	)
	if err := tx.QueryRow(ctx, `SELECT coalesce(current_revision_id,''), published_generation
		FROM personal_wikis
		WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL
		FOR UPDATE`, wikiID, tenantID).Scan(&currentRevisionID, &publishedGeneration); err != nil {
		return err
	}

	heads, err := loadWikiPageHeads(ctx, tx, tenantID, wikiID)
	if err != nil {
		return err
	}

	// Acquire canonical object-key locks inside this committing transaction and
	// ensure every written object exists on disk before publishing DB references.
	objectWrites := make([]artifactObjectWrite, 0, len(preparedObjects))
	for _, pageKey := range keys {
		w := writes[pageKey]
		if w.Deleted {
			continue
		}
		head, mapped := heads[pageKey]
		obj := objects[pageKey]
		if !mapped || head.SHA256 != obj.SHA256 {
			objectWrites = append(objectWrites, preparedObjects[pageKey])
		}
	}
	if _, err := ensureArtifactObjectsUnderLock(ctx, tx, s.objects, objectWrites); err != nil {
		return err
	}

	batchID := idgen.New("wikisync")
	changed := false
	changedDocumentIDs := make([]string, 0)

	for _, pageKey := range keys {
		w := writes[pageKey]
		head, mapped := heads[pageKey]

		if w.Deleted {
			if mapped && head.BindingStatus == "active" {
				if _, err := tx.Exec(ctx, `UPDATE document_context_bindings
					SET status='suspended', access_epoch=access_epoch+1, updated_at=clock_timestamp()
					WHERE wiki_id=$1 AND tenant_id=$2 AND document_id=$3
					  AND binding_kind='wiki_page' AND status='active'`,
					wikiID, tenantID, head.DocumentID); err != nil {
					return err
				}
				changedDocumentIDs = append(changedDocumentIDs, head.DocumentID)
				changed = true
			}
			continue
		}

		obj := objects[pageKey]
		if !mapped {
			docID, err := createWikiPageDocumentWithOwnerKind(ctx, tx, tenantID, wikiID, batchID, ownerActorID, "human", pageKey, obj)
			if err != nil {
				return err
			}
			changedDocumentIDs = append(changedDocumentIDs, docID)
			changed = true
			continue
		}
		if head.SHA256 != obj.SHA256 {
			if err := writeWikiPageVersion(ctx, tx, tenantID, batchID, ownerActorID, pageKey, head, obj); err != nil {
				return err
			}
			changed = true
		}
		if head.BindingStatus != "active" {
			if _, err := tx.Exec(ctx, `UPDATE document_context_bindings
				SET status='active', access_epoch=access_epoch+1, updated_at=clock_timestamp()
				WHERE wiki_id=$1 AND tenant_id=$2 AND document_id=$3
				  AND binding_kind='wiki_page' AND status='suspended'`,
				wikiID, tenantID, head.DocumentID); err != nil {
				return err
			}
			changedDocumentIDs = append(changedDocumentIDs, head.DocumentID)
			changed = true
		}
	}

	var activeCount int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*)
		FROM document_wiki_pages page
		JOIN documents document ON document.id=page.document_id
		 AND document.tenant_id=page.tenant_id AND document.status='active'
		JOIN document_context_bindings binding ON binding.document_id=page.document_id
		 AND binding.tenant_id=page.tenant_id AND binding.wiki_id=page.wiki_id
		 AND binding.binding_kind='wiki_page' AND binding.status='active'
		WHERE page.wiki_id=$1 AND page.tenant_id=$2`, wikiID, tenantID).Scan(&activeCount); err != nil {
		return err
	}

	if changed || (activeCount > 0 && currentRevisionID == "") {
		nextGeneration := publishedGeneration + 1
		if activeCount > 0 {
			wikiRevisionID := stableCreateID("document_wiki_revision_", batchID)
			if _, err := tx.Exec(ctx, `UPDATE personal_wikis
				SET current_revision_id=$2,
				    published_generation=$3,
				    published_at=clock_timestamp(),
				    updated_at=clock_timestamp()
				WHERE id=$1`, wikiID, wikiRevisionID, nextGeneration); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(ctx, `UPDATE personal_wikis
				SET current_revision_id=NULL,
				    published_generation=$2,
				    published_at=NULL,
				    updated_at=clock_timestamp()
				WHERE id=$1`, wikiID, nextGeneration); err != nil {
				return err
			}
		}
	}

	if len(changedDocumentIDs) > 0 {
		if err := RecomputeWikiAllActorAccess(ctx, tx, tenantID, wikiID, ownerActorID); err != nil {
			return err
		}
		if err := AppendBindingUpdatedEvents(ctx, tx, tenantID, ownerActorID,
			stableCreateID("document_wiki_binding_set_", batchID), changedDocumentIDs); err != nil {
			return err
		}
	}

	return tx.Commit(ctx)
}

func createWikiPageDocumentWithOwnerKind(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, wikiID, batchID, actorID, actorKind, pageKey string,
	object wikiPageObject,
) (string, error) {
	documentID := stableCreateID("document_", batchID, pageKey)
	versionID := stableCreateID("document_version_wiki_page_", documentID, "1", object.SHA256)
	if _, err := tx.Exec(ctx, `INSERT INTO documents(
		id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,
		creator_actor_kind,status
	) VALUES($1,$2,$3,'markdown',$4,$5,$4,$5,'active')`,
		documentID, tenantID, wikiPageTitle(pageKey), actorID, actorKind); err != nil {
		return "", err
	}
	if err := insertWikiPageVersion(ctx, tx, tenantID, documentID, versionID, 1,
		pageKey, actorID, object); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `UPDATE documents SET current_version_id=$2
		WHERE id=$1 AND tenant_id=$3 AND current_version_id IS NULL`,
		documentID, versionID, tenantID); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO document_context_bindings(
		id,tenant_id,document_id,binding_kind,wiki_id,status,role
	) VALUES($1,$2,$3,'wiki_page',$4,'active','viewer')`,
		stableCreateID("document_binding_wiki_", batchID, pageKey), tenantID, documentID, wikiID); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO document_wiki_pages(
		wiki_id,tenant_id,page_key,document_id
	) VALUES($1,$2,$3,$4)`, wikiID, tenantID, pageKey, documentID); err != nil {
		return "", err
	}
	return documentID, appendLifecycleEvent(ctx, tx, tenantID, documentID, actorID,
		versionID, "document_version", "document.created")
}
