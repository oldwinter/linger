// Package networkactivity records only bounded, process-local application traffic.
// It never stores a request, URL, header, error string, payload, or credential.
package networkactivity

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const MaxEvents = 2000
const Retention = 15 * time.Minute

// Canonical traffic source names recorded in networkactivity events.
const (
	SourceModel           = "model"
	SourceSearch          = "search"
	SourceSync            = "sync"
	SourceRelay           = "relay"
	SourceGarden          = "garden"
	SourceGateway         = "gateway"
	SourceUnifiedGateway  = "unified_gateway"
	SourceWorldRadio      = "world_radio"
	SourceAtlasVideo      = "atlas_video"
	SourceCitationFavicon = "citation_favicon"
	SourceTrustA2A        = "trust_a2a"
	SourceBrowser         = "browser"
	SourceCLITools        = "cli_tools"
)

// ReasonBlockedByAirgap tags network activity events stopped before dialing by
// local Air-Gapped Mode.
const ReasonBlockedByAirgap = "blocked_by_airgap"

// ErrBlockedByAirgap reports that a request was stopped before dialing because
// Air-Gapped Mode restricts traffic to loopback-only destinations.
var ErrBlockedByAirgap = errors.New("outbound request blocked by air-gapped mode")

type airgapRequestChecker struct {
	check func(req *http.Request) bool
}

var registeredAirgapChecker atomic.Pointer[airgapRequestChecker]

// SetAirgapChecker registers the process-wide Air-Gapped Mode pre-dial gate so
// every observed transport stops non-loopback requests with 0 bytes sent.
func SetAirgapChecker(check func(req *http.Request) bool) {
	if check == nil {
		registeredAirgapChecker.Store(nil)
		return
	}
	registeredAirgapChecker.Store(&airgapRequestChecker{check: check})
}

func blockedByAirgap(req *http.Request) bool {
	checker := registeredAirgapChecker.Load()
	return checker != nil && checker.check != nil && checker.check(req)
}

type Scope struct {
	Tunnel *TunnelActivity `json:"-"`
	Owner  string
	Room   string
	Turn   string
}

type Event struct {
	Tunnel    *TunnelActivity `json:"-"`
	ID        string          `json:"id"`
	At        int64           `json:"at"`
	Source    string          `json:"source"`
	Kind      string          `json:"kind"`
	Target    string          `json:"target"`
	Boundary  string          `json:"boundary"`
	Sent      int64           `json:"sent"`
	Received  int64           `json:"received"`
	Estimated bool            `json:"estimated"`
	State     string          `json:"state"`
	Reason    string          `json:"reason,omitempty"`
	Room      string          `json:"room,omitempty"`
	Turn      string          `json:"turn,omitempty"`
	owner     string
}

type Ledger struct {
	mu         sync.Mutex
	events     []Event
	nextSinkID uint64
	sinks      []sinkEntry
	nowMilli   func() int64
	newID      func() string
	mappedIDs  map[string]string
}

func (l *Ledger) currentTimeMilli() int64 {
	if l.nowMilli != nil {
		return l.nowMilli()
	}
	return time.Now().UnixMilli()
}

func (l *Ledger) nextEventID() string {
	if l == nil {
		return newEventID()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.newID == nil {
		return newEventID()
	}
	id := l.newID()
	if l.mappedIDs == nil {
		l.mappedIDs = make(map[string]string)
	}
	l.mappedIDs[id] = id
	return id
}

func (l *Ledger) resolveEventIDLocked(existing string) string {
	if l.newID == nil {
		return existing
	}
	if mapped, ok := l.mappedIDs[existing]; ok {
		return mapped
	}
	id := l.newID()
	if l.mappedIDs == nil {
		l.mappedIDs = make(map[string]string)
	}
	if existing != "" {
		l.mappedIDs[existing] = id
	}
	l.mappedIDs[id] = id
	return id
}

type key struct{}
type observation struct {
	ledger *Ledger
	scope  Scope
	before func(context.Context, Event) bool
}

// WithScope binds the authenticated caller before any request is constructed.
func (l *Ledger) WithScope(ctx context.Context, scope Scope, before func(context.Context, Event) bool) context.Context {
	return context.WithValue(ctx, key{}, observation{l, scope, before})
}

// Device is read only over the owner-only daemon bridge. Multi-user servers
// use an App-owned Ledger and never collect unscoped traffic.
var Device Ledger

func (l *Ledger) prune(now int64) {
	cut := now - Retention.Milliseconds()
	for len(l.events) > 0 && l.events[0].At < cut {
		l.events[0] = Event{}
		l.events = l.events[1:]
	}
}

func (l *Ledger) Snapshot(owner string) []Event {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune(l.currentTimeMilli())
	out := make([]Event, 0)
	for _, e := range l.events {
		if e.owner == owner {
			out = append(out, e)
		}
	}
	return out
}

func (l *Ledger) Clear(owner string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	kept := l.events[:0]
	for _, e := range l.events {
		if e.owner != owner {
			kept = append(kept, e)
		}
	}
	clear(l.events[len(kept):])
	l.events = kept
}

// RecordBlocked appends a zero-byte blocked event for an outbound attempt that
// was refused before dialing (for example under Air-Gapped mode).
func (l *Ledger) RecordBlocked(scope Scope, source, kind, host string) {
	l.RecordBlockedWithReason(scope, source, kind, host, "")
}

// RecordBlockedWithReason records one pre-dial blocked attempt with 0 bytes
// transferred and an explicit structured reason code.
func (l *Ledger) RecordBlockedWithReason(scope Scope, source, kind, targetHost, reason string) {
	if l == nil {
		return
	}
	if source == "" {
		source = SourceSync
	}
	if kind == "" {
		kind = "unknown"
	}
	cleanedHost := target(targetHost)
	if source == SourceCLITools || source == SourceWorldRadio || source == SourceBrowser || source == SourceAtlasVideo || source == SourceCitationFavicon {
		cleanedHost = sanitizeWorldRadioHost(targetHost)
	}
	l.record(Event{
		ID:       l.nextEventID(),
		Source:   source,
		Kind:     kind,
		Target:   cleanedHost,
		Tunnel:   scope.Tunnel,
		Boundary: "blocked",
		State:    "blocked",
		Reason:   reason,
		Room:     scope.Room,
		Turn:     scope.Turn,
		owner:    scope.Owner,
	})
}

// RecordTransfer appends a bounded metadata-only transfer event (such as a
// completed local model or engine download executed by a helper subprocess).
// It never stores URLs, headers, payloads, or credentials.
func (l *Ledger) RecordTransfer(
	scope Scope,
	source, kind, targetHost string,
	sent, received int64,
	estimated bool,
	state string,
) {
	if l == nil {
		return
	}
	if source == "" {
		source = SourceModel
	}
	if kind == "" {
		kind = "download"
	}
	if sent < 0 {
		sent = 0
	}
	if received < 0 {
		received = 0
	}
	switch state {
	case "complete", "failed", "cancelled", "partial":
	default:
		state = "complete"
	}
	cleanedHost := target(targetHost)
	if source == SourceCLITools {
		cleanedHost = sanitizeWorldRadioHost(targetHost)
	}
	b := "internet"
	if cleanedHost == "localhost" {
		b = "local"
	} else if ip := net.ParseIP(cleanedHost); ip != nil {
		switch {
		case ip.IsLoopback():
			b = "local"
		case ip.IsPrivate() || ip.IsLinkLocalUnicast():
			b = "lan"
		}
	}
	l.record(Event{
		ID:        l.nextEventID(),
		Source:    source,
		Kind:      kind,
		Target:    cleanedHost,
		Boundary:  b,
		Sent:      sent,
		Received:  received,
		Estimated: estimated,
		State:     state,
		Room:      scope.Room,
		Turn:      scope.Turn,
		owner:     scope.Owner,
	})
}

func newEventID() string {
	var nonce [12]byte
	_, _ = rand.Read(nonce[:])
	return hex.EncodeToString(nonce[:])
}

// BlockedCount returns the number of retained blocked events matching owner
// (or all owners when owner is empty) and optional reason.
func (l *Ledger) BlockedCount(owner, reason string) int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune(l.currentTimeMilli())
	count := 0
	for _, e := range l.events {
		if owner != "" && e.owner != owner {
			continue
		}
		if e.State != "blocked" {
			continue
		}
		if reason != "" && e.Reason != reason {
			continue
		}
		count++
	}
	return count
}

func (l *Ledger) record(e Event) {
	l.mu.Lock()
	e.ID = l.resolveEventIDLocked(e.ID)
	e.At = l.currentTimeMilli()
	obs := ObservedEvent{Owner: e.owner, Event: e}
	sinks := l.snapshotSinksLocked()
	l.prune(e.At)
	// Coalesce stream fragments without losing the direction or time of bytes.
	coalesced := false
	for i := len(l.events) - 1; i >= 0 && l.events[i].At/250 == e.At/250; i-- {
		last := l.events[i]
		if last.ID == e.ID && last.State == e.State && last.Boundary == e.Boundary && (last.Sent > 0) == (e.Sent > 0) {
			e.Sent += last.Sent
			e.Received += last.Received
			l.events[i] = e
			coalesced = true
			break
		}
	}
	if !coalesced {
		if len(l.events) >= MaxEvents {
			l.events[0] = Event{}
			l.events = l.events[1:]
		}
		l.events = append(l.events, e)
	}
	l.mu.Unlock()
	if len(sinks) > 0 {
		dispatchSinks(sinks, obs)
	}
}

func boundary(peer net.Addr, opaque bool) string {
	if peer == nil {
		return "unknown"
	}
	addr, _, err := net.SplitHostPort(peer.String())
	if err != nil {
		return "unknown"
	}
	ip := net.ParseIP(addr)
	switch {
	case ip == nil || ip.IsUnspecified() || ip.IsMulticast():
		return "unknown"
	case ip.IsLoopback():
		if opaque {
			return "proxy"
		}
		return "local"
	case ip.IsPrivate() || ip.IsLinkLocalUnicast():
		return "lan"
	case ip.IsGlobalUnicast():
		return "internet"
	default:
		return "unknown"
	}
}

func isDiscordGatewayResumeHost(host string) bool {
	var prefix string
	switch {
	case strings.HasSuffix(host, ".gateway.discord.gg"):
		prefix = strings.TrimSuffix(host, ".gateway.discord.gg")
	case strings.HasSuffix(host, ".discord.gg"):
		prefix = strings.TrimSuffix(host, ".discord.gg")
	default:
		return false
	}
	if len(prefix) == 0 || len(prefix) > 63 {
		return false
	}
	if prefix[0] == '-' || prefix[len(prefix)-1] == '-' {
		return false
	}
	for i := 0; i < len(prefix); i++ {
		c := prefix[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return false
		}
	}
	return true
}

// Only fixed service domains and IP addresses are displayable. Arbitrary
// subdomains may contain tenant identifiers, filenames or opaque secrets.
func target(host string) string {
	host = strings.ToLower(host)
	switch host {
	case "localhost", "api.tavily.com", "api.search.brave.com", "api.firecrawl.dev", "api.you.com", "ydc-index.io", "html.duckduckgo.com", "api.exa.ai", "api.openai.com", "api.anthropic.com", "github.com", "api.github.com", "api.linear.app", "slack.com", "files.slack.com", "wss-primary.slack.com", "wss-backup.slack.com", "backend.composio.dev", "huggingface.co", "www.huggingface.co", "hf.co", "cdn-lfs.huggingface.co", "cdn-lfs-us-1.huggingface.co", "cdn-lfs-eu-1.huggingface.co", "cas-bridge.xethub.hf.co", "transfer.xethub.hf.co", "hf-mirror.com", "www.hf-mirror.com", "cdn-lfs.hf-mirror.com", "modelscope.cn", "www.modelscope.cn", "pypi.org", "files.pythonhosted.org", "api.telegram.org", "ilinkai.weixin.qq.com", "novac2c.cdn.weixin.qq.com", "discord.com", "gateway.discord.gg", "cdn.discordapp.com", "media.discordapp.net", "api.dingtalk.com", "oapi.dingtalk.com", "wss-open-connection.dingtalk.com":
		return host
	}
	if isDiscordGatewayResumeHost(host) {
		return host
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	return "…"
}

var ErrDenied = errors.New("network request declined")

// ErrBlocked reports an outbound request refused by policy before any socket
// dial occurs (zero bytes sent or received). It wraps ErrDenied.
var ErrBlocked = fmt.Errorf("%w: blocked by outbound policy", ErrDenied)

type transport struct {
	base           http.RoundTripper
	source, kind   string
	device, opaque bool
	allow          func(context.Context, Event) bool
	fallbackLedger *Ledger
}

func ServerTransport(base http.RoundTripper, source, kind string) http.RoundTripper {
	return transport{base: base, source: source, kind: kind}
}

// GuardedServerTransport wraps base like ServerTransport and evaluates allow
// before every outbound request. Returning false closes the request body,
// records a zero-byte state="blocked", boundary="blocked" event, and fails with
// ErrBlocked without dialing the network.
func GuardedServerTransport(base http.RoundTripper, ledger *Ledger, source, kind string, allow func(context.Context, Event) bool) http.RoundTripper {
	return transport{
		base:           base,
		source:         source,
		kind:           kind,
		allow:          allow,
		fallbackLedger: ledger,
	}
}

func DeviceTransport(base http.RoundTripper, source, kind string, opaque bool) http.RoundTripper {
	return transport{base: base, source: source, kind: kind, device: true, opaque: opaque}
}

func (t transport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	o, _ := req.Context().Value(key{}).(observation)
	if t.device && o.ledger == nil {
		o.ledger = &Device
	}
	if o.ledger == nil && t.fallbackLedger != nil {
		o.ledger = t.fallbackLedger
	}
	if t.allow != nil {
		blocked := Event{
			ID:       o.ledger.nextEventID(),
			Source:   t.source,
			Kind:     t.kind,
			Target:   target(req.URL.Hostname()),
			Boundary: "blocked",
			State:    "blocked",
			Room:     o.scope.Room,
			Turn:     o.scope.Turn,
			owner:    o.scope.Owner,
		}
		if !t.allow(req.Context(), blocked) {
			if req.Body != nil {
				_ = req.Body.Close()
			}
			if o.ledger != nil {
				o.ledger.record(blocked)
			}
			return nil, ErrBlocked
		}
	}
	if o.ledger == nil {
		if blockedByAirgap(req) {
			if req.Body != nil {
				_ = req.Body.Close()
			}
			return nil, ErrBlockedByAirgap
		}
		return base.RoundTrip(req)
	}
	e := Event{ID: o.ledger.nextEventID(), Source: t.source, Kind: t.kind, Target: target(req.URL.Hostname()), Boundary: "unknown", Room: o.scope.Room, Turn: o.scope.Turn, owner: o.scope.Owner}
	if blockedByAirgap(req) {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		e.State = "blocked"
		e.Boundary = "blocked"
		e.Reason = ReasonBlockedByAirgap
		o.ledger.record(e)
		return nil, ErrBlockedByAirgap
	}
	// A GET's encoded query is application data too. Only its length survives.
	queryBytes := int64(len(req.URL.RawQuery))
	if o.before != nil && t.source == "search" {
		preview := e
		if port := req.URL.Port(); port != "" && e.Target != "…" {
			preview.Target = net.JoinHostPort(e.Target, port)
		}
		preview.Sent = max(0, req.ContentLength) + queryBytes
		preview.Estimated = req.ContentLength < 0
		if !o.before(req.Context(), preview) || req.Context().Err() != nil {
			if req.Body != nil {
				_ = req.Body.Close()
			}
			e.State = "blocked"
			e.Boundary = "blocked"
			o.ledger.record(e)
			return nil, ErrDenied
		}
	}
	var mu sync.Mutex
	var consumed atomic.Int64
	var wrote bool
	log := func(state string, up, down int64, estimated bool) {
		item := e
		item.State = state
		item.Sent = up
		item.Received = down
		item.Estimated = estimated
		o.ledger.record(item)
	}
	trace := &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			mu.Lock()
			defer mu.Unlock()
			e.Boundary = boundary(info.Conn.RemoteAddr(), t.opaque || t.source == "gateway")
			if e.Boundary == "local" && e.Target != "localhost" && !net.ParseIP(e.Target).IsLoopback() {
				e.Boundary = "proxy"
			}
			log("active", 0, 0, false)
		},
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			mu.Lock()
			defer mu.Unlock()
			if wrote {
				return
			}
			wrote = true
			n := consumed.Swap(0)
			if info.Err == nil {
				if req.ContentLength > 0 {
					n = req.ContentLength
				}
				n += queryBytes
			}
			log("sent", n, 0, info.Err != nil)
		},
	}
	out := req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
	if req.Body != nil && req.Body != http.NoBody {
		out.Body = &reader{ReadCloser: req.Body, observe: func(n int, _ error) { consumed.Add(int64(n)) }}
	}
	resp, err := base.RoundTrip(out)
	mu.Lock()
	defer mu.Unlock()
	if !wrote {
		wrote = true
		n := consumed.Swap(0)
		if err == nil {
			if req.ContentLength > 0 {
				n = req.ContentLength
			}
			n += queryBytes
		}
		log("sent", n, 0, err != nil)
	}
	if err != nil {
		log(result(req.Context(), err), 0, 0, false)
		return resp, err
	}
	status := resp.StatusCode
	if resp.Body == nil || resp.Body == http.NoBody {
		log(completion(status), 0, 0, false)
		return resp, nil
	}
	var done bool
	finish := func(n int, readErr error) {
		mu.Lock()
		defer mu.Unlock()
		if done {
			return
		}
		state := "receiving"
		if readErr != nil {
			done = true
			if readErr == io.EOF {
				state = completion(status)
			} else {
				state = result(req.Context(), readErr)
			}
		}
		if n > 0 || done {
			log(state, 0, int64(n), false)
		}
	}
	resp.Body = &reader{ReadCloser: resp.Body, observe: finish, closed: func() { finish(0, io.ErrUnexpectedEOF) }}
	return resp, nil
}

func completion(status int) string {
	if status >= 400 {
		return "failed"
	}
	if status >= 300 && status < 400 {
		return "redirect"
	}
	return "complete"
}

func result(ctx context.Context, err error) string {
	if ctx.Err() != nil || errors.Is(err, context.Canceled) {
		return "cancelled"
	}
	if err == io.ErrUnexpectedEOF {
		return "partial"
	}
	return "failed"
}

type reader struct {
	io.ReadCloser
	observe func(int, error)
	closed  func()
}

func (r *reader) Read(p []byte) (int, error) {
	n, err := r.ReadCloser.Read(p)
	r.observe(n, err)
	return n, err
}

func (r *reader) Close() error {
	err := r.ReadCloser.Close()
	if r.closed != nil {
		r.closed()
	}
	return err
}

// Socket counts complete application frames, excluding transport framing.
type Socket struct {
	event  Event
	ledger *Ledger
}

func NewSocket(peer net.Addr, host string) Socket {
	return NewSourceSocket(nil, Scope{}, peer, host, SourceSync, "unknown")
}

// NewSourceSocket creates a Socket tagged with an explicit source (such as
// SourceRelay, SourceSync, or SourceGarden) and kind. When ledger is nil,
// frames are recorded on the process-local Device ledger.
func NewSourceSocket(ledger *Ledger, scope Scope, peer net.Addr, host, source, kind string) Socket {
	if source == "" {
		source = SourceSync
	}
	if kind == "" {
		kind = "unknown"
	}
	e := Event{
		ID:       ledger.nextEventID(),
		Source:   source,
		Kind:     kind,
		Target:   target(host),
		Boundary: boundary(peer, false),
		Room:     scope.Room,
		Turn:     scope.Turn,
		owner:    scope.Owner,
	}
	if e.Boundary == "local" && e.Target != "localhost" && !net.ParseIP(host).IsLoopback() {
		e.Boundary = "proxy"
	}
	return Socket{event: e, ledger: ledger}
}

func (s Socket) targetLedger() *Ledger {
	if s.ledger != nil {
		return s.ledger
	}
	return &Device
}

func (s Socket) Frame(sent, received int) {
	if s.event.ID == "" {
		return
	}
	e := s.event
	e.Sent = int64(sent)
	e.Received = int64(received)
	e.State = "receiving"
	if sent > 0 {
		e.State = "sent"
	}
	s.targetLedger().record(e)
}

// RecordBlocked records a zero-byte blocked event on the socket's ledger.
func (s Socket) RecordBlocked() {
	if s.event.ID == "" {
		return
	}
	e := s.event
	e.Sent = 0
	e.Received = 0
	e.State = "blocked"
	e.Boundary = "blocked"
	s.targetLedger().record(e)
}

// ModelChunk accepts only fixed-format application metadata from the managed
// runtime. A loopback socket with no verified engine reveals only a first hop.
func ModelChunk(scope Scope, engine bool, id, address, state string, sent, received int64) {
	ip := net.ParseIP(address)
	if ip == nil || len(id) != 36 || sent < 0 || received < 0 || sent > 1<<40 || received > 1<<40 {
		return
	}
	if raw, err := hex.DecodeString(strings.ReplaceAll(id, "-", "")); err != nil || len(raw) != 16 {
		return
	}
	switch state {
	case "active", "sent", "complete", "redirect", "failed":
	case "received":
		state = "receiving"
	default:
		return
	}
	Device.record(Event{ID: id, Source: "model", Kind: "prompt", Target: ip.String(), Boundary: boundary(&net.TCPAddr{IP: ip}, !engine), Sent: sent, Received: received, Room: scope.Room, Turn: scope.Turn, State: state})
}

func RoomScope(key, agent, run string) Scope {
	var parts []string
	if json.Unmarshal([]byte(key), &parts) == nil && len(parts) == 4 && parts[0] == "meta" && parts[1] == agent && parts[2] == "room" && len(parts[3]) <= 128 && len(run) <= 128 {
		return Scope{Room: parts[3], Turn: run}
	}
	return Scope{}
}
