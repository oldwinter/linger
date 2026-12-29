package imchannel

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"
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
	discordBotTokenMinLen              = 8
	discordBotTokenMaxLen              = 512
	feishuAppIDMaxLen                  = 256
	feishuAppSecretMaxLen              = 512
	slackAppTokenMaxLen                = 512
	slackBotTokenMaxLen                = 512
	dingTalkClientIDMaxLen             = 256
	dingTalkClientSecretMaxLen         = 512
	dingTalkCardTemplateMaxLen         = 256 // Unicode code points (OpenAPI maxLength: 256)
	selfHostedURLMaxLen                = 2048
	matrixTokenMaxLen                  = 4096
	mattermostTokenMaxLen              = 4096
	imChannelDisplayLabelMaxBytes      = 128
	imChannelRemoteDisplayNameMaxBytes = 256
	imChannelSenderExternalIDMaxRunes  = 256
)

// normalizeUTF8DisplayText trims surrounding whitespace, drops invalid UTF-8
// sequences and NUL bytes, and truncates to at most maxBytes on a UTF-8 rune
// boundary (not grapheme-cluster boundaries) while preserving valid prefixes.
func normalizeUTF8DisplayText(raw string, maxBytes int) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || maxBytes <= 0 {
		return ""
	}
	if hasInvalidIMString(trimmed) {
		trimmed = strings.TrimSpace(strings.ToValidUTF8(strings.ReplaceAll(trimmed, "\x00", ""), ""))
	}
	if len(trimmed) <= maxBytes {
		return trimmed
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(trimmed[end]) {
		end--
	}
	return strings.TrimSpace(trimmed[:end])
}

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
	{
		ID:                          "matrix",
		DisplayName:                 "Matrix",
		AirgapTargetHost:            "matrix",
		AuthMode:                    AuthModeCredentialsPairingCode,
		RequiresOwnerPairingCode:    true,
		InvalidCredentialsErrorCode: "INVALID_MATRIX_CREDENTIALS",
		InvalidCredentialsMessage:   "Enter a valid Matrix homeserver URL and access token.",
		NormalizeCredentials:        normalizeMatrixCredentials,
		NormalizeConfig:             normalizeMatrixConfig,
	},
	{
		ID:                          "mattermost",
		DisplayName:                 "Mattermost",
		AirgapTargetHost:            "mattermost",
		AuthMode:                    AuthModeCredentialsPairingCode,
		RequiresOwnerPairingCode:    true,
		InvalidCredentialsErrorCode: "INVALID_MATTERMOST_CREDENTIALS",
		InvalidCredentialsMessage:   "Enter a valid Mattermost server URL and bot access token.",
		NormalizeCredentials:        normalizeMattermostCredentials,
		NormalizeConfig:             normalizeMattermostConfig,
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
		if trimmed := normalizeUTF8DisplayText(label, imChannelDisplayLabelMaxBytes); trimmed != "" {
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
		if trimmed := normalizeUTF8DisplayText(label, imChannelDisplayLabelMaxBytes); trimmed != "" {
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
	if rawCard, present := raw["card_template_id"]; present && rawCard != nil {
		value, ok := rawCard.(string)
		if !ok {
			return nil, fmt.Errorf("%w: card_template_id must be a string", ErrInvalid)
		}
		value = strings.TrimSpace(value)
		if value != "" {
			if !isValidDingTalkCardTemplateID(value) {
				return nil, fmt.Errorf("%w: card_template_id is invalid", ErrInvalid)
			}
			out["card_template_id"] = value
		}
	}
	if rawLabel, present := raw["display_label"]; present && rawLabel != nil {
		value, ok := rawLabel.(string)
		if !ok {
			return nil, fmt.Errorf("%w: display_label must be a string", ErrInvalid)
		}
		value = strings.TrimSpace(value)
		if value != "" {
			for _, r := range value {
				if r < 0x20 || r == 0x7f {
					return nil, fmt.Errorf("%w: display_label contains control characters", ErrInvalid)
				}
			}
			if normalized := normalizeUTF8DisplayText(value, imChannelDisplayLabelMaxBytes); normalized != "" {
				out["display_label"] = normalized
			}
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

func isValidDingTalkCardTemplateID(value string) bool {
	if value == "" || hasInvalidIMString(value) || utf8.RuneCountInString(value) > dingTalkCardTemplateMaxLen {
		return false
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func normalizeSelfHostedConfig(raw map[string]any, field string) (map[string]any, error) {
	value, ok := raw[field].(string)
	if !ok && raw[field] != nil {
		return nil, fmt.Errorf("%w: %s must be a string", ErrInvalid, field)
	}
	allowPrivate := false
	if raw["allow_private_network"] != nil {
		var boolOK bool
		allowPrivate, boolOK = raw["allow_private_network"].(bool)
		if !boolOK {
			return nil, fmt.Errorf("%w: allow_private_network must be a boolean", ErrInvalid)
		}
	}
	if strings.TrimSpace(value) != "" {
		if err := ValidateLingerXSelfHostedURL(value, allowPrivate, field == "server_url"); err != nil {
			return nil, err
		}
	}
	out := map[string]any{"allow_private_network": allowPrivate}
	if strings.TrimSpace(value) != "" {
		out[field] = strings.TrimSpace(value)
	}
	if label, ok := raw["display_label"].(string); ok {
		if trimmed := normalizeUTF8DisplayText(label, imChannelDisplayLabelMaxBytes); trimmed != "" {
			out["display_label"] = trimmed
		}
	}
	return out, nil
}

func normalizeMatrixCredentials(raw map[string]any) (map[string]any, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: homeserver_url and access_token are required", ErrInvalid)
	}
	urlValue, ok := raw["homeserver_url"].(string)
	if !ok || strings.TrimSpace(urlValue) == "" {
		return nil, fmt.Errorf("%w: homeserver_url is required", ErrInvalid)
	}
	token, ok := raw["access_token"].(string)
	if !ok || !isValidSelfHostedToken(token, matrixTokenMaxLen) {
		return nil, fmt.Errorf("%w: access_token is invalid", ErrInvalid)
	}
	return map[string]any{"homeserver_url": strings.TrimSpace(urlValue), "access_token": strings.TrimSpace(token)}, nil
}

func normalizeMattermostCredentials(raw map[string]any) (map[string]any, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("%w: server_url and access_token are required", ErrInvalid)
	}
	serverURL, ok := raw["server_url"].(string)
	if !ok || strings.TrimSpace(serverURL) == "" {
		return nil, fmt.Errorf("%w: server_url is required", ErrInvalid)
	}
	token, ok := raw["access_token"].(string)
	if !ok || !isValidSelfHostedToken(token, mattermostTokenMaxLen) {
		return nil, fmt.Errorf("%w: access_token is invalid", ErrInvalid)
	}
	return map[string]any{"server_url": strings.TrimSpace(serverURL), "access_token": strings.TrimSpace(token)}, nil
}

func isValidSelfHostedToken(raw string, maxLen int) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxLen {
		return false
	}
	for _, r := range trimmed {
		if r < 0x21 || r == 0x7f {
			return false
		}
	}
	return true
}

func normalizeMatrixConfig(raw map[string]any) (map[string]any, error) {
	return normalizeSelfHostedConfig(raw, "homeserver_url")
}

func normalizeMattermostConfig(raw map[string]any) (map[string]any, error) {
	return normalizeSelfHostedConfig(raw, "server_url")
}
