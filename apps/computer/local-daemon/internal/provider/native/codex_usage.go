package native

import (
	"bufio"
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	codexRolloutProbeLines = 16
	codexRolloutProbeLine  = 1 << 20
	codexRolloutLimit      = 256 << 20
	codexRolloutDepth      = 3
)

// codexUsage is one raw usage value as Codex reports it: input includes
// cached and cache-write tokens; reasoning is part of output.
type codexUsage struct {
	Input        int64
	Cached       int64
	CacheRead    int64
	CacheWrite   int64
	HasWrite     bool
	Output       int64
	Reasoning    int64
	HasReasoning bool
}

func (u codexUsage) zero() bool {
	return u.Input == 0 && u.Cached == 0 && u.CacheRead == 0 && u.CacheWrite == 0 && u.Output == 0 && u.Reasoning == 0
}

func (u codexUsage) totalTokens() int64 {
	return max(u.Input, 0) + max(u.Output, 0)
}

func (u codexUsage) cached() int64 {
	if u.Cached == 0 {
		return u.CacheRead
	}
	return u.Cached
}

// receipt converts to the Daemon's token count.
func (u codexUsage) receipt() TokenCount {
	cached := u.cached()
	write := int64(0)
	if u.HasWrite {
		write = max(u.CacheWrite, 0)
	}
	return TokenCount{
		Input:      max(u.Input-cached-write, 0),
		CacheRead:  max(cached, 0),
		CacheWrite: write,
		Output:     max(u.Output, 0),
		Reasoning:  max(u.Reasoning, 0),
	}
}

func (u codexUsage) minus(previous codexUsage) codexUsage {
	out := u
	out.Input -= previous.Input
	out.Cached -= previous.Cached
	out.CacheRead -= previous.CacheRead
	out.CacheWrite -= previous.CacheWrite
	out.Output -= previous.Output
	out.Reasoning -= previous.Reasoning
	return out
}

func (u codexUsage) plus(other codexUsage) codexUsage {
	out := u
	out.Input += other.Input
	out.Cached += other.Cached
	out.CacheRead += other.CacheRead
	out.CacheWrite += other.CacheWrite
	out.HasWrite = out.HasWrite || other.HasWrite
	out.Output += other.Output
	out.Reasoning += other.Reasoning
	out.HasReasoning = out.HasReasoning || other.HasReasoning
	return out
}

func (u codexUsage) decreasedFrom(previous codexUsage) bool {
	return u.Input < previous.Input || u.cached() < previous.cached() || u.CacheWrite < previous.CacheWrite ||
		u.Output < previous.Output || u.Reasoning < previous.Reasoning
}

// codexUsageFields reads a usage object, trying each alias in order.
func codexUsageFields(raw json.RawMessage, input, cached, cacheRead, write, output, reasoning []string) (codexUsage, bool) {
	var object map[string]json.RawMessage
	if json.Unmarshal(raw, &object) != nil || object == nil {
		return codexUsage{}, false
	}
	read := func(keys []string) (int64, bool) {
		for _, key := range keys {
			if value, ok := object[key]; ok {
				var number float64
				if json.Unmarshal(value, &number) == nil {
					return int64(number), true
				}
			}
		}
		return 0, false
	}
	var u codexUsage
	u.Input, _ = read(input)
	u.Cached, _ = read(cached)
	u.CacheRead, _ = read(cacheRead)
	u.CacheWrite, u.HasWrite = read(write)
	u.Output, _ = read(output)
	u.Reasoning, u.HasReasoning = read(reasoning)
	return u, true
}

func codexLiveUsage(raw json.RawMessage) (codexUsage, bool) {
	return codexUsageFields(raw, []string{"input_tokens", "input"}, []string{"cached_input_tokens", "cache_read_tokens"}, nil,
		[]string{"cache_write_tokens"}, []string{"output_tokens", "output"}, []string{"reasoning_output_tokens", "reasoning_tokens"})
}

func codexCamelUsage(raw json.RawMessage) (codexUsage, bool) {
	return codexUsageFields(raw, []string{"inputTokens"}, []string{"cachedInputTokens"}, nil,
		[]string{"cacheWriteInputTokens"}, []string{"outputTokens"}, []string{"reasoningOutputTokens"})
}

func codexRolloutUsage(raw json.RawMessage) (codexUsage, bool) {
	return codexUsageFields(raw, []string{"input_tokens"}, []string{"cached_input_tokens"}, []string{"cache_read_input_tokens"},
		[]string{"cache_write_input_tokens"}, []string{"output_tokens"}, []string{"reasoning_output_tokens"})
}

// codexRollout is what a rollout scan contributes to one Operation.
type codexRollout struct {
	usage                codexUsage
	byGen                map[int]codexUsage
	hasUsage             bool
	last                 *codexUsage
	lastGen              int
	model                string
	compactions          int64
	compactionPreTokens  *int64
	compactionPostTokens *int64
}

// codexFindRollout returns the newest rollout whose session_meta names
// threadID. File names grant nothing; symlinks are ignored.
func codexFindRollout(home, threadID string) string {
	return codexFindRolloutContext(context.Background(), home, threadID)
}

// codexFindRolloutContext cancels the directory walk when ctx finishes so
// interrupted compactions cannot stall subsequent turns behind large homes.
func codexFindRolloutContext(ctx context.Context, home, threadID string) string {
	if home == "" || threadID == "" || (ctx != nil && ctx.Err() != nil) {
		return ""
	}
	type candidate struct {
		path string
		mod  time.Time
	}
	var found []candidate
	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		if ctx != nil && ctx.Err() != nil {
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, entry := range entries {
			if ctx != nil && ctx.Err() != nil {
				return
			}
			path := filepath.Join(dir, entry.Name())
			switch {
			case entry.Type()&fs.ModeSymlink != 0:
			case entry.IsDir():
				if depth < codexRolloutDepth {
					walk(path, depth+1)
				}
			case entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), ".jsonl"):
				info, err := entry.Info()
				if err == nil && codexRolloutOwnerContext(ctx, path) == threadID {
					found = append(found, candidate{path, info.ModTime()})
				}
			}
		}
	}
	walk(filepath.Join(home, "sessions"), 0)
	if (ctx != nil && ctx.Err() != nil) || len(found) == 0 {
		return ""
	}
	sort.Slice(found, func(i, j int) bool {
		if !found[i].mod.Equal(found[j].mod) {
			return found[i].mod.After(found[j].mod)
		}
		return found[i].path > found[j].path
	})
	return found[0].path
}

// codexRolloutOwnerContext reads the first session_meta within the first lines.
func codexRolloutOwnerContext(ctx context.Context, path string) string {
	if ctx != nil && ctx.Err() != nil {
		return ""
	}
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64<<10), codexRolloutProbeLine)
	for line := 0; line < codexRolloutProbeLines && scanner.Scan(); line++ {
		if ctx != nil && ctx.Err() != nil {
			return ""
		}
		var record struct {
			Type    string `json:"type"`
			Payload struct {
				ID string `json:"id"`
			} `json:"payload"`
		}
		if json.Unmarshal(scanner.Bytes(), &record) == nil && record.Type == "session_meta" {
			return record.Payload.ID
		}
	}
	return ""
}

// codexScanRollout reads the usage that belongs to an Operation started at
// start. Before the boundary, totals only seed the previous value.
func codexScanRollout(home, threadID string, start time.Time, resumed bool) (codexRollout, bool) {
	return codexScanRolloutContext(context.Background(), home, threadID, start, resumed)
}

func codexScanRolloutContext(ctx context.Context, home, threadID string, start time.Time, resumed bool) (codexRollout, bool) {
	if ctx != nil && ctx.Err() != nil {
		return codexRollout{}, false
	}
	path := codexFindRolloutContext(ctx, home, threadID)
	if path == "" || (ctx != nil && ctx.Err() != nil) {
		return codexRollout{}, false
	}
	file, err := os.Open(path)
	if err != nil {
		return codexRollout{}, false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > codexRolloutLimit {
		return codexRollout{}, false
	}
	var out codexRollout
	var previous *codexUsage
	var latestObservedLast *codexUsage
	belongingSeen := false
	lastCompactionKind := ""
	rolloutGen := 0
	scanner := newFrameScanner(file)
	for scanner.Scan() {
		if ctx != nil && ctx.Err() != nil {
			return codexRollout{}, false
		}
		var record struct {
			Timestamp string          `json:"timestamp"`
			Type      string          `json:"type"`
			Payload   json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(scanner.Bytes(), &record) != nil {
			continue
		}
		var payload struct {
			Type  string `json:"type"`
			Model string `json:"model"`
			Info  *struct {
				Total json.RawMessage `json:"total_token_usage"`
				Last  json.RawMessage `json:"last_token_usage"`
				Model string          `json:"model"`
			} `json:"info"`
		}
		_ = json.Unmarshal(record.Payload, &payload)
		at, err := time.Parse(time.RFC3339Nano, record.Timestamp)
		hasTime := err == nil && record.Timestamp != ""
		belongs := true
		switch {
		case start.IsZero():
		case hasTime:
			belongs = !at.Before(start)
		case resumed:
			belongs = belongingSeen
		}
		if hasTime && belongs {
			belongingSeen = true
		}
		switch {
		case record.Type == "turn_context":
			if payload.Model != "" {
				out.model = payload.Model
			}
		case record.Type == "compacted" || payload.Type == "context_compacted":
			if belongs {
				kind := "compacted"
				if record.Type != "compacted" {
					kind = "context_compacted"
				}
				// Codex can emit both a top-level "compacted" record and a paired
				// event_msg/context_compacted record for one compaction event; count
				// the pair once while still counting distinct compactions.
				if lastCompactionKind == "" || lastCompactionKind == kind {
					out.compactions++
					rolloutGen++
					if latestObservedLast != nil && !latestObservedLast.zero() {
						receipt := latestObservedLast.receipt()
						if total := receipt.Input + receipt.CacheRead + receipt.CacheWrite + receipt.Output; total > 0 {
							out.compactionPreTokens = &total
						}
					}
					out.compactionPostTokens = nil
				}
				lastCompactionKind = kind
				out.last = nil
				latestObservedLast = nil
			}
		case record.Type == "event_msg" && payload.Type == "token_count" && payload.Info != nil:
			if payload.Info.Model != "" {
				out.model = payload.Info.Model
			}
			total, hasTotal := codexRolloutUsage(payload.Info.Total)
			last, hasLast := codexRolloutUsage(payload.Info.Last)
			if hasLast && !last.zero() {
				observed := last
				latestObservedLast = &observed
			}
			if !belongs {
				if hasTotal {
					previous = &total
				}
				continue
			}
			advanced := false
			switch {
			case hasTotal:
				if previous != nil && total == *previous {
					continue
				}
				delta := total
				if previous != nil && !total.decreasedFrom(*previous) {
					delta = total.minus(*previous)
				}
				if !delta.zero() {
					out.usage = out.usage.plus(delta)
					if out.byGen == nil {
						out.byGen = map[int]codexUsage{}
					}
					out.byGen[rolloutGen] = out.byGen[rolloutGen].plus(delta)
					out.hasUsage = true
					advanced = true
				}
				previous = &total
			case hasLast:
				if !last.zero() {
					out.usage = out.usage.plus(last)
					if out.byGen == nil {
						out.byGen = map[int]codexUsage{}
					}
					out.byGen[rolloutGen] = out.byGen[rolloutGen].plus(last)
					out.hasUsage = true
					advanced = true
				}
			}
			if advanced {
				lastCompactionKind = ""
				if hasLast && !last.zero() {
					lastCopy := last
					out.last = &lastCopy
					out.lastGen = rolloutGen
					if rolloutGen > 0 && out.compactionPostTokens == nil {
						receipt := last.receipt()
						if total := receipt.Input + receipt.CacheRead + receipt.CacheWrite + receipt.Output; total > 0 {
							out.compactionPostTokens = &total
						}
					}
				}
			}
		}
	}
	if scanner.Err() != nil || (!out.hasUsage && out.last == nil) {
		return codexRollout{}, false
	}
	return out, true
}

// codexUsageTotal is a usage report's running total: input (which includes
// cached input) plus output (which includes reasoning).
func codexUsageTotal(raw json.RawMessage) (int64, bool) {
	var usage struct {
		Total json.RawMessage `json:"total"`
	}
	if json.Unmarshal(raw, &usage) != nil {
		return 0, false
	}
	total, ok := codexCamelUsage(usage.Total)
	return total.Input + total.Output, ok
}

// advanceTotal records a thread's reported total and reports whether it changed
// to a new positive value. Equal totals are duplicate repeats and ignored; a
// positive decrease after compaction resets the baseline and still counts as a
// new model response.
func (p *codexProcess) advanceTotal(thread string, sum int64) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.responseTotals == nil {
		p.responseTotals = map[string]int64{}
	}
	if sum <= 0 {
		if sum == 0 {
			p.responseTotals[thread] = 0
		}
		return false
	}
	if sum == p.responseTotals[thread] {
		return false
	}
	p.responseTotals[thread] = sum
	return true
}

// observeTokenUsage turns a usage report into a model response. Codex
// repeats a report without a new request, so only a larger total counts.
func (op *codexOperation) observeTokenUsage(thread string, raw json.RawMessage) {
	now := time.Now()
	var usage struct {
		Total json.RawMessage `json:"total"`
		Last  json.RawMessage `json:"last"`
	}
	if json.Unmarshal(raw, &usage) != nil {
		return
	}
	last, ok := codexCamelUsage(usage.Last)
	sum, hasTotal := codexUsageTotal(raw)
	if !ok || !hasTotal || !op.proc.advanceTotal(thread, sum) {
		return
	}
	if !last.zero() {
		lastCopy := last
		op.mu.Lock()
		gen := op.compactionGen
		if op.streamedByGen == nil {
			op.streamedByGen = map[int]codexUsage{}
		}
		op.streamedByGen[gen] = op.streamedByGen[gen].plus(last)
		op.streamedLastUsage = &lastCopy
		op.streamedLastGen = gen
		if gen > 0 && op.compactionPostTokens == nil {
			receipt := last.receipt()
			if total := receipt.Input + receipt.CacheRead + receipt.CacheWrite + receipt.Output; total > 0 {
				op.compactionPostTokens = &total
			}
		}
		op.mu.Unlock()
	}
	response := ModelResponse{Model: op.spec.Model, Usage: last.receipt(), Engine: "codex"}
	if response.Model == "" {
		op.proc.mu.Lock()
		response.Model = op.proc.threadModel
		op.proc.mu.Unlock()
	}
	response = op.requests.respond(response, now)
	op.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
}

// collectUsage fills the Outcome's usage from live data, else the rollout.
func (op *codexOperation) collectUsage(out *Outcome) {
	op.collectUsageContext(context.Background(), out)
}

// reconcileCodexGenerationUsage merges rollout and live-streamed usage per
// compaction generation so a lagging rollout missing a post-compaction
// generation still includes live post-compaction tokens, while an up-to-date
// rollout never double-counts tokens already observed in the same generation.
func reconcileCodexGenerationUsage(rolloutByGen, streamedByGen map[int]codexUsage, maxGen int) (codexUsage, bool) {
	for gen := range rolloutByGen {
		if gen > maxGen {
			maxGen = gen
		}
	}
	for gen := range streamedByGen {
		if gen > maxGen {
			maxGen = gen
		}
	}
	var total codexUsage
	hasAny := false
	for gen := 0; gen <= maxGen; gen++ {
		rGen := rolloutByGen[gen]
		sGen := streamedByGen[gen]
		var chosen codexUsage
		switch {
		case !rGen.zero() && !sGen.zero():
			if sGen.totalTokens() > rGen.totalTokens() {
				chosen = sGen
			} else {
				chosen = rGen
			}
		case !rGen.zero():
			chosen = rGen
		case !sGen.zero():
			chosen = sGen
		default:
			continue
		}
		total = total.plus(chosen)
		hasAny = true
	}
	return total, hasAny && !total.zero()
}

func (op *codexOperation) collectUsageContext(ctx context.Context, out *Outcome) {
	op.mu.Lock()
	live, last, streamedLast, compactions, liveGen := op.liveUsage, op.lastUsage, op.streamedLastUsage, op.compactions, op.compactionGen
	preTokens, postTokens := op.compactionPreTokens, op.compactionPostTokens
	var streamedByGen map[int]codexUsage
	if len(op.streamedByGen) > 0 {
		streamedByGen = make(map[int]codexUsage, len(op.streamedByGen))
		for gen, u := range op.streamedByGen {
			streamedByGen[gen] = u
		}
	}
	op.mu.Unlock()
	if streamedLast != nil && !streamedLast.zero() {
		last = streamedLast
	} else if last != nil && last.zero() {
		last = nil
	}
	thread := op.proc.boundThread()
	model := op.spec.Model
	var usage *codexUsage
	if live != nil && !live.zero() {
		usage = live
		if liveGen > 0 && (last == nil || preTokens == nil || postTokens == nil) {
			if rollout, ok := codexScanRolloutContext(ctx, op.proc.home, thread, op.startedAt, op.resumed); ok {
				if rollout.compactions > compactions {
					compactions = rollout.compactions
					preTokens = rollout.compactionPreTokens
					postTokens = rollout.compactionPostTokens
				} else {
					if preTokens == nil && rollout.compactionPreTokens != nil {
						preTokens = rollout.compactionPreTokens
					}
					if postTokens == nil && rollout.compactionPostTokens != nil {
						postTokens = rollout.compactionPostTokens
					}
				}
				if rollout.compactions >= int64(liveGen) &&
					rollout.last != nil && !rollout.last.zero() &&
					rollout.lastGen == int(rollout.compactions) {
					if last == nil {
						last = rollout.last
					}
				}
				if model == "" && rollout.model != "" {
					model = rollout.model
				}
			}
		}
	}
	if usage == nil {
		rollout, hasRollout := codexScanRolloutContext(ctx, op.proc.home, thread, op.startedAt, op.resumed)
		maxGen := liveGen
		if hasRollout {
			if int(rollout.compactions) > maxGen {
				maxGen = int(rollout.compactions)
			}
			if rollout.compactions > compactions {
				compactions = rollout.compactions
			}
			// Reconcile last_token_usage strictly by compaction generation:
			// a lagging rollout must never resurrect pre-compaction last, and a
			// rollout ahead in compaction generation invalidates stale live last.
			switch {
			case rollout.compactions > int64(liveGen):
				preTokens = rollout.compactionPreTokens
				postTokens = rollout.compactionPostTokens
				if rollout.last != nil && !rollout.last.zero() && rollout.lastGen == int(rollout.compactions) {
					last = rollout.last
				} else {
					last = nil
				}
			case rollout.compactions == int64(liveGen):
				if preTokens == nil && rollout.compactionPreTokens != nil {
					preTokens = rollout.compactionPreTokens
				}
				if postTokens == nil && rollout.compactionPostTokens != nil {
					postTokens = rollout.compactionPostTokens
				}
				if last == nil && rollout.hasUsage && !rollout.usage.zero() &&
					rollout.last != nil && !rollout.last.zero() &&
					rollout.lastGen == int(rollout.compactions) {
					last = rollout.last
				}
			}
			if model == "" && rollout.model != "" {
				model = rollout.model
			}
		}
		if reconciled, ok := reconcileCodexGenerationUsage(rollout.byGen, streamedByGen, maxGen); ok {
			usage = &reconciled
		}
	}
	if model == "" {
		model = "unknown"
	}
	out.Usage, out.LastUsage = nil, nil
	if usage != nil && usage.receipt() != (TokenCount{}) {
		out.Usage = map[string]TokenCount{model: usage.receipt()}
	}
	if last != nil && last.receipt() != (TokenCount{}) {
		out.LastUsage = map[string]TokenCount{model: last.receipt()}
	}
	count := compactions
	out.CompactionCount = &count
	if compactions > 0 {
		if preTokens != nil && *preTokens > 0 {
			pre := *preTokens
			out.CompactionPreTokens = &pre
		}
		if postTokens != nil && *postTokens > 0 {
			post := *postTokens
			out.CompactionPostTokens = &post
		}
	}
}
