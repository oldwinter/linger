import Foundation

/// Compact tabular timestamp formatting matching Android's `formatCompactTimestamp`.
public enum TownTimestampFormatter {
    public static func parseISO8601(_ raw: String?) -> Date? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.contains("T") else { return nil }
        let frac = ISO8601DateFormatter()
        frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = frac.date(from: trimmed) {
            return date
        }
        let basic = ISO8601DateFormatter()
        basic.formatOptions = [.withInternetDateTime]
        return basic.date(from: trimmed)
    }

    public static func formatCompact(
        _ raw: String?,
        justNowLabel: String,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> String {
        guard let raw else { return "" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        guard let date = parseISO8601(trimmed) else {
            return trimmed.count <= 8 ? trimmed : String(trimmed.prefix(5))
        }
        let delta = now.timeIntervalSince(date)
        if delta >= -60 && delta < 60 {
            return justNowLabel
        }
        let fmt = DateFormatter()
        fmt.calendar = calendar
        if calendar.isDate(date, inSameDayAs: now) {
            fmt.dateFormat = "HH:mm"
        } else if calendar.component(.year, from: date) == calendar.component(.year, from: now) {
            fmt.dateFormat = "MM-dd HH:mm"
        } else {
            fmt.dateFormat = "yyyy-MM-dd"
        }
        return fmt.string(from: date)
    }
}
