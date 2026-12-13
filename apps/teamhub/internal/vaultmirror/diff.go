package vaultmirror

import "strings"

type rawDiffOp struct {
	kind    DiffLineKind
	oldLine int
	newLine int
	text    string
}

// ComputeLineDiff computes unified line-level diff hunks between beforeText
// and afterText with contextLines surrounding lines per hunk.
func ComputeLineDiff(beforeText, afterText string, contextLines int) ([]DiffHunk, int, int, bool) {
	if contextLines < 0 {
		contextLines = 3
	}
	before := splitDiffLines(beforeText)
	after := splitDiffLines(afterText)
	if len(before) == 0 && len(after) == 0 {
		return []DiffHunk{}, 0, 0, false
	}

	truncated := false
	if len(before) > MaxDiffLines {
		before = before[:MaxDiffLines]
		truncated = true
	}
	if len(after) > MaxDiffLines {
		after = after[:MaxDiffLines]
		truncated = true
	}

	ops := buildDiffOps(before, after)
	added := 0
	removed := 0
	for _, op := range ops {
		switch op.kind {
		case DiffLineAdded:
			added++
		case DiffLineRemoved:
			removed++
		}
	}
	if added == 0 && removed == 0 {
		return []DiffHunk{}, 0, 0, truncated
	}
	hunks := groupIntoHunks(ops, contextLines)
	return hunks, added, removed, truncated
}

func splitDiffLines(raw string) []string {
	if raw == "" {
		return nil
	}
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

func buildDiffOps(before, after []string) []rawDiffOp {
	n := len(before)
	m := len(after)

	// Trim common prefix and suffix to keep LCS memory tiny on large files.
	prefix := 0
	for prefix < n && prefix < m && before[prefix] == after[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < (n-prefix) && suffix < (m-prefix) && before[n-1-suffix] == after[m-1-suffix] {
		suffix++
	}

	ops := make([]rawDiffOp, 0, n+m)
	for i := 0; i < prefix; i++ {
		ops = append(ops, rawDiffOp{kind: DiffLineContext, oldLine: i + 1, newLine: i + 1, text: before[i]})
	}

	midBefore := before[prefix : n-suffix]
	midAfter := after[prefix : m-suffix]
	ops = append(ops, computeMidDiffOps(midBefore, midAfter, prefix, prefix)...)

	for i := 0; i < suffix; i++ {
		oldIdx := n - suffix + i
		newIdx := m - suffix + i
		ops = append(ops, rawDiffOp{kind: DiffLineContext, oldLine: oldIdx + 1, newLine: newIdx + 1, text: before[oldIdx]})
	}
	return ops
}

func computeMidDiffOps(before, after []string, oldOffset, newOffset int) []rawDiffOp {
	n := len(before)
	m := len(after)
	if n == 0 && m == 0 {
		return nil
	}
	if n == 0 {
		out := make([]rawDiffOp, 0, m)
		for j := 0; j < m; j++ {
			out = append(out, rawDiffOp{kind: DiffLineAdded, newLine: newOffset + j + 1, text: after[j]})
		}
		return out
	}
	if m == 0 {
		out := make([]rawDiffOp, 0, n)
		for i := 0; i < n; i++ {
			out = append(out, rawDiffOp{kind: DiffLineRemoved, oldLine: oldOffset + i + 1, text: before[i]})
		}
		return out
	}

	// Exact LCS DP when the middle region fits comfortably in memory.
	if n*m <= 250_000 {
		cols := m + 1
		dp := make([]int32, (n+1)*cols)
		for i := n - 1; i >= 0; i-- {
			row := i * cols
			nextRow := (i + 1) * cols
			for j := m - 1; j >= 0; j-- {
				if before[i] == after[j] {
					dp[row+j] = dp[nextRow+j+1] + 1
				} else if dp[nextRow+j] >= dp[row+j+1] {
					dp[row+j] = dp[nextRow+j]
				} else {
					dp[row+j] = dp[row+j+1]
				}
			}
		}
		out := make([]rawDiffOp, 0, n+m)
		i, j := 0, 0
		for i < n && j < m {
			if before[i] == after[j] {
				out = append(out, rawDiffOp{kind: DiffLineContext, oldLine: oldOffset + i + 1, newLine: newOffset + j + 1, text: before[i]})
				i++
				j++
			} else if dp[(i+1)*cols+j] >= dp[i*cols+j+1] {
				out = append(out, rawDiffOp{kind: DiffLineRemoved, oldLine: oldOffset + i + 1, text: before[i]})
				i++
			} else {
				out = append(out, rawDiffOp{kind: DiffLineAdded, newLine: newOffset + j + 1, text: after[j]})
				j++
			}
		}
		for i < n {
			out = append(out, rawDiffOp{kind: DiffLineRemoved, oldLine: oldOffset + i + 1, text: before[i]})
			i++
		}
		for j < m {
			out = append(out, rawDiffOp{kind: DiffLineAdded, newLine: newOffset + j + 1, text: after[j]})
			j++
		}
		return out
	}

	// Bounded linear fallback for very large middle sections.
	out := make([]rawDiffOp, 0, n+m)
	for i := 0; i < n; i++ {
		out = append(out, rawDiffOp{kind: DiffLineRemoved, oldLine: oldOffset + i + 1, text: before[i]})
	}
	for j := 0; j < m; j++ {
		out = append(out, rawDiffOp{kind: DiffLineAdded, newLine: newOffset + j + 1, text: after[j]})
	}
	return out
}

func groupIntoHunks(ops []rawDiffOp, contextLines int) []DiffHunk {
	type span struct{ start, end int }
	var spans []span
	for idx, op := range ops {
		if op.kind == DiffLineContext {
			continue
		}
		s := idx - contextLines
		if s < 0 {
			s = 0
		}
		e := idx + contextLines + 1
		if e > len(ops) {
			e = len(ops)
		}
		if len(spans) > 0 && s <= spans[len(spans)-1].end {
			if e > spans[len(spans)-1].end {
				spans[len(spans)-1].end = e
			}
		} else {
			spans = append(spans, span{start: s, end: e})
		}
	}

	hunks := make([]DiffHunk, 0, len(spans))
	for _, sp := range spans {
		h := DiffHunk{Lines: make([]DiffLine, 0, sp.end-sp.start)}
		oldSet := false
		newSet := false
		for _, op := range ops[sp.start:sp.end] {
			line := DiffLine{Kind: op.kind, Text: op.text}
			if op.oldLine > 0 {
				v := op.oldLine
				line.OldLine = &v
				if !oldSet {
					h.OldStart = v
					oldSet = true
				}
				h.OldCount++
			}
			if op.newLine > 0 {
				v := op.newLine
				line.NewLine = &v
				if !newSet {
					h.NewStart = v
					newSet = true
				}
				h.NewCount++
			}
			h.Lines = append(h.Lines, line)
		}
		hunks = append(hunks, h)
	}
	return hunks
}
