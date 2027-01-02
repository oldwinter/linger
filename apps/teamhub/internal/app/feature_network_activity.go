package app

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type localActivity struct {
	ledger  networkactivity.Ledger
	mu      sync.Mutex
	confirm map[string]bool
	waiting map[string]pendingSend
}

type pendingSend struct {
	owner  string
	event  networkactivity.Event
	answer chan bool
}

// Both the TCP peer and every forwarded hop must be loopback. This permits
// the same-machine Web proxy, but excludes Companion and remote displays.
func localDisplay(r *http.Request) bool {
	host := func(h string) bool {
		// Parse bare addresses before host:port so a final numeric IPv6 group
		// cannot be mistaken for a port on the loopback address.
		if ip := net.ParseIP(h); ip != nil {
			return ip.IsLoopback()
		}
		name := (&url.URL{Host: h}).Hostname()
		return name == "localhost" || net.ParseIP(name).IsLoopback()
	}
	if !isLoopbackRemoteAddr(r.RemoteAddr) || !host(r.Host) {
		return false
	}
	for _, name := range []string{"X-Forwarded-For", "X-Real-IP", "X-Forwarded-Host"} {
		for _, value := range r.Header.Values(name) {
			for _, part := range strings.Split(value, ",") {
				h := strings.TrimSpace(part)
				if !host(h) {
					return false
				}
			}
		}
	}
	// The local Web proxy uses X-Forwarded-*, never RFC 7239 Forwarded.
	// Reject even repeated or empty markers instead of trusting the first value.
	for _, name := range []string{"Forwarded", "X-Linger-Mesh-Forwarded", "X-Linger-Remote-Forwarded"} {
		if len(r.Header.Values(name)) != 0 {
			return false
		}
	}
	for name := range r.Header {
		if strings.HasPrefix(strings.ToLower(name), "x-linger-companion-") {
			return false
		}
	}
	if rawOrigin, present, multiple := extractSingleOrigin(r.Header); present {
		if multiple {
			return false
		}
		origin := strings.TrimSpace(rawOrigin)
		if origin == "" || strings.HasSuffix(origin, "/") || config.OriginHostHasTrailingDot(origin) {
			return false
		}
		canonical, err := config.ParseOrigin(origin)
		if err != nil {
			return false
		}
		u, err := url.Parse(canonical)
		if err != nil || !host(u.Hostname()) {
			return false
		}
	}
	if hasCrossSiteFetchMetadata(r.Header) {
		return false
	}
	return r.Header.Get("Sec-Fetch-Site") != "cross-site"
}

func (s *localActivity) context(ctx context.Context, scope networkactivity.Scope) context.Context {
	return s.ledger.WithScope(ctx, scope, func(ctx context.Context, e networkactivity.Event) bool {
		s.mu.Lock()
		if !s.confirm[scope.Owner] {
			s.mu.Unlock()
			return true
		}
		if len(s.waiting) >= 32 || e.Target == "…" {
			s.mu.Unlock()
			return false
		}
		if s.waiting == nil {
			s.waiting = make(map[string]pendingSend)
		}
		e.State = "pending"
		e.At = time.Now().UnixMilli()
		p := pendingSend{scope.Owner, e, make(chan bool, 1)}
		s.waiting[e.ID] = p
		s.mu.Unlock()
		defer func() { s.mu.Lock(); delete(s.waiting, e.ID); s.mu.Unlock() }()
		select {
		case ok := <-p.answer:
			return ok && ctx.Err() == nil
		case <-ctx.Done():
			return false
		case <-time.After(45 * time.Second):
			return false
		}
	})
}

func (s *localActivity) snapshot(owner string) ([]networkactivity.Event, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	pending := []networkactivity.Event{}
	for _, p := range s.waiting {
		if p.owner == owner {
			pending = append(pending, p.event)
		}
	}
	return pending, s.confirm[owner]
}

func (s *localActivity) control(owner string, input api.NetworkActivityControl, visible func(string) bool) bool {
	action := string(input.Action)
	s.mu.Lock()
	switch action {
	case "enable", "disable":
		defer s.mu.Unlock()
		if action == "disable" {
			delete(s.confirm, owner)
			return true
		}
		if s.confirm == nil {
			s.confirm = make(map[string]bool)
		}
		if len(s.confirm) >= 1024 && !s.confirm[owner] {
			return false
		}
		s.confirm[owner] = true
		return true
	case "clear":
		for id, p := range s.waiting {
			if p.owner == owner {
				delete(s.waiting, id)
				p.answer <- false
			}
		}
		s.mu.Unlock()
		s.ledger.Clear(owner)
		return true
	}
	if input.Id == nil {
		s.mu.Unlock()
		return false
	}
	p, ok := s.waiting[*input.Id]
	s.mu.Unlock()
	if !ok || p.owner != owner || !visible(p.event.Room) {
		return false
	}
	command := typedcard.DecisionAnswerCommand{Decision: action}
	if action == "approve" {
		command.ApprovalScope = "once"
	}
	allow, err := typedcard.DecideOnce(command)
	if err != nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.waiting[*input.Id].answer != p.answer {
		return false
	}
	delete(s.waiting, *input.Id)
	p.answer <- allow
	return true
}

func (a *App) canParticipateInRooms(ctx context.Context, owner string, roomIDs []string) map[string]bool {
	if len(roomIDs) == 0 {
		return nil
	}
	unique := make([]string, 0, len(roomIDs))
	seen := make(map[string]struct{}, len(roomIDs))
	for _, room := range roomIDs {
		if room == "" {
			continue
		}
		if _, dup := seen[room]; dup {
			continue
		}
		seen[room] = struct{}{}
		unique = append(unique, room)
	}
	if len(unique) == 0 {
		return nil
	}
	if a.roomParticipationLookup != nil {
		return a.roomParticipationLookup(ctx, owner, unique)
	}
	if a.collaboration == nil {
		return nil
	}
	return a.collaboration.CanParticipateInRooms(ctx, owner, unique)
}

func collectNetworkActivityRooms(
	ownerEvents, unscopedAppEvents, deviceEvents, nodeEvents, pending []networkactivity.Event,
) []string {
	seen := make(map[string]struct{})
	rooms := make([]string, 0)
	add := func(room string) {
		if room == "" {
			return
		}
		if _, dup := seen[room]; dup {
			return
		}
		seen[room] = struct{}{}
		rooms = append(rooms, room)
	}
	for _, e := range ownerEvents {
		add(e.Room)
	}
	for _, e := range unscopedAppEvents {
		if e.Reason == networkactivity.ReasonBlockedByAirgap {
			add(e.Room)
		}
	}
	for _, e := range deviceEvents {
		if e.Reason == networkactivity.ReasonBlockedByAirgap {
			add(e.Room)
		}
	}
	for _, e := range nodeEvents {
		add(e.Room)
	}
	for _, e := range pending {
		add(e.Room)
	}
	return rooms
}

func (a *App) networkActivity(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if !localDisplay(c.Request) {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Network activity is available on this computer only")
		return
	}
	owner := currentPrincipal(c).Session.AccountID
	if c.Request.Method == http.MethodPost {
		rooms := map[string]bool{"": true}
		visible := func(room string) bool {
			if ok, found := rooms[room]; found {
				return ok
			}
			allowed := a.canParticipateInRooms(c.Request.Context(), owner, []string{room})
			rooms[room] = allowed[room]
			return rooms[room]
		}
		var input api.NetworkActivityControl
		if decodeJSON(c, &input) != nil || !a.activity.control(owner, input, visible) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid or expired network decision")
			return
		}
		if string(input.Action) == "clear" {
			a.activity.ledger.Clear("")
			networkactivity.Device.Clear("")
			airgap.ResetBlockedCount()
			a.clearNodeServicesAirgapEvents(c.Request.Context())
		}
		c.Status(http.StatusNoContent)
		return
	}

	pending, confirm := a.activity.snapshot(owner)
	ownerEvents := a.activity.ledger.Snapshot(owner)
	unscopedAppEvents := a.activity.ledger.Snapshot("")
	deviceEvents := networkactivity.Device.Snapshot("")
	_, _, nodeEvents := a.syncNodeServicesAirgap(c.Request.Context(), http.MethodGet, nil)

	roomIDs := collectNetworkActivityRooms(ownerEvents, unscopedAppEvents, deviceEvents, nodeEvents, pending)
	allowedRooms := a.canParticipateInRooms(c.Request.Context(), owner, roomIDs)
	visible := func(room string) bool {
		return room == "" || allowedRooms[room]
	}

	events := make([]networkactivity.Event, 0, len(ownerEvents)+len(nodeEvents))
	seen := make(map[string]struct{}, len(ownerEvents))
	for _, e := range ownerEvents {
		if !visible(e.Room) {
			continue
		}
		seen[e.ID] = struct{}{}
		events = append(events, e)
	}
	// Early tunnel refusals have no authenticated owner yet. Local display
	// alone is insufficient on a multi-account host.
	var checkedHost, isHost bool
	appendBlocked := func(source []networkactivity.Event) {
		for _, e := range source {
			if e.Kind == "intranet_tunnel" {
				if e.State != "blocked" {
					continue
				}
				if !checkedHost {
					host, err := a.resolveDeploymentHostOwnerAccountID(c.Request.Context())
					isHost = err == nil && host != "" && host == owner
					checkedHost = true
				}
				if !isHost {
					continue
				}
			} else if e.Reason != networkactivity.ReasonBlockedByAirgap {
				continue
			}
			if !visible(e.Room) {
				continue
			}
			if _, dup := seen[e.ID]; dup {
				continue
			}
			seen[e.ID] = struct{}{}
			events = append(events, e)
		}
	}
	// Include unscoped process-level blocked_by_airgap records (from both the
	// App ledger and package-global Device ledger used by standalone helpers)
	// plus Node Services blocked events on this local computer.
	appendBlocked(unscopedAppEvents)
	appendBlocked(deviceEvents)
	for _, e := range nodeEvents {
		if visible(e.Room) {
			events = append(events, e)
		}
	}
	filteredPending := make([]networkactivity.Event, 0, len(pending))
	for _, e := range pending {
		if visible(e.Room) {
			filteredPending = append(filteredPending, e)
		}
	}
	c.JSON(http.StatusOK, gin.H{"events": events, "pending": filteredPending, "confirm": confirm})
}
