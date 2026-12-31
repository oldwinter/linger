package integration_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSecurity3410WithdrawnAttachmentDownloadSearchSummaryHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	bob := seedPeerHuman(t, env)
	ctx := t.Context()

	runtime := agentruntimestate.New(env.pool)
	startRuntimeEpoch(t, runtime, "sec3410-http-epoch")

	roomID := createPrivateRoom(t, env, alice, "Sec 3410 Room", "sec3410-room")
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent: %d %s", code, body)
	}
	ensured, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: roomID}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatalf("EnsureContext: %v", err)
	}

	postAttachment := func(key, filename, content, text string, mentionAgent bool) attachmentMessageResponse {
		t.Helper()
		upload := uploadMessageAttachment(t, alice, env.server.URL, roomID, key+"-up", filename, []byte(content))
		segments := []map[string]any{{"type": "text", "content": text}}
		rawText := text
		if mentionAgent {
			rawText = "@official " + text
			segments = []map[string]any{
				{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
				{"type": "text", "content": " " + text},
			}
		}
		code, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
			"raw_message":           rawText,
			"segments":              segments,
			"attachment_upload_ids": []string{upload.ID},
		}, key)
		if code != http.StatusCreated {
			t.Fatalf("post %s: %d %s", key, code, raw)
		}
		var created attachmentMessageResponse
		decode(t, raw, &created)
		if len(created.Attachments) != 1 {
			t.Fatalf("post %s attachments=%+v", key, created.Attachments)
		}
		sha := unifiedDocumentDigest([]byte(content))
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO document_texts(document_id,tenant_id,status,markdown,markdown_sha256,search_text,longest_line_bytes,source_kind,source_id)
			VALUES($1,$2,'ready',$3,$4,$3,64,'file_version',$5)
			ON CONFLICT (document_id) DO UPDATE SET status='ready',markdown=EXCLUDED.markdown,search_text=EXCLUDED.search_text`,
			created.Attachments[0].DocumentID, acmeTenant, content, sha, created.Attachments[0].DocumentVersionID); err != nil {
			t.Fatalf("index document_texts %s: %v", key, err)
		}
		return created
	}

	benignBody := "BENIGN_HTTP_ATTACHMENT_3410_BODY"
	cancelBody := "WITHDRAWN_CANCEL_HTTP_3410_SECRET"
	directBody := "WITHDRAWN_DIRECT_HTTP_3410_SECRET"

	benignMsg := postAttachment("sec3410-benign", "benign-3410.txt", benignBody, "visible file", false)
	cancelMsg := postAttachment("sec3410-cancel", "cancel-3410.txt", cancelBody, "cancel queued", true)
	directMsg := postAttachment("sec3410-direct", "direct-3410.txt", directBody, "direct queued", true)

	// Withdraw cancelMsg through public HTTP endpoint.
	if code, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+cancelMsg.ID+"/cancel", nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(`"canceled"`)) {
		t.Fatalf("cancel cancelMsg: %d %s", code, raw)
	}
	// Withdraw directMsg directly via store.MarkQueuedInboxInputCanceled (simulating read-time-only path).
	queuedDirect := queuedRuntimeInbox(t, env.pool, ensured.Context.ContextKey, directMsg.ID)
	if changed, err := store.New(env.pool).MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: ensured.Context.ContextKey, InputID: queuedDirect.InputID,
	}); err != nil || changed != 1 {
		t.Fatalf("MarkQueuedInboxInputCanceled(directMsg): changed=%d err=%v", changed, err)
	}

	// Bob MUST receive 404 on version download (200/Range/ETag) and latest download, 0 search hits, and 0 withdrawn docs in storage summary.
	for _, tc := range []struct {
		name string
		msg  attachmentMessageResponse
		body string
	}{
		{"cancel_endpoint", cancelMsg, cancelBody},
		{"direct_mark_canceled", directMsg, directBody},
	} {
		att := tc.msg.Attachments[0]
		verURL := env.server.URL + "/v0/document-versions/" + att.DocumentVersionID + "/content"
		etag := `"` + unifiedDocumentDigest([]byte(tc.body)) + `"`
		for _, hdrs := range []map[string]string{
			nil,
			{"Range": "bytes=0-7", "If-Range": etag},
			{"If-None-Match": etag},
		} {
			if st, _, raw := artifactContentRequest(t, bob, verURL, http.MethodGet, hdrs); st != http.StatusNotFound {
				t.Fatalf("%s Bob GET version content(%v) status=%d want 404 body=%s", tc.name, hdrs, st, raw)
			}
		}
		if st, _, raw := env.request(bob, http.MethodGet, "/v0/documents/"+att.DocumentID+"/downloads", nil, ""); st != http.StatusNotFound {
			t.Fatalf("%s Bob GET latest download status=%d want 404 body=%s", tc.name, st, raw)
		}
		searchPath := "/v0/library/documents/search?tenant_id=" + url.QueryEscape(acmeTenant) + "&q=" + url.QueryEscape(tc.body)
		if st, _, raw := env.request(bob, http.MethodGet, searchPath, nil, ""); st != http.StatusOK || bytes.Contains(raw, []byte(att.DocumentID)) {
			t.Fatalf("%s Bob search leaked withdrawn attachment: status=%d body=%s", tc.name, st, raw)
		}
	}

	// Bob's storage summary must NOT include either withdrawn document, while keeping benignMsg.
	code, _, sumRaw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/storage/summary", nil, "")
	if code != http.StatusOK {
		t.Fatalf("Bob storage summary status=%d body=%s", code, sumRaw)
	}
	for _, forbidden := range []string{cancelMsg.Attachments[0].DocumentID, directMsg.Attachments[0].DocumentID} {
		if bytes.Contains(sumRaw, []byte(forbidden)) {
			t.Fatalf("Bob storage summary leaked withdrawn doc %s: %s", forbidden, sumRaw)
		}
	}
	if !bytes.Contains(sumRaw, []byte(benignMsg.Attachments[0].DocumentID)) {
		t.Fatalf("Bob storage summary missing benign doc: %s", sumRaw)
	}

	// Benign non-withdrawn room attachment stays downloadable (206 Range) and searchable by Bob.
	benignAtt := benignMsg.Attachments[0]
	benignETag := `"` + unifiedDocumentDigest([]byte(benignBody)) + `"`
	st, hdr, got := artifactContentRequest(t, bob, env.server.URL+"/v0/document-versions/"+benignAtt.DocumentVersionID+"/content",
		http.MethodGet, map[string]string{"Range": "bytes=0-5", "If-Range": benignETag})
	if st != http.StatusPartialContent || hdr.Get("ETag") != benignETag || string(got) != benignBody[:6] {
		t.Fatalf("Bob benign Range download status=%d etag=%q body=%q", st, hdr.Get("ETag"), string(got))
	}
	if st, _, raw := env.request(bob, http.MethodGet, "/v0/library/documents/search?tenant_id="+url.QueryEscape(acmeTenant)+"&q="+url.QueryEscape(benignBody), nil, ""); st != http.StatusOK || !bytes.Contains(raw, []byte(benignAtt.DocumentID)) {
		t.Fatalf("Bob benign search status=%d body=%s", st, raw)
	}
}

func TestSecurity3411SuspendedEnterpriseAgentAuthAndDocRoutesHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Upload an indexed doc owned by Alice while active.
	payload := "SUSPENDED_ENTERPRISE_HTTP_SECRET_3411_" + suffix
	st, _, upRaw := requestUnifiedDocumentMultipart(
		t, env, alice, "/v0/tenants/"+acmeTenant+"/documents/uploads", "sec3411-up-"+suffix,
		map[string]string{"filename": "ent-secret.txt", "representation_format": "plain_text", "media_type": "text/plain"},
		"ent-secret.txt", []byte(payload),
	)
	if st != http.StatusCreated {
		t.Fatalf("alice upload status=%d body=%s", st, upRaw)
	}
	var doc struct {
		ID             string `json:"id"`
		CurrentVersion *struct {
			ID string `json:"id"`
		} `json:"current_version"`
	}
	decode(t, upRaw, &doc)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_texts(document_id,tenant_id,status,markdown,markdown_sha256,search_text,longest_line_bytes,source_kind,source_id)
		VALUES($1,$2,'ready',$3,$4,$3,64,'file_version',$5)
		ON CONFLICT (document_id) DO UPDATE SET status='ready',markdown=EXCLUDED.markdown,search_text=EXCLUDED.search_text`,
		doc.ID, acmeTenant, payload, unifiedDocumentDigest([]byte(payload)), doc.CurrentVersion.ID); err != nil {
		t.Fatalf("index alice doc: %v", err)
	}

	// Issue a managed Agent credential owned/created by Alice.
	agentActorID := "actor_sec3411_ag_" + suffix
	agentMgmtID := "mgmt_sec3411_ag_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES($1,$2,'agent','Sec3411 Agent',$3)`,
		agentActorID, acmeTenant, "ag3411-"+suffix); err != nil {
		t.Fatalf("seed agent actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id)
		VALUES($1,$2,$3,'active','inst','m','actor_acme_alice','comp_3411','codex','grant_3411')`,
		agentActorID, acmeTenant, agentMgmtID); err != nil {
		t.Fatalf("seed agent registration: %v", err)
	}
	credSvc := agentcredential.New(env.pool)
	issued, err := credSvc.IssueManaged(ctx, agentMgmtID, "sec3411-http")
	if err != nil {
		t.Fatalf("IssueManaged: %v", err)
	}
	if _, err := credSvc.Authenticate(ctx, issued.AccessToken); err != nil {
		t.Fatalf("pre-suspend Authenticate: %v", err)
	}

	// Seed enterprise org with active Bob and suspended Alice (actor_id = NULL first, then actor_id = actor_acme_alice).
	orgID := "org_sec3411_" + suffix
	memAlice := "mem_sec3411_a_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_organizations(id,tenant_id,slug,display_name,status) VALUES($1,$2,$3,'Org 3411','active')`,
		orgID, acmeTenant, "org3411-"+suffix); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_memberships(id,org_id,tenant_id,account_id,actor_id,role,status,seat_occupied) VALUES
		($1,$2,$3,'account_alice',NULL,'member','suspended',false),
		($4,$2,$3,'account_bob','actor_acme_bob','member','active',true)`,
		memAlice, orgID, acmeTenant, "mem_sec3411_b_"+suffix); err != nil {
		t.Fatalf("seed memberships: %v", err)
	}

	// Execute Move/Restore replay check through document service on the same pool.
	docSvc := document.New(env.pool)
	for _, mode := range []string{"actor_id_NULL", "actor_id_SET"} {
		if mode == "actor_id_SET" {
			if _, err := env.pool.Exec(ctx, `UPDATE enterprise_memberships SET actor_id='actor_acme_alice' WHERE id=$1`, memAlice); err != nil {
				t.Fatalf("set actor_id: %v", err)
			}
		}
		if _, err := credSvc.Authenticate(ctx, issued.AccessToken); !errors.Is(err, agentcredential.ErrInvalid) {
			t.Fatalf("%s Authenticate err=%v want ErrInvalid", mode, err)
		}
		if st, _, raw := env.request(alice, http.MethodGet, "/v0/document-versions/"+doc.CurrentVersion.ID+"/content", nil, ""); st != http.StatusNotFound {
			t.Fatalf("%s suspended Alice version download status=%d want 404 body=%s", mode, st, raw)
		}
		if st, _, raw := env.request(alice, http.MethodGet, "/v0/documents/"+doc.ID+"/downloads", nil, ""); st != http.StatusNotFound {
			t.Fatalf("%s suspended Alice latest download status=%d want 404 body=%s", mode, st, raw)
		}
		if page, err := docSvc.Search(ctx, document.SearchInput{AccountID: "account_alice", TenantID: acmeTenant, Query: payload, Limit: 20}); err != nil || len(page.Items) != 0 {
			t.Fatalf("%s suspended Alice Search = (len=%d, err=%v), want 0", mode, len(page.Items), err)
		}
		if _, err := docSvc.GetStorageSummary(ctx, document.StorageSummaryInput{AccountID: "account_alice", TenantID: acmeTenant}); !errors.Is(err, document.ErrNotFound) {
			t.Fatalf("%s suspended Alice GetStorageSummary err=%v want ErrNotFound", mode, err)
		}
	}

	// Active enterprise member Bob still accesses storage summary cleanly.
	if st, _, raw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/storage/summary", nil, ""); st != http.StatusOK {
		t.Fatalf("active Bob storage summary status=%d body=%s", st, raw)
	}
}

func TestSecurity3412DepartedRoomSearchSummaryAndNativeDownloadHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := createPrivateRoom(t, env, alice, "Departed 3412 Room "+suffix, "sec3412-room-"+suffix)
	if st, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add bob: %d %s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "left"}, "sec3412-leave-"+suffix); st != http.StatusOK {
		t.Fatalf("bob leave: %d %s", st, body)
	}

	// 1. Post-departure uploaded file in departed room.
	upSecret := "DEPARTED_HTTP_UPLOAD_3412_" + suffix
	st, _, upRaw := requestUnifiedDocumentMultipart(
		t, env, alice, "/v0/rooms/"+roomID+"/documents/uploads", "sec3412-up-"+suffix,
		map[string]string{"filename": "postdep-3412.txt", "representation_format": "plain_text", "media_type": "text/plain"},
		"postdep-3412.txt", []byte(upSecret),
	)
	if st != http.StatusCreated {
		t.Fatalf("upload post-dep file: %d %s", st, upRaw)
	}
	var upDoc struct {
		ID             string `json:"id"`
		CurrentVersion *struct {
			ID string `json:"id"`
		} `json:"current_version"`
	}
	decode(t, upRaw, &upDoc)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_texts(document_id,tenant_id,status,markdown,markdown_sha256,search_text,longest_line_bytes,source_kind,source_id)
		VALUES($1,$2,'ready',$3,$4,$3,64,'file_version',$5)
		ON CONFLICT (document_id) DO UPDATE SET status='ready',markdown=EXCLUDED.markdown,search_text=EXCLUDED.search_text`,
		upDoc.ID, acmeTenant, upSecret, unifiedDocumentDigest([]byte(upSecret)), upDoc.CurrentVersion.ID); err != nil {
		t.Fatalf("index upDoc: %v", err)
	}

	// 2. Post-departure native format='blocknote' doc with cached latest projection + indexed search_text.
	nativeSecret := "DEPARTED_HTTP_NATIVE_3412_" + suffix
	st, _, natRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "sec3412-nat-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create native room doc: %d %s", st, natRaw)
	}
	var natDoc struct {
		ID string `json:"id"`
	}
	decode(t, natRaw, &natDoc)

	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 32<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	obj, err := objects.Put(ctx, strings.NewReader(nativeSecret))
	if err != nil {
		t.Fatalf("put native projection object: %v", err)
	}
	objSHA := hex.EncodeToString(obj.SHA256[:])
	var revID, fingerprint string
	var persistedSeq int64
	if err := env.pool.QueryRow(ctx, `SELECT id, persisted_seq, full_state_fingerprint FROM document_revisions WHERE document_id=$1 ORDER BY persisted_seq DESC LIMIT 1`, natDoc.ID).Scan(&revID, &persistedSeq, &fingerprint); err != nil {
		bodyBytes := []byte("synthetic-yjs-state-http-3412-" + suffix)
		bodySum := sha256.Sum256(bodyBytes)
		fingerprint = hex.EncodeToString(bodySum[:])
		revID = "rev_sec3412_" + suffix
		persistedSeq = 1
		if _, execErr := env.pool.Exec(ctx, `INSERT INTO document_bodies(document_id,seq,state,state_vector) VALUES($1,1,$2,'\x01'::bytea) ON CONFLICT (document_id) DO UPDATE SET seq=1,state=EXCLUDED.state`, natDoc.ID, bodyBytes); execErr != nil {
			t.Fatalf("seed native body: %v", execErr)
		}
		if _, execErr := env.pool.Exec(ctx, `INSERT INTO document_revisions(id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,state_status,state_bytes,state_bytes_sha256,asset_manifest,thread_manifest,created_by_actor_id)
			VALUES($1,$2,$3,1,'\x01'::bytea,$4,'available',$5,$4,'[]'::jsonb,'{}'::text[],'actor_acme_alice')`,
			revID, acmeTenant, natDoc.ID, fingerprint, bodyBytes); execErr != nil {
			t.Fatalf("seed native revision: %v", execErr)
		}
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_latest_projections(tenant_id,document_id,revision_id,persisted_seq,full_state_fingerprint,filename,media_type,representation_format,content_object_id,sha256,size_bytes,input_schema_version)
		VALUES($1,$2,$3,$4,$5,'native-3412.md','text/markdown','markdown',$6,$7,$8,1)
		ON CONFLICT (tenant_id, document_id, representation_format) DO UPDATE
		SET revision_id=EXCLUDED.revision_id,persisted_seq=EXCLUDED.persisted_seq,full_state_fingerprint=EXCLUDED.full_state_fingerprint,
		    filename=EXCLUDED.filename,media_type=EXCLUDED.media_type,content_object_id=EXCLUDED.content_object_id,sha256=EXCLUDED.sha256,size_bytes=EXCLUDED.size_bytes,input_schema_version=EXCLUDED.input_schema_version`,
		acmeTenant, natDoc.ID, revID, persistedSeq, fingerprint, obj.Key, objSHA, obj.Size); err != nil {
		t.Fatalf("seed native projection: %v", err)
	}
	natSum := sha256.Sum256([]byte(nativeSecret))
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_texts(document_id,tenant_id,status,markdown,markdown_sha256,search_text,longest_line_bytes,source_kind,source_id)
		VALUES($1,$2,'ready',$3,$4,$3,64,'native_body',$5)
		ON CONFLICT (document_id) DO UPDATE SET status='ready',markdown=EXCLUDED.markdown,search_text=EXCLUDED.search_text`,
		natDoc.ID, acmeTenant, nativeSecret, hex.EncodeToString(natSum[:]), revID); err != nil {
		t.Fatalf("index native doc: %v", err)
	}

	// Departed Bob MUST get 0 search hits, neither doc in storage summary, and 404 on latest download for BOTH docs.
	for _, query := range []string{upSecret, nativeSecret, "Departed 3412 Room " + suffix} {
		code, _, raw := env.request(bob, http.MethodGet, "/v0/library/documents/search?tenant_id="+url.QueryEscape(acmeTenant)+"&q="+url.QueryEscape(query), nil, "")
		if code != http.StatusOK || bytes.Contains(raw, []byte(upDoc.ID)) || bytes.Contains(raw, []byte(natDoc.ID)) {
			t.Fatalf("departed Bob search(%q) leaked doc: status=%d body=%s", query, code, raw)
		}
	}
	code, _, bobSumRaw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/storage/summary", nil, "")
	if code != http.StatusOK || bytes.Contains(bobSumRaw, []byte(upDoc.ID)) || bytes.Contains(bobSumRaw, []byte(natDoc.ID)) {
		t.Fatalf("departed Bob storage summary leaked docs: status=%d body=%s", code, bobSumRaw)
	}
	for _, docID := range []string{upDoc.ID, natDoc.ID} {
		if code, _, raw := env.request(bob, http.MethodGet, "/v0/documents/"+docID+"/downloads", nil, ""); code != http.StatusNotFound {
			t.Fatalf("departed Bob GET /v0/documents/%s/downloads status=%d want 404 body=%s", docID, code, raw)
		}
	}

	// Active member Alice succeeds across Search, Storage Summary, and Latest Download for BOTH uploaded and native docs.
	for _, tc := range []struct {
		query, docID, wantBody string
	}{
		{upSecret, upDoc.ID, upSecret},
		{nativeSecret, natDoc.ID, nativeSecret},
	} {
		if code, _, raw := env.request(alice, http.MethodGet, "/v0/library/documents/search?tenant_id="+url.QueryEscape(acmeTenant)+"&q="+url.QueryEscape(tc.query), nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(tc.docID)) {
			t.Fatalf("Alice search(%q) status=%d body=%s", tc.query, code, raw)
		}
		if code, _, raw := env.request(alice, http.MethodGet, "/v0/documents/"+tc.docID+"/downloads", nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(tc.wantBody)) {
			t.Fatalf("Alice latest download(%s) status=%d body=%s", tc.docID, code, raw)
		}
	}
	if code, _, aliceSumRaw := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/storage/summary", nil, ""); code != http.StatusOK || !bytes.Contains(aliceSumRaw, []byte(upDoc.ID)) || !bytes.Contains(aliceSumRaw, []byte(natDoc.ID)) {
		t.Fatalf("Alice storage summary missing docs: status=%d body=%s", code, aliceSumRaw)
	}
}
