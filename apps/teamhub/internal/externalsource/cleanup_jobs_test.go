package externalsource

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river/rivertype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type stubRemoteWebhookCleaner struct {
	ghHooks  []composio.GitHubRepoWebhook
	linHooks []composio.LinearWebhook
}

func (s stubRemoteWebhookCleaner) ListGitHubRepoWebhooks(context.Context, string, string, string) ([]composio.GitHubRepoWebhook, error) {
	return s.ghHooks, nil
}

func (s stubRemoteWebhookCleaner) DeleteGitHubRepoWebhook(context.Context, string, string, string, string) error {
	return nil
}

func (s stubRemoteWebhookCleaner) ListLinearWebhooks(context.Context, string) ([]composio.LinearWebhook, error) {
	return s.linHooks, nil
}

func (s stubRemoteWebhookCleaner) DeleteLinearWebhook(context.Context, string, string) error {
	return nil
}

func newCleanupListTestClient(t *testing.T, server *httptest.Server, toolkit string) *composio.Client {
	t.Helper()
	client, err := composio.New(composio.Config{
		BaseURL:        server.URL,
		APIKey:         "synthetic",
		EnvironmentKey: "test",
		HTTPClient:     server.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	client.SetConnectionAuthority(func(context.Context, string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{
			UserID:       client.UserIDForAccount("acct_cleanup_unit"),
			ToolkitSlug:  toolkit,
			AuthConfigID: "ac_" + toolkit,
		}, nil
	})
	return client
}

func TestCleanupListParsingFailClosedOnMalformedResponses(t *testing.T) {
	t.Parallel()

	ghCleanupRow := store.ManagedOauthWebhookCleanup{
		ID:                   "mwhc_gh_1",
		UpstreamConnectionID: "ca_gh_1",
		Provider:             "github",
		TargetScope:          "acme/repo",
		RemoteWebhookID:      "960101",
	}
	ghProvRow := store.ManagedOauthWebhookProvision{
		ID:                   "mwhp_gh_1",
		UpstreamConnectionID: "ca_gh_1",
		WebhookEndpointID:    "wh_gh_1",
		Provider:             "github",
		TargetScope:          "acme/repo",
		CallbackUrl:          "https://hub.example.test/hooks/v1/wh_gh_1",
	}

	for _, tc := range []struct {
		name    string
		headers map[string]string
		data    any
		wantOK  bool
	}{
		{
			name:    "github short page bare trailing semicolon Link fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=2>;`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page missing rel Link fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=2>`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page double semicolon Link fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=2>;; rel="next"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page trailing comma Link fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=1>; rel="prev",`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page empty rel Link fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=2>; rel=""`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page duplicate rel=next Link fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=2>; rel="next", </repos/acme/repo/hooks?page=2>; rel="next"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page unclosed quote Link fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=2>; rel="next`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page missing semicolon before rel=next fails closed",
			headers: map[string]string{"Link": `<https://api.github.com/repos/acme/repo/hooks?per_page=100&page=2>; type="application/json" rel="next"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page future rel=last without rel=next fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=2>; rel="last"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page raw pipe in rel=prev target fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=1|>; rel="prev"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page cross-element first and last conflict fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=1>; rel="last"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page next exceeds last fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?page=3>; rel="next", </repos/acme/repo/hooks?page=2>; rel="last"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page skips page 2 via next=3 last=3 fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?per_page=100&page=3>; rel="next", </repos/acme/repo/hooks?per_page=100&page=3>; rel="last"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page mismatched per_page fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?per_page=50&page=2>; rel="next", </repos/acme/repo/hooks?per_page=50&page=2>; rel="last"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:    "github short page conflicting pagination param fails closed",
			headers: map[string]string{"Link": `</repos/acme/repo/hooks?per_page=100&page=2&after=cur_1>; rel="next"`},
			data:    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK:  false,
		},
		{
			name:   "github null page fails closed",
			data:   nil,
			wantOK: false,
		},
		{
			name:   "github invalid zero ID entry fails closed",
			data:   []map[string]any{{"id": 0, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK: false,
		},
		{
			name:   "github missing ID entry fails closed",
			data:   []map[string]any{{"active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
			wantOK: false,
		},
		{
			name:   "github explicit empty array confirms absence",
			data:   []any{},
			wantOK: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":  http.StatusOK,
					"headers": tc.headers,
					"data":    tc.data,
				})
			}))
			defer server.Close()
			client := newCleanupListTestClient(t, server, "github")

			absent := confirmRemoteWebhookAbsentByID(context.Background(), client, ghCleanupRow, "")
			if absent != tc.wantOK {
				t.Fatalf("confirmRemoteWebhookAbsentByID = %v, want %v", absent, tc.wantOK)
			}
			ids, err := findRemoteOrphanWebhooksByCallback(context.Background(), client, ghProvRow, "")
			if tc.wantOK {
				if err != nil || len(ids) != 0 {
					t.Fatalf("findRemoteOrphanWebhooksByCallback = (%v, %v), want ([], nil)", ids, err)
				}
			} else if !errors.Is(err, composio.ErrWebhookListTruncated) {
				t.Fatalf("findRemoteOrphanWebhooksByCallback err = %v, want ErrWebhookListTruncated", err)
			}
		})
	}

	linCleanupRow := store.ManagedOauthWebhookCleanup{
		ID:                   "mwhc_lin_1",
		UpstreamConnectionID: "ca_lin_1",
		Provider:             "linear",
		TargetScope:          "*",
		RemoteWebhookID:      "lin_960201",
	}
	linProvRow := store.ManagedOauthWebhookProvision{
		ID:                   "mwhp_lin_1",
		UpstreamConnectionID: "ca_lin_1",
		WebhookEndpointID:    "wh_lin_1",
		Provider:             "linear",
		TargetScope:          "*",
		CallbackUrl:          "https://hub.example.test/hooks/v1/wh_lin_1",
	}

	for _, tc := range []struct {
		name   string
		nodes  any
		wantOK bool
	}{
		{
			name:   "linear missing ID node fails closed",
			nodes:  []any{map[string]any{"label": "Other", "url": "https://other.example/hooks/1", "enabled": true}},
			wantOK: false,
		},
		{
			name:   "linear blank ID node fails closed",
			nodes:  []any{map[string]any{"id": "   ", "url": "https://other.example/hooks/1", "enabled": true}},
			wantOK: false,
		},
		{
			name:   "linear explicit empty nodes confirms absence",
			nodes:  []any{},
			wantOK: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"data": map[string]any{
							"webhooks": map[string]any{
								"nodes":    tc.nodes,
								"pageInfo": map[string]any{"hasNextPage": false, "endCursor": nil},
							},
						},
					},
				})
			}))
			defer server.Close()
			client := newCleanupListTestClient(t, server, "linear")

			absent := confirmRemoteWebhookAbsentByID(context.Background(), client, linCleanupRow, "")
			if absent != tc.wantOK {
				t.Fatalf("confirmRemoteWebhookAbsentByID = %v, want %v", absent, tc.wantOK)
			}
			ids, err := findRemoteOrphanWebhooksByCallback(context.Background(), client, linProvRow, "")
			if tc.wantOK {
				if err != nil || len(ids) != 0 {
					t.Fatalf("findRemoteOrphanWebhooksByCallback = (%v, %v), want ([], nil)", ids, err)
				}
			} else if !errors.Is(err, composio.ErrWebhookListTruncated) {
				t.Fatalf("findRemoteOrphanWebhooksByCallback err = %v, want ErrWebhookListTruncated", err)
			}
		})
	}

	t.Run("cleanup_jobs defense-in-depth rejects blank ID from custom cleaner", func(t *testing.T) {
		t.Parallel()
		stub := stubRemoteWebhookCleaner{
			ghHooks:  []composio.GitHubRepoWebhook{{ID: "  ", ConfigURL: "https://other.example/1"}},
			linHooks: []composio.LinearWebhook{{ID: "", URL: "https://other.example/2"}},
		}
		if confirmRemoteWebhookAbsentByID(context.Background(), stub, ghCleanupRow, "") {
			t.Fatal("github blank ID entry must not confirm absence")
		}
		if _, err := findRemoteOrphanWebhooksByCallback(context.Background(), stub, ghProvRow, ""); !errors.Is(err, composio.ErrWebhookListTruncated) {
			t.Fatalf("github blank ID err = %v, want ErrWebhookListTruncated", err)
		}
		if confirmRemoteWebhookAbsentByID(context.Background(), stub, linCleanupRow, "") {
			t.Fatal("linear blank ID entry must not confirm absence")
		}
		if _, err := findRemoteOrphanWebhooksByCallback(context.Background(), stub, linProvRow, ""); !errors.Is(err, composio.ErrWebhookListTruncated) {
			t.Fatalf("linear blank ID err = %v, want ErrWebhookListTruncated", err)
		}
	})
}

type fakeCleanupPGColumn struct {
	name    string
	typeOID uint32
}

type fakeCleanupPGState struct {
	mu                 sync.Mutex
	cleanupAttempts    int32
	cleanupCompleted   bool
	recordAttemptCalls int
	lastRecordedSQL    string
	markCompletedCalls int
}

func startFakeCleanupPGPool(t *testing.T, state *fakeCleanupPGState) *pgxpool.Pool {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen fake pg: %v", err)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				defer func() { _ = c.Close() }()
				serveFakeCleanupPGConn(c, state)
			}(conn)
		}
	}()

	cfg, err := pgxpool.ParseConfig("postgres://test@127.0.0.1:" + strconv.Itoa(ln.Addr().(*net.TCPAddr).Port) + "/test?sslmode=disable")
	if err != nil {
		_ = ln.Close()
		wg.Wait()
		t.Fatalf("pgxpool.ParseConfig: %v", err)
	}
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	cfg.MaxConns = 2
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		_ = ln.Close()
		wg.Wait()
		t.Fatalf("pgxpool.NewWithConfig: %v", err)
	}
	t.Cleanup(func() {
		pool.Close()
		_ = ln.Close()
		wg.Wait()
	})
	return pool
}

func serveFakeCleanupPGConn(conn net.Conn, state *fakeCleanupPGState) {
	// Handle optional SSLRequest followed by startup message.
	for {
		var lenBuf [4]byte
		if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
			return
		}
		msgLen := int(binary.BigEndian.Uint32(lenBuf[:]))
		if msgLen < 8 || msgLen > 1<<20 {
			return
		}
		body := make([]byte, msgLen-4)
		if _, err := io.ReadFull(conn, body); err != nil {
			return
		}
		if binary.BigEndian.Uint32(body[:4]) == 80877103 {
			if _, err := conn.Write([]byte{'N'}); err != nil {
				return
			}
			continue
		}
		break
	}

	var resp bytes.Buffer
	writePGMsg(&resp, 'R', []byte{0, 0, 0, 0})
	writePGMsg(&resp, 'S', []byte("standard_conforming_strings\x00on\x00"))
	writePGMsg(&resp, 'S', []byte("client_encoding\x00UTF8\x00"))
	writePGMsg(&resp, 'Z', []byte{'I'})
	if _, err := conn.Write(resp.Bytes()); err != nil {
		return
	}

	for {
		var hdr [5]byte
		if _, err := io.ReadFull(conn, hdr[:]); err != nil {
			return
		}
		msgType := hdr[0]
		msgLen := int(binary.BigEndian.Uint32(hdr[1:]))
		if msgLen < 4 || msgLen > 1<<20 {
			return
		}
		payload := make([]byte, msgLen-4)
		if _, err := io.ReadFull(conn, payload); err != nil {
			return
		}
		if msgType == 'X' {
			return
		}
		if msgType != 'Q' {
			continue
		}
		sqlText := strings.TrimRight(string(payload), "\x00")
		out := handleFakeCleanupPGQuery(sqlText, state)
		if _, err := conn.Write(out); err != nil {
			return
		}
	}
}

func handleFakeCleanupPGQuery(sqlText string, state *fakeCleanupPGState) []byte {
	const (
		oidBool        uint32 = 16
		oidInt4        uint32 = 23
		oidText        uint32 = 25
		oidTimestamptz uint32 = 1184
	)
	var out bytes.Buffer
	switch {
	case strings.Contains(sqlText, "FROM external_connections"):
		writePGRowDesc(&out, []fakeCleanupPGColumn{
			{name: "account_id", typeOID: oidText},
			{name: "provider", typeOID: oidText},
		})
		writePGCommandComplete(&out, "SELECT 0")
	case strings.Contains(sqlText, "HasInflightManagedOAuthWebhookProvision"):
		writePGRowDesc(&out, []fakeCleanupPGColumn{{name: "exists", typeOID: oidBool}})
		f := "f"
		writePGDataRow(&out, []*string{&f})
		writePGCommandComplete(&out, "SELECT 1")
	case strings.Contains(sqlText, "ListUnreconciledManagedOAuthWebhookProvisionsByUpstream"):
		writePGRowDesc(&out, []fakeCleanupPGColumn{
			{name: "id", typeOID: oidText},
			{name: "tenant_id", typeOID: oidText},
			{name: "owner_actor_id", typeOID: oidText},
			{name: "external_connection_id", typeOID: oidText},
			{name: "connection_revision", typeOID: oidInt4},
			{name: "upstream_connection_id", typeOID: oidText},
			{name: "webhook_endpoint_id", typeOID: oidText},
			{name: "provider", typeOID: oidText},
			{name: "target_scope", typeOID: oidText},
			{name: "callback_url", typeOID: oidText},
			{name: "status", typeOID: oidText},
			{name: "created_at", typeOID: oidTimestamptz},
			{name: "expires_at", typeOID: oidTimestamptz},
			{name: "updated_at", typeOID: oidTimestamptz},
		})
		writePGCommandComplete(&out, "SELECT 0")
	case strings.Contains(sqlText, "ListPendingManagedOAuthWebhookCleanupsByConnection"):
		writePGRowDesc(&out, []fakeCleanupPGColumn{
			{name: "id", typeOID: oidText},
			{name: "tenant_id", typeOID: oidText},
			{name: "owner_actor_id", typeOID: oidText},
			{name: "external_connection_id", typeOID: oidText},
			{name: "upstream_connection_id", typeOID: oidText},
			{name: "provider", typeOID: oidText},
			{name: "target_scope", typeOID: oidText},
			{name: "remote_webhook_id", typeOID: oidText},
			{name: "status", typeOID: oidText},
			{name: "attempts", typeOID: oidInt4},
			{name: "last_error_code", typeOID: oidText},
			{name: "created_at", typeOID: oidTimestamptz},
			{name: "updated_at", typeOID: oidTimestamptz},
		})
		state.mu.Lock()
		completed := state.cleanupCompleted
		attemptsStr := strconv.FormatInt(int64(state.cleanupAttempts), 10)
		state.mu.Unlock()
		if completed {
			writePGCommandComplete(&out, "SELECT 0")
		} else {
			id := "mwhc_gh_r7"
			tenant := "tenant_acme"
			actor := "actor_alice"
			upstream := "ca_gh_r7"
			provider := "github"
			scope := "acme/repo"
			remoteID := "960101"
			status := "pending"
			errCode := ""
			ts := "2026-12-16 00:00:00+00"
			writePGDataRow(&out, []*string{
				&id, &tenant, &actor, nil, &upstream, &provider, &scope, &remoteID,
				&status, &attemptsStr, &errCode, &ts, &ts,
			})
			writePGCommandComplete(&out, "SELECT 1")
		}
	case strings.Contains(sqlText, "RecordManagedOAuthWebhookCleanupAttempt"):
		state.mu.Lock()
		state.recordAttemptCalls++
		state.cleanupAttempts++
		state.lastRecordedSQL = sqlText
		state.mu.Unlock()
		writePGCommandComplete(&out, "UPDATE 1")
	case strings.Contains(sqlText, "MarkManagedOAuthWebhookCleanupCompleted"):
		state.mu.Lock()
		state.markCompletedCalls++
		state.cleanupCompleted = true
		state.mu.Unlock()
		writePGCommandComplete(&out, "UPDATE 1")
	default:
		writePGCommandComplete(&out, "OK")
	}
	writePGMsg(&out, 'Z', []byte{'I'})
	return out.Bytes()
}

func writePGMsg(buf *bytes.Buffer, msgType byte, body []byte) {
	buf.WriteByte(msgType)
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(body)+4))
	buf.Write(lenBuf[:])
	buf.Write(body)
}

func writePGRowDesc(buf *bytes.Buffer, cols []fakeCleanupPGColumn) {
	var body bytes.Buffer
	var u16 [2]byte
	var u32 [4]byte
	binary.BigEndian.PutUint16(u16[:], uint16(len(cols)))
	body.Write(u16[:])
	for _, col := range cols {
		body.WriteString(col.name)
		body.WriteByte(0)
		body.Write([]byte{0, 0, 0, 0}) // table OID
		body.Write([]byte{0, 0})       // attr num
		binary.BigEndian.PutUint32(u32[:], col.typeOID)
		body.Write(u32[:])
		body.Write([]byte{0xff, 0xff})             // type size (-1)
		body.Write([]byte{0xff, 0xff, 0xff, 0xff}) // type mod (-1)
		body.Write([]byte{0, 0})                   // text format
	}
	writePGMsg(buf, 'T', body.Bytes())
}

func writePGDataRow(buf *bytes.Buffer, vals []*string) {
	var body bytes.Buffer
	var u16 [2]byte
	var u32 [4]byte
	binary.BigEndian.PutUint16(u16[:], uint16(len(vals)))
	body.Write(u16[:])
	for _, v := range vals {
		if v == nil {
			body.Write([]byte{0xff, 0xff, 0xff, 0xff})
			continue
		}
		binary.BigEndian.PutUint32(u32[:], uint32(len(*v)))
		body.Write(u32[:])
		body.WriteString(*v)
	}
	writePGMsg(buf, 'D', body.Bytes())
}

func writePGCommandComplete(buf *bytes.Buffer, tag string) {
	writePGMsg(buf, 'C', append([]byte(tag), 0))
}

func TestRunCleanupJobBlocksRevokeOnShortPageBareSemicolonLinkAfterDelete403AndExhaustion(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name            string
		deleteStatus    int
		initialAttempts int32
		wantErrCode     string
	}{
		{
			name:            "delete 403 permission denied",
			deleteStatus:    http.StatusForbidden,
			initialAttempts: 0,
			wantErrCode:     "provider_permission_denied",
		},
		{
			name:            "delete 503 retry exhausted",
			deleteStatus:    http.StatusServiceUnavailable,
			initialAttempts: maxDisconnectRemoteWebhookCleanupAttempts - 1,
			wantErrCode:     "remote_delete_exhausted",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var (
				deleteCalls atomic.Int32
				listCalls   atomic.Int32
				revokeCalls atomic.Int32
				listMu      sync.Mutex
				listMode    = "bare_semicolon_short_page"
			)

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/connected_accounts/") {
					revokeCalls.Add(1)
					_, _ = w.Write([]byte(`{"status":"deleted"}`))
					return
				}
				if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
					var req struct {
						Endpoint string `json:"endpoint"`
						Method   string `json:"method"`
					}
					_ = json.NewDecoder(r.Body).Decode(&req)
					if strings.EqualFold(req.Method, http.MethodDelete) && strings.Contains(req.Endpoint, "/hooks/") {
						deleteCalls.Add(1)
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status": tc.deleteStatus,
							"data":   map[string]any{"message": http.StatusText(tc.deleteStatus)},
						})
						return
					}
					if strings.EqualFold(req.Method, http.MethodGet) && strings.Contains(req.Endpoint, "/hooks?") {
						listCalls.Add(1)
						listMu.Lock()
						mode := listMode
						listMu.Unlock()
						if mode == "bare_semicolon_short_page" {
							_ = json.NewEncoder(w).Encode(map[string]any{
								"status":  http.StatusOK,
								"headers": map[string]string{"Link": `</repos/acme/repo/hooks?page=2>;`},
								"data": []map[string]any{{
									"id":     969999,
									"active": true,
									"config": map[string]any{"url": "https://other.example/hooks/1"},
								}},
							})
							return
						}
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status": http.StatusOK,
							"data":   []any{},
						})
						return
					}
				}
				w.WriteHeader(http.StatusNotFound)
			}))
			defer server.Close()

			pgState := &fakeCleanupPGState{cleanupAttempts: tc.initialAttempts}
			pool := startFakeCleanupPGPool(t, pgState)
			client := newCleanupListTestClient(t, server, "github")

			svc := New(pool, client)
			svc.managed = &managedCatalog{client: client}

			// 1. Direct list verification: short page with bare semicolon Link must return ErrWebhookListTruncated.
			if hooks, err := client.ListGitHubRepoWebhooks(context.Background(), "ca_gh_r7", "acme", "repo"); !errors.Is(err, composio.ErrWebhookListTruncated) || hooks != nil {
				t.Fatalf("ListGitHubRepoWebhooks = (%+v, %v), want (nil, ErrWebhookListTruncated)", hooks, err)
			}

			// 2. Full runCleanupJob: DELETE 403 or exhausted retry hits confirmRemoteWebhookAbsentByID,
			// which fails closed on ErrWebhookListTruncated, snoozes the job, and MUST NOT call adapter.Revoke.
			err := svc.runCleanupJob(context.Background(), CleanupArgs{
				ConnectionID: "extconn_r7",
				UpstreamID:   "ca_gh_r7",
				Provider:     "github",
			})
			var snooze *rivertype.JobSnoozeError
			if !errors.As(err, &snooze) {
				t.Fatalf("runCleanupJob err = %v, want JobSnoozeError", err)
			}
			if got := deleteCalls.Load(); got != 1 {
				t.Fatalf("deleteCalls = %d, want 1", got)
			}
			if got := listCalls.Load(); got != 2 {
				t.Fatalf("listCalls = %d, want 2 (1 direct + 1 from confirmRemoteWebhookAbsentByID)", got)
			}
			if got := revokeCalls.Load(); got != 0 {
				t.Fatalf("adapter.Revoke called %d time(s) despite truncated short-page Link header", got)
			}
			pgState.mu.Lock()
			recCalls := pgState.recordAttemptCalls
			compCalls := pgState.markCompletedCalls
			lastSQL := pgState.lastRecordedSQL
			pgState.mu.Unlock()
			if recCalls != 1 || compCalls != 0 {
				t.Fatalf("pg state recordAttemptCalls=%d markCompletedCalls=%d, want 1 and 0", recCalls, compCalls)
			}
			if !strings.Contains(lastSQL, "'failed'") || !strings.Contains(lastSQL, "'"+tc.wantErrCode+"'") {
				t.Fatalf("recorded cleanup attempt SQL = %q, want status 'failed' and code %q", lastSQL, tc.wantErrCode)
			}

			// 3. Positive control: once remote listing returns an explicit complete empty list,
			// cleanup settles and adapter.Revoke proceeds exactly once.
			listMu.Lock()
			listMode = "complete_empty"
			listMu.Unlock()
			if err := svc.runCleanupJob(context.Background(), CleanupArgs{
				ConnectionID: "extconn_r7",
				UpstreamID:   "ca_gh_r7",
				Provider:     "github",
			}); err != nil {
				t.Fatalf("runCleanupJob after complete empty recovery: %v", err)
			}
			if got := revokeCalls.Load(); got != 1 {
				t.Fatalf("revokeCalls after complete empty recovery = %d, want 1", got)
			}
			pgState.mu.Lock()
			compCalls = pgState.markCompletedCalls
			pgState.mu.Unlock()
			if compCalls != 1 {
				t.Fatalf("markCompletedCalls after recovery = %d, want 1", compCalls)
			}
		})
	}
}

func TestRunCleanupJobBlocksRevokeOnFutureLastAndMalformedPrevLink(t *testing.T) {
	t.Parallel()

	for _, scenario := range []struct {
		name      string
		page1Link string
		page2Link string
	}{
		{
			name:      "page 1 future rel=last without rel=next",
			page1Link: `</repos/acme/repo/hooks?page=2>; rel="last"`,
		},
		{
			name:      "page 2 raw pipe in rel=prev target",
			page1Link: `</repos/acme/repo/hooks?per_page=100&page=2>; rel="next", </repos/acme/repo/hooks?per_page=100&page=2>; rel="last"`,
			page2Link: `</repos/acme/repo/hooks?page=1|>; rel="prev"`,
		},
		{
			name:      "page 2 cross-element contradictory prev and last",
			page1Link: `</repos/acme/repo/hooks?per_page=100&page=2>; rel="next", </repos/acme/repo/hooks?per_page=100&page=2>; rel="last"`,
			page2Link: `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="last"`,
		},
	} {
		for _, failureMode := range []struct {
			name            string
			deleteStatus    int
			initialAttempts int32
			wantErrCode     string
		}{
			{
				name:            "delete 403 permission denied",
				deleteStatus:    http.StatusForbidden,
				initialAttempts: 0,
				wantErrCode:     "provider_permission_denied",
			},
			{
				name:            "delete 503 retry exhausted",
				deleteStatus:    http.StatusServiceUnavailable,
				initialAttempts: maxDisconnectRemoteWebhookCleanupAttempts - 1,
				wantErrCode:     "remote_delete_exhausted",
			},
		} {
			t.Run(scenario.name+"/"+failureMode.name, func(t *testing.T) {
				t.Parallel()
				var (
					revokeCalls atomic.Int32
					listMu      sync.Mutex
					recovered   bool
				)

				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					if r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/connected_accounts/") {
						revokeCalls.Add(1)
						_, _ = w.Write([]byte(`{"status":"deleted"}`))
						return
					}
					if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
						var req struct {
							Endpoint string `json:"endpoint"`
							Method   string `json:"method"`
						}
						_ = json.NewDecoder(r.Body).Decode(&req)
						if strings.EqualFold(req.Method, http.MethodDelete) && strings.Contains(req.Endpoint, "/hooks/") {
							_ = json.NewEncoder(w).Encode(map[string]any{
								"status": failureMode.deleteStatus,
								"data":   map[string]any{"message": http.StatusText(failureMode.deleteStatus)},
							})
							return
						}
						if strings.EqualFold(req.Method, http.MethodGet) && strings.Contains(req.Endpoint, "/hooks?") {
							parsed, _ := url.Parse(req.Endpoint)
							page, _ := strconv.Atoi(parsed.Query().Get("page"))
							listMu.Lock()
							isRecovered := recovered
							listMu.Unlock()
							if isRecovered {
								if page == 1 {
									_ = json.NewEncoder(w).Encode(map[string]any{
										"status":  http.StatusOK,
										"headers": map[string]string{"Link": `</repos/acme/repo/hooks?per_page=100&page=2>; rel="next", </repos/acme/repo/hooks?per_page=100&page=2>; rel="last"`},
										"data":    []map[string]any{{"id": 969998, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
									})
									return
								}
								_ = json.NewEncoder(w).Encode(map[string]any{
									"status":  http.StatusOK,
									"headers": map[string]string{"Link": `</repos/acme/repo/hooks?page=1>; rel="prev", </repos/acme/repo/hooks?page=1>; rel="first", </repos/acme/repo/hooks?page=2>; rel="last"`},
									"data":    []map[string]any{{"id": 969999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/2"}}},
								})
								return
							}
							link := scenario.page1Link
							if page >= 2 {
								link = scenario.page2Link
							}
							_ = json.NewEncoder(w).Encode(map[string]any{
								"status":  http.StatusOK,
								"headers": map[string]string{"Link": link},
								"data": []map[string]any{{
									"id":     int64(969990 + page),
									"active": true,
									"config": map[string]any{"url": "https://other.example/hooks/other"},
								}},
							})
							return
						}
					}
					w.WriteHeader(http.StatusNotFound)
				}))
				defer server.Close()

				pgState := &fakeCleanupPGState{cleanupAttempts: failureMode.initialAttempts}
				pool := startFakeCleanupPGPool(t, pgState)
				client := newCleanupListTestClient(t, server, "github")

				svc := New(pool, client)
				svc.managed = &managedCatalog{client: client}

				if hooks, err := client.ListGitHubRepoWebhooks(context.Background(), "ca_gh_r7", "acme", "repo"); !errors.Is(err, composio.ErrWebhookListTruncated) || hooks != nil {
					t.Fatalf("ListGitHubRepoWebhooks = (%+v, %v), want (nil, ErrWebhookListTruncated)", hooks, err)
				}

				err := svc.runCleanupJob(context.Background(), CleanupArgs{
					ConnectionID: "extconn_r8",
					UpstreamID:   "ca_gh_r7",
					Provider:     "github",
				})
				var snooze *rivertype.JobSnoozeError
				if !errors.As(err, &snooze) {
					t.Fatalf("runCleanupJob err = %v, want JobSnoozeError", err)
				}
				if got := revokeCalls.Load(); got != 0 {
					t.Fatalf("adapter.Revoke called %d time(s) despite truncated/inconsistent Link header", got)
				}
				pgState.mu.Lock()
				lastSQL := pgState.lastRecordedSQL
				compCalls := pgState.markCompletedCalls
				pgState.mu.Unlock()
				if compCalls != 0 {
					t.Fatalf("markCompletedCalls = %d, want 0", compCalls)
				}
				if !strings.Contains(lastSQL, "'failed'") || !strings.Contains(lastSQL, "'"+failureMode.wantErrCode+"'") {
					t.Fatalf("recorded cleanup attempt SQL = %q, want status 'failed' and code %q", lastSQL, failureMode.wantErrCode)
				}

				// Positive control: a valid 2-page traversal with consistent last-page links
				// confirms absence of remote webhook 960101 and allows adapter.Revoke once.
				listMu.Lock()
				recovered = true
				listMu.Unlock()
				if err := svc.runCleanupJob(context.Background(), CleanupArgs{
					ConnectionID: "extconn_r8",
					UpstreamID:   "ca_gh_r7",
					Provider:     "github",
				}); err != nil {
					t.Fatalf("runCleanupJob after valid 2-page recovery: %v", err)
				}
				if got := revokeCalls.Load(); got != 1 {
					t.Fatalf("revokeCalls after valid 2-page recovery = %d, want 1", got)
				}
			})
		}
	}
}

func TestRunCleanupJobBlocksRevokeOnSkippedOrTruncatedGitHubPages(t *testing.T) {
	t.Parallel()

	for _, scenario := range []struct {
		name      string
		page1Link string
		page2Link string
	}{
		{
			name:      "page 1 skips page 2 via next=3 last=3",
			page1Link: `</repos/acme/repo/hooks?per_page=100&page=3>; rel="next", </repos/acme/repo/hooks?per_page=100&page=3>; rel="last"`,
		},
		{
			name:      "page 1 advertises last=3 then page 2 stops early with prev=1",
			page1Link: `</repos/acme/repo/hooks?per_page=100&page=2>; rel="next", </repos/acme/repo/hooks?per_page=100&page=3>; rel="last"`,
			page2Link: `</repos/acme/repo/hooks?per_page=100&page=1>; rel="prev"`,
		},
		{
			name:      "page 1 advertises last=3 then page 2 shrinks last to 2",
			page1Link: `</repos/acme/repo/hooks?per_page=100&page=2>; rel="next", </repos/acme/repo/hooks?per_page=100&page=3>; rel="last"`,
			page2Link: `</repos/acme/repo/hooks?per_page=100&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=100&page=2>; rel="last"`,
		},
	} {
		for _, failureMode := range []struct {
			name            string
			deleteStatus    int
			initialAttempts int32
			wantErrCode     string
		}{
			{
				name:            "delete 403 permission denied",
				deleteStatus:    http.StatusForbidden,
				initialAttempts: 0,
				wantErrCode:     "provider_permission_denied",
			},
			{
				name:            "delete 503 retry exhausted",
				deleteStatus:    http.StatusServiceUnavailable,
				initialAttempts: maxDisconnectRemoteWebhookCleanupAttempts - 1,
				wantErrCode:     "remote_delete_exhausted",
			},
		} {
			t.Run(scenario.name+"/"+failureMode.name, func(t *testing.T) {
				t.Parallel()
				var (
					revokeCalls atomic.Int32
					listMu      sync.Mutex
					recovered   bool
				)

				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					if r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/connected_accounts/") {
						revokeCalls.Add(1)
						_, _ = w.Write([]byte(`{"status":"deleted"}`))
						return
					}
					if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
						var req struct {
							Endpoint string `json:"endpoint"`
							Method   string `json:"method"`
						}
						_ = json.NewDecoder(r.Body).Decode(&req)
						if strings.EqualFold(req.Method, http.MethodDelete) && strings.Contains(req.Endpoint, "/hooks/") {
							_ = json.NewEncoder(w).Encode(map[string]any{
								"status": failureMode.deleteStatus,
								"data":   map[string]any{"message": http.StatusText(failureMode.deleteStatus)},
							})
							return
						}
						if strings.EqualFold(req.Method, http.MethodGet) && strings.Contains(req.Endpoint, "/hooks?") {
							parsed, _ := url.Parse(req.Endpoint)
							page, _ := strconv.Atoi(parsed.Query().Get("page"))
							listMu.Lock()
							isRecovered := recovered
							listMu.Unlock()
							if isRecovered {
								var link string
								switch page {
								case 1:
									link = `</repos/acme/repo/hooks?per_page=100&page=2>; rel="next", </repos/acme/repo/hooks?per_page=100&page=3>; rel="last"`
								case 2:
									link = `</repos/acme/repo/hooks?per_page=100&page=1>; rel="prev", </repos/acme/repo/hooks?per_page=100&page=3>; rel="next", </repos/acme/repo/hooks?per_page=100&page=3>; rel="last"`
								default:
									link = `</repos/acme/repo/hooks?per_page=100&page=2>; rel="prev", </repos/acme/repo/hooks?per_page=100&page=1>; rel="first"`
								}
								_ = json.NewEncoder(w).Encode(map[string]any{
									"status":  http.StatusOK,
									"headers": map[string]string{"Link": link},
									"data": []map[string]any{{
										"id":     int64(969980 + page),
										"active": true,
										"config": map[string]any{"url": "https://other.example/hooks/other"},
									}},
								})
								return
							}
							link := scenario.page1Link
							if page >= 2 {
								link = scenario.page2Link
							}
							_ = json.NewEncoder(w).Encode(map[string]any{
								"status":  http.StatusOK,
								"headers": map[string]string{"Link": link},
								"data": []map[string]any{{
									"id":     int64(969990 + page),
									"active": true,
									"config": map[string]any{"url": "https://other.example/hooks/other"},
								}},
							})
							return
						}
					}
					w.WriteHeader(http.StatusNotFound)
				}))
				defer server.Close()

				pgState := &fakeCleanupPGState{cleanupAttempts: failureMode.initialAttempts}
				pool := startFakeCleanupPGPool(t, pgState)
				client := newCleanupListTestClient(t, server, "github")

				svc := New(pool, client)
				svc.managed = &managedCatalog{client: client}

				if hooks, err := client.ListGitHubRepoWebhooks(context.Background(), "ca_gh_r7", "acme", "repo"); !errors.Is(err, composio.ErrWebhookListTruncated) || hooks != nil {
					t.Fatalf("ListGitHubRepoWebhooks = (%+v, %v), want (nil, ErrWebhookListTruncated)", hooks, err)
				}

				err := svc.runCleanupJob(context.Background(), CleanupArgs{
					ConnectionID: "extconn_r9",
					UpstreamID:   "ca_gh_r7",
					Provider:     "github",
				})
				var snooze *rivertype.JobSnoozeError
				if !errors.As(err, &snooze) {
					t.Fatalf("runCleanupJob err = %v, want JobSnoozeError", err)
				}
				if got := revokeCalls.Load(); got != 0 {
					t.Fatalf("adapter.Revoke called %d time(s) despite skipped/truncated pagination", got)
				}
				pgState.mu.Lock()
				lastSQL := pgState.lastRecordedSQL
				compCalls := pgState.markCompletedCalls
				pgState.mu.Unlock()
				if compCalls != 0 {
					t.Fatalf("markCompletedCalls = %d, want 0", compCalls)
				}
				if !strings.Contains(lastSQL, "'failed'") || !strings.Contains(lastSQL, "'"+failureMode.wantErrCode+"'") {
					t.Fatalf("recorded cleanup attempt SQL = %q, want status 'failed' and code %q", lastSQL, failureMode.wantErrCode)
				}

				// Positive control: a complete 3-page traversal confirms absence of
				// remote webhook 960101 and allows adapter.Revoke exactly once.
				listMu.Lock()
				recovered = true
				listMu.Unlock()
				if err := svc.runCleanupJob(context.Background(), CleanupArgs{
					ConnectionID: "extconn_r9",
					UpstreamID:   "ca_gh_r7",
					Provider:     "github",
				}); err != nil {
					t.Fatalf("runCleanupJob after valid 3-page recovery: %v", err)
				}
				if got := revokeCalls.Load(); got != 1 {
					t.Fatalf("revokeCalls after valid 3-page recovery = %d, want 1", got)
				}
				pgState.mu.Lock()
				compCalls = pgState.markCompletedCalls
				pgState.mu.Unlock()
				if compCalls != 1 {
					t.Fatalf("markCompletedCalls after valid 3-page recovery = %d, want 1", compCalls)
				}
			})
		}
	}
}
