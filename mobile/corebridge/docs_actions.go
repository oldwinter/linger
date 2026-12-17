package corebridge

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
)

const (
	docsRoomLimit         = 50
	docsHistoryLimit      = 20
	maxDocCacheBytes      = maxAttachmentUploadBytes // 25 MiB
	maxInlineDocTextBytes = 2 * 1024 * 1024          // 2 MiB JSON bridge ceiling for inline text
	maxDocTitleBytes      = 255
	maxDocCommentBytes    = 16 * 1024
)

// DocsTreeDTO is returned by docs.tree for "my", "shared", or "room" views.
type DocsTreeDTO struct {
	View         string                 `json:"view"`
	RoomID       string                 `json:"room_id,omitempty"`
	Nodes        []api.DocumentTreeNode `json:"nodes"`
	Documents    []api.Document         `json:"documents"`
	FallbackUsed bool                   `json:"fallback_used,omitempty"`
	Demo         bool                   `json:"demo,omitempty"`
}

// DocContentDTO holds classified document content returned by docs.get and docs.versionContent.
type DocContentDTO struct {
	Kind      string `json:"kind"` // "markdown" | "code" | "image" | "html" | "binary"
	Mime      string `json:"mime"`
	Text      string `json:"text,omitempty"`
	LocalPath string `json:"local_path,omitempty"`
	SizeBytes int64  `json:"size_bytes"`
	Truncated bool   `json:"truncated,omitempty"`
	VersionID string `json:"version_id,omitempty"`
	Filename  string `json:"filename,omitempty"`
}

// DocDetailErrorsDTO reports partial per-section failures from docs.get so one
// failing endpoint does not prevent reading the rest of the document.
type DocDetailErrorsDTO struct {
	Document string `json:"document,omitempty"`
	Content  string `json:"content,omitempty"`
	Versions string `json:"versions,omitempty"`
	History  string `json:"history,omitempty"`
	Comments string `json:"comments,omitempty"`
}

// DocDetailDTO is returned by docs.get.
type DocDetailDTO struct {
	DocID            string                      `json:"doc_id"`
	Document         *api.Document               `json:"document,omitempty"`
	CurrentVersionID string                      `json:"current_version_id,omitempty"`
	Content          *DocContentDTO              `json:"content,omitempty"`
	Versions         []api.DocumentVersion       `json:"versions"`
	History          []api.DocumentHistoryEntry  `json:"history"`
	Comments         []api.DocumentCommentThread `json:"comments"`
	Errors           DocDetailErrorsDTO          `json:"errors,omitempty"`
	Demo             bool                        `json:"demo,omitempty"`
}

// DocPreviewSessionDTO is returned by docs.previewSession.
type DocPreviewSessionDTO struct {
	VersionID  string    `json:"version_id"`
	PreviewURL string    `json:"preview_url,omitempty"`
	ExpiresAt  time.Time `json:"expires_at,omitempty"`
	HTML       string    `json:"html,omitempty"`
	Demo       bool      `json:"demo,omitempty"`
}

type docsDetailClient interface {
	GetDocument(ctx context.Context, docID string) (api.Document, error)
	DownloadLatestDocument(ctx context.Context, docID string) ([]byte, string, error)
	ListDocumentVersions(ctx context.Context, docID string) ([]api.DocumentVersion, error)
	ListDocumentHistory(ctx context.Context, docID string, limit int) (api.DocumentHistoryPage, error)
	ListDocumentCommentThreads(ctx context.Context, docID string) ([]api.DocumentCommentThread, error)
}

type docCacheWriter func(cacheKey, contentType, filename string, data []byte) (string, error)

func (r *Runtime) dispatchDocsAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "docs.tree":
		data, code, err := r.handleDocsTree(ctx, payload)
		return data, code, true, err

	case "docs.get":
		data, code, err := r.handleDocsGet(ctx, payload)
		return data, code, true, err

	case "docs.versionContent":
		data, code, err := r.handleDocsVersionContent(ctx, payload)
		return data, code, true, err

	case "docs.restoreHistory":
		data, code, err := r.handleDocsRestoreHistory(ctx, payload)
		return data, code, true, err

	case "docs.comments.create":
		data, code, err := r.handleDocsCommentCreate(ctx, payload)
		return data, code, true, err

	case "docs.comments.reply":
		data, code, err := r.handleDocsCommentReply(ctx, payload)
		return data, code, true, err

	case "docs.comments.setResolved":
		data, code, err := r.handleDocsCommentSetResolved(ctx, payload)
		return data, code, true, err

	case "docs.create":
		data, code, err := r.handleDocsCreate(ctx, payload)
		return data, code, true, err

	case "docs.update":
		data, code, err := r.handleDocsUpdate(ctx, payload)
		return data, code, true, err

	case "docs.saveContent":
		data, code, err := r.handleDocsSaveContent(ctx, payload)
		return data, code, true, err

	case "docs.delete":
		data, code, err := r.handleDocsDelete(ctx, payload)
		return data, code, true, err

	case "docs.upload":
		data, code, err := r.handleDocsUpload(ctx, payload)
		return data, code, true, err

	case "docs.previewSession":
		data, code, err := r.handleDocsPreviewSession(ctx, payload)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handleDocsTree(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		View   string `json:"view"`
		RoomID string `json:"room_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	view := strings.ToLower(strings.TrimSpace(p.View))
	if view == "" {
		view = "my"
	}
	roomID := strings.TrimSpace(p.RoomID)
	switch view {
	case "my", "shared":
	case "room":
		if roomID == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.tree with view=room requires room_id")
		}
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported docs.tree view %q", view)
	}

	if d := r.demoRef(); d != nil {
		return d.docsTree(view, roomID), "", nil
	}

	snap := r.store.Snapshot()
	client := r.store.Client()
	if client == nil {
		if view == "my" && len(snap.Documents) > 0 {
			return DocsTreeDTO{
				View:         view,
				Nodes:        []api.DocumentTreeNode{},
				Documents:    nonNilSlice(snap.Documents),
				FallbackUsed: true,
			}, "", nil
		}
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}

	switch view {
	case "my":
		if snap.TenantID == "" {
			if len(snap.Documents) > 0 {
				return DocsTreeDTO{
					View:         view,
					Nodes:        []api.DocumentTreeNode{},
					Documents:    nonNilSlice(snap.Documents),
					FallbackUsed: true,
				}, "", nil
			}
			return nil, "NOT_CONNECTED", errors.New("corebridge: no active tenant")
		}
		tree, err := client.GetMyDocumentTreeTyped(ctx, snap.TenantID)
		if err != nil {
			if len(snap.Documents) > 0 {
				return DocsTreeDTO{
					View:         view,
					Nodes:        []api.DocumentTreeNode{},
					Documents:    nonNilSlice(snap.Documents),
					FallbackUsed: true,
				}, "", nil
			}
			return nil, "", err
		}
		nodes := nonNilSlice(tree.Items)
		var fallbackDocs []api.Document
		fallbackUsed := false
		if len(nodes) == 0 && len(snap.Documents) > 0 {
			fallbackDocs = nonNilSlice(snap.Documents)
			fallbackUsed = true
		} else {
			fallbackDocs = []api.Document{}
		}
		r.upsertTreeDocsToCache(ctx, nodes)
		return DocsTreeDTO{
			View:         view,
			Nodes:        nodes,
			Documents:    fallbackDocs,
			FallbackUsed: fallbackUsed,
		}, "", nil

	case "shared":
		if snap.TenantID == "" {
			return nil, "NOT_CONNECTED", errors.New("corebridge: no active tenant")
		}
		tree, err := client.GetMySharedDocumentTreeTyped(ctx, snap.TenantID)
		if err != nil {
			return nil, "", err
		}
		nodes := nonNilSlice(tree.Items)
		r.upsertTreeDocsToCache(ctx, nodes)
		return DocsTreeDTO{
			View:      view,
			Nodes:     nodes,
			Documents: []api.Document{},
		}, "", nil

	default: // "room"
		page, err := client.ListRoomDocuments(ctx, roomID, docsRoomLimit, "")
		if err != nil {
			return nil, "", err
		}
		docs := nonNilSlice(page.Items)
		if cs := r.store.Cache(); cs != nil && len(docs) > 0 {
			_ = cs.UpsertDocuments(ctx, docs)
		}
		return DocsTreeDTO{
			View:      view,
			RoomID:    roomID,
			Nodes:     []api.DocumentTreeNode{},
			Documents: docs,
		}, "", nil
	}
}

func (r *Runtime) handleDocsGet(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocID string `json:"doc_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	docID := strings.TrimSpace(p.DocID)
	if docID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.get requires doc_id")
	}

	if d := r.demoRef(); d != nil {
		dto, found := d.docsGet(docID, r.cacheDocBytes)
		if !found {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo document %q not found", docID)
		}
		return dto, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	snap := r.store.Snapshot()
	dto := fetchDocDetailConcurrently(ctx, client, snap, r.cacheDocBytes, docID)
	return dto, "", nil
}

func fetchDocDetailConcurrently(
	ctx context.Context,
	client docsDetailClient,
	snap state.Snapshot,
	cacheFn docCacheWriter,
	docID string,
) DocDetailDTO {
	var snapDoc *api.Document
	for i := range snap.Documents {
		if snap.Documents[i].ID == docID {
			cp := snap.Documents[i]
			snapDoc = &cp
			break
		}
	}

	var (
		wg                  sync.WaitGroup
		fetchedDoc          *api.Document
		fetchedCurrentVerID string
		docErr              string
		rawBytes            []byte
		rawCT               string
		contentOK           bool
		contentErr          string
		versions            []api.DocumentVersion
		versionsErr         string
		history             []api.DocumentHistoryEntry
		historyErr          string
		comments            []api.DocumentCommentThread
		commentsErr         string
	)

	wg.Add(5)

	go func() {
		defer wg.Done()
		if vc, ok := client.(interface {
			GetDocumentWithVersion(ctx context.Context, docID string) (api.DocumentWithVersion, error)
		}); ok {
			dwv, err := vc.GetDocumentWithVersion(ctx, docID)
			if err != nil {
				docErr = api.PresentError(err)
				return
			}
			doc := dwv.Document
			fetchedDoc = &doc
			if dwv.CurrentVersion != nil {
				fetchedCurrentVerID = strings.TrimSpace(dwv.CurrentVersion.ID)
			}
			return
		}
		doc, err := client.GetDocument(ctx, docID)
		if err != nil {
			docErr = api.PresentError(err)
			return
		}
		fetchedDoc = &doc
	}()

	go func() {
		defer wg.Done()
		data, ct, err := client.DownloadLatestDocument(ctx, docID)
		if err != nil {
			contentErr = api.PresentError(err)
			return
		}
		rawBytes = data
		rawCT = ct
		contentOK = true
	}()

	go func() {
		defer wg.Done()
		items, err := client.ListDocumentVersions(ctx, docID)
		if err != nil {
			versionsErr = api.PresentError(err)
			return
		}
		versions = items
	}()

	go func() {
		defer wg.Done()
		page, err := client.ListDocumentHistory(ctx, docID, docsHistoryLimit)
		if err != nil {
			historyErr = api.PresentError(err)
			return
		}
		history = page.Items
	}()

	go func() {
		defer wg.Done()
		items, err := client.ListDocumentCommentThreads(ctx, docID)
		if err != nil {
			commentsErr = api.PresentError(err)
			return
		}
		comments = items
	}()

	wg.Wait()

	resolvedDoc := fetchedDoc
	if resolvedDoc == nil {
		resolvedDoc = snapDoc
	}

	resolvedCurrentVerID := ""
	if resolvedDoc == nil || !strings.EqualFold(resolvedDoc.Format, "blocknote") {
		resolvedCurrentVerID = fetchedCurrentVerID
		if resolvedCurrentVerID == "" && len(versions) > 0 {
			resolvedCurrentVerID = strings.TrimSpace(versions[0].ID)
		}
	}

	var content *DocContentDTO
	if contentOK {
		var docMeta api.Document
		if resolvedDoc != nil {
			docMeta = *resolvedDoc
		} else {
			docMeta = api.Document{ID: docID}
		}
		latestVerID := resolvedCurrentVerID
		latestFilename := docMeta.Title
		if len(versions) > 0 {
			if latestVerID == "" {
				latestVerID = versions[0].ID
			}
			if strings.TrimSpace(versions[0].Filename) != "" {
				latestFilename = versions[0].Filename
			}
		}
		cacheKey := "doc:" + docID
		if latestVerID != "" {
			cacheKey += ":" + latestVerID
		}
		built := buildDocContent(docMeta, rawCT, rawBytes, latestVerID, latestFilename, cacheKey, cacheFn)
		content = &built
	}

	return DocDetailDTO{
		DocID:            docID,
		Document:         resolvedDoc,
		CurrentVersionID: resolvedCurrentVerID,
		Content:          content,
		Versions:         nonNilSlice(versions),
		History:          nonNilSlice(history),
		Comments:         nonNilSlice(comments),
		Errors: DocDetailErrorsDTO{
			Document: docErr,
			Content:  contentErr,
			Versions: versionsErr,
			History:  historyErr,
			Comments: commentsErr,
		},
	}
}

func (r *Runtime) handleDocsVersionContent(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocID     string `json:"doc_id,omitempty"`
		VersionID string `json:"version_id"`
		Filename  string `json:"filename,omitempty"`
		MediaType string `json:"media_type,omitempty"`
		Format    string `json:"format,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	versionID := strings.TrimSpace(p.VersionID)
	if versionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.versionContent requires version_id")
	}

	if d := r.demoRef(); d != nil {
		content, found := d.docsVersionContent(strings.TrimSpace(p.DocID), versionID, r.cacheDocBytes)
		if !found {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo document version %q not found", versionID)
		}
		return map[string]any{
			"version_id": versionID,
			"content":    content,
			"demo":       true,
		}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	data, ct, err := client.DownloadDocumentVersion(ctx, versionID)
	if err != nil {
		return nil, "", err
	}
	if strings.TrimSpace(ct) == "" {
		ct = strings.TrimSpace(p.MediaType)
	}
	docMeta := api.Document{
		ID:     strings.TrimSpace(p.DocID),
		Title:  strings.TrimSpace(p.Filename),
		Format: strings.TrimSpace(p.Format),
	}
	content := buildDocContent(docMeta, ct, data, versionID, docMeta.Title, "ver:"+versionID, r.cacheDocBytes)
	return map[string]any{
		"version_id": versionID,
		"content":    content,
	}, "", nil
}

func (r *Runtime) handleDocsRestoreHistory(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocID          string `json:"doc_id"`
		HistoryEntryID string `json:"history_entry_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	docID := strings.TrimSpace(p.DocID)
	historyID := strings.TrimSpace(p.HistoryEntryID)
	if docID == "" || historyID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.restoreHistory requires doc_id and history_entry_id")
	}

	if d := r.demoRef(); d != nil {
		if ok := d.docsRestoreHistory(docID, historyID); !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo history entry %q not found", historyID)
		}
		r.coalescer.MarkDirty("library")
		return map[string]any{
			"restored":         true,
			"doc_id":           docID,
			"history_entry_id": historyID,
			"demo":             true,
		}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	if err := client.RestoreDocumentHistoryEntry(ctx, docID, historyID); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("library")
	return map[string]any{
		"restored":         true,
		"doc_id":           docID,
		"history_entry_id": historyID,
	}, "", nil
}

func (r *Runtime) handleDocsCommentCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocID string `json:"doc_id"`
		Body  string `json:"body"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	docID := strings.TrimSpace(p.DocID)
	body := strings.TrimSpace(p.Body)
	if docID == "" || body == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.comments.create requires doc_id and body")
	}
	if len(body) > maxDocCommentBytes {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: comment exceeds %d bytes", maxDocCommentBytes)
	}

	if d := r.demoRef(); d != nil {
		th, ok := d.docsCreateComment(docID, body)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo document %q not found", docID)
		}
		return map[string]any{"thread": th, "demo": true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	th, err := client.CreateDocumentCommentThread(ctx, docID, body)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"thread": th}, "", nil
}

func (r *Runtime) handleDocsCommentReply(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ThreadID string `json:"thread_id"`
		Body     string `json:"body"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	threadID := strings.TrimSpace(p.ThreadID)
	body := strings.TrimSpace(p.Body)
	if threadID == "" || body == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.comments.reply requires thread_id and body")
	}
	if len(body) > maxDocCommentBytes {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: reply exceeds %d bytes", maxDocCommentBytes)
	}

	if d := r.demoRef(); d != nil {
		cm, ok := d.docsReplyComment(threadID, body)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo comment thread %q not found", threadID)
		}
		return map[string]any{"thread_id": threadID, "comment": cm, "demo": true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	cm, err := client.ReplyDocumentCommentThread(ctx, threadID, body)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"thread_id": threadID, "comment": cm}, "", nil
}

func (r *Runtime) handleDocsCommentSetResolved(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ThreadID string `json:"thread_id"`
		Resolved bool   `json:"resolved"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	threadID := strings.TrimSpace(p.ThreadID)
	if threadID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.comments.setResolved requires thread_id")
	}

	if d := r.demoRef(); d != nil {
		th, ok := d.docsSetCommentResolved(threadID, p.Resolved)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo comment thread %q not found", threadID)
		}
		return map[string]any{"thread": th, "demo": true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	th, err := client.SetDocumentCommentThreadResolved(ctx, threadID, p.Resolved)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"thread": th}, "", nil
}

func newDocIdempotencyKey(prefix string) string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%s%d", prefix, time.Now().UnixNano())
	}
	return prefix + hex.EncodeToString(b[:])
}

func (r *Runtime) handleDocsCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Title                string  `json:"title,omitempty"`
		ParentID             *string `json:"parent_id,omitempty"`
		RepresentationFormat string  `json:"representation_format,omitempty"`
		InitialContent       string  `json:"initial_content,omitempty"`
		EditableFile         bool    `json:"editable_file,omitempty"`
		IdempotencyKey       string  `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	title := strings.TrimSpace(p.Title)
	if len(title) > maxDocTitleBytes || containsControlChar(title) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: invalid document title")
	}
	if len(p.InitialContent) > maxInlineDocTextBytes {
		return nil, "PAYLOAD_TOO_LARGE", fmt.Errorf("corebridge: initial content exceeds %d bytes", maxInlineDocTextBytes)
	}
	if !utf8.ValidString(p.InitialContent) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: initial content must be valid UTF-8")
	}
	reprFormat := strings.TrimSpace(p.RepresentationFormat)
	if reprFormat == "" {
		reprFormat = "markdown"
	}
	var parentPtr *string
	if p.ParentID != nil {
		if trimmed := strings.TrimSpace(*p.ParentID); trimmed != "" {
			parentPtr = &trimmed
		}
	}
	isEditableFile := p.EditableFile || p.InitialContent != ""

	if d := r.demoRef(); d != nil {
		doc := d.docsCreate(title, parentPtr, reprFormat, p.InitialContent, isEditableFile)
		r.coalescer.MarkDirty("library")
		return map[string]any{"document": doc, "demo": true}, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || snap.TenantID == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}

	if isEditableFile {
		filename := title
		uploadFormat := reprFormat
		mediaType := "text/markdown"
		switch {
		case strings.EqualFold(reprFormat, "markdown") || strings.EqualFold(reprFormat, "md"):
			if filename == "" {
				filename = "Untitled Note.md"
			} else if filepath.Ext(filename) == "" {
				filename += ".md"
			}
			// TeamHub converts representation_format="markdown" uploads into native BlockNote
			// drafts without a current_version_id. Using "md" preserves an ordinary versioned
			// Markdown file that is immediately editable on Mobile and labeled "md" on Desktop.
			uploadFormat = "md"
			mediaType = "text/markdown"
		case strings.EqualFold(reprFormat, "plain_text"):
			if filename == "" {
				filename = "Untitled Note.txt"
			} else if filepath.Ext(filename) == "" {
				filename += ".txt"
			}
			uploadFormat = "plain_text"
			mediaType = "text/plain"
		default:
			if filename == "" {
				filename = "Untitled Note.md"
			}
			mediaType = normalizeDocMimeType("", filename, []byte(p.InitialContent))
			if mediaType == "application/octet-stream" {
				mediaType = "text/plain"
			}
		}

		body := p.InitialContent
		if body == "" {
			stem := strings.TrimSuffix(filename, filepath.Ext(filename))
			if stem == "" {
				stem = "Untitled Note"
			}
			body = fmt.Sprintf("# %s\n\n", stem)
		}
		idemKey := strings.TrimSpace(p.IdempotencyKey)
		if len(idemKey) < 8 {
			idemKey = newDocIdempotencyKey("docnew_")
		}

		doc, err := client.UploadTenantDocument(ctx, snap.TenantID, filename, uploadFormat, mediaType, parentPtr, []byte(body), idemKey)
		if err != nil {
			return nil, "", err
		}
		if cs := r.store.Cache(); cs != nil {
			_ = cs.UpsertDocuments(ctx, []api.Document{doc})
		}
		r.coalescer.MarkDirty("library")
		return map[string]any{"document": doc}, "", nil
	}

	doc, err := client.CreateDocument(ctx, snap.TenantID, parentPtr, reprFormat)
	if err != nil {
		return nil, "", err
	}
	if title != "" {
		if renamed, rErr := client.UpdateDocumentMetadata(ctx, doc.ID, title); rErr == nil {
			doc = renamed
		}
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertDocuments(ctx, []api.Document{doc})
	}
	r.coalescer.MarkDirty("library")
	return map[string]any{"document": doc}, "", nil
}

func (r *Runtime) handleDocsUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocID string `json:"doc_id"`
		Title string `json:"title"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	docID := strings.TrimSpace(p.DocID)
	title := strings.TrimSpace(p.Title)
	if docID == "" || title == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.update requires doc_id and title")
	}
	if len(title) > maxDocTitleBytes || containsControlChar(title) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: invalid document title")
	}

	if d := r.demoRef(); d != nil {
		updated, ok := d.docsUpdate(docID, title)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo document %q not found", docID)
		}
		r.coalescer.MarkDirty("library")
		return map[string]any{"document": updated, "demo": true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	updated, err := client.UpdateDocumentMetadata(ctx, docID, title)
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertDocuments(ctx, []api.Document{updated})
	}
	r.coalescer.MarkDirty("library")
	return map[string]any{"document": updated}, "", nil
}

func (r *Runtime) handleDocsSaveContent(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocID                    string `json:"doc_id"`
		Content                  string `json:"content"`
		ExpectedCurrentVersionID string `json:"expected_current_version_id"`
		Filename                 string `json:"filename,omitempty"`
		RepresentationFormat     string `json:"representation_format,omitempty"`
		MediaType                string `json:"media_type,omitempty"`
		IdempotencyKey           string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	docID := strings.TrimSpace(p.DocID)
	if docID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.saveContent requires doc_id")
	}
	if len(p.Content) > maxInlineDocTextBytes {
		return nil, "PAYLOAD_TOO_LARGE", fmt.Errorf("corebridge: document content exceeds %d bytes", maxInlineDocTextBytes)
	}
	if !utf8.ValidString(p.Content) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: document content must be valid UTF-8")
	}
	expectedVerID := strings.TrimSpace(p.ExpectedCurrentVersionID)

	if d := r.demoRef(); d != nil {
		updatedDoc, newVer, contentDTO, code, err := d.docsSaveContent(docID, p.Content, expectedVerID, r.cacheDocBytes)
		if err != nil {
			return nil, code, err
		}
		r.coalescer.MarkDirty("library")
		return map[string]any{
			"document": updatedDoc,
			"version":  newVer,
			"content":  contentDTO,
			"demo":     true,
		}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}

	snap := r.store.Snapshot()
	var baseDoc *api.Document
	for i := range snap.Documents {
		if snap.Documents[i].ID == docID {
			cp := snap.Documents[i]
			baseDoc = &cp
			break
		}
	}
	filename := strings.TrimSpace(p.Filename)
	reprFormat := strings.TrimSpace(p.RepresentationFormat)
	mediaType := strings.TrimSpace(p.MediaType)

	if expectedVerID == "" || filename == "" || reprFormat == "" {
		if dwv, err := client.GetDocumentWithVersion(ctx, docID); err == nil {
			docCp := dwv.Document
			baseDoc = &docCp
			if strings.EqualFold(dwv.Format, "blocknote") {
				return nil, "EDIT_UNSUPPORTED", errors.New("corebridge: live collaborative documents must be edited on Desktop")
			}
			if expectedVerID == "" && dwv.CurrentVersion != nil {
				expectedVerID = strings.TrimSpace(dwv.CurrentVersion.ID)
			}
			if filename == "" {
				filename = strings.TrimSpace(dwv.Title)
			}
			if reprFormat == "" {
				reprFormat = strings.TrimSpace(dwv.Format)
				if reprFormat == "" {
					reprFormat = strings.TrimSpace(dwv.RepresentationFormat)
				}
			}
		}
	}

	if (baseDoc != nil && strings.EqualFold(baseDoc.Format, "blocknote")) || strings.EqualFold(reprFormat, "blocknote") {
		return nil, "EDIT_UNSUPPORTED", errors.New("corebridge: live collaborative documents must be edited on Desktop")
	}

	if expectedVerID == "" {
		if versions, err := client.ListDocumentVersions(ctx, docID); err == nil && len(versions) > 0 {
			expectedVerID = strings.TrimSpace(versions[0].ID)
			if filename == "" {
				filename = strings.TrimSpace(versions[0].Filename)
			}
			if reprFormat == "" {
				reprFormat = strings.TrimSpace(versions[0].RepresentationFormat)
			}
			if mediaType == "" {
				mediaType = strings.TrimSpace(versions[0].MediaType)
			}
		}
	}
	if expectedVerID == "" {
		return nil, "EDIT_UNSUPPORTED", errors.New("corebridge: document has no editable file version")
	}

	if filename == "" && baseDoc != nil {
		filename = strings.TrimSpace(baseDoc.Title)
	}
	if filename == "" {
		filename = "document.md"
	}
	if reprFormat == "" && baseDoc != nil {
		reprFormat = strings.TrimSpace(baseDoc.Format)
		if reprFormat == "" {
			reprFormat = strings.TrimSpace(baseDoc.RepresentationFormat)
		}
	}
	if reprFormat == "" {
		reprFormat = "markdown"
	}
	if mediaType == "" {
		ext := strings.ToLower(filepath.Ext(filename))
		if ext == ".md" || ext == ".markdown" || ext == ".mdx" ||
			strings.EqualFold(reprFormat, "markdown") || strings.EqualFold(reprFormat, "md") {
			mediaType = "text/markdown"
		} else {
			mediaType = normalizeDocMimeType("", filename, []byte(p.Content))
			if mediaType == "application/octet-stream" {
				mediaType = "text/plain"
			}
		}
	}

	idemKey := strings.TrimSpace(p.IdempotencyKey)
	if len(idemKey) < 8 {
		idemKey = newDocIdempotencyKey("docsave_")
	}

	rawBytes := []byte(p.Content)
	ver, err := client.UploadDocumentVersion(ctx, docID, expectedVerID, filename, reprFormat, mediaType, rawBytes, idemKey)
	if err != nil {
		var apiErr *api.APIError
		if errors.As(err, &apiErr) && (apiErr.StatusCode == http.StatusConflict || apiErr.IsConflict()) {
			return nil, "VERSION_CONFLICT", errors.New("document changed since you opened it; reload the latest version before saving")
		}
		return nil, "", err
	}

	var updatedDoc api.Document
	if refreshed, rErr := client.GetDocument(ctx, docID); rErr == nil {
		updatedDoc = refreshed
	} else if baseDoc != nil {
		updatedDoc = *baseDoc
		if strings.TrimSpace(ver.Filename) != "" {
			updatedDoc.Title = ver.Filename
		}
		if !ver.CreatedAt.IsZero() {
			updatedDoc.UpdatedAt = ver.CreatedAt
		}
	} else {
		updatedDoc = api.Document{
			ID:                   docID,
			Title:                ver.Filename,
			Format:               reprFormat,
			RepresentationFormat: reprFormat,
			Status:               "active",
			UpdatedAt:            ver.CreatedAt,
		}
	}
	if cs := r.store.Cache(); cs != nil && updatedDoc.ID != "" {
		_ = cs.UpsertDocuments(ctx, []api.Document{updatedDoc})
	}

	resolvedFilename := strings.TrimSpace(ver.Filename)
	if resolvedFilename == "" {
		resolvedFilename = filename
	}
	resolvedMediaType := strings.TrimSpace(ver.MediaType)
	if resolvedMediaType == "" {
		resolvedMediaType = mediaType
	}
	contentDTO := buildDocContent(updatedDoc, resolvedMediaType, rawBytes, ver.ID, resolvedFilename, "doc:"+docID+":"+ver.ID, r.cacheDocBytes)
	r.coalescer.MarkDirty("library")
	return map[string]any{
		"document": updatedDoc,
		"version":  ver,
		"content":  contentDTO,
	}, "", nil
}

func (r *Runtime) handleDocsDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocID string `json:"doc_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	docID, err := validateSafePathID("doc_id", p.DocID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	if d := r.demoRef(); d != nil {
		if ok := d.docsDelete(docID); !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo document %q not found", docID)
		}
		r.coalescer.MarkDirty("library")
		return map[string]any{"deleted": true, "doc_id": docID, "demo": true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	if err := client.DeleteDocument(ctx, docID); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("library")
	return map[string]any{"deleted": true, "doc_id": docID}, "", nil
}

func (r *Runtime) handleDocsUpload(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Path                 string  `json:"path"`
		Filename             string  `json:"filename,omitempty"`
		MediaType            string  `json:"media_type,omitempty"`
		ParentID             *string `json:"parent_id,omitempty"`
		RepresentationFormat string  `json:"representation_format,omitempty"`
		IdempotencyKey       string  `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	resolvedPath, code, err := resolveConfinedFilePath(p.Path, r.allowedUploadRoots())
	if err != nil {
		return nil, code, err
	}
	data, code, err := readBoundedUploadFile(resolvedPath, maxAttachmentUploadBytes)
	if err != nil {
		return nil, code, err
	}
	filename, err := normalizeUploadFilename(p.Filename, resolvedPath)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	mediaType, err := resolveUploadMediaType(p.MediaType, filename, data)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	reprFormat := strings.TrimSpace(p.RepresentationFormat)
	if reprFormat == "" {
		reprFormat = "file"
	}
	var parentPtr *string
	if p.ParentID != nil {
		if trimmed := strings.TrimSpace(*p.ParentID); trimmed != "" {
			parentPtr = &trimmed
		}
	}
	idemKey := strings.TrimSpace(p.IdempotencyKey)
	if idemKey == "" {
		idemKey = fmt.Sprintf("docup_%d", time.Now().UnixNano())
	}

	if d := r.demoRef(); d != nil {
		doc := d.docsUpload(filename, reprFormat, mediaType, parentPtr, data)
		r.coalescer.MarkDirty("library")
		return map[string]any{"document": doc, "demo": true}, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || snap.TenantID == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	doc, err := client.UploadTenantDocument(ctx, snap.TenantID, filename, reprFormat, mediaType, parentPtr, data, idemKey)
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertDocuments(ctx, []api.Document{doc})
	}
	r.coalescer.MarkDirty("library")
	return map[string]any{"document": doc}, "", nil
}

func (r *Runtime) handleDocsPreviewSession(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DocID     string `json:"doc_id,omitempty"`
		VersionID string `json:"version_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	versionID := strings.TrimSpace(p.VersionID)
	docID := strings.TrimSpace(p.DocID)
	if versionID == "" && docID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.previewSession requires version_id")
	}

	if d := r.demoRef(); d != nil {
		dto, found := d.docsPreviewSession(docID, versionID)
		if !found {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo HTML preview not found for %q", versionID)
		}
		return dto, "", nil
	}

	if versionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: docs.previewSession requires version_id")
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	sess, err := client.CreateDocumentPreviewSession(ctx, versionID)
	if err != nil {
		return nil, "", err
	}
	resolvedURL := client.ResolveEndpointURL(sess.PreviewURL)
	if vErr := validateDocPreviewURL(resolvedURL, client.BaseURL(), client.AllowPlainHTTP()); vErr != nil {
		return nil, "BLOCKED_PREVIEW_URL", vErr
	}

	// Fetch the validated same-origin preview HTML over our SPKI-pinned HTTP client
	// so Android's sandboxed WebView renders it with JS and network completely disabled.
	parsed, pErr := url.Parse(resolvedURL)
	if pErr != nil {
		return nil, "BLOCKED_PREVIEW_URL", pErr
	}
	raw, _, fetchErr := client.DoBytes(ctx, http.MethodGet, parsed.RequestURI(), nil, nil)
	if fetchErr != nil {
		// Fall back to version download when preview endpoint cannot be fetched directly.
		raw, _, fetchErr = client.DownloadDocumentVersion(ctx, versionID)
		if fetchErr != nil {
			return nil, "", fetchErr
		}
	}
	htmlBody, _ := truncateUTF8(string(raw), maxInlineDocTextBytes)
	return DocPreviewSessionDTO{
		VersionID:  versionID,
		PreviewURL: resolvedURL,
		ExpiresAt:  sess.ExpiresAt,
		HTML:       htmlBody,
	}, "", nil
}

// --- Content classification, preview URL validation & disk caching ---

func buildDocContent(
	doc api.Document,
	rawCT string,
	rawBytes []byte,
	versionID string,
	filename string,
	cacheKey string,
	cacheFn docCacheWriter,
) DocContentDTO {
	resolvedName := strings.TrimSpace(filename)
	if resolvedName == "" {
		resolvedName = strings.TrimSpace(doc.Title)
	}
	mimeType := normalizeDocMimeType(rawCT, resolvedName, rawBytes)
	kind := classifyDocKind(doc, resolvedName, mimeType, rawBytes)

	out := DocContentDTO{
		Kind:      kind,
		Mime:      mimeType,
		SizeBytes: int64(len(rawBytes)),
		VersionID: versionID,
		Filename:  resolvedName,
	}

	if len(rawBytes) > 0 && int64(len(rawBytes)) <= maxDocCacheBytes && cacheFn != nil {
		if path, err := cacheFn(cacheKey, mimeType, resolvedName, rawBytes); err == nil {
			out.LocalPath = path
		}
	}

	switch kind {
	case "markdown", "code", "html":
		if len(rawBytes) > 0 {
			text, truncated := truncateUTF8(string(rawBytes), maxInlineDocTextBytes)
			out.Text = text
			out.Truncated = truncated
		}
	}
	return out
}

func normalizeDocMimeType(rawCT, filename string, data []byte) string {
	ct := strings.TrimSpace(rawCT)
	if ct != "" {
		if parsed, _, err := mime.ParseMediaType(ct); err == nil && parsed != "" {
			return strings.ToLower(parsed)
		}
	}
	if ext := strings.ToLower(filepath.Ext(filename)); ext != "" {
		switch ext {
		case ".md", ".markdown", ".mdx":
			return "text/markdown"
		case ".html", ".htm":
			return "text/html"
		case ".json":
			return "application/json"
		case ".yaml", ".yml":
			return "text/yaml"
		case ".go", ".kt", ".kts", ".ts", ".tsx", ".js", ".jsx", ".py", ".rs", ".sql", ".sh", ".toml":
			return "text/plain"
		}
		if byExt := mime.TypeByExtension(ext); byExt != "" {
			if parsed, _, err := mime.ParseMediaType(byExt); err == nil && parsed != "" {
				return strings.ToLower(parsed)
			}
		}
	}
	if len(data) > 0 {
		detected := http.DetectContentType(data)
		if parsed, _, err := mime.ParseMediaType(detected); err == nil && parsed != "" {
			return strings.ToLower(parsed)
		}
	}
	return "application/octet-stream"
}

func classifyDocKind(doc api.Document, filename, mimeType string, data []byte) string {
	mt := strings.ToLower(strings.TrimSpace(mimeType))
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(filename)))
	if ext == "" {
		ext = strings.ToLower(filepath.Ext(strings.TrimSpace(doc.Title)))
	}

	if isRasterImageDoc(mt, ext) {
		return "image"
	}
	if isHTMLDocKind(doc, mt, ext) {
		return "html"
	}
	if isCodeDocKind(doc, mt, ext) {
		return "code"
	}
	if isMarkdownDocKind(doc, mt, ext) {
		return "markdown"
	}
	if len(data) == 0 {
		return "markdown"
	}
	if utf8.Valid(data) && !bytes.ContainsRune(data, 0) {
		return "markdown"
	}
	return "binary"
}

func isRasterImageDoc(mt, ext string) bool {
	if mt == "image/svg+xml" || ext == ".svg" {
		return false
	}
	switch mt {
	case "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp":
		return true
	}
	switch ext {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp":
		return true
	}
	return false
}

func isHTMLDocKind(doc api.Document, mt, ext string) bool {
	if mt == "text/html" || mt == "application/xhtml+xml" || strings.EqualFold(doc.Format, "html") {
		return true
	}
	return ext == ".html" || ext == ".htm"
}

func isCodeDocKind(doc api.Document, mt, ext string) bool {
	if strings.EqualFold(doc.Format, "code") {
		return true
	}
	switch ext {
	case ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
		".kt", ".kts", ".java", ".py", ".rs", ".c", ".h", ".cpp", ".hpp",
		".cs", ".rb", ".php", ".swift", ".json", ".yaml", ".yml", ".toml",
		".sql", ".sh", ".bash", ".zsh", ".css", ".scss", ".xml", ".svg",
		".proto", ".gradle", ".tf", ".ini", ".conf":
		return true
	}
	switch mt {
	case "application/json", "application/xml", "text/xml", "image/svg+xml",
		"text/css", "text/javascript", "application/javascript", "application/x-sh",
		"text/yaml", "application/yaml", "text/x-yaml":
		return true
	}
	return strings.HasPrefix(mt, "text/x-")
}

func isMarkdownDocKind(doc api.Document, mt, ext string) bool {
	if mt == "text/markdown" || mt == "text/x-markdown" ||
		strings.EqualFold(doc.Format, "markdown") ||
		strings.EqualFold(doc.RepresentationFormat, "markdown") {
		return true
	}
	return ext == ".md" || ext == ".markdown" || ext == ".mdx"
}

func truncateUTF8(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s, false
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut], true
}

func canonicalDocOriginTuple(u *url.URL) (string, string, bool) {
	if u == nil || u.Scheme == "" || u.Host == "" {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return "", "", false
	}
	port := u.Port()
	if port == "" {
		switch scheme {
		case "https":
			port = "443"
		case "http":
			port = "80"
		}
	}
	return scheme, host + ":" + port, true
}

// validateDocPreviewURL ensures a signed document preview URL uses an allowed
// scheme, contains no embedded userinfo, and matches the connected Linger host
// origin (failing closed when hostBaseURL is empty and blocking file://,
// javascript:, data:, linger://, and arbitrary external origins).
func validateDocPreviewURL(previewURL, hostBaseURL string, allowPlainHTTP bool) error {
	raw := strings.TrimSpace(previewURL)
	if raw == "" {
		return errors.New("corebridge: document preview URL is empty")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("corebridge: invalid document preview URL: %w", err)
	}
	if u.User != nil {
		return errors.New("corebridge: document preview URL must not contain userinfo")
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
	case "http":
		if !allowPlainHTTP {
			return errors.New("corebridge: document preview URL uses plain HTTP while TLS is required")
		}
	default:
		return fmt.Errorf("corebridge: document preview URL scheme %q is blocked", u.Scheme)
	}
	s1, h1, ok1 := canonicalDocOriginTuple(u)
	if !ok1 {
		return errors.New("corebridge: document preview URL is missing host")
	}
	trimmedBase := strings.TrimSpace(hostBaseURL)
	if trimmedBase == "" {
		return errors.New("corebridge: connected host base URL is required to validate document preview URL")
	}
	base, bErr := url.Parse(trimmedBase)
	if bErr != nil {
		return errors.New("corebridge: invalid connected host base URL")
	}
	if base.User != nil {
		return errors.New("corebridge: connected host base URL must not contain userinfo")
	}
	s2, h2, ok2 := canonicalDocOriginTuple(base)
	if !ok2 || s1 != s2 || h1 != h2 {
		return errors.New("corebridge: document preview URL does not match connected host origin")
	}
	return nil
}

func (r *Runtime) cacheDocBytes(cacheKey, contentType, filename string, data []byte) (string, error) {
	if r == nil || r.media == nil || len(data) == 0 {
		return "", errors.New("corebridge: media cache unavailable")
	}
	m := r.media
	contentSum := sha256.Sum256(data)
	sum := sha256.Sum256([]byte(cacheKey + "|" + hex.EncodeToString(contentSum[:])))
	key := "doc_" + hex.EncodeToString(sum[:16])

	ext := docCacheExtension(contentType, filename)
	unlock := m.acquireKeyLock(key)
	defer unlock()

	m.clearMu.RLock()
	startGen := m.gen
	dstPath := filepath.Join(m.dir, key+ext)
	if fi, err := os.Stat(dstPath); err == nil && !fi.IsDir() && fi.Size() == int64(len(data)) {
		m.clearMu.RUnlock()
		return dstPath, nil
	}
	if err := os.MkdirAll(m.dir, 0o700); err != nil {
		m.clearMu.RUnlock()
		return "", err
	}
	tmpFile, err := os.CreateTemp(m.dir, ".tmp-"+key+"-*")
	m.clearMu.RUnlock()
	if err != nil {
		return "", err
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Chmod(0o600)
	_, writeErr := tmpFile.Write(data)
	closeErr := tmpFile.Close()
	if writeErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		if writeErr != nil {
			return "", writeErr
		}
		return "", closeErr
	}

	m.clearMu.RLock()
	defer m.clearMu.RUnlock()
	if m.gen != startGen {
		_ = os.Remove(tmpPath)
		return "", errors.New("corebridge: media cache cleared during document write")
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	return dstPath, nil
}

func docCacheExtension(contentType, filename string) string {
	if ext := strings.ToLower(filepath.Ext(strings.TrimSpace(filename))); isSafeMediaExt(ext) {
		return ext
	}
	switch strings.ToLower(strings.TrimSpace(contentType)) {
	case "text/markdown", "text/x-markdown":
		return ".md"
	case "text/html":
		return ".html"
	case "application/json":
		return ".json"
	case "text/plain":
		return ".txt"
	default:
		return mediaExtension(contentType, filename)
	}
}

func (r *Runtime) upsertTreeDocsToCache(ctx context.Context, nodes []api.DocumentTreeNode) {
	cs := r.store.Cache()
	if cs == nil || len(nodes) == 0 {
		return
	}
	var docs []api.Document
	for _, n := range nodes {
		if n.Document != nil {
			docs = append(docs, *n.Document)
		}
	}
	if len(docs) > 0 {
		_ = cs.UpsertDocuments(ctx, docs)
	}
}

// --- Demo mode support for Library Docs actions (isolated from demo.go) ---

type demoDocsExtras struct {
	mu                sync.Mutex
	nextSeq           int
	docs              map[string]api.Document
	currentVersionIDs map[string]string
	contents          map[string][]byte
	mimes             map[string]string
	versions          map[string][]api.DocumentVersion
	verContents       map[string][]byte
	history           map[string][]api.DocumentHistoryEntry
	histContent       map[string][]byte
	comments          map[string][]api.DocumentCommentThread
	myTree            []api.DocumentTreeNode
	sharedTree        []api.DocumentTreeNode
	roomDocIDs        map[string][]string
}

var (
	demoDocsMu    sync.Mutex
	demoDocsStore = map[*demoState]*demoDocsExtras{}
)

func demoDocsFor(d *demoState) *demoDocsExtras {
	demoDocsMu.Lock()
	defer demoDocsMu.Unlock()
	ex, ok := demoDocsStore[d]
	if !ok {
		ex = newDemoDocsExtras(d)
		demoDocsStore[d] = ex
	}
	return ex
}

func generateDemoSwatchPNG() []byte {
	const w, h = 160, 100
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	swatches := []color.RGBA{
		{R: 0xFD, G: 0xFD, B: 0xFC, A: 0xFF}, // warm paper
		{R: 0x1A, G: 0x1A, B: 0x16, A: 0xFF}, // ink
		{R: 0x3D, G: 0x7D, B: 0x63, A: 0xFF}, // lake
		{R: 0xC8, G: 0x50, B: 0x28, A: 0xFF}, // sun
	}
	bandW := w / len(swatches)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			idx := x / bandW
			if idx >= len(swatches) {
				idx = len(swatches) - 1
			}
			img.SetRGBA(x, y, swatches[idx])
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

func newDemoDocsExtras(d *demoState) *demoDocsExtras {
	now := time.Now().UTC().Truncate(time.Minute)
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	scout := api.ActorRef{ID: "act_scout", TenantID: demoTenantID, Kind: "agent", DisplayName: "Scout"}

	mdV2 := "# Android Hybrid Architecture v2\n\n" +
		"Shared Go core (`mobile/corebridge`) over a compact C ABI with a native Jetpack Compose UI.\n\n" +
		"## Highlights\n\n" +
		"- **Single source of truth:** TeamHub REST + SSE stay in Go.\n" +
		"- **Zero GMS:** Offline QR decoding and self-signed SPKI pinning.\n" +
		"- **Town Paper tokens:** 0.5dp warm hairlines and tabular timestamps.\n\n" +
		"```go\nfunc Dispatch(actionJSON []byte) ([]byte, error)\n```\n"
	mdV1 := "# Android Hybrid Architecture v2 (Draft)\n\nInitial outline for the corebridge C ABI seam.\n"
	codeSrc := "package corebridge\n\nimport \"context\"\n\n// HealthCheck verifies the active host connection.\nfunc HealthCheck(ctx context.Context) error {\n\treturn ctx.Err()\n}\n"
	htmlSrc := "<!doctype html><html><head><meta charset=\"utf-8\"><style>" +
		"body{font-family:sans-serif;padding:16px;color:#1a1a16;background:#fdfdfc;}" +
		"h1{font-size:18px;margin:0 0 12px;}table{width:100%;border-collapse:collapse;}" +
		"th,td{text-align:left;padding:8px;border-bottom:1px solid #e6e6df;font-size:13px;}" +
		"</style></head><body><h1>Release Candidate Report</h1>" +
		"<table><tr><th>Target</th><th>Status</th><th>Size</th></tr>" +
		"<tr><td>arm64-v8a</td><td>16 KB Aligned</td><td>8.3 MB</td></tr>" +
		"<tr><td>Unit Tests</td><td>Passing</td><td>-race</td></tr></table></body></html>"
	pngBytes := generateDemoSwatchPNG()
	sharedMd := "# API Contract Notes\n\n- Every document endpoint preserves forward/backward compatibility.\n- Signed preview URLs are origin-pinned.\n"

	docArch := api.Document{
		ID: "doc_demo_arch", TenantID: demoTenantID, Title: "Mobile Architecture.md",
		Format: "markdown", RepresentationFormat: "markdown", Status: "active",
		CanEditNativeContent: true, CreatedAt: now.Add(-48 * time.Hour), UpdatedAt: now.Add(-10 * time.Minute),
	}
	docCode := api.Document{
		ID: "doc_demo_code", TenantID: demoTenantID, Title: "health_check.go",
		Format: "code", RepresentationFormat: "file", Status: "active",
		CreatedAt: now.Add(-24 * time.Hour), UpdatedAt: now.Add(-2 * time.Hour),
	}
	docImg := api.Document{
		ID: "doc_demo_swatch", TenantID: demoTenantID, Title: "town-palette.png",
		Format: "file", RepresentationFormat: "file", Status: "active",
		CreatedAt: now.Add(-18 * time.Hour), UpdatedAt: now.Add(-90 * time.Minute),
	}
	docHTML := api.Document{
		ID: "doc_demo_report", TenantID: demoTenantID, Title: "release-report.html",
		Format: "html", RepresentationFormat: "file", Status: "active",
		CreatedAt: now.Add(-12 * time.Hour), UpdatedAt: now.Add(-35 * time.Minute),
	}
	docShared := api.Document{
		ID: "doc_demo_shared_1", TenantID: demoTenantID, Title: "API Contract Notes.md",
		Format: "markdown", RepresentationFormat: "markdown", Status: "active",
		CanEditNativeContent: true, CreatedAt: now.Add(-36 * time.Hour), UpdatedAt: now.Add(-45 * time.Minute),
	}

	engFolder := "fold_demo_eng"
	designFolder := "fold_demo_design"
	sharedFolder := "fold_demo_shared"

	ex := &demoDocsExtras{
		nextSeq: 100,
		docs: map[string]api.Document{
			docArch.ID:   docArch,
			docCode.ID:   docCode,
			docImg.ID:    docImg,
			docHTML.ID:   docHTML,
			docShared.ID: docShared,
		},
		currentVersionIDs: map[string]string{
			docArch.ID:   "dv_demo_arch_2",
			docCode.ID:   "dv_demo_code_1",
			docImg.ID:    "dv_demo_swatch_1",
			docHTML.ID:   "dv_demo_report_1",
			docShared.ID: "dv_demo_shared_1",
		},
		contents: map[string][]byte{
			docArch.ID:   []byte(mdV2),
			docCode.ID:   []byte(codeSrc),
			docImg.ID:    pngBytes,
			docHTML.ID:   []byte(htmlSrc),
			docShared.ID: []byte(sharedMd),
		},
		mimes: map[string]string{
			docArch.ID:   "text/markdown",
			docCode.ID:   "text/plain",
			docImg.ID:    "image/png",
			docHTML.ID:   "text/html",
			docShared.ID: "text/markdown",
		},
		versions: map[string][]api.DocumentVersion{
			docArch.ID: {
				{ID: "dv_demo_arch_2", DocumentID: docArch.ID, VersionNumber: 2, Filename: docArch.Title, MediaType: "text/markdown", RepresentationFormat: "markdown", SizeBytes: int64(len(mdV2)), Source: "editor", CreatedAt: now.Add(-10 * time.Minute)},
				{ID: "dv_demo_arch_1", DocumentID: docArch.ID, VersionNumber: 1, Filename: docArch.Title, MediaType: "text/markdown", RepresentationFormat: "markdown", SizeBytes: int64(len(mdV1)), Source: "editor", CreatedAt: now.Add(-24 * time.Hour)},
			},
			docCode.ID: {
				{ID: "dv_demo_code_1", DocumentID: docCode.ID, VersionNumber: 1, Filename: docCode.Title, MediaType: "text/plain", RepresentationFormat: "file", SizeBytes: int64(len(codeSrc)), Source: "upload", CreatedAt: now.Add(-2 * time.Hour)},
			},
			docImg.ID: {
				{ID: "dv_demo_swatch_1", DocumentID: docImg.ID, VersionNumber: 1, Filename: docImg.Title, MediaType: "image/png", RepresentationFormat: "file", SizeBytes: int64(len(pngBytes)), Source: "upload", CreatedAt: now.Add(-90 * time.Minute)},
			},
			docHTML.ID: {
				{ID: "dv_demo_report_1", DocumentID: docHTML.ID, VersionNumber: 1, Filename: docHTML.Title, MediaType: "text/html", RepresentationFormat: "file", SizeBytes: int64(len(htmlSrc)), Source: "upload", CreatedAt: now.Add(-35 * time.Minute)},
			},
			docShared.ID: {
				{ID: "dv_demo_shared_1", DocumentID: docShared.ID, VersionNumber: 1, Filename: docShared.Title, MediaType: "text/markdown", RepresentationFormat: "markdown", SizeBytes: int64(len(sharedMd)), Source: "editor", CreatedAt: now.Add(-45 * time.Minute)},
			},
		},
		verContents: map[string][]byte{
			"dv_demo_arch_2":   []byte(mdV2),
			"dv_demo_arch_1":   []byte(mdV1),
			"dv_demo_code_1":   []byte(codeSrc),
			"dv_demo_swatch_1": pngBytes,
			"dv_demo_report_1": []byte(htmlSrc),
			"dv_demo_shared_1": []byte(sharedMd),
		},
		history: map[string][]api.DocumentHistoryEntry{
			docArch.ID: {
				{ID: "dh_demo_arch_2", DocumentID: docArch.ID, RevisionID: "rev_2", PersistedSeq: 8, Trigger: "checkpoint", CreatedBy: api.DocumentHistoryActor{ActorID: human.ID, DisplayName: human.DisplayName}, CreatedAt: now.Add(-10 * time.Minute)},
				{ID: "dh_demo_arch_1", DocumentID: docArch.ID, RevisionID: "rev_1", PersistedSeq: 3, Trigger: "autosave", CreatedBy: api.DocumentHistoryActor{ActorID: scout.ID, DisplayName: scout.DisplayName}, CreatedAt: now.Add(-24 * time.Hour)},
			},
		},
		histContent: map[string][]byte{
			"dh_demo_arch_2": []byte(mdV2),
			"dh_demo_arch_1": []byte(mdV1),
		},
		comments: map[string][]api.DocumentCommentThread{
			docArch.ID: {
				{
					ID: "dct_demo_1", DocumentID: docArch.ID, AnchorStatus: "attached", Resolved: false, CreatedBy: scout,
					Comments: []api.DocumentComment{
						{ID: "dc_demo_1", Body: "Should we include the 16 KB ELF alignment verification command here?", Author: scout, CreatedAt: now.Add(-30 * time.Minute), UpdatedAt: now.Add(-30 * time.Minute)},
					},
					CreatedAt: now.Add(-30 * time.Minute), UpdatedAt: now.Add(-30 * time.Minute),
				},
			},
		},
		myTree: []api.DocumentTreeNode{
			{ID: engFolder, NodeKind: "folder", SortKey: "01", Name: "Engineering", CreatedAt: now.Add(-48 * time.Hour), UpdatedAt: now},
			{ID: designFolder, NodeKind: "folder", SortKey: "02", Name: "Design", CreatedAt: now.Add(-24 * time.Hour), UpdatedAt: now},
			{ID: "node_demo_arch", NodeKind: "document", ParentID: strPtr(engFolder), SortKey: "03", DocumentID: docArch.ID, Document: &docArch, CreatedAt: docArch.CreatedAt, UpdatedAt: docArch.UpdatedAt},
			{ID: "node_demo_code", NodeKind: "document", ParentID: strPtr(engFolder), SortKey: "04", DocumentID: docCode.ID, Document: &docCode, CreatedAt: docCode.CreatedAt, UpdatedAt: docCode.UpdatedAt},
			{ID: "node_demo_swatch", NodeKind: "document", ParentID: strPtr(designFolder), SortKey: "05", DocumentID: docImg.ID, Document: &docImg, CreatedAt: docImg.CreatedAt, UpdatedAt: docImg.UpdatedAt},
			{ID: "node_demo_report", NodeKind: "document", SortKey: "06", DocumentID: docHTML.ID, Document: &docHTML, CreatedAt: docHTML.CreatedAt, UpdatedAt: docHTML.UpdatedAt},
		},
		sharedTree: []api.DocumentTreeNode{
			{ID: sharedFolder, NodeKind: "folder", SortKey: "01", Name: "Team Specs", CreatedAt: now.Add(-36 * time.Hour), UpdatedAt: now},
			{ID: "snode_demo_1", NodeKind: "document", ParentID: strPtr(sharedFolder), SortKey: "02", DocumentID: docShared.ID, Document: &docShared, CreatedAt: docShared.CreatedAt, UpdatedAt: docShared.UpdatedAt},
			{ID: "snode_demo_arch", NodeKind: "document", SortKey: "03", DocumentID: docArch.ID, Document: &docArch, CreatedAt: docArch.CreatedAt, UpdatedAt: docArch.UpdatedAt},
		},
		roomDocIDs: map[string][]string{},
	}

	// Seed room docs matching demo rooms and Room Inspector's "doc_demo_<roomID>" convention.
	if d != nil {
		d.mu.RLock()
		rooms := slices.Clone(d.rooms)
		d.mu.RUnlock()
		for _, rm := range rooms {
			if rm.Kind != "group" {
				continue
			}
			roomDocID := "doc_demo_" + rm.ID
			body := fmt.Sprintf("# %s Notes\n\nShared workspace notes for **%s**.\n\n- Track launch milestones\n- Review open approvals\n", rm.Name, rm.Name)
			rd := api.Document{
				ID: roomDocID, TenantID: demoTenantID, Title: rm.Name + " Notes.md",
				Format: "markdown", RepresentationFormat: "markdown", Status: "ready",
				CanEditNativeContent: true, CreatedAt: rm.CreatedAt, UpdatedAt: now,
			}
			ex.docs[roomDocID] = rd
			ex.contents[roomDocID] = []byte(body)
			ex.mimes[roomDocID] = "text/markdown"
			ex.versions[roomDocID] = []api.DocumentVersion{
				{ID: "dv_" + roomDocID, DocumentID: roomDocID, VersionNumber: 1, Filename: rd.Title, MediaType: "text/markdown", RepresentationFormat: "markdown", SizeBytes: int64(len(body)), Source: "editor", CreatedAt: now},
			}
			ex.currentVersionIDs[roomDocID] = "dv_" + roomDocID
			ex.verContents["dv_"+roomDocID] = []byte(body)
			ex.roomDocIDs[rm.ID] = []string{roomDocID, docArch.ID}
		}
	}

	return ex
}

func (d *demoState) docsTree(view, roomID string) DocsTreeDTO {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()

	cloneNodes := func(src []api.DocumentTreeNode) []api.DocumentTreeNode {
		out := make([]api.DocumentTreeNode, 0, len(src))
		for _, n := range src {
			cp := n
			if n.NodeKind == "document" && n.DocumentID != "" {
				if cur, ok := ex.docs[n.DocumentID]; ok {
					docCp := cur
					cp.Document = &docCp
				}
			}
			out = append(out, cp)
		}
		return out
	}

	switch view {
	case "shared":
		return DocsTreeDTO{
			View:      view,
			Nodes:     cloneNodes(ex.sharedTree),
			Documents: []api.Document{},
			Demo:      true,
		}
	case "room":
		ids := ex.roomDocIDs[roomID]
		docs := make([]api.Document, 0, len(ids))
		for _, id := range ids {
			if doc, ok := ex.docs[id]; ok {
				docs = append(docs, doc)
			}
		}
		return DocsTreeDTO{
			View:      view,
			RoomID:    roomID,
			Nodes:     []api.DocumentTreeNode{},
			Documents: docs,
			Demo:      true,
		}
	default:
		return DocsTreeDTO{
			View:      "my",
			Nodes:     cloneNodes(ex.myTree),
			Documents: []api.Document{},
			Demo:      true,
		}
	}
}

func (d *demoState) docsGet(docID string, cacheFn docCacheWriter) (DocDetailDTO, bool) {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	doc, ok := ex.docs[docID]
	if !ok {
		ex.mu.Unlock()
		return DocDetailDTO{}, false
	}
	raw := slices.Clone(ex.contents[docID])
	ct := ex.mimes[docID]
	versions := slices.Clone(ex.versions[docID])
	curVerID := ex.currentVersionIDs[docID]
	history := slices.Clone(ex.history[docID])
	threads := cloneDemoThreads(ex.comments[docID])
	ex.mu.Unlock()

	latestVerID := curVerID
	latestFilename := doc.Title
	if len(versions) > 0 {
		if latestVerID == "" {
			latestVerID = versions[0].ID
		}
		if versions[0].Filename != "" {
			latestFilename = versions[0].Filename
		}
	}
	content := buildDocContent(doc, ct, raw, latestVerID, latestFilename, "demo:"+docID+":"+latestVerID, cacheFn)
	docCp := doc
	return DocDetailDTO{
		DocID:            docID,
		Document:         &docCp,
		CurrentVersionID: latestVerID,
		Content:          &content,
		Versions:         nonNilSlice(versions),
		History:          nonNilSlice(history),
		Comments:         nonNilSlice(threads),
		Demo:             true,
	}, true
}

func (d *demoState) docsVersionContent(docID, versionID string, cacheFn docCacheWriter) (DocContentDTO, bool) {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	var (
		matchedDoc api.Document
		matchedVer api.DocumentVersion
		found      bool
	)
	for id, vers := range ex.versions {
		if docID != "" && id != docID {
			continue
		}
		for _, v := range vers {
			if v.ID == versionID {
				matchedVer = v
				matchedDoc = ex.docs[id]
				found = true
				break
			}
		}
		if found {
			break
		}
	}
	if !found {
		ex.mu.Unlock()
		return DocContentDTO{}, false
	}
	raw := slices.Clone(ex.verContents[versionID])
	if len(raw) == 0 {
		raw = slices.Clone(ex.contents[matchedDoc.ID])
	}
	ex.mu.Unlock()

	return buildDocContent(matchedDoc, matchedVer.MediaType, raw, versionID, matchedVer.Filename, "demo-ver:"+versionID, cacheFn), true
}

func (d *demoState) docsRestoreHistory(docID, historyID string) bool {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	doc, ok := ex.docs[docID]
	if !ok {
		return false
	}
	found := false
	for _, h := range ex.history[docID] {
		if h.ID == historyID {
			found = true
			break
		}
	}
	if !found {
		return false
	}
	if body, ok := ex.histContent[historyID]; ok && len(body) > 0 {
		ex.contents[docID] = slices.Clone(body)
	}
	doc.UpdatedAt = time.Now().UTC()
	ex.docs[docID] = doc
	return true
}

func (d *demoState) docsCreateComment(docID, body string) (api.DocumentCommentThread, bool) {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	if _, ok := ex.docs[docID]; !ok {
		return api.DocumentCommentThread{}, false
	}
	ex.nextSeq++
	now := time.Now().UTC()
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	th := api.DocumentCommentThread{
		ID:           fmt.Sprintf("dct_demo_%d", ex.nextSeq),
		DocumentID:   docID,
		AnchorStatus: "attached",
		Resolved:     false,
		CreatedBy:    human,
		Comments: []api.DocumentComment{
			{
				ID:        fmt.Sprintf("dc_demo_%d", ex.nextSeq),
				Body:      body,
				Author:    human,
				CreatedAt: now,
				UpdatedAt: now,
			},
		},
		CreatedAt: now,
		UpdatedAt: now,
	}
	ex.comments[docID] = append(ex.comments[docID], th)
	return th, true
}

func (d *demoState) docsReplyComment(threadID, body string) (api.DocumentComment, bool) {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	now := time.Now().UTC()
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	for docID, list := range ex.comments {
		for i := range list {
			if list[i].ID == threadID {
				ex.nextSeq++
				cm := api.DocumentComment{
					ID:        fmt.Sprintf("dc_demo_%d", ex.nextSeq),
					Body:      body,
					Author:    human,
					CreatedAt: now,
					UpdatedAt: now,
				}
				list[i].Comments = append(list[i].Comments, cm)
				list[i].UpdatedAt = now
				ex.comments[docID] = list
				return cm, true
			}
		}
	}
	return api.DocumentComment{}, false
}

func (d *demoState) docsSetCommentResolved(threadID string, resolved bool) (api.DocumentCommentThread, bool) {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	now := time.Now().UTC()
	for docID, list := range ex.comments {
		for i := range list {
			if list[i].ID == threadID {
				list[i].Resolved = resolved
				list[i].UpdatedAt = now
				ex.comments[docID] = list
				cp := list[i]
				cp.Comments = slices.Clone(list[i].Comments)
				return cp, true
			}
		}
	}
	return api.DocumentCommentThread{}, false
}

func (d *demoState) docsCreate(title string, parentID *string, reprFormat, initialContent string, editableFile bool) api.Document {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	ex.nextSeq++
	now := time.Now().UTC()
	id := fmt.Sprintf("doc_demo_%d", ex.nextSeq)
	if title == "" {
		title = "Untitled Note.md"
	} else if editableFile && (strings.EqualFold(reprFormat, "markdown") || strings.EqualFold(reprFormat, "md")) && filepath.Ext(title) == "" {
		title += ".md"
	}
	body := initialContent
	if body == "" {
		stem := strings.TrimSuffix(title, filepath.Ext(title))
		if stem == "" {
			stem = "Untitled Note"
		}
		body = fmt.Sprintf("# %s\n\nStart writing your note here.\n", stem)
	}
	doc := api.Document{
		ID:                   id,
		TenantID:             demoTenantID,
		Title:                title,
		Format:               reprFormat,
		RepresentationFormat: reprFormat,
		Status:               "active",
		CanEditNativeContent: true,
		CreatedAt:            now,
		UpdatedAt:            now,
	}
	ex.docs[id] = doc
	ex.contents[id] = []byte(body)
	ex.mimes[id] = "text/markdown"
	verID := fmt.Sprintf("dv_demo_%d", ex.nextSeq)
	ex.versions[id] = []api.DocumentVersion{
		{ID: verID, DocumentID: id, VersionNumber: 1, Filename: title, MediaType: "text/markdown", RepresentationFormat: reprFormat, SizeBytes: int64(len(body)), Source: "editor", CreatedAt: now},
	}
	ex.currentVersionIDs[id] = verID
	ex.verContents[verID] = []byte(body)
	docCp := doc
	ex.myTree = append([]api.DocumentTreeNode{{
		ID:         fmt.Sprintf("node_demo_%d", ex.nextSeq),
		NodeKind:   "document",
		ParentID:   parentID,
		SortKey:    "00",
		DocumentID: id,
		Document:   &docCp,
		CreatedAt:  now,
		UpdatedAt:  now,
	}}, ex.myTree...)
	return doc
}

func (d *demoState) docsSaveContent(docID, content, expectedVersionID string, cacheFn docCacheWriter) (api.Document, api.DocumentVersion, DocContentDTO, string, error) {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	doc, ok := ex.docs[docID]
	if !ok {
		ex.mu.Unlock()
		return api.Document{}, api.DocumentVersion{}, DocContentDTO{}, "NOT_FOUND", fmt.Errorf("corebridge: demo document %q not found", docID)
	}
	if strings.EqualFold(doc.Format, "blocknote") {
		ex.mu.Unlock()
		return api.Document{}, api.DocumentVersion{}, DocContentDTO{}, "EDIT_UNSUPPORTED", errors.New("corebridge: live collaborative documents must be edited on Desktop")
	}
	curVerID := ex.currentVersionIDs[docID]
	prevVersions := ex.versions[docID]
	if curVerID == "" && len(prevVersions) > 0 {
		curVerID = prevVersions[0].ID
	}
	if expectedVersionID != "" && curVerID != "" && curVerID != expectedVersionID {
		ex.mu.Unlock()
		return api.Document{}, api.DocumentVersion{}, DocContentDTO{}, "VERSION_CONFLICT", errors.New("document changed since you opened it; reload the latest version before saving")
	}

	nextVerNum := 1
	filename := doc.Title
	mediaType := ex.mimes[docID]
	reprFormat := doc.RepresentationFormat
	if reprFormat == "" {
		reprFormat = doc.Format
	}
	if len(prevVersions) > 0 {
		for _, v := range prevVersions {
			if v.VersionNumber >= nextVerNum {
				nextVerNum = v.VersionNumber + 1
			}
		}
		if prevVersions[0].Filename != "" {
			filename = prevVersions[0].Filename
		}
		if mediaType == "" && prevVersions[0].MediaType != "" {
			mediaType = prevVersions[0].MediaType
		}
		if reprFormat == "" && prevVersions[0].RepresentationFormat != "" {
			reprFormat = prevVersions[0].RepresentationFormat
		}
	}
	if mediaType == "" {
		mediaType = "text/markdown"
	}
	if reprFormat == "" {
		reprFormat = "markdown"
	}

	ex.nextSeq++
	now := time.Now().UTC()
	newVerID := fmt.Sprintf("dv_demo_%d", ex.nextSeq)
	raw := []byte(content)
	sum := sha256.Sum256(raw)
	newVer := api.DocumentVersion{
		ID:                   newVerID,
		DocumentID:           docID,
		VersionNumber:        nextVerNum,
		Filename:             filename,
		MediaType:            mediaType,
		RepresentationFormat: reprFormat,
		SizeBytes:            int64(len(raw)),
		SHA256:               hex.EncodeToString(sum[:]),
		Source:               "editor",
		CreatedAt:            now,
	}
	ex.versions[docID] = append([]api.DocumentVersion{newVer}, prevVersions...)
	ex.currentVersionIDs[docID] = newVerID
	ex.contents[docID] = slices.Clone(raw)
	ex.verContents[newVerID] = slices.Clone(raw)
	doc.UpdatedAt = now
	ex.docs[docID] = doc
	updateDemoTreeDoc(ex.myTree, doc)
	updateDemoTreeDoc(ex.sharedTree, doc)
	ex.mu.Unlock()

	contentDTO := buildDocContent(doc, mediaType, raw, newVerID, filename, "demo:"+docID+":"+newVerID, cacheFn)
	return doc, newVer, contentDTO, "", nil
}

func updateDemoTreeDoc(nodes []api.DocumentTreeNode, updated api.Document) {
	for i := range nodes {
		if nodes[i].DocumentID == updated.ID || (nodes[i].Document != nil && nodes[i].Document.ID == updated.ID) {
			cp := updated
			nodes[i].Document = &cp
			nodes[i].UpdatedAt = updated.UpdatedAt
		}
	}
}

func (d *demoState) docsUpdate(docID, title string) (api.Document, bool) {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	doc, ok := ex.docs[docID]
	if !ok {
		return api.Document{}, false
	}
	doc.Title = title
	doc.UpdatedAt = time.Now().UTC()
	ex.docs[docID] = doc
	return doc, true
}

func (d *demoState) docsDelete(docID string) bool {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	if _, ok := ex.docs[docID]; !ok {
		return false
	}
	delete(ex.docs, docID)
	delete(ex.currentVersionIDs, docID)
	delete(ex.contents, docID)
	delete(ex.mimes, docID)
	delete(ex.versions, docID)
	delete(ex.history, docID)
	delete(ex.comments, docID)
	ex.myTree = filterNodesWithoutDoc(ex.myTree, docID)
	ex.sharedTree = filterNodesWithoutDoc(ex.sharedTree, docID)
	for rid, ids := range ex.roomDocIDs {
		filtered := make([]string, 0, len(ids))
		for _, id := range ids {
			if id != docID {
				filtered = append(filtered, id)
			}
		}
		ex.roomDocIDs[rid] = filtered
	}
	return true
}

func (d *demoState) docsUpload(filename, reprFormat, mediaType string, parentID *string, data []byte) api.Document {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	ex.nextSeq++
	now := time.Now().UTC()
	id := fmt.Sprintf("doc_demo_%d", ex.nextSeq)
	doc := api.Document{
		ID:                   id,
		TenantID:             demoTenantID,
		Title:                filename,
		Format:               reprFormat,
		RepresentationFormat: reprFormat,
		Status:               "active",
		CreatedAt:            now,
		UpdatedAt:            now,
	}
	ex.docs[id] = doc
	ex.contents[id] = slices.Clone(data)
	ex.mimes[id] = mediaType
	verID := fmt.Sprintf("dv_demo_%d", ex.nextSeq)
	ex.versions[id] = []api.DocumentVersion{
		{ID: verID, DocumentID: id, VersionNumber: 1, Filename: filename, MediaType: mediaType, RepresentationFormat: reprFormat, SizeBytes: int64(len(data)), Source: "upload", CreatedAt: now},
	}
	ex.currentVersionIDs[id] = verID
	ex.verContents[verID] = slices.Clone(data)
	docCp := doc
	ex.myTree = append([]api.DocumentTreeNode{{
		ID:         fmt.Sprintf("node_demo_%d", ex.nextSeq),
		NodeKind:   "document",
		ParentID:   parentID,
		SortKey:    "00",
		DocumentID: id,
		Document:   &docCp,
		CreatedAt:  now,
		UpdatedAt:  now,
	}}, ex.myTree...)
	return doc
}

func (d *demoState) docsPreviewSession(docID, versionID string) (DocPreviewSessionDTO, bool) {
	ex := demoDocsFor(d)
	ex.mu.Lock()
	defer ex.mu.Unlock()
	var raw []byte
	resolvedVer := versionID
	if versionID != "" {
		raw = ex.verContents[versionID]
	}
	if len(raw) == 0 && docID != "" {
		raw = ex.contents[docID]
		if resolvedVer == "" && len(ex.versions[docID]) > 0 {
			resolvedVer = ex.versions[docID][0].ID
		}
	}
	if len(raw) == 0 {
		return DocPreviewSessionDTO{}, false
	}
	return DocPreviewSessionDTO{
		VersionID:  resolvedVer,
		PreviewURL: "https://demo.linger.local/v0/document-previews/" + resolvedVer + "/index.html",
		ExpiresAt:  time.Now().UTC().Add(15 * time.Minute),
		HTML:       string(raw),
		Demo:       true,
	}, true
}

func filterNodesWithoutDoc(nodes []api.DocumentTreeNode, docID string) []api.DocumentTreeNode {
	out := make([]api.DocumentTreeNode, 0, len(nodes))
	for _, n := range nodes {
		if n.DocumentID == docID || (n.Document != nil && n.Document.ID == docID) {
			continue
		}
		out = append(out, n)
	}
	return out
}

func cloneDemoThreads(src []api.DocumentCommentThread) []api.DocumentCommentThread {
	out := make([]api.DocumentCommentThread, len(src))
	for i, th := range src {
		cp := th
		cp.Comments = slices.Clone(th.Comments)
		out[i] = cp
	}
	return out
}
