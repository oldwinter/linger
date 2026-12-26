package localvault

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func buildRisingBackticksLine(maxRun int) string {
	var b strings.Builder
	b.Grow(maxRun*(maxRun+1)/2 + maxRun + 8)
	for r := 1; r <= maxRun; r++ {
		b.WriteString(strings.Repeat("`", r))
		b.WriteByte('a')
	}
	b.WriteString(" #tag")
	return b.String()
}

func medianDuration(samples []time.Duration) time.Duration {
	ordered := slices.Clone(samples)
	slices.Sort(ordered)
	return ordered[len(ordered)/2]
}

func TestParseMarkdownUnclosedDelimitersLinearTime(t *testing.T) {
	// Construct a ~40 KiB unmatched rising-backtick input with a long tail, plus
	// a ~1.91 MiB pure rising-backtick input under MaxNoteFileBytes.
	var backtick40K strings.Builder
	for r := 1; r <= 120; r++ {
		backtick40K.WriteString(strings.Repeat("`", r))
		backtick40K.WriteByte('a')
	}
	backtick40K.WriteString(strings.Repeat("x", 32000))
	backtick40K.WriteString(" #tag")

	cases := []struct {
		name      string
		content   string
		samples   int
		maxBudget time.Duration
	}{
		{
			name:      "unclosed_link_40k",
			content:   strings.Repeat("](", 20000) + " #tag",
			samples:   3,
			maxBudget: 1 * time.Second,
		},
		{
			name:      "unclosed_link_160k",
			content:   strings.Repeat("](", 80000) + " #tag",
			samples:   3,
			maxBudget: 2 * time.Second,
		},
		{
			name:      "unclosed_link_trailing_close_40k",
			content:   strings.Repeat("](", 20000) + ") #tag",
			samples:   3,
			maxBudget: 1 * time.Second,
		},
		{
			name:      "unclosed_html_40k",
			content:   strings.Repeat("<a", 20000) + " #tag",
			samples:   3,
			maxBudget: 1 * time.Second,
		},
		{
			name:      "unclosed_html_160k",
			content:   strings.Repeat("<a", 80000) + " #tag",
			samples:   3,
			maxBudget: 2 * time.Second,
		},
		{
			name:      "unclosed_html_quoted_gt_40k",
			content:   strings.Repeat("<a", 20000) + `"> #tag`,
			samples:   3,
			maxBudget: 1 * time.Second,
		},
		{
			name:      "unclosed_html_alternating_quotes_40k",
			content:   strings.Repeat(`<a"`, 13333) + "> #tag",
			samples:   3,
			maxBudget: 1 * time.Second,
		},
		{
			name:      "unclosed_backtick_runs_40k",
			content:   backtick40K.String(),
			samples:   3,
			maxBudget: 1 * time.Second,
		},
		{
			name:      "unclosed_rising_backticks_1_9m",
			content:   buildRisingBackticksLine(2000),
			samples:   1,
			maxBudget: 10 * time.Second,
		},
	}

	// Use median-of-N sampling and generous absolute latency bounds on large
	// inputs so linear code never flakes on shared 2-core CI runners while
	// quadratic regressions (~3-5s non-race on 160 KiB) fail deterministically.
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			durations := make([]time.Duration, tc.samples)
			var parsed ParsedNote
			for i := 0; i < tc.samples; i++ {
				started := time.Now()
				parsed = ParseMarkdown(tc.name+".md", tc.content)
				durations[i] = time.Since(started)
			}
			med := medianDuration(durations)
			t.Logf("%s (%d bytes): median=%v samples=%v tags=%v", tc.name, len(tc.content), med, durations, parsed.Tags)

			if !slices.Contains(parsed.Tags, "tag") {
				t.Fatalf("expected #tag to be extracted, got %v", parsed.Tags)
			}
			if med > tc.maxBudget {
				t.Fatalf("ParseMarkdown median %v exceeded budget %v for %d-byte adversarial input (samples=%v)", med, tc.maxBudget, len(tc.content), durations)
			}
		})
	}
}

func TestStripInlineCodeRisingBackticksLinearTime(t *testing.T) {
	// 2,000 rising unmatched backtick runs (~1.91 MiB). The O(N) scanner runs in
	// ~1-2 ms even under -race, whereas the old O(N^1.5) scanner takes >600 ms
	// non-race and >10 s under -race, failing deterministically against 300 ms.
	line := buildRisingBackticksLine(2000)
	const samples = 3
	const maxBudget = 300 * time.Millisecond

	durations := make([]time.Duration, samples)
	var stripped string
	for i := 0; i < samples; i++ {
		started := time.Now()
		stripped = stripInlineCode(line)
		durations[i] = time.Since(started)
	}
	med := medianDuration(durations)
	t.Logf("stripInlineCode rising backticks (%d bytes): median=%v samples=%v", len(line), med, durations)

	if stripped != line {
		t.Fatalf("unmatched rising backtick runs should be preserved verbatim (got len=%d want len=%d)", len(stripped), len(line))
	}
	if med > maxBudget {
		t.Fatalf("stripInlineCode median %v exceeded linear-time budget %v for %d-byte rising-backtick input (samples=%v)", med, maxBudget, len(line), durations)
	}
}

func TestExcludedTagMaskAndInlineCodeEdgeCases(t *testing.T) {
	doc := strings.Join([]string{
		"# Parser Edge Cases",
		`[link](https://example.com/a_(b)#hidden-nested) #after-nested`,
		`[esc](https://example.com/a\)#hidden-escaped) #after-escaped`,
		`[bs](https://example.com/a\\)#after-double-bs`,
		`](unclosed [closed](https://example.com/#hidden-inner) #after-unclosed-open`,
		`<a href="#hidden-href" title="1 > 0">link</a> #after-html-a`,
		`<a"<a href="#hidden-second-html"> #after-second-html`,
		`<!-- #hidden-comment --> #after-comment`,
		`</div data-x="#hidden-close-tag"> #after-close-tag`,
		`x < 5 #after-comparison`,
		"`inline #hidden-code` ``nested `tick` #hidden-double`` `unclosed #after-unclosed-tick",
	}, "\n")

	parsed := ParseMarkdown("EdgeCases.md", doc)
	got := make(map[string]bool, len(parsed.Tags))
	for _, tg := range parsed.Tags {
		got[tg] = true
	}

	want := []string{
		"after-nested",
		"after-escaped",
		"after-double-bs",
		"after-unclosed-open",
		"after-html-a",
		"after-second-html",
		"after-comment",
		"after-close-tag",
		"after-comparison",
		"after-unclosed-tick",
	}
	for _, tag := range want {
		if !got[tag] {
			t.Fatalf("missing expected tag %q in %v", tag, parsed.Tags)
		}
	}

	forbidden := []string{
		"hidden-nested",
		"hidden-escaped",
		"hidden-inner",
		"hidden-href",
		"hidden-second-html",
		"hidden-comment",
		"hidden-close-tag",
		"hidden-code",
		"hidden-double",
	}
	for _, tag := range forbidden {
		if got[tag] {
			t.Fatalf("unexpected masked tag %q extracted into %v", tag, parsed.Tags)
		}
	}
}

// referenceExcludedTagMask is the original quadratic implementation kept strictly
// in tests to verify bit-for-bit behavioral parity on short inputs.
func referenceExcludedTagMask(runes []rune) []bool {
	n := len(runes)
	var mask []bool
	markRange := func(start, end int) {
		if mask == nil {
			mask = make([]bool, n)
		}
		for k := start; k < end; k++ {
			mask[k] = true
		}
	}
	for i := 0; i < n-1; i++ {
		if runes[i] != ']' || runes[i+1] != '(' {
			continue
		}
		depth := 1
		p := i + 2
		for p < n && depth > 0 {
			if runes[p] == '\\' && p+1 < n {
				p += 2
				continue
			}
			switch runes[p] {
			case '(':
				depth++
			case ')':
				depth--
			}
			p++
		}
		if depth == 0 {
			markRange(i+2, p-1)
			i = p - 1
		}
	}
	for i := 0; i < n-1; i++ {
		if runes[i] != '<' {
			continue
		}
		next := runes[i+1]
		if !isASCIILetter(next) && next != '/' && next != '!' {
			continue
		}
		var quote rune
		p := i + 2
		for p < n {
			ch := runes[p]
			if quote != 0 {
				if ch == quote {
					quote = 0
				}
			} else if ch == '"' || ch == '\'' {
				quote = ch
			} else if ch == '>' {
				markRange(i, p+1)
				i = p
				break
			}
			p++
		}
	}
	return mask
}

// referenceStripInlineCode is the original backtick scanner kept in tests for parity verification.
func referenceStripInlineCode(line string) string {
	if !strings.ContainsRune(line, '`') {
		return line
	}
	var out strings.Builder
	out.Grow(len(line))
	n := len(line)
	for i := 0; i < n; {
		if line[i] != '`' {
			out.WriteByte(line[i])
			i++
			continue
		}
		openEnd := i
		for openEnd < n && line[openEnd] == '`' {
			openEnd++
		}
		runLen := openEnd - i
		closePos := -1
		for j := openEnd; j < n; {
			if line[j] != '`' {
				j++
				continue
			}
			cEnd := j
			for cEnd < n && line[cEnd] == '`' {
				cEnd++
			}
			if cEnd-j == runLen {
				closePos = cEnd
				break
			}
			j = cEnd
		}
		if closePos >= 0 {
			i = closePos
			continue
		}
		out.WriteString(line[i:openEnd])
		i = openEnd
	}
	return out.String()
}

func TestLinearParserExactParityWithReference(t *testing.T) {
	alphabet := []rune{']', '(', ')', '\\', '<', 'a', '/', '!', '"', '\'', '>', '`', '#', 't', ' '}
	seed := uint64(0x9e3779b97f4a7c15)
	nextRand := func() uint64 {
		seed ^= seed << 13
		seed ^= seed >> 7
		seed ^= seed << 17
		return seed
	}
	for tc := 0; tc < 500; tc++ {
		length := 1 + int(nextRand()%80)
		buf := make([]rune, length)
		for i := range buf {
			buf[i] = alphabet[nextRand()%uint64(len(alphabet))]
		}
		line := string(buf)

		gotCode := stripInlineCode(line)
		wantCode := referenceStripInlineCode(line)
		if gotCode != wantCode {
			t.Fatalf("case %d stripInlineCode(%q) = %q, want %q", tc, line, gotCode, wantCode)
		}

		gotMask := excludedTagMask(buf)
		wantMask := referenceExcludedTagMask(buf)
		if !slices.Equal(gotMask, wantMask) {
			t.Fatalf("case %d excludedTagMask(%q) mismatch:\n got=%v\nwant=%v", tc, line, gotMask, wantMask)
		}
	}
}

func TestSafeAppendInboxUnlockedErrExistFallbackNo409(t *testing.T) {
	vaultDir := t.TempDir()
	const workers = 8
	const rounds = 4

	for round := 0; round < rounds; round++ {
		normTarget := fmt.Sprintf("ext-race-%d.md", round)
		finalRelPath := "Inbox/" + normTarget
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, workers)
		for w := 0; w < workers; w++ {
			workerID := w
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				payload := fmt.Sprintf("ext-worker-%02d-round-%d", workerID, round)
				_, _, _, err := safeAppendInboxUnlocked(vaultDir, "Inbox", normTarget, finalRelPath, payload, "append", "")
				errs[workerID] = err
			}()
		}
		close(start)
		wg.Wait()

		for w, err := range errs {
			if err != nil {
				t.Fatalf("round %d worker %d unexpected error under ErrExist fallback: %v", round, w, err)
			}
		}
		raw, err := os.ReadFile(filepath.Join(vaultDir, filepath.FromSlash(finalRelPath)))
		if err != nil {
			t.Fatalf("read %s: %v", finalRelPath, err)
		}
		body := string(raw)
		for w := 0; w < workers; w++ {
			needle := fmt.Sprintf("ext-worker-%02d-round-%d", w, round)
			if !strings.Contains(body, needle) {
				t.Fatalf("round %d missing payload %q in unlocked fallback body:\n%s", round, needle, body)
			}
		}
	}
}

func TestConcurrentSafeAppendInboxNewFileNo409(t *testing.T) {
	vaultDir := t.TempDir()
	const workers = 12
	const rounds = 4

	for round := 0; round < rounds; round++ {
		relPath := fmt.Sprintf("Inbox/daily-%d.md", round)
		start := make(chan struct{})
		var wg sync.WaitGroup
		type result struct {
			worker  int
			created bool
			err     error
		}
		results := make([]result, workers)

		for w := 0; w < workers; w++ {
			workerID := w
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				payload := fmt.Sprintf("worker-%02d-round-%d-payload-complete", workerID, round)
				heading := fmt.Sprintf("Entry %02d", workerID)
				_, _, created, err := SafeAppendInboxFile(vaultDir, "Inbox", relPath, payload, "append", heading)
				results[workerID] = result{worker: workerID, created: created, err: err}
			}()
		}
		close(start)
		wg.Wait()

		createdCount := 0
		for _, r := range results {
			if r.err != nil {
				t.Fatalf("round %d worker %d unexpected error: %v", round, r.worker, r.err)
			}
			if r.created {
				createdCount++
			}
		}
		if createdCount != 1 {
			t.Fatalf("round %d expected exactly 1 creator, got %d", round, createdCount)
		}

		raw, err := os.ReadFile(filepath.Join(vaultDir, filepath.FromSlash(relPath)))
		if err != nil {
			t.Fatalf("read %s: %v", relPath, err)
		}
		body := string(raw)
		for w := 0; w < workers; w++ {
			want := fmt.Sprintf("## Entry %02d\n\nworker-%02d-round-%d-payload-complete\n", w, w, round)
			if !strings.Contains(body, want) {
				t.Fatalf("round %d missing intact payload for worker %02d in:\n%s", round, w, body)
			}
		}
	}
}

func TestConcurrentServiceAppendInboxNewFileNo409(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	vaultDir := createTestVault(t, true)

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "InboxRaceVault"})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}
	if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
		VaultID:         st.VaultID,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	}); err != nil {
		t.Fatalf("UpdateAccess: %v", err)
	}

	const workers = 12
	relPath := "Inbox/svc-daily-0.md"
	start := make(chan struct{})
	var wg sync.WaitGroup
	type result struct {
		worker int
		resp   AppendInboxResponse
		err    error
	}
	results := make([]result, workers)

	for w := 0; w < workers; w++ {
		workerID := w
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			payload := fmt.Sprintf("svc-worker-%02d-unique-entry", workerID)
			resp, aerr := svc.AppendInbox(ctx, AppendInboxRequest{
				Vault:        st.VaultID,
				RelativePath: relPath,
				Heading:      fmt.Sprintf("Service Note %02d", workerID),
				Content:      payload,
				Mode:         "append",
			}, nil)
			results[workerID] = result{worker: workerID, resp: resp, err: aerr}
		}()
	}
	close(start)
	wg.Wait()

	createdCount := 0
	for _, r := range results {
		if r.err != nil {
			t.Fatalf("Service.AppendInbox worker %d failed: %v", r.worker, r.err)
		}
		if r.resp.RelPath != relPath {
			t.Fatalf("worker %d unexpected RelPath %q", r.worker, r.resp.RelPath)
		}
		if r.resp.Created {
			createdCount++
		}
	}
	if createdCount != 1 {
		t.Fatalf("expected strictly 1 Created=true across %d concurrent appends, got %d", workers, createdCount)
	}

	readResp, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: relPath}, nil)
	if err != nil {
		t.Fatalf("Service.Read %s: %v", relPath, err)
	}
	for w := 0; w < workers; w++ {
		needle := fmt.Sprintf("svc-worker-%02d-unique-entry", w)
		if !strings.Contains(readResp.Content, needle) {
			t.Fatalf("missing payload %q in final file content:\n%s", needle, readResp.Content)
		}
	}

	// Verify the indexed note is immediately searchable.
	searchResp, err := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: "svc-worker-00-unique-entry"}, nil)
	if err != nil || searchResp.TotalHits == 0 {
		t.Fatalf("expected newly appended inbox note to be searchable, got hits=%d err=%v", searchResp.TotalHits, err)
	}
}

func TestConcurrentAppendInboxCreateOnlyStrictlyOneWinner(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	vaultDir := createTestVault(t, true)

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "CreateOnlyVault"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
		VaultID:         st.VaultID,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	}); err != nil {
		t.Fatal(err)
	}

	const workers = 8
	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make([]error, workers)
	createdFlags := make([]bool, workers)

	for w := 0; w < workers; w++ {
		workerID := w
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			resp, aerr := svc.AppendInbox(ctx, AppendInboxRequest{
				Vault:        st.VaultID,
				RelativePath: "Inbox/create-only-race.md",
				Content:      fmt.Sprintf("winner-%02d", workerID),
				Mode:         "create_only",
			}, nil)
			errs[workerID] = aerr
			createdFlags[workerID] = resp.Created
		}()
	}
	close(start)
	wg.Wait()

	winners := 0
	conflicts := 0
	for w := 0; w < workers; w++ {
		if errs[w] == nil {
			if !createdFlags[w] {
				t.Fatalf("worker %d succeeded under create_only without Created=true", w)
			}
			winners++
			continue
		}
		var ve *VaultError
		if !errors.As(errs[w], &ve) || ve.Code != ErrCodeFileAlreadyExists || ve.HTTPStatus != http.StatusConflict {
			t.Fatalf("worker %d expected 409 %s, got %v", w, ErrCodeFileAlreadyExists, errs[w])
		}
		conflicts++
	}
	if winners != 1 || conflicts != workers-1 {
		t.Fatalf("expected 1 winner and %d 409 conflicts, got winners=%d conflicts=%d", workers-1, winners, conflicts)
	}
}

func TestSafeAppendInboxSymlinkTargetsFailClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	vaultDir := t.TempDir()
	outsideDir := t.TempDir()
	secretPath := filepath.Join(outsideDir, "secret.md")
	const originalSecret = "UNTOUCHED_SECRET\n"
	if err := os.WriteFile(secretPath, []byte(originalSecret), 0o600); err != nil {
		t.Fatal(err)
	}
	inboxDir := filepath.Join(vaultDir, "Inbox")
	if err := os.MkdirAll(inboxDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Existing symlink pointing outside vault root.
	outsideLink := filepath.Join(inboxDir, "escape.md")
	if err := os.Symlink(secretPath, outsideLink); err != nil {
		t.Fatal(err)
	}
	// Dangling symlink pointing to non-existent file outside vault root.
	danglingTarget := filepath.Join(outsideDir, "dangling-new.md")
	danglingLink := filepath.Join(inboxDir, "dangling.md")
	if err := os.Symlink(danglingTarget, danglingLink); err != nil {
		t.Fatal(err)
	}

	for _, mode := range []string{"append", "create_only"} {
		for _, rel := range []string{"escape.md", "dangling.md"} {
			_, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", rel, "malicious payload", mode, "")
			assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
		}
	}

	after, err := os.ReadFile(secretPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != originalSecret {
		t.Fatalf("outside secret was modified: %q", string(after))
	}
	if _, err := os.Lstat(danglingTarget); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dangling symlink target should not have been created, stat err=%v", err)
	}
}

func BenchmarkParseMarkdownUnclosedLinks40K(b *testing.B) {
	content := strings.Repeat("](", 20000) + " #tag"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		note := ParseMarkdown("bench.md", content)
		if len(note.Tags) != 1 || note.Tags[0] != "tag" {
			b.Fatalf("unexpected tags: %v", note.Tags)
		}
	}
}

func BenchmarkParseMarkdownUnclosedLinks160K(b *testing.B) {
	content := strings.Repeat("](", 80000) + " #tag"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		note := ParseMarkdown("bench.md", content)
		if len(note.Tags) != 1 || note.Tags[0] != "tag" {
			b.Fatalf("unexpected tags: %v", note.Tags)
		}
	}
}

func BenchmarkParseMarkdownUnclosedHTML40K(b *testing.B) {
	content := strings.Repeat("<a", 20000) + " #tag"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		note := ParseMarkdown("bench.md", content)
		if len(note.Tags) != 1 || note.Tags[0] != "tag" {
			b.Fatalf("unexpected tags: %v", note.Tags)
		}
	}
}

func BenchmarkParseMarkdownUnclosedHTML160K(b *testing.B) {
	content := strings.Repeat("<a", 80000) + " #tag"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		note := ParseMarkdown("bench.md", content)
		if len(note.Tags) != 1 || note.Tags[0] != "tag" {
			b.Fatalf("unexpected tags: %v", note.Tags)
		}
	}
}
