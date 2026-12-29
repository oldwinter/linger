// Package runcommunication exposes only the four fixed actions of a signed
// TeamHub Run. It never accepts a URL, command, authority or target from a tool.
package runcommunication

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
)

// Request describes one of the four fixed actions accepted by TeamHub.
type Request struct {
	Action  string   `json:"action"`
	Receipt string   `json:"receipt,omitempty"`
	Digest  string   `json:"digest,omitempty"`
	Text    string   `json:"text,omitempty"`
	Options []string `json:"options,omitempty"`
}

// State is the server's result for a run communication request.
type State string

const (
	// Denied means TeamHub rejected the request or the grant was unavailable.
	Denied State = "denied"
	// Unknown means delivery could not be established safely.
	Unknown State = "unknown"
	// Confirmed means TeamHub verified the requested action.
	Confirmed State = "confirmed"
	// Conflict means TeamHub detected a conflicting request.
	Conflict State = "conflict"
)

// Client sends signed run communication requests to the pinned TeamHub.
type Client struct {
	mu            sync.Mutex
	standard      bool
	profile       clicredential.Profile
	run, room     string
	bearer, grant string
	expires       time.Time
	http          *http.Client
}

// New uses only the Daemon's authenticated exchange with its pinned TeamHub.
// A missing capability on an older TeamHub leaves the tool surface absent.
func New(req clicredential.RunTokenRequest, issued clicredential.IssuedRunToken) *Client {
	if req.ContextKind != "room" || req.ContextID == "" || req.RunID == "" || req.PolicyMode != "default" ||
		req.TenantID == "" || req.AgentID == "" || issued.Profile.TenantID != req.TenantID || issued.Profile.AgentID != req.AgentID {
		return nil
	}
	c := &Client{standard: issued.CommunicationStandard, profile: issued.Profile, run: req.RunID, room: req.ContextID,
		http: &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	if !c.Renew(issued) {
		return nil
	}
	return c
}

// Standard is explicit consent from the pinned TeamHub to use the ordinary
// Room authorization path. It never substitutes for a configured reviewer.
func (c *Client) Standard() bool { return c.standard }

// Renew replaces the client's grant after validating its run and profile.
func (c *Client) Renew(issued clicredential.IssuedRunToken) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.bearer, c.grant = "", ""
	if issued.CommunicationStandard != c.standard || issued.CommunicationGrant == "" || issued.ExternalNonOwner || issued.ContextKind != "room" || issued.ContextID != c.room ||
		issued.RunID != c.run || issued.PolicyMode != "default" || issued.Profile != c.profile || c.profile.URL == "" ||
		!issued.ExpiresAt.After(time.Now()) || !clicredential.ValidRunToken(issued.AccessToken) {
		return false
	}
	c.bearer, c.grant, c.expires = issued.AccessToken, issued.CommunicationGrant, issued.ExpiresAt
	return true
}

var errCanceledBeforeTransport = errors.New("run communication canceled before transport handoff")

type preHandoffRoundTripper struct {
	base      http.RoundTripper
	allowSend func() bool
	handedOff *atomic.Bool
}

func (t preHandoffRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	refuse := func() (*http.Response, error) {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, errCanceledBeforeTransport
	}
	if req.Context().Err() != nil {
		return refuse()
	}
	if t.allowSend != nil && !t.allowSend() {
		return refuse()
	}
	if req.Context().Err() != nil {
		return refuse()
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	if t.handedOff != nil {
		t.handedOff.Store(true)
	}
	return base.RoundTrip(req)
}

// Execute sends one action and verifies an uncertain write with one receipt query. Never replay
// its body, including on redirects, timeout, truncated JSON or server errors.
func (c *Client) Execute(ctx context.Context, r Request) State {
	return c.ExecuteGuarded(ctx, r, nil)
}

// ExecuteGuarded behaves like Execute and also re-verifies allowSend immediately
// before handing each HTTP request to the underlying RoundTripper. Pre-handoff
// cancellations or allowSend refusals return Denied without marking delivery uncertain.
func (c *Client) ExecuteGuarded(ctx context.Context, r Request, allowSend func() bool) State {
	switch r.Action {
	case "reply", "progress", "decision":
		if state := c.once(ctx, r, allowSend); state != Unknown {
			return state
		}
		// A simultaneous, differently worded call may have won the same slot.
		// Only a matching request digest confirms this particular write.
		raw, err := json.Marshal(r)
		digest := sha256.Sum256(raw)
		if err == nil && ctx.Err() == nil && (allowSend == nil || allowSend()) &&
			c.once(ctx, Request{Action: "status", Receipt: r.Action, Digest: hex.EncodeToString(digest[:])}, allowSend) == Confirmed {
			return Confirmed
		}
		return Unknown
	case "status":
		if r.Text == "" && r.Options == nil {
			return c.once(ctx, r, allowSend)
		}
	}
	return Denied
}

func (c *Client) once(ctx context.Context, r Request, allowSend func() bool) State {
	c.mu.Lock()
	token, grant, expires := c.bearer, c.grant, c.expires
	valid := token != "" && grant != "" && time.Now().Before(expires)
	c.mu.Unlock()
	if !valid || ctx.Err() != nil {
		return Denied
	}
	body, err := json.Marshal(r)
	if err != nil {
		return Denied
	}
	url := strings.TrimRight(c.profile.URL, "/") + "/api/agent/v1/run-communication"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return Denied
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-TeamHub-Run-Grant", grant)
	req.Header.Set("X-TeamHub-Expected-Tenant-Id", c.profile.TenantID)
	req.Header.Set("X-TeamHub-Expected-Agent-Id", c.profile.AgentID)
	var handedOff atomic.Bool
	hc := *c.http
	hc.Transport = preHandoffRoundTripper{base: c.http.Transport, allowSend: allowSend, handedOff: &handedOff}
	res, err := hc.Do(req)
	if err != nil {
		if !handedOff.Load() || errors.Is(err, errCanceledBeforeTransport) {
			return Denied
		}
		return Unknown
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusBadRequest, http.StatusNotFound, http.StatusMethodNotAllowed:
		return Denied
	case http.StatusConflict:
		return Conflict
	case http.StatusOK:
		raw, err := io.ReadAll(io.LimitReader(res.Body, 257))
		var response struct {
			State State `json:"state"`
		}
		if err == nil && len(raw) <= 256 && json.Unmarshal(raw, &response) == nil && response.State == Confirmed {
			return Confirmed
		}
	}
	return Unknown
}
