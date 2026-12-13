package lingercli

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	localIdentityLabel = "linger-local-identity"
	localSessionLabel  = "linger-local-session"
)

// ServerConfig holds discovered TeamHub API endpoints and credentials for one CLI invocation.
type ServerConfig struct {
	TeamHubURL       string
	WebOrigin        string
	TenantID         string
	LocalIdentityKey string
	SessionCookie    string
}

// APISession is an authenticated TeamHub API client for one CLI command.
// When created via local-identity HMAC proof, Close revokes the ephemeral session.
type APISession struct {
	TeamHubURL   string
	WebOrigin    string
	TenantID     string
	CookieHeader string
	Ephemeral    bool
	HTTPClient   *http.Client
}

// DiscoverServerConfig resolves the local or explicitly configured TeamHub endpoint.
func DiscoverServerConfig(env map[string]string) (ServerConfig, error) {
	cfg := ServerConfig{
		TeamHubURL:       strings.TrimRight(strings.TrimSpace(env["LINGER_TEAMHUB_URL"]), "/"),
		WebOrigin:        strings.TrimRight(strings.TrimSpace(env["LINGER_SERVER_URL"]), "/"),
		TenantID:         strings.TrimSpace(env["LINGER_TENANT_ID"]),
		LocalIdentityKey: strings.TrimSpace(env["LINGER_LOCAL_IDENTITY_KEY"]),
		SessionCookie:    strings.TrimSpace(env["LINGER_SESSION_COOKIE"]),
	}
	if cfg.WebOrigin != "" && cfg.TeamHubURL == "" {
		cfg.TeamHubURL = cfg.WebOrigin
	}
	if cfg.TeamHubURL != "" && cfg.WebOrigin == "" {
		cfg.WebOrigin = cfg.TeamHubURL
	}

	// Read local instance metadata if any piece is still missing.
	if cfg.TeamHubURL == "" || cfg.LocalIdentityKey == "" || cfg.WebOrigin == "" {
		instanceName := strings.TrimSpace(env["LINGER_INSTANCE"])
		if instanceName == "" {
			instanceName = "desktop"
		}
		if lingerHome := resolveLingerHome(env); lingerHome != "" {
			instRoot := filepath.Join(lingerHome, "instances", instanceName)
			if raw, err := os.ReadFile(filepath.Join(instRoot, "instance.json")); err == nil {
				var inst struct {
					Origin string `json:"origin"`
					Port   int    `json:"port"`
					Source *struct {
						Ports struct {
							Web     int `json:"web"`
							TeamHub int `json:"teamhub"`
						} `json:"ports"`
					} `json:"source"`
				}
				if json.Unmarshal(raw, &inst) == nil {
					if cfg.WebOrigin == "" && strings.TrimSpace(inst.Origin) != "" {
						cfg.WebOrigin = strings.TrimRight(strings.TrimSpace(inst.Origin), "/")
					}
					if cfg.TeamHubURL == "" {
						if inst.Source != nil && inst.Source.Ports.TeamHub > 0 {
							cfg.TeamHubURL = fmt.Sprintf("http://127.0.0.1:%d", inst.Source.Ports.TeamHub)
						} else if cfg.WebOrigin != "" {
							cfg.TeamHubURL = cfg.WebOrigin
						} else if inst.Port > 0 {
							cfg.TeamHubURL = fmt.Sprintf("http://127.0.0.1:%d", inst.Port)
						}
					}
				}
			}
			if cfg.LocalIdentityKey == "" {
				if keyBytes, err := os.ReadFile(filepath.Join(instRoot, "local-identity.key")); err == nil {
					cfg.LocalIdentityKey = strings.TrimSpace(string(keyBytes))
				}
			}
		}
	}

	// Fallback to Desktop config.json for serverUrl / tenantId (only inherit tenantId
	// if serverUrl matches the resolved WebOrigin so explicit LINGER_SERVER_URL never
	// mixes tenant IDs across servers).
	if cfg.WebOrigin == "" || cfg.TenantID == "" {
		for _, userData := range candidateDesktopUserDataDirs(env, runtime.GOOS) {
			raw, err := os.ReadFile(filepath.Join(userData, "config.json"))
			if err != nil {
				continue
			}
			var desktopCfg struct {
				ServerURL string `json:"serverUrl"`
				TenantID  string `json:"tenantId"`
			}
			if json.Unmarshal(raw, &desktopCfg) == nil {
				desktopOrigin := strings.TrimRight(strings.TrimSpace(desktopCfg.ServerURL), "/")
				if cfg.WebOrigin == "" && desktopOrigin != "" {
					cfg.WebOrigin = desktopOrigin
				}
				if cfg.TeamHubURL == "" && cfg.WebOrigin != "" {
					cfg.TeamHubURL = cfg.WebOrigin
				}
				if cfg.TenantID == "" && strings.TrimSpace(desktopCfg.TenantID) != "" &&
					(desktopOrigin == "" || strings.EqualFold(desktopOrigin, cfg.WebOrigin)) {
					cfg.TenantID = strings.TrimSpace(desktopCfg.TenantID)
				}
				break
			}
		}
	}

	if cfg.TeamHubURL == "" {
		return ServerConfig{}, errors.New("could not locate LingerX server URL; start LingerX Desktop or set LINGER_SERVER_URL")
	}
	if cfg.WebOrigin == "" {
		cfg.WebOrigin = cfg.TeamHubURL
	}
	return cfg, nil
}

// OpenAPISession authenticates to TeamHub using either an explicit session cookie
// or a verified short-lived local-identity HMAC proof session.
func OpenAPISession(ctx context.Context, cfg ServerConfig, client *http.Client) (*APISession, error) {
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	if cfg.SessionCookie != "" {
		cookieHeader := cfg.SessionCookie
		if !strings.Contains(cookieHeader, "=") {
			cookieHeader = "teamhub_session=" + cookieHeader
		}
		sess := &APISession{
			TeamHubURL:   cfg.TeamHubURL,
			WebOrigin:    cfg.WebOrigin,
			TenantID:     cfg.TenantID,
			CookieHeader: cookieHeader,
			Ephemeral:    false,
			HTTPClient:   client,
		}
		if sess.TenantID == "" {
			if err := sess.resolveTenantID(ctx); err != nil {
				return nil, err
			}
		}
		return sess, nil
	}

	if cfg.LocalIdentityKey == "" {
		return nil, errors.New("local identity key not found; run against a local LingerX installation or set LINGER_SESSION_COOKIE")
	}
	key, err := decodeLocalIdentityKey(cfg.LocalIdentityKey)
	if err != nil {
		return nil, err
	}
	if err := proveLocalIdentity(ctx, client, cfg.TeamHubURL, cfg.WebOrigin, key); err != nil {
		return nil, err
	}
	nonce, err := randomNonce32()
	if err != nil {
		return nil, err
	}
	ts := time.Now().UTC().Unix()
	proof := computeLocalSessionProof(key, nonce, ts, cfg.WebOrigin)

	payload, _ := json.Marshal(map[string]any{
		"nonce":     nonce,
		"timestamp": ts,
		"proof":     proof,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.TeamHubURL+"/v0/local/session", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Origin", cfg.WebOrigin)

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("mint local session: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		_, msg := parseControlErrorBody(resp.StatusCode, body)
		return nil, fmt.Errorf("local session authentication failed (%d): %s", resp.StatusCode, msg)
	}

	var cookieParts []string
	for _, c := range resp.Cookies() {
		if c.Value != "" {
			cookieParts = append(cookieParts, c.Name+"="+c.Value)
		}
	}
	if len(cookieParts) == 0 {
		return nil, errors.New("local TeamHub did not return a session cookie")
	}

	tenantID := cfg.TenantID
	if tenantID == "" {
		var sessionResp struct {
			Identity struct {
				Actors []struct {
					TenantID string `json:"tenant_id"`
				} `json:"actors"`
			} `json:"identity"`
		}
		if json.Unmarshal(body, &sessionResp) == nil && len(sessionResp.Identity.Actors) > 0 {
			tenantID = sessionResp.Identity.Actors[0].TenantID
		}
	}

	sess := &APISession{
		TeamHubURL:   cfg.TeamHubURL,
		WebOrigin:    cfg.WebOrigin,
		TenantID:     tenantID,
		CookieHeader: strings.Join(cookieParts, "; "),
		Ephemeral:    true,
		HTTPClient:   client,
	}
	if sess.TenantID == "" {
		if err := sess.resolveTenantID(ctx); err != nil {
			_ = sess.Close(context.Background())
			return nil, err
		}
	}
	return sess, nil
}

func (s *APISession) resolveTenantID(ctx context.Context) error {
	status, body, err := s.DoJSON(ctx, http.MethodGet, "/v0/auth/session", nil, nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		_, msg := parseControlErrorBody(status, body)
		return fmt.Errorf("resolve session failed (%d): %s", status, msg)
	}
	var sessionResp struct {
		Identity struct {
			Actors []struct {
				TenantID string `json:"tenant_id"`
			} `json:"actors"`
		} `json:"identity"`
	}
	if err := json.Unmarshal(body, &sessionResp); err != nil {
		return fmt.Errorf("decode session response: %w", err)
	}
	if len(sessionResp.Identity.Actors) == 0 || sessionResp.Identity.Actors[0].TenantID == "" {
		return errors.New("authenticated account has no active tenant")
	}
	s.TenantID = sessionResp.Identity.Actors[0].TenantID
	return nil
}

// DoJSON sends an authenticated JSON request to TeamHub.
func (s *APISession) DoJSON(ctx context.Context, method, pathWithQuery string, payload any, headers map[string]string) (int, []byte, error) {
	var bodyReader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.TeamHubURL+pathWithQuery, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Accept", "application/json")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if s.CookieHeader != "" {
		req.Header.Set("Cookie", s.CookieHeader)
	}
	if s.WebOrigin != "" {
		req.Header.Set("Origin", s.WebOrigin)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := s.HTTPClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	return resp.StatusCode, data, err
}

// Close revokes ephemeral local-identity sessions so CLI commands never leave active cookies behind.
func (s *APISession) Close(ctx context.Context) error {
	if s == nil || !s.Ephemeral || s.CookieHeader == "" {
		return nil
	}
	closeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, _, err := s.DoJSON(closeCtx, http.MethodPost, "/v0/auth/logout", nil, nil)
	s.CookieHeader = ""
	return err
}

func decodeLocalIdentityKey(encoded string) ([]byte, error) {
	if len(encoded) != 44 || strings.ContainsAny(encoded, " \t\r\n") {
		return nil, errors.New("invalid local-identity.key format")
	}
	decoded, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(decoded) != 32 {
		return nil, errors.New("invalid local-identity.key bytes")
	}
	return decoded, nil
}

func randomNonce32() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func computeLocalIdentityProof(key []byte, nonce, origin string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(localIdentityLabel + "\n" + nonce + "\n" + origin))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func computeLocalSessionProof(key []byte, nonce string, timestamp int64, origin string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(localSessionLabel + "\n" + nonce + "\n" + strconv.FormatInt(timestamp, 10) + "\n" + origin))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func proveLocalIdentity(ctx context.Context, client *http.Client, teamHubURL, origin string, key []byte) error {
	nonce, err := randomNonce32()
	if err != nil {
		return err
	}
	payload, _ := json.Marshal(map[string]string{"nonce": nonce})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, teamHubURL+"/v0/local/identity", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("verify local TeamHub identity: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("local TeamHub identity check failed (%d)", resp.StatusCode)
	}
	var out struct {
		Proof string `json:"proof"`
	}
	if err := json.Unmarshal(body, &out); err != nil || out.Proof == "" {
		return errors.New("local TeamHub returned an invalid identity proof")
	}
	expected := computeLocalIdentityProof(key, nonce, origin)
	if !hmac.Equal([]byte(expected), []byte(out.Proof)) {
		return errors.New("local TeamHub identity proof mismatch; refusing to authenticate")
	}
	return nil
}

// escapePathSegment cleanly escapes a single URL path segment.
func escapePathSegment(value string) string {
	return url.PathEscape(strings.TrimSpace(value))
}
