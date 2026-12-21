package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"reflect"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"gopkg.in/yaml.v3"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

const (
	maxWikiLintUpdatesPerRequest = 100
	maxWikiLintWarningsPerPage   = 2
	maxWikiLintPageBytes         = 16 << 20
)

var allowedWikiLintWarningKeys = map[string]struct{}{
	"id":          {},
	"claim":       {},
	"concern":     {},
	"source_ref":  {},
	"source_line": {},
	"severity":    {},
	"checked_by":  {},
}

// WikiLintPageUpdate requests persisting a lint_warnings-only frontmatter update
// for one published Personal Wiki page.
type WikiLintPageUpdate struct {
	PageKey                   string
	ExpectedDocumentVersionID string
	ExpectedSHA256            string
	Markdown                  []byte
}

// ApplyWikiLintWarningsInput carries optimistic-concurrency lint_warnings updates
// against one published Personal Wiki revision.
type ApplyWikiLintWarningsInput struct {
	WikiRevisionID string
	Updates        []WikiLintPageUpdate
}

// ApplyWikiLintWarningsResult reports which pages were updated vs skipped.
type ApplyWikiLintWarningsResult struct {
	WikiRevisionID string
	UpdatedPages   []string
	SkippedPages   []string
}

type preparedWikiLintUpdate struct {
	update  WikiLintPageUpdate
	object  wikiPageObject
	changed bool
}

// ApplyPersonalWikiLintWarnings validates and persists lint_warnings-only
// Markdown updates back to the Human's published Personal Wiki documents so
// Web UI and subsequent refreshes read the persisted warnings directly from
// TeamHub rather than an ephemeral local mirror.
func (s *Service) ApplyPersonalWikiLintWarnings(
	ctx context.Context,
	actorID string,
	input ApplyWikiLintWarningsInput,
) (ApplyWikiLintWarningsResult, error) {
	if s == nil || s.pool == nil || s.objects == nil {
		return ApplyWikiLintWarningsResult{}, ErrInvalidInput
	}
	normalized, err := normalizeWikiLintUpdates(actorID, input)
	if err != nil {
		return ApplyWikiLintWarningsResult{}, err
	}
	prepared, _, err := s.prepareWikiLintObjects(ctx, actorID, normalized)
	if err != nil {
		return ApplyWikiLintWarningsResult{}, err
	}
	var result ApplyWikiLintWarningsResult
	err = retryWikiTransaction(ctx, func() error {
		var txErr error
		result, txErr = s.commitWikiLintWarningsOnce(ctx, actorID, normalized.WikiRevisionID, prepared)
		return txErr
	})
	return result, err
}

func normalizeWikiLintUpdates(
	actorID string,
	input ApplyWikiLintWarningsInput,
) (ApplyWikiLintWarningsInput, error) {
	if strings.TrimSpace(actorID) == "" || strings.TrimSpace(input.WikiRevisionID) == "" ||
		len(input.Updates) == 0 || len(input.Updates) > maxWikiLintUpdatesPerRequest {
		return ApplyWikiLintWarningsInput{}, ErrInvalidInput
	}
	sorted := append([]WikiLintPageUpdate(nil), input.Updates...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].PageKey < sorted[j].PageKey })
	prevKey := ""
	for i := range sorted {
		u := sorted[i]
		if !validWikiPageKey(u.PageKey) || u.PageKey == prevKey ||
			strings.TrimSpace(u.ExpectedDocumentVersionID) == "" ||
			!isLowerHexSHA256(u.ExpectedSHA256) ||
			len(u.Markdown) == 0 || len(u.Markdown) > maxWikiLintPageBytes ||
			!utf8.Valid(u.Markdown) || bytes.IndexByte(u.Markdown, 0) >= 0 {
			return ApplyWikiLintWarningsInput{}, ErrInvalidInput
		}
		prevKey = u.PageKey
	}
	return ApplyWikiLintWarningsInput{
		WikiRevisionID: strings.TrimSpace(input.WikiRevisionID),
		Updates:        sorted,
	}, nil
}

func isLowerHexSHA256(value string) bool {
	if len(value) != 64 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func (s *Service) prepareWikiLintObjects(
	ctx context.Context,
	actorID string,
	input ApplyWikiLintWarningsInput,
) ([]preparedWikiLintUpdate, string, error) {
	readOnlyTx := pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	}
	tx, err := s.pool.BeginTx(ctx, readOnlyTx)
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	revision, wikiID, tenantID, err := loadCurrentWikiPages(ctx, tx, actorID)
	if err != nil {
		return nil, "", err
	}
	if revision.ID != input.WikiRevisionID {
		return nil, "", ErrVersionConflict
	}
	var staging bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM document_wiki_refreshes WHERE wiki_id=$1 AND status='staging'
	)`, wikiID).Scan(&staging); err != nil {
		return nil, "", err
	}
	if staging {
		return nil, "", ErrVersionConflict
	}
	_ = tx.Rollback(ctx)

	pagesByKey := make(map[string]WikiDocumentPage, len(revision.Pages))
	for _, page := range revision.Pages {
		pagesByKey[page.PageKey] = page
	}

	prepared := make([]preparedWikiLintUpdate, 0, len(input.Updates))
	for _, upd := range input.Updates {
		page, ok := pagesByKey[upd.PageKey]
		if !ok || page.DocumentVersionID != upd.ExpectedDocumentVersionID || page.SHA256 != upd.ExpectedSHA256 {
			prepared = append(prepared, preparedWikiLintUpdate{update: upd, changed: false})
			continue
		}
		digest := sha256.Sum256(upd.Markdown)
		newSHA := hex.EncodeToString(digest[:])
		if newSHA == page.SHA256 {
			prepared = append(prepared, preparedWikiLintUpdate{update: upd, changed: false})
			continue
		}
		existingBytes, err := s.readWikiObjectBytes(ctx, page.objectKey)
		if err != nil {
			return nil, "", err
		}
		if err := validateLintOnlyMarkdownChange(existingBytes, upd.Markdown); err != nil {
			return nil, "", err
		}
		objectKey := stableCreateID("object_", "wiki_page", tenantID, newSHA)
		prepared = append(prepared, preparedWikiLintUpdate{
			update:  upd,
			object:  wikiPageObject{Key: objectKey, SHA256: newSHA, SizeBytes: int64(len(upd.Markdown))},
			changed: true,
		})
	}
	return prepared, tenantID, nil
}

func (s *Service) readWikiObjectBytes(ctx context.Context, objectKey string) ([]byte, error) {
	reader, err := s.objects.Open(ctx, objectKey)
	if err != nil {
		return nil, errors.Join(ErrObjectStoreUnavailable, err)
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, maxWikiLintPageBytes+1))
	if err != nil {
		return nil, errors.Join(ErrObjectStoreUnavailable, err)
	}
	if len(data) > maxWikiLintPageBytes {
		return nil, ErrInvalidInput
	}
	return data, nil
}

func (s *Service) commitWikiLintWarningsOnce(
	ctx context.Context,
	actorID, wikiRevisionID string,
	prepared []preparedWikiLintUpdate,
) (ApplyWikiLintWarningsResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return ApplyWikiLintWarningsResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var wikiID, tenantID, currentRev string
	if err := tx.QueryRow(ctx, `SELECT wiki.id,wiki.tenant_id,coalesce(wiki.current_revision_id,'')
		FROM actors actor
		JOIN personal_wikis wiki
		  ON wiki.owner_actor_id = actor.id
		 AND wiki.tenant_id = actor.tenant_id
		 AND wiki.deleted_at IS NULL
		WHERE actor.id=$1 AND actor.kind='human'
		FOR UPDATE OF wiki`, actorID).Scan(&wikiID, &tenantID, &currentRev); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ApplyWikiLintWarningsResult{}, ErrNotFound
		}
		return ApplyWikiLintWarningsResult{}, err
	}
	if currentRev == "" {
		return ApplyWikiLintWarningsResult{}, ErrNotFound
	}
	if currentRev != wikiRevisionID {
		return ApplyWikiLintWarningsResult{}, ErrVersionConflict
	}
	var staging bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM document_wiki_refreshes WHERE wiki_id=$1 AND status='staging'
	)`, wikiID).Scan(&staging); err != nil {
		return ApplyWikiLintWarningsResult{}, err
	}
	if staging {
		return ApplyWikiLintWarningsResult{}, ErrVersionConflict
	}

	creatorActorID := actorID
	var activeAgentID string
	if err := tx.QueryRow(ctx, `SELECT actor_id FROM agent_registrations
		WHERE tenant_id=$1 AND represented_human_actor_id=$2 AND agent_type='anotherme' AND status='active'
		ORDER BY created_at ASC, actor_id ASC LIMIT 1`, tenantID, actorID).Scan(&activeAgentID); err == nil && activeAgentID != "" {
		creatorActorID = activeAgentID
	} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return ApplyWikiLintWarningsResult{}, err
	}

	heads, err := loadWikiPageHeads(ctx, tx, tenantID, wikiID)
	if err != nil {
		return ApplyWikiLintWarningsResult{}, err
	}

	objectWrites := make([]artifactObjectWrite, 0, len(prepared))
	for _, item := range prepared {
		head, mapped := heads[item.update.PageKey]
		if !item.changed || !mapped || head.BindingStatus != "active" ||
			head.VersionID != item.update.ExpectedDocumentVersionID ||
			head.SHA256 != item.update.ExpectedSHA256 ||
			item.object.SHA256 == head.SHA256 {
			continue
		}
		objectWrites = append(objectWrites, artifactObjectWrite{
			Key:      item.object.Key,
			Contents: item.update.Markdown,
			Digest:   sha256.Sum256(item.update.Markdown),
		})
	}
	if _, err := ensureArtifactObjectsUnderLock(ctx, tx, s.objects, objectWrites); err != nil {
		return ApplyWikiLintWarningsResult{}, err
	}

	batchID := idgen.New("wiki_lint")
	updatedPages := make([]string, 0, len(prepared))
	skippedPages := make([]string, 0)
	for _, item := range prepared {
		head, mapped := heads[item.update.PageKey]
		if !item.changed || !mapped || head.BindingStatus != "active" ||
			head.VersionID != item.update.ExpectedDocumentVersionID ||
			head.SHA256 != item.update.ExpectedSHA256 ||
			item.object.SHA256 == head.SHA256 {
			skippedPages = append(skippedPages, item.update.PageKey)
			continue
		}
		if err := writeWikiPageVersion(ctx, tx, tenantID, batchID, creatorActorID, item.update.PageKey, head, item.object); err != nil {
			return ApplyWikiLintWarningsResult{}, err
		}
		updatedPages = append(updatedPages, item.update.PageKey)
	}

	if len(updatedPages) > 0 {
		if _, err := tx.Exec(ctx, `UPDATE personal_wikis
			SET published_generation=published_generation+1,updated_at=clock_timestamp()
			WHERE id=$1 AND tenant_id=$2`, wikiID, tenantID); err != nil {
			return ApplyWikiLintWarningsResult{}, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return ApplyWikiLintWarningsResult{}, err
	}
	return ApplyWikiLintWarningsResult{
		WikiRevisionID: wikiRevisionID,
		UpdatedPages:   updatedPages,
		SkippedPages:   skippedPages,
	}, nil
}

// validateLintOnlyMarkdownChange enforces the server-side single-key allowlist:
// candidate Markdown must preserve the body byte-for-byte, keep every
// non-lint_warnings frontmatter key unchanged (including publish flags), and
// contain at most 2 well-formed lint_warnings items.
func validateLintOnlyMarkdownChange(existing, candidate []byte) error {
	beforeRaw, beforeBody, beforeHasFM := splitMarkdownFrontmatter(existing)
	afterRaw, afterBody, afterHasFM := splitMarkdownFrontmatter(candidate)
	if !afterHasFM {
		return ErrInvalidInput
	}
	if !bytes.Equal(beforeBody, afterBody) {
		return ErrInvalidInput
	}
	beforeFields := map[string]any{}
	if beforeHasFM {
		if err := yaml.Unmarshal(beforeRaw, &beforeFields); err != nil {
			return ErrInvalidInput
		}
	}
	var afterFields map[string]any
	if err := yaml.Unmarshal(afterRaw, &afterFields); err != nil || afterFields == nil {
		return ErrInvalidInput
	}
	if rawWarnings, hasWarnings := afterFields["lint_warnings"]; hasWarnings {
		if err := validateLintWarningsValue(rawWarnings); err != nil {
			return err
		}
	}
	delete(beforeFields, "lint_warnings")
	delete(afterFields, "lint_warnings")
	if !reflect.DeepEqual(beforeFields, afterFields) {
		return ErrInvalidInput
	}
	return nil
}

func validateLintWarningsValue(raw any) error {
	items, ok := raw.([]any)
	if !ok || len(items) > maxWikiLintWarningsPerPage {
		return ErrInvalidInput
	}
	for _, entry := range items {
		obj, ok := entry.(map[string]any)
		if !ok {
			return ErrInvalidInput
		}
		for key := range obj {
			if _, allowed := allowedWikiLintWarningKeys[key]; !allowed {
				return ErrInvalidInput
			}
		}
		severity, _ := obj["severity"].(string)
		if severity != "high" && severity != "medium" {
			return ErrInvalidInput
		}
		for _, requiredKey := range []string{"claim", "concern", "source_ref", "checked_by"} {
			val, ok := obj[requiredKey].(string)
			if !ok || strings.TrimSpace(val) == "" {
				return ErrInvalidInput
			}
		}
	}
	return nil
}

func splitMarkdownFrontmatter(content []byte) (frontmatter []byte, body []byte, hasFrontmatter bool) {
	trimmed := bytes.TrimPrefix(content, []byte("\xef\xbb\xbf"))
	var opener []byte
	switch {
	case bytes.HasPrefix(trimmed, []byte("---\n")):
		opener = []byte("---\n")
	case bytes.HasPrefix(trimmed, []byte("---\r\n")):
		opener = []byte("---\r\n")
	default:
		return nil, trimmed, false
	}
	rest := trimmed[len(opener):]
	offset := 0
	for offset < len(rest) {
		lineEnd := bytes.IndexByte(rest[offset:], '\n')
		var line []byte
		nextOffset := len(rest)
		if lineEnd >= 0 {
			line = rest[offset : offset+lineEnd]
			nextOffset = offset + lineEnd + 1
		} else {
			line = rest[offset:]
		}
		lineNoCR := bytes.TrimSuffix(line, []byte("\r"))
		if bytes.Equal(lineNoCR, []byte("---")) {
			return rest[:offset], rest[nextOffset:], true
		}
		offset = nextOffset
	}
	return nil, trimmed, false
}
