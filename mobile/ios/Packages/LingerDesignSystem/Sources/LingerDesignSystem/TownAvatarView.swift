import SwiftUI

public enum AvatarPresence: Equatable, Sendable {
    case none
    case working
    case warning
    case online
}

public struct TownAvatarSpec: Equatable, Sendable {
    public let figure: String
    public let bgHex: String

    public init(figure: String, bgHex: String) {
        self.figure = figure
        self.bgHex = bgHex
    }

    public static func fromSeed(_ seed: String) -> TownAvatarSpec {
        let entry = CanonicalAvatarCatalog.entry(forSeed: seed)
        return TownAvatarSpec(figure: entry.figure, bgHex: entry.defaultBgHex)
    }

    public static func from(figure: String?, bgHex: String?, fallbackSeed: String) -> TownAvatarSpec {
        if let figure, let canonical = CanonicalAvatarCatalog.byFigure[figure] {
            let resolvedHex = (bgHex?.isEmpty == false ? bgHex! : canonical.defaultBgHex)
            return TownAvatarSpec(figure: canonical.figure, bgHex: resolvedHex)
        }
        return fromSeed(fallbackSeed)
    }
}

/// Renders any of the 81 canonical music SVG agent avatars inside a continuous 20% squircle
/// matching Desktop Town and Android TownAvatar.kt.
public struct TownAgentAvatarView: View {
    @Environment(\.townColors) private var colors

    public let spec: TownAvatarSpec
    public let size: CGFloat
    public let presence: AvatarPresence

    public init(spec: TownAvatarSpec, size: CGFloat = 44, presence: AvatarPresence = .none) {
        self.spec = spec
        self.size = size
        self.presence = presence
    }

    public init(entry: CanonicalAvatarEntry, size: CGFloat = 44, presence: AvatarPresence = .none) {
        self.spec = TownAvatarSpec(figure: entry.figure, bgHex: entry.defaultBgHex)
        self.size = size
        self.presence = presence
    }

    public var body: some View {
        let cornerRadius = size * 0.20
        let bg = Color(hexString: spec.bgHex) ?? TownNaturePalette.bluebell

        ZStack(alignment: .bottomTrailing) {
            ZStack {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(bg)
                Image("avatar_\(spec.figure)", bundle: .module)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            }
            .frame(width: size, height: size)

            if presence != .none {
                let dotSize = max(9, size * 0.24)
                Circle()
                    .fill(presenceColor)
                    .frame(width: dotSize, height: dotSize)
                    .overlay(
                        Circle().stroke(colors.canvasFlush, lineWidth: 2)
                    )
                    .offset(x: 2, y: 2)
            }
        }
        .accessibilityHidden(true)
    }

    private var presenceColor: Color {
        switch presence {
        case .none: return .clear
        case .working: return colors.infoDot
        case .warning: return colors.warn
        case .online: return colors.successDot
        }
    }
}

/// Human initial tile using the 5 curated botanical swatches from TownNaturePalette.
public struct TownHumanInitialAvatarView: View {
    public let displayName: String
    public let seed: String
    public let size: CGFloat

    public init(displayName: String, seed: String, size: CGFloat = 44) {
        self.displayName = displayName
        self.seed = seed
        self.size = size
    }

    public var body: some View {
        let swatch = swatchColor(for: seed.isEmpty ? displayName : seed)
        let initial = displayName.trimmingCharacters(in: .whitespacesAndNewlines).first.map { String($0).uppercased() } ?? "?"

        RoundedRectangle(cornerRadius: size * 0.20, style: .continuous)
            .fill(swatch)
            .frame(width: size, height: size)
            .overlay(
                Text(initial)
                    .font(.system(size: size * 0.42, weight: .semibold, design: .rounded))
                    .foregroundStyle(Color.white)
            )
            .accessibilityHidden(true)
    }

    private func swatchColor(for value: String) -> Color {
        var hash: UInt32 = 0
        for scalar in value.unicodeScalars {
            hash = hash &* 31 &+ scalar.value
        }
        let swatches = TownNaturePalette.humanTileSwatches
        return swatches[Int(hash % UInt32(swatches.count))]
    }
}

/// Group 2x2 agent mosaic matching Android's `TownRoomAvatar`.
public struct TownRoomAvatarView: View {
    @Environment(\.townColors) private var colors

    public let specs: [TownAvatarSpec]
    public let fallbackSeed: String
    public let size: CGFloat
    public let presence: AvatarPresence

    public init(
        specs: [TownAvatarSpec],
        fallbackSeed: String,
        size: CGFloat = 46,
        presence: AvatarPresence = .none
    ) {
        self.specs = specs
        self.fallbackSeed = fallbackSeed
        self.size = size
        self.presence = presence
    }

    public var body: some View {
        if specs.count <= 1 {
            TownAgentAvatarView(
                spec: specs.first ?? TownAvatarSpec.fromSeed(fallbackSeed),
                size: size,
                presence: presence
            )
        } else {
            let items = Array(specs.prefix(4))
            let cell = (size - 5) / 2
            ZStack(alignment: .bottomTrailing) {
                VStack(spacing: 1.5) {
                    HStack(spacing: 1.5) {
                        TownAgentAvatarView(spec: items[0], size: cell)
                        TownAgentAvatarView(spec: items[1], size: cell)
                    }
                    if items.count > 2 {
                        HStack(spacing: 1.5) {
                            TownAgentAvatarView(spec: items[2], size: cell)
                            if items.count > 3 {
                                TownAgentAvatarView(spec: items[3], size: cell)
                            } else {
                                RoundedRectangle(cornerRadius: cell * 0.2, style: .continuous)
                                    .fill(colors.muted)
                                    .frame(width: cell, height: cell)
                            }
                        }
                    }
                }
                .padding(2)
                .frame(width: size, height: size)
                .background(
                    RoundedRectangle(cornerRadius: size * 0.20, style: .continuous)
                        .fill(colors.muted)
                )

                if presence != .none {
                    Circle()
                        .fill(presence == .warning ? colors.warn : colors.infoDot)
                        .frame(width: 10, height: 10)
                        .overlay(Circle().stroke(colors.canvasFlush, lineWidth: 2))
                        .offset(x: 2, y: 2)
                }
            }
        }
    }
}
