package corebridge

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/state"
)

const (
	defaultSearchLimit = 30
	liveSearchLimit    = 25

	searchSourceLive    = "live"
	searchSourceOffline = "offline_cache"
)

// SearchHitDTO is one merged global search match returned by search.query.
type SearchHitDTO struct {
	Kind      string     `json:"kind"`   // message | room | document | work_item | routine | pocket_note
	Source    string     `json:"source"` // live | offline_cache
	EntityID  string     `json:"entity_id"`
	RoomID    string     `json:"room_id,omitempty"`
	RoomName  string     `json:"room_name,omitempty"`
	Title     string     `json:"title"`
	Snippet   string     `json:"snippet,omitempty"`
	CreatedAt *time.Time `json:"created_at,omitempty"`
}

// SearchResultsDTO is the search.query response: live TeamHub hits first, then
// offline FTS5 cache hits that the live search did not already return.
type SearchResultsDTO struct {
	Query        string         `json:"query"`
	Results      []SearchHitDTO `json:"results"`
	LiveSearched bool           `json:"live_searched"`
	LiveError    string         `json:"live_error,omitempty"`
}

// globalSearchClient is the TeamHub surface search.query needs; *api.Client implements it.
type globalSearchClient interface {
	SearchTenantMessages(ctx context.Context, tenantID, query string, limit int) (api.MessageSearchPage, error)
	SearchLibraryDocuments(ctx context.Context, query string, limit int) (api.DocumentPage, error)
}

func (r *Runtime) globalSearch(ctx context.Context, query string, limit int) (SearchResultsDTO, error) {
	q := strings.TrimSpace(query)
	out := SearchResultsDTO{Query: q, Results: []SearchHitDTO{}}
	if q == "" {
		return out, nil
	}
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	if d := r.demoRef(); d != nil {
		out.Results = d.search(q, limit)
		out.LiveSearched = true
		return out, nil
	}

	var offline []SearchHitDTO
	session := r.store.SessionFor(ctx)
	if cs := session.Cache; cs != nil {
		hits, err := cs.Search(ctx, q, limit)
		if err != nil {
			return out, err
		}
		offline = offlineSearchHits(hits)
	}

	var live []SearchHitDTO
	snap := r.store.Snapshot()
	if client := session.Client; client != nil && snap.Online && snap.Phase == state.PhaseConnected {
		out.LiveSearched = true
		live, out.LiveError = liveSearch(ctx, client, session.TenantID, q)
	}
	if session.Generation != r.store.OutboxSession().Generation {
		return SearchResultsDTO{}, context.Canceled
	}
	out.Results = mergeSearchHits(live, offline, limit)
	return out, nil
}

// liveSearch queries TeamHub messages and Library documents in parallel. The
// error string is reported only when every live query failed to return hits.
func liveSearch(ctx context.Context, client globalSearchClient, tenantID, q string) ([]SearchHitDTO, string) {
	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		msgHits []SearchHitDTO
		docHits []SearchHitDTO
		errs    []string
	)
	if tenantID != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			page, err := client.SearchTenantMessages(ctx, tenantID, q, liveSearchLimit)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs = append(errs, api.PresentError(err))
				return
			}
			for _, hit := range page.Items {
				created := hit.Message.CreatedAt
				msgHits = append(msgHits, SearchHitDTO{
					Kind:      "message",
					Source:    searchSourceLive,
					EntityID:  hit.Message.ID,
					RoomID:    hit.Room.ID,
					RoomName:  hit.Room.Name,
					Title:     hit.Message.Author.DisplayName,
					Snippet:   hit.Message.RawMessage,
					CreatedAt: &created,
				})
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		page, err := client.SearchLibraryDocuments(ctx, q, liveSearchLimit)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			errs = append(errs, api.PresentError(err))
			return
		}
		for _, doc := range page.Items {
			updated := doc.UpdatedAt
			docHits = append(docHits, SearchHitDTO{
				Kind:      "document",
				Source:    searchSourceLive,
				EntityID:  doc.ID,
				Title:     doc.Title,
				Snippet:   documentFormatLabel(doc),
				CreatedAt: &updated,
			})
		}
	}()
	wg.Wait()

	hits := append(msgHits, docHits...)
	if len(hits) == 0 && len(errs) > 0 {
		return hits, strings.Join(errs, "; ")
	}
	return hits, ""
}

func documentFormatLabel(doc api.Document) string {
	if f := strings.TrimSpace(doc.Format); f != "" {
		return f
	}
	return strings.TrimSpace(doc.RepresentationFormat)
}

func offlineSearchHits(hits []cache.SearchResult) []SearchHitDTO {
	out := make([]SearchHitDTO, 0, len(hits))
	for _, h := range hits {
		out = append(out, SearchHitDTO{
			Kind:     h.EntityType,
			Source:   searchSourceOffline,
			EntityID: h.EntityID,
			RoomID:   h.RoomID,
			Title:    h.Title,
			Snippet:  h.Snippet,
		})
	}
	return out
}

// mergeSearchHits keeps live hits first, then up to limit offline hits whose
// entity the live search did not already return.
func mergeSearchHits(live, offline []SearchHitDTO, limit int) []SearchHitDTO {
	seen := make(map[string]struct{}, len(live)+len(offline))
	out := make([]SearchHitDTO, 0, len(live)+len(offline))
	add := func(h SearchHitDTO) bool {
		if h.EntityID != "" {
			key := h.Kind + ":" + h.EntityID
			if _, dup := seen[key]; dup {
				return false
			}
			seen[key] = struct{}{}
		}
		out = append(out, h)
		return true
	}
	for _, h := range live {
		add(h)
	}
	added := 0
	for _, h := range offline {
		if limit > 0 && added >= limit {
			break
		}
		if add(h) {
			added++
		}
	}
	return out
}

// search matches demo rooms and messages by case-insensitive substring.
func (d *demoState) search(q string, limit int) []SearchHitDTO {
	needle := strings.ToLower(q)
	d.mu.RLock()
	defer d.mu.RUnlock()
	out := []SearchHitDTO{}
	for _, rm := range d.rooms {
		if len(out) >= limit {
			return out
		}
		desc := ""
		if rm.Description != nil {
			desc = *rm.Description
		}
		if strings.Contains(strings.ToLower(rm.Name), needle) || strings.Contains(strings.ToLower(desc), needle) {
			out = append(out, SearchHitDTO{
				Kind: "room", Source: searchSourceLive, EntityID: rm.ID, RoomID: rm.ID,
				RoomName: rm.Name, Title: rm.Name, Snippet: desc,
			})
		}
	}
	for _, rm := range d.rooms {
		for _, m := range d.messages[rm.ID] {
			if len(out) >= limit {
				return out
			}
			if !strings.Contains(strings.ToLower(m.RawMessage), needle) {
				continue
			}
			created := m.CreatedAt
			out = append(out, SearchHitDTO{
				Kind: "message", Source: searchSourceLive, EntityID: m.ID, RoomID: rm.ID,
				RoomName: rm.Name, Title: m.Author.DisplayName, Snippet: m.RawMessage, CreatedAt: &created,
			})
		}
	}
	return out
}

// setParticipation mirrors rooms.setParticipation for the demo room list.
func (d *demoState) setParticipation(roomID, status string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			st := status
			d.rooms[i].Participation = &st
			return
		}
	}
}
