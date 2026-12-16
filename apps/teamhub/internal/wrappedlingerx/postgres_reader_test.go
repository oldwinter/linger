package wrappedlingerx

import (
	"context"
	"errors"
	"strings"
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

func TestPostgresReaderPredicatesAndChannelNames(t *testing.T) {
	t.Parallel()

	pred := visibleAgentPredicate("reg", "$2")
	for _, needle := range []string{
		"reg.status = 'active'",
		"reg.agent_type = 'anotherme'",
		"reg.represented_human_actor_id = $2",
		"reg.visibility_scope = 'workspace'",
		"reg.created_by_actor_id = $2",
		"reg.user_artifact_owner_actor_id = $2",
	} {
		if !strings.Contains(pred, needle) {
			t.Fatalf("visibleAgentPredicate missing %q: %s", needle, pred)
		}
	}

	authorPred := visibleMessageAuthorPredicate("a", "reg", "$2")
	for _, needle := range []string{
		"a.kind IS DISTINCT FROM 'agent'",
		"reg.actor_id IS NOT NULL",
		"reg.status = 'active'",
	} {
		if !strings.Contains(authorPred, needle) {
			t.Fatalf("visibleMessageAuthorPredicate missing %q: %s", needle, authorPred)
		}
	}

	if got := channelDisplayName("wechat"); got != "WeChat" {
		t.Fatalf("channelDisplayName(wechat) = %q, want WeChat", got)
	}
	if got := channelDisplayName("feishu"); got != "Feishu" {
		t.Fatalf("channelDisplayName(feishu) = %q, want Feishu", got)
	}
	if got := channelDisplayName(""); got != "Channel" {
		t.Fatalf("channelDisplayName('') = %q, want Channel", got)
	}
}
