package edgemodel

import (
	"regexp"
	"strings"
	"unicode"
)

// ChatTemplateFamily identifies the native prompt template and stop-token grammar
// for an on-device 0.5B-4B edge model family.
type ChatTemplateFamily string

const (
	// TemplateFamilyQwen formats ChatML (<|im_start|>...<|im_end|>) for Qwen / Qwen2.5 / Qwen3.
	TemplateFamilyQwen ChatTemplateFamily = "qwen"
	// TemplateFamilyGemma formats <start_of_turn>user/model...<end_of_turn> for Gemma / Gemma 2 / Gemma 3.
	TemplateFamilyGemma ChatTemplateFamily = "gemma"
	// TemplateFamilyLlama3 formats <|begin_of_text|><|start_header_id|>...<|eot_id|> for Llama 3 / 3.1 / 3.2.
	TemplateFamilyLlama3 ChatTemplateFamily = "llama3"
	// TemplateFamilyPhi formats <|system|>/<|user|>/<|assistant|>...<|end|> for Phi-3 / Phi-3.5 / Phi-4.
	TemplateFamilyPhi ChatTemplateFamily = "phi"
	// TemplateFamilyGeneric formats deterministic structured role headers when family is unknown.
	TemplateFamilyGeneric ChatTemplateFamily = "generic"
)

// ChatTemplateOptions controls native prompt rendering and stop-sequence assembly.
type ChatTemplateOptions struct {
	// AddGenerationPrompt appends the trailing assistant turn header ready for completion.
	AddGenerationPrompt bool
	// ThinkingMode optionally prefills Qwen thinking tags ("<think>\n" or "<think>\n\n</think>\n\n").
	ThinkingMode ThinkingMode
	// ExtraStop appends caller-specified stop sequences after the family defaults.
	ExtraStop []string
	// DisableSanitize skips control-token neutralization when set (false by default).
	DisableSanitize bool
}

// FormattedChatPrompt holds the rendered native prompt, normalized role messages,
// and deduplicated stop sequences for an on-device chat request.
type FormattedChatPrompt struct {
	Family         ChatTemplateFamily `json:"family"`
	Messages       []ChatMessage      `json:"messages"`
	Prompt         string             `json:"prompt"`
	Stop           []string           `json:"stop"`
	ThinkingPrefix string             `json:"thinking_prefix,omitempty"`
}

var (
	chatLineBreakNormalizer = strings.NewReplacer(
		"\r\n", "\n",
		"\r", "\n",
		"\v", "\n",
		"\f", "\n",
		"\u0085", "\n",
		"\u2028", "\n",
		"\u2029", "\n",
	)
	angleControlTagRe   = regexp.MustCompile(`(?i)<[\s\v\p{Zs}]*(/?)[\s\v\p{Zs}]*(start_of_turn|end_of_turn|bos|eos|think)[\s\v\p{Zs}]*>`)
	genericRoleHeaderRe = regexp.MustCompile(`(?im)^([ \t\p{Zs}]*###[\s\p{Zs}]*)(system|user|assistant)[\s\p{Zs}]*:`)
	llamaBackendNoiseRe = regexp.MustCompile(`(?i)llama(?:[._-]?cpp)`)
	qwen3HintRe         = regexp.MustCompile(`(?i)qwen[-_\s]?3(?:\b|[._-]|[0-9])`)
	closedThinkBlockRe  = regexp.MustCompile(`(?is)^\s*<think>.*?</think>\s*`)
)

// DetectChatTemplateFamily resolves the native ChatTemplateFamily from one or
// more ordered model/family hints (explicit family override, model ID, or catalog family).
func DetectChatTemplateFamily(hints ...string) ChatTemplateFamily {
	for _, raw := range hints {
		low := strings.ToLower(strings.TrimSpace(raw))
		if low == "" {
			continue
		}
		if low == string(TemplateFamilyGeneric) {
			return TemplateFamilyGeneric
		}
		if strings.Contains(low, "qwen") || strings.Contains(low, "chatml") {
			return TemplateFamilyQwen
		}
		if strings.Contains(low, "gemma") {
			return TemplateFamilyGemma
		}
		noBackend := llamaBackendNoiseRe.ReplaceAllString(low, " ")
		if strings.Contains(noBackend, "llama-3") ||
			strings.Contains(noBackend, "llama3") ||
			strings.Contains(noBackend, "llama_3") ||
			strings.Contains(noBackend, "llama 3") {
			return TemplateFamilyLlama3
		}
		if matchesPhiFamily(low) {
			return TemplateFamilyPhi
		}
	}
	return TemplateFamilyGeneric
}

func matchesPhiFamily(low string) bool {
	if strings.Contains(low, "phi-3") ||
		strings.Contains(low, "phi-4") ||
		strings.Contains(low, "phi3") ||
		strings.Contains(low, "phi4") ||
		strings.Contains(low, "phi_3") ||
		strings.Contains(low, "phi_4") {
		return true
	}
	for _, tok := range splitAlphaNumTokens(low) {
		if tok == "phi" {
			return true
		}
	}
	return false
}

func splitAlphaNumTokens(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
}

// IsQwen3ModelHint reports whether any provided model or family hint targets the
// Qwen3 family (which natively supports <think>...</think> blocks).
func IsQwen3ModelHint(hints ...string) bool {
	for _, raw := range hints {
		trimmed := strings.TrimSpace(raw)
		if trimmed != "" && qwen3HintRe.MatchString(trimmed) {
			return true
		}
	}
	return false
}

// NormalizeChatTemplateFamily coerces raw family identifiers into a canonical ChatTemplateFamily.
func NormalizeChatTemplateFamily(family ChatTemplateFamily) ChatTemplateFamily {
	switch family {
	case TemplateFamilyQwen, TemplateFamilyGemma, TemplateFamilyLlama3, TemplateFamilyPhi, TemplateFamilyGeneric:
		return family
	default:
		return DetectChatTemplateFamily(string(family))
	}
}

// StopSequencesForFamily returns a fresh copy of the canonical stop-token slice
// for the given edge model family.
func StopSequencesForFamily(family ChatTemplateFamily) []string {
	switch NormalizeChatTemplateFamily(family) {
	case TemplateFamilyQwen:
		return []string{"<|im_end|>", "<|endoftext|>"}
	case TemplateFamilyGemma:
		return []string{"<end_of_turn>"}
	case TemplateFamilyLlama3:
		return []string{"<|eot_id|>", "<|end_of_text|>"}
	case TemplateFamilyPhi:
		return []string{"<|end|>", "<|endoftext|>"}
	default:
		return []string{"\n### User:", "\n### System:", "<|endoftext|>"}
	}
}

// SanitizeChatContent neutralizes special chat-template control tokens, NUL
// bytes, and invisible Unicode format/BiDi controls inside untrusted text so
// prompt/transcript content cannot spoof role boundaries across Qwen (ChatML),
// Gemma, Llama 3, Phi, or Generic templates:
//  1. NUL bytes (\x00) and invisible Unicode Format/BiDi controls (unicode.Cf:
//     ZWSP, ZWNJ, ZWJ, LRM/RLM, BiDi overrides/isolates, word joiner, BOM,
//     soft hyphen, Unicode tag runes) are stripped first so split or prefixed
//     markers cannot evade matching.
//  2. Line terminators (\r\n, bare \r, \v, \f, NEL \u0085, LS \u2028, PS \u2029) are
//     normalized to \n before line-anchored role-header checks so non-LF line
//     breaks cannot bypass (?m)^ matching.
//  3. Pipe-delimited special tokens ("<|" and "|>") become "< |" and "| >"
//     (neutralizing <|im_start|>, <|im_end|>, <|endoftext|>, <|begin_of_text|>,
//     <|start_header_id|>, <|end_header_id|>, <|eot_id|>, <|end_of_text|>,
//     <|system|>, <|user|>, <|assistant|>, <|end|>).
//  4. Gemma and reasoning angle-bracket tags (<start_of_turn>, <end_of_turn>,
//     <bos>, <eos>, <think>, </think>) become square-bracketed literals
//     ([start_of_turn], [end_of_turn], [bos], [eos], [think], [/think]).
//  5. Line-leading Generic role headers ("### System:", "### User:",
//     "### Assistant:", with optional horizontal whitespace) become
//     "### [System]:", etc.
//  6. Token neutralization repeats to a bounded fixpoint so neutralizing one
//     marker cannot expose or splice together another boundary marker.
func SanitizeChatContent(raw string) string {
	if raw == "" {
		return ""
	}
	s := stripInvisibleFormatAndNUL(raw)
	s = chatLineBreakNormalizer.Replace(s)
	for range 4 {
		next := sanitizeChatTokensPass(s)
		if next == s {
			return s
		}
		s = next
	}
	return s
}

func stripInvisibleFormatAndNUL(s string) string {
	return strings.Map(func(r rune) rune {
		if r == 0 || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, s)
}

func sanitizeChatTokensPass(s string) string {
	s = strings.ReplaceAll(s, "<|", "< |")
	s = strings.ReplaceAll(s, "|>", "| >")
	s = angleControlTagRe.ReplaceAllStringFunc(s, func(match string) string {
		sub := angleControlTagRe.FindStringSubmatch(match)
		if len(sub) < 3 {
			return match
		}
		return "[" + sub[1] + strings.ToLower(sub[2]) + "]"
	})
	s = genericRoleHeaderRe.ReplaceAllString(s, "${1}[${2}]:")
	return s
}

func normalizeChatRole(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "system":
		return "system"
	case "assistant", "model":
		return "assistant"
	default:
		return "user"
	}
}

// NormalizeChatMessages builds an ordered chat turn slice from an optional
// systemPrompt, optional explicit history, and optional trailing userPrompt,
// sanitizing control tokens unless sanitize is false.
func NormalizeChatMessages(systemPrompt, userPrompt string, history []ChatMessage, sanitize bool) []ChatMessage {
	clean := func(text string) string {
		if sanitize {
			return SanitizeChatContent(text)
		}
		return text
	}

	retained := make([]ChatMessage, 0, len(history))
	for _, msg := range history {
		role := normalizeChatRole(msg.Role)
		content := clean(msg.Content)
		if role == "system" && strings.TrimSpace(content) == "" {
			continue
		}
		retained = append(retained, ChatMessage{
			Role:    role,
			Content: content,
		})
	}

	out := make([]ChatMessage, 0, len(retained)+2)
	sysTrimmed := strings.TrimSpace(systemPrompt)
	hasLeadingSystem := len(retained) > 0 && retained[0].Role == "system"
	if sysTrimmed != "" && !hasLeadingSystem {
		out = append(out, ChatMessage{
			Role:    "system",
			Content: clean(sysTrimmed),
		})
	}
	out = append(out, retained...)

	if len(retained) == 0 {
		out = append(out, ChatMessage{
			Role:    "user",
			Content: clean(userPrompt),
		})
	} else if userPrompt != "" {
		cleanedPrompt := clean(userPrompt)
		if len(out) == 0 || out[len(out)-1].Role != "user" || out[len(out)-1].Content != cleanedPrompt {
			out = append(out, ChatMessage{
				Role:    "user",
				Content: cleanedPrompt,
			})
		}
	}
	return out
}

// PrepareMessagesForFamily adapts normalized messages to family-specific role
// constraints. For Gemma (which rejects standalone system turns), system prompts
// are folded cleanly into the first subsequent user turn separated by "\n\n".
func PrepareMessagesForFamily(family ChatTemplateFamily, messages []ChatMessage) []ChatMessage {
	normFamily := NormalizeChatTemplateFamily(family)
	if len(messages) == 0 {
		return nil
	}
	if normFamily != TemplateFamilyGemma {
		cp := make([]ChatMessage, len(messages))
		for i, m := range messages {
			cp[i] = ChatMessage{
				Role:    normalizeChatRole(m.Role),
				Content: m.Content,
			}
		}
		return cp
	}

	out := make([]ChatMessage, 0, len(messages))
	var pendingSystem []string
	for _, m := range messages {
		role := normalizeChatRole(m.Role)
		if role == "system" {
			if trimmed := strings.TrimSpace(m.Content); trimmed != "" {
				pendingSystem = append(pendingSystem, trimmed)
			}
			continue
		}
		content := m.Content
		if role == "user" && len(pendingSystem) > 0 {
			prefix := strings.Join(pendingSystem, "\n\n")
			pendingSystem = pendingSystem[:0]
			if strings.TrimSpace(content) == "" {
				content = prefix
			} else {
				content = prefix + "\n\n" + content
			}
		} else if role == "assistant" && len(pendingSystem) > 0 {
			out = append(out, ChatMessage{
				Role:    "user",
				Content: strings.Join(pendingSystem, "\n\n"),
			})
			pendingSystem = pendingSystem[:0]
		}
		out = append(out, ChatMessage{
			Role:    role,
			Content: content,
		})
	}
	if len(pendingSystem) > 0 {
		out = append(out, ChatMessage{
			Role:    "user",
			Content: strings.Join(pendingSystem, "\n\n"),
		})
	}
	return out
}

func mergeStopSequences(primary, extra []string) []string {
	seen := make(map[string]struct{}, len(primary)+len(extra))
	out := make([]string, 0, len(primary)+len(extra))
	for _, s := range primary {
		if s == "" {
			continue
		}
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	for _, s := range extra {
		if s == "" {
			continue
		}
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

// FormatChatPrompt renders messages into the deterministic native prompt format
// and stop-sequence list for family.
func FormatChatPrompt(family ChatTemplateFamily, messages []ChatMessage, opts ChatTemplateOptions) FormattedChatPrompt {
	normFamily := NormalizeChatTemplateFamily(family)
	sanitized := make([]ChatMessage, 0, len(messages))
	for _, msg := range messages {
		content := msg.Content
		if !opts.DisableSanitize {
			content = SanitizeChatContent(content)
		}
		role := normalizeChatRole(msg.Role)
		if role == "system" && strings.TrimSpace(content) == "" {
			continue
		}
		sanitized = append(sanitized, ChatMessage{
			Role:    role,
			Content: content,
		})
	}
	prepared := PrepareMessagesForFamily(normFamily, sanitized)
	stops := mergeStopSequences(StopSequencesForFamily(normFamily), opts.ExtraStop)

	var (
		b              strings.Builder
		thinkingPrefix string
	)

	switch normFamily {
	case TemplateFamilyQwen:
		for _, m := range prepared {
			b.WriteString("<|im_start|>")
			b.WriteString(m.Role)
			b.WriteByte('\n')
			b.WriteString(m.Content)
			b.WriteString("<|im_end|>\n")
		}
		if opts.AddGenerationPrompt {
			b.WriteString("<|im_start|>assistant\n")
			switch opts.ThinkingMode {
			case ThinkingEnabled:
				thinkingPrefix = "<think>\n"
			case ThinkingDisabled:
				thinkingPrefix = "<think>\n\n</think>\n\n"
			}
			b.WriteString(thinkingPrefix)
		}

	case TemplateFamilyGemma:
		for _, m := range prepared {
			gemmaRole := "user"
			if m.Role == "assistant" {
				gemmaRole = "model"
			}
			b.WriteString("<start_of_turn>")
			b.WriteString(gemmaRole)
			b.WriteByte('\n')
			b.WriteString(m.Content)
			b.WriteString("<end_of_turn>\n")
		}
		if opts.AddGenerationPrompt {
			b.WriteString("<start_of_turn>model\n")
		}

	case TemplateFamilyLlama3:
		b.WriteString("<|begin_of_text|>")
		for _, m := range prepared {
			b.WriteString("<|start_header_id|>")
			b.WriteString(m.Role)
			b.WriteString("<|end_header_id|>\n\n")
			b.WriteString(m.Content)
			b.WriteString("<|eot_id|>")
		}
		if opts.AddGenerationPrompt {
			b.WriteString("<|start_header_id|>assistant<|end_header_id|>\n\n")
		}

	case TemplateFamilyPhi:
		for _, m := range prepared {
			b.WriteString("<|")
			b.WriteString(m.Role)
			b.WriteString("|>\n")
			b.WriteString(m.Content)
			b.WriteString("<|end|>\n")
		}
		if opts.AddGenerationPrompt {
			b.WriteString("<|assistant|>\n")
		}

	default:
		for i, m := range prepared {
			if i > 0 {
				b.WriteString("\n\n")
			}
			b.WriteString("### ")
			b.WriteString(genericRoleLabel(m.Role))
			b.WriteString(":\n")
			b.WriteString(m.Content)
		}
		if opts.AddGenerationPrompt {
			if len(prepared) > 0 {
				b.WriteString("\n\n")
			}
			b.WriteString("### Assistant:\n")
		}
	}

	return FormattedChatPrompt{
		Family:         normFamily,
		Messages:       prepared,
		Prompt:         b.String(),
		Stop:           stops,
		ThinkingPrefix: thinkingPrefix,
	}
}

func genericRoleLabel(role string) string {
	switch role {
	case "system":
		return "System"
	case "assistant":
		return "Assistant"
	default:
		return "User"
	}
}

// FormatTextRequestPrompt resolves the effective ChatTemplateFamily for req
// (honoring req.ModelFamily, req.Model, and optional catalogFamilyHint),
// sanitizes untrusted user content, and builds the native FormattedChatPrompt.
func FormatTextRequestPrompt(req TextRequest, catalogFamilyHint string) FormattedChatPrompt {
	family := DetectChatTemplateFamily(req.ModelFamily, string(req.Model), catalogFamilyHint)
	rawMsgs := NormalizeChatMessages(req.SystemPrompt, req.Prompt, req.Messages, true)
	return FormatChatPrompt(family, rawMsgs, ChatTemplateOptions{
		AddGenerationPrompt: true,
		ThinkingMode:        req.ThinkingMode,
		ExtraStop:           req.Stop,
	})
}

// StripThinkingBlock removes leading "<think>...</think>" reasoning blocks (or
// an unclosed "<think>..." prefix when max_tokens truncated mid-thought) so
// downstream JSON and single-sentence mobile scenario consumers parse cleanly.
func StripThinkingBlock(text string) string {
	s := strings.TrimSpace(text)
	for strings.HasPrefix(strings.ToLower(s), "<think>") {
		next := closedThinkBlockRe.ReplaceAllString(s, "")
		if next == s {
			// Unclosed <think> block (model ran out of max_tokens inside reasoning).
			return ""
		}
		s = strings.TrimSpace(next)
	}
	return s
}
