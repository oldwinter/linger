package companion_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

var (
	compiledCloudBinaryPath string
	compiledCloudBinaryDir  string
)

// TestMain compiles the real services/companion-cloud Go binary once for the
// entire E2E package so every test launches an isolated real server process.
func TestMain(m *testing.M) {
	tmpDir, err := os.MkdirTemp("", "companion-cloud-e2e-bin-*")
	if err != nil {
		fmt.Fprintf(os.Stderr, "create companion-cloud build temp dir: %v\n", err)
		os.Exit(1)
	}
	compiledCloudBinaryDir = tmpDir
	compiledCloudBinaryPath = filepath.Join(tmpDir, "companion-cloud")
	if runtime.GOOS == "windows" {
		compiledCloudBinaryPath += ".exe"
	}

	if err := buildCompanionCloudBinary(compiledCloudBinaryPath); err != nil {
		_ = os.RemoveAll(tmpDir)
		fmt.Fprintf(os.Stderr, "build services/companion-cloud binary: %v\n", err)
		os.Exit(1)
	}

	code := m.Run()
	_ = os.RemoveAll(tmpDir)
	os.Exit(code)
}

func repoRootPath() (string, error) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		return "", errors.New("locate companion_full_loop_test source path")
	}
	// apps/teamhub/tests/integration/companion/harness_test.go -> repo root is 5 levels up.
	root := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", "..", ".."))
	if _, err := os.Stat(filepath.Join(root, "services", "companion-cloud", "go.mod")); err != nil {
		return "", fmt.Errorf("locate services/companion-cloud from %s: %w", root, err)
	}
	return root, nil
}

func buildCompanionCloudBinary(outPath string) error {
	root, err := repoRootPath()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	goBin := filepath.Join(runtime.GOROOT(), "bin", "go")
	cmd := exec.CommandContext(ctx, goBin, "build", "-trimpath", "-o", outPath, "./cmd/companion-cloud")
	cmd.Dir = filepath.Join(root, "services", "companion-cloud")
	cmd.Env = append(withoutEnvKeys(os.Environ(), "GOROOT", "GOTOOLCHAIN"), "CGO_ENABLED=0")
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w\n%s", err, string(output))
	}
	return nil
}

func withoutEnvKeys(env []string, drop ...string) []string {
	dropSet := make(map[string]struct{}, len(drop))
	for _, k := range drop {
		dropSet[strings.ToUpper(k)] = struct{}{}
	}
	out := make([]string, 0, len(env))
	for _, entry := range env {
		name, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if _, skip := dropSet[strings.ToUpper(name)]; skip {
			continue
		}
		out = append(out, entry)
	}
	return out
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type companionCloudOptions struct {
	Mode            string // "cloud" | "self-hosted"
	DNSResolverAddr string
	RelayPublicURL  string
}

type companionCloudProcess struct {
	t        *testing.T
	mode     string
	baseURL  string
	wsURL    string
	dataDir  string
	dbPath   string
	blobDir  string
	cmd      *exec.Cmd
	output   *syncBuffer
	exited   chan error
	stopOnce sync.Once
}

func reserveLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve loopback port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		t.Fatalf("close port reservation listener: %v", err)
	}
	return port
}

// startCompanionCloud starts a real services/companion-cloud subprocess backed
// by SQLite and a local blob directory on disk.
func startCompanionCloud(t *testing.T, opts companionCloudOptions) *companionCloudProcess {
	t.Helper()
	mode := opts.Mode
	if mode == "" {
		mode = "self-hosted"
	}
	relayPublicURL := opts.RelayPublicURL
	if relayPublicURL == "" {
		relayPublicURL = "wss://relay.companion.example"
	}
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "companion.db")
	blobDir := filepath.Join(dataDir, "blobs")
	port := reserveLoopbackPort(t)
	listenAddr := fmt.Sprintf("127.0.0.1:%d", port)
	baseURL := "http://" + listenAddr
	wsURL := "ws://" + listenAddr

	args := []string{
		"serve",
		"--mode", mode,
		"--listen", listenAddr,
		"--public-url", baseURL,
		"--relay-public-url", relayPublicURL,
		"--data-dir", dataDir,
		"--database-url", "sqlite://" + dbPath,
	}
	if opts.DNSResolverAddr != "" {
		args = append(args, "--dns-resolver", opts.DNSResolverAddr)
	}

	cmd := exec.Command(compiledCloudBinaryPath, args...)
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + dataDir,
		"TMPDIR=" + dataDir,
	}
	output := &syncBuffer{}
	cmd.Stdout = output
	cmd.Stderr = output
	if err := cmd.Start(); err != nil {
		t.Fatalf("start companion-cloud subprocess: %v", err)
	}

	proc := &companionCloudProcess{
		t:       t,
		mode:    mode,
		baseURL: baseURL,
		wsURL:   wsURL,
		dataDir: dataDir,
		dbPath:  dbPath,
		blobDir: blobDir,
		cmd:     cmd,
		output:  output,
		exited:  make(chan error, 1),
	}
	go func() {
		proc.exited <- cmd.Wait()
		close(proc.exited)
	}()
	t.Cleanup(proc.Stop)

	client := &http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(15 * time.Second)
	for {
		select {
		case exitErr := <-proc.exited:
			t.Fatalf("companion-cloud exited before /readyz became ready: %v\noutput:\n%s", exitErr, output.String())
		default:
		}
		resp, err := client.Get(baseURL + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return proc
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("companion-cloud did not become ready at %s/readyz\noutput:\n%s", baseURL, output.String())
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func (p *companionCloudProcess) Stop() {
	p.stopOnce.Do(func() {
		if p.cmd == nil || p.cmd.Process == nil {
			return
		}
		_ = p.cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-p.exited:
		case <-time.After(5 * time.Second):
			_ = p.cmd.Process.Kill()
			<-p.exited
		}
		if p.t.Failed() {
			p.t.Logf("companion-cloud (%s) output:\n%s", p.mode, p.output.String())
		}
	})
}

// runRedeemCreate invokes the real companion-cloud redeem-create CLI subcommand
// against the server's SQLite database and returns the generated plaintext codes.
func (p *companionCloudProcess) runRedeemCreate(t *testing.T, plan string, days, count, maxUses int) []string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, compiledCloudBinaryPath,
		"redeem-create",
		"--mode", p.mode,
		"--data-dir", p.dataDir,
		"--database-url", "sqlite://"+p.dbPath,
		"--plan", plan,
		"--days", fmt.Sprintf("%d", days),
		"--count", fmt.Sprintf("%d", count),
		"--max-uses", fmt.Sprintf("%d", maxUses),
		"--format", "json",
	)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + p.dataDir, "TMPDIR=" + p.dataDir}
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("companion-cloud redeem-create failed: %v\n%s", err, string(raw))
	}
	var parsed struct {
		Codes []string `json:"codes"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("decode redeem-create output: %v\nraw: %s", err, string(raw))
	}
	if len(parsed.Codes) != count {
		t.Fatalf("redeem-create returned %d codes, want %d", len(parsed.Codes), count)
	}
	return parsed.Codes
}

type entitlementKeyResponse struct {
	ActiveKid string `json:"active_kid"`
	Keys      []struct {
		Kid       string `json:"kid"`
		Alg       string `json:"alg"`
		PublicKey string `json:"public_key"`
		Active    bool   `json:"active"`
	} `json:"keys"`
}

func (p *companionCloudProcess) fetchEntitlementKeys(t *testing.T) (activeKid, activePubB64 string) {
	t.Helper()
	resp, err := http.Get(p.baseURL + "/v1/entitlements/keys")
	if err != nil {
		t.Fatalf("GET /v1/entitlements/keys: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("GET /v1/entitlements/keys status %d: %s", resp.StatusCode, string(body))
	}
	var parsed entitlementKeyResponse
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		t.Fatalf("decode /v1/entitlements/keys: %v", err)
	}
	for _, k := range parsed.Keys {
		if k.Kid == parsed.ActiveKid || k.Active {
			return k.Kid, k.PublicKey
		}
	}
	t.Fatalf("no active public key in /v1/entitlements/keys response: %+v", parsed)
	return "", ""
}

// observingProxy forwards all HTTP requests directly to a real companion-cloud
// subprocess while counting requests and recording observed status codes.
type observingProxy struct {
	server       *httptest.Server
	requests     atomic.Int64
	conflicts409 atomic.Int64
	mu           sync.Mutex
	statusByPath []string
}

func newObservingProxy(t *testing.T, targetBaseURL string) *observingProxy {
	t.Helper()
	target, err := url.Parse(targetBaseURL)
	if err != nil {
		t.Fatalf("parse proxy target: %v", err)
	}
	op := &observingProxy{}
	rp := httputil.NewSingleHostReverseProxy(target)
	rp.ModifyResponse = func(resp *http.Response) error {
		if resp.StatusCode == http.StatusConflict {
			op.conflicts409.Add(1)
		}
		op.mu.Lock()
		op.statusByPath = append(op.statusByPath, fmt.Sprintf("%s %s -> %d", resp.Request.Method, resp.Request.URL.Path, resp.StatusCode))
		op.mu.Unlock()
		return nil
	}
	op.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		op.requests.Add(1)
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(op.server.Close)
	return op
}

func (op *observingProxy) URL() string { return op.server.URL }

// diskSyncAdapter is a real local-filesystem SyncSourceAdapter backed by an OS
// directory on disk, with zero in-memory faking.
type diskSyncAdapter struct {
	name string
	root string
}

func newDiskSyncAdapter(t *testing.T, name string) *diskSyncAdapter {
	t.Helper()
	return &diskSyncAdapter{name: name, root: t.TempDir()}
}

func (a *diskSyncAdapter) Name() string { return a.name }

func (a *diskSyncAdapter) writeFile(t *testing.T, relPath string, content string) {
	t.Helper()
	full := filepath.Join(a.root, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(full), 0o750); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
}

func (a *diskSyncAdapter) readFile(t *testing.T, relPath string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(a.root, filepath.FromSlash(relPath)))
	if err != nil {
		t.Fatalf("read %s: %v", relPath, err)
	}
	return string(raw)
}

func (a *diskSyncAdapter) listFiles(t *testing.T) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(a.root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(a.root, p)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		out[filepath.ToSlash(rel)] = string(raw)
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", a.root, err)
	}
	return out
}

func (a *diskSyncAdapter) Collect(_ context.Context, _, _ string) ([]companionclient.SyncFile, error) {
	var files []companionclient.SyncFile
	err := filepath.WalkDir(a.root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(a.root, p)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		files = append(files, companionclient.SyncFile{
			Path:      filepath.ToSlash(rel),
			Content:   raw,
			UpdatedAt: info.ModTime().UTC(),
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	return files, nil
}

func (a *diskSyncAdapter) Apply(_ context.Context, _, _ string, files []companionclient.SyncFile) error {
	for _, f := range files {
		clean := filepath.Clean(filepath.FromSlash(f.Path))
		if clean == "." || strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
			return fmt.Errorf("unsafe sync path %q", f.Path)
		}
		full := filepath.Join(a.root, clean)
		if f.Deleted {
			if err := os.Remove(full); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(full), 0o750); err != nil {
			return err
		}
		if err := os.WriteFile(full, f.Content, 0o600); err != nil {
			return err
		}
	}
	return nil
}

// localTXTDNSServer is a minimal RFC 1035 UDP DNS responder answering real TXT
// queries from companion-cloud's net.Resolver without touching external DNS.
type localTXTDNSServer struct {
	conn    net.PacketConn
	mu      sync.RWMutex
	records map[string][]string
	queries atomic.Int64
	done    chan struct{}
}

func startLocalTXTDNSServer(t *testing.T) *localTXTDNSServer {
	t.Helper()
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen UDP DNS responder: %v", err)
	}
	s := &localTXTDNSServer{
		conn:    conn,
		records: map[string][]string{},
		done:    make(chan struct{}),
	}
	go s.serve()
	t.Cleanup(func() {
		_ = conn.Close()
		<-s.done
	})
	return s
}

func (s *localTXTDNSServer) Addr() string {
	return s.conn.LocalAddr().String()
}

func (s *localTXTDNSServer) SetTXT(host string, values ...string) {
	key := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	s.mu.Lock()
	s.records[key] = append([]string(nil), values...)
	s.mu.Unlock()
}

func (s *localTXTDNSServer) serve() {
	defer close(s.done)
	buf := make([]byte, 2048)
	for {
		n, peer, err := s.conn.ReadFrom(buf)
		if err != nil {
			return
		}
		if n < 12 {
			continue
		}
		s.queries.Add(1)
		reply := s.buildResponse(buf[:n])
		if len(reply) > 0 {
			_, _ = s.conn.WriteTo(reply, peer)
		}
	}
}

func (s *localTXTDNSServer) buildResponse(req []byte) []byte {
	qname, qEnd, ok := parseDNSName(req, 12)
	if !ok || qEnd+4 > len(req) {
		return nil
	}
	qtype := binary.BigEndian.Uint16(req[qEnd : qEnd+2])
	qclass := binary.BigEndian.Uint16(req[qEnd+2 : qEnd+4])
	questionBytes := req[12 : qEnd+4]

	key := strings.ToLower(strings.TrimSuffix(qname, "."))
	s.mu.RLock()
	values := append([]string(nil), s.records[key]...)
	s.mu.RUnlock()

	var resp bytes.Buffer
	// DNS Header (12 bytes): ID, Flags, QDCOUNT, ANCOUNT, NSCOUNT, ARCOUNT.
	resp.Write(req[0:2])
	if qtype != 16 || qclass != 1 || len(values) == 0 {
		// Standard response with NXDOMAIN (RCODE=3) when TXT record is absent.
		_ = binary.Write(&resp, binary.BigEndian, uint16(0x8183))
		_ = binary.Write(&resp, binary.BigEndian, uint16(1))
		_ = binary.Write(&resp, binary.BigEndian, uint16(0))
		_ = binary.Write(&resp, binary.BigEndian, uint16(0))
		_ = binary.Write(&resp, binary.BigEndian, uint16(0))
		resp.Write(questionBytes)
		return resp.Bytes()
	}

	_ = binary.Write(&resp, binary.BigEndian, uint16(0x8180))
	_ = binary.Write(&resp, binary.BigEndian, uint16(1))
	_ = binary.Write(&resp, binary.BigEndian, uint16(len(values)))
	_ = binary.Write(&resp, binary.BigEndian, uint16(0))
	_ = binary.Write(&resp, binary.BigEndian, uint16(0))
	resp.Write(questionBytes)

	for _, txt := range values {
		txtBytes := []byte(txt)
		if len(txtBytes) > 255 {
			txtBytes = txtBytes[:255]
		}
		// Pointer to QNAME at offset 12 (0xC00C).
		resp.Write([]byte{0xc0, 0x0c})
		_ = binary.Write(&resp, binary.BigEndian, uint16(16)) // TYPE=TXT
		_ = binary.Write(&resp, binary.BigEndian, uint16(1))  // CLASS=IN
		_ = binary.Write(&resp, binary.BigEndian, uint32(60)) // TTL=60s
		_ = binary.Write(&resp, binary.BigEndian, uint16(1+len(txtBytes)))
		resp.WriteByte(byte(len(txtBytes)))
		resp.Write(txtBytes)
	}
	return resp.Bytes()
}

func parseDNSName(packet []byte, offset int) (string, int, bool) {
	var labels []string
	idx := offset
	for {
		if idx >= len(packet) {
			return "", 0, false
		}
		length := int(packet[idx])
		idx++
		if length == 0 {
			break
		}
		if length&0xc0 != 0 || idx+length > len(packet) {
			return "", 0, false
		}
		labels = append(labels, string(packet[idx:idx+length]))
		idx += length
	}
	return strings.Join(labels, "."), idx, true
}

// revocablePhoneStore implements mobilegateway.Phones for real Noise_XK E2EE
// relay sessions and instant device revocation checks.
type revocablePhoneStore struct {
	mu      sync.Mutex
	known   map[string]mobilegateway.Phone
	revoked map[string]bool
	invites map[string]string // invite -> phoneID
}

func newRevocablePhoneStore(invites map[string]string) *revocablePhoneStore {
	return &revocablePhoneStore{
		known:   map[string]mobilegateway.Phone{},
		revoked: map[string]bool{},
		invites: invites,
	}
}

func (p *revocablePhoneStore) Resume(_ context.Context, publicKey []byte) (mobilegateway.Phone, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.revoked[string(publicKey)] {
		return mobilegateway.Phone{}, mobilegateway.ErrPhoneRevoked
	}
	phone, ok := p.known[string(publicKey)]
	if !ok {
		return mobilegateway.Phone{}, mobilegateway.ErrUnknownPhone
	}
	return phone, nil
}

func (p *revocablePhoneStore) Pair(_ context.Context, req mobilegateway.PairRequest) (mobilegateway.Phone, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	phoneID, ok := p.invites[req.Invite]
	if !ok {
		return mobilegateway.Phone{}, mobilegateway.ErrInviteInvalid
	}
	delete(p.invites, req.Invite)
	phone := mobilegateway.Phone{
		ID:            phoneID,
		SessionDigest: []byte("digest-" + phoneID),
	}
	p.known[string(req.PublicKey)] = phone
	return phone, nil
}

func (p *revocablePhoneStore) Revoke(publicKey []byte) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.known, string(publicKey))
	p.revoked[string(publicKey)] = true
}

// noiseRelayClient speaks the exact linger-mobile/1 Noise_XK_25519_ChaChaPoly_SHA256
// wire protocol over a real WebSocket to companion-cloud /v1/connect/{host_id}.
type noiseRelayClient struct {
	conn       *websocket.Conn
	send       *noise.CipherState
	recv       *noise.CipherState
	welcome    noiseWelcomePayload
	wireFrames [][]byte
}

type noiseHelloPayload struct {
	Type     string `json:"type"`
	Invite   string `json:"invite,omitempty"`
	Name     string `json:"name,omitempty"`
	Platform string `json:"platform,omitempty"`
}

type noiseWelcomePayload struct {
	Type    string `json:"type"`
	PhoneID string `json:"phone_id,omitempty"`
	Name    string `json:"name,omitempty"`
	Code    string `json:"code,omitempty"`
}

type noiseRequestHead struct {
	Method  string              `json:"method"`
	Path    string              `json:"path"`
	Headers map[string][]string `json:"headers,omitempty"`
}

type noiseResponseHead struct {
	Status  int                 `json:"status"`
	Headers map[string][]string `json:"headers,omitempty"`
}

const (
	wireFrameRequest  byte = 1
	wireFrameData     byte = 2
	wireFrameEnd      byte = 3
	wireFrameResponse byte = 4
	wireFrameReset    byte = 5
)

func generateNoiseClientKey(t *testing.T) noise.DHKey {
	t.Helper()
	key, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatalf("generate Noise X25519 keypair: %v", err)
	}
	return key
}

func dialNoiseRelayClient(t *testing.T, wsBaseURL, hostID string, hostPublicKey []byte, clientStatic noise.DHKey, hello noiseHelloPayload) (*noiseRelayClient, error) {
	t.Helper()
	conn, resp, err := websocket.DefaultDialer.Dial(wsBaseURL+"/v1/connect/"+hostID, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return nil, fmt.Errorf("dial relay /v1/connect/%s: %w", hostID, err)
	}

	prologue := append([]byte("linger-mobile/1"), hostPublicKey...)
	cs := noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256)
	hs, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   cs,
		Pattern:       noise.HandshakeXK,
		Initiator:     true,
		Prologue:      prologue,
		StaticKeypair: clientStatic,
		PeerStatic:    hostPublicKey,
	})
	if err != nil {
		_ = conn.Close()
		return nil, err
	}

	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))

	// Message 1: -> e, es
	msg1, _, _, err := hs.WriteMessage(nil, nil)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, msg1); err != nil {
		_ = conn.Close()
		return nil, err
	}

	// Message 2: <- e, ee
	mt, msg2, err := conn.ReadMessage()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	if mt != websocket.BinaryMessage {
		_ = conn.Close()
		return nil, fmt.Errorf("expected binary handshake msg2, got type %d", mt)
	}
	if _, _, _, err := hs.ReadMessage(nil, msg2); err != nil {
		_ = conn.Close()
		return nil, err
	}

	// Message 3: -> s, se (encrypted hello payload)
	helloBytes, err := json.Marshal(hello)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	msg3, sendCS, recvCS, err := hs.WriteMessage(nil, helloBytes)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, msg3); err != nil {
		_ = conn.Close()
		return nil, err
	}

	// Welcome frame encrypted with responder->initiator transport cipher.
	mt, welcomeCT, err := conn.ReadMessage()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	if mt != websocket.BinaryMessage {
		_ = conn.Close()
		return nil, fmt.Errorf("expected binary welcome frame, got type %d", mt)
	}
	welcomePlain, err := recvCS.Decrypt(nil, nil, welcomeCT)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	var welcome noiseWelcomePayload
	if err := json.Unmarshal(welcomePlain, &welcome); err != nil {
		_ = conn.Close()
		return nil, err
	}
	_ = conn.SetReadDeadline(time.Time{})
	_ = conn.SetWriteDeadline(time.Time{})

	return &noiseRelayClient{
		conn:    conn,
		send:    sendCS,
		recv:    recvCS,
		welcome: welcome,
	}, nil
}

func (c *noiseRelayClient) sendFrame(kind byte, stream uint32, payload []byte) error {
	raw := make([]byte, 5+len(payload))
	raw[0] = kind
	binary.BigEndian.PutUint32(raw[1:5], stream)
	copy(raw[5:], payload)
	ct, err := c.send.Encrypt(nil, nil, raw)
	if err != nil {
		return err
	}
	c.wireFrames = append(c.wireFrames, append([]byte(nil), ct...))
	_ = c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return c.conn.WriteMessage(websocket.BinaryMessage, ct)
}

func (c *noiseRelayClient) doHTTP(stream uint32, method, reqPath string, body []byte) (noiseResponseHead, []byte, error) {
	headBytes, err := json.Marshal(noiseRequestHead{
		Method:  method,
		Path:    reqPath,
		Headers: map[string][]string{"Content-Type": {"application/json"}},
	})
	if err != nil {
		return noiseResponseHead{}, nil, err
	}
	if err := c.sendFrame(wireFrameRequest, stream, headBytes); err != nil {
		return noiseResponseHead{}, nil, err
	}
	if len(body) > 0 {
		if err := c.sendFrame(wireFrameData, stream, body); err != nil {
			return noiseResponseHead{}, nil, err
		}
	}
	if err := c.sendFrame(wireFrameEnd, stream, nil); err != nil {
		return noiseResponseHead{}, nil, err
	}

	var (
		respHead noiseResponseHead
		respBody bytes.Buffer
	)
	for {
		_ = c.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		mt, ct, err := c.conn.ReadMessage()
		if err != nil {
			return noiseResponseHead{}, nil, err
		}
		if mt != websocket.BinaryMessage {
			continue
		}
		c.wireFrames = append(c.wireFrames, append([]byte(nil), ct...))
		plain, err := c.recv.Decrypt(nil, nil, ct)
		if err != nil {
			return noiseResponseHead{}, nil, err
		}
		if len(plain) < 5 {
			return noiseResponseHead{}, nil, errors.New("short response frame")
		}
		kind := plain[0]
		gotStream := binary.BigEndian.Uint32(plain[1:5])
		payload := plain[5:]
		if gotStream != stream {
			continue
		}
		switch kind {
		case wireFrameResponse:
			if err := json.Unmarshal(payload, &respHead); err != nil {
				return noiseResponseHead{}, nil, err
			}
		case wireFrameData:
			respBody.Write(payload)
		case wireFrameEnd:
			return respHead, respBody.Bytes(), nil
		case wireFrameReset:
			return noiseResponseHead{}, nil, fmt.Errorf("stream %d reset: %s", stream, string(payload))
		}
	}
}

func (c *noiseRelayClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close()
}

func newTestSecretBox(t *testing.T, seed byte) *secretbox.Box {
	t.Helper()
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{seed}, 32)))
	if err != nil {
		t.Fatalf("new secretbox: %v", err)
	}
	return box
}

func strPtr(v string) *string { return &v }
func boolPtr(v bool) *bool    { return &v }

func waitUntil(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s after %s", desc, timeout)
}
