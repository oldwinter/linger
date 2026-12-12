package corebridge

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"mime"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

const (
	maxAudioFetchBytes   = 64 * 1024 * 1024
	maxWikiDocBodyBytes  = 2 * 1024 * 1024
	maxActiveCapRoomScan = 20
)

// WikiLoadErrorsDTO reports per-endpoint partial failures during wiki.load / wiki.refresh.
type WikiLoadErrorsDTO struct {
	Wiki      string `json:"wiki,omitempty"`
	Graph     string `json:"graph,omitempty"`
	Documents string `json:"documents,omitempty"`
}

// WikiLoadResultDTO is returned by wiki.load and wiki.refresh.
type WikiLoadResultDTO struct {
	Wiki         *api.PersonalWiki  `json:"wiki,omitempty"`
	Graph        *api.WikiGraphData `json:"graph,omitempty"`
	Documents    []api.Document     `json:"documents"`
	PreviewCount int                `json:"preview_count,omitempty"`
	Refreshed    bool               `json:"refreshed,omitempty"`
	Errors       WikiLoadErrorsDTO  `json:"errors,omitempty"`
	Demo         bool               `json:"demo,omitempty"`
}

// WikiPageNeighborDTO summarizes a linked or backlinked neighbor node on a Wiki page.
type WikiPageNeighborDTO struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Category string `json:"category,omitempty"`
	Relation string `json:"relation,omitempty"` // "link" | "backlink"
}

// WikiPageResultDTO is returned by wiki.page with resolved preview/markdown content and neighbors.
type WikiPageResultDTO struct {
	ID          string                `json:"id"`
	Title       string                `json:"title"`
	Category    string                `json:"category,omitempty"`
	Description string                `json:"description,omitempty"`
	Path        string                `json:"path,omitempty"`
	Body        string                `json:"body"`
	FromPreview bool                  `json:"from_preview,omitempty"`
	Tags        []string              `json:"tags"`
	Links       []string              `json:"links"`
	Backlinks   []string              `json:"backlinks"`
	Neighbors   []WikiPageNeighborDTO `json:"neighbors"`
	PreviewKeys []string              `json:"preview_keys,omitempty"`
	Demo        bool                  `json:"demo,omitempty"`
}

// MemoryListResultDTO is returned by memory.list.
type MemoryListResultDTO struct {
	Items          []api.PersonalMemoryEntryC2 `json:"items"`
	NextCursor     *string                     `json:"next_cursor,omitempty"`
	ActiveCapture  *api.VoiceCapture           `json:"active_capture,omitempty"`
	ActiveRoomName string                      `json:"active_room_name,omitempty"`
	Demo           bool                        `json:"demo,omitempty"`
}

// MemoryEntryResultDTO is returned by memory.entry.
type MemoryEntryResultDTO struct {
	Entry api.PersonalMemoryEntryC2 `json:"entry"`
	Demo  bool                      `json:"demo,omitempty"`
}

// VoiceCaptureDetailDTO is returned by memory.capture.get.
type VoiceCaptureDetailDTO struct {
	Capture           api.VoiceCapture           `json:"capture"`
	Questions         []api.VoiceCaptureQuestion `json:"questions"`
	Transcripts       []api.VoiceTranscriptEvent `json:"transcripts"`
	PartialTranscript string                     `json:"partial_transcript,omitempty"`
	EventCursor       *string                    `json:"event_cursor,omitempty"`
	Demo              bool                       `json:"demo,omitempty"`
}

// VoiceCaptureTranscriptPollDTO is returned by memory.capture.transcript.
type VoiceCaptureTranscriptPollDTO struct {
	VoiceSessionID    string                     `json:"voice_session_id"`
	Capture           *api.VoiceCapture          `json:"capture,omitempty"`
	Items             []api.VoiceTranscriptEvent `json:"items"`
	PartialTranscript string                     `json:"partial_transcript,omitempty"`
	EventCursor       *string                    `json:"event_cursor,omitempty"`
	Incremental       bool                       `json:"incremental"`
	Reset             bool                       `json:"reset"`
	TotalCount        int                        `json:"total_count"`
	Demo              bool                       `json:"demo,omitempty"`
}

// VoiceCaptureMutationDTO is returned by memory.capture.stop and memory.capture.retry.
type VoiceCaptureMutationDTO struct {
	Capture api.VoiceCapture `json:"capture"`
	Demo    bool             `json:"demo,omitempty"`
}

// VoiceCaptureQuestionResultDTO is returned by memory.capture.ask and memory.capture.sendQuestionTask.
type VoiceCaptureQuestionResultDTO struct {
	Question api.VoiceCaptureQuestion `json:"question"`
	Demo     bool                     `json:"demo,omitempty"`
}

func (r *Runtime) dispatchWikiMemoryAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "wiki.load":
		data, code, err := r.handleWikiLoad(ctx, false)
		return data, code, true, err

	case "wiki.refresh":
		data, code, err := r.handleWikiRefresh(ctx)
		return data, code, true, err

	case "wiki.page":
		data, code, err := r.handleWikiPage(ctx, payload)
		return data, code, true, err

	case "memory.list":
		data, code, err := r.handleMemoryList(ctx, payload)
		return data, code, true, err

	case "memory.entry":
		data, code, err := r.handleMemoryEntry(ctx, payload)
		return data, code, true, err

	case "memory.capture.get":
		data, code, err := r.handleVoiceCaptureGet(ctx, payload)
		return data, code, true, err

	case "memory.capture.transcript":
		data, code, err := r.handleVoiceCaptureTranscript(ctx, payload)
		return data, code, true, err

	case "memory.capture.stop":
		data, code, err := r.handleVoiceCaptureStop(ctx, payload)
		return data, code, true, err

	case "memory.capture.retry":
		data, code, err := r.handleVoiceCaptureRetry(ctx, payload)
		return data, code, true, err

	case "memory.capture.ask":
		data, code, err := r.handleVoiceCaptureAsk(ctx, payload)
		return data, code, true, err

	case "memory.capture.sendQuestionTask":
		data, code, err := r.handleVoiceCaptureSendQuestionTask(ctx, payload)
		return data, code, true, err

	case "memory.capture.audio":
		data, code, err := r.handleVoiceCaptureAudio(ctx, payload)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

// --- Personal Wiki Handlers ---

func (r *Runtime) handleWikiLoad(ctx context.Context, refreshed bool) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return wikiMemoryDemoFor(d).loadWiki(refreshed), "", nil
	}
	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	res, err := loadWikiConcurrently(ctx, client, snap.TenantID, refreshed)
	if err != nil {
		return nil, "", err
	}
	return res, "", nil
}

func (r *Runtime) handleWikiRefresh(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return wikiMemoryDemoFor(d).refreshWiki(), "", nil
	}
	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	if _, err := client.RefreshPersonalWiki(ctx, snap.TenantID); err != nil {
		return nil, "", err
	}
	res, err := loadWikiConcurrently(ctx, client, snap.TenantID, true)
	if err != nil {
		return nil, "", err
	}
	return res, "", nil
}

func loadWikiConcurrently(
	ctx context.Context,
	client *api.Client,
	tenantID string,
	refreshed bool,
) (WikiLoadResultDTO, error) {
	var (
		wg       sync.WaitGroup
		wikiPtr  *api.PersonalWiki
		wikiErr  error
		graphPtr *api.WikiGraphData
		graphErr error
		docs     []api.Document
		docsErr  error
	)

	wg.Add(3)
	go func() {
		defer wg.Done()
		w, err := client.GetPersonalWiki(ctx, tenantID)
		if err != nil {
			wikiErr = err
			return
		}
		wikiPtr = &w
	}()
	go func() {
		defer wg.Done()
		g, err := client.GetPersonalWikiGraphData(ctx, tenantID)
		if err != nil {
			graphErr = err
			return
		}
		g.Nodes = nonNilSlice(g.Nodes)
		g.Edges = nonNilSlice(g.Edges)
		g.Types = nonNilSlice(g.Types)
		graphPtr = &g
	}()
	go func() {
		defer wg.Done()
		page, err := client.ListPersonalWikiDocuments(ctx, tenantID)
		if err != nil {
			docsErr = err
			return
		}
		docs = page.Items
	}()
	wg.Wait()

	if wikiErr != nil && graphErr != nil && docsErr != nil {
		return WikiLoadResultDTO{}, wikiErr
	}

	previewCount := 0
	if wikiPtr != nil && wikiPtr.LatestRefreshID != nil && strings.TrimSpace(*wikiPtr.LatestRefreshID) != "" {
		if prev, err := client.GetPersonalWikiPreview(ctx, tenantID, strings.TrimSpace(*wikiPtr.LatestRefreshID)); err == nil {
			previewCount = len(prev)
		}
	}

	var errs WikiLoadErrorsDTO
	if wikiErr != nil {
		errs.Wiki = api.PresentError(wikiErr)
	}
	if graphErr != nil {
		errs.Graph = api.PresentError(graphErr)
	}
	if docsErr != nil {
		errs.Documents = api.PresentError(docsErr)
	}

	return WikiLoadResultDTO{
		Wiki:         wikiPtr,
		Graph:        graphPtr,
		Documents:    nonNilSlice(docs),
		PreviewCount: previewCount,
		Refreshed:    refreshed,
		Errors:       errs,
	}, nil
}

func (r *Runtime) handleWikiPage(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		NodeID     string `json:"node_id,omitempty"`
		PageID     string `json:"page_id,omitempty"`
		DocumentID string `json:"document_id,omitempty"`
		Path       string `json:"path,omitempty"`
		RefreshID  string `json:"refresh_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	nodeID := strings.TrimSpace(p.NodeID)
	pageID := strings.TrimSpace(p.PageID)
	docID := strings.TrimSpace(p.DocumentID)
	path := strings.TrimSpace(p.Path)
	refreshID := strings.TrimSpace(p.RefreshID)

	lookupKey := firstNonEmpty(nodeID, pageID, path, docID)
	if lookupKey == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: wiki.page requires node_id, page_id, path, or document_id")
	}

	if d := r.demoRef(); d != nil {
		page, ok := wikiMemoryDemoFor(d).wikiPage(lookupKey, docID)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: wiki page %q not found", lookupKey)
		}
		return page, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	var (
		wg         sync.WaitGroup
		previewMap map[string]string
		graph      api.WikiGraphData
		hasGraph   bool
		docTitle   string
		docBody    string
	)

	wg.Add(2)
	go func() {
		defer wg.Done()
		if pm, err := client.GetPersonalWikiPreview(ctx, snap.TenantID, refreshID); err == nil {
			previewMap = pm
		}
	}()
	go func() {
		defer wg.Done()
		if g, err := client.GetPersonalWikiGraphData(ctx, snap.TenantID); err == nil {
			graph = g
			hasGraph = true
		}
	}()
	if docID != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if doc, err := client.GetDocument(ctx, docID); err == nil {
				docTitle = doc.Title
			}
			if raw, _, err := client.DownloadLatestDocument(ctx, docID); err == nil && len(raw) > 0 && len(raw) <= maxWikiDocBodyBytes {
				docBody = string(raw)
			}
		}()
	}
	wg.Wait()

	candidates := collectPageLookupCandidates(nodeID, pageID, path, docTitle, docID)
	var matchedNode *api.WikiGraphNode
	if hasGraph {
		matchedNode = findWikiNodeByCandidates(graph.Nodes, candidates)
	}

	previewKey, previewBody, foundPreview := findWikiPreviewMatch(previewMap, candidates, matchedNode)

	if matchedNode == nil && !foundPreview && strings.TrimSpace(docBody) == "" {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: wiki page %q not found", lookupKey)
	}

	res := WikiPageResultDTO{
		ID:          lookupKey,
		Title:       firstNonEmpty(docTitle, lookupKey),
		Path:        firstNonEmpty(previewKey, path),
		Tags:        []string{},
		Links:       []string{},
		Backlinks:   []string{},
		Neighbors:   []WikiPageNeighborDTO{},
		PreviewKeys: sortedMapKeys(previewMap),
	}

	if matchedNode != nil {
		res.ID = matchedNode.ID
		res.Title = firstNonEmpty(matchedNode.Title, res.Title)
		res.Category = matchedNode.Category
		res.Description = matchedNode.Description
		res.Tags = nonNilSlice(matchedNode.Tags)
		res.Links = nonNilSlice(matchedNode.Links)
		res.Backlinks = nonNilSlice(matchedNode.Backlinks)
		res.Body = matchedNode.Body
		res.Neighbors = resolveWikiNeighbors(graph.Nodes, matchedNode)
		if res.Path == "" {
			res.Path = matchedNode.ID
		}
	}

	if foundPreview && strings.TrimSpace(previewBody) != "" {
		res.Body = previewBody
		res.FromPreview = true
		if previewKey != "" {
			res.Path = previewKey
		}
	} else if strings.TrimSpace(res.Body) == "" && strings.TrimSpace(docBody) != "" {
		res.Body = docBody
	}

	return res, "", nil
}

// --- Memory & Voice Capture Handlers ---

func (r *Runtime) handleMemoryList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Kind   string `json:"kind,omitempty"`
		Limit  int    `json:"limit,omitempty"`
		Cursor string `json:"cursor,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	kind := strings.TrimSpace(p.Kind)
	limit := p.Limit
	if limit <= 0 {
		limit = 50
	}
	cursor := strings.TrimSpace(p.Cursor)

	if d := r.demoRef(); d != nil {
		return wikiMemoryDemoFor(d).listMemory(kind), "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	var (
		wg             sync.WaitGroup
		page           api.PersonalMemoryPageC2
		memErr         error
		activeCapture  *api.VoiceCapture
		activeRoomName string
	)

	wg.Add(2)
	go func() {
		defer wg.Done()
		page, memErr = client.ListPersonalMemoryC2(ctx, snap.TenantID, kind, limit, cursor)
	}()
	go func() {
		defer wg.Done()
		rooms := snap.Rooms
		if len(rooms) == 0 {
			if rp, err := client.ListRooms(ctx, snap.TenantID, maxActiveCapRoomScan, ""); err == nil {
				rooms = rp.Items
			}
		}
		maxRooms := len(rooms)
		if maxRooms > maxActiveCapRoomScan {
			maxRooms = maxActiveCapRoomScan
		}
		for i := 0; i < maxRooms; i++ {
			rm := rooms[i]
			vc, err := client.GetActiveVoiceCapture(ctx, rm.ID)
			if err == nil && strings.TrimSpace(vc.ID) != "" {
				cp := vc
				activeCapture = &cp
				activeRoomName = rm.Name
				break
			}
		}
	}()
	wg.Wait()

	if memErr != nil {
		return nil, "", memErr
	}
	return MemoryListResultDTO{
		Items:          nonNilSlice(page.Items),
		NextCursor:     page.NextCursor,
		ActiveCapture:  activeCapture,
		ActiveRoomName: activeRoomName,
	}, "", nil
}

func (r *Runtime) handleMemoryEntry(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		EntryID string `json:"entry_id,omitempty"`
		ID      string `json:"id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	entryID := firstNonEmpty(p.EntryID, p.ID)
	if entryID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: memory.entry requires entry_id")
	}

	if d := r.demoRef(); d != nil {
		entry, ok := wikiMemoryDemoFor(d).memoryEntry(entryID)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: memory entry %q not found", entryID)
		}
		return MemoryEntryResultDTO{Entry: entry, Demo: true}, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	entry, err := client.GetPersonalMemoryEntry(ctx, snap.TenantID, entryID)
	if err != nil {
		return nil, "", err
	}
	return MemoryEntryResultDTO{Entry: entry}, "", nil
}

func (r *Runtime) handleVoiceCaptureGet(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		CaptureID      string `json:"capture_id"`
		VoiceSessionID string `json:"voice_session_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	captureID := strings.TrimSpace(p.CaptureID)
	if captureID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: memory.capture.get requires capture_id")
	}

	if d := r.demoRef(); d != nil {
		detail, ok := wikiMemoryDemoFor(d).getVoiceCapture(captureID)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: voice capture %q not found", captureID)
		}
		return detail, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	vc, err := client.GetVoiceCapture(ctx, captureID)
	if err != nil {
		return nil, "", err
	}

	sessionID := firstNonEmpty(vc.VoiceSessionID, p.VoiceSessionID)
	var (
		wg          sync.WaitGroup
		questions   []api.VoiceCaptureQuestion
		transcripts []api.VoiceTranscriptEvent
		partial     string
		eventCursor *string
	)

	wg.Add(1)
	go func() {
		defer wg.Done()
		if qs, qErr := client.ListVoiceCaptureQuestions(ctx, captureID); qErr == nil {
			questions = qs
		}
	}()

	if sessionID != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if page, tErr := client.ListVoiceTranscriptEvents(ctx, sessionID, "", ""); tErr == nil {
				transcripts = page.Items
				eventCursor = page.EventCursor
				if page.PartialTranscript != nil {
					partial = *page.PartialTranscript
				}
			}
		}()
	}
	wg.Wait()

	return VoiceCaptureDetailDTO{
		Capture:           vc,
		Questions:         nonNilSlice(questions),
		Transcripts:       nonNilSlice(transcripts),
		PartialTranscript: partial,
		EventCursor:       eventCursor,
	}, "", nil
}

func (r *Runtime) handleVoiceCaptureTranscript(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		VoiceSessionID string `json:"voice_session_id,omitempty"`
		CaptureID      string `json:"capture_id,omitempty"`
		AfterEventID   string `json:"after_event_id,omitempty"`
		AfterUpdatedAt string `json:"after_updated_at,omitempty"`
		AfterID        string `json:"after_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	sessionID := strings.TrimSpace(p.VoiceSessionID)
	captureID := strings.TrimSpace(p.CaptureID)
	afterEventID := strings.TrimSpace(p.AfterEventID)
	afterUpdatedAt := strings.TrimSpace(p.AfterUpdatedAt)
	afterID := strings.TrimSpace(p.AfterID)
	if (afterUpdatedAt == "") != (afterID == "") {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: transcript cursor requires both after_updated_at and after_id")
	}
	if sessionID == "" && captureID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: memory.capture.transcript requires voice_session_id or capture_id")
	}

	if d := r.demoRef(); d != nil {
		return wikiMemoryDemoFor(d).pollTranscript(sessionID, captureID, firstNonEmpty(afterID, afterEventID)), "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	var capturePtr *api.VoiceCapture
	if sessionID == "" && captureID != "" {
		vc, err := client.GetVoiceCapture(ctx, captureID)
		if err != nil {
			return nil, "", err
		}
		capturePtr = &vc
		sessionID = strings.TrimSpace(vc.VoiceSessionID)
	}
	if sessionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: voice capture has no voice_session_id")
	}

	var wg sync.WaitGroup
	if captureID != "" && capturePtr == nil {
		wg.Go(func() {
			if vc, err := client.GetVoiceCapture(ctx, captureID); err == nil {
				capturePtr = &vc
			}
		})
	}
	page, trErr := client.ListVoiceTranscriptEvents(ctx, sessionID, afterUpdatedAt, afterID)
	wg.Wait()

	if trErr != nil {
		return nil, "", trErr
	}

	// TeamHub already filtered the page. Only older clients need local event-ID slicing.
	items, incremental, reset := page.Items, true, false
	if afterID == "" {
		items, incremental, reset = sliceTranscriptAfter(items, afterEventID)
	}
	partial := ""
	if page.PartialTranscript != nil {
		partial = *page.PartialTranscript
	}

	return VoiceCaptureTranscriptPollDTO{
		VoiceSessionID:    sessionID,
		Capture:           capturePtr,
		Items:             nonNilSlice(items),
		PartialTranscript: partial,
		EventCursor:       page.EventCursor,
		Incremental:       incremental,
		Reset:             reset,
		TotalCount:        len(page.Items),
	}, "", nil
}

func (r *Runtime) handleVoiceCaptureStop(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		CaptureID string `json:"capture_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	captureID := strings.TrimSpace(p.CaptureID)
	if captureID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: memory.capture.stop requires capture_id")
	}

	if d := r.demoRef(); d != nil {
		vc, ok := wikiMemoryDemoFor(d).stopCapture(captureID)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: voice capture %q not found", captureID)
		}
		return VoiceCaptureMutationDTO{Capture: vc, Demo: true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	vc, err := client.StopVoiceCapture(ctx, captureID)
	if err != nil {
		return nil, "", err
	}
	return VoiceCaptureMutationDTO{Capture: vc}, "", nil
}

func (r *Runtime) handleVoiceCaptureRetry(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		CaptureID string `json:"capture_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	captureID := strings.TrimSpace(p.CaptureID)
	if captureID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: memory.capture.retry requires capture_id")
	}

	if d := r.demoRef(); d != nil {
		vc, ok := wikiMemoryDemoFor(d).retryCapture(captureID)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: voice capture %q not found", captureID)
		}
		return VoiceCaptureMutationDTO{Capture: vc, Demo: true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	vc, err := client.RetryVoiceCaptureTranscript(ctx, captureID)
	if err != nil {
		return nil, "", err
	}
	return VoiceCaptureMutationDTO{Capture: vc}, "", nil
}

func (r *Runtime) handleVoiceCaptureAsk(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		CaptureID string `json:"capture_id"`
		Question  string `json:"question"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	captureID := strings.TrimSpace(p.CaptureID)
	question := strings.TrimSpace(p.Question)
	if captureID == "" || question == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: memory.capture.ask requires capture_id and question")
	}

	if d := r.demoRef(); d != nil {
		q := wikiMemoryDemoFor(d).askQuestion(captureID, question)
		return VoiceCaptureQuestionResultDTO{Question: q, Demo: true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	q, err := client.AskVoiceCaptureQuestion(ctx, captureID, question)
	if err != nil {
		return nil, "", err
	}
	return VoiceCaptureQuestionResultDTO{Question: q}, "", nil
}

func (r *Runtime) handleVoiceCaptureSendQuestionTask(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		CaptureID  string `json:"capture_id"`
		QuestionID string `json:"question_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	captureID := strings.TrimSpace(p.CaptureID)
	questionID := strings.TrimSpace(p.QuestionID)
	if captureID == "" || questionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: memory.capture.sendQuestionTask requires capture_id and question_id")
	}

	if d := r.demoRef(); d != nil {
		q, ok := wikiMemoryDemoFor(d).sendQuestionTask(captureID, questionID)
		if !ok {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: question %q not found", questionID)
		}
		return VoiceCaptureQuestionResultDTO{Question: q, Demo: true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	q, err := client.SendVoiceCaptureQuestionTask(ctx, captureID, questionID)
	if err != nil {
		return nil, "", err
	}
	return VoiceCaptureQuestionResultDTO{Question: q}, "", nil
}

func (r *Runtime) handleVoiceCaptureAudio(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		VersionID              string `json:"version_id,omitempty"`
		AudioDocumentVersionID string `json:"audio_document_version_id,omitempty"`
		ForceRefresh           bool   `json:"force_refresh,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	versionID := firstNonEmpty(p.VersionID, p.AudioDocumentVersionID)
	if versionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: memory.capture.audio requires version_id")
	}

	if r.hasDemo() {
		res, err := r.writeDemoAudioToCache(versionID, p.ForceRefresh)
		if err != nil {
			return nil, "ACTION_FAILED", err
		}
		return res, "", nil
	}

	return r.fetchVoiceCaptureAudio(ctx, versionID, p.ForceRefresh)
}

func (r *Runtime) fetchVoiceCaptureAudio(ctx context.Context, versionID string, forceRefresh bool) (MediaFetchResult, string, error) {
	client := r.store.Client()
	if client == nil {
		return MediaFetchResult{}, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	m := r.media
	if m == nil {
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: media cache unavailable")
	}

	snap := r.store.Snapshot()
	scopeKey := strings.TrimRight(strings.TrimSpace(snap.ActiveEndpoint), "/")
	if scopeKey == "" {
		scopeKey = strings.TrimRight(strings.TrimSpace(client.BaseURL()), "/")
	}
	sum := sha256.Sum256([]byte("voice-capture-audio\x00" + scopeKey + "\x00" + versionID))
	key := hex.EncodeToString(sum[:])

	unlock := m.acquireKeyLock(key)
	defer unlock()

	metaDir := filepath.Join(m.dir, "meta")
	metaPath := filepath.Join(metaDir, key+".meta")

	m.clearMu.RLock()
	startGen := m.gen
	var prevPath string
	if existing, ok := m.findCachedLocked(key, metaPath); ok {
		if !forceRefresh {
			m.clearMu.RUnlock()
			return existing, "", nil
		}
		prevPath = existing.Path
	}
	m.clearMu.RUnlock()

	raw, contentType, err := client.DownloadDocumentVersion(ctx, versionID)
	if err != nil {
		return MediaFetchResult{}, "", err
	}
	if len(raw) == 0 {
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: empty audio version response")
	}
	if len(raw) > maxAudioFetchBytes {
		return MediaFetchResult{}, "ACTION_FAILED", fmt.Errorf("corebridge: audio asset exceeds %d bytes", maxAudioFetchBytes)
	}

	contentType = strings.TrimSpace(contentType)
	if mediaType, _, pErr := mime.ParseMediaType(contentType); pErr == nil && mediaType != "" {
		contentType = mediaType
	}
	if contentType == "" {
		contentType = "audio/ogg"
	}
	ext := audioMediaExtension(contentType, "/v0/document-versions/"+url.PathEscape(versionID)+"/content")
	return writeCachedBytes(m, key, ext, contentType, raw, startGen, prevPath, metaDir, metaPath)
}

func (r *Runtime) writeDemoAudioToCache(versionID string, forceRefresh bool) (MediaFetchResult, error) {
	m := r.media
	if m == nil {
		return MediaFetchResult{}, errors.New("corebridge: media cache unavailable")
	}
	sum := sha256.Sum256([]byte("demo-voice-capture-audio\x00" + versionID))
	key := hex.EncodeToString(sum[:])

	unlock := m.acquireKeyLock(key)
	defer unlock()

	metaDir := filepath.Join(m.dir, "meta")
	metaPath := filepath.Join(metaDir, key+".meta")

	m.clearMu.RLock()
	startGen := m.gen
	var prevPath string
	if existing, ok := m.findCachedLocked(key, metaPath); ok {
		if !forceRefresh {
			m.clearMu.RUnlock()
			return existing, nil
		}
		prevPath = existing.Path
	}
	m.clearMu.RUnlock()

	wav := synthesizeDemoToneWAV(16000, 1200)
	res, _, err := writeCachedBytes(m, key, ".wav", "audio/wav", wav, startGen, prevPath, metaDir, metaPath)
	return res, err
}

func writeCachedBytes(
	m *mediaCache,
	key, ext, contentType string,
	raw []byte,
	startGen uint64,
	prevPath, metaDir, metaPath string,
) (MediaFetchResult, string, error) {
	dstPath := filepath.Join(m.dir, key+ext)

	m.clearMu.RLock()
	if m.gen != startGen {
		m.clearMu.RUnlock()
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: media cache cleared during fetch")
	}
	if err := os.MkdirAll(m.dir, 0o700); err != nil {
		m.clearMu.RUnlock()
		return MediaFetchResult{}, "ACTION_FAILED", fmt.Errorf("corebridge: create media cache dir: %w", err)
	}
	tmpFile, err := os.CreateTemp(m.dir, ".tmp-"+key+"-*")
	m.clearMu.RUnlock()
	if err != nil {
		return MediaFetchResult{}, "ACTION_FAILED", err
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Chmod(0o600)
	_, writeErr := tmpFile.Write(raw)
	closeErr := tmpFile.Close()
	if writeErr != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", writeErr
	}
	if closeErr != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", closeErr
	}

	m.clearMu.RLock()
	defer m.clearMu.RUnlock()
	if m.gen != startGen {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: media cache cleared during fetch")
	}
	if err := os.MkdirAll(metaDir, 0o700); err != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", fmt.Errorf("corebridge: create media meta dir: %w", err)
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, "ACTION_FAILED", err
	}
	if prevPath != "" && prevPath != dstPath {
		_ = os.Remove(prevPath)
	}
	metaTmp := metaPath + ".tmp"
	if wErr := os.WriteFile(metaTmp, []byte(contentType+"\n"+ext), 0o600); wErr == nil {
		_ = os.Rename(metaTmp, metaPath)
	}
	return MediaFetchResult{
		Path:   dstPath,
		Mime:   contentType,
		Bytes:  int64(len(raw)),
		Cached: false,
	}, "", nil
}

func audioMediaExtension(contentType, rawURL string) string {
	switch strings.ToLower(strings.TrimSpace(contentType)) {
	case "audio/wav", "audio/x-wav", "audio/wave":
		return ".wav"
	case "audio/ogg", "application/ogg", "audio/opus":
		return ".ogg"
	case "audio/mpeg", "audio/mp3":
		return ".mp3"
	case "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/aac":
		return ".m4a"
	case "audio/webm":
		return ".webm"
	case "audio/flac":
		return ".flac"
	default:
		return mediaExtension(contentType, rawURL)
	}
}

// synthesizeDemoToneWAV builds a valid 16-bit mono PCM RIFF/WAVE recording with a
// gentle two-note chime so Android MediaPlayer plays cleanly in demo mode.
func synthesizeDemoToneWAV(sampleRate, durationMs int) []byte {
	numSamples := (sampleRate * durationMs) / 1000
	dataSize := numSamples * 2
	var buf bytes.Buffer
	buf.Grow(44 + dataSize)

	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataSize))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // PCM
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // mono
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate*2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(dataSize))

	half := numSamples / 2
	for i := 0; i < numSamples; i++ {
		t := float64(i) / float64(sampleRate)
		freq := 440.0
		localIdx := i
		localLen := half
		if i >= half {
			freq = 554.37
			localIdx = i - half
			localLen = numSamples - half
		}
		env := math.Sin(math.Pi * float64(localIdx) / float64(max(1, localLen)))
		sample := int16(math.Sin(2*math.Pi*freq*t) * env * 6500)
		_ = binary.Write(&buf, binary.LittleEndian, sample)
	}
	return buf.Bytes()
}

// --- Resolution Helpers ---

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func collectPageLookupCandidates(values ...string) []string {
	seen := map[string]struct{}{}
	var out []string
	add := func(s string) {
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			return
		}
		if _, ok := seen[trimmed]; !ok {
			seen[trimmed] = struct{}{}
			out = append(out, trimmed)
		}
		noExt := strings.TrimSuffix(trimmed, ".md")
		if noExt != trimmed && noExt != "" {
			if _, ok := seen[noExt]; !ok {
				seen[noExt] = struct{}{}
				out = append(out, noExt)
			}
		}
	}
	for _, v := range values {
		add(v)
	}
	return out
}

func findWikiNodeByCandidates(nodes []api.WikiGraphNode, candidates []string) *api.WikiGraphNode {
	for _, cand := range candidates {
		for i := range nodes {
			if nodes[i].ID == cand || strings.EqualFold(nodes[i].ID, cand) {
				cp := nodes[i]
				return &cp
			}
		}
	}
	for _, cand := range candidates {
		for i := range nodes {
			if strings.EqualFold(nodes[i].Title, cand) {
				cp := nodes[i]
				return &cp
			}
		}
	}
	return nil
}

func findWikiPreviewMatch(
	previewMap map[string]string,
	candidates []string,
	node *api.WikiGraphNode,
) (string, string, bool) {
	if len(previewMap) == 0 {
		return "", "", false
	}
	expanded := append([]string(nil), candidates...)
	if node != nil {
		expanded = append(expanded, node.ID, node.Title)
	}
	for _, cand := range expanded {
		trimmed := strings.TrimSpace(cand)
		if trimmed == "" {
			continue
		}
		if body, ok := previewMap[trimmed]; ok {
			return trimmed, body, true
		}
		withExt := trimmed
		if !strings.HasSuffix(strings.ToLower(withExt), ".md") {
			withExt += ".md"
		}
		if body, ok := previewMap[withExt]; ok {
			return withExt, body, true
		}
		noExt := strings.TrimSuffix(trimmed, ".md")
		if body, ok := previewMap[noExt]; ok {
			return noExt, body, true
		}
	}
	// Case-insensitive exact or .md-trimmed lookup
	for _, cand := range expanded {
		normCand := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(cand), ".md"))
		if normCand == "" {
			continue
		}
		for k, body := range previewMap {
			normKey := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(k), ".md"))
			if normKey == normCand {
				return k, body, true
			}
		}
	}
	return "", "", false
}

func resolveWikiNeighbors(allNodes []api.WikiGraphNode, node *api.WikiGraphNode) []WikiPageNeighborDTO {
	if node == nil {
		return []WikiPageNeighborDTO{}
	}
	byID := make(map[string]api.WikiGraphNode, len(allNodes))
	for _, n := range allNodes {
		byID[n.ID] = n
	}
	seen := make(map[string]struct{}, len(node.Links)+len(node.Backlinks))
	out := make([]WikiPageNeighborDTO, 0, len(node.Links)+len(node.Backlinks))
	appendNeighbor := func(id, relation string) {
		clean := strings.TrimSpace(id)
		if clean == "" || clean == node.ID {
			return
		}
		if _, ok := seen[clean]; ok {
			return
		}
		seen[clean] = struct{}{}
		title := clean
		cat := ""
		if target, ok := byID[clean]; ok {
			title = firstNonEmpty(target.Title, clean)
			cat = target.Category
		}
		out = append(out, WikiPageNeighborDTO{
			ID:       clean,
			Title:    title,
			Category: cat,
			Relation: relation,
		})
	}
	for _, id := range node.Links {
		appendNeighbor(id, "link")
	}
	for _, id := range node.Backlinks {
		appendNeighbor(id, "backlink")
	}
	return out
}

func sortedMapKeys(m map[string]string) []string {
	if len(m) == 0 {
		return nil
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

func sliceTranscriptAfter(items []api.VoiceTranscriptEvent, afterEventID string) ([]api.VoiceTranscriptEvent, bool, bool) {
	if afterEventID == "" {
		return items, false, true
	}
	lastMatch := -1
	for i, ev := range items {
		if ev.EventID == afterEventID || ev.ID == afterEventID {
			lastMatch = i
		}
	}
	if lastMatch < 0 {
		return items, false, true
	}
	if lastMatch+1 >= len(items) {
		return []api.VoiceTranscriptEvent{}, true, false
	}
	return items[lastMatch+1:], true, false
}

// --- Isolated Demo State (avoids modifying shared demo.go) ---

var (
	wikiMemoryDemoRegistryMu sync.Mutex
	wikiMemoryDemoRegistry   = map[*demoState]*wikiMemoryDemoState{}
)

type wikiMemoryDemoState struct {
	mu               sync.Mutex
	wiki             api.PersonalWiki
	graph            api.WikiGraphData
	wikiDocs         []api.Document
	wikiPreview      map[string]string
	memoryEntries    []api.PersonalMemoryEntryC2
	capture          api.VoiceCapture
	captureRoomName  string
	transcripts      []api.VoiceTranscriptEvent
	extraTranscripts []api.VoiceTranscriptEvent
	partial          string
	questions        []api.VoiceCaptureQuestion
	nextSeq          int
}

func wikiMemoryDemoFor(d *demoState) *wikiMemoryDemoState {
	wikiMemoryDemoRegistryMu.Lock()
	defer wikiMemoryDemoRegistryMu.Unlock()
	if existing, ok := wikiMemoryDemoRegistry[d]; ok {
		return existing
	}
	created := newWikiMemoryDemoState()
	wikiMemoryDemoRegistry[d] = created
	return created
}

func newWikiMemoryDemoState() *wikiMemoryDemoState {
	now := time.Now().UTC().Truncate(time.Minute)
	refreshID := "ref_demo_7"
	wikiID := "wiki_demo_1"
	revID := "rev_demo_7"
	recoveryNeeded := "needed"
	audioVer := "dv_demo_rec_1"
	speakerAlex := "Alex"
	speakerScout := "Scout"
	speakerOps := "Release Ops"
	taskSent := "Verify 16 KB page alignment before release cut"
	sentMsg := "msg_demo_task_1"

	nodes := []api.WikiGraphNode{
		{
			ID:          "projects/hybrid-v2",
			Title:       "Hybrid v2 Mobile",
			Category:    "Project",
			Description: "Shared Go corebridge with native Jetpack Compose Android shell",
			Body:        "# Hybrid v2 Mobile\n\nArchitecture splits state, auth, and SSE sync into `mobile/corebridge` while rendering native Compose screens.\n\n## Milestones\n- Wave 1: Live runs, snooze, host switcher, search\n- Wave 2: Markdown, attachments, 12 Decision Cards, Room Inspector\n- Wave 3: Personal Wiki graph & Memory Voice Captures",
			Tags:        []string{"android", "compose", "corebridge"},
			Links:       []string{"topics/town-paper", "topics/offline-cache", "sessions/release-sync"},
			Backlinks:   []string{"contacts/alex", "clients/acme-launch"},
			Size:        1500,
		},
		{
			ID:          "topics/town-paper",
			Title:       "Town Paper Design",
			Category:    "Topic",
			Description: "Warm olive-ivory and matte-obsidian achromatic UI tokens",
			Body:        "# Town Paper Design\n\nEliminates tinted surfaces in favor of crisp `0.5dp` hairlines, tabular numerals, and botanical entity swatches.\n\n> Keep accent ink calm and let status dots carry urgency.",
			Tags:        []string{"design", "typography"},
			Links:       []string{"projects/hybrid-v2"},
			Backlinks:   []string{"projects/hybrid-v2"},
			Size:        950,
		},
		{
			ID:          "topics/offline-cache",
			Title:       "SQLite FTS5 & Media Cache",
			Category:    "Topic",
			Description: "Authenticated on-disk cache with atomic writes and instant clear",
			Body:        "# SQLite FTS5 & Media Cache\n\nAll authenticated images, decision screenshots, and recorded meeting audio live under the corebridge media cache with SHA-256 keyed atomic renames.",
			Tags:        []string{"sqlite", "cache", "security"},
			Links:       []string{"projects/hybrid-v2"},
			Backlinks:   []string{"projects/hybrid-v2", "sessions/release-sync"},
			Size:        1100,
		},
		{
			ID:          "sessions/release-sync",
			Title:       "Release Sync W49",
			Category:    "Session",
			Description: "Weekly release readiness review for Android arm64-v8a",
			Body:        "# Release Sync W49\n\n- Verified `DT_SONAME` on `liblingercore.so`\n- Confirmed 16 KB ELF `PT_LOAD` page alignment\n- Agreed to ship Personal Wiki graph and Voice Capture Q&A in Wave 3",
			Tags:        []string{"release", "meeting"},
			Links:       []string{"topics/offline-cache"},
			Backlinks:   []string{"projects/hybrid-v2", "contacts/alex"},
			Size:        820,
		},
		{
			ID:          "contacts/alex",
			Title:       "Alex Rivera",
			Category:    "Contact",
			Description: "Mobile architecture lead and release owner",
			Body:        "# Alex Rivera\n\nOwns mobile client parity and coordinates specialist agents in **Acme Launch**.",
			Tags:        []string{"team", "owner"},
			Links:       []string{"projects/hybrid-v2", "sessions/release-sync"},
			Size:        640,
		},
		{
			ID:          "clients/acme-launch",
			Title:       "Acme Launch",
			Category:    "Client",
			Description: "Primary customer rollout workspace",
			Body:        "# Acme Launch\n\nTargeting zero-GMS offline QR pairing and reliable meeting capture review on Android 15 devices.",
			Tags:        []string{"launch", "rollout"},
			Links:       []string{"projects/hybrid-v2"},
			Size:        740,
		},
	}

	edges := []api.WikiGraphEdge{
		{Source: "projects/hybrid-v2", Target: "topics/town-paper", Kind: "link", Strength: 0.92},
		{Source: "projects/hybrid-v2", Target: "topics/offline-cache", Kind: "link", Strength: 0.88},
		{Source: "projects/hybrid-v2", Target: "sessions/release-sync", Kind: "link", Strength: 0.84},
		{Source: "sessions/release-sync", Target: "topics/offline-cache", Kind: "link", Strength: 0.75},
		{Source: "contacts/alex", Target: "projects/hybrid-v2", Kind: "mention", Strength: 0.65},
		{Source: "contacts/alex", Target: "sessions/release-sync", Kind: "mention", Strength: 0.60},
		{Source: "clients/acme-launch", Target: "projects/hybrid-v2", Kind: "mention", Strength: 0.70},
	}

	wikiDocs := make([]api.Document, 0, len(nodes))
	for i, n := range nodes {
		wikiDocs = append(wikiDocs, api.Document{
			ID:                   fmt.Sprintf("doc_wiki_demo_%d", i+1),
			TenantID:             demoTenantID,
			Title:                n.ID,
			Format:               "markdown",
			RepresentationFormat: "markdown",
			Status:               "active",
			CreatedAt:            now.Add(-time.Duration(i+1) * 6 * time.Hour),
			UpdatedAt:            now.Add(-time.Duration(i) * 45 * time.Minute),
		})
	}

	summaryPath := "timeline/meetings/vc_demo_1.md"
	dailyDate1 := now.Format("2006-01-02")
	dailyDate2 := now.Add(-24 * time.Hour).Format("2006-01-02")

	entries := []api.PersonalMemoryEntryC2{
		{
			ID:        "mem_demo_meet_1",
			Kind:      "meeting",
			Title:     "Release Sync Meeting",
			Summary:   "Reviewed Android 16 KB ELF alignment, Wiki graph pan/zoom gestures, and meeting Q&A task handoff.",
			Content:   "# Release Sync Meeting\n\n## Key Decisions\n1. Ship Personal Wiki interactive Knowledge Graph with category filters and accessible node chips.\n2. Keep Meeting Audio playback local through `memory.capture.audio` cache.\n3. Allow one-tap **Send to Task** directly from Meeting Q&A.\n\n## Action Items\n- [x] Verify `liblingercore.so` SONAME and 16 KB alignment\n- [ ] Complete Wave 3 parity verification gate",
			Date:      &dailyDate1,
			Path:      summaryPath,
			UpdatedAt: now.Add(-18 * time.Minute),
			Meeting: &api.MemoryMeetingFiles{
				CaptureID:            "vc_demo_1",
				RecordingDocumentID:  "doc_demo_rec_1",
				RecordingFilename:    "release-sync-demo.wav",
				RecordingVersionID:   audioVer,
				StartedAt:            now.Add(-42 * time.Minute),
				SummaryPath:          &summaryPath,
				SummaryReady:         true,
				TranscriptDocumentID: "doc_demo_tr_1",
				TranscriptVersionID:  "dv_demo_tr_1",
			},
		},
		{
			ID:        "mem_demo_daily_1",
			Kind:      "daily",
			Title:     "Daily Journal " + dailyDate1,
			Summary:   "Ported Wave 3 Personal Wiki & Memory views; verified race-free corebridge tests.",
			Content:   "# Daily Journal (" + dailyDate1 + ")\n\n### Highlights\n- Wired `wiki.load`, `wiki.refresh`, and `wiki.page` actions into corebridge.\n- Added interactive pan/zoom Knowledge Graph canvas with golden-angle force layout.\n- Verified live Voice Capture transcript polling and Q&A task conversion.\n\n### Next\n- Run full `--verify-apk` gate on arm64-v8a debug build.",
			Date:      &dailyDate1,
			Path:      "timeline/daily/" + dailyDate1 + ".md",
			UpdatedAt: now.Add(-2 * time.Hour),
		},
		{
			ID:        "mem_demo_weekly_1",
			Kind:      "weekly",
			Title:     "Weekly Digest W49",
			Summary:   "Closed Wave 2 Chat fidelity and started Wave 3 Work & Library depth.",
			Content:   "# Weekly Digest W49\n\nStrong momentum across Hybrid v2:\n- **Chat**: Markdown, image lightbox, reactions, pins, threads, and 12 Decision Cards landed.\n- **Room Admin**: Inspector, archive, and custom sidebar sections shipped.\n- **Library**: Global search live; Personal Wiki & Memory journals rolling out.",
			Path:      "timeline/weekly/2026-W49.md",
			UpdatedAt: now.Add(-20 * time.Hour),
		},
		{
			ID:        "mem_demo_daily_2",
			Kind:      "daily",
			Title:     "Daily Journal " + dailyDate2,
			Summary:   "Fixed LocalizedContextProvider Activity wrapping and verified ELF SONAME checks.",
			Content:   "# Daily Journal (" + dailyDate2 + ")\n\nResolved host `Activity` context unwrapping so system share sheets and result launchers always find their owner.",
			Date:      &dailyDate2,
			Path:      "timeline/daily/" + dailyDate2 + ".md",
			UpdatedAt: now.Add(-26 * time.Hour),
		},
	}

	capture := api.VoiceCapture{
		ID:                       "vc_demo_1",
		VoiceSessionID:           "vs_demo_cap_1",
		RoomID:                   "room_acme",
		Status:                   "recording",
		RequestedStartOffsetMs:   0,
		AudioDocumentVersionID:   &audioVer,
		TranscriptRecoveryStatus: &recoveryNeeded,
		GapCount:                 1,
		GapDurationMs:            1400,
		CreatedAt:                now.Add(-42 * time.Minute),
		UpdatedAt:                now.Add(-1 * time.Minute),
	}

	transcripts := []api.VoiceTranscriptEvent{
		{
			ID:             "vt_demo_1",
			EventID:        "ve_demo_1",
			VoiceSessionID: capture.VoiceSessionID,
			Kind:           "final",
			Lane:           "mic",
			SpeakerID:      &speakerAlex,
			StartOffsetMs:  1200,
			EndOffsetMs:    5400,
			Text:           "Let's confirm the Wave 3 checklist for Personal Wiki and Memory before cutting the debug APK.",
			AcceptedAt:     now.Add(-5 * time.Minute),
			UpdatedAt:      now.Add(-5 * time.Minute),
		},
		{
			ID:             "vt_demo_2",
			EventID:        "ve_demo_2",
			VoiceSessionID: capture.VoiceSessionID,
			Kind:           "final",
			Lane:           "remote",
			SpeakerID:      &speakerOps,
			StartOffsetMs:  6100,
			EndOffsetMs:    11800,
			Text:           "arm64-v8a liblingercore.so passes 16 KB page alignment and DT_SONAME verification cleanly.",
			AcceptedAt:     now.Add(-3 * time.Minute),
			UpdatedAt:      now.Add(-3 * time.Minute),
		},
		{
			ID:             "vt_demo_3",
			EventID:        "ve_demo_3",
			VoiceSessionID: capture.VoiceSessionID,
			Kind:           "final",
			Lane:           "remote",
			SpeakerID:      &speakerScout,
			StartOffsetMs:  12400,
			EndOffsetMs:    17900,
			Text:           "Knowledge Graph preview markdown is indexed and meeting Q&A can dispatch follow-up tasks directly.",
			AcceptedAt:     now.Add(-2 * time.Minute),
			UpdatedAt:      now.Add(-2 * time.Minute),
		},
	}

	extraTranscripts := []api.VoiceTranscriptEvent{
		{
			ID:             "vt_demo_4",
			EventID:        "ve_demo_4",
			VoiceSessionID: capture.VoiceSessionID,
			Kind:           "final",
			Lane:           "mic",
			SpeakerID:      &speakerAlex,
			StartOffsetMs:  19000,
			EndOffsetMs:    23800,
			Text:           "Great — keep MediaPlayer cleanup tied to DisposableEffect so dismissing the sheet releases audio immediately.",
			AcceptedAt:     now.Add(-30 * time.Second),
			UpdatedAt:      now.Add(-30 * time.Second),
		},
	}

	questions := []api.VoiceCaptureQuestion{
		{
			ID:             "vq_demo_1",
			Kind:           "question",
			Question:       "What Wave 3 library features are ready for release?",
			Answer:         "Personal Wiki Knowledge Graph with pan/zoom and page markdown detail, plus Memory journals, live Voice Capture transcript, audio playback, and Q&A task handoff.",
			Answered:       true,
			CutoffOffsetMs: 17900,
			CreatedAt:      now.Add(-2 * time.Minute),
		},
		{
			ID:             "vq_demo_2",
			Kind:           "question",
			Question:       "Did the Android native library pass ELF checks?",
			Answer:         "Yes — arm64-v8a liblingercore.so passed both 16 KB PT_LOAD alignment and DT_SONAME checks.",
			Answered:       true,
			CutoffOffsetMs: 11800,
			TaskTitle:      &taskSent,
			SentMessageID:  &sentMsg,
			CreatedAt:      now.Add(-4 * time.Minute),
		},
	}

	return &wikiMemoryDemoState{
		wiki: api.PersonalWiki{
			ID:                  &wikiID,
			TenantID:            demoTenantID,
			OwnerActorID:        "act_alex",
			State:               "ready",
			PublishedGeneration: 7,
			CurrentRevisionID:   &revID,
			LatestRefreshID:     &refreshID,
			CreatedAt:           timePtr(now.Add(-72 * time.Hour)),
			UpdatedAt:           &now,
		},
		graph: api.WikiGraphData{
			Root:        "Personal Knowledge Graph",
			GeneratedAt: now.Format(time.RFC3339),
			Types:       []string{"Project", "Topic", "Session", "Contact", "Client"},
			Nodes:       nodes,
			Edges:       edges,
		},
		wikiDocs: wikiDocs,
		wikiPreview: map[string]string{
			"projects/hybrid-v2.md": nodes[0].Body + "\n\n_Preview synced from latest knowledge refresh._",
		},
		memoryEntries:    entries,
		capture:          capture,
		captureRoomName:  "Acme Launch",
		transcripts:      transcripts,
		extraTranscripts: extraTranscripts,
		partial:          "Tracking live audio segments and waiting for final speaker turn...",
		questions:        questions,
		nextSeq:          10,
	}
}

func (d *wikiMemoryDemoState) loadWiki(refreshed bool) WikiLoadResultDTO {
	d.mu.Lock()
	defer d.mu.Unlock()
	wk := d.wiki
	gr := api.WikiGraphData{
		Root:        d.graph.Root,
		GeneratedAt: d.graph.GeneratedAt,
		Types:       append([]string(nil), d.graph.Types...),
		Nodes:       append([]api.WikiGraphNode(nil), d.graph.Nodes...),
		Edges:       append([]api.WikiGraphEdge(nil), d.graph.Edges...),
	}
	return WikiLoadResultDTO{
		Wiki:         &wk,
		Graph:        &gr,
		Documents:    append([]api.Document(nil), d.wikiDocs...),
		PreviewCount: len(d.wikiPreview),
		Refreshed:    refreshed,
		Demo:         true,
	}
}

func (d *wikiMemoryDemoState) refreshWiki() WikiLoadResultDTO {
	d.mu.Lock()
	now := time.Now().UTC()
	d.wiki.PublishedGeneration++
	d.wiki.State = "ready"
	d.wiki.UpdatedAt = &now
	d.graph.GeneratedAt = now.Format(time.RFC3339)
	d.mu.Unlock()
	return d.loadWiki(true)
}

func (d *wikiMemoryDemoState) wikiPage(lookupKey, docID string) (WikiPageResultDTO, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()

	docTitle := ""
	if docID != "" {
		for _, doc := range d.wikiDocs {
			if doc.ID == docID {
				docTitle = doc.Title
				break
			}
		}
	}
	candidates := collectPageLookupCandidates(lookupKey, docTitle, docID)
	node := findWikiNodeByCandidates(d.graph.Nodes, candidates)
	previewKey, previewBody, foundPreview := findWikiPreviewMatch(d.wikiPreview, candidates, node)
	if node == nil && !foundPreview {
		return WikiPageResultDTO{}, false
	}
	res := WikiPageResultDTO{
		ID:          lookupKey,
		Title:       firstNonEmpty(docTitle, lookupKey),
		Path:        previewKey,
		Tags:        []string{},
		Links:       []string{},
		Backlinks:   []string{},
		Neighbors:   []WikiPageNeighborDTO{},
		PreviewKeys: sortedMapKeys(d.wikiPreview),
		Demo:        true,
	}
	if node != nil {
		res.ID = node.ID
		res.Title = firstNonEmpty(node.Title, res.Title)
		res.Category = node.Category
		res.Description = node.Description
		res.Body = node.Body
		res.Tags = nonNilSlice(node.Tags)
		res.Links = nonNilSlice(node.Links)
		res.Backlinks = nonNilSlice(node.Backlinks)
		res.Neighbors = resolveWikiNeighbors(d.graph.Nodes, node)
		if res.Path == "" {
			res.Path = node.ID
		}
	}
	if foundPreview && strings.TrimSpace(previewBody) != "" {
		res.Body = previewBody
		res.FromPreview = true
	}
	return res, true
}

func (d *wikiMemoryDemoState) listMemory(kind string) MemoryListResultDTO {
	d.mu.Lock()
	defer d.mu.Unlock()
	var filtered []api.PersonalMemoryEntryC2
	for _, e := range d.memoryEntries {
		if kind == "" || strings.EqualFold(e.Kind, kind) {
			filtered = append(filtered, e)
		}
	}
	cp := d.capture
	return MemoryListResultDTO{
		Items:          nonNilSlice(filtered),
		ActiveCapture:  &cp,
		ActiveRoomName: d.captureRoomName,
		Demo:           true,
	}
}

func (d *wikiMemoryDemoState) memoryEntry(entryID string) (api.PersonalMemoryEntryC2, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, e := range d.memoryEntries {
		if e.ID == entryID {
			return e, true
		}
	}
	return api.PersonalMemoryEntryC2{}, false
}

func (d *wikiMemoryDemoState) getVoiceCapture(captureID string) (VoiceCaptureDetailDTO, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.capture.ID != captureID {
		return VoiceCaptureDetailDTO{}, false
	}
	cursor := ""
	if len(d.transcripts) > 0 {
		cursor = d.transcripts[len(d.transcripts)-1].EventID
	}
	var cursorPtr *string
	if cursor != "" {
		cursorPtr = &cursor
	}
	return VoiceCaptureDetailDTO{
		Capture:           d.capture,
		Questions:         append([]api.VoiceCaptureQuestion(nil), d.questions...),
		Transcripts:       append([]api.VoiceTranscriptEvent(nil), d.transcripts...),
		PartialTranscript: d.partial,
		EventCursor:       cursorPtr,
		Demo:              true,
	}, true
}

func (d *wikiMemoryDemoState) pollTranscript(sessionID, captureID, afterEventID string) VoiceCaptureTranscriptPollDTO {
	d.mu.Lock()
	defer d.mu.Unlock()

	if (d.capture.Status == "recording" || d.capture.Status == "active") && len(d.extraTranscripts) > 0 && afterEventID != "" {
		next := d.extraTranscripts[0]
		d.extraTranscripts = d.extraTranscripts[1:]
		next.AcceptedAt = time.Now().UTC()
		next.UpdatedAt = next.AcceptedAt
		d.transcripts = append(d.transcripts, next)
		if len(d.extraTranscripts) == 0 {
			d.partial = "Waiting for next speaker turn..."
		}
	}

	items, incremental, reset := sliceTranscriptAfter(d.transcripts, afterEventID)
	cp := d.capture
	var cursorPtr *string
	if len(d.transcripts) > 0 {
		c := d.transcripts[len(d.transcripts)-1].EventID
		cursorPtr = &c
	}
	resolvedSession := firstNonEmpty(sessionID, d.capture.VoiceSessionID)
	return VoiceCaptureTranscriptPollDTO{
		VoiceSessionID:    resolvedSession,
		Capture:           &cp,
		Items:             nonNilSlice(items),
		PartialTranscript: d.partial,
		EventCursor:       cursorPtr,
		Incremental:       incremental,
		Reset:             reset,
		TotalCount:        len(d.transcripts),
		Demo:              true,
	}
}

func (d *wikiMemoryDemoState) stopCapture(captureID string) (api.VoiceCapture, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.capture.ID != captureID {
		return api.VoiceCapture{}, false
	}
	d.capture.Status = "completed"
	d.capture.UpdatedAt = time.Now().UTC()
	d.partial = ""
	return d.capture, true
}

func (d *wikiMemoryDemoState) retryCapture(captureID string) (api.VoiceCapture, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.capture.ID != captureID {
		return api.VoiceCapture{}, false
	}
	recovered := "completed"
	d.capture.TranscriptRecoveryStatus = &recovered
	d.capture.GapCount = 0
	d.capture.GapDurationMs = 0
	d.capture.UpdatedAt = time.Now().UTC()
	return d.capture, true
}

func (d *wikiMemoryDemoState) askQuestion(captureID, question string) api.VoiceCaptureQuestion {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.nextSeq++
	q := api.VoiceCaptureQuestion{
		ID:             fmt.Sprintf("vq_demo_%d", d.nextSeq),
		Kind:           "question",
		Question:       question,
		Answer:         "Based on the meeting transcript: " + question + " — confirmed as part of the Wave 3 Hybrid v2 rollout.",
		Answered:       true,
		CutoffOffsetMs: 18000,
		CreatedAt:      time.Now().UTC(),
	}
	d.questions = append([]api.VoiceCaptureQuestion{q}, d.questions...)
	return q
}

func (d *wikiMemoryDemoState) sendQuestionTask(captureID, questionID string) (api.VoiceCaptureQuestion, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := range d.questions {
		if d.questions[i].ID == questionID {
			d.nextSeq++
			title := "Follow-up: " + d.questions[i].Question
			msgID := fmt.Sprintf("msg_demo_task_%d", d.nextSeq)
			d.questions[i].TaskTitle = &title
			d.questions[i].SentMessageID = &msgID
			return d.questions[i], true
		}
	}
	return api.VoiceCaptureQuestion{}, false
}
