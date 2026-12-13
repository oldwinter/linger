package sso

import (
	"encoding/json"
	"strconv"
	"strings"
)

// Role represents an enterprise RBAC role assigned to an authenticated SSO user.
type Role string

// Enterprise RBAC roles supported by Linger.
const (
	RoleOwner         Role = "owner"
	RoleSecurityAdmin Role = "security_admin"
	RoleAuditor       Role = "auditor"
	RoleMember        Role = "member"
)

// RoleMappingConfig configures mapping from OIDC group/role claims to RBAC roles.
type RoleMappingConfig struct {
	// ClaimPaths lists dot-delimited claim paths inspected for group/role membership
	// (for example, "groups", "roles", "realm_access.roles", "resource_access.linger.roles").
	ClaimPaths []string
	// GroupToRole maps IdP group or role identifiers to enterprise RBAC roles.
	GroupToRole map[string]Role
	// DefaultRole specifies the fallback role when no mapping matches; invalid or
	// empty values safely fall back to RoleMember.
	DefaultRole Role
	// CaseInsensitive enables case-insensitive group name matching.
	CaseInsensitive bool
}

// IsValidRole reports whether r is one of the recognized enterprise RBAC roles.
func IsValidRole(r Role) bool {
	switch r {
	case RoleOwner, RoleSecurityAdmin, RoleAuditor, RoleMember:
		return true
	default:
		return false
	}
}

func rolePrecedence(r Role) int {
	switch r {
	case RoleOwner:
		return 4
	case RoleSecurityAdmin:
		return 3
	case RoleAuditor:
		return 2
	case RoleMember:
		return 1
	default:
		return 0
	}
}

// MapRole maps validated ID token claims to an enterprise RBAC role. When
// multiple groups match, the highest-privilege valid role wins (owner >
// security_admin > auditor > member). Missing claims, unknown mappings, or
// invalid configured defaults always fall back safely to RoleMember.
func MapRole(claims *IDTokenClaims, cfg RoleMappingConfig) Role {
	fallback := RoleMember
	if IsValidRole(cfg.DefaultRole) {
		fallback = cfg.DefaultRole
	}
	if claims == nil || len(cfg.GroupToRole) == 0 {
		return fallback
	}

	paths := cfg.ClaimPaths
	if len(paths) == 0 {
		paths = []string{"groups", "roles", "realm_access.roles"}
	}

	lookup := make(map[string]Role, len(cfg.GroupToRole))
	for groupName, role := range cfg.GroupToRole {
		if !IsValidRole(role) {
			continue
		}
		key := strings.TrimSpace(groupName)
		if cfg.CaseInsensitive {
			key = strings.ToLower(key)
		}
		if key != "" {
			lookup[key] = role
		}
	}
	if len(lookup) == 0 {
		return fallback
	}

	var matched Role
	consider := func(candidate string) {
		key := strings.TrimSpace(candidate)
		if key == "" {
			return
		}
		if cfg.CaseInsensitive {
			key = strings.ToLower(key)
		}
		if role, ok := lookup[key]; ok && rolePrecedence(role) > rolePrecedence(matched) {
			matched = role
		}
	}

	for _, claimPath := range paths {
		for _, val := range ExtractClaimValues(claims.RawClaims, claimPath) {
			consider(val)
		}
	}
	if len(claims.RawClaims) == 0 {
		for _, val := range claims.Groups {
			consider(val)
		}
		for _, val := range claims.Roles {
			consider(val)
		}
	}

	if IsValidRole(matched) {
		return matched
	}
	return fallback
}

// ExtractClaimValues resolves a dot-delimited claim path (such as
// "realm_access.roles" or "groups") within a raw JWT claim map and returns all
// string or numeric values found at that location.
func ExtractClaimValues(rawClaims map[string]any, claimPath string) []string {
	if len(rawClaims) == 0 || strings.TrimSpace(claimPath) == "" {
		return nil
	}
	segments := strings.Split(claimPath, ".")
	var current any = rawClaims
	for _, seg := range segments {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			return nil
		}
		obj, ok := current.(map[string]any)
		if !ok {
			return nil
		}
		next, exists := obj[seg]
		if !exists || next == nil {
			return nil
		}
		current = next
	}
	return coerceStringSlice(current)
}

func coerceStringSlice(v any) []string {
	switch typed := v.(type) {
	case string:
		s := strings.TrimSpace(typed)
		if s == "" {
			return nil
		}
		return []string{s}
	case []string:
		out := make([]string, 0, len(typed))
		for _, item := range typed {
			if s := strings.TrimSpace(item); s != "" {
				out = append(out, s)
			}
		}
		return out
	case []any:
		out := make([]string, 0, len(typed))
		for _, item := range typed {
			if s := scalarToString(item); s != "" {
				out = append(out, s)
			}
		}
		return out
	default:
		if s := scalarToString(v); s != "" {
			return []string{s}
		}
		return nil
	}
}

func scalarToString(v any) string {
	switch typed := v.(type) {
	case string:
		return strings.TrimSpace(typed)
	case json.Number:
		return strings.TrimSpace(typed.String())
	case int:
		return strconv.Itoa(typed)
	case int64:
		return strconv.FormatInt(typed, 10)
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64)
	default:
		return ""
	}
}
