package ux

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

// RewindMode selects which layers a rewind operation affects.
type RewindMode string

// Supported rewind scopes for code and/or conversation restoration.
const (
	RewindModeBoth         RewindMode = "both"
	RewindModeConversation RewindMode = "conversation"
	RewindModeCode         RewindMode = "code"
)

// Valid reports whether m is one of both, conversation, or code.
func (m RewindMode) Valid() bool {
	return m == RewindModeBoth || m == RewindModeConversation || m == RewindModeCode
}

// RewindRequest specifies one rewind execution.
type RewindRequest struct {
	Address   string     `json:"address"`
	MessageID string     `json:"message_id"`
	Mode      RewindMode `json:"mode"`
	RepoRoot  string     `json:"-"`
}

// RewindResult reports the outcome of a rewind operation, including the
// mandatory undo checkpoint ID created prior to any code restoration.
type RewindResult struct {
	Address          string     `json:"address"`
	MessageID        string     `json:"message_id"`
	Mode             RewindMode `json:"mode"`
	UndoCheckpointID string     `json:"undo_checkpoint_id,omitempty"`
	AffectedFiles    int        `json:"affected_files"`
	LinesAdded       int        `json:"lines_added"`
	LinesRemoved     int        `json:"lines_removed"`
	ConversationCut  bool       `json:"conversation_cut"`
	CodeRestored     bool       `json:"code_restored"`
	RewoundAt        string     `json:"rewound_at"`
}

type conversationRewindMarker struct {
	Address   string `json:"address"`
	MessageID string `json:"message_id"`
	RewoundAt string `json:"rewound_at"`
}

// RewindCoordinator orchestrates shadow Git code rewinds (with mandatory undo
// checkpoints) and non-destructive Linger-side conversation rewind markers.
// It NEVER mutates or deletes external host agent session files on disk.
type RewindCoordinator struct {
	mu          sync.Mutex
	stateDir    string
	markersPath string
	checkpoints *ShadowCheckpointStore
	now         func() time.Time
	markers     map[string]conversationRewindMarker
}

// NewRewindCoordinator constructs a RewindCoordinator backed by ShadowCheckpointStore.
func NewRewindCoordinator(stateDir string, checkpoints *ShadowCheckpointStore, now func() time.Time) *RewindCoordinator {
	if now == nil {
		now = time.Now
	}
	if checkpoints == nil {
		checkpoints = NewShadowCheckpointStore(stateDir, now)
	}
	markersPath := ""
	if strings.TrimSpace(stateDir) != "" {
		markersPath = filepath.Join(stateDir, "rewinds.json")
	}
	r := &RewindCoordinator{
		stateDir:    stateDir,
		markersPath: markersPath,
		checkpoints: checkpoints,
		now:         now,
		markers:     make(map[string]conversationRewindMarker),
	}
	r.loadMarkersLocked()
	return r
}

func (r *RewindCoordinator) loadMarkersLocked() {
	if r.markersPath == "" {
		return
	}
	raw, err := os.ReadFile(r.markersPath)
	if err != nil {
		return
	}
	var loaded map[string]conversationRewindMarker
	if json.Unmarshal(raw, &loaded) == nil && loaded != nil {
		r.markers = loaded
	}
}

func (r *RewindCoordinator) saveMarkersLocked() error {
	if r.markersPath == "" {
		return nil
	}
	encoded, err := json.MarshalIndent(r.markers, "", "  ")
	if err != nil {
		return err
	}
	return transcript.WriteFileAtomic(r.markersPath, append(encoded, '\n'))
}

// Checkpoints returns the underlying ShadowCheckpointStore.
func (r *RewindCoordinator) Checkpoints() *ShadowCheckpointStore {
	if r == nil {
		return nil
	}
	return r.checkpoints
}

// Points lists rewindable checkpoints for address in repoRoot.
func (r *RewindCoordinator) Points(repoRoot, address string) ([]CheckpointPoint, error) {
	if r == nil {
		return []CheckpointPoint{}, nil
	}
	return r.checkpoints.ListPoints(repoRoot, address)
}

// Preview computes the affected file count and +/- line stats for rewinding to messageID.
func (r *RewindCoordinator) Preview(ctx context.Context, repoRoot, address, messageID string) (CheckpointDiffSummary, error) {
	if r == nil {
		return CheckpointDiffSummary{}, ErrCheckpointNotFound
	}
	return r.checkpoints.PreviewDiff(ctx, repoRoot, address, messageID)
}

// Execute performs a rewind in mode ("both" | "conversation" | "code").
// When code is restored, a mandatory "before" undo checkpoint is always created first.
func (r *RewindCoordinator) Execute(ctx context.Context, req RewindRequest) (RewindResult, error) {
	if r == nil {
		return RewindResult{}, errors.New("rewind coordinator is nil")
	}
	addr := strings.TrimSpace(req.Address)
	msgID := strings.TrimSpace(req.MessageID)
	if addr == "" || msgID == "" {
		return RewindResult{}, errors.New("address and message_id are required")
	}
	if !req.Mode.Valid() {
		return RewindResult{}, errors.New("mode must be one of both, conversation, or code")
	}
	nowStr := r.now().UTC().Format(time.RFC3339)
	res := RewindResult{
		Address:   addr,
		MessageID: msgID,
		Mode:      req.Mode,
		RewoundAt: nowStr,
	}

	if req.Mode == RewindModeCode || req.Mode == RewindModeBoth {
		_, undoPt, diff, err := r.checkpoints.RestoreToMessage(ctx, req.RepoRoot, addr, msgID)
		if err != nil {
			return RewindResult{}, err
		}
		res.UndoCheckpointID = undoPt.ID
		res.AffectedFiles = diff.AffectedFiles
		res.LinesAdded = diff.LinesAdded
		res.LinesRemoved = diff.LinesRemoved
		res.CodeRestored = true
	}

	if req.Mode == RewindModeConversation || req.Mode == RewindModeBoth {
		r.mu.Lock()
		r.markers[addr] = conversationRewindMarker{
			Address:   addr,
			MessageID: msgID,
			RewoundAt: nowStr,
		}
		err := r.saveMarkersLocked()
		r.mu.Unlock()
		if err != nil {
			return RewindResult{}, err
		}
		res.ConversationCut = true
	}

	return res, nil
}
