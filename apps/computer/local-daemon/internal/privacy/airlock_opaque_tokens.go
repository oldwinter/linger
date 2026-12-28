package privacy

import (
	"container/list"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"math"
	"strings"
	"sync"
	"time"
)

type opaqueTokenKind string

const (
	opaqueTokenRedactedThinking opaqueTokenKind = "redacted_thinking"
	opaqueTokenEncryptedContent opaqueTokenKind = "encrypted_content"
	opaqueTokenSignature        opaqueTokenKind = "signature"
	opaqueTokenEncryptedIndex   opaqueTokenKind = "encrypted_index"

	defaultMaxOpaqueTokensPerSession = 256
	maxOpaqueTokenCaptureBytes       = 1 << 20
	maxOpaqueSSELineBytes            = defaultMaxSSELineBytes
	maxOpaqueSSEEventBytes           = maxOpaqueTokenCaptureBytes
	maxOpaqueSignatureBlocks         = 32
	maxOpaqueSignatureAccumBytes     = 64 * 1024
)

type opaqueTokenChecker func(kind opaqueTokenKind, value string) bool

type opaqueTokenDigest [sha256.Size]byte

type opaqueTokenSession struct {
	tokens        map[opaqueTokenDigest]*list.Element
	lru           *list.List
	lastAccessed  time.Time
	lastAccessSeq uint64
}

// opaqueTokenStore tracks SHA-256 digests of upstream-issued opaque reasoning
// tokens (such as Anthropic redacted_thinking.data and OpenAI encrypted_content)
// per session so echoed provider blobs can be distinguished from client-forged
// payloads without retaining raw secret bytes in memory.
type opaqueTokenStore struct {
	mu          sync.Mutex
	ttl         time.Duration
	maxSessions int
	maxPerSess  int
	now         func() time.Time
	accessSeq   uint64
	sessions    map[string]*opaqueTokenSession
}

func newOpaqueTokenStore(ttl time.Duration, maxSessions int, clock func() time.Time) *opaqueTokenStore {
	if ttl <= 0 {
		ttl = DefaultSessionTTL
	}
	if maxSessions <= 0 {
		maxSessions = DefaultMaxSessions
	}
	if clock == nil {
		clock = time.Now
	}
	return &opaqueTokenStore{
		ttl:         ttl,
		maxSessions: maxSessions,
		maxPerSess:  defaultMaxOpaqueTokensPerSession,
		now:         clock,
		sessions:    make(map[string]*opaqueTokenSession),
	}
}

func digestOpaqueToken(kind opaqueTokenKind, value string) opaqueTokenDigest {
	h := sha256.New()
	_, _ = h.Write([]byte(kind))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(value))
	var out opaqueTokenDigest
	copy(out[:], h.Sum(nil))
	return out
}

func (s *opaqueTokenStore) record(sessionID string, kind opaqueTokenKind, value string) {
	if s == nil || sessionID == "" || strings.TrimSpace(value) == "" || len(value) > maxOpaqueTokenCaptureBytes {
		return
	}
	digest := digestOpaqueToken(kind, value)
	now := s.now()

	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweepExpiredLocked(now)
	s.accessSeq++
	seq := s.accessSeq

	sess := s.sessions[sessionID]
	if sess == nil {
		for len(s.sessions) >= s.maxSessions {
			s.evictLRUSessionLocked()
		}
		sess = &opaqueTokenSession{
			tokens:        make(map[opaqueTokenDigest]*list.Element),
			lru:           list.New(),
			lastAccessed:  now,
			lastAccessSeq: seq,
		}
		s.sessions[sessionID] = sess
	} else {
		sess.lastAccessed = now
		sess.lastAccessSeq = seq
	}

	if elem, exists := sess.tokens[digest]; exists {
		sess.lru.MoveToBack(elem)
		return
	}
	for sess.lru.Len() >= s.maxPerSess {
		front := sess.lru.Front()
		if front == nil {
			break
		}
		evicted := sess.lru.Remove(front).(opaqueTokenDigest)
		delete(sess.tokens, evicted)
	}
	sess.tokens[digest] = sess.lru.PushBack(digest)
}

func (s *opaqueTokenStore) has(sessionID string, kind opaqueTokenKind, value string) bool {
	if s == nil || sessionID == "" || strings.TrimSpace(value) == "" || len(value) > maxOpaqueTokenCaptureBytes {
		return false
	}
	digest := digestOpaqueToken(kind, value)
	now := s.now()

	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.sessions[sessionID]
	if sess == nil {
		return false
	}
	if now.Sub(sess.lastAccessed) >= s.ttl {
		clearOpaqueTokenSession(sess)
		delete(s.sessions, sessionID)
		return false
	}
	s.accessSeq++
	sess.lastAccessed = now
	sess.lastAccessSeq = s.accessSeq
	elem, exists := sess.tokens[digest]
	if !exists {
		return false
	}
	sess.lru.MoveToBack(elem)
	return true
}

func (s *opaqueTokenStore) purge(sessionID string) {
	if s == nil || sessionID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if sess, exists := s.sessions[sessionID]; exists {
		clearOpaqueTokenSession(sess)
		delete(s.sessions, sessionID)
	}
}

func (s *opaqueTokenStore) purgeAll() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, sess := range s.sessions {
		clearOpaqueTokenSession(sess)
		delete(s.sessions, id)
	}
}

func (s *opaqueTokenStore) sweepExpired(now time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweepExpiredLocked(now)
}

func (s *opaqueTokenStore) sweepExpiredLocked(now time.Time) {
	for id, sess := range s.sessions {
		if now.Sub(sess.lastAccessed) >= s.ttl {
			clearOpaqueTokenSession(sess)
			delete(s.sessions, id)
		}
	}
}

func (s *opaqueTokenStore) evictLRUSessionLocked() {
	var victimID string
	var victim *opaqueTokenSession
	for id, sess := range s.sessions {
		if victim == nil ||
			sess.lastAccessed.Before(victim.lastAccessed) ||
			(sess.lastAccessed.Equal(victim.lastAccessed) && sess.lastAccessSeq < victim.lastAccessSeq) {
			victimID = id
			victim = sess
		}
	}
	if victim != nil {
		clearOpaqueTokenSession(victim)
		delete(s.sessions, victimID)
	}
}

func clearOpaqueTokenSession(sess *opaqueTokenSession) {
	if sess == nil {
		return
	}
	clear(sess.tokens)
	if sess.lru != nil {
		sess.lru.Init()
	}
}

// detectStructuredOnly runs deterministic L1 secret/PII detectors, custom
// glossary entries, and org regex rules without the Shannon high-entropy
// heuristic or loopback L2 LLM classifier. This avoids false positives and
// extra network hops on random provider IDs and cryptographic thinking
// signatures while still catching explicit secrets, PII, and DLP rules.
func (d *HybridDetector) detectStructuredOnly(text string) []Finding {
	if d == nil || text == "" {
		return nil
	}
	excluded := placeholderRanges(text)

	d.mu.RLock()
	glossary := append([]GlossaryEntry(nil), d.glossary...)
	regexMatcher := d.regexMatcher
	d.mu.RUnlock()

	var raw []Finding
	raw = append(raw, detectPEMPrivateKeys(text)...)
	raw = append(raw, detectTokenAndAssignmentSecrets(text, false, 0, 0)...)
	raw = append(raw, detectInternalIPs(text)...)
	raw = append(raw, detectEmails(text)...)
	raw = append(raw, detectCreditCards(text)...)
	raw = append(raw, detectSSNs(text)...)
	raw = append(raw, detectCNResidentIDs(text)...)
	raw = append(raw, detectPhones(text)...)
	raw = append(raw, detectGlossary(text, glossary)...)
	if regexMatcher != nil {
		raw = append(raw, regexMatcher.Detect(text)...)
	}

	filtered := make([]Finding, 0, len(raw))
	for _, f := range raw {
		if overlapsRange(f.Start, f.End, excluded) {
			continue
		}
		filtered = append(filtered, f)
	}
	return normalizeSpans(filtered, len(text))
}

func (c *airlockCore) opaqueTokenCheckerForSession(sessionID string) opaqueTokenChecker {
	if c == nil || c.vault == nil || sessionID == "" {
		return nil
	}
	return func(kind opaqueTokenKind, value string) bool {
		return c.vault.hasOpaqueToken(sessionID, kind, value)
	}
}

func (c *airlockCore) shouldCaptureOpaqueTokens(proto WireProtocol) bool {
	if c == nil || c.vault == nil || c.sessionIDFunc == nil {
		return false
	}
	return proto == ProtocolAnthropicMessages || proto == ProtocolOpenAIResponses
}

func (c *airlockCore) captureOpaqueTokensFromJSON(sessionID string, proto WireProtocol, body []byte) {
	if c == nil || c.vault == nil || sessionID == "" || len(body) == 0 {
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil {
		return
	}
	captureOpaqueTokensFromDoc(c.vault, sessionID, proto, doc)
}

func captureOpaqueTokensFromDoc(vault *Vault, sessionID string, proto WireProtocol, doc map[string]any) {
	if vault == nil || sessionID == "" || doc == nil {
		return
	}
	switch proto {
	case ProtocolAnthropicMessages:
		if content, ok := doc["content"].([]any); ok {
			for _, item := range content {
				if block, ok := item.(map[string]any); ok {
					captureAnthropicBlockOpaqueTokens(vault, sessionID, block)
				}
			}
		}
	case ProtocolOpenAIResponses:
		captureOpenAIResponsesOpaqueTokens(vault, sessionID, doc)
	}
}

func captureAnthropicBlockOpaqueTokens(vault *Vault, sessionID string, block map[string]any) {
	blockType := normalizeSourceType(stringField(block, "type"))
	switch blockType {
	case "redacted_thinking":
		if data := stringField(block, "data"); data != "" {
			vault.recordOpaqueToken(sessionID, opaqueTokenRedactedThinking, data)
		}
	case "thinking":
		if sig := stringField(block, "signature"); sig != "" {
			vault.recordOpaqueToken(sessionID, opaqueTokenSignature, sig)
		}
	}
	captureCitationEncryptedIndices(vault, sessionID, block["citations"])
}

func captureCitationEncryptedIndices(vault *Vault, sessionID string, raw any) {
	items, ok := raw.([]any)
	if !ok {
		return
	}
	for _, item := range items {
		cit, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if encIdx := stringField(cit, "encrypted_index"); encIdx != "" {
			vault.recordOpaqueToken(sessionID, opaqueTokenEncryptedIndex, encIdx)
		}
	}
}

func captureOpenAIResponsesOpaqueTokens(vault *Vault, sessionID string, doc map[string]any) {
	outputs, ok := doc["output"].([]any)
	if !ok {
		return
	}
	for _, itemAny := range outputs {
		item, ok := itemAny.(map[string]any)
		if !ok {
			continue
		}
		captureOpenAIResponsesItemOpaqueTokens(vault, sessionID, item)
	}
}

func captureOpenAIResponsesItemOpaqueTokens(vault *Vault, sessionID string, item map[string]any) {
	if enc := stringField(item, "encrypted_content"); enc != "" {
		vault.recordOpaqueToken(sessionID, opaqueTokenEncryptedContent, enc)
	}
	if content, ok := item["content"].([]any); ok {
		for _, partAny := range content {
			part, ok := partAny.(map[string]any)
			if !ok {
				continue
			}
			captureCitationEncryptedIndices(vault, sessionID, part["annotations"])
		}
	}
}

// opaqueTokenSSEObserver taps raw upstream SSE bytes without modifying them
// and records upstream-issued opaque reasoning tokens into the session Vault.
type opaqueTokenSSEObserver struct {
	vault           *Vault
	sessionID       string
	proto           WireProtocol
	sawFirstLine    bool
	lineBuf         string
	discardLine     bool
	eventData       strings.Builder
	hasEventData    bool
	discardEvent    bool
	captureDisabled bool
	sigAccum        map[int]*strings.Builder
	sigOverflowed   map[int]struct{}
}

func newOpaqueTokenSSEObserver(vault *Vault, sessionID string, proto WireProtocol) *opaqueTokenSSEObserver {
	if vault == nil || sessionID == "" {
		return nil
	}
	return &opaqueTokenSSEObserver{
		vault:     vault,
		sessionID: sessionID,
		proto:     proto,
	}
}

func (o *opaqueTokenSSEObserver) Write(p []byte) {
	if o == nil || o.captureDisabled || len(p) == 0 {
		return
	}
	s := string(p)
	for len(s) > 0 {
		if o.captureDisabled {
			return
		}
		nl := strings.IndexByte(s, '\n')
		if nl < 0 {
			if !o.discardLine {
				if len(o.lineBuf)+len(s) > maxOpaqueSSELineBytes {
					o.lineBuf = ""
					o.discardLine = true
					o.markCurrentEventOversized()
				} else {
					o.lineBuf += s
				}
			}
			return
		}
		chunk := s[:nl]
		s = s[nl+1:]
		if o.discardLine {
			o.discardLine = false
			continue
		}
		if len(o.lineBuf)+len(chunk) > maxOpaqueSSELineBytes {
			o.lineBuf = ""
			o.markCurrentEventOversized()
			continue
		}
		line := strings.TrimSuffix(o.lineBuf+chunk, "\r")
		o.lineBuf = ""
		o.processLine(line)
	}
}

// Finish closes the SSE observer. On a clean EOF it flushes a complete trailing
// JSON SSE event if present; on read errors or premature closes it discards all
// partial buffers. Unfinished incremental signature buffers that never received
// content_block_stop are always discarded.
func (o *opaqueTokenSSEObserver) Finish(cleanEOF bool) {
	if o == nil {
		return
	}
	if cleanEOF && !o.captureDisabled {
		if !o.discardLine && o.lineBuf != "" {
			line := strings.TrimSuffix(o.lineBuf, "\r")
			o.lineBuf = ""
			o.processLine(line)
		}
		if !o.discardEvent && o.hasEventData {
			o.dispatchEvent()
		}
	}
	o.lineBuf = ""
	o.discardLine = false
	o.eventData.Reset()
	o.hasEventData = false
	o.discardEvent = false
	o.discardPendingSignatures()
}

func (o *opaqueTokenSSEObserver) processLine(line string) {
	if o.captureDisabled {
		return
	}
	if !o.sawFirstLine {
		o.sawFirstLine = true
		line = strings.TrimPrefix(line, "\xef\xbb\xbf")
	}
	if line == "" {
		o.dispatchEvent()
		return
	}
	if o.discardEvent || strings.HasPrefix(line, ":") {
		return
	}
	if line == "data" {
		o.appendEventData("")
		return
	}
	if strings.HasPrefix(line, "data:") {
		val := line[len("data:"):]
		if len(val) > 0 && val[0] == ' ' {
			val = val[1:]
		}
		o.appendEventData(val)
	}
}

func (o *opaqueTokenSSEObserver) appendEventData(val string) {
	if o.discardEvent || o.captureDisabled {
		return
	}
	extra := len(val)
	if o.hasEventData {
		extra++
	}
	if o.eventData.Len()+extra > maxOpaqueSSEEventBytes {
		o.markCurrentEventOversized()
		return
	}
	if o.hasEventData {
		o.eventData.WriteByte('\n')
	}
	o.eventData.WriteString(val)
	o.hasEventData = true
}

func (o *opaqueTokenSSEObserver) markCurrentEventOversized() {
	o.eventData.Reset()
	o.hasEventData = false
	o.discardEvent = true
	o.taintActiveSignatures()
}

func (o *opaqueTokenSSEObserver) dispatchEvent() {
	if o.discardEvent {
		o.eventData.Reset()
		o.hasEventData = false
		o.discardEvent = false
		return
	}
	if !o.hasEventData {
		return
	}
	payload := strings.TrimSpace(o.eventData.String())
	o.eventData.Reset()
	o.hasEventData = false
	if payload == "" || payload == "[DONE]" || payload[0] != '{' {
		return
	}
	var frame map[string]any
	if err := json.Unmarshal([]byte(payload), &frame); err != nil {
		return
	}
	switch o.proto {
	case ProtocolAnthropicMessages:
		o.processAnthropicFrame(frame)
	case ProtocolOpenAIResponses:
		o.processOpenAIResponsesFrame(frame)
	}
}

func (o *opaqueTokenSSEObserver) processAnthropicFrame(frame map[string]any) {
	frameType := normalizeSourceType(stringField(frame, "type"))
	switch frameType {
	case "content_block_start":
		if idx, ok := nonNegativeIntField(frame, "index"); ok {
			delete(o.sigAccum, idx)
		}
		if block, ok := frame["content_block"].(map[string]any); ok {
			captureAnthropicBlockOpaqueTokens(o.vault, o.sessionID, block)
		}
	case "content_block_delta":
		delta, ok := frame["delta"].(map[string]any)
		if !ok {
			return
		}
		deltaType := normalizeSourceType(stringField(delta, "type"))
		switch deltaType {
		case "signature_delta":
			sigPart := stringField(delta, "signature")
			if sigPart == "" {
				return
			}
			idx, ok := nonNegativeIntField(frame, "index")
			if !ok {
				return
			}
			o.appendSignatureDelta(idx, sigPart)
		case "citations_delta":
			if cit, ok := delta["citation"].(map[string]any); ok {
				if encIdx := stringField(cit, "encrypted_index"); encIdx != "" {
					o.vault.recordOpaqueToken(o.sessionID, opaqueTokenEncryptedIndex, encIdx)
				}
			}
		}
	case "content_block_stop":
		if idx, ok := nonNegativeIntField(frame, "index"); ok {
			o.commitSignatureIndex(idx)
		}
	case "message_stop":
		o.discardPendingSignatures()
	}
}

func (o *opaqueTokenSSEObserver) processOpenAIResponsesFrame(frame map[string]any) {
	frameType := normalizeSourceType(stringField(frame, "type"))
	switch frameType {
	case "response.output_item.added", "response.output_item.done":
		if item, ok := frame["item"].(map[string]any); ok {
			captureOpenAIResponsesItemOpaqueTokens(o.vault, o.sessionID, item)
		}
	case "response.completed", "response.incomplete", "response.done":
		if respObj, ok := frame["response"].(map[string]any); ok {
			captureOpenAIResponsesOpaqueTokens(o.vault, o.sessionID, respObj)
		}
	}
}

func (o *opaqueTokenSSEObserver) appendSignatureDelta(idx int, part string) {
	if o.captureDisabled {
		return
	}
	if _, overflowed := o.sigOverflowed[idx]; overflowed {
		return
	}
	buf, exists := o.sigAccum[idx]
	if !exists {
		if len(o.sigAccum)+len(o.sigOverflowed) >= maxOpaqueSignatureBlocks {
			o.taintCapture()
			return
		}
		if len(part) > maxOpaqueSignatureAccumBytes {
			o.markSignatureOverflowed(idx)
			return
		}
		if o.sigAccum == nil {
			o.sigAccum = make(map[int]*strings.Builder)
		}
		buf = &strings.Builder{}
		o.sigAccum[idx] = buf
	} else if buf.Len()+len(part) > maxOpaqueSignatureAccumBytes {
		delete(o.sigAccum, idx)
		o.markSignatureOverflowed(idx)
		return
	}
	buf.WriteString(part)
}

func (o *opaqueTokenSSEObserver) markSignatureOverflowed(idx int) {
	if _, exists := o.sigOverflowed[idx]; exists {
		return
	}
	if len(o.sigAccum)+len(o.sigOverflowed) >= maxOpaqueSignatureBlocks {
		o.taintCapture()
		return
	}
	if o.sigOverflowed == nil {
		o.sigOverflowed = make(map[int]struct{})
	}
	o.sigOverflowed[idx] = struct{}{}
}

func (o *opaqueTokenSSEObserver) taintActiveSignatures() {
	if len(o.sigAccum) == 0 {
		return
	}
	if o.sigOverflowed == nil {
		o.sigOverflowed = make(map[int]struct{}, len(o.sigAccum))
	}
	for idx := range o.sigAccum {
		delete(o.sigAccum, idx)
		o.sigOverflowed[idx] = struct{}{}
	}
	if len(o.sigOverflowed) > maxOpaqueSignatureBlocks {
		o.taintCapture()
	}
}

func (o *opaqueTokenSSEObserver) commitSignatureIndex(idx int) {
	if o.captureDisabled {
		return
	}
	if _, overflowed := o.sigOverflowed[idx]; overflowed {
		delete(o.sigOverflowed, idx)
		delete(o.sigAccum, idx)
		return
	}
	if buf, exists := o.sigAccum[idx]; exists {
		if sig := buf.String(); sig != "" {
			o.vault.recordOpaqueToken(o.sessionID, opaqueTokenSignature, sig)
		}
		delete(o.sigAccum, idx)
	}
}

func (o *opaqueTokenSSEObserver) discardPendingSignatures() {
	if o.sigAccum != nil {
		clear(o.sigAccum)
		o.sigAccum = nil
	}
	if o.sigOverflowed != nil {
		clear(o.sigOverflowed)
		o.sigOverflowed = nil
	}
}

func (o *opaqueTokenSSEObserver) taintCapture() {
	o.captureDisabled = true
	o.lineBuf = ""
	o.discardLine = false
	o.eventData.Reset()
	o.hasEventData = false
	o.discardEvent = false
	o.discardPendingSignatures()
}

func nonNegativeIntField(m map[string]any, key string) (int, bool) {
	v, ok := m[key].(float64)
	if !ok || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > math.MaxInt32 || math.Trunc(v) != v {
		return 0, false
	}
	return int(v), true
}

type opaqueTokenCaptureReadCloser struct {
	src      io.ReadCloser
	observer *opaqueTokenSSEObserver
	onDone   func(bytesRead int64)
	bytes    int64
	doneOnce sync.Once
}

func (r *opaqueTokenCaptureReadCloser) finish(cleanEOF bool) {
	r.doneOnce.Do(func() {
		if r.observer != nil {
			r.observer.Finish(cleanEOF)
		}
		if r.onDone != nil {
			r.onDone(r.bytes)
		}
	})
}

func (r *opaqueTokenCaptureReadCloser) Read(p []byte) (int, error) {
	n, err := r.src.Read(p)
	if n > 0 {
		r.bytes += int64(n)
		if r.observer != nil && (err == nil || errors.Is(err, io.EOF)) {
			r.observer.Write(p[:n])
		}
	}
	if err != nil {
		r.finish(errors.Is(err, io.EOF))
	}
	return n, err
}

func (r *opaqueTokenCaptureReadCloser) Close() error {
	r.finish(false)
	return r.src.Close()
}
