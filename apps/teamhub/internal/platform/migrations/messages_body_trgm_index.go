package migrations

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	messagesBodyTrgmMigrationVersion      = 1058
	messagesBodyTrgmExtensionName         = "pg_trgm"
	messagesBodyTrgmIndexSchema           = "public"
	messagesBodyTrgmIndexName             = "messages_conversation_body_trgm_idx"
	messagesBodyTrgmIndexQualified        = "public.messages_conversation_body_trgm_idx"
	messagesBodyTrgmAdvisoryLockKey       = "teamhub_messages_body_trgm_index"
	messagesBodyTrgmAdvisoryUnlockTimeout = 5 * time.Second
)

type messagesBodyTrgmIndexCatalog struct {
	exists            bool
	relkind           string
	onMessages        bool
	indisvalid        bool
	indisunique       bool
	amname            string
	indnatts          int16
	indnkeyatts       int16
	indkeyLen         int
	indkeyFirst       int16
	indclassLen       int
	indclassFirst     uint32
	indcollationLen   int
	indcollationFirst uint32
	indexExpr         string
	indexPred         string
}

type trgmIndexAction int

const (
	trgmIndexActionCreate trgmIndexAction = iota
	trgmIndexActionKeep
	trgmIndexActionRebuild
)

func reconcileMessagesBodyTrgmIndex(ctx context.Context, db *sql.DB) error {
	var messagesExists bool
	if err := db.QueryRowContext(
		ctx,
		`SELECT to_regclass('public.messages') IS NOT NULL`,
	).Scan(&messagesExists); err != nil {
		return fmt.Errorf("check public.messages table: %w", err)
	}
	if !messagesExists {
		return nil
	}

	// Resolve Goose's unqualified version table through the active search_path
	// so custom search_path schemas match the table Goose reads and writes.
	var verSchema, verTable string
	err := db.QueryRowContext(
		ctx,
		`SELECT n.nspname, c.relname
		 FROM pg_class c
		 JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE c.oid = to_regclass('goose_db_version')`,
	).Scan(&verSchema, &verTable)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("resolve goose_db_version relation: %w", err)
	}

	versionTable := pgx.Identifier{verSchema, verTable}.Sanitize()
	versionQuery := "SELECT EXISTS (" +
		"SELECT 1 FROM " + versionTable +
		" WHERE version_id = $1 AND is_applied = true" +
		" AND id = (SELECT max(id) FROM " + versionTable + " WHERE version_id = $1)" +
		")"

	var applied bool
	if err := db.QueryRowContext(ctx, versionQuery, messagesBodyTrgmMigrationVersion).Scan(&applied); err != nil {
		return fmt.Errorf("check migration %d status in %s: %w", messagesBodyTrgmMigrationVersion, versionTable, err)
	}
	if !applied {
		return nil
	}

	return EnsureMessagesBodyTrgmIndex(ctx, db)
}

// EnsureMessagesBodyTrgmIndex is the re-entrant, non-blocking reconciler for
// public.messages_conversation_body_trgm_idx (oldwinter/linger#2720).
//
// It executes strictly outside any transaction block under a dedicated session
// advisory lock so concurrent callers serialize safely while reads and writes
// on public.messages remain unblocked:
//   - When pg_trgm is absent from pg_available_extensions (for example on an
//     older bundled PostgreSQL runtime), it returns nil so installs and
//     upgrades never fail; search queries still return exact results.
//   - When pg_trgm is available, it enables the extension without swallowing
//     unrelated errors, verifies any existing relation structurally against
//     PostgreSQL catalog metadata (refusing to drop a relation not indexing
//     public.messages), drops invalid (indisvalid = false) or drifted indexes
//     on public.messages via DROP INDEX CONCURRENTLY, creates the partial GIN
//     index via CREATE INDEX CONCURRENTLY, and re-verifies structurally.
//   - If releasing the session advisory lock fails, it propagates the error
//     and evicts the physical connection from the pool so a still-locked
//     session is never reused.
func EnsureMessagesBodyTrgmIndex(ctx context.Context, db *sql.DB) (err error) {
	return ensureMessagesBodyTrgmIndexForExtension(ctx, db, messagesBodyTrgmExtensionName)
}

func ensureMessagesBodyTrgmIndexForExtension(ctx context.Context, db *sql.DB, extensionName string) (err error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("acquire connection for trgm index reconciliation: %w", err)
	}
	locked := false
	defer func() {
		evict := false
		if locked {
			unlockCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), messagesBodyTrgmAdvisoryUnlockTimeout)
			defer cancel()
			var unlocked bool
			unlockErr := conn.QueryRowContext(
				unlockCtx,
				"SELECT pg_advisory_unlock(hashtext($1))",
				messagesBodyTrgmAdvisoryLockKey,
			).Scan(&unlocked)
			if unlockErr != nil {
				evict = true
				err = errors.Join(err, fmt.Errorf("release trgm index advisory lock: %w", unlockErr))
			} else if !unlocked {
				evict = true
				err = errors.Join(err, errors.New("release trgm index advisory lock: lock was not held on session"))
			}
		}
		if evict {
			// Returning driver.ErrBadConn from conn.Raw tells database/sql to
			// discard and close the physical session so a still-locked
			// connection is never returned to the pool.
			_ = conn.Raw(func(_ any) error { return driver.ErrBadConn })
		}
		if closeErr := conn.Close(); closeErr != nil && !evict {
			err = errors.Join(err, fmt.Errorf("close trgm index reconciliation connection: %w", closeErr))
		}
	}()

	if _, err = conn.ExecContext(ctx, "SELECT pg_advisory_lock(hashtext($1))", messagesBodyTrgmAdvisoryLockKey); err != nil {
		return fmt.Errorf("acquire trgm index advisory lock: %w", err)
	}
	locked = true

	var available bool
	if err = conn.QueryRowContext(
		ctx,
		"SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = $1)",
		extensionName,
	).Scan(&available); err != nil {
		return fmt.Errorf("check %s extension availability: %w", extensionName, err)
	}
	if !available {
		return nil
	}

	if _, err = conn.ExecContext(ctx, "CREATE EXTENSION IF NOT EXISTS "+pgx.Identifier{extensionName}.Sanitize()); err != nil {
		return fmt.Errorf("create %s extension: %w", extensionName, err)
	}

	var extSchema string
	if err = conn.QueryRowContext(
		ctx,
		`SELECT n.nspname
		 FROM pg_extension e
		 JOIN pg_namespace n ON n.oid = e.extnamespace
		 WHERE e.extname = $1`,
		extensionName,
	).Scan(&extSchema); err != nil {
		return fmt.Errorf("resolve %s extension schema: %w", extensionName, err)
	}

	cat, expectedOpclassOID, expectedBodyCollationOID, err := inspectMessagesBodyTrgmIndex(ctx, conn, extSchema)
	if err != nil {
		return err
	}
	action, err := evaluateMessagesBodyTrgmIndexCatalog(cat, expectedOpclassOID, expectedBodyCollationOID)
	if err != nil {
		return err
	}
	if action == trgmIndexActionKeep {
		return nil
	}
	if action == trgmIndexActionRebuild {
		if _, err = conn.ExecContext(ctx, "DROP INDEX CONCURRENTLY IF EXISTS "+messagesBodyTrgmIndexQualified); err != nil {
			return fmt.Errorf("drop stale or invalid %s: %w", messagesBodyTrgmIndexQualified, err)
		}
	}

	opClass := pgx.Identifier{extSchema, "gin_trgm_ops"}.Sanitize()
	//nolint:gosec // G202: opClass comes from pg_namespace and is identifier-quoted via pgx.Identifier.Sanitize.
	createSQL := "CREATE INDEX CONCURRENTLY IF NOT EXISTS " +
		pgx.Identifier{messagesBodyTrgmIndexName}.Sanitize() +
		" ON public.messages USING gin (lower(body) " + opClass + ")" +
		" WHERE message_kind = 'conversation'::text AND card_context_message_id IS NULL"
	if _, err = conn.ExecContext(ctx, createSQL); err != nil {
		return fmt.Errorf("create %s concurrently: %w", messagesBodyTrgmIndexQualified, err)
	}

	cat, expectedOpclassOID, expectedBodyCollationOID, err = inspectMessagesBodyTrgmIndex(ctx, conn, extSchema)
	if err != nil {
		return err
	}
	action, err = evaluateMessagesBodyTrgmIndexCatalog(cat, expectedOpclassOID, expectedBodyCollationOID)
	if err != nil {
		return err
	}
	if action != trgmIndexActionKeep {
		return fmt.Errorf(
			"%s failed post-build validation (exists=%v valid=%v am=%q collation=%d/%d expr=%q pred=%q)",
			messagesBodyTrgmIndexQualified, cat.exists, cat.indisvalid, cat.amname,
			cat.indcollationFirst, expectedBodyCollationOID, cat.indexExpr, cat.indexPred,
		)
	}
	return nil
}

func inspectMessagesBodyTrgmIndex(ctx context.Context, conn *sql.Conn, extSchema string) (cat messagesBodyTrgmIndexCatalog, expectedOpclassOID, expectedBodyCollationOID uint32, err error) {
	tx, err := conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return messagesBodyTrgmIndexCatalog{}, 0, 0, fmt.Errorf("begin read-only catalog inspection: %w", err)
	}
	defer func() {
		_ = tx.Rollback()
	}()

	// Force canonical unquoted expression deparsing locally for this read-only
	// transaction so quote_all_identifiers=on never causes false drift rebuilds.
	if _, err = tx.ExecContext(ctx, "SET LOCAL quote_all_identifiers = off"); err != nil {
		return messagesBodyTrgmIndexCatalog{}, 0, 0, fmt.Errorf("disable quote_all_identifiers for catalog inspection: %w", err)
	}

	if err = tx.QueryRowContext(
		ctx,
		`SELECT opc.oid
		 FROM pg_opclass opc
		 JOIN pg_namespace n ON n.oid = opc.opcnamespace
		 JOIN pg_am am ON am.oid = opc.opcmethod
		 WHERE n.nspname = $1
		   AND opc.opcname = 'gin_trgm_ops'
		   AND am.amname = 'gin'`,
		extSchema,
	).Scan(&expectedOpclassOID); err != nil {
		return messagesBodyTrgmIndexCatalog{}, 0, 0, fmt.Errorf("resolve %s.gin_trgm_ops opclass oid: %w", extSchema, err)
	}

	if err = tx.QueryRowContext(
		ctx,
		`SELECT a.attcollation
		 FROM pg_attribute a
		 WHERE a.attrelid = to_regclass('public.messages')
		   AND a.attname = 'body'
		   AND NOT a.attisdropped`,
	).Scan(&expectedBodyCollationOID); err != nil {
		return messagesBodyTrgmIndexCatalog{}, 0, 0, fmt.Errorf("resolve public.messages.body collation oid: %w", err)
	}

	rowErr := tx.QueryRowContext(
		ctx,
		`SELECT c.relkind::text,
		        COALESCE(i.indrelid = to_regclass('public.messages'), false),
		        COALESCE(i.indisvalid, false),
		        COALESCE(i.indisunique, false),
		        COALESCE(am.amname, ''),
		        COALESCE(i.indnatts, 0),
		        COALESCE(i.indnkeyatts, 0),
		        COALESCE(array_length(i.indkey::int2[], 1), 0),
		        COALESCE(i.indkey[0], -1),
		        COALESCE(array_length(i.indclass::oid[], 1), 0),
		        COALESCE(i.indclass[0], 0::oid),
		        COALESCE(array_length(i.indcollation::oid[], 1), 0),
		        COALESCE(i.indcollation[0], 0::oid),
		        COALESCE(pg_get_expr(i.indexprs, i.indrelid), ''),
		        COALESCE(pg_get_expr(i.indpred, i.indrelid), '')
		 FROM pg_class c
		 JOIN pg_namespace n ON n.oid = c.relnamespace
		 LEFT JOIN pg_index i ON i.indexrelid = c.oid
		 LEFT JOIN pg_am am ON am.oid = c.relam
		 WHERE n.nspname = $1
		   AND c.relname = $2`,
		messagesBodyTrgmIndexSchema,
		messagesBodyTrgmIndexName,
	).Scan(
		&cat.relkind,
		&cat.onMessages,
		&cat.indisvalid,
		&cat.indisunique,
		&cat.amname,
		&cat.indnatts,
		&cat.indnkeyatts,
		&cat.indkeyLen,
		&cat.indkeyFirst,
		&cat.indclassLen,
		&cat.indclassFirst,
		&cat.indcollationLen,
		&cat.indcollationFirst,
		&cat.indexExpr,
		&cat.indexPred,
	)
	if rowErr != nil && !errors.Is(rowErr, sql.ErrNoRows) {
		return messagesBodyTrgmIndexCatalog{}, 0, 0, fmt.Errorf("inspect %s catalog state: %w", messagesBodyTrgmIndexQualified, rowErr)
	}
	cat.exists = !errors.Is(rowErr, sql.ErrNoRows)

	if err = tx.Commit(); err != nil {
		return messagesBodyTrgmIndexCatalog{}, 0, 0, fmt.Errorf("commit read-only catalog inspection: %w", err)
	}
	return cat, expectedOpclassOID, expectedBodyCollationOID, nil
}

func evaluateMessagesBodyTrgmIndexCatalog(cat messagesBodyTrgmIndexCatalog, expectedOpclassOID, expectedBodyCollationOID uint32) (trgmIndexAction, error) {
	if !cat.exists {
		return trgmIndexActionCreate, nil
	}
	if cat.relkind != "i" || !cat.onMessages {
		return trgmIndexActionKeep, fmt.Errorf(
			"relation %s exists with relkind=%q on_messages=%v; refusing to drop unrelated object",
			messagesBodyTrgmIndexQualified, cat.relkind, cat.onMessages,
		)
	}
	if isCanonicalMessagesBodyTrgmIndex(cat, expectedOpclassOID, expectedBodyCollationOID) {
		return trgmIndexActionKeep, nil
	}
	return trgmIndexActionRebuild, nil
}

func isCanonicalMessagesBodyTrgmIndex(cat messagesBodyTrgmIndexCatalog, expectedOpclassOID, expectedBodyCollationOID uint32) bool {
	if !cat.exists || cat.relkind != "i" || !cat.onMessages {
		return false
	}
	if !cat.indisvalid || cat.indisunique || cat.amname != "gin" {
		return false
	}
	if cat.indnatts != 1 || cat.indnkeyatts != 1 {
		return false
	}
	if cat.indkeyLen != 1 || cat.indkeyFirst != 0 {
		return false
	}
	if cat.indclassLen != 1 || expectedOpclassOID == 0 || cat.indclassFirst != expectedOpclassOID {
		return false
	}
	if cat.indcollationLen != 1 || expectedBodyCollationOID == 0 || cat.indcollationFirst != expectedBodyCollationOID {
		return false
	}
	if strings.TrimSpace(cat.indexExpr) != "lower(body)" {
		return false
	}
	pred := strings.TrimSpace(cat.indexPred)
	return pred == "((message_kind = 'conversation'::text) AND (card_context_message_id IS NULL))" ||
		pred == "((card_context_message_id IS NULL) AND (message_kind = 'conversation'::text))"
}
