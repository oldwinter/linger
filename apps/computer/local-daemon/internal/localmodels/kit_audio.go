package localmodels

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	kitASR = "/v1/audio/transcriptions"
	kitTTS = "/v1/audio/speech"
)

// RemoteAudioSelector is empty unless the owner explicitly enabled remote audio.
func (l *Library) RemoteAudioSelector() string {
	if l != nil && l.stateDirectory != "" {
		if source := ReadOverlay(l.stateDirectory); source != nil && source.RemoteAudio {
			return NormalizeLocalPiModel(source.RuntimeModel)
		}
	}
	return ""
}

type audioTransport struct {
	library       *Library
	toolHandle    *ToolHandle
	httpClient    *http.Client
	controlClient *sidecarHTTPClient
	failure       func(string, string) error
}

func newAudioTransport(l *Library, handle *ToolHandle, tool *Tool, client *http.Client, failure func(string, string) error) audioTransport {
	if l != nil {
		handle = l.toolHandle
	} else if handle == nil {
		handle = NewToolHandle(tool)
	}
	if client == nil {
		client = newLoopbackSpeechHTTPClient()
	}
	return audioTransport{l, handle, client, newSidecarHTTPClient(client), failure}
}

// Only older local installations allow the Daemon to control a sidecar directly.
func (a audioTransport) kitOwnsSidecars() bool {
	return a.library.RemoteAudioSelector() != "" || a.toolHandle.Current().ownsLifecycle()
}

// Pick a destination once, before validating the payload. Only a local request
// may activate a deferred installation.
func (a audioTransport) prepareAudio(ctx context.Context) (*KitClient, error) {
	if selector := a.library.RemoteAudioSelector(); selector != "" {
		client, err := a.library.remoteClient(selector, a.library.remoteFor(selector))
		if err != nil {
			return nil, a.failure(CodeToolFailed, "Invalid remote audio connection.")
		}
		return client, nil
	}
	if err := a.toolHandle.activate(ctx, false); err != nil {
		return nil, a.failure(CodeToolFailed, "Could not prepare Linger Model Runtime.")
	}
	if a.toolHandle.Current() == nil {
		return nil, a.failure(CodeToolNotInstalled, "localmodels tool is not installed")
	}
	return nil, nil
}

// Only an older installation returns a nil client without an error.
func (a audioTransport) localAudioClient(ctx context.Context, tool *Tool, gen uint64) (*KitClient, error) {
	if a.library == nil {
		if tool.hasManagement() {
			return nil, errors.New("missing Kit supervisor")
		}
		return nil, nil
	}
	client, err := a.library.modelClient(ctx, tool, gen)
	if client != nil && !client.audio {
		if tool.hasManagement() {
			return nil, errors.New("missing Kit audio support")
		}
		return nil, nil
	}
	return client, err
}

type audioSidecar interface {
	waitForActiveLoad(context.Context) error
	ensureSidecar(context.Context, bool) (string, string, error)
}

func runAudio[T any](ctx context.Context, a audioTransport, remote *KitClient, sidecar audioSidecar, send func(*KitClient) (T, error)) (T, error) {
	var zero T
	if remote != nil {
		return send(remote)
	}
	defer a.library.holdKit()()
	tool, gen := a.toolHandle.Snapshot()
	client, err := a.localAudioClient(ctx, tool, gen)
	if err != nil {
		return zero, a.failure(CodeToolFailed, "The Linger Model Runtime audio service is unavailable.")
	}
	if client != nil {
		if err := sidecar.waitForActiveLoad(ctx); err != nil {
			return zero, err
		}
		return send(client)
	}
	// Only installations predating the audio contract use the sidecar directly.
	for restart := false; ; restart = true {
		base, key, err := sidecar.ensureSidecar(ctx, restart)
		if err != nil {
			return zero, err
		}
		token, err := readSidecarAPIKey(key)
		if err != nil {
			return zero, a.failure("SIDECAR_KEY_UNREADABLE", "Could not read the local audio key.")
		}
		result, err := send(&KitClient{origin: strings.TrimRight(base, "/"), token: token, http: a.httpClient})
		var failed *audioDialFailure
		if restart || (ctx != nil && ctx.Err() != nil) || errors.Is(err, context.Canceled) || !errors.As(err, &failed) {
			return result, err
		}
	}
}

func (a audioTransport) audioCatalog(ctx context.Context, tool *Tool, gen uint64, kind string,
	run func(context.Context, *Tool, []string) (string, string, error)) (*KitClient, string, string, error) {
	client, err := a.localAudioClient(ctx, tool, gen)
	if err != nil {
		return nil, "", "", err
	}
	if client != nil {
		data, err := client.get(ctx, "/v1/library/"+kind+"/status", "", maxStatusOutputBytes)
		return client, string(data), "", err
	}
	args := []string{"-P", "-s", "-m", "localmodels", kind, "status", "--base-dir", tool.BaseDirectory, "--json"}
	stdout, stderr, err := run(ctx, tool, args)
	return nil, stdout, stderr, err
}

func (c *KitClient) voices(ctx context.Context, id string) (string, error) {
	data, err := c.get(ctx, "/v1/audio/voices?model="+url.QueryEscape(id), "", maxStatusOutputBytes)
	return string(data), err
}

func (l *Library) remoteAudioStatus(ctx context.Context, selector, path string) (*KitClient, string, error) {
	client, err := l.remoteClient(selector, l.remoteFor(selector))
	if err != nil {
		return nil, "", err
	}
	data, err := client.get(ctx, path+"/status", "", maxStatusOutputBytes)
	if err != nil || l.RemoteAudioSelector() != selector {
		return nil, "", errors.New("Kit audio status unavailable")
	}
	return client, string(data), nil
}

func (s *SpeechLibrary) refreshRemote(ctx context.Context, selector string) wire.LocalSpeechSnapshot {
	ctx, cancel := context.WithTimeout(ctx, s.statusTimeout)
	defer cancel()
	_, raw, err := s.library.remoteAudioStatus(ctx, selector, kitASR)
	snapshot, _, _, parseErr := mapSpeechStatus(raw, s.now())
	if err != nil || parseErr != nil || len(snapshot.Models) == 0 {
		snapshot = speechUnavailable(CodeToolFailed, "Remote speech is unavailable.", s.now())
	}
	snapshot.Remote = new(true)
	s.commitAndPublish(snapshot)
	return snapshot
}

func (t *TtsLibrary) refreshRemote(ctx context.Context, selector string) wire.LocalTtsSnapshot {
	ctx, cancel := context.WithTimeout(ctx, t.statusTimeout)
	defer cancel()
	client, raw, err := t.library.remoteAudioStatus(ctx, selector, kitTTS)
	snapshot, _, _, parseErr := mapTtsStatus(raw, t.now())
	if err != nil || parseErr != nil || len(snapshot.Models) == 0 {
		snapshot = ttsUnavailable(CodeToolFailed, "Remote speech synthesis is unavailable.", t.now())
	} else {
		for i, model := range snapshot.Models {
			if len(model.Voices) == 0 {
				data, err := client.voices(ctx, model.ID)
				if err == nil {
					snapshot.Models[i].Voices, _ = parseTtsVoices(data)
				}
			}
		}
	}
	snapshot.Remote = new(true)
	t.commitAndPublish(snapshot)
	return snapshot
}

// sidecarStartGate is a zero-value-safe mutual exclusion lock whose
// LockContext method unblocks promptly when the caller context cancels.
type sidecarStartGate struct {
	mu   sync.Mutex
	held bool
	done chan struct{}
}

func (g *sidecarStartGate) Lock() {
	_ = g.LockContext(context.Background())
}

func (g *sidecarStartGate) LockContext(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		g.mu.Lock()
		if !g.held {
			if err := ctx.Err(); err != nil {
				g.mu.Unlock()
				return err
			}
			g.held = true
			g.done = make(chan struct{})
			g.mu.Unlock()
			return nil
		}
		waitCh := g.done
		g.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-waitCh:
		}
	}
}

func (g *sidecarStartGate) lockWithDeadline(ctx context.Context, deadline time.Time) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if !deadline.IsZero() {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, deadline)
		defer cancel()
	}
	return g.LockContext(ctx)
}

func (g *sidecarStartGate) Unlock() {
	g.mu.Lock()
	if !g.held {
		g.mu.Unlock()
		panic("localmodels: unlock of unlocked sidecarStartGate")
	}
	close(g.done)
	g.held = false
	g.done = nil
	g.mu.Unlock()
}

// A downstream PCM callback can also return a network error. Only retry a
// failed upstream dial, never a request that has already delivered samples.
type audioDialFailure struct{ error }

func (e *audioDialFailure) Unwrap() error { return e.error }

type audioDispatchTracker struct {
	mu                  sync.Mutex
	inDial              bool
	attemptReused       bool
	attemptDispatched   bool
	confirmedDispatched bool
	activeBodySeq       uint64
}

func (t *audioDispatchTracker) onGetConn() {
	t.mu.Lock()
	defer t.mu.Unlock()
	// With redirects disabled and a non-replayable POST, net/http Transport
	// only invokes GetConn again after a reused-connection attempt failed
	// before any request bytes reached the wire (for example, a stale
	// keep-alive socket failing with EPIPE on zero bytes written). Clear
	// provisional write state from that failed reused attempt so a timeout
	// during the fresh redial stays retryable.
	if !t.confirmedDispatched && t.attemptReused {
		t.attemptDispatched = false
		t.attemptReused = false
	}
	t.inDial = true
}

func (t *audioDispatchTracker) onGotConn(info httptrace.GotConnInfo) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.inDial = false
	t.attemptReused = info.Reused
}

func (t *audioDispatchTracker) markAttemptWrite() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.inDial {
		// Ignore late write-loop callbacks from a previously aborted reused
		// connection while the replacement attempt is still dialing.
		return
	}
	t.attemptDispatched = true
	if !t.attemptReused {
		t.confirmedDispatched = true
	}
}

func (t *audioDispatchTracker) markConfirmed() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.attemptDispatched = true
	t.confirmedDispatched = true
}

func (t *audioDispatchTracker) wrapBody(rc io.ReadCloser) io.ReadCloser {
	t.mu.Lock()
	t.activeBodySeq++
	seq := t.activeBodySeq
	t.mu.Unlock()
	return &bodyReadTracker{ReadCloser: rc, tracker: t, seq: seq}
}

func (t *audioDispatchTracker) onBodyRead(seq uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.inDial || seq != t.activeBodySeq {
		return
	}
	t.attemptDispatched = true
	if !t.attemptReused {
		t.confirmedDispatched = true
	}
}

func (t *audioDispatchTracker) mayHaveDispatched() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.confirmedDispatched || t.attemptDispatched
}

type bodyReadTracker struct {
	io.ReadCloser
	tracker *audioDispatchTracker
	seq     uint64
}

func (b *bodyReadTracker) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if n > 0 {
		b.tracker.onBodyRead(b.seq)
	}
	return n, err
}

func isRetryableSidecarDialError(ctx context.Context, err error, requestDispatched bool) bool {
	if err == nil {
		return false
	}
	if ctx != nil && ctx.Err() != nil {
		return false
	}
	if errors.Is(err, context.Canceled) {
		return false
	}
	if requestDispatched {
		return false
	}
	var op *net.OpError
	if errors.As(err, &op) && op.Op == "dial" {
		return true
	}
	if errors.Is(err, context.DeadlineExceeded) {
		// Caller context is still active and no connection or request write
		// started, so DeadlineExceeded came from a per-attempt dial timeout.
		return true
	}
	return false
}

func (c *KitClient) postAudio(ctx context.Context, path, media string, data []byte, stream bool, asrFinal *bool) (*http.Response, error) {
	if err := c.checkAirgap(); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.origin+path, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", media)
	if asrFinal != nil {
		phase := "0"
		if *asrFinal {
			phase = "1"
		}
		req.Header.Set("X-Linger-ASR-Final", phase)
	}
	var dispatch audioDispatchTracker
	trace := &httptrace.ClientTrace{
		GetConn: func(string) {
			dispatch.onGetConn()
		},
		GotConn: func(info httptrace.GotConnInfo) {
			dispatch.onGotConn(info)
		},
		WroteHeaderField: func(string, []string) {
			dispatch.markAttemptWrite()
		},
		WroteHeaders: func() {
			dispatch.markAttemptWrite()
		},
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			if info.Err == nil {
				dispatch.markConfirmed()
				return
			}
			dispatch.markAttemptWrite()
		},
		GotFirstResponseByte: func() {
			dispatch.markConfirmed()
		},
	}
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
	if len(data) > 0 {
		req.Body = dispatch.wrapBody(req.Body)
		req.GetBody = func() (io.ReadCloser, error) {
			return dispatch.wrapBody(io.NopCloser(bytes.NewReader(data))), nil
		}
	}
	client := *c.http
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if stream {
		client.Timeout = 0
	} else if client.Timeout == 0 {
		client.Timeout = defaultSpeechHTTPTimeout
	}
	kind := "text"
	if path == kitASR {
		kind = "audio"
	}
	resp, err := doObserved(&client, req, "media", kind)
	if isRetryableSidecarDialError(ctx, err, dispatch.mayHaveDispatched()) {
		return nil, &audioDialFailure{err}
	}
	return resp, err
}
