package wrappedlingerx

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestPostgresReaderErrorClassification(t *testing.T) {
	t.Parallel()

	if !isUndefinedTableOrColumn(&pgconn.PgError{Code: "42P01"}) {
		t.Fatal("expected undefined_table (42P01) to be treated as optional schema absence")
	}
	if !isUndefinedTableOrColumn(&pgconn.PgError{Code: "42703"}) {
		t.Fatal("expected undefined_column (42703) to be treated as optional schema absence")
	}
	for _, err := range []error{
		&pgconn.PgError{Code: "42601"}, // syntax_error
		&pgconn.PgError{Code: "42501"}, // insufficient_privilege
		&pgconn.PgError{Code: "57014"}, // query_canceled
		context.Canceled,
		errors.New("connection refused"),
	} {
		if isUndefinedTableOrColumn(err) {
			t.Fatalf("expected non-optional DB error %v NOT to be swallowed as undefined table/column", err)
		}
	}
}
