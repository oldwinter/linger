package webhook

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestWebhookDedupeLookupMatchesStoredKeyPostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	now := time.Now().UTC()
	suffix := fmt.Sprintf("%016x", now.UnixNano())
	tenant, owner := "tenant_"+suffix, "owner_"+suffix
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x')", owner)
	exec("INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES ($1,$2,'human','Owner',$1)", owner, tenant)
	for i, adapter := range []Adapter{AdapterStripe, AdapterPagerDuty} {
		ep := Endpoint{ID: fmt.Sprintf("wh_%s%02d", suffix, i), TenantID: tenant, OwnerActorID: owner, Adapter: adapter}
		exec(`INSERT INTO webhook_endpoints(id,tenant_id,owner_actor_id,name,adapter,secret_ciphertext,created_by_actor_id)
            VALUES($1,$2,$3,$4,$4,'fixture',$3)`, ep.ID, tenant, owner, string(adapter))
		for j, id := range []string{"event\x00id", strings.Repeat("a", 311) + "1", strings.Repeat("a", 311) + "2"} {
			doc := map[string]any{"id": id, "event": map[string]any{"id": id}}
			body, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			delivery := fmt.Sprintf("whd_%s%08d%08d", suffix, i, j)
			parsed, err := buildEvent(ep, nil, body, doc, nil, delivery)
			if err != nil {
				t.Fatal(err)
			}
			assertDup := func(want bool) {
				t.Helper()
				found, err := queries.HasRecentWebhookDeliveryByDedupeKey(ctx, store.HasRecentWebhookDeliveryByDedupeKeyParams{WebhookID: ep.ID, DedupeKey: parsed.DedupeKey, Since: pgtype.Timestamptz{Time: now.Add(-DedupeWindow), Valid: true}})
				if err != nil || found != want {
					t.Fatalf("%s replay = %v, want %v: %v", adapter, found, want, err)
				}
			}
			assertDup(false)
			if err := (&Service{}).recordDelivery(ctx, queries, ep, delivery, parsed.EventType, parsed.SubjectKey, parsed.DedupeKey, "accepted", 202, nil, nil, "", now); err != nil {
				t.Fatal(err)
			}
			assertDup(true)
		}
	}
}
