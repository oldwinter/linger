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
	discordBotTokenMinLen      = 8
	discordBotTokenMaxLen      = 512
	feishuAppIDMaxLen          = 256
	feishuAppSecretMaxLen      = 512
	slackAppTokenMaxLen        = 512
	slackBotTokenMaxLen        = 512
	dingTalkClientIDMaxLen     = 256
	dingTalkClientSecretMaxLen = 512
	dingTalkCardTemplateMaxLen = 256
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
	{
		ID:                          "feishu",
		DisplayName:                 "Feishu / Lark",
		AirgapTargetHost:            "open.feishu.cn",
		AuthMode:                    AuthModeCredentialsPairingCode,
		RequiresOwnerPairingCode:    true,
		InvalidCredentialsErrorCode: "INVALID_FEISHU_CREDENTIALS",
		InvalidCredentialsMessage:   "Enter a non-empty Feishu App ID and App Secret.",
		NormalizeCredentials:        normalizeFeishuCredentials,
		NormalizeConfig:             normalizeFeishuConfig,
	},
	{
		ID:                          "slack",
		DisplayName:                 "Slack",
		AirgapTargetHost:            "slack.com",
		AuthMode:                    AuthModeCredentialsPairingCode,
		RequiresOwnerPairingCode:    true,
		InvalidCredentialsErrorCode: "INVALID_SLACK_CREDENTIALS",
		InvalidCredentialsMessage:   "Enter an App-Level Token beginning with xapp- and a Bot Token beginning with xoxb-.",
		NormalizeCredentials:        normalizeSlackCredentials,
		NormalizeConfig:             normalizeDisplayLabelConfig,
	},
	{
		ID:                          "dingtalk",
		DisplayName:                 "DingTalk",
		AirgapTargetHost:            "api.dingtalk.com",
		AuthMode:                    AuthModeCredentialsPairingCode,
		RequiresOwnerPairingCode:    true,
		InvalidCredentialsErrorCode: "INVALID_DINGTALK_CREDENTIALS",
		InvalidCredentialsMessage:   "Enter a non-empty DingTalk Client ID and Client Secret.",
		NormalizeCredentials:        normalizeDingTalkCredentials,
		NormalizeConfig:             normalizeDingTalkConfig,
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

func normalizeFeishuCredentials(raw map[string]any) (map[string]any, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: app_id and app_secret are required", ErrInvalid)
	}
	appID, ok := raw["app_id"].(string)
	if !ok {
		return nil, fmt.Errorf("%w: app_id must be a string", ErrInvalid)
	}
	appSecret, ok := raw["app_secret"].(string)
	if !ok {
		return nil, fmt.Errorf("%w: app_secret must be a string", ErrInvalid)
	}
	appID = strings.TrimSpace(appID)
	appSecret = strings.TrimSpace(appSecret)
	if !isValidFeishuCredential(appID, feishuAppIDMaxLen) || !isValidFeishuCredential(appSecret, feishuAppSecretMaxLen) {
		return nil, fmt.Errorf("%w: app_id and app_secret must be printable non-empty values", ErrInvalid)
	}
	return map[string]any{
		"app_id":     appID,
		"app_secret": appSecret,
	}, nil
}

func isValidFeishuCredential(value string, maxLen int) bool {
	if value == "" || len(value) > maxLen {
		return false
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func normalizeFeishuConfig(raw map[string]any) (map[string]any, error) {
	out := map[string]any{"region": "feishu"}
	if len(raw) == 0 {
		return out, nil
	}
	if region, ok := raw["region"].(string); ok && strings.TrimSpace(region) != "" {
		region = strings.ToLower(strings.TrimSpace(region))
		if region != "feishu" && region != "lark" {
			return nil, fmt.Errorf("%w: region must be feishu or lark", ErrInvalid)
		}
		out["region"] = region
	} else if raw["region"] != nil {
		return nil, fmt.Errorf("%w: region must be feishu or lark", ErrInvalid)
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

func normalizeSlackCredentials(raw map[string]any) (map[string]any, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: app_token and bot_token are required", ErrInvalid)
	}
	appToken, appOK := raw["app_token"].(string)
	botToken, botOK := raw["bot_token"].(string)
	if !appOK || !botOK {
		return nil, fmt.Errorf("%w: app_token and bot_token must be strings", ErrInvalid)
	}
	if containsSlackTokenControl(appToken) || containsSlackTokenControl(botToken) {
		return nil, fmt.Errorf("%w: Slack tokens must not contain control characters", ErrInvalid)
	}
	appToken = strings.TrimSpace(appToken)
	botToken = strings.TrimSpace(botToken)
	if !isValidSlackToken(appToken, "xapp-", slackAppTokenMaxLen) || !isValidSlackToken(botToken, "xoxb-", slackBotTokenMaxLen) {
		return nil, fmt.Errorf("%w: invalid Slack token format", ErrInvalid)
	}
	return map[string]any{"app_token": appToken, "bot_token": botToken}, nil
}

func containsSlackTokenControl(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func isValidSlackToken(value, prefix string, maxLen int) bool {
	if !strings.HasPrefix(value, prefix) || len(value) <= len(prefix) || len(value) > maxLen {
		return false
	}
	for _, r := range value {
		if r < 0x21 || r > 0x7e {
			return false
		}
	}
	return true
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

func normalizeDingTalkCredentials(raw map[string]any) (map[string]any, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: client_id and client_secret are required", ErrInvalid)
	}
	clientID, idOK := raw["client_id"].(string)
	clientSecret, secretOK := raw["client_secret"].(string)
	if !idOK || !secretOK {
		return nil, fmt.Errorf("%w: client_id and client_secret must be strings", ErrInvalid)
	}
	clientID = strings.TrimSpace(clientID)
	clientSecret = strings.TrimSpace(clientSecret)
	if !isValidDingTalkCredential(clientID, dingTalkClientIDMaxLen) || !isValidDingTalkCredential(clientSecret, dingTalkClientSecretMaxLen) {
		return nil, fmt.Errorf("%w: client_id and client_secret must be printable non-empty values", ErrInvalid)
	}
	return map[string]any{"client_id": clientID, "client_secret": clientSecret}, nil
}

func normalizeDingTalkConfig(raw map[string]any) (map[string]any, error) {
	out := map[string]any{}
	if len(raw) == 0 {
		return out, nil
	}
	for _, key := range []string{"card_template_id", "display_label"} {
		if value, ok := raw[key].(string); ok {
			value = strings.TrimSpace(value)
			if value == "" {
				continue
			}
			maxLen := dingTalkCardTemplateMaxLen
			if key == "display_label" {
				maxLen = 128
			}
			if len(value) > maxLen {
				value = value[:maxLen]
			}
			if !isValidDingTalkCredential(value, maxLen) {
				return nil, fmt.Errorf("%w: %s contains control characters", ErrInvalid, key)
			}
			out[key] = value
		} else if raw[key] != nil {
			return nil, fmt.Errorf("%w: %s must be a string", ErrInvalid, key)
		}
	}
	return out, nil
}

func isValidDingTalkCredential(value string, maxLen int) bool {
	if value == "" || len(value) > maxLen {
		return false
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}
