package voicemedia

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	liveKitDefaultTokenTTL = 6 * time.Hour
	liveKitTokenLeeway     = time.Minute
)

var (
	errLiveKitKeysMissing     = errors.New("missing LiveKit API key or secret")
	errLiveKitInvalidToken    = errors.New("invalid LiveKit JWT")
	errLiveKitInvalidChecksum = errors.New("could not verify authenticity of LiveKit webhook payload")
)

type liveKitVideoGrant struct {
	RoomCreate        bool     `json:"roomCreate,omitempty"`
	RoomList          bool     `json:"roomList,omitempty"`
	RoomAdmin         bool     `json:"roomAdmin,omitempty"`
	RoomJoin          bool     `json:"roomJoin,omitempty"`
	Room              string   `json:"room,omitempty"`
	CanPublish        *bool    `json:"canPublish,omitempty"`
	CanSubscribe      *bool    `json:"canSubscribe,omitempty"`
	CanPublishData    *bool    `json:"canPublishData,omitempty"`
	CanPublishSources []string `json:"canPublishSources,omitempty"`
}

func (v *liveKitVideoGrant) getCanPublish() bool {
	if v == nil || v.CanPublish == nil {
		return true
	}
	return *v.CanPublish
}

func (v *liveKitVideoGrant) getCanSubscribe() bool {
	if v == nil || v.CanSubscribe == nil {
		return true
	}
	return *v.CanSubscribe
}

func (v *liveKitVideoGrant) getCanPublishData() bool {
	if v == nil {
		return true
	}
	if v.CanPublishData == nil {
		return v.getCanPublish()
	}
	return *v.CanPublishData
}

type liveKitTokenClaims struct {
	Issuer     string             `json:"iss,omitempty"`
	Subject    string             `json:"sub,omitempty"`
	ID         string             `json:"jti,omitempty"`
	IssuedAt   int64              `json:"iat,omitempty"`
	NotBefore  int64              `json:"nbf,omitempty"`
	ExpiresAt  int64              `json:"exp,omitempty"`
	Identity   string             `json:"identity,omitempty"`
	Video      *liveKitVideoGrant `json:"video,omitempty"`
	Attributes map[string]string  `json:"attributes,omitempty"`
	Sha256     string             `json:"sha256,omitempty"`
}

var liveKitJWTHeaderEncoded = base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))

func signLiveKitJWT(apiKey, apiSecret string, now time.Time, validFor time.Duration, claims liveKitTokenClaims) (string, error) {
	if apiKey == "" || apiSecret == "" {
		return "", errLiveKitKeysMissing
	}
	if validFor <= 0 {
		validFor = liveKitDefaultTokenTTL
	}
	if claims.Subject == "" && claims.Identity != "" {
		claims.Subject = claims.Identity
	} else if claims.Identity == "" && claims.Subject != "" {
		claims.Identity = claims.Subject
	}
	claims.Issuer = apiKey
	claims.IssuedAt = now.Unix()
	claims.NotBefore = now.Unix()
	claims.ExpiresAt = now.Add(validFor).Unix()

	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("encode LiveKit JWT claims: %w", err)
	}
	signingInput := liveKitJWTHeaderEncoded + "." + base64.RawURLEncoding.EncodeToString(payloadBytes)
	mac := hmac.New(sha256.New, []byte(apiSecret))
	_, _ = mac.Write([]byte(signingInput))
	signature := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return signingInput + "." + signature, nil
}

func verifyLiveKitJWT(rawToken, expectedAPIKey, apiSecret string, now time.Time) (liveKitTokenClaims, error) {
	if apiSecret == "" {
		return liveKitTokenClaims{}, errLiveKitKeysMissing
	}
	parts := strings.Split(rawToken, ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return liveKitTokenClaims{}, errLiveKitInvalidToken
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return liveKitTokenClaims{}, errLiveKitInvalidToken
	}
	var header struct {
		Alg string `json:"alg"`
	}
	if err := json.Unmarshal(headerBytes, &header); err != nil || header.Alg != "HS256" {
		return liveKitTokenClaims{}, errLiveKitInvalidToken
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return liveKitTokenClaims{}, errLiveKitInvalidToken
	}
	signingInput := parts[0] + "." + parts[1]
	mac := hmac.New(sha256.New, []byte(apiSecret))
	_, _ = mac.Write([]byte(signingInput))
	if !hmac.Equal(sigBytes, mac.Sum(nil)) {
		return liveKitTokenClaims{}, errLiveKitInvalidToken
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return liveKitTokenClaims{}, errLiveKitInvalidToken
	}
	var claims liveKitTokenClaims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return liveKitTokenClaims{}, errLiveKitInvalidToken
	}
	if expectedAPIKey != "" && claims.Issuer != expectedAPIKey {
		return liveKitTokenClaims{}, errLiveKitInvalidToken
	}
	nowUnix := now.Unix()
	leewaySeconds := int64(liveKitTokenLeeway / time.Second)
	if claims.ExpiresAt == 0 || nowUnix > claims.ExpiresAt+leewaySeconds {
		return liveKitTokenClaims{}, fmt.Errorf("%w: token expired", errLiveKitInvalidToken)
	}
	if claims.NotBefore > 0 && nowUnix < claims.NotBefore-leewaySeconds {
		return liveKitTokenClaims{}, fmt.Errorf("%w: token not valid yet", errLiveKitInvalidToken)
	}
	if claims.Identity == "" {
		claims.Identity = claims.Subject
		if claims.Identity == "" {
			claims.Identity = claims.ID
		}
	}
	return claims, nil
}

// verifyLiveKitWebhook verifies a LiveKit webhook Authorization header JWT and
// confirms that its sha256 claim matches the raw HTTP request body.
func verifyLiveKitWebhook(authHeader string, body []byte, apiKey, apiSecret string, now time.Time) (liveKitTokenClaims, error) {
	token := strings.TrimSpace(authHeader)
	if token == "" {
		return liveKitTokenClaims{}, errors.New("authorization header is missing")
	}
	if len(token) >= len("Bearer ") && strings.EqualFold(token[:len("Bearer ")], "Bearer ") {
		token = strings.TrimSpace(token[len("Bearer "):])
	}
	claims, err := verifyLiveKitJWT(token, apiKey, apiSecret, now)
	if err != nil {
		return liveKitTokenClaims{}, err
	}
	sum := sha256.Sum256(body)
	expectedHash := base64.StdEncoding.EncodeToString(sum[:])
	if claims.Sha256 == "" || subtle.ConstantTimeCompare([]byte(claims.Sha256), []byte(expectedHash)) != 1 {
		return liveKitTokenClaims{}, errLiveKitInvalidChecksum
	}
	return claims, nil
}
