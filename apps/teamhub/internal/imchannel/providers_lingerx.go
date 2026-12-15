package imchannel

import (
	"fmt"
	"regexp"
	"strings"
)

// ProviderAuthMode describes how an IM channel provider establishes credentials
// and binds its single owner account.
type ProviderAuthMode string

const (
	// AuthModeInteractiveQR uses an interactive QR/device-login session handled by Node Services.
	AuthModeInteractiveQR ProviderAuthMode = "interactive_qr"
	// AuthModeCredentialsPairingCode accepts user-supplied credentials plus a one-time owner pairing code.
	AuthModeCredentialsPairingCode ProviderAuthMode = "credentials_pairing_code"
)

// ProviderDescriptor defines static capabilities and credential/config validation
// for one registered IM channel provider.
type ProviderDescriptor struct {
	ID                          string
	DisplayName                 string
	AirgapTargetHost            string
	AuthMode                    ProviderAuthMode
	RequiresOwnerPairingCode    bool
	InvalidCredentialsErrorCode string
	InvalidCredentialsMessage   string
	NormalizeCredentials        func(raw map[string]any) (map[string]any, error)
	NormalizeConfig             func(raw map[string]any) (map[string]any, error)
}

var telegramBotTokenRe = regexp.MustCompile(`^\d{3,20}:[A-Za-z0-9_-]{10,256}$`)

const (
	discordBotTokenMinLen = 8
	discordBotTokenMaxLen = 512
)

var registeredProviders = []ProviderDescriptor{
	{
		ID:                       "wechat",
		DisplayName:              "WeChat",
		AirgapTargetHost:         "ilinkai.weixin.qq.com",
		AuthMode:                 AuthModeInteractiveQR,
		RequiresOwnerPairingCode: false,
	},
	{
		ID:                          "telegram",
		DisplayName:                 "Telegram",
		AirgapTargetHost:            "api.telegram.org",
		AuthMode:                    AuthModeCredentialsPairingCode,
		RequiresOwnerPairingCode:    true,
		InvalidCredentialsErrorCode: "INVALID_TOKEN_FORMAT",
		InvalidCredentialsMessage:   "Bot token format is invalid. Copy the full token from @BotFather.",
		NormalizeCredentials:        normalizeTelegramCredentials,
		NormalizeConfig:             normalizeDisplayLabelConfig,
	},
	{
		ID:                          "discord",
		DisplayName:                 "Discord",
		AirgapTargetHost:            "discord.com",
		AuthMode:                    AuthModeCredentialsPairingCode,
		RequiresOwnerPairingCode:    true,
		InvalidCredentialsErrorCode: "INVALID_TOKEN_FORMAT",
		InvalidCredentialsMessage:   "Bot token is invalid. Copy the full Bot Token from the Discord Developer Portal.",
		NormalizeCredentials:        normalizeDiscordCredentials,
		NormalizeConfig:             normalizeDisplayLabelConfig,
	},
}

// RegisteredProviderIDs returns all IM channel providers enabled in this build.
func RegisteredProviderIDs() []string {
	out := make([]string, 0, len(registeredProviders))
	for _, p := range registeredProviders {
		out = append(out, p.ID)
	}
	return out
}

// LookupProvider looks up a registered IM channel provider descriptor by ID.
func LookupProvider(provider string) (ProviderDescriptor, bool) {
	for _, p := range registeredProviders {
		if p.ID == provider {
			return p, true
		}
	}
	return ProviderDescriptor{}, false
}

// ProviderRequiresPairingCode reports whether provider requires explicit
// one-time owner pairing-code claiming before accepting inbound messages.
func ProviderRequiresPairingCode(provider string) bool {
	desc, ok := LookupProvider(provider)
	if !ok {
		return true
	}
	return desc.RequiresOwnerPairingCode
}

func normalizeTelegramCredentials(raw map[string]any) (map[string]any, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: bot_token is required", ErrInvalid)
	}
	tokenVal, ok := raw["bot_token"].(string)
	if !ok {
		return nil, fmt.Errorf("%w: bot_token must be a string", ErrInvalid)
	}
	token := strings.TrimSpace(tokenVal)
	if !telegramBotTokenRe.MatchString(token) {
		return nil, fmt.Errorf("%w: invalid Telegram bot token format", ErrInvalid)
	}
	return map[string]any{
		"bot_token": token,
	}, nil
}

func isValidDiscordBotToken(token string) bool {
	if len(token) < discordBotTokenMinLen || len(token) > discordBotTokenMaxLen {
		return false
	}
	for i := 0; i < len(token); i++ {
		b := token[i]
		if b < 0x21 || b > 0x7e {
			return false
		}
	}
	return true
}

func normalizeDiscordCredentials(raw map[string]any) (map[string]any, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: bot_token is required", ErrInvalid)
	}
	tokenVal, ok := raw["bot_token"].(string)
	if !ok {
		return nil, fmt.Errorf("%w: bot_token must be a string", ErrInvalid)
	}
	token := strings.TrimSpace(tokenVal)
	if !isValidDiscordBotToken(token) {
		return nil, fmt.Errorf("%w: invalid Discord bot token", ErrInvalid)
	}
	return map[string]any{
		"bot_token": token,
	}, nil
}

func normalizeDisplayLabelConfig(raw map[string]any) (map[string]any, error) {
	out := map[string]any{}
	if len(raw) == 0 {
		return out, nil
	}
	if label, ok := raw["display_label"].(string); ok {
		if trimmed := strings.TrimSpace(label); trimmed != "" {
			if len(trimmed) > 128 {
				trimmed = trimmed[:128]
			}
			out["display_label"] = trimmed
		}
	}
	return out, nil
}
