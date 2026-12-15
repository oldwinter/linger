package teambot

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"fmt"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

const (
	privateKeySaltPrefix = "lingerx-teambot-private-key/v1"
)

// MemberKeyDeriver derives an isolated per-(tenant, bot, member) AES-256-GCM box
// from the deployment master secret so each member's 1:1 history and personal
// preference memories are cryptographically isolated at rest.
type MemberKeyDeriver struct {
	masterKey []byte
}

// NewMemberKeyDeriver constructs a MemberKeyDeriver from a 32-byte master secret.
func NewMemberKeyDeriver(masterKey []byte) (*MemberKeyDeriver, error) {
	if len(masterKey) < 16 {
		return nil, ErrSecretBoxUnavailable
	}
	cp := append([]byte(nil), masterKey...)
	return &MemberKeyDeriver{masterKey: cp}, nil
}

func (d *MemberKeyDeriver) memberBox(tenantID, teamBotID, memberAccountID string) (*secretbox.Box, error) {
	if d == nil || len(d.masterKey) < 16 {
		return nil, ErrSecretBoxUnavailable
	}
	info := fmt.Sprintf("tenant=%s|bot=%s|member=%s", tenantID, teamBotID, memberAccountID)
	derived, err := hkdf.Key(sha256.New, d.masterKey, []byte(privateKeySaltPrefix), info, 32)
	if err != nil {
		return nil, err
	}
	defer clear(derived)
	return secretbox.New(base64.StdEncoding.EncodeToString(derived))
}

// SealPrivateText encrypts plaintext under the member's isolated HKDF key and AAD.
func (d *MemberKeyDeriver) SealPrivateText(tenantID, teamBotID, memberAccountID, table, rowID, field, plaintext string) ([]byte, error) {
	box, err := d.memberBox(tenantID, teamBotID, memberAccountID)
	if err != nil {
		return nil, err
	}
	aad, err := secretbox.BuildAAD(table, tenantID, teamBotID+"_"+memberAccountID+"_"+rowID, field)
	if err != nil {
		return nil, ErrInvalidInput
	}
	return box.SealWithAAD([]byte(plaintext), aad)
}

// OpenPrivateText decrypts ciphertext strictly under the owning member's HKDF key and AAD.
func (d *MemberKeyDeriver) OpenPrivateText(tenantID, teamBotID, memberAccountID, table, rowID, field string, sealed []byte) (string, error) {
	box, err := d.memberBox(tenantID, teamBotID, memberAccountID)
	if err != nil {
		return "", err
	}
	aad, err := secretbox.BuildAAD(table, tenantID, teamBotID+"_"+memberAccountID+"_"+rowID, field)
	if err != nil {
		return "", ErrInvalidInput
	}
	plain, err := box.OpenWithAAD(sealed, aad)
	if err != nil {
		return "", ErrPrivateContextIsolated
	}
	return string(plain), nil
}
