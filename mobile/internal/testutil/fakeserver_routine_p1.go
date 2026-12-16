package testutil

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func (s *C2FakeServer) handleCreateRoutine(w http.ResponseWriter, r *http.Request, roomID string) {
	s.waitRoutineGate()
	s.mu.Lock()
	if s.FailNextRoutine != "" {
		msg := s.FailNextRoutine
		s.FailNextRoutine = ""
		s.mu.Unlock()
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", msg)
		return
	}
	s.mu.Unlock()

	var req api.RoutineCreateInput
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Name) == "" {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "routine name is required")
		return
	}
	cadenceRaw, _ := json.Marshal(req.Cadence)
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	now := time.Now().UTC()
	s.mu.Lock()
	rt := api.Routine{
		ID: s.nextID("rt"), RoomID: roomID, Name: req.Name, Instruction: req.Instruction,
		Enabled: enabled, Revision: 1, MentionActorID: req.MentionActorID, Cadence: cadenceRaw,
		ModelOverride:           req.ModelOverride,
		ReasoningEffortOverride: req.ReasoningEffortOverride,
		WorkItemID:              req.WorkItemID,
		MissedRunGraceMinutes:   req.MissedRunGraceMinutes,
		RunsInMode:              req.RunsInMode,
		ResultsToMode:           req.ResultsToMode,
		ResultsToTarget:         req.ResultsToTarget,
		PrecheckCommand:         req.PrecheckCommand,
		NextRunAt:               timePtr(now.Add(time.Hour)), CreatedByActorID: "act_human_1",
		CreatedAt: now, UpdatedAt: now,
	}
	s.RoutinesByRoom[roomID] = append([]api.Routine{rt}, s.RoutinesByRoom[roomID]...)
	s.mu.Unlock()
	writeJSON(w, http.StatusCreated, rt)
}

func (s *C2FakeServer) handleListTenantRoutines(w http.ResponseWriter, r *http.Request) {
	roomFilter := strings.TrimSpace(r.URL.Query().Get("room_id"))
	enabledParam := strings.TrimSpace(r.URL.Query().Get("enabled"))
	s.mu.Lock()
	var items []api.Routine
	for roomID, list := range s.RoutinesByRoom {
		if roomFilter != "" && roomID != roomFilter {
			continue
		}
		for _, rt := range list {
			if enabledParam == "true" && !rt.Enabled {
				continue
			}
			if enabledParam == "false" && rt.Enabled {
				continue
			}
			items = append(items, rt)
		}
	}
	s.mu.Unlock()
	if items == nil {
		items = []api.Routine{}
	}
	writeJSON(w, http.StatusOK, api.RoutinePage{Items: items})
}

func (s *C2FakeServer) handleListRoutineRuns(w http.ResponseWriter, r *http.Request, routineID string) {
	s.mu.Lock()
	all := append([]api.RoutineRun(nil), s.RoutineRuns[routineID]...)
	s.mu.Unlock()
	if all == nil {
		all = []api.RoutineRun{}
	}
	offset := 0
	if cur := strings.TrimSpace(r.URL.Query().Get("cursor")); cur != "" {
		if parsed, err := strconv.Atoi(cur); err == nil && parsed > 0 {
			offset = parsed
		}
	}
	if offset > len(all) {
		offset = len(all)
	}
	limit := len(all) - offset
	if rawLimit := strings.TrimSpace(r.URL.Query().Get("limit")); rawLimit != "" {
		if parsed, err := strconv.Atoi(rawLimit); err == nil && parsed > 0 && parsed < limit {
			limit = parsed
		}
	}
	end := offset + limit
	items := all[offset:end]
	page := api.PageMeta{}
	if end < len(all) {
		next := strconv.Itoa(end)
		page.HasMore = true
		page.NextCursor = &next
	}
	writeJSON(w, http.StatusOK, api.RoutineRunPage{Items: items, Page: page})
}

func (s *C2FakeServer) handleCancelRoutineRun(w http.ResponseWriter, p string) {
	trimmed := strings.TrimPrefix(p, "/v0/routines/")
	trimmed = strings.TrimSuffix(trimmed, "/cancel")
	parts := strings.Split(trimmed, "/runs/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid routine run cancel path")
		return
	}
	routineID, runID := parts[0], parts[1]
	s.mu.Lock()
	defer s.mu.Unlock()
	runs := s.RoutineRuns[routineID]
	for i := range runs {
		if runs[i].ID != runID {
			continue
		}
		if runs[i].Status != "running" {
			writeJSONError(w, http.StatusConflict, "CONFLICT", "routine run is no longer running")
			return
		}
		now := time.Now().UTC()
		if s.RoutineCancelAsync[runID] {
			runs[i].CancellationRequestedAt = &now
			runs[i].UpdatedAt = now
			s.RoutineRuns[routineID] = runs
			writeJSON(w, http.StatusAccepted, runs[i])
			return
		}
		runs[i].Status = "canceled"
		runs[i].FinishedAt = &now
		runs[i].UpdatedAt = now
		s.RoutineRuns[routineID] = runs
		writeJSON(w, http.StatusOK, runs[i])
		return
	}
	writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "routine run not found")
}

func (s *C2FakeServer) handleUpdateRoutine(w http.ResponseWriter, r *http.Request, routineID string) {
	s.waitRoutineGate()
	s.mu.Lock()
	if s.FailNextRoutine != "" {
		msg := s.FailNextRoutine
		s.FailNextRoutine = ""
		s.mu.Unlock()
		writeJSONError(w, http.StatusConflict, "CONFLICT", msg)
		return
	}
	s.mu.Unlock()

	var req api.RoutineUpdateInput
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ExpectedRevision < 1 {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "expected_revision >= 1 required")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for roomID, list := range s.RoutinesByRoom {
		for i := range list {
			if list[i].ID == routineID {
				if req.Name != nil {
					list[i].Name = *req.Name
				}
				if req.Instruction != nil {
					list[i].Instruction = *req.Instruction
				}
				if req.Enabled != nil {
					list[i].Enabled = *req.Enabled
				}
				if req.Cadence != nil {
					raw, _ := json.Marshal(req.Cadence)
					list[i].Cadence = raw
				}
				if req.MentionActorID.Set {
					list[i].MentionActorID = req.MentionActorID.Value
				}
				if req.ModelOverride.Set {
					list[i].ModelOverride = req.ModelOverride.Value
				}
				if req.ReasoningEffortOverride.Set {
					list[i].ReasoningEffortOverride = req.ReasoningEffortOverride.Value
				}
				if req.WorkItemID.Set {
					list[i].WorkItemID = req.WorkItemID.Value
				}
				if req.MissedRunGraceMinutes.Set {
					list[i].MissedRunGraceMinutes = req.MissedRunGraceMinutes.Value
				}
				if req.RunsInMode != nil {
					list[i].RunsInMode = req.RunsInMode
				}
				if req.ResultsToMode != nil {
					list[i].ResultsToMode = req.ResultsToMode
				}
				if req.ResultsToTarget.Set {
					list[i].ResultsToTarget = req.ResultsToTarget.Value
				}
				if req.PrecheckCommand.Set {
					list[i].PrecheckCommand = req.PrecheckCommand.Value
				}
				list[i].Revision++
				list[i].UpdatedAt = time.Now().UTC()
				s.RoutinesByRoom[roomID] = list
				writeJSON(w, http.StatusOK, list[i])
				return
			}
		}
	}
	writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "routine not found")
}

func (s *C2FakeServer) handleRunRoutine(w http.ResponseWriter, routineID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for roomID, list := range s.RoutinesByRoom {
		for i := range list {
			if list[i].ID == routineID {
				list[i].UpdatedAt = time.Now().UTC()
				s.RoutinesByRoom[roomID] = list
				writeJSON(w, http.StatusOK, list[i])
				return
			}
		}
	}
	writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "routine not found")
}

func (s *C2FakeServer) handleDeleteRoutine(w http.ResponseWriter, r *http.Request, routineID string) {
	rev, _ := strconv.ParseInt(r.URL.Query().Get("expected_revision"), 10, 64)
	if rev < 1 {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "expected_revision query parameter required")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for roomID, list := range s.RoutinesByRoom {
		for i := range list {
			if list[i].ID == routineID {
				s.RoutinesByRoom[roomID] = append(list[:i], list[i+1:]...)
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
	}
	writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "routine not found")
}

func (s *C2FakeServer) waitRoutineGate() {
	s.mu.Lock()
	delay := s.RoutineSaveDelay
	gate := s.RoutineSaveGate
	s.mu.Unlock()
	if delay > 0 {
		time.Sleep(delay)
	}
	if gate != nil {
		<-gate
	}
}
