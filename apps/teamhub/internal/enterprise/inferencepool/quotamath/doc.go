// Package quotamath implements pure, zero-import quota arithmetic, tier
// precedence resolution, overflow-safe reservation checks, concurrency cap
// normalization, and commit/release counter conservation for the enterprise
// inference pool.
//
// All production functions in this package carry in-place Gobra specifications
// verified with integer overflow checking enabled (--overflow) and zero unsound
// escapes.
//
// Inspired by githubnext/pdd-kit (MIT)
package quotamath
