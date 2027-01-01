package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
)

// OutboxKindEdgeHandoff identifies Scenario E offline handoff notes queued
// for automatic relay to full Another Me when the paired Desktop reconnects.
const OutboxKindEdgeHandoff = "edge_handoff.another_me"

type edgeHandoffPayload struct {
	TenantID string `json:"tenant_id"`
	Question string `json:"question"`
	Markdown string `json:"markdown"`
}

type edgeHandoffJob struct {
	IdempotencyKey string
	Payload        edgeHandoffPayload
	Attempts       int
}

// EdgeModel returns the active on-device EdgeModel runtime manager.
func (s *AppStore) EdgeModel() *edgemodel.EdgeModel {
	if s == nil {
		return nil
	}
	return s.edgeModel
}

// SetEdgeAIPreferences persists updated on-device Edge AI configuration and
// applies it immediately to the runtime.
func (s *AppStore) SetEdgeAIPreferences(edge config.EdgeAIPreferences) error {
	p := s.effectivePreferences()
	p.EdgeAI = config.NormalizeEdgeAIPreferences(edge)
	return s.UpdatePreferences(p)
}

// SetEdgeAIEnabled toggles the opt-in On-Device Small Models feature.
func (s *AppStore) SetEdgeAIEnabled(enabled bool) error {
	p := s.effectivePreferences()
	edge := config.NormalizeEdgeAIPreferences(p.EdgeAI)
	edge.Enabled = enabled
	p.EdgeAI = edge
	return s.UpdatePreferences(p)
}

// ProbeEdgeBridge probes the configured loopback local model bridge and refreshes UI state.
func (s *AppStore) ProbeEdgeBridge(ctx context.Context) edgemodel.EngineStatus {
	st := s.edgeModel.ProbeBridge(ctx)
	if cs := s.CacheFor(ctx); cs != nil {
		s.attachCacheEmbedder(cs)
	}
	s.notify()
	return st
}

// LoadEdgeModel loads a mini-model profile in the mobile catalog within active guardrails.
func (s *AppStore) LoadEdgeModel(id edgemodel.ModelID) error {
	err := s.edgeModel.LoadModel(id)
	s.notify()
	return err
}

// UnloadEdgeModel unloads a mini-model profile back to ready state.
func (s *AppStore) UnloadEdgeModel(id edgemodel.ModelID) error {
	err := s.edgeModel.UnloadModel(id)
	s.notify()
	return err
}

// ReindexCacheEmbeddings computes/refreshes compact quantized vectors for every
// cached entity in SQLite and updates CacheStats.
func (s *AppStore) ReindexCacheEmbeddings(ctx context.Context) (int, error) {
	cs := s.CacheFor(ctx)
	if cs == nil {
		return 0, nil
	}
	s.attachCacheEmbedder(cs)
	n, err := cs.ReindexEmbeddings(ctx)
	if err != nil {
		return 0, err
	}
	s.mu.RLock()
	statsGuard := s.snapshotCacheStatsGuardLocked(cs)
	s.mu.RUnlock()
	if st, sErr := cs.Stats(ctx); sErr == nil {
		s.mu.Lock()
		s.applyCacheStatsIfCurrentLocked(statsGuard, st)
		s.mu.Unlock()
	}
	s.notify()
	return n, nil
}

func (s *AppStore) attachCacheEmbedder(cs *cache.Store) {
	if cs == nil || s.edgeModel == nil {
		return
	}
	em := s.edgeModel
	cs.SetEmbedder(em.EmbeddingModelID(), func(text string) []float32 {
		v, err := em.EmbedText(context.Background(), text)
		if err != nil {
			return nil
		}
		return v
	})
}

// AskOfflineEmergency answers a question strictly grounded in local SQLite cached
// Memory, Wiki, Routines, Documents, Work Items, and Pocket Notes (Scenario E).
func (s *AppStore) AskOfflineEmergency(ctx context.Context, question string) (edgemodel.EmergencyAnswer, error) {
	return s.AskOfflineEmergencyWithSource(ctx, question, "")
}

// AskOfflineEmergencyWithSource answers a question grounded in local SQLite cache,
// optionally prioritizing a structured entity category ("memory", "wiki", "routine", "pocket_note").
func (s *AppStore) AskOfflineEmergencyWithSource(ctx context.Context, question, sourceHint string) (edgemodel.EmergencyAnswer, error) {
	q := strings.TrimSpace(question)
	if q == "" {
		return edgemodel.EmergencyAnswer{}, nil
	}
	grounding := s.gatherLocalGrounding(ctx, q, strings.ToLower(strings.TrimSpace(sourceHint)))
	return s.edgeModel.AnswerOfflineEmergency(ctx, q, grounding)
}

func (s *AppStore) gatherLocalGrounding(ctx context.Context, query, sourceHint string) []edgemodel.GroundingItem {
	var out []edgemodel.GroundingItem
	seen := map[string]struct{}{}
	add := func(item edgemodel.GroundingItem) {
		key := item.SourceType + ":" + item.SourceID
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, item)
	}

	cs := s.CacheFor(ctx)
	if cs != nil {
		qVec, _ := s.edgeModel.EmbedText(ctx, query)
		if hits, err := cs.HybridSearch(ctx, query, qVec, 10); err == nil {
			// Prioritize matching sourceHint or personal knowledge entities first.
			for _, pass := range []bool{true, false} {
				for _, h := range hits {
					isCore := (sourceHint != "" && h.EntityType == sourceHint) ||
						(sourceHint == "" && (h.EntityType == "memory" || h.EntityType == "wiki" || h.EntityType == "routine" || h.EntityType == "pocket_note"))
					if isCore != pass {
						continue
					}
					add(edgemodel.GroundingItem{
						SourceType: h.EntityType,
						SourceID:   h.EntityID,
						Title:      h.Title,
						Snippet:    h.Snippet,
						Score:      h.RRFScore,
					})
				}
			}
		}

		// When a structured source category chip is selected (e.g., Routines / Pocket Notes /
		// Memory / Wiki), include recent cached rows of that exact category deterministically.
		tid := s.Snapshot().TenantID
		switch sourceHint {
		case "routine":
			if rts, err := cs.ListRoutines(ctx); err == nil {
				for _, rt := range rts {
					if len(out) >= 4 {
						break
					}
					add(edgemodel.GroundingItem{
						SourceType: "routine",
						SourceID:   rt.ID,
						Title:      rt.Name,
						Snippet:    rt.Instruction,
						UpdatedAt:  rt.UpdatedAt,
					})
				}
			}
		case "pocket_note":
			if notes, err := cs.ListPocketNotes(ctx, tid); err == nil {
				for _, n := range notes {
					if len(out) >= 4 || strings.TrimSpace(n.Body) == "" {
						break
					}
					add(edgemodel.GroundingItem{
						SourceType: "pocket_note",
						SourceID:   n.NoteDate,
						Title:      n.NoteDate,
						Snippet:    n.Body,
						UpdatedAt:  n.UpdatedAt,
					})
				}
			}
		case "memory":
			if mems, err := cs.ListMemoryEntries(ctx, tid); err == nil {
				for _, m := range mems {
					if len(out) >= 4 {
						break
					}
					snip := m.Summary
					if snip == "" {
						snip = m.Content
					}
					add(edgemodel.GroundingItem{
						SourceType: "memory",
						SourceID:   m.ID,
						Title:      m.Title,
						Snippet:    snip,
						UpdatedAt:  m.UpdatedAt,
					})
				}
			}
		case "wiki":
			if nodes, err := cs.ListWikiNodes(ctx, tid); err == nil {
				for _, wn := range nodes {
					if len(out) >= 4 {
						break
					}
					snip := wn.Description
					if snip == "" {
						snip = wn.Body
					}
					add(edgemodel.GroundingItem{
						SourceType: "wiki",
						SourceID:   wn.ID,
						Title:      wn.Title,
						Snippet:    snip,
					})
				}
			}
		}
	}

	// In-memory store fallback when SQLite cache is not open (e.g., unpaired preview or unit tests).
	if len(out) == 0 {
		snap := s.Snapshot()
		low := strings.ToLower(query)
		for _, rt := range snap.Routines {
			if sourceHint == "routine" || strings.Contains(strings.ToLower(rt.Name+" "+rt.Instruction), low) {
				add(edgemodel.GroundingItem{SourceType: "routine", SourceID: rt.ID, Title: rt.Name, Snippet: rt.Instruction, UpdatedAt: rt.UpdatedAt})
			}
		}
		for _, n := range snap.PocketNotes {
			if strings.TrimSpace(n.Body) == "" {
				continue
			}
			if sourceHint == "pocket_note" || strings.Contains(strings.ToLower(n.NoteDate+" "+n.Body), low) {
				add(edgemodel.GroundingItem{SourceType: "pocket_note", SourceID: n.NoteDate, Title: n.NoteDate, Snippet: n.Body, UpdatedAt: n.UpdatedAt})
			}
		}
		for _, d := range snap.Documents {
			if strings.Contains(strings.ToLower(d.Title), low) {
				add(edgemodel.GroundingItem{SourceType: "document", SourceID: d.ID, Title: d.Title, Snippet: d.Format, UpdatedAt: d.UpdatedAt})
			}
		}
	}
	return out
}

// QueueEmergencyHandoff queues a structured Scenario E handoff note for automatic
// delivery to full Another Me when the paired Desktop host reconnects. If the
// Desktop host is currently connected and online, it relays immediately.
func (s *AppStore) QueueEmergencyHandoff(ctx context.Context, question, handoffMarkdown string) (relayedNow bool, err error) {
	body := strings.TrimSpace(handoffMarkdown)
	if body == "" {
		return false, errors.New("state: handoff markdown is empty")
	}
	session := s.SessionFor(ctx)
	pl := edgeHandoffPayload{TenantID: session.TenantID,
		Question: strings.TrimSpace(question),
		Markdown: body,
	}
	ikey := fmt.Sprintf("handoff_%d", time.Now().UnixNano())

	cs := session.Cache
	var (
		curSession OutboxSession
		sameOwner  bool
	)
	if cs != nil {
		if session.TenantID == "" {
			return false, errors.New("state: handoff tenant unavailable")
		}
		dbCtx, cancelDB, ctxErr := s.sameOwnerCacheContext(ctx, session, cs)
		if ctxErr != nil {
			return false, ctxErr
		}
		defer cancelDB()
		if err := cs.EnqueueOutbox(dbCtx, ikey, OutboxKindEdgeHandoff, session.TenantID, pl); err != nil {
			return false, err
		}
		s.mu.RLock()
		curSession, sameOwner = s.sameOfflineWorkspaceLocked(session, cs)
		s.mu.RUnlock()
		if sameOwner {
			s.refreshEdgeHandoffCount(dbCtx)
		}
	} else {
		s.mu.Lock()
		if s.dataDir != "" || s.connGen != 0 || s.biometricLocked || session != s.outboxSessionLocked() {
			s.mu.Unlock()
			return false, errors.New("state: offline storage unavailable")
		}
		if len(s.memHandoffs) >= maxMemOutboxItems {
			s.memHandoffs = append([]edgeHandoffJob(nil), s.memHandoffs[len(s.memHandoffs)-maxMemOutboxItems+1:]...)
		}
		s.memHandoffs = append(s.memHandoffs, edgeHandoffJob{IdempotencyKey: ikey, Payload: pl})
		s.mu.Unlock()
	}
	s.notify()

	if session.Online && session.Client != nil && session == s.OutboxSession() {
		sent, drainErr := s.DrainEdgeHandoffOutbox(ctx)
		if drainErr == nil && sent > 0 {
			return true, nil
		}
	} else if cs != nil && sameOwner {
		s.scheduleLateOutboxDrainIfRecovered(cs, curSession.Scope, curSession.TenantID)
	}
	return false, nil
}

// DrainEdgeHandoffOutbox relays queued Scenario E handoff notes to full Another Me
// without touching message.create or pocket_note.put outbox entries.
func (s *AppStore) DrainEdgeHandoffOutbox(ctx context.Context) (int, error) {
	s.edgeHandoffDrainMu.Lock()
	defer s.edgeHandoffDrainMu.Unlock()

	session := s.ReplaySession(ctx)
	client := session.Client
	if client == nil || !session.Online || session.TenantID == "" {
		return 0, nil
	}
	ctx, release := session.Bind(ctx)
	defer release()
	sendOne := func(dCtx context.Context, tid, markdown, ikey string) error {
		if tid != session.TenantID || s.OutboxSession() != session {
			return cache.ErrStopOutboxDrain
		}
		am, err := client.GetAnotherMe(dCtx, tid)
		if !s.acceptReplayResult(session, err) || s.OutboxSession() != session {
			return cache.ErrStopOutboxDrain
		}
		if err != nil {
			return classifyOutboxSendError(err)
		}
		if am.RoomID == nil || strings.TrimSpace(*am.RoomID) == "" {
			return errors.New("state: Another Me room unavailable")
		}
		targetRoomID := strings.TrimSpace(*am.RoomID)
		msg, err := client.CreateMessage(dCtx, targetRoomID, api.CreateMessageRequest{
			RawMessage: markdown,
			Segments:   []api.MessageSegment{{Type: "text", Content: markdown}},
		}, ikey)
		if !s.acceptReplayResult(session, err) {
			return cache.ErrStopOutboxDrain
		}
		if err != nil {
			return classifyOutboxSendError(err)
		}
		s.mu.Lock()
		if s.workspaceGen != session.Generation {
			s.mu.Unlock()
			return cache.ErrStopOutboxDrain
		}
		s.upsertRoomMessageLocked(targetRoomID, msg)
		s.mu.Unlock()
		if cs := session.Cache; cs != nil {
			_ = cs.UpsertMessages(dCtx, []api.Message{msg})
		}
		return nil
	}

	totalSent := 0
	var lastErr error
	if cs := session.Cache; cs != nil {
		sent, err := cs.DrainOutboxFiltered(ctx, OutboxKindEdgeHandoff, func(item cache.OutboxItem) bool {
			var pl edgeHandoffPayload
			return item.TargetID == session.TenantID && (json.Unmarshal([]byte(item.PayloadJSON), &pl) != nil || pl.TenantID == session.TenantID)
		}, func(dCtx context.Context, item cache.OutboxItem) error {
			var pl edgeHandoffPayload
			if uErr := json.Unmarshal([]byte(item.PayloadJSON), &pl); uErr != nil {
				return cache.PermanentOutboxError(uErr)
			}
			return sendOne(dCtx, pl.TenantID, pl.Markdown, item.IdempotencyKey)
		})
		totalSent += sent
		s.refreshEdgeHandoffCount(ctx)
		if err != nil {
			lastErr = err
			if !errors.Is(err, cache.ErrPermanentOutboxFailure) {
				s.notify()
				return totalSent, err
			}
		}
	}

	// Drain any in-memory fallback handoffs if queued before SQLite cache opened.
	s.mu.Lock()
	mem := append([]edgeHandoffJob(nil), s.memHandoffs...)
	s.mu.Unlock()
	removeMemHandoff := func(ikey string) {
		s.mu.Lock()
		filtered := s.memHandoffs[:0]
		for _, cur := range s.memHandoffs {
			if cur.IdempotencyKey != ikey {
				filtered = append(filtered, cur)
			}
		}
		s.memHandoffs = filtered
		s.mu.Unlock()
	}
	for _, job := range mem {
		if ctx.Err() != nil {
			lastErr = ctx.Err()
			break
		}
		if err := sendOne(ctx, job.Payload.TenantID, job.Payload.Markdown, job.IdempotencyKey); err != nil {
			if errors.Is(err, cache.ErrPermanentOutboxFailure) || job.Attempts+1 >= cache.MaxOutboxAttempts {
				removeMemHandoff(job.IdempotencyKey)
				lastErr = err
				continue
			}
			s.mu.Lock()
			for i := range s.memHandoffs {
				if s.memHandoffs[i].IdempotencyKey == job.IdempotencyKey {
					s.memHandoffs[i].Attempts++
					break
				}
			}
			s.mu.Unlock()
			s.notify()
			return totalSent, err
		}
		totalSent++
		removeMemHandoff(job.IdempotencyKey)
	}

	if totalSent > 0 || lastErr != nil {
		s.notify()
	}
	return totalSent, lastErr
}

func (s *AppStore) refreshEdgeHandoffCount(ctx context.Context) {
	s.mu.RLock()
	cs := sessionFor(ctx, s.outboxSessionLocked()).Cache
	if cs == nil {
		s.mu.RUnlock()
		return
	}
	statsGuard := s.snapshotCacheStatsGuardLocked(cs)
	s.mu.RUnlock()
	items, err := cs.ListOutboxByKind(ctx, OutboxKindEdgeHandoff)
	if err != nil {
		return
	}
	st, stErr := cs.Stats(ctx)
	s.mu.Lock()
	if s.isCacheStatsGuardCurrentLocked(statsGuard) {
		s.pendingHandoffs = countEdgeHandoffs(items, s.tenantID)
		if stErr == nil {
			s.applyCacheStatsIfCurrentLocked(statsGuard, st)
		}
	}
	s.mu.Unlock()
}

func countEdgeHandoffs(items []cache.OutboxItem, tenant string) int {
	n := 0
	for _, item := range items {
		var pl edgeHandoffPayload
		if tenant != "" && item.TargetID == tenant && json.Unmarshal([]byte(item.PayloadJSON), &pl) == nil && pl.TenantID == tenant {
			n++
		}
	}
	return n
}
