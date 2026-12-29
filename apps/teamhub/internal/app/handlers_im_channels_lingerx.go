package app

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const imChannelConfigRequestMaxBytes = 1 << 20

// decodeValidUTF8JSON enforces the same 1 MiB body cap and strict JSON decoding
// as decodeJSON while rejecting raw invalid UTF-8 bytes and unpaired UTF-16
// JSON surrogates before encoding/json silently rewrites them to U+FFFD
// (preserving valid surrogate pairs, explicit U+FFFD, and escaped backslashes).
func decodeValidUTF8JSON(c *gin.Context, target any) error {
	if c.Request == nil || c.Request.Body == nil {
		return io.EOF
	}
	data, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, imChannelConfigRequestMaxBytes))
	if err != nil {
		return err
	}
	if !utf8.Valid(data) {
		return errors.New("request body must be valid UTF-8")
	}
	if hasLoneJSONSurrogate(data) {
		return errors.New("request body must not contain unpaired UTF-16 surrogates")
	}
	return decodeStrictJSON(bytes.NewReader(data), target, "request body must contain one JSON object")
}

func hasLoneJSONSurrogate(data []byte) bool {
	if !bytes.Contains(data, []byte(`\u`)) {
		return false
	}
	inString := false
	for i := 0; i < len(data); {
		b := data[i]
		if !inString {
			if b == '"' {
				inString = true
			}
			i++
			continue
		}
		if b == '"' {
			inString = false
			i++
			continue
		}
		if b != '\\' {
			i++
			continue
		}
		if i+1 >= len(data) {
			return false
		}
		if data[i+1] != 'u' {
			i += 2
			continue
		}
		code, ok := parseHex4(data, i+2)
		if !ok {
			i += 2
			continue
		}
		switch {
		case code >= 0xDC00 && code <= 0xDFFF:
			return true
		case code >= 0xD800 && code <= 0xDBFF:
			if i+12 <= len(data) && data[i+6] == '\\' && data[i+7] == 'u' {
				if low, lowOK := parseHex4(data, i+8); lowOK && low >= 0xDC00 && low <= 0xDFFF {
					i += 12
					continue
				}
			}
			return true
		default:
			i += 6
		}
	}
	return false
}

func parseHex4(data []byte, offset int) (uint16, bool) {
	if offset+4 > len(data) {
		return 0, false
	}
	var out uint16
	for j := range 4 {
		c := data[offset+j]
		var nibble uint16
		switch {
		case c >= '0' && c <= '9':
			nibble = uint16(c - '0')
		case c >= 'a' && c <= 'f':
			nibble = uint16(c-'a') + 10
		case c >= 'A' && c <= 'F':
			nibble = uint16(c-'A') + 10
		default:
			return 0, false
		}
		out = (out << 4) | nibble
	}
	return out, true
}

func (a *App) testIMChannel(c *gin.Context) {
	var request httpapi.IMChannelTestRequest
	if err := decodeValidUTF8JSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "IM channel test request is invalid")
		return
	}
	var cfg map[string]any
	if request.Config != nil {
		cfg = *request.Config
	}
	result, err := a.imChannels.TestProvider(
		c.Request.Context(),
		c.Param("provider"),
		request.Credentials,
		cfg,
	)
	if a.writeIMChannelError(c, "test IM channel", err) {
		return
	}
	resp := httpapi.IMChannelTestResponse{Ok: result.OK}
	if result.BotID != "" {
		v := result.BotID
		resp.BotId = &v
	}
	if result.BotUsername != "" {
		v := result.BotUsername
		resp.BotUsername = &v
	}
	if result.DisplayLabel != "" {
		v := result.DisplayLabel
		resp.DisplayLabel = &v
	}
	if result.ErrorCode != "" {
		v := result.ErrorCode
		resp.ErrorCode = &v
	}
	if result.Message != "" {
		v := result.Message
		resp.Message = &v
	}
	c.JSON(http.StatusOK, resp)
}

func (a *App) configureIMChannel(c *gin.Context) {
	var request httpapi.IMChannelConfigureRequest
	if err := decodeValidUTF8JSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "IM channel configuration request is invalid")
		return
	}
	var cfg map[string]any
	if request.Config != nil {
		cfg = *request.Config
	}
	session := currentPrincipal(c).Session
	challenge, err := a.imChannels.ConfigureProvider(
		c.Request.Context(),
		session.HumanTenantID,
		session.AccountID,
		session.HumanActorID,
		c.Param("provider"),
		request.Credentials,
		cfg,
	)
	if a.writeIMChannelError(c, "configure IM channel", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.IMChannelPairingChallengeResponse{
		Binding:          publicIMChannelBinding(challenge.Binding),
		PairingCode:      challenge.PairingCode,
		PairingExpiresAt: challenge.PairingExpiresAt,
	})
}

func (a *App) refreshIMChannelPairingCode(c *gin.Context) {
	session := currentPrincipal(c).Session
	challenge, err := a.imChannels.RefreshPairingCode(
		c.Request.Context(),
		session.HumanTenantID,
		session.AccountID,
		session.HumanActorID,
		c.Param("provider"),
	)
	if a.writeIMChannelError(c, "refresh IM channel pairing code", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.IMChannelPairingChallengeResponse{
		Binding:          publicIMChannelBinding(challenge.Binding),
		PairingCode:      challenge.PairingCode,
		PairingExpiresAt: challenge.PairingExpiresAt,
	})
}

func (a *App) claimInternalIMChannelPairing(c *gin.Context) {
	var request teamhubinternal.InternalIMChannelClaimRequest
	if err := decodeValidUTF8JSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "IM channel claim request is invalid")
		return
	}
	input := imchannel.ClaimInput{
		SenderExternalID: request.SenderExternalId,
		Code:             request.Code,
	}
	if request.RemoteDisplayName != nil {
		input.RemoteDisplayName = *request.RemoteDisplayName
	}
	if request.AdapterStatePatch != nil {
		input.AdapterStatePatch = *request.AdapterStatePatch
	}
	result, err := a.imChannels.ClaimPairingCode(c.Request.Context(), c.Param("bindingId"), input)
	if a.writeIMChannelError(c, "claim IM channel pairing", err) {
		return
	}
	resp := teamhubinternal.InternalIMChannelClaimResponse{
		Claimed: result.Claimed,
	}
	if result.RemoteUserID != "" {
		v := result.RemoteUserID
		resp.RemoteUserId = &v
	}
	if result.Reason != "" {
		v := teamhubinternal.InternalIMChannelClaimResponseReason(result.Reason)
		resp.Reason = &v
	}
	c.JSON(http.StatusOK, resp)
}
