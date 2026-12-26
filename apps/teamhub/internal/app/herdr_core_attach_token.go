package app

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
)

const herdrCoreAttachDomain = "herdr-core-attach-v1"

// HerdrCoreAttachTokenClaims matches Node Services' verified attach token shape.
type HerdrCoreAttachTokenClaims struct {
	Events       bool   `json:"events,omitempty"`
	Conversation bool   `json:"conversation,omitempty"`
	FromOffset   int64  `json:"from_offset,omitempty"`
	V            int    `json:"v"`
	SessionID    string `json:"session_id"`
	ComputerID   string `json:"computer_id"`
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
	Address      string `json:"address"`
	Cols         int    `json:"cols"`
	Rows         int    `json:"rows"`
	Observe      bool   `json:"observe"`
	History      int    `json:"history"`
	ClientCredit bool   `json:"client_credit,omitempty"`
	SizeControl  bool   `json:"size_control,omitempty"`
	Resumed      bool   `json:"resumed,omitempty"`
	Exp          int64  `json:"exp"`
}

// SignHerdrCoreAttachToken signs short-lived attach claims using HMAC-SHA256 in
// the exact base64url wire format verified by Node Services runner-herdr-core-stream.
func SignHerdrCoreAttachToken(claims HerdrCoreAttachTokenClaims, signingKey string) (string, error) {
	if signingKey == "" {
		return "", errors.New("attach token signing key is required")
	}
	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(payloadBytes)
	mac := hmac.New(sha256.New, []byte(signingKey))
	mac.Write([]byte(herdrCoreAttachDomain + "\n" + payload))
	signature := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payload + "." + signature, nil
}
