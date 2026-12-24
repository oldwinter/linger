import Foundation
import os

/// Captured before enqueuing work. A local invalidation also retires queued work on
/// older cores and across lock/unlock, even if the next snapshot has the same IDs.
public final class WorkspaceLease: Sendable, Identifiable {
    public let id = UUID()
    public let scope: String?
    public let generation: UInt64?
    private let valid = OSAllocatedUnfairLock(initialState: true)

    public init() {
        scope = nil
        generation = nil
    }

    public init?(scope: String?, generation: UInt64?) {
        guard let scope, !scope.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let generation else { return nil }
        self.scope = scope
        self.generation = generation
    }

    public var isCurrent: Bool { valid.withLock { $0 } }
    public func invalidate() { valid.withLock { $0 = false } }
}
