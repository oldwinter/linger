package voice

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type voiceFakeRow struct {
	values []any
	err    error
}

func (r voiceFakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(dest) != len(r.values) {
		return fmt.Errorf("voiceFakeRow: got %d destinations for %d values", len(dest), len(r.values))
	}
	for i, val := range r.values {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	return nil
}

type voiceFakeRows struct {
	pgx.Rows
	values [][]any
	index  int
}

func (r *voiceFakeRows) Close()     {}
func (r *voiceFakeRows) Err() error { return nil }
func (r *voiceFakeRows) Next() bool { return r.index < len(r.values) }
func (r *voiceFakeRows) Scan(dest ...any) error {
	row := r.values[r.index]
	if len(dest) != len(row) {
		return fmt.Errorf("voiceFakeRows: got %d destinations for %d values", len(dest), len(row))
	}
	for i, val := range row {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	r.index++
	return nil
}

type voiceSettingsBatchFakeDB struct {
	mu           sync.Mutex
	queryCounts  map[string]int
	chunkSizes   map[string][]int
	requestedIDs [][]string
	failOnQuery  string
	failOnCall   int
	failErr      error
	ttsEngine    string
	computers    []store.ListOwnedLocalSpeechComputersRow
	ttsSnapshots map[string][]byte
}

func (db *voiceSettingsBatchFakeDB) record(sql string, chunkLen int) (string, error) {
	name := "unknown"
	if after, ok := strings.CutPrefix(sql, "-- name: "); ok {
		name, _, _ = strings.Cut(after, " ")
	}
	db.mu.Lock()
	defer db.mu.Unlock()
	if db.queryCounts == nil {
		db.queryCounts = make(map[string]int)
	}
	if db.chunkSizes == nil {
		db.chunkSizes = make(map[string][]int)
	}
	db.queryCounts[name]++
	if chunkLen >= 0 {
		db.chunkSizes[name] = append(db.chunkSizes[name], chunkLen)
	}
	if db.failOnQuery == name && db.failErr != nil && (db.failOnCall == 0 || db.queryCounts[name] == db.failOnCall) {
		return name, db.failErr
	}
	return name, nil
}

func (db *voiceSettingsBatchFakeDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *voiceSettingsBatchFakeDB) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	name, err := db.record(sql, -1)
	if err != nil {
		return voiceFakeRow{err: err}
	}
	switch name {
	case "GetVoiceSettings":
		engine := db.ttsEngine
		if engine == "" {
			engine = TtsEngineLocal
		}
		return voiceFakeRow{values: []any{
			"acc_1", "ten_1", SpeechProviderAuto, pgtype.Text{}, pgtype.Text{},
			"auto", int32(defaultVoiceSettings().SilenceTimeoutSeconds), true, int32(DefaultVoiceKeepLoadedSeconds),
			pgtype.Timestamptz{}, true, false, engine, pgtype.Text{}, pgtype.Text{},
			1.0, int32(100), "yield_to_llm", []byte("[]"), []byte("[]"), pgtype.Text{}, DefaultAudioRetentionPolicy,
		}}
	default:
		return voiceFakeRow{err: fmt.Errorf("unexpected QueryRow %q", name)}
	}
}

func (db *voiceSettingsBatchFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	chunkLen := -1
	if strings.Contains(sql, "-- name: ListLocalComputerTtsSnapshotsByComputerIDs ") {
		chunkLen = len(args[0].([]string))
	}
	name, err := db.record(sql, chunkLen)
	if err != nil {
		return nil, err
	}
	switch name {
	case "ListOwnedLocalSpeechComputers":
		rows := make([][]any, 0, len(db.computers))
		for _, c := range db.computers {
			rows = append(rows, []any{c.ComputerID, c.DisplayName, c.Status, c.LastSeenAt, c.SpeechSnapshot})
		}
		return &voiceFakeRows{values: rows}, nil
	case "ListLocalComputerTtsSnapshotsByComputerIDs":
		ids := args[0].([]string)
		db.mu.Lock()
		db.requestedIDs = append(db.requestedIDs, slices.Clone(ids))
		db.mu.Unlock()
		rows := make([][]any, 0, len(ids))
		for _, id := range ids {
			if snap, ok := db.ttsSnapshots[id]; ok {
				rows = append(rows, []any{id, snap})
			}
		}
		return &voiceFakeRows{values: rows}, nil
	default:
		return nil, fmt.Errorf("unexpected Query %q", name)
	}
}

func TestResolveSpeechStateBatchesTtsSnapshotsAndChunks(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)
	fresh := pgtype.Timestamptz{Time: now.Add(-5 * time.Second), Valid: true}
	stale := pgtype.Timestamptz{Time: now.Add(-10 * time.Minute), Valid: true}
	asrReady := json.RawMessage(`{"available":true,"models":[{"id":"sensevoice-small","state":"idle"}]}`)
	ttsReady := []byte(`{"available":true,"models":[{"id":"kokoro-v1","state":"idle"}]}`)

	t.Run("only online computers are fetched in a single batch query", func(t *testing.T) {
		db := &voiceSettingsBatchFakeDB{
			computers: []store.ListOwnedLocalSpeechComputersRow{
				{ComputerID: "comp_offline", Status: "offline", LastSeenAt: stale, SpeechSnapshot: asrReady},
				{ComputerID: "comp_online_1", Status: "online", LastSeenAt: fresh, SpeechSnapshot: asrReady},
				{ComputerID: "comp_online_2", Status: "online", LastSeenAt: fresh, SpeechSnapshot: asrReady},
			},
			ttsSnapshots: map[string][]byte{
				"comp_offline":  ttsReady,
				"comp_online_2": ttsReady,
			},
		}
		svc := &Service{queries: store.New(db)}
		res, err := svc.ResolveSpeechState(t.Context(), "acc_1", "ten_1", "act_1", true, true, "", now)
		if err != nil {
			t.Fatalf("err = %v", err)
		}
		if db.queryCounts["ListLocalComputerTtsSnapshotsByComputerIDs"] != 1 || db.queryCounts["GetLocalComputerTtsSnapshot"] != 0 {
			t.Fatalf("unexpected query counts: %+v", db.queryCounts)
		}
		if len(db.requestedIDs) != 1 || !slices.Equal(db.requestedIDs[0], []string{"comp_online_1", "comp_online_2"}) {
			t.Fatalf("requestedIDs = %v, want [[comp_online_1 comp_online_2]]", db.requestedIDs)
		}
		if res.Dispatch == nil || res.Dispatch.Tts == nil || res.Dispatch.Tts.ComputerID != "comp_online_2" || res.Dispatch.Tts.ModelID != "kokoro-v1" {
			t.Fatalf("unexpected TTS dispatch: %+v", res.Dispatch)
		}
	})

	t.Run("zero online computers issues zero TTS snapshot queries", func(t *testing.T) {
		db := &voiceSettingsBatchFakeDB{
			computers: []store.ListOwnedLocalSpeechComputersRow{
				{ComputerID: "comp_offline", Status: "offline", LastSeenAt: stale, SpeechSnapshot: asrReady},
			},
		}
		svc := &Service{queries: store.New(db)}
		res, err := svc.ResolveSpeechState(t.Context(), "acc_1", "ten_1", "act_1", true, true, "", now)
		if err != nil {
			t.Fatalf("err = %v", err)
		}
		if db.queryCounts["ListLocalComputerTtsSnapshotsByComputerIDs"] != 0 {
			t.Fatalf("expected 0 TTS snapshot queries, got %d", db.queryCounts["ListLocalComputerTtsSnapshotsByComputerIDs"])
		}
		if res.Dispatch == nil || res.Dispatch.Tts != nil {
			t.Fatalf("expected nil TTS dispatch when all computers offline, got %+v", res.Dispatch)
		}
	})

	t.Run("over 500 online computers chunks cleanly and propagates chunk-2 error", func(t *testing.T) {
		const total = localComputerTtsSnapshotBatchSize + 5
		computers := make([]store.ListOwnedLocalSpeechComputersRow, total)
		for i := range total {
			computers[i] = store.ListOwnedLocalSpeechComputersRow{
				ComputerID:     fmt.Sprintf("comp_%04d", i),
				Status:         "online",
				LastSeenAt:     fresh,
				SpeechSnapshot: asrReady,
			}
		}
		db := &voiceSettingsBatchFakeDB{
			computers: computers,
			ttsSnapshots: map[string][]byte{
				"comp_0504": ttsReady,
			},
		}
		svc := &Service{queries: store.New(db)}
		res, err := svc.ResolveSpeechState(t.Context(), "acc_1", "ten_1", "act_1", true, true, "", now)
		if err != nil {
			t.Fatalf("err = %v", err)
		}
		wantChunks := []int{localComputerTtsSnapshotBatchSize, 5}
		if !slices.Equal(db.chunkSizes["ListLocalComputerTtsSnapshotsByComputerIDs"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["ListLocalComputerTtsSnapshotsByComputerIDs"], wantChunks)
		}
		if res.Dispatch == nil || res.Dispatch.Tts == nil || res.Dispatch.Tts.ComputerID != "comp_0504" {
			t.Fatalf("expected comp_0504 from chunk 2, got %+v", res.Dispatch)
		}

		// Helper itself must propagate chunk-2 errors cleanly without swallowing them.
		chunk2Err := errors.New("tts snapshot chunk 2 failed")
		dbErr := &voiceSettingsBatchFakeDB{
			computers:   computers,
			failOnQuery: "ListLocalComputerTtsSnapshotsByComputerIDs",
			failOnCall:  2,
			failErr:     chunk2Err,
		}
		onlineIDs := make([]string, len(computers))
		for i, c := range computers {
			onlineIDs[i] = c.ComputerID
		}
		if _, err := loadLocalComputerTtsSnapshots(t.Context(), store.New(dbErr), onlineIDs); !errors.Is(err, chunk2Err) {
			t.Fatalf("loadLocalComputerTtsSnapshots chunk-2 err=%v want=%v", err, chunk2Err)
		}

		// ResolveSpeechState degrades gracefully on non-canceled TTS snapshot lookup errors
		// so core ASR/voice resolution stays available while logging a warning.
		var logBuf bytes.Buffer
		dbDegrade := &voiceSettingsBatchFakeDB{
			computers:   computers,
			failOnQuery: "ListLocalComputerTtsSnapshotsByComputerIDs",
			failOnCall:  2,
			failErr:     chunk2Err,
		}
		svcDegrade := &Service{
			queries: store.New(dbDegrade),
			logger:  slog.New(slog.NewTextHandler(&logBuf, nil)),
		}
		degradedRes, err := svcDegrade.ResolveSpeechState(t.Context(), "acc_1", "ten_1", "act_1", true, true, "", now)
		if err != nil {
			t.Fatalf("ResolveSpeechState non-canceled TTS error should degrade gracefully, got err=%v", err)
		}
		if degradedRes.Dispatch == nil || degradedRes.Dispatch.Provider != "cloud" || degradedRes.Dispatch.Tts != nil {
			t.Fatalf("unexpected degraded SpeechResolution: %+v", degradedRes)
		}
		if !strings.Contains(logBuf.String(), "voice.resolve_local_tts_snapshots_failed") {
			t.Fatalf("expected structured warning log on TTS snapshot degradation, got %q", logBuf.String())
		}

		// Context cancellation and deadline errors must still propagate immediately.
		for _, cancelErr := range []error{context.Canceled, context.DeadlineExceeded} {
			dbCancel := &voiceSettingsBatchFakeDB{
				computers:   computers,
				failOnQuery: "ListLocalComputerTtsSnapshotsByComputerIDs",
				failOnCall:  2,
				failErr:     cancelErr,
			}
			svcCancel := &Service{queries: store.New(dbCancel)}
			if _, err := svcCancel.ResolveSpeechState(t.Context(), "acc_1", "ten_1", "act_1", true, true, "", now); !errors.Is(err, cancelErr) {
				t.Fatalf("ResolveSpeechState cancel err=%v want=%v", err, cancelErr)
			}
		}
	})
}
