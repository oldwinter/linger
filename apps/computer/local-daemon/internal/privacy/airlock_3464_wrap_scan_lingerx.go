package privacy

import "strings"

// scanUnifiedWrappedRuns3464 upgrades scanUnifiedWrappedRuns3432 with
// prose4Stream3464 (16+64 token windows, O(1) period 1..32 SIMD repeat),
// fast-skip of non-opener ASCII bytes, and SIMD skip of consecutive identical
// no-op lines and break-delimited 1-token units (such as repeated "a[b]").
func scanUnifiedWrappedRuns3464(raw string, stop *bool, flushWithTrim func([]string, int) bool, onDepthExceeded func(), mask *bytePresenceMask3668, slots ...*[]textSlot) {
	if *stop {
		return
	}
	if mask != nil {
		if !mask.hasAnyWrap() && !mask.hasNonASCIIWrapOrPunct() {
			return
		}
	} else if !containsAnyASCIIByteSIMD3432(raw, "([<{`\"'*~") &&
		!strings.Contains(raw, `\"`) && !strings.Contains(raw, `\'`) &&
		!hasNonASCIIWrapOrPunctByte3595(raw) {
		return
	}
	var outSlots *[]textSlot
	if len(slots) > 0 {
		outSlots = slots[0]
	}
	var runBacking [64]string
	run := runBacking[:0]
	runBytes := 0
	var stream *prose4Stream3464
	var simpleStream *simpleLowerWordDigitStream3595
	var pCollapse *periodicCollapse3502
	lineDirty := false

	flushRun := func() {
		if pCollapse != nil {
			pCollapse.reset()
		}
		if simpleStream != nil && simpleStream.active {
			simpleStream.finish(outSlots)
			run = run[:0]
			runBytes = 0
			return
		}
		if stream != nil && stream.active {
			if stream.hasViolation() {
				var witnessLen int
				run, witnessLen = stream.copyWitness(run[:0])
				if len(run) >= 2 && witnessLen >= 12 {
					if !flushWithTrim(run, witnessLen) {
						lineDirty = true
					}
				}
			}
			stream.reset()
			run = run[:0]
			runBytes = 0
			return
		}
		if len(run) >= 2 && runBytes >= 12 {
			if !flushWithTrim(run, runBytes) {
				lineDirty = true
			}
		}
		run = run[:0]
		runBytes = 0
	}
	leaveSimpleStreamWithTail := func() {
		if simpleStream == nil || !simpleStream.active {
			return
		}
		simpleStream.finish(outSlots)
		run, runBytes = simpleStream.copyTail4(run[:0])
	}
	leaveStreamWithTail := func() {
		if stream == nil || !stream.active {
			return
		}
		if stream.hasViolation() {
			var witnessLen int
			run, witnessLen = stream.copyWitness(run[:0])
			if len(run) >= 2 && witnessLen >= 12 {
				if !flushWithTrim(run, witnessLen) {
					lineDirty = true
				}
			}
		}
		run, runBytes = stream.copyTail4(run[:0])
		stream.reset()
	}

	lineStart := 0
	noOpUnitStart := -1
	var hasLt, hasSlash bool
	if mask != nil {
		hasLt = mask.hasByte('<')
		hasSlash = hasLt && mask.hasByte('/')
	} else {
		hasLt = strings.IndexByte(raw, '<') >= 0
		hasSlash = hasLt && strings.IndexByte(raw, '/') >= 0
	}
	hasHTMLClose := hasSlash && strings.Contains(raw, "</")
	n := len(raw)
	for i := 0; i < n && !*stop; {
		c := raw[i]
		if c == ' ' || c == '\t' || c == ',' || c == ';' || c == '|' {
			i++
			continue
		}
		if c == '\n' || c == '\r' {
			if len(run) > 0 || (stream != nil && stream.active) || (simpleStream != nil && simpleStream.active) {
				flushRun()
			}
			i++
			if c == '\n' {
				if !*stop && !lineDirty {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
					}
				}
				lineStart = i
				lineDirty = false
			}
			noOpUnitStart = -1
			continue
		}
		if stream != nil && stream.active {
			if nextPos, repeated := stream.tryFastRepeat(raw, i, true); repeated {
				i = nextPos
				continue
			}
		}
		if c == '<' {
			// Ultra-fast batch path for consecutive single-level HTML tags when
			// streaming non-repeating lowercase+digit tokens (e.g. <b>word0000</b>).
			if hasHTMLClose && simpleStream != nil && simpleStream.active &&
				simpleStream.headLen >= len(simpleStream.headDec) && !simpleStream.utf8Ok &&
				i+8 < n && raw[i+1] >= 'a' && raw[i+1] <= 'z' {
				if nextI := feedSimpleHTMLTagBatch3595(raw, i, simpleStream, outSlots); nextI > i {
					i = nextI
					continue
				}
			}
			if i+3 < n && raw[i+1] != '/' && raw[i+2] != '>' &&
				(hasSlash || raw[i+1] == 'b' || raw[i+1] == 'B' || raw[i+1] == 'h' || raw[i+1] == 'H' || raw[i+1] == 'w' || raw[i+1] == 'W') {
				if tagEnd, isSelf := matchSelfClosingHTMLTag3595(raw, i); isSelf {
					i = tagEnd
					continue
				}
			}
			if hasHTMLClose {
				if htmlTok, htmlNext, htmlSlash, htmlOK := parseHTMLTagWrappedToken3502(raw, i); htmlOK {
					c0 := htmlTok[0]
					alnum0 := (c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || (c0 >= '0' && c0 <= '9')
					if (alnum0 || (!isMultilineRuleSeparator3366(htmlTok) && !isCodeCommentOrOperatorToken3366(htmlTok))) &&
						!(htmlSlash && (isBenignSlashMediaType3502(htmlTok) || looksLikeBenignSlashToken(htmlTok))) {
						if stream != nil && stream.active {
							leaveStreamWithTail()
						}
						tokStartPos := i
						i = htmlNext
						if simpleStream != nil && simpleStream.active {
							if htmlTok[len(htmlTok)-1] != '=' && isSimpleLowerWordDigitToken3378(htmlTok) {
								simpleStream.feed(htmlTok, outSlots)
								continue
							}
							leaveSimpleStreamWithTail()
						}
						run = append(run, htmlTok)
						runBytes += len(htmlTok)
						if htmlTok[len(htmlTok)-1] == '=' {
							flushRun()
						} else if len(run) == 64 && outSlots != nil {
							if simpleStream == nil {
								simpleStream = &simpleLowerWordDigitStream3595{}
							}
							if simpleStream.enter(run, outSlots) {
								run = run[:0]
								runBytes = 0
								continue
							}
							if pCollapse == nil {
								pCollapse = &periodicCollapse3502{}
							}
							pCollapse.record(tokStartPos, htmlTok)
						} else if len(run) >= 32 {
							if pCollapse == nil {
								pCollapse = &periodicCollapse3502{}
							}
							if nextSkip, pStart, pLen, keepReps, skippedBytes, collapsed := pCollapse.tryCollapse(raw, tokStartPos, htmlTok); collapsed {
								if runBytes+skippedBytes <= maxMultimodalBase64InspectBytes*2 || pCollapse.periodAllBenignWordOrIdent(pStart, pLen) {
									run = run[:len(run)-1]
									runBytes -= len(htmlTok)
									var added int
									run, added = pCollapse.appendKeptTokens(run, pStart, pLen, keepReps)
									runBytes += added
									pCollapse.reset()
									i = nextSkip
									continue
								}
							}
							pCollapse.record(tokStartPos, htmlTok)
						}
						continue
					}
				}
			}
			if i+2 < n && ((raw[i+1] >= 'a' && raw[i+1] <= 'z') || (raw[i+1] >= 'A' && raw[i+1] <= 'Z')) {
				// Avoid 3x rescanning unclosed HTML open tags with attributes
				// (e.g. "<span class=x0000>word0000 "): advance past ">" when
				// attributes carry no quote/bracket/non-ASCII wrap openers,
				// otherwise advance past "<tagName " so quoted attributes stay inspectable.
				nameEnd := i + 2
				for nameEnd < n && nameEnd-(i+1) < maxHTMLTagNameLen3502 && isHTMLTagNameByte3502(raw[nameEnd]) {
					nameEnd++
				}
				if nameEnd < n && (raw[nameEnd] == ' ' || raw[nameEnd] == '\t') {
					if len(run) > 0 || (stream != nil && stream.active) || (simpleStream != nil && simpleStream.active) {
						flushRun()
					}
					noOpUnitStart = -1
					gtLim := min(n, i+maxHTMLTagOpenLen3502)
					gt := nameEnd + 1
					plainAttr := true
					for gt < gtLim && raw[gt] != '>' {
						ch := raw[gt]
						if ch == '<' || ch == '\n' || ch == '\r' || ch == '"' || ch == '\'' || ch == '`' ||
							ch == '(' || ch == '[' || ch == '{' || ch == '*' || ch == '~' || ch >= 0x80 {
							plainAttr = false
							break
						}
						gt++
					}
					if plainAttr && gt < gtLim && raw[gt] == '>' {
						i = gt + 1
					} else {
						i = nameEnd + 1
					}
					continue
				}
			}
		}
		if closeCh := simpleWrapClose3432(c); closeCh != 0 && i+2 < n {
			isBrktOpen := isBracketOpen3502(c)
			// Fast batch path when streaming pure lowercase+digit wrapped
			// tokens (e.g. (word0000] [item0000} or JSON "w000").
			if simpleStream != nil && simpleStream.active &&
				simpleStream.headLen >= len(simpleStream.headDec) && !simpleStream.utf8Ok &&
				raw[i+1] >= 'a' && raw[i+1] <= 'z' {
				if nextI := feedSimpleWrapBatch3595(raw, i, simpleStream, outSlots); nextI > i {
					i = nextI
					continue
				}
			}
			if isDelimTokByte3432(raw[i+1]) {
				if stream != nil && stream.active && i+5 < n &&
					(raw[i+5] == closeCh || (isBrktOpen && isBracketClose3502(raw[i+5]))) {
					wrapSlice := raw[i : i+6]
					if cTok, cInv, cNonP, cVw, hit := stream.lookupWrapCache(wrapSlice); hit && !(cInv == 0 && stream.prevZeroInv) {
						stream.recordToken(i, wrapSlice, cTok, cInv, cNonP, cVw)
						i += 6
						continue
					}
				}
				j := i + 1
				hasSlash := false
				for j < n {
					ch := raw[j]
					if !isDelimTokByte3432(ch) {
						break
					}
					if ch == '/' {
						hasSlash = true
					}
					j++
				}
				eqCount := 0
				for j < n && raw[j] == '=' && eqCount < 2 {
					j++
					eqCount++
				}
				if j < n && (raw[j] == closeCh || (isBrktOpen && isBracketClose3502(raw[j]))) {
					tok := raw[i+1 : j]
					c0 := tok[0]
					alnum0 := (c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || (c0 >= '0' && c0 <= '9')
					valid := true
					if !alnum0 && (isMultilineRuleSeparator3366(tok) || isCodeCommentOrOperatorToken3366(tok)) {
						valid = false
					}
					if valid && c == '<' && isAllLowerHTMLCloseTag3386(tok) {
						valid = false
					}
					if valid && hasSlash && (isBenignSlashMediaType3502(tok) || looksLikeBenignSlashToken(tok)) {
						valid = false
					}
					if valid {
						tokStartPos := i
						wrapSlice := raw[i : j+1]
						i = j + 1
						if simpleStream != nil && simpleStream.active {
							if eqCount == 0 && isSimpleLowerWordDigitToken3378(tok) {
								simpleStream.feed(tok, outSlots)
								continue
							}
							leaveSimpleStreamWithTail()
						}
						if stream != nil && stream.active {
							if eqCount == 0 {
								if iv, np, vw, midNP, ok := classifyProse4Tok3445(tok); ok && midNP && !(iv == 0 && stream.prevZeroInv) {
									stream.recordToken(tokStartPos, wrapSlice, tok, iv, np, vw)
									continue
								}
							}
							leaveStreamWithTail()
						}
						run = append(run, tok)
						runBytes += len(tok)
						if eqCount > 0 {
							flushRun()
						} else if len(run) == 16 && len(tok) <= 3 && run[0] == tok {
							allSame := true
							for k := 1; k < 16; k++ {
								if run[k] != tok {
									allSame = false
									break
								}
							}
							if allSame {
								patEnd := i
								for patEnd < n && (raw[patEnd] == ' ' || raw[patEnd] == '\t' || raw[patEnd] == ',' || raw[patEnd] == ';' || raw[patEnd] == '|') {
									patEnd++
								}
								pat := raw[tokStartPos:patEnd]
								if len(pat) <= 12 && patEnd+len(pat) <= n {
									reps := 0
									pos := patEnd
									for pos+len(pat) <= n && raw[pos:pos+len(pat)] == pat {
										reps++
										pos += len(pat)
									}
									if reps >= 64 {
										keep := 48 + (reps % 4)
										for k := 0; k < keep; k++ {
											run = append(run, tok)
										}
										runBytes += keep * len(tok)
										i = pos
									}
								}
							}
						} else if len(run) == 64 {
							if stream == nil {
								stream = &prose4Stream3464{}
							}
							if !stream.enter(run) {
								if outSlots != nil {
									if simpleStream == nil {
										simpleStream = &simpleLowerWordDigitStream3595{}
									}
									if simpleStream.enter(run, outSlots) {
										run = run[:0]
										runBytes = 0
										continue
									}
								}
								if pCollapse == nil {
									pCollapse = &periodicCollapse3502{}
								}
								pCollapse.record(tokStartPos, tok)
							}
						} else if len(run) > 64 {
							if pCollapse == nil {
								pCollapse = &periodicCollapse3502{}
							}
							if nextSkip, pStart, pLen, keepReps, skippedBytes, collapsed := pCollapse.tryCollapse(raw, tokStartPos, tok); collapsed {
								if runBytes+skippedBytes <= maxMultimodalBase64InspectBytes*2 || pCollapse.periodAllBenignWordOrIdent(pStart, pLen) {
									run = run[:len(run)-1]
									runBytes -= len(tok)
									var added int
									run, added = pCollapse.appendKeptTokens(run, pStart, pLen, keepReps)
									runBytes += added
									pCollapse.reset()
									i = nextSkip
									continue
								}
							}
							pCollapse.record(tokStartPos, tok)
						}
						continue
					}
					if len(run) > 0 || (stream != nil && stream.active) || (simpleStream != nil && simpleStream.active) {
						flushRun()
					}
					noOpUnitStart = -1
					i++
					continue
				}
			}
		}
		if c >= 0x80 || c == '*' || c == '~' || c == '\\' || simpleWrapClose3432(c) != 0 {
			kind, openSz := matchWrapOpen3432(raw, i)
			if kind != wrapNone3432 {
				tok, nextPos, hasSlash, hadAngle, depthExceeded, ok := parseWrappedBase64Token3432(raw, i)
				if depthExceeded {
					if onDepthExceeded != nil {
						onDepthExceeded()
					}
					return
				}
				if ok && (isAlphaNum(tok[0]) || (!isMultilineRuleSeparator3366(tok) && !isCodeCommentOrOperatorToken3366(tok))) &&
					!(hadAngle && isAllLowerHTMLCloseTag3386(tok)) &&
					!(hasSlash && (isBenignSlashMediaType3502(tok) || looksLikeBenignSlashToken(tok))) {
					tokStartPos := i
					i = nextPos
					if stream != nil && stream.active {
						leaveStreamWithTail()
					}
					if simpleStream != nil && simpleStream.active {
						leaveSimpleStreamWithTail()
					}
					run = append(run, tok)
					runBytes += len(tok)
					if tok[len(tok)-1] == '=' {
						flushRun()
					} else if len(run) >= 32 {
						if pCollapse == nil {
							pCollapse = &periodicCollapse3502{}
						}
						if nextSkip, pStart, pLen, keepReps, skippedBytes, collapsed := pCollapse.tryCollapse(raw, tokStartPos, tok); collapsed {
							if runBytes+skippedBytes <= maxMultimodalBase64InspectBytes*2 || pCollapse.periodAllBenignWordOrIdent(pStart, pLen) {
								run = run[:len(run)-1]
								runBytes -= len(tok)
								var added int
								run, added = pCollapse.appendKeptTokens(run, pStart, pLen, keepReps)
								runBytes += added
								pCollapse.reset()
								i = nextSkip
								continue
							}
						}
						pCollapse.record(tokStartPos, tok)
					}
					continue
				}
				if len(run) > 0 || (stream != nil && stream.active) || (simpleStream != nil && simpleStream.active) {
					flushRun()
				}
				noOpUnitStart = -1
				i += openSz
				continue
			}
		}
		wasLen1 := len(run) == 1 && (stream == nil || !stream.active) && (simpleStream == nil || !simpleStream.active)
		if len(run) > 0 || (stream != nil && stream.active) || (simpleStream != nil && simpleStream.active) {
			flushRun()
		}
		if wasLen1 && noOpUnitStart >= 0 && !lineDirty && !*stop {
			if nextI := skipRepeatedNoOpUnit3464(raw, noOpUnitStart, i); nextI > i {
				i = nextI
				noOpUnitStart = -1
				continue
			}
			noOpUnitStart = i
		} else if noOpUnitStart < 0 && c < 0x80 {
			noOpUnitStart = i
		}
		i++
	}
	if (len(run) > 0 || (stream != nil && stream.active) || (simpleStream != nil && simpleStream.active)) && !*stop {
		flushRun()
	}
}

// detectTokenAndAssignmentSecrets3464 accelerates detectTokenAndAssignmentSecrets
// on large inputs with a 4 KiB non-escaping stack buffer and SIMD skipping of
// consecutive identical finding-free lines (e.g. thousands of repeated HTTP
// headers), preserving exact finding spans and 0-alloc behavior on small inputs.
func detectTokenAndAssignmentSecrets3464(input string, enableHighEntropy bool, minEntropyLen int, minEntropy float64) []Finding {
	return detectTokenAndAssignmentSecretsWithMask3668(input, enableHighEntropy, minEntropyLen, minEntropy, nil)
}

func detectTokenAndAssignmentSecretsWithMask3668(input string, enableHighEntropy bool, minEntropyLen int, minEntropy float64, mask *bytePresenceMask3668) []Finding {
	if len(input) >= 512 {
		return detectTokenAndAssignmentSecretsLargeWithMask3668(input, enableHighEntropy, minEntropyLen, minEntropy, mask)
	}
	var findings []Finding
	for i := 0; i < len(input); {
		if !isTokenWordByte(input[i]) {
			i++
			continue
		}
		start := i
		for i < len(input) && isTokenWordByte(input[i]) {
			i++
		}
		findings = inspectTokenAndAssignmentAtom3464(input, start, i, enableHighEntropy, minEntropyLen, minEntropy, findings)
	}
	return findings
}

func detectTokenAndAssignmentSecretsLargeWithMask3668(input string, enableHighEntropy bool, minEntropyLen int, minEntropy float64, mask *bytePresenceMask3668) []Finding {
	var hasURLScheme bool
	if mask != nil {
		hasURLScheme = mask.hasByte(':') && mask.hasByte('/') && strings.Contains(input, "://")
	} else {
		hasURLScheme = strings.Contains(input, "://")
	}
	var findings []Finding
	lastSafeSnakePfx := ""
	lastSafeSnakeLen := 0
	n := len(input)
	if !hasURLScheme {
		// Stride-5 run finder: without "://", only tokenWordClass3502 runs of
		// length >=5 can ever match. If input[i+4] has class 0, no >=5-byte run
		// can start in [i, i+4], so advance straight to i+5 in one lookup.
		prevLongEnd := 0
		for i := 0; i+5 <= n; {
			p := i + 4
			clsP := tokenWordClass3502[input[p]]
			if clsP == 0 {
				i = p + 1
				continue
			}
			flags := clsP
			start := p
			for start > i {
				cls := tokenWordClass3502[input[start-1]]
				if cls == 0 {
					break
				}
				flags |= cls
				start--
			}
			tokEnd := p + 1
			for tokEnd < n {
				cls := tokenWordClass3502[input[tokEnd]]
				if cls == 0 {
					break
				}
				flags |= cls
				tokEnd++
			}
			tokLen := tokEnd - start
			if tokLen < 5 {
				i = tokEnd + 1
				continue
			}
			prevEnd := prevLongEnd
			prevLongEnd = tokEnd + 1
			i = tokEnd + 1
			if flags&(twUpper3502|twDash3502) == 0 && tokLen < 15 && !(tokEnd+2 < n && input[tokEnd] == ':') {
				c0 := input[start]
				last := input[tokEnd-1]
				if !((tokLen == 5 || tokLen == 6) && c0 == 'b') &&
					!(tokLen >= 6 && (last == 'd' || last == 't' || last == 'y' || last == 'n' || last == 'l') && !(tokEnd < n && (input[tokEnd] == '\n' || input[tokEnd] == '\r'))) {
					if tokEnd < n && input[tokEnd] == '\n' {
						if nextI := trySkipRepeatedLongLine3668(input, start, tokEnd, prevEnd); nextI > i {
							i = nextI
							prevLongEnd = nextI
						}
					}
					continue
				}
			}
			findingsBefore := len(findings)
			findings = inspectFilteredTokenRun3668(input, start, tokEnd, flags, enableHighEntropy, minEntropyLen, minEntropy, &lastSafeSnakePfx, &lastSafeSnakeLen, findings)
			if len(findings) == findingsBefore && tokEnd < n && input[tokEnd] == '\n' {
				if nextI := trySkipRepeatedLongLine3668(input, start, tokEnd, prevEnd); nextI > i {
					i = nextI
					prevLongEnd = nextI
				}
			}
		}
		return findings
	}
	lineStart := 0
	lineFindingsBefore := 0
	for i := 0; i < n; {
		c := input[i]
		flags := tokenWordClass3502[c]
		if flags == 0 {
			i++
			if c == '\n' {
				if len(findings) == lineFindingsBefore && i < n && input[lineStart] == input[i] {
					if nextI := skipRepeatedNoOpUnit3464(input, lineStart, i); nextI > i {
						i = nextI
					}
				}
				lineStart = i
				lineFindingsBefore = len(findings)
			}
			continue
		}
		start := i
		i++
		for i < n {
			cls := tokenWordClass3502[input[i]]
			if cls == 0 {
				break
			}
			flags |= cls
			i++
		}
		tokLen := i - start
		if tokLen >= 5 || (i+2 < n && input[i] == ':' && input[i+1] == '/' && input[i+2] == '/') {
			findings = inspectFilteredTokenRun3668(input, start, i, flags, enableHighEntropy, minEntropyLen, minEntropy, &lastSafeSnakePfx, &lastSafeSnakeLen, findings)
		}
	}
	return findings
}

func inspectTokenAndAssignmentAtom3464(
	input string,
	start, i int,
	enableHighEntropy bool,
	minEntropyLen int,
	minEntropy float64,
	findings []Finding,
) []Finding {
	atom := input[start:i]

	if len(atom) >= 5 {
		// 1. Known API key prefixes & JWTs (matching internal/provider/redact/sanitize.go).
		if cat, label, risk := classifyKnownToken(atom); cat != "" {
			trimmed := strings.TrimRight(atom, ".")
			findings = append(findings, Finding{
				Start:      start,
				End:        start + len(trimmed),
				Category:   cat,
				Label:      label,
				Value:      trimmed,
				Risk:       risk,
				Confidence: 1.0,
				Source:     SourceDeterministic,
			})
		} else if enableHighEntropy && len(atom) >= minEntropyLen && isHighEntropyCandidate(input, start, i, minEntropyLen, minEntropy) {
			trimmed := strings.TrimRight(atom, ".")
			findings = append(findings, Finding{
				Start:      start,
				End:        start + len(trimmed),
				Category:   CategorySecret,
				Label:      "HIGH_ENTROPY_SECRET",
				Value:      trimmed,
				Risk:       RiskHigh,
				Confidence: 0.85,
				Source:     SourceDeterministic,
			})
		} else if len(atom) >= 12 {
			if dotFindings := detectDotDelimitedTokenSecrets(input, start, i, enableHighEntropy, minEntropyLen, minEntropy); len(dotFindings) > 0 {
				findings = append(findings, dotFindings...)
			} else if len(atom) >= 16 {
				if embeddedFindings := detectEmbeddedCamelCaseKnownSecret3290(input, start, i); len(embeddedFindings) > 0 {
					findings = append(findings, embeddedFindings...)
				}
			}
		}

		// 2. Bearer / Basic auth tokens (capture only the credential value).
		if (len(atom) == 6 && strings.EqualFold(atom, "Bearer")) || (len(atom) == 5 && strings.EqualFold(atom, "Basic")) {
			at := skipHorizontalSpace(input, i)
			end := scanValueEnd(input, at)
			if at > i && end-at >= 8 && !strings.HasPrefix(input[at:end], "{{") &&
				!isBenignAuthProseWord3595(input, start, input[at:end]) {
				findings = append(findings, Finding{
					Start:      at,
					End:        end,
					Category:   CategoryBearerToken,
					Label:      strings.ToUpper(atom) + "_TOKEN",
					Value:      input[at:end],
					Risk:       RiskHigh,
					Confidence: 0.98,
					Source:     SourceDeterministic,
				})
			}
		}

		// 3. Named credential assignments (JSON, env, shell, headers).
		if len(atom) >= 6 {
			at := i
			if start > 0 && (input[start-1] == '"' || input[start-1] == '\'') && at < len(input) && input[at] == input[start-1] {
				at++
			}
			at = skipHorizontalSpace(input, at)
			if at < len(input) && (input[at] == ':' || input[at] == '=') && isCredentialFieldName(atom) {
				at = skipHorizontalSpace(input, at+1)
				valStart, valEnd := extractAssignedValue(input, at)
				if valEnd-valStart >= 6 {
					val := input[valStart:valEnd]
					if !strings.HasPrefix(val, "{{") && !strings.HasPrefix(val, "[REDACTED") && !isBenignPlaceholderWord(val) {
						findings = append(findings, Finding{
							Start:      valStart,
							End:        valEnd,
							Category:   CategorySecret,
							Label:      "CREDENTIAL_ASSIGNMENT",
							Value:      val,
							Risk:       RiskHigh,
							Confidence: 0.92,
							Source:     SourceDeterministic,
						})
					}
				}
			}
		}
	}

	// 4. URL userinfo credentials (scheme://user:pass@host).
	if i+2 < len(input) && input[i] == ':' && input[i+1] == '/' && input[i+2] == '/' {
		at := i + 3
		end := at
		for end < len(input) && !strings.ContainsRune("/\r\n\t ?#\"'<>}", rune(input[end])) {
			end++
		}
		if sep := strings.LastIndexByte(input[at:end], '@'); sep >= 0 && strings.Contains(input[at:at+sep], ":") {
			findings = append(findings, Finding{
				Start:      at,
				End:        at + sep,
				Category:   CategorySecret,
				Label:      "URL_USERINFO_SECRET",
				Value:      input[at : at+sep],
				Risk:       RiskHigh,
				Confidence: 0.98,
				Source:     SourceDeterministic,
			})
		}
	}
	return findings
}

func feedSimpleStreamSlowPrint3595(b byte, s *simpleLowerWordDigitStream3595, outSlots *[]textSlot, pl *int, ps uint64) {
	if *pl == 6 {
		s.unpackSmall6(ps)
	} else if *pl >= len(s.printBuf) {
		s.printLen = *pl
		s.emitPrintable(outSlots)
		copy(s.printBuf[:24], s.printBuf[len(s.printBuf)-24:])
		*pl = 24
	}
	if *pl >= 0 && *pl < len(s.printBuf) {
		s.printBuf[*pl] = b
		*pl++
	}
}

func flushSimpleStreamTailRegs3595(s *simpleLowerWordDigitStream3595, t0, t1, t2, t3 string, fed int) {
	if fed >= 4 {
		s.tail4[0], s.tail4[1], s.tail4[2], s.tail4[3] = t0, t1, t2, t3
		s.tailCount = 4
		s.tailPos = 0
		return
	}
	for k := 0; k < fed; k++ {
		var tok string
		switch k {
		case 0:
			tok = t0
		case 1:
			tok = t1
		default:
			tok = t2
		}
		if s.tailCount < 4 {
			s.tail4[s.tailCount] = tok
			s.tailCount++
			if s.tailCount == 4 {
				s.tailPos = 0
			}
		} else {
			s.tail4[s.tailPos] = tok
			s.tailPos = (s.tailPos + 1) & 3
		}
	}
}

// feedSimpleHTMLTagBatch3595 streams consecutive simple "<tag>lowerDigits</tag>"
// tokens separated by horizontal/delim whitespace in one register-local loop,
// eliminating per-token heap TSAN accesses and function-call overhead under -race.
func feedSimpleHTMLTagBatch3595(raw string, i int, s *simpleLowerWordDigitStream3595, outSlots *[]textSlot) int {
	n := len(raw)
	qp, ql, pl, ps := s.qPack, s.qLen, s.printLen, s.printSmall
	var t0, t1, t2, t3 string
	fed := 0
	pos := i
	for pos < n {
		p := pos
		for p < n && (raw[p] == ' ' || raw[p] == '\t' || raw[p] == ',' || raw[p] == ';' || raw[p] == '|') {
			p++
		}
		if p+8 >= n || raw[p] != '<' || raw[p+1] < 'a' || raw[p+1] > 'z' {
			break
		}
		gt := p + 2
		for gt < n && gt-(p+1) <= 10 && raw[gt] >= 'a' && raw[gt] <= 'z' {
			gt++
		}
		if gt >= n || raw[gt] != '>' {
			break
		}
		tagLen := gt - (p + 1)
		tStart := gt + 1
		if tStart >= n || raw[tStart] < 'a' || raw[tStart] > 'z' {
			break
		}
		tEnd := tStart + 1
		for tEnd < n && raw[tEnd] >= 'a' && raw[tEnd] <= 'z' {
			tEnd++
		}
		dStart := tEnd
		for tEnd < n && raw[tEnd] >= '0' && raw[tEnd] <= '9' {
			tEnd++
		}
		closeEnd := tEnd + 2 + tagLen + 1
		if tEnd == dStart || tEnd-dStart > 4 || dStart-tStart > 16 ||
			closeEnd > n || raw[tEnd] != '<' || raw[tEnd+1] != '/' ||
			raw[tEnd+2:tEnd+2+tagLen] != raw[p+1:gt] || raw[closeEnd-1] != '>' {
			break
		}
		tok := raw[tStart:tEnd]
		for k := 0; k < len(tok); k++ {
			v := b64ValConst3502[tok[k]]
			if v >= 64 {
				continue
			}
			qp = (qp << 6) | uint32(v)
			ql++
			if ql != 4 {
				continue
			}
			ql = 0
			b0, b1, b2 := byte(qp>>16), byte(qp>>8), byte(qp)
			qp = 0
			for _, b := range [3]byte{b0, b1, b2} {
				if (b >= 0x20 && b <= 0x7e) || b == '\t' || b == '\n' || b == '\r' {
					if pl < 6 {
						ps |= uint64(b) << uint(pl*8)
						pl++
					} else {
						feedSimpleStreamSlowPrint3595(b, s, outSlots, &pl, ps)
					}
				} else if pl > 0 {
					if pl >= 6 {
						s.printLen, s.printSmall = pl, ps
						s.emitPrintable(outSlots)
					}
					pl, ps = 0, 0
				}
			}
		}
		if fed < 4 {
			switch fed {
			case 0:
				t0 = tok
			case 1:
				t1 = tok
			case 2:
				t2 = tok
			default:
				t3 = tok
			}
		} else {
			t0, t1, t2, t3 = t1, t2, t3, tok
		}
		fed++
		pos = closeEnd
	}
	if fed > 0 {
		s.qPack, s.qLen, s.printLen, s.printSmall = qp, ql, pl, ps
		flushSimpleStreamTailRegs3595(s, t0, t1, t2, t3, fed)
	}
	return pos
}

// feedSimpleWrapBatch3595 streams consecutive simple wrapped lowercase+digit
// tokens (e.g. "(word0000] [item0000}" or JSON "\"w000\",\"w001\"") in one
// register-local loop with zero per-token heap TSAN accesses under -race.
func feedSimpleWrapBatch3595(raw string, i int, s *simpleLowerWordDigitStream3595, outSlots *[]textSlot) int {
	n := len(raw)
	qp, ql, pl, ps := s.qPack, s.qLen, s.printLen, s.printSmall
	var t0, t1, t2, t3 string
	fed := 0
	pos := i
	for pos < n {
		p := pos
		for p < n && (raw[p] == ' ' || raw[p] == '\t' || raw[p] == ',' || raw[p] == ';' || raw[p] == '|') {
			p++
		}
		if p+3 >= n {
			break
		}
		openCh := raw[p]
		closeCh := simpleWrapClose3432(openCh)
		if closeCh == 0 || raw[p+1] < 'a' || raw[p+1] > 'z' {
			break
		}
		j := p + 2
		for j < n && raw[j] >= 'a' && raw[j] <= 'z' {
			j++
		}
		dStart := j
		for j < n && raw[j] >= '0' && raw[j] <= '9' {
			j++
		}
		if j == dStart || j-dStart > 4 || dStart-(p+1) > 16 || j >= n {
			break
		}
		endCh := raw[j]
		if endCh != closeCh && !(isBracketOpen3502(openCh) && isBracketClose3502(endCh)) {
			break
		}
		tok := raw[p+1 : j]
		for k := 0; k < len(tok); k++ {
			v := b64ValConst3502[tok[k]]
			if v >= 64 {
				continue
			}
			qp = (qp << 6) | uint32(v)
			ql++
			if ql != 4 {
				continue
			}
			ql = 0
			b0, b1, b2 := byte(qp>>16), byte(qp>>8), byte(qp)
			qp = 0
			for _, b := range [3]byte{b0, b1, b2} {
				if (b >= 0x20 && b <= 0x7e) || b == '\t' || b == '\n' || b == '\r' {
					if pl < 6 {
						ps |= uint64(b) << uint(pl*8)
						pl++
					} else {
						feedSimpleStreamSlowPrint3595(b, s, outSlots, &pl, ps)
					}
				} else if pl > 0 {
					if pl >= 6 {
						s.printLen, s.printSmall = pl, ps
						s.emitPrintable(outSlots)
					}
					pl, ps = 0, 0
				}
			}
		}
		if fed < 4 {
			switch fed {
			case 0:
				t0 = tok
			case 1:
				t1 = tok
			case 2:
				t2 = tok
			default:
				t3 = tok
			}
		} else {
			t0, t1, t2, t3 = t1, t2, t3, tok
		}
		fed++
		pos = j + 1
	}
	if fed > 0 {
		s.qPack, s.qLen, s.printLen, s.printSmall = qp, ql, pl, ps
		flushSimpleStreamTailRegs3595(s, t0, t1, t2, t3, fed)
	}
	return pos
}
