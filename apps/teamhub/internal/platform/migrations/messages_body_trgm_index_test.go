package migrations

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestEvaluateMessagesBodyTrgmIndexCatalog(t *testing.T) {
	t.Parallel()

	const (
		opclassOID       uint32 = 24784
		bodyCollationOID uint32 = 100
	)
	canonical := messagesBodyTrgmIndexCatalog{
		exists:            true,
		relkind:           "i",
		onMessages:        true,
		indisvalid:        true,
		indisunique:       false,
		amname:            "gin",
		indnatts:          1,
		indnkeyatts:       1,
		indkeyLen:         1,
		indkeyFirst:       0,
		indclassLen:       1,
		indclassFirst:     opclassOID,
		indcollationLen:   1,
		indcollationFirst: bodyCollationOID,
		indexExpr:         "lower(body)",
		indexPred:         "((message_kind = 'conversation'::text) AND (card_context_message_id IS NULL))",
	}

	cases := []struct {
		name       string
		mutate     func(c *messagesBodyTrgmIndexCatalog)
		wantAction trgmIndexAction
		wantErr    bool
	}{
		{
			name:       "missing index creates",
			mutate:     func(c *messagesBodyTrgmIndexCatalog) { c.exists = false },
			wantAction: trgmIndexActionCreate,
		},
		{
			name:       "canonical index kept",
			mutate:     func(_ *messagesBodyTrgmIndexCatalog) {},
			wantAction: trgmIndexActionKeep,
		},
		{
			name: "alternate predicate clause order kept",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indexPred = "((card_context_message_id IS NULL) AND (message_kind = 'conversation'::text))"
			},
			wantAction: trgmIndexActionKeep,
		},
		{
			name: "invalid index triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indisvalid = false
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "narrower predicate with extra tenant_id triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indexPred = "((message_kind = 'conversation'::text) AND (card_context_message_id IS NULL) AND (tenant_id = 'ten_1'::text))"
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "wider predicate missing card_context_message_id triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indexPred = "(message_kind = 'conversation'::text)"
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "wrong expression without lower triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indexExpr = "body"
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "wrong access method btree triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.amname = "btree"
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "wrong opclass oid triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indclassFirst = opclassOID + 1
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "mismatched index collation triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indcollationFirst = 950 // "C" collation != default 100
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "missing index collation vector triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indcollationLen = 0
				c.indcollationFirst = 0
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "unique index triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indisunique = true
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "multi-column index triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indnatts = 2
				c.indnkeyatts = 2
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "plain column indkey triggers rebuild",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.indkeyFirst = 5
			},
			wantAction: trgmIndexActionRebuild,
		},
		{
			name: "unrelated table index refused without drop",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.onMessages = false
			},
			wantErr: true,
		},
		{
			name: "non-index relation refused without drop",
			mutate: func(c *messagesBodyTrgmIndexCatalog) {
				c.relkind = "r"
				c.onMessages = false
			},
			wantErr: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cat := canonical
			tc.mutate(&cat)
			got, err := evaluateMessagesBodyTrgmIndexCatalog(cat, opclassOID, bodyCollationOID)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got action=%v nil err", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.wantAction {
				t.Fatalf("action=%v, want %v", got, tc.wantAction)
			}
		})
	}
}

type trgmStubConfig struct {
	available   bool
	unlockBool  bool
	unlockErr   error
	catalogRows [][]driver.Value

	mu          sync.Mutex
	executedSQL []string
	nextConnID  atomic.Int64
	closedConns atomic.Int64
}

func (s *trgmStubConfig) recordSQL(q string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.executedSQL = append(s.executedSQL, q)
}

func (s *trgmStubConfig) sqlLog() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, len(s.executedSQL))
	copy(out, s.executedSQL)
	return out
}

type trgmStubConnector struct {
	cfg *trgmStubConfig
}

func (c *trgmStubConnector) Connect(_ context.Context) (driver.Conn, error) {
	id := c.cfg.nextConnID.Add(1)
	return &trgmStubConn{cfg: c.cfg, id: id}, nil
}

func (c *trgmStubConnector) Driver() driver.Driver { return trgmStubDriver{} }

type trgmStubDriver struct{}

func (trgmStubDriver) Open(_ string) (driver.Conn, error) {
	return nil, errors.New("not used directly")
}

type trgmStubConn struct {
	cfg    *trgmStubConfig
	id     int64
	closed atomic.Bool
}

func (c *trgmStubConn) Prepare(_ string) (driver.Stmt, error) { return nil, errors.New("unused") }
func (c *trgmStubConn) Begin() (driver.Tx, error)             { return trgmStubTx{}, nil }
func (c *trgmStubConn) BeginTx(_ context.Context, _ driver.TxOptions) (driver.Tx, error) {
	return trgmStubTx{}, nil
}
func (c *trgmStubConn) Close() error {
	if c.closed.CompareAndSwap(false, true) {
		c.cfg.closedConns.Add(1)
	}
	return nil
}

func (c *trgmStubConn) ExecContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Result, error) {
	c.cfg.recordSQL(query)
	return driver.RowsAffected(0), nil
}

func (c *trgmStubConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	c.cfg.recordSQL(query)
	switch {
	case strings.Contains(query, "pg_advisory_unlock"):
		if c.cfg.unlockErr != nil {
			return nil, c.cfg.unlockErr
		}
		return &trgmStubRows{cols: []string{"unlocked"}, rows: [][]driver.Value{{c.cfg.unlockBool}}}, nil
	case strings.Contains(query, "pg_available_extensions"):
		return &trgmStubRows{cols: []string{"exists"}, rows: [][]driver.Value{{c.cfg.available}}}, nil
	case strings.Contains(query, "pg_extension"):
		return &trgmStubRows{cols: []string{"nspname"}, rows: [][]driver.Value{{"public"}}}, nil
	case strings.Contains(query, "pg_opclass"):
		return &trgmStubRows{cols: []string{"oid"}, rows: [][]driver.Value{{int64(24784)}}}, nil
	case strings.Contains(query, "pg_attribute"):
		return &trgmStubRows{cols: []string{"attcollation"}, rows: [][]driver.Value{{int64(100)}}}, nil
	case strings.Contains(query, "pg_class"):
		return &trgmStubRows{
			cols: []string{"relkind", "on_messages", "indisvalid", "indisunique", "amname", "indnatts", "indnkeyatts", "indkey_len", "indkey_first", "indclass_len", "indclass_first", "indcollation_len", "indcollation_first", "index_expr", "index_pred"},
			rows: c.cfg.catalogRows,
		}, nil
	default:
		return nil, errors.New("unexpected query in stub: " + query)
	}
}

type trgmStubTx struct{}

func (trgmStubTx) Commit() error   { return nil }
func (trgmStubTx) Rollback() error { return nil }

type trgmStubRows struct {
	cols []string
	rows [][]driver.Value
	idx  int
}

func (r *trgmStubRows) Columns() []string { return r.cols }
func (r *trgmStubRows) Close() error      { return nil }
func (r *trgmStubRows) Next(dest []driver.Value) error {
	if r.idx >= len(r.rows) {
		return io.EOF
	}
	copy(dest, r.rows[r.idx])
	r.idx++
	return nil
}

func TestEnsureMessagesBodyTrgmIndexUnavailableExtensionSkipsCleanly(t *testing.T) {
	t.Parallel()

	cfg := &trgmStubConfig{available: false, unlockBool: true}
	db := sql.OpenDB(&trgmStubConnector{cfg: cfg})
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	if err := EnsureMessagesBodyTrgmIndex(t.Context(), db); err != nil {
		t.Fatalf("expected nil when pg_trgm unavailable, got: %v", err)
	}
	if cfg.closedConns.Load() != 0 {
		t.Fatalf("healthy unlocked connection was unexpectedly evicted (closed=%d)", cfg.closedConns.Load())
	}
	for _, stmt := range cfg.sqlLog() {
		upper := strings.ToUpper(stmt)
		if strings.Contains(upper, "CREATE EXTENSION") || strings.Contains(upper, "CREATE INDEX") || strings.Contains(upper, "DROP INDEX") {
			t.Fatalf("unexpected DDL when pg_trgm unavailable: %s", stmt)
		}
	}
}

func TestEnsureMessagesBodyTrgmIndexUnlockFailurePropagatesAndEvictsConnection(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name       string
		unlockBool bool
		unlockErr  error
		wantSubstr string
	}{
		{
			name:       "unlock_returns_false",
			unlockBool: false,
			wantSubstr: "lock was not held",
		},
		{
			name:       "unlock_returns_error",
			unlockErr:  errors.New("simulated unlock failure"),
			wantSubstr: "simulated unlock failure",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cfg := &trgmStubConfig{
				available:  false,
				unlockBool: tc.unlockBool,
				unlockErr:  tc.unlockErr,
			}
			db := sql.OpenDB(&trgmStubConnector{cfg: cfg})
			t.Cleanup(func() { _ = db.Close() })
			db.SetMaxOpenConns(1)
			db.SetMaxIdleConns(1)

			err := EnsureMessagesBodyTrgmIndex(t.Context(), db)
			if err == nil || !strings.Contains(err.Error(), tc.wantSubstr) {
				t.Fatalf("err=%v, want substring %q", err, tc.wantSubstr)
			}
			if cfg.closedConns.Load() != 1 {
				t.Fatalf("expected failed-unlock physical connection to be evicted (closedConns=%d, want 1)", cfg.closedConns.Load())
			}

			// Verify the pool opens a brand-new physical connection instead of
			// reusing connection #1.
			nextConn, connErr := db.Conn(t.Context())
			if connErr != nil {
				t.Fatalf("acquire subsequent conn: %v", connErr)
			}
			defer nextConn.Close()
			var nextID int64
			if rawErr := nextConn.Raw(func(driverConn any) error {
				nextID = driverConn.(*trgmStubConn).id
				return nil
			}); rawErr != nil {
				t.Fatalf("inspect next conn id: %v", rawErr)
			}
			if nextID != 2 {
				t.Fatalf("next pooled connection id=%d, want 2 (fresh physical connection)", nextID)
			}
		})
	}
}

func TestEnsureMessagesBodyTrgmIndexStubRefusesUnrelatedTableDrop(t *testing.T) {
	t.Parallel()

	cfg := &trgmStubConfig{
		available:  true,
		unlockBool: true,
		catalogRows: [][]driver.Value{{
			"i", false, true, false, "gin", int64(1), int64(1), int64(1), int64(0), int64(1), int64(24784), int64(1), int64(100), "lower(body)", "",
		}},
	}
	db := sql.OpenDB(&trgmStubConnector{cfg: cfg})
	t.Cleanup(func() { _ = db.Close() })

	err := EnsureMessagesBodyTrgmIndex(t.Context(), db)
	if err == nil || !strings.Contains(err.Error(), "refusing to drop unrelated object") {
		t.Fatalf("err=%v, want unrelated-object refusal", err)
	}
	for _, stmt := range cfg.sqlLog() {
		if strings.Contains(strings.ToUpper(stmt), "DROP INDEX") {
			t.Fatalf("reconciler attempted DROP INDEX on unrelated relation: %s", stmt)
		}
	}
}
