package webhook

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/big"
	"strconv"
	"strings"
)

const (
	maxExactDecimalNumberBytes = 64
	maxExactDecimalExponent    = 308
	maxJSONNumberLiteralBytes  = 1024
	minInt64AsFloat64          = -0x1p63 // -9223372036854775808, exact in IEEE-754 float64
	maxInt64BoundF64           = 0x1p63  // +9223372036854775808, strictly greater than math.MaxInt64
	maxUint64BoundF64          = 0x1p64  // +18446744073709551616, strictly greater than math.MaxUint64
)

func decodeJSONWithUseNumber(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return ErrPayloadInvalid
	}
	return nil
}

// isSafeWebhookJSONNumber bounds JSON number literals and exponents so
// UseNumber decoding never admits out-of-range values that overflow IEEE-754
// float64 or PostgreSQL jsonb numeric limits.
func isSafeWebhookJSONNumber(n json.Number) bool {
	raw := string(n)
	if raw == "" || len(raw) > maxJSONNumberLiteralBytes {
		return false
	}
	if idx := strings.IndexAny(raw, "eE"); idx >= 0 {
		exp, err := strconv.Atoi(raw[idx+1:])
		if err != nil || exp < -maxExactDecimalExponent || exp > maxExactDecimalExponent {
			return false
		}
	}
	f, err := n.Float64()
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return false
	}
	return true
}

func validateWebhookJSONNumbers(v any) bool {
	switch x := v.(type) {
	case json.Number:
		return isSafeWebhookJSONNumber(x)
	case map[string]any:
		for _, elem := range x {
			if !validateWebhookJSONNumbers(elem) {
				return false
			}
		}
		return true
	case []any:
		for _, elem := range x {
			if !validateWebhookJSONNumbers(elem) {
				return false
			}
		}
		return true
	default:
		return true
	}
}

func asExactInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int8:
		return int64(n), true
	case int16:
		return int64(n), true
	case int32:
		return int64(n), true
	case int64:
		return n, true
	case uint8:
		return int64(n), true
	case uint16:
		return int64(n), true
	case uint32:
		return int64(n), true
	case json.Number:
		i, err := n.Int64()
		if err != nil {
			return 0, false
		}
		return i, true
	default:
		return 0, false
	}
}

func asExactUint64(v any) (uint64, bool) {
	switch n := v.(type) {
	case uint:
		return uint64(n), true
	case uint64:
		return n, true
	case json.Number:
		u, err := strconv.ParseUint(string(n), 10, 64)
		if err != nil {
			return 0, false
		}
		return u, true
	default:
		return 0, false
	}
}

func int64EqualsFloat64(i int64, f float64) bool {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return false
	}
	if math.Trunc(f) != f {
		return false
	}
	if f < minInt64AsFloat64 || f >= maxInt64BoundF64 {
		return false
	}
	return int64(f) == i
}

func uint64EqualsFloat64(u uint64, f float64) bool {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return false
	}
	if math.Trunc(f) != f {
		return false
	}
	if f < 0 || f >= maxUint64BoundF64 {
		return false
	}
	return uint64(f) == u
}

func parseBoundedDecimalRat(raw string) (*big.Rat, bool) {
	if raw == "" || len(raw) > maxExactDecimalNumberBytes || strings.ContainsRune(raw, '/') {
		return nil, false
	}
	if idx := strings.IndexAny(raw, "eE"); idx >= 0 {
		exp, err := strconv.Atoi(raw[idx+1:])
		if err != nil || exp < -maxExactDecimalExponent || exp > maxExactDecimalExponent {
			return nil, false
		}
	}
	r, ok := new(big.Rat).SetString(raw)
	if !ok {
		return nil, false
	}
	return r, true
}

func asBoundedExactRat(v any) (*big.Rat, bool) {
	switch n := v.(type) {
	case int:
		return new(big.Rat).SetInt64(int64(n)), true
	case int8:
		return new(big.Rat).SetInt64(int64(n)), true
	case int16:
		return new(big.Rat).SetInt64(int64(n)), true
	case int32:
		return new(big.Rat).SetInt64(int64(n)), true
	case int64:
		return new(big.Rat).SetInt64(n), true
	case uint:
		return new(big.Rat).SetInt(new(big.Int).SetUint64(uint64(n))), true
	case uint8:
		return new(big.Rat).SetInt64(int64(n)), true
	case uint16:
		return new(big.Rat).SetInt64(int64(n)), true
	case uint32:
		return new(big.Rat).SetInt64(int64(n)), true
	case uint64:
		return new(big.Rat).SetInt(new(big.Int).SetUint64(n)), true
	case json.Number:
		return parseBoundedDecimalRat(string(n))
	default:
		return nil, false
	}
}

func exactIntRatEqualsFloat64(r *big.Rat, f float64) bool {
	if math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f {
		return false
	}
	rf := new(big.Rat).SetFloat64(f)
	if rf == nil {
		return false
	}
	return r.Cmp(rf) == 0
}

func scalarEqualNumeric(a, b any) (equal bool, handled bool) {
	// Fail closed whenever a json.Number exceeds the bounded exact decimal parser
	// instead of falling back to lossy float64 or epsilon comparison.
	if an, ok := a.(json.Number); ok {
		if _, bounded := parseBoundedDecimalRat(string(an)); !bounded {
			return false, true
		}
	}
	if bn, ok := b.(json.Number); ok {
		if _, bounded := parseBoundedDecimalRat(string(bn)); !bounded {
			return false, true
		}
	}
	ai, aInt := asExactInt64(a)
	bi, bInt := asExactInt64(b)
	if aInt && bInt {
		return ai == bi, true
	}
	au, aUint := asExactUint64(a)
	bu, bUint := asExactUint64(b)
	if aUint && bUint {
		return au == bu, true
	}
	if aInt && bUint {
		return ai >= 0 && uint64(ai) == bu, true
	}
	if aUint && bInt {
		return bi >= 0 && au == uint64(bi), true
	}
	ra, aRat := asBoundedExactRat(a)
	rb, bRat := asBoundedExactRat(b)
	if aRat && bRat {
		return ra.Cmp(rb) == 0, true
	}
	if aInt {
		if bf, bok := asFloat(b); bok {
			return int64EqualsFloat64(ai, bf), true
		}
		return false, true
	}
	if bInt {
		if af, aok := asFloat(a); aok {
			return int64EqualsFloat64(bi, af), true
		}
		return false, true
	}
	if aUint {
		if bf, bok := asFloat(b); bok {
			return uint64EqualsFloat64(au, bf), true
		}
		return false, true
	}
	if bUint {
		if af, aok := asFloat(a); aok {
			return uint64EqualsFloat64(bu, af), true
		}
		return false, true
	}
	if aRat {
		if bf, bok := asFloat(b); bok {
			if ra.IsInt() {
				return exactIntRatEqualsFloat64(ra, bf), true
			}
			if math.Trunc(bf) == bf {
				return false, true
			}
		} else {
			return false, true
		}
	}
	if bRat {
		if af, aok := asFloat(a); aok {
			if rb.IsInt() {
				return exactIntRatEqualsFloat64(rb, af), true
			}
			if math.Trunc(af) == af {
				return false, true
			}
		} else {
			return false, true
		}
	}
	if af, aok := asFloat(a); aok {
		if bf, bok := asFloat(b); bok {
			return math.Abs(af-bf) < 1e-9, true
		}
		return false, true
	}
	if _, bok := asFloat(b); bok {
		return false, true
	}
	return false, false
}

func formatFloatScalarSafe(x float64) string {
	if math.IsNaN(x) || math.IsInf(x, 0) {
		return ""
	}
	if math.Trunc(x) == x && x >= -maxSafeJSONInt && x <= maxSafeJSONInt {
		return strconv.FormatInt(int64(x), 10)
	}
	return strconv.FormatFloat(x, 'g', -1, 64)
}

// formatJSONNumberScalar formats integer-valued bounded numbers canonically
// (for example 1.0 -> "1", 1e2 -> "100") while preserving exact 64-bit integer
// digits without float64 rounding.
func formatJSONNumberScalar(n json.Number) string {
	raw := strings.TrimSpace(string(n))
	if raw == "" {
		return ""
	}
	if i, err := strconv.ParseInt(raw, 10, 64); err == nil {
		return strconv.FormatInt(i, 10)
	}
	if u, err := strconv.ParseUint(raw, 10, 64); err == nil {
		return strconv.FormatUint(u, 10)
	}
	if r, ok := parseBoundedDecimalRat(raw); ok && r.IsInt() {
		num := r.Num()
		if num.IsInt64() {
			return strconv.FormatInt(num.Int64(), 10)
		}
		if num.IsUint64() {
			return strconv.FormatUint(num.Uint64(), 10)
		}
	}
	return raw
}
