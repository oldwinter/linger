// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

package mobilegateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// TunnelConfig is the complete, host-only policy. Entries only extend the
// default port list for one exact destination.
type TunnelConfig struct {
	Enabled   bool     `json:"enabled"`
	Allowlist []string `json:"allowlist"`
}

// ErrTunnelConfig identifies a rejected host policy.
var ErrTunnelConfig = errors.New("invalid intranet policy")

// ErrTunnelBlockedPort distinguishes non-overridable ports from address errors.
var ErrTunnelBlockedPort = fmt.Errorf("%w: blocked port", ErrTunnelConfig)

type tunnelDevice struct {
	streams map[*stream]context.CancelFunc
	rate    *rateLimiter
	last    time.Time
}

type tunnelManager struct {
	mu             sync.Mutex
	writeMu        sync.Mutex
	cfg            TunnelConfig
	path           string
	devices        map[string]*tunnelDevice
	owner          func(context.Context, Phone) string
	interfaces     func() ([]net.Addr, error)
	lookup         func(context.Context, string, string) ([]netip.Addr, error)
	dial           func(context.Context, string, tunnelControl) (net.Conn, error)
	idle, lifetime time.Duration
}

func newTunnelManager(cfg Config) *tunnelManager {
	m := &tunnelManager{path: cfg.TunnelSettingsPath, owner: cfg.TunnelOwner,
		devices: make(map[string]*tunnelDevice), interfaces: net.InterfaceAddrs,
		lookup: net.DefaultResolver.LookupNetIP, dial: dialTunnelPeer, idle: time.Minute, lifetime: 15 * time.Minute}
	if m.path != "" {
		m.cfg = m.readConfig()
	}
	return m
}

func (m *tunnelManager) readConfig() TunnelConfig {
	file, err := os.Open(m.path)
	if err != nil {
		return TunnelConfig{}
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 16385))
	if err != nil || len(data) > 16384 {
		return TunnelConfig{}
	}
	saved, err := DecodeTunnelConfig(bytes.NewReader(data))
	if err != nil {
		return TunnelConfig{}
	}
	policy, err := m.validate(saved)
	if err != nil {
		return TunnelConfig{}
	}
	return policy
}

// DecodeTunnelConfig requires a complete policy both on disk and on the
// Desktop control channel. Invalid persisted settings never opt in.
func DecodeTunnelConfig(r io.Reader) (TunnelConfig, error) {
	var body struct {
		Enabled   *bool    `json:"enabled"`
		Allowlist []string `json:"allowlist"`
	}
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if dec.Decode(&body) != nil || dec.Decode(new(any)) != io.EOF || body.Enabled == nil || body.Allowlist == nil {
		return TunnelConfig{}, ErrTunnelConfig
	}
	return TunnelConfig{Enabled: *body.Enabled, Allowlist: body.Allowlist}, nil
}

func (m *tunnelManager) validate(cfg TunnelConfig) (TunnelConfig, error) {
	if len(cfg.Allowlist) > 32 {
		return TunnelConfig{}, ErrTunnelConfig
	}
	policy := TunnelConfig{Enabled: cfg.Enabled, Allowlist: []string{}}
	for _, entry := range cfg.Allowlist {
		t, ok := parseTunnelTarget(entry)
		if ok && t.port != 0 && forbiddenTunnelPort(t.port) {
			return TunnelConfig{}, ErrTunnelBlockedPort
		}
		if !ok || !m.validTarget(t) || slices.Contains(policy.Allowlist, t.address()) {
			return TunnelConfig{}, ErrTunnelConfig
		}
		policy.Allowlist = append(policy.Allowlist, t.address())
	}
	return policy, nil
}

// IntranetTunnel returns a detached copy to the local control handler.
func (g *Gateway) IntranetTunnel() TunnelConfig {
	m := g.tunnels
	if m == nil {
		return TunnelConfig{Allowlist: []string{}}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return TunnelConfig{Enabled: m.cfg.Enabled, Allowlist: append([]string{}, m.cfg.Allowlist...)}
}

// SetIntranetTunnel persists the validated policy before publishing it. A
// policy change revokes existing grants, including in-flight DNS and dials.
func (g *Gateway) SetIntranetTunnel(cfg TunnelConfig) error {
	m := g.tunnels
	if m == nil {
		return errors.New("tunnel unavailable")
	}
	policy, err := m.validate(cfg)
	if err != nil {
		return err
	}
	// A slow disk must never hold up device revocation.
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	if m.path == "" {
		return errors.New("local settings unavailable")
	}
	if err := saveTunnelConfig(m.path, policy); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cfg = policy
	m.stopLocked("")
	return nil
}

func saveTunnelConfig(path string, cfg TunnelConfig) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".intranet-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if err = json.NewEncoder(file).Encode(cfg); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), path)
}

func (m *tunnelManager) stopLocked(id string) {
	for key, d := range m.devices {
		if id == "" || id == key {
			for _, cancel := range d.streams {
				cancel()
			}
		}
	}
}

func (m *tunnelManager) stop(id string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopLocked(id)
}

func (m *tunnelManager) stopSession(s *session) {
	if m == nil || s == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, d := range m.devices {
		for st, cancel := range d.streams {
			if st.session == s {
				cancel()
			}
		}
	}
}

func (m *tunnelManager) admit(id string, st *stream, cancel context.CancelFunc) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.cfg.Enabled {
		return "TUNNEL_DISABLED"
	}
	d := m.devices[id]
	if d == nil {
		for key, old := range m.devices {
			if len(old.streams) == 0 && time.Since(old.last) > time.Minute {
				delete(m.devices, key)
			}
		}
		if len(m.devices) >= 1024 {
			return "RATE_LIMITED"
		}
		d = &tunnelDevice{streams: make(map[*stream]context.CancelFunc), rate: newRateLimiter(32, time.Minute)}
		m.devices[id] = d
	}
	if len(d.streams) >= 16 {
		return "STREAM_LIMIT"
	}
	if !d.rate.Allow() {
		return "RATE_LIMITED"
	}
	d.last = time.Now()
	d.streams[st] = cancel
	return ""
}

func (m *tunnelManager) release(id string, st *stream) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if d := m.devices[id]; d != nil {
		delete(d.streams, st)
	}
}
