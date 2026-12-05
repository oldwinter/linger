package main

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/relay/internal/config"
	"github.com/simplexai-labs/linger/apps/relay/internal/relay"
)

func TestBuildHTTPServerNativeTLSMinVersionAndHealthz(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certFile := filepath.Join(dir, "tls.crt")
	keyFile := filepath.Join(dir, "tls.key")
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := os.WriteFile(certFile, certPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}

	_, idPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		HTTPAddress:        "127.0.0.1:0",
		TLSCertFile:        certFile,
		TLSKeyFile:         keyFile,
		IdentityPrivateKey: idPriv,
	}
	relayServer := relay.New(relay.Options{
		Logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		IdentityKey: cfg.IdentityPrivateKey,
	})
	httpServer := buildHTTPServer(cfg, relayServer.Handler())
	if httpServer.TLSConfig == nil || httpServer.TLSConfig.MinVersion != tls.VersionTLS12 {
		t.Fatalf("expected TLSConfig.MinVersion == TLS 1.2, got %#v", httpServer.TLSConfig)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		_ = httpServer.ServeTLS(ln, certFile, keyFile)
	}()
	defer httpServer.Close()

	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(certPEM)

	// TLS 1.2+ /healthz succeeds.
	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
		},
	}
	resp, err := client.Get("https://" + ln.Addr().String() + "/healthz")
	if err != nil {
		t.Fatalf("HTTPS /healthz failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("HTTPS /healthz status = %d, want 200", resp.StatusCode)
	}

	// TLS 1.1 client is rejected.
	downgradeClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS10, MaxVersion: tls.VersionTLS11},
		},
	}
	if _, err := downgradeClient.Get("https://" + ln.Addr().String() + "/healthz"); err == nil {
		t.Fatal("expected TLS 1.1 client to be rejected by Relay native TLS")
	}

	// WSS /v1/host returns a signed challenge.
	dialer := websocket.Dialer{
		TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	}
	conn, wsResp, err := dialer.Dial("wss://"+ln.Addr().String()+"/v1/host", nil)
	if wsResp != nil && wsResp.Body != nil {
		_ = wsResp.Body.Close()
	}
	if err != nil {
		t.Fatalf("WSS /v1/host dial failed: %v", err)
	}
	defer conn.Close()
	var challenge struct {
		Type             string `json:"type"`
		RelayIdentityKey string `json:"relay_identity_key"`
		ChallengeSig     string `json:"challenge_sig"`
	}
	if err := conn.ReadJSON(&challenge); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	if challenge.Type != "challenge" || challenge.RelayIdentityKey == "" || challenge.ChallengeSig == "" {
		t.Fatalf("expected signed challenge over WSS, got %+v", challenge)
	}
}
