package transcript

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestResumeTranscriptAcrossPageAndWriteBoundaries(t *testing.T) {
	const first = `{"type":"user","message":{"content":"start"}}` + "\n"
	const multi = `{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":"answer"},{"type":"tool_use","id":"ask1","name":"AskUserQuestion","input":{"question":"Proceed?"}}]}}` + "\n"
	const result = `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"ask1","content":"yes"}]}}` + "\n"
	setup := func(t *testing.T, data string) (func(PageOptions) ConversationPage, func(string)) {
		t.Helper()
		home := t.TempDir()
		file := filepath.Join(home, "session.jsonl")
		writeTestFixture(t, file, []byte(data))
		eng := NewEngine(EngineOptions{HomeDir: home, StateDir: t.TempDir()})
		ref := SessionRef{Agent: AgentClaude, RootDir: home, RelPath: filepath.Base(file), FullPath: file}
		read := func(opts PageOptions) ConversationPage {
			t.Helper()
			page, err := eng.readSessionRef(t.Context(), &ref, home, opts)
			if err != nil {
				t.Fatal(err)
			}
			return page
		}
		appendText := func(delta string) {
			t.Helper()
			f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.WriteString(delta); err != nil {
				t.Error(err)
			}
			if err := f.Close(); err != nil {
				t.Fatal(err)
			}
		}
		return read, appendText
	}
	for _, direction := range []string{"before", "since"} {
		t.Run(direction, func(t *testing.T) {
			read, _ := setup(t, first+multi)
			full := read(PageOptions{})
			if len(full.Items) != 4 {
				t.Fatalf("expected four items, got %d", len(full.Items))
			}
			zero := int64(0)
			opts := PageOptions{Limit: 1}
			if direction == "since" {
				opts.Since = &zero
			}
			for i := range 4 {
				page := read(opts)
				want := i
				if direction == "before" {
					want = 3 - i
					opts.Before = &page.Start
				} else {
					opts.Since = &page.End
				}
				if len(page.Items) != 1 || page.Items[0].ID != full.Items[want].ID || page.HasMore != (i < 3) {
					t.Fatalf("step %d want %s, got %+v", i, full.Items[want].ID, page)
				}
			}
		})
	}
	t.Run("split_write", func(t *testing.T) {
		read, appendText := setup(t, first+multi[:43])
		before := read(PageOptions{})
		appendText(multi[43:])
		next := read(PageOptions{Since: &before.End})
		if before.End != int64(len(first)) || len(next.Items) != 3 {
			t.Fatalf("cursor %d want %d, resumed with %d items", before.End, len(first), len(next.Items))
		}
	})
	t.Run("tool_result", func(t *testing.T) {
		read, appendText := setup(t, first+multi)
		before := read(PageOptions{})
		if !before.HasPendingAskUser {
			t.Fatal("missing question")
		}
		appendText(result)
		next := read(PageOptions{Since: &before.End})
		if next.HasPendingAskUser || next.AskUserQuestion != "" {
			t.Error("resolved question still blocking")
		}
		if len(next.Items) != 1 || next.Items[0].ID != before.Items[3].ID || next.Items[0].Tool == nil || !next.Items[0].Tool.Done {
			t.Error("missing tool completion in catch-up")
		}
		if before.Items[3].Tool.Done {
			t.Error("previous page mutated")
		}
		if again := read(PageOptions{Since: &next.End}); len(again.Items) != 0 {
			t.Error("replayed completion")
		}
	})
	t.Run("image_base", func(t *testing.T) {
		img := fmt.Sprintf(`{"type":"user","message":{"content":[{"type":"image","source":{"media_type":"image/png","data":"%s"}}]}}`, base64.StdEncoding.EncodeToString(samplePNGBytes))
		read, _ := setup(t, img)
		health := read(PageOptions{Limit: 1})
		for _, base := range []string{"/api/v1/computers/c1/herdr-core/image", "/herdr-core/image"} {
			got := read(PageOptions{ImageURLBase: base}).Items[0].Images[0]
			if got.URL != base+"/"+got.Name {
				t.Errorf("got %q, want %q", got.URL, base+"/"+got.Name)
			}
		}
		if got := health.Items[0].Images[0]; got.URL != got.Name {
			t.Error("previous image mutated")
		}
	})
}

func TestStreamResumesWithinMultiBlockRecord(t *testing.T) {
	home := t.TempDir()
	cwd := filepath.Join(home, "repo")
	sid := "2ce5e415-0000-4000-8000-000000000010"
	file := filepath.Join(home, ".claude", "projects", claudeProjectUnsafeRe.ReplaceAllString(cwd, "-"), sid+".jsonl")
	const line = `{"type":"user","message":{"content":"turn"}}` + "\n"
	const last = `{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":"answer"}]}}` + "\n"
	writeTestFixture(t, file, []byte(strings.Repeat(line, maxPageLimit)+last))
	eng := NewEngine(EngineOptions{HomeDir: home, StateDir: t.TempDir()})
	term := TerminalContext{Address: "mock", Cwd: cwd, Argv: []string{"claude", "--session-id", sid}}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	var got []Item
	err := eng.Stream(ctx, term, StreamOptions{FromOffset: int64(len(line)), Interval: 5 * time.Millisecond}, func(ev StreamEvent) error {
		if ev.Type == StreamEventItems {
			items := ev.Data.(map[string]any)["items"].([]Item)
			got = append(got, items...)
			if len(got) >= maxPageLimit+1 {
				cancel()
			}
		}
		return nil
	})
	if !errors.Is(err, context.Canceled) || len(got) != maxPageLimit+1 || got[maxPageLimit-1].Text != "plan" || got[maxPageLimit].Text != "answer" {
		t.Fatalf("catch-up stopped with %d items, err=%v", len(got), err)
	}
}

func TestRemoteMirrorResetsOffsetOnLongerSession(t *testing.T) {
	now := time.Unix(100, 0)
	session, data := "a", "first\n"
	source := remoteSourceFunc(func(_ context.Context, _ string, _ TerminalContext, from, _ int64) (RemoteChunk, error) {
		return RemoteChunk{Agent: AgentClaude, SessionID: session, RemotePath: session + ".jsonl", Offset: from, TotalSize: int64(len(data)), Data: []byte(data[from:])}, nil
	})
	mirror := NewRemoteMirror(t.TempDir(), source, func() time.Time { return now })
	term := TerminalContext{Address: "mock/t1"}
	if _, err := mirror.Sync(t.Context(), term); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Second)
	session, data = "b", "second session\n"
	ref, err := mirror.Sync(t.Context(), term)
	if err != nil || ref == nil {
		t.Fatalf("switch: ref=%v err=%v", ref, err)
	}
	got, err := os.ReadFile(ref.FullPath)
	if err != nil || string(got) != data {
		t.Fatalf("mirror got %q, want %q, err=%v", got, data, err)
	}
}

func TestResumeAgyDelayedNewline(t *testing.T) {
	const first = `{"type":"user","text":"first"}` + "\n"
	const second = `{"type":"assistant","text":"second"}`
	const third = `{"type":"assistant","text":"short","truncated_fields":["text"]}`
	for _, tc := range []struct {
		name   string
		chunks []string
	}{
		{"terminated", []string{second + "\n", third + "\n"}},
		{"delayed", []string{second, "\n" + third}},
		{"split_CRLF", []string{second, "\r", "\n" + third[:12], third[12:], "\n"}},
		{"split_JSON", []string{second[:10], second[10:], "\n", third, "\n"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			ref := SessionRef{Agent: AgentAgy, RootDir: dir, RelPath: "transcript.jsonl",
				FullPath: filepath.Join(dir, "transcript.jsonl"), AuxFullPath: filepath.Join(dir, "full.jsonl")}
			writeTestFixture(t, ref.AuxFullPath, []byte(first+second+"\n"+`{"type":"assistant","text":"THIRD"}`+"\n"))
			writeTestFixture(t, ref.FullPath, []byte(first))
			opts := EngineOptions{HomeDir: dir, StateDir: t.TempDir()}
			warm := NewEngine(opts)
			read := func(eng *Engine) *parserState {
				t.Helper()
				state, _, err := eng.loadParsedState(t.Context(), &ref, dir)
				if err != nil {
					t.Fatal(err)
				}
				return state
			}
			var state *parserState
			for _, chunk := range tc.chunks {
				file, err := os.OpenFile(ref.FullPath, os.O_APPEND|os.O_WRONLY, 0600)
				if err != nil {
					t.Fatal(err)
				}
				_, err = file.WriteString(chunk)
				if closeErr := file.Close(); closeErr != nil {
					t.Fatal(closeErr)
				}
				if err != nil {
					t.Fatal(err)
				}
				state = read(warm)
			}
			if err := warm.ScanKeep().Flush(); err != nil {
				t.Fatal(err)
			}
			for mode, got := range map[string]*parserState{"warm": state, "reload": read(NewEngine(opts))} {
				if got.lineNum != 3 || len(got.items) != 3 || got.items[2].Text != "THIRD" {
					t.Errorf("%s lineNum=%d items=%+v", mode, got.lineNum, got.items)
				}
			}
		})
	}
}

func TestResumeDelayedDelimiterMatchesColdPage(t *testing.T) {
	const prefix = `{"type":"user","message":{"content":"first"}}` + "\n"
	const template = `{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":"middle"}]},"metadata":"%s"}`
	const last = `{"type":"user","message":{"content":"last"}}` + "\n"
	for _, tc := range []struct {
		size    int
		splitCR bool
	}{
		{256, false},
		{lineScanBufSize, true},
		{maxLineBytes - 2, true},
		{maxLineBytes - 1, false},
		{maxLineBytes - 1, true},
		{maxLineBytes, false},
		{maxLineBytes, true},
	} {
		t.Run(fmt.Sprintf("size=%d/splitCR=%v", tc.size, tc.splitCR), func(t *testing.T) {
			dir := t.TempDir()
			file := filepath.Join(dir, "session.jsonl")
			ref := SessionRef{Agent: AgentClaude, RootDir: dir, RelPath: filepath.Base(file), FullPath: file}
			row := fmt.Sprintf(template, strings.Repeat("x", tc.size-len(fmt.Sprintf(template, ""))))
			writeTestFixture(t, file, []byte(prefix+row))
			opts := EngineOptions{HomeDir: dir, StateDir: t.TempDir()}
			warm := NewEngine(opts)
			read := func(e *Engine, o PageOptions) ConversationPage {
				t.Helper()
				p, err := e.readSessionRef(t.Context(), &ref, dir, o)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			f, err := os.OpenFile(file, os.O_WRONLY|os.O_APPEND, 0600)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			appendText := func(s string) {
				t.Helper()
				if _, err := f.WriteString(s); err != nil {
					t.Fatal(err)
				}
			}
			initial := read(warm, PageOptions{})
			if len(initial.Items) != 3 || initial.Items[2].Text != "middle" {
				t.Fatal("complete EOF record missing")
			}
			physicalSize := tc.size + 1
			if tc.splitCR {
				appendText("\r")
				read(warm, PageOptions{})
				physicalSize++
			}
			scanned := warm.TotalBytesScanned()
			appendText("\n" + last[:12])
			partial := read(warm, PageOptions{Since: &initial.End})
			if len(partial.Items) != 0 || partial.End != int64(len(prefix)+physicalSize) {
				t.Fatalf("incorrect cursor on partial JSON: %+v", partial)
			}
			appendText(last[12:])
			latest := read(warm, PageOptions{Since: &partial.End})
			if len(latest.Items) != 1 || latest.Items[0].Text != "last" || latest.Start != partial.End {
				t.Fatalf("bad catch-up after delayed LF: %+v", latest)
			}
			if physicalSize <= maxLineBytes && warm.TotalBytesScanned()-scanned > int64(2*(1+len(last))) {
				t.Fatal("rescanned the prefix even though the terminated record still fits")
			}
			if err := warm.ScanKeep().Flush(); err != nil {
				t.Fatal(err)
			}
			cold := NewEngine(opts)
			before := PageOptions{Before: &latest.Start, Limit: 1}
			got := read(warm, before)
			want := "middle"
			if physicalSize > maxLineBytes {
				want = "first"
			}
			if len(got.Items) != 1 || got.Items[0].Text != want {
				t.Fatalf("expected %q before %d, got %+v", want, latest.Start, got)
			}
			for _, page := range []PageOptions{before, {Since: &initial.Start, Limit: 2}, {Since: &initial.End}} {
				if a, b := read(warm, page), read(cold, page); !reflect.DeepEqual(a, b) {
					t.Fatalf("warm=%+v cold=%+v", a, b)
				}
			}
			if a, b := warm.ScanKeep().entries[file].LineNum, cold.ScanKeep().entries[file].LineNum; a != b {
				t.Fatalf("line count warm=%d cold=%d", a, b)
			}
		})
	}
}
