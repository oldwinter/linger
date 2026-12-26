package credentialvault

import (
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // RFC 6238 TOTP specifies HMAC-SHA1 as the standard default algorithm
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// RFC 6238 TOTP defaults and validation bounds.
const (
	DefaultTOTPDigits    = 6
	DefaultTOTPPeriod    = 30
	DefaultTOTPAlgorithm = "SHA1"
	minTOTPPeriod        = 15
	maxTOTPPeriod        = 120
	minTOTPSecretBytes   = 8
)

var (
	// ErrInvalidTOTP indicates a malformed otpauth:// URI or Base32 TOTP secret.
	ErrInvalidTOTP = errors.New("invalid TOTP configuration")
)

// ParsedTOTP holds the parsed metadata and normalized Base32 secret extracted
// from either a raw Base32 string or an otpauth://totp/... URI.
type ParsedTOTP struct {
	SecretBase32 *SecureBytes
	Issuer       string
	AccountLabel string
	Digits       int
	Period       int
	Algorithm    string
}

// Clear scrubs the parsed Base32 secret from memory.
func (p *ParsedTOTP) Clear() {
	if p == nil {
		return
	}
	p.SecretBase32.Clear()
}

// String redacts the TOTP secret unconditionally.
func (p ParsedTOTP) String() string {
	return fmt.Sprintf("ParsedTOTP{Issuer:%q, AccountLabel:%q, Digits:%d, Period:%d, Algorithm:%q, Secret:%s}",
		p.Issuer, p.AccountLabel, p.Digits, p.Period, p.Algorithm, RedactedPlaceholder)
}

// ParseTOTPInput parses either an otpauth://totp/... provisioning URI or a raw
// Base32 secret string along with optional explicit overrides.
func ParseTOTPInput(rawInput string, digits int, period int, algorithm string) (*ParsedTOTP, error) {
	trimmed := strings.TrimSpace(rawInput)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: TOTP secret is required", ErrInvalidTOTP)
	}

	parsed := &ParsedTOTP{
		Digits:    DefaultTOTPDigits,
		Period:    DefaultTOTPPeriod,
		Algorithm: DefaultTOTPAlgorithm,
	}

	rawSecret := trimmed
	if strings.HasPrefix(strings.ToLower(trimmed), "otpauth://") {
		u, err := url.Parse(trimmed)
		if err != nil {
			return nil, fmt.Errorf("%w: malformed otpauth URI", ErrInvalidTOTP)
		}
		if !strings.EqualFold(u.Host, "totp") {
			return nil, fmt.Errorf("%w: only otpauth://totp URIs are supported", ErrInvalidTOTP)
		}
		if u.User != nil || u.Fragment != "" {
			return nil, fmt.Errorf("%w: otpauth URI must not include userinfo or fragment", ErrInvalidTOTP)
		}
		label := strings.TrimPrefix(u.Path, "/")
		if decoded, unescErr := url.PathUnescape(label); unescErr == nil {
			label = decoded
		}
		if hasControlChars(label) {
			return nil, fmt.Errorf("%w: otpauth URI label contains control characters", ErrInvalidTOTP)
		}
		if idx := strings.Index(label, ":"); idx >= 0 {
			parsed.Issuer = strings.TrimSpace(label[:idx])
			parsed.AccountLabel = strings.TrimSpace(label[idx+1:])
		} else {
			parsed.AccountLabel = strings.TrimSpace(label)
		}

		q, queryErr := parseStrictOtpauthQuery(u.RawQuery)
		if queryErr != nil {
			return nil, queryErr
		}
		if rawIssuer := q.Get("issuer"); hasControlChars(rawIssuer) {
			return nil, fmt.Errorf("%w: otpauth URI issuer contains control characters", ErrInvalidTOTP)
		} else if iss := strings.TrimSpace(rawIssuer); iss != "" {
			parsed.Issuer = iss
		}
		rawSecret = strings.TrimSpace(q.Get("secret"))
		if rawSecret == "" {
			return nil, fmt.Errorf("%w: otpauth URI is missing secret parameter", ErrInvalidTOTP)
		}
		if rawDigits := strings.TrimSpace(q.Get("digits")); rawDigits != "" {
			d, convErr := strconv.Atoi(rawDigits)
			if convErr != nil {
				return nil, fmt.Errorf("%w: invalid digits in otpauth URI", ErrInvalidTOTP)
			}
			parsed.Digits = d
		}
		if rawPeriod := strings.TrimSpace(q.Get("period")); rawPeriod != "" {
			p, convErr := strconv.Atoi(rawPeriod)
			if convErr != nil {
				return nil, fmt.Errorf("%w: invalid period in otpauth URI", ErrInvalidTOTP)
			}
			parsed.Period = p
		}
		if rawAlgo := strings.TrimSpace(q.Get("algorithm")); rawAlgo != "" {
			parsed.Algorithm = strings.ToUpper(rawAlgo)
		}
	}

	if digits != 0 {
		parsed.Digits = digits
	}
	if period != 0 {
		parsed.Period = period
	}
	if strings.TrimSpace(algorithm) != "" {
		parsed.Algorithm = strings.ToUpper(strings.TrimSpace(algorithm))
	}

	if parsed.Digits != 6 && parsed.Digits != 8 {
		return nil, fmt.Errorf("%w: digits must be 6 or 8", ErrInvalidTOTP)
	}
	if parsed.Period < minTOTPPeriod || parsed.Period > maxTOTPPeriod {
		return nil, fmt.Errorf("%w: period must be between %d and %d seconds", ErrInvalidTOTP, minTOTPPeriod, maxTOTPPeriod)
	}
	switch parsed.Algorithm {
	case "SHA1", "SHA256", "SHA512":
	default:
		return nil, fmt.Errorf("%w: unsupported TOTP algorithm (supported: SHA1, SHA256, SHA512)", ErrInvalidTOTP)
	}

	rawSecretBytes := []byte(rawSecret)
	defer ZeroBytes(rawSecretBytes)
	normalizedBase32, keyBytes, err := decodeBase32SecretBytes(rawSecretBytes)
	if err != nil {
		return nil, err
	}
	defer ZeroBytes(normalizedBase32)
	defer ZeroBytes(keyBytes)
	if len(keyBytes) < minTOTPSecretBytes {
		return nil, fmt.Errorf("%w: TOTP secret is too short (minimum %d bytes)", ErrInvalidTOTP, minTOTPSecretBytes)
	}

	parsed.SecretBase32 = NewSecureBytes(normalizedBase32)
	return parsed, nil
}

// GenerateTOTPFromBase32 computes a live RFC 6238 TOTP code in a mutable
// SecureBytes buffer along with the number of seconds remaining in the active
// time step. All decoded key bytes are zeroed before returning.
func GenerateTOTPFromBase32(secretBase32 []byte, now time.Time, digits int, period int, algorithm string) (*SecureBytes, int, error) {
	normBytes, keyBytes, err := decodeBase32SecretBytes(secretBase32)
	if err != nil {
		return nil, 0, err
	}
	defer ZeroBytes(normBytes)
	defer ZeroBytes(keyBytes)
	return GenerateTOTPBytes(keyBytes, now, digits, period, algorithm)
}

// GenerateTOTPBytes computes a live RFC 6238 TOTP code directly from raw secret
// key bytes into a mutable SecureBytes buffer.
func GenerateTOTPBytes(key []byte, now time.Time, digits int, period int, algorithm string) (*SecureBytes, int, error) {
	if len(key) == 0 {
		return nil, 0, fmt.Errorf("%w: empty TOTP key", ErrInvalidTOTP)
	}
	if digits == 0 {
		digits = DefaultTOTPDigits
	}
	if digits != 6 && digits != 8 {
		return nil, 0, fmt.Errorf("%w: digits must be 6 or 8", ErrInvalidTOTP)
	}
	if period == 0 {
		period = DefaultTOTPPeriod
	}
	if period < minTOTPPeriod || period > maxTOTPPeriod {
		return nil, 0, fmt.Errorf("%w: period must be between %d and %d seconds", ErrInvalidTOTP, minTOTPPeriod, maxTOTPPeriod)
	}
	algo := strings.ToUpper(strings.TrimSpace(algorithm))
	if algo == "" {
		algo = DefaultTOTPAlgorithm
	}
	var hashFn func() hash.Hash
	switch algo {
	case "SHA1":
		hashFn = sha1.New
	case "SHA256":
		hashFn = sha256.New
	case "SHA512":
		hashFn = sha512.New
	default:
		return nil, 0, fmt.Errorf("%w: unsupported TOTP algorithm (supported: SHA1, SHA256, SHA512)", ErrInvalidTOTP)
	}

	unixSec := now.UTC().Unix()
	if unixSec < 0 {
		return nil, 0, fmt.Errorf("%w: timestamp must not precede Unix epoch", ErrInvalidTOTP)
	}
	counter := uint64(unixSec) / uint64(period)
	remaining := period - int(uint64(unixSec)%uint64(period))

	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], counter)
	defer ZeroBytes(msg[:])

	mac := hmac.New(hashFn, key)
	_, _ = mac.Write(msg[:])
	sum := mac.Sum(nil)
	defer ZeroBytes(sum)

	offset := sum[len(sum)-1] & 0x0f
	if int(offset)+4 > len(sum) {
		return nil, 0, fmt.Errorf("%w: truncated HMAC digest", ErrInvalidTOTP)
	}
	codeInt := (uint32(sum[offset]&0x7f) << 24) |
		(uint32(sum[offset+1]) << 16) |
		(uint32(sum[offset+2]) << 8) |
		uint32(sum[offset+3])

	mod := uint32(1_000_000)
	if digits == 8 {
		mod = 100_000_000
	}
	value := codeInt % mod
	out := make([]byte, digits)
	for i := digits - 1; i >= 0; i-- {
		out[i] = byte('0' + (value % 10))
		value /= 10
	}
	return &SecureBytes{buf: out}, remaining, nil
}
