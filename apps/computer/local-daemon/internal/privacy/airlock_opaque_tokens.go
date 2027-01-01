package privacy

import (
	"bytes"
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
	opaqueTokenRedactedThinking     opaqueTokenKind = "redacted_thinking"
	opaqueTokenEncryptedContent     opaqueTokenKind = "encrypted_content"
	opaqueTokenSignature            opaqueTokenKind = "signature"
	opaqueTokenEncryptedIndex       opaqueTokenKind = "encrypted_index"
	opaqueTokenThoughtSignature     opaqueTokenKind = "thought_signature"
	strictDataURIRecordKind         opaqueTokenKind = "strict_data_uri_record"
	strictDataURIQueryKind          opaqueTokenKind = "strict_data_uri_query"
	strictOversizedBase64RecordKind opaqueTokenKind = "strict_oversized_base64_record"
	strictOversizedBase64QueryKind  opaqueTokenKind = "strict_oversized_base64_query"
	strictNestedDepthRecordKind     opaqueTokenKind = "strict_nested_depth_record"
	strictNestedDepthQueryKind      opaqueTokenKind = "strict_nested_depth_query"
	strictEncodingDepthRecordKind   opaqueTokenKind = "strict_encoding_depth_record"
	strictEncodingDepthQueryKind    opaqueTokenKind = "strict_encoding_depth_query"
	strictBinaryBase64RecordKind    opaqueTokenKind = "strict_binary_base64_record"
	strictBinaryBase64QueryKind     opaqueTokenKind = "strict_binary_base64_query"

	defaultMaxOpaqueTokensPerSession = 256
	maxOpaqueTokenCaptureBytes       = 1 << 20
	maxOpaqueSSELineBytes            = defaultMaxSSELineBytes
	maxOpaqueSSEEventBytes           = maxOpaqueTokenCaptureBytes
	maxOpaqueSignatureBlocks         = 32
	maxOpaqueSignatureAccumBytes     = 64 * 1024
	maxOpaquePendingTotalBytes       = 2 << 20
	maxOpaqueCitationsPerBlock       = 64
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
	raw = append(raw, d.detectZeroWidthStripped(text, glossary, regexMatcher, false, 0, 0)...)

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
	if c == nil {
		return nil
	}
	hasStrictOpaqueDataURI := false
	hasStrictOversizedBase64 := false
	hasStrictNestedDepth := false
	hasStrictEncodingDepth := false
	hasStrictBinaryBase64 := false
	hasStrictDoSAborted := false
	return func(kind opaqueTokenKind, value string) bool {
		switch kind {
		case strictModeQueryKind3386:
			return c.policy != nil && c.policy.Config().Mode == PolicyModeStrict
		case strictFastAbortEligibleQueryKind:
			return canStrictFastAbortDoS3338(c)
		case strictDoSAbortedRecordKind:
			hasStrictDoSAborted = true
			return true
		case strictDoSAbortedQueryKind:
			return hasStrictDoSAborted
		case strictDataURIRecordKind:
			hasStrictOpaqueDataURI = true
			return true
		case strictDataURIQueryKind:
			return hasStrictOpaqueDataURI
		case strictOversizedBase64RecordKind:
			hasStrictOversizedBase64 = true
			return true
		case strictOversizedBase64QueryKind:
			return hasStrictOversizedBase64
		case strictNestedDepthRecordKind:
			hasStrictNestedDepth = true
			return true
		case strictNestedDepthQueryKind:
			return hasStrictNestedDepth
		case strictEncodingDepthRecordKind:
			hasStrictEncodingDepth = true
			return true
		case strictEncodingDepthQueryKind:
			return hasStrictEncodingDepth
		case strictBinaryBase64RecordKind:
			hasStrictBinaryBase64 = true
			return true
		case strictBinaryBase64QueryKind:
			return hasStrictBinaryBase64
		}
		if c.vault == nil || sessionID == "" {
			return false
		}
		return c.vault.hasOpaqueToken(sessionID, kind, value)
	}
}

func (c *airlockCore) shouldCaptureOpaqueTokens(proto WireProtocol) bool {
	if c == nil || c.vault == nil || c.sessionIDFunc == nil {
		return false
	}
	return proto == ProtocolOpenAIChat || proto == ProtocolAnthropicMessages || proto == ProtocolOpenAIResponses
}

func (c *airlockCore) captureOpaqueTokensFromJSON(sessionID string, proto WireProtocol, body []byte) {
	if c == nil || c.vault == nil || sessionID == "" || len(body) == 0 {
		return
	}
	if proto == ProtocolOpenAIChat {
		captureOpenAIChatThoughtSignaturesFromRawJSON(c.vault, sessionID, body)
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
	case ProtocolOpenAIChat:
		captureOpenAIChatThoughtSignatures(vault, sessionID, doc)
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

type pendingAnthropicBlock struct {
	signature        strings.Builder
	redactedThinking string
	encryptedIndices []string
	bytes            int
}

// opaqueTokenSSEObserver taps raw upstream SSE bytes without modifying them
// and records upstream-issued opaque reasoning tokens into the session Vault.
type opaqueTokenSSEObserver struct {
	vault           *Vault
	sessionID       string
	proto           WireProtocol
	sawFirstLine    bool
	lastWasCR       bool
	lineBuf         scratchByteBuffer
	discardLine     bool
	eventData       scratchByteBuffer
	inlineEvent     []byte
	hasEventData    bool
	discardEvent    bool
	captureDisabled bool
	pendingBytes    int
	pendingBlocks   map[int]*pendingAnthropicBlock
	taintedBlocks   map[int]struct{}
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
	for i := 0; i < len(p); {
		if o.captureDisabled {
			o.inlineEvent = nil
			return
		}
		if o.lastWasCR {
			o.lastWasCR = false
			if p[i] == '\n' {
				i++
				continue
			}
		}
		j := indexCRLF(p, i)
		if j < 0 {
			chunk := p[i:]
			if !o.discardLine {
				if o.lineBuf.Len()+len(chunk) > maxOpaqueSSELineBytes {
					o.lineBuf.Reset()
					o.discardLine = true
					o.markCurrentEventOversized()
				} else {
					o.lineBuf.appendBytes(chunk)
				}
			}
			break
		}
		chunk := p[i:j]
		o.lastWasCR = p[j] == '\r'
		i = j + 1
		if o.discardLine {
			o.discardLine = false
			continue
		}
		if o.lineBuf.Len() == 0 {
			if len(chunk) > maxOpaqueSSELineBytes {
				o.markCurrentEventOversized()
				continue
			}
			o.processLine(chunk, true)
			continue
		}
		if o.lineBuf.Len()+len(chunk) > maxOpaqueSSELineBytes {
			o.lineBuf.Reset()
			o.markCurrentEventOversized()
			continue
		}
		o.lineBuf.appendBytes(chunk)
		o.processLine(o.lineBuf.Bytes(), false)
		o.lineBuf.Reset()
	}
	o.materializeInlineEvent()
}

// Finish closes the SSE observer, flushing a complete trailing JSON event on
// clean EOF and discarding unfinished incremental signature buffers.
func (o *opaqueTokenSSEObserver) Finish(cleanEOF bool) {
	if o == nil {
		return
	}
	if cleanEOF && !o.captureDisabled {
		if !o.discardLine && o.lineBuf.Len() > 0 {
			o.processLine(o.lineBuf.Bytes(), false)
			o.lineBuf.Reset()
		}
		if !o.discardEvent && o.hasEventData {
			o.dispatchEvent()
		}
	}
	o.resetFraming()
	o.discardPendingBlocks()
}

func (o *opaqueTokenSSEObserver) resetFraming() {
	o.lastWasCR = false
	o.lineBuf.Reset()
	o.discardLine = false
	o.inlineEvent = nil
	o.eventData.Reset()
	o.hasEventData = false
	o.discardEvent = false
}

func (o *opaqueTokenSSEObserver) processLine(line []byte, allowInline bool) {
	if o.captureDisabled {
		return
	}
	if !o.sawFirstLine {
		o.sawFirstLine = true
		line = bytes.TrimPrefix(line, utf8BOMBytes)
	}
	if len(line) == 0 {
		o.dispatchEvent()
		return
	}
	if o.discardEvent || line[0] == ':' {
		return
	}
	if bytes.Equal(line, sseDataBytes) {
		o.appendEventData(nil, allowInline)
		return
	}
	if bytes.HasPrefix(line, sseDataColonBytes) {
		val := line[len(sseDataColonBytes):]
		if len(val) > 0 && val[0] == ' ' {
			val = val[1:]
		}
		o.appendEventData(val, allowInline)
	}
}

func (o *opaqueTokenSSEObserver) materializeInlineEvent() {
	if o.inlineEvent == nil {
		return
	}
	o.eventData.appendBytes(o.inlineEvent)
	o.inlineEvent = nil
}

func (o *opaqueTokenSSEObserver) appendEventData(val []byte, allowInline bool) {
	if o.discardEvent || o.captureDisabled {
		return
	}
	if !o.hasEventData {
		if len(val) > maxOpaqueSSEEventBytes {
			o.markCurrentEventOversized()
			return
		}
		if allowInline && len(val) > 0 {
			o.inlineEvent = val
		} else if len(val) > 0 {
			o.eventData.appendBytes(val)
		}
		o.hasEventData = true
		return
	}
	o.materializeInlineEvent()
	if o.eventData.Len()+1+len(val) > maxOpaqueSSEEventBytes {
		o.markCurrentEventOversized()
		return
	}
	o.eventData.appendByte('\n')
	o.eventData.appendBytes(val)
}

func (o *opaqueTokenSSEObserver) markCurrentEventOversized() {
	o.inlineEvent = nil
	o.eventData.Reset()
	o.hasEventData = false
	o.discardEvent = true
	o.taintActiveBlocks()
}

func (o *opaqueTokenSSEObserver) dispatchEvent() {
	if o.discardEvent {
		o.inlineEvent = nil
		o.eventData.Reset()
		o.hasEventData = false
		o.discardEvent = false
		return
	}
	if !o.hasEventData {
		return
	}
	var raw []byte
	if o.inlineEvent != nil {
		raw = o.inlineEvent
		o.inlineEvent = nil
	} else {
		raw = o.eventData.Bytes()
	}
	o.hasEventData = false
	payload := bytes.TrimSpace(raw)
	if len(payload) == 0 || bytes.Equal(payload, sseDoneBytes) || payload[0] != '{' {
		o.eventData.Reset()
		return
	}
	if o.proto == ProtocolOpenAIChat && !rawJSONHasThoughtSignature(payload) {
		o.eventData.Reset()
		return
	}
	var frame map[string]any
	err := json.Unmarshal(payload, &frame)
	o.eventData.Reset()
	if err != nil {
		return
	}
	switch o.proto {
	case ProtocolOpenAIChat:
		captureOpenAIChatThoughtSignatures(o.vault, o.sessionID, frame)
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
		idx, ok := nonNegativeIntField(frame, "index")
		if !ok {
			return
		}
		o.deletePendingBlock(idx)
		block, ok := frame["content_block"].(map[string]any)
		if !ok {
			return
		}
		o.bufferAnthropicStartBlock(idx, block)
	case "content_block_delta":
		delta, ok := frame["delta"].(map[string]any)
		if !ok {
			return
		}
		idx, ok := nonNegativeIntField(frame, "index")
		if !ok {
			return
		}
		deltaType := normalizeSourceType(stringField(delta, "type"))
		switch deltaType {
		case "signature_delta":
			if sigPart := stringField(delta, "signature"); sigPart != "" {
				o.bufferBlockSignature(idx, sigPart)
			}
		case "citations_delta":
			if cit, ok := delta["citation"].(map[string]any); ok {
				if encIdx := stringField(cit, "encrypted_index"); encIdx != "" {
					o.bufferBlockEncryptedIndex(idx, encIdx)
				}
			}
		}
	case "content_block_stop":
		if idx, ok := nonNegativeIntField(frame, "index"); ok {
			o.commitBlockIndex(idx)
		}
	case "message_stop":
		o.discardPendingBlocks()
	}
}

func (o *opaqueTokenSSEObserver) bufferAnthropicStartBlock(idx int, block map[string]any) {
	blockType := normalizeSourceType(stringField(block, "type"))
	switch blockType {
	case "redacted_thinking":
		if data := stringField(block, "data"); data != "" {
			o.bufferBlockRedactedThinking(idx, data)
		}
	case "thinking":
		if sig := stringField(block, "signature"); sig != "" {
			o.bufferBlockSignature(idx, sig)
		}
	}
	if items, ok := block["citations"].([]any); ok {
		for _, item := range items {
			cit, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if encIdx := stringField(cit, "encrypted_index"); encIdx != "" {
				o.bufferBlockEncryptedIndex(idx, encIdx)
			}
		}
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

func (o *opaqueTokenSSEObserver) getOrCreatePendingBlock(idx int) *pendingAnthropicBlock {
	if o.captureDisabled {
		return nil
	}
	if _, tainted := o.taintedBlocks[idx]; tainted {
		return nil
	}
	if pb, exists := o.pendingBlocks[idx]; exists {
		return pb
	}
	if len(o.pendingBlocks)+len(o.taintedBlocks) >= maxOpaqueSignatureBlocks {
		o.taintCapture()
		return nil
	}
	if o.pendingBlocks == nil {
		o.pendingBlocks = make(map[int]*pendingAnthropicBlock)
	}
	pb := &pendingAnthropicBlock{}
	o.pendingBlocks[idx] = pb
	return pb
}

func (o *opaqueTokenSSEObserver) deletePendingBlock(idx int) {
	if pb, exists := o.pendingBlocks[idx]; exists {
		o.pendingBytes -= pb.bytes
		if o.pendingBytes < 0 {
			o.pendingBytes = 0
		}
		delete(o.pendingBlocks, idx)
	}
}

func (o *opaqueTokenSSEObserver) markBlockTainted(idx int) {
	o.deletePendingBlock(idx)
	if _, exists := o.taintedBlocks[idx]; exists {
		return
	}
	if len(o.pendingBlocks)+len(o.taintedBlocks) >= maxOpaqueSignatureBlocks {
		o.taintCapture()
		return
	}
	if o.taintedBlocks == nil {
		o.taintedBlocks = make(map[int]struct{})
	}
	o.taintedBlocks[idx] = struct{}{}
}

func (o *opaqueTokenSSEObserver) bufferBlockSignature(idx int, part string) {
	if o.captureDisabled || part == "" {
		return
	}
	if _, tainted := o.taintedBlocks[idx]; tainted {
		return
	}
	if _, exists := o.pendingBlocks[idx]; !exists {
		if len(o.pendingBlocks)+len(o.taintedBlocks) >= maxOpaqueSignatureBlocks {
			o.taintCapture()
			return
		}
		if len(part) > maxOpaqueSignatureAccumBytes {
			o.markBlockTainted(idx)
			return
		}
	}
	if o.pendingBytes+len(part) > maxOpaquePendingTotalBytes {
		o.taintCapture()
		return
	}
	pb := o.getOrCreatePendingBlock(idx)
	if pb == nil {
		return
	}
	if pb.signature.Len()+len(part) > maxOpaqueSignatureAccumBytes {
		o.markBlockTainted(idx)
		return
	}
	pb.signature.WriteString(part)
	pb.bytes += len(part)
	o.pendingBytes += len(part)
}

func (o *opaqueTokenSSEObserver) bufferBlockRedactedThinking(idx int, data string) {
	if o.captureDisabled || data == "" {
		return
	}
	if _, tainted := o.taintedBlocks[idx]; tainted {
		return
	}
	if len(data) > maxOpaqueTokenCaptureBytes {
		o.markBlockTainted(idx)
		return
	}
	pb := o.getOrCreatePendingBlock(idx)
	if pb == nil {
		return
	}
	delta := len(data) - len(pb.redactedThinking)
	if delta > 0 && o.pendingBytes+delta > maxOpaquePendingTotalBytes {
		o.taintCapture()
		return
	}
	pb.redactedThinking = data
	pb.bytes += delta
	o.pendingBytes += delta
}

func (o *opaqueTokenSSEObserver) bufferBlockEncryptedIndex(idx int, encIdx string) {
	if o.captureDisabled || encIdx == "" {
		return
	}
	if _, tainted := o.taintedBlocks[idx]; tainted {
		return
	}
	if len(encIdx) > maxOpaqueTokenCaptureBytes {
		o.markBlockTainted(idx)
		return
	}
	pb := o.getOrCreatePendingBlock(idx)
	if pb == nil {
		return
	}
	if len(pb.encryptedIndices) >= maxOpaqueCitationsPerBlock {
		o.markBlockTainted(idx)
		return
	}
	if o.pendingBytes+len(encIdx) > maxOpaquePendingTotalBytes {
		o.taintCapture()
		return
	}
	pb.encryptedIndices = append(pb.encryptedIndices, encIdx)
	pb.bytes += len(encIdx)
	o.pendingBytes += len(encIdx)
}

func (o *opaqueTokenSSEObserver) taintActiveBlocks() {
	if len(o.pendingBlocks) == 0 {
		return
	}
	if o.taintedBlocks == nil {
		o.taintedBlocks = make(map[int]struct{}, len(o.pendingBlocks))
	}
	for idx := range o.pendingBlocks {
		delete(o.pendingBlocks, idx)
		o.taintedBlocks[idx] = struct{}{}
	}
	o.pendingBytes = 0
	if len(o.taintedBlocks) > maxOpaqueSignatureBlocks {
		o.taintCapture()
	}
}

func (o *opaqueTokenSSEObserver) commitBlockIndex(idx int) {
	if o.captureDisabled {
		return
	}
	if _, tainted := o.taintedBlocks[idx]; tainted {
		delete(o.taintedBlocks, idx)
		o.deletePendingBlock(idx)
		return
	}
	pb, exists := o.pendingBlocks[idx]
	if !exists {
		return
	}
	if sig := pb.signature.String(); sig != "" {
		o.vault.recordOpaqueToken(o.sessionID, opaqueTokenSignature, sig)
	}
	if pb.redactedThinking != "" {
		o.vault.recordOpaqueToken(o.sessionID, opaqueTokenRedactedThinking, pb.redactedThinking)
	}
	for _, encIdx := range pb.encryptedIndices {
		o.vault.recordOpaqueToken(o.sessionID, opaqueTokenEncryptedIndex, encIdx)
	}
	o.deletePendingBlock(idx)
}

func (o *opaqueTokenSSEObserver) discardPendingBlocks() {
	if o.pendingBlocks != nil {
		clear(o.pendingBlocks)
		o.pendingBlocks = nil
	}
	if o.taintedBlocks != nil {
		clear(o.taintedBlocks)
		o.taintedBlocks = nil
	}
	o.pendingBytes = 0
}

func (o *opaqueTokenSSEObserver) taintCapture() {
	o.captureDisabled = true
	o.resetFraming()
	o.discardPendingBlocks()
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
