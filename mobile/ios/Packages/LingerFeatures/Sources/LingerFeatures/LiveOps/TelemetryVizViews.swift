import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Telemetry Color Resolution

public func resolveTelemetryColor(_ key: TelemetryColorKey, colors: TownColors) -> Color {
    let t = TownTelemetryColors(colors: colors)
    switch key {
    case .pinned: return t.pinned
    case .weights: return t.weights
    case .kv: return t.kv
    case .compute: return t.compute
    case .multimodal: return t.multimodal
    case .voice: return t.voice
    case .wired: return t.wired
    case .apps: return t.apps
    case .compressed: return t.compressed
    case .free: return t.free
    case .ok: return t.ok
    case .warn: return t.warn
    case .bad: return t.bad
    case .ink: return colors.ink
    }
}

// MARK: - Context Ring Gauge (Canvas)

public struct ContextRingGaugeView: View {
    @Environment(\.townColors) private var colors

    public let presentation: ContextGaugePresentation
    public let size: CGFloat
    public let strokeWidth: CGFloat

    public init(presentation: ContextGaugePresentation, size: CGFloat = 18, strokeWidth: CGFloat = 2) {
        self.presentation = presentation
        self.size = size
        self.strokeWidth = strokeWidth
    }

    public var body: some View {
        let t = TownTelemetryColors(colors: colors)
        let activeColor: Color = {
            switch presentation.tone {
            case .muted: return t.ringMuted
            case .warn: return t.ringWarn
            case .bad: return t.ringBad
            case .unavailable: return colors.inkSubtle
            }
        }()

        Canvas { ctx, canvasSize in
            let inset = strokeWidth / 2
            let rect = CGRect(
                x: inset,
                y: inset,
                width: max(0, canvasSize.width - strokeWidth),
                height: max(0, canvasSize.height - strokeWidth)
            )
            let center = CGPoint(x: rect.midX, y: rect.midY)
            let radius = min(rect.width, rect.height) / 2

            if presentation.isDashed {
                let dash = max(2, strokeWidth * 1.4)
                var circle = Path()
                circle.addEllipse(in: rect)
                ctx.stroke(
                    circle,
                    with: .color(activeColor.opacity(0.65)),
                    style: StrokeStyle(lineWidth: strokeWidth, dash: [dash, dash])
                )
            } else {
                var track = Path()
                track.addEllipse(in: rect)
                ctx.stroke(track, with: .color(t.ringTrack), lineWidth: strokeWidth)

                let sweep = max(0, min(360, Double(presentation.progressFraction) * 360.0))
                if sweep > 0.5 {
                    var arc = Path()
                    arc.addArc(
                        center: center,
                        radius: radius,
                        startAngle: .degrees(-90),
                        endAngle: .degrees(-90 + max(sweep, 8)),
                        clockwise: false
                    )
                    ctx.stroke(
                        arc,
                        with: .color(activeColor),
                        style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round)
                    )
                }
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: - Segmented Bar (Canvas + Legend + Threshold Markers)

public struct SegmentedBarLegendItem: Identifiable, Equatable {
    public let id: String
    public let label: String
    public let valueText: String
    public let colorKey: TelemetryColorKey

    public init(id: String = UUID().uuidString, label: String, valueText: String, colorKey: TelemetryColorKey) {
        self.id = id
        self.label = label
        self.valueText = valueText
        self.colorKey = colorKey
    }
}

public struct SegmentedBarView: View {
    @Environment(\.townColors) private var colors

    public let bar: NormalizedSegmentedBar
    public let barHeight: CGFloat
    public let legend: [SegmentedBarLegendItem]

    public init(bar: NormalizedSegmentedBar, barHeight: CGFloat = 8, legend: [SegmentedBarLegendItem] = []) {
        self.bar = bar
        self.barHeight = barHeight
        self.legend = legend
    }

    public var body: some View {
        let t = TownTelemetryColors(colors: colors)
        let segColors = bar.segments.map { resolveTelemetryColor($0.colorKey, colors: colors) }

        VStack(alignment: .leading, spacing: 7) {
            Canvas { ctx, size in
                let barTop = (size.height - barHeight) / 2
                let radius = barHeight / 2
                let trackRect = CGRect(x: 0, y: barTop, width: size.width, height: barHeight)
                ctx.fill(
                    Path(roundedRect: trackRect, cornerRadius: radius),
                    with: .color(t.free)
                )

                var cursorX: CGFloat = 0
                for (idx, seg) in bar.segments.enumerated() {
                    let segW = max(0, CGFloat(seg.fraction) * size.width)
                    guard segW > 0.5, cursorX < size.width else { continue }
                    let drawW = min(segW, size.width - cursorX)
                    let segRect = CGRect(x: cursorX, y: barTop, width: drawW, height: barHeight)
                    if idx == 0 || cursorX + drawW >= size.width - 0.5 {
                        ctx.fill(Path(roundedRect: segRect, cornerRadius: radius), with: .color(segColors[idx]))
                    } else {
                        ctx.fill(Path(segRect), with: .color(segColors[idx]))
                    }
                    if idx > 0 && cursorX > 0.5 {
                        var seam = Path()
                        seam.move(to: CGPoint(x: cursorX, y: barTop))
                        seam.addLine(to: CGPoint(x: cursorX, y: barTop + barHeight))
                        ctx.stroke(seam, with: .color(colors.surface), lineWidth: 1)
                    }
                    cursorX += drawW
                }

                for marker in bar.markers {
                    let x = min(size.width - 1, max(1, CGFloat(marker.fraction) * size.width))
                    var line = Path()
                    line.move(to: CGPoint(x: x, y: 0))
                    line.addLine(to: CGPoint(x: x, y: size.height))
                    ctx.stroke(line, with: .color(t.marker), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: barHeight + 4)

            if !legend.isEmpty {
                TownFlowLayout(spacing: 10, lineSpacing: 5) {
                    ForEach(legend) { item in
                        HStack(spacing: 5) {
                            RoundedRectangle(cornerRadius: 2, style: .continuous)
                                .fill(resolveTelemetryColor(item.colorKey, colors: colors))
                                .frame(width: 7, height: 7)
                            Text(item.label)
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                                .lineLimit(1)
                            Text(item.valueText)
                                .font(TownTypography.badge.weight(.medium))
                                .monospacedDigit()
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(1)
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Turn Telemetry Strip (RunWatchView)

public struct TurnTelemetryStripView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let telemetry: TurnTelemetrySummary

    public init(telemetry: TurnTelemetrySummary) {
        self.telemetry = telemetry
    }

    public var body: some View {
        let t = TownTelemetryColors(colors: colors)

        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(TownL10n.string("telemetry_turn_title", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                if let ms = telemetry.totalDurationMs, ms > 0 {
                    Text(TelemetryFormat.durationMs(ms))
                        .font(TownTypography.badge.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkSecondary)
                }
            }

            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                if telemetry.totalTokens > 0 {
                    TownBadge(
                        label: TownL10n.format("telemetry_turn_tokens_total", language: language, TelemetryFormat.compactTokens(telemetry.totalTokens)),
                        dotColor: t.kv
                    )
                }
                if let hit = telemetry.cacheHitPct {
                    TownBadge(
                        label: TownL10n.format("telemetry_turn_cache_hit", language: language, TelemetryFormat.percent(hit)),
                        dotColor: t.ok
                    )
                }
                if telemetry.toolCount > 0 {
                    let toolLabel = telemetry.toolTotalMs > 0
                        ? TownL10n.format("telemetry_turn_tools_summary", language: language, Int64(telemetry.toolCount), TelemetryFormat.durationMs(telemetry.toolTotalMs))
                        : TownL10n.format("telemetry_turn_tools_count", language: language, Int64(telemetry.toolCount))
                    TownBadge(label: toolLabel, dotColor: t.apps)
                }
                if telemetry.toolErrorCount > 0 {
                    TownBadge(
                        label: TownL10n.format("telemetry_turn_tools_errors", language: language, Int64(telemetry.toolErrorCount)),
                        dotColor: colors.dangerDot
                    )
                }
                if let reason = telemetry.kvDegradedReason {
                    TownBadge(
                        label: TownL10n.format("telemetry_context_kv_degraded", language: language, kvDegradedReasonLabel(reason, language: language)),
                        dotColor: colors.warn
                    )
                }
            }

            if !telemetry.tokenBar.segments.isEmpty {
                var legend: [SegmentedBarLegendItem] = []
                let _ = {
                    if telemetry.cacheReadTokens > 0 {
                        legend.append(SegmentedBarLegendItem(
                            id: "cache_read",
                            label: TownL10n.string("telemetry_context_seg_cache_read", language: language),
                            valueText: TelemetryFormat.compactTokens(telemetry.cacheReadTokens),
                            colorKey: .ok
                        ))
                    }
                    if telemetry.inputTokens > 0 {
                        legend.append(SegmentedBarLegendItem(
                            id: "uncached",
                            label: TownL10n.string("telemetry_context_seg_uncached", language: language),
                            valueText: TelemetryFormat.compactTokens(telemetry.inputTokens),
                            colorKey: .kv
                        ))
                    }
                    if telemetry.cacheWriteTokens > 0 {
                        legend.append(SegmentedBarLegendItem(
                            id: "cache_write",
                            label: TownL10n.string("telemetry_context_seg_cache_write", language: language),
                            valueText: TelemetryFormat.compactTokens(telemetry.cacheWriteTokens),
                            colorKey: .weights
                        ))
                    }
                    let outTotal = telemetry.outputTokens + telemetry.reasoningTokens
                    if outTotal > 0 {
                        legend.append(SegmentedBarLegendItem(
                            id: "output",
                            label: TownL10n.string("telemetry_context_seg_output", language: language),
                            valueText: TelemetryFormat.compactTokens(outTotal),
                            colorKey: .compute
                        ))
                    }
                }()
                SegmentedBarView(bar: telemetry.tokenBar, barHeight: 7, legend: legend)
            }

            if !telemetry.phases.isEmpty {
                VStack(spacing: 6) {
                    ForEach(Array(telemetry.phases.enumerated()), id: \.offset) { _, phase in
                        HStack(spacing: 8) {
                            Text(phaseLabel(phase))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                                .frame(width: 72, alignment: .leading)
                                .lineLimit(1)

                            GeometryReader { geo in
                                ZStack(alignment: .leading) {
                                    Capsule()
                                        .fill(colors.borderHairline)
                                        .frame(height: 6)
                                    Capsule()
                                        .fill(phaseColor(phase.kind, telemetry: t))
                                        .frame(width: max(4, geo.size.width * CGFloat(min(1, max(0.04, phase.fraction)))), height: 6)
                                }
                                .frame(maxHeight: .infinity, alignment: .center)
                            }
                            .frame(height: 12)

                            Text(TelemetryFormat.durationMs(phase.durationMs))
                                .font(TownTypography.badge.weight(.medium))
                                .monospacedDigit()
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(1)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.card - 2, style: .continuous)
                        .fill(colors.muted)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.card - 2, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.5)
                        )
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func phaseLabel(_ phase: TurnPhaseBar) -> String {
        switch phase.kind {
        case .queuePrep: return TownL10n.string("telemetry_turn_phase_queue", language: language)
        case .firstOutput:
            switch phase.granularity {
            case "block": return TownL10n.string("telemetry_turn_phase_first_block", language: language)
            case "item": return TownL10n.string("telemetry_turn_phase_first_item", language: language)
            default: return TownL10n.string("telemetry_turn_phase_ttft", language: language)
            }
        case .decode: return TownL10n.string("telemetry_turn_phase_decode", language: language)
        case .tools: return TownL10n.string("telemetry_turn_phase_tools", language: language)
        }
    }

    private func phaseColor(_ kind: TurnPhaseKind, telemetry t: TownTelemetryColors) -> Color {
        switch kind {
        case .queuePrep: return t.wired
        case .firstOutput: return t.weights
        case .decode: return t.kv
        case .tools: return t.apps
        }
    }
}

// MARK: - Hardware Unified Memory / VRAM Ledger (9-Segment Bar + Safe Ceiling)

public struct HardwareMemoryLedgerSectionView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let ledger: MemoryLedgerModel

    public init(ledger: MemoryLedgerModel) {
        self.ledger = ledger
    }

    public var body: some View {
        let title = TownL10n.string(
            ledger.isUnified ? "telemetry_memory_title_unified" : "telemetry_memory_title_vram",
            language: language
        )
        let usedPct = ledger.totalBytes > 0
            ? min(100, max(0, Int(((Double(ledger.usedBytes) / Double(ledger.totalBytes)) * 100.0).rounded())))
            : 0

        var legend: [SegmentedBarLegendItem] = ledger.items.map { seg in
            SegmentedBarLegendItem(
                id: seg.id,
                label: memorySegmentLabel(seg.id, language: language),
                valueText: TelemetryFormat.compactBytes(seg.bytes),
                colorKey: seg.colorKey
            )
        }
        let _ = {
            if ledger.freeBytes > 0 {
                legend.append(SegmentedBarLegendItem(
                    id: "free",
                    label: TownL10n.string("telemetry_memory_seg_free", language: language),
                    valueText: TelemetryFormat.compactBytes(ledger.freeBytes),
                    colorKey: .free
                ))
            }
        }()

        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title)
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Spacer()
                Text("\(TownL10n.format("telemetry_memory_used_total", language: language, TelemetryFormat.compactBytes(ledger.usedBytes), TelemetryFormat.compactBytes(ledger.totalBytes))) · \(usedPct)%")
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
            }

            SegmentedBarView(bar: ledger.bar, barHeight: 9, legend: legend)

            let footnotes: [String] = [
                ledger.safeCeilingBytes.map { TownL10n.format("telemetry_memory_safe_ceiling", language: language, TelemetryFormat.compactBytes($0)) },
                ledger.freeBytes > 0 ? TownL10n.format("telemetry_memory_free_headroom", language: language, TelemetryFormat.compactBytes(ledger.freeBytes)) : nil,
            ].compactMap { $0 }

            if !footnotes.isEmpty {
                Text(footnotes.joined(separator: " · "))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkSubtle)
            }
        }
    }
}

// MARK: - oMLX Prefix Cache Strip

public struct OmlxCacheStripView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let model: SystemTelemetryLoadedModelDTO

    public init(model: SystemTelemetryLoadedModelDTO) {
        self.model = model
    }

    public var body: some View {
        let t = TownTelemetryColors(colors: colors)

        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(TownL10n.string("telemetry_omlx_title", language: language))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Spacer()
                if let eff = model.cacheEfficiency {
                    let pct = eff <= 1.0 ? eff * 100.0 : eff
                    Text(TownL10n.format("telemetry_omlx_efficiency", language: language, TelemetryFormat.percent(pct)))
                        .font(TownTypography.badge.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(pct >= 70.0 ? colors.successText : colors.warnText)
                }
            }

            let cacheParts: [String] = {
                var parts: [String] = []
                if let hotUsed = model.hotCacheUsedBytes, let hotMax = model.hotCacheMaxBytes, hotMax > 0 {
                    parts.append(TownL10n.format("telemetry_omlx_hot_ram", language: language, TelemetryFormat.compactBytes(hotUsed), TelemetryFormat.compactBytes(hotMax)))
                }
                if let ssdUsed = model.pagedSsdCacheUsedBytes, let ssdMax = model.pagedSsdCacheMaxBytes, ssdMax > 0 {
                    parts.append(TownL10n.format("telemetry_omlx_ssd_cache", language: language, TelemetryFormat.compactBytes(ssdUsed), TelemetryFormat.compactBytes(ssdMax)))
                }
                return parts
            }()

            if !cacheParts.isEmpty {
                Text(cacheParts.joined(separator: " · "))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkSecondary)
            }

            let hasBadges = model.anePrefillAvailable == true || model.nativeKernelActive == true || (model.memoryGuardGb ?? 0) > 0
            if hasBadges {
                TownFlowLayout(spacing: 6, lineSpacing: 5) {
                    if model.anePrefillAvailable == true {
                        TownBadge(label: TownL10n.string("telemetry_omlx_ane_badge", language: language), dotColor: t.pinned)
                    }
                    if model.nativeKernelActive == true {
                        TownBadge(label: TownL10n.string("telemetry_omlx_metal_badge", language: language), dotColor: t.weights)
                    }
                    if let gb = model.memoryGuardGb, gb > 0 {
                        TownBadge(label: TownL10n.format("telemetry_omlx_guard_badge", language: language, Int64(gb)), dotColor: t.kv)
                    }
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card - 2, style: .continuous)
                .fill(colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card - 2, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.5)
                )
        )
    }
}

// MARK: - 7-Day Usage & Local Savings Summary Strip

public struct UsageSummaryStripView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let summary: TenantUsageSummaryDTO

    public init(summary: TenantUsageSummaryDTO) {
        self.summary = summary
    }

    public var body: some View {
        let kpi = summary.kpi
        let titleKey = summary.range == "30d" ? "telemetry_usage_title_30d" : "telemetry_usage_title_7d"
        let ratioBar = SegmentedBarMath.normalize(
            segments: [
                SegmentedBarSegmentData(id: "local", value: Double(kpi.localTokens), colorKey: .weights),
                SegmentedBarSegmentData(id: "cloud", value: Double(kpi.cloudTokens), colorKey: .kv),
            ],
            total: Double(max(kpi.totalTokens, kpi.localTokens + kpi.cloudTokens))
        )

        TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(TownL10n.string(titleKey, language: language))
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Spacer()
                    Text(TownL10n.format("telemetry_usage_runs_meta", language: language, kpi.totalRuns, kpi.compactionCount))
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                }

                HStack(spacing: 0) {
                    TelemetryMetricCellView(
                        label: TownL10n.string("telemetry_usage_total_tokens", language: language),
                        value: TelemetryFormat.compactTokens(kpi.totalTokens)
                    )
                    Rectangle().fill(colors.borderHairline).frame(width: 0.5, height: 42)
                    TelemetryMetricCellView(
                        label: TownL10n.string("telemetry_usage_cache_hit", language: language),
                        value: TelemetryFormat.percent(kpi.cacheHitPct)
                    )
                    Rectangle().fill(colors.borderHairline).frame(width: 0.5, height: 42)
                    TelemetryMetricCellView(
                        label: TownL10n.string("telemetry_usage_local_savings", language: language),
                        value: TelemetryFormat.usd(kpi.localSavingsUsd),
                        valueColor: kpi.localSavingsUsd > 0 ? colors.successText : colors.ink
                    )
                }
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.card - 2, style: .continuous)
                        .fill(colors.muted)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.card - 2, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.5)
                        )
                )

                if !ratioBar.segments.isEmpty {
                    let localPct = TelemetryFormat.percent(kpi.localSharePct)
                    let cloudPct = TelemetryFormat.percent(min(100, max(0, 100.0 - kpi.localSharePct)))
                    SegmentedBarView(
                        bar: ratioBar,
                        barHeight: 7,
                        legend: [
                            SegmentedBarLegendItem(
                                id: "local",
                                label: TownL10n.format("telemetry_usage_local_share", language: language, localPct),
                                valueText: TelemetryFormat.compactTokens(kpi.localTokens),
                                colorKey: .weights
                            ),
                            SegmentedBarLegendItem(
                                id: "cloud",
                                label: TownL10n.format("telemetry_usage_cloud_share", language: language, cloudPct),
                                valueText: TelemetryFormat.compactTokens(kpi.cloudTokens),
                                colorKey: .kv
                            ),
                        ]
                    )
                }
            }
        }
    }
}

public struct TelemetryMetricCellView: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let value: String
    public let valueColor: Color?

    public init(label: String, value: String, valueColor: Color? = nil) {
        self.label = label
        self.value = value
        self.valueColor = valueColor
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
                .lineLimit(1)
            Text(value)
                .font(TownTypography.rowTitle.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(valueColor ?? colors.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Local Model Spec Chips & Capabilities (1:1 with LocalModelTelemetryChips.kt)

public struct LocalModelSpecChipsView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let item: LocalModelViewDTO

    public init(item: LocalModelViewDTO) {
        self.item = item
    }

    public var body: some View {
        let t = TownTelemetryColors(colors: colors)
        let mod = item.model
        let specChips: [(String, Color)] = {
            var chips: [(String, Color)] = []
            if mod.isMoE {
                let activeP = mod.activeParameters?.isEmpty == false ? mod.activeParameters! : "?"
                let totalP = mod.parameters?.isEmpty == false ? mod.parameters! : "?"
                chips.append((TownL10n.format("telemetry_model_moe_chip", language: language, activeP, totalP), t.compute))
            }
            if let bpw = mod.bitsPerWeight, bpw > 0 {
                var bpwText = String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), bpw)
                if bpwText.hasSuffix(".0") { bpwText = String(bpwText.dropLast(2)) }
                let q = mod.quant.isEmpty ? "-" : mod.quant
                chips.append((TownL10n.format("telemetry_model_bpw_chip", language: language, q, bpwText), t.weights))
            }
            let prefill = mod.promptTokensPerSecond.flatMap { $0 > 0 ? Double($0) : nil }
            let decode = mod.tokensPerSecond.flatMap { $0 > 0 ? Double($0) : nil }
                ?? mod.estimatedTokensPerSecond.flatMap { $0 > 0 ? $0 : nil }
            if let prefill, let decode {
                chips.append((
                    TownL10n.format("telemetry_model_speed_chip", language: language, TelemetryFormat.tokPerSec(prefill), TelemetryFormat.tokPerSec(decode)),
                    t.kv
                ))
            } else if let decode {
                chips.append((TownL10n.format("telemetry_model_decode_chip", language: language, TelemetryFormat.tokPerSec(decode)), t.kv))
            }
            if let q = mod.qualityScore, q > 0 {
                chips.append((TownL10n.format("telemetry_model_quality_chip", language: language, Int64(q)), t.pinned))
            }
            if !item.usedBy.isEmpty {
                chips.append((TownL10n.format("telemetry_model_used_by_count", language: language, Int64(item.usedBy.count)), colors.inkMuted))
            }
            return chips
        }()

        let caps = mod.effectiveCapabilities
        let orderedCaps: [(String, String)] = [
            ("vision", "telemetry_model_cap_vision"),
            ("tool_use", "telemetry_model_cap_tools"),
            ("reasoning", "telemetry_model_cap_reasoning"),
            ("coding", "telemetry_model_cap_coding"),
            ("multilingual", "telemetry_model_cap_multilingual"),
        ].filter { key, _ in
            caps.contains(key)
                || (key == "tool_use" && caps.contains("tools"))
                || (key == "reasoning" && caps.contains("thinking"))
        }

        VStack(alignment: .leading, spacing: 5) {
            if !specChips.isEmpty {
                TownFlowLayout(spacing: 6, lineSpacing: 5) {
                    ForEach(Array(specChips.enumerated()), id: \.offset) { _, chip in
                        TownBadge(label: chip.0, dotColor: chip.1)
                    }
                }
            }

            if !orderedCaps.isEmpty {
                TownFlowLayout(spacing: 5, lineSpacing: 4) {
                    ForEach(orderedCaps, id: \.0) { _, key in
                        Text(TownL10n.string(key, language: language))
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.badge, style: .continuous)
                                    .fill(colors.muted)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: TownRadius.badge, style: .continuous)
                                            .stroke(colors.borderHairline, lineWidth: 0.5)
                                    )
                            )
                    }
                }
            }
        }
    }
}

// MARK: - Evidence Mini Sparkline (Local Health Checkup)

public struct EvidenceMiniSparklineView: View {
    @Environment(\.townColors) private var colors

    public let points: [Double]
    public let threshold: Double?
    public let lineColor: Color

    public init(points: [Double], threshold: Double? = nil, lineColor: Color) {
        self.points = points
        self.threshold = threshold
        self.lineColor = lineColor
    }

    public var body: some View {
        if points.count >= 2 {
            Canvas { ctx, size in
                let allVals = threshold.map { points + [$0] } ?? points
                let minV = allVals.min() ?? 0
                let maxV = allVals.max() ?? 1
                let span = max(maxV - minV, 1e-4)
                let padY: CGFloat = 4
                let usableH = max(4, size.height - padY * 2)

                func yFor(_ v: Double) -> CGFloat {
                    let norm = (v - minV) / span
                    return padY + usableH * (1 - CGFloat(norm))
                }

                if let threshold {
                    let ty = yFor(threshold)
                    var ref = Path()
                    ref.move(to: CGPoint(x: 0, y: ty))
                    ref.addLine(to: CGPoint(x: size.width, y: ty))
                    ctx.stroke(
                        ref,
                        with: .color(colors.warn.opacity(0.75)),
                        style: StrokeStyle(lineWidth: 1, dash: [4, 3])
                    )
                }

                let stepX = size.width / CGFloat(max(1, points.count - 1))
                var line = Path()
                for (i, pt) in points.enumerated() {
                    let p = CGPoint(x: CGFloat(i) * stepX, y: yFor(pt))
                    if i == 0 { line.move(to: p) } else { line.addLine(to: p) }
                }
                ctx.stroke(line, with: .color(lineColor), style: StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round))
            }
            .frame(maxWidth: .infinity)
            .frame(height: 36)
        }
    }
}

// MARK: - Shared Telemetry Label Helpers

public func kvDegradedReasonLabel(_ reason: String, language: AppLanguagePreference) -> String {
    switch reason.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "prefix_eviction": return TownL10n.string("telemetry_context_kv_reason_prefix_eviction", language: language)
    case "hit_ratio_drop": return TownL10n.string("telemetry_context_kv_reason_hit_ratio_drop", language: language)
    case "consecutive_low_hit": return TownL10n.string("telemetry_context_kv_reason_consecutive_low_hit", language: language)
    case "deferred_tools_loaded": return TownL10n.string("telemetry_context_kv_reason_deferred_tools_loaded", language: language)
    default: return reason.replacingOccurrences(of: "_", with: " ")
    }
}

public func memorySegmentLabel(_ id: String, language: AppLanguagePreference) -> String {
    switch id {
    case "pinned": return TownL10n.string("telemetry_memory_seg_pinned", language: language)
    case "weights": return TownL10n.string("telemetry_memory_seg_weights", language: language)
    case "kv": return TownL10n.string("telemetry_memory_seg_kv", language: language)
    case "compute": return TownL10n.string("telemetry_memory_seg_compute", language: language)
    case "multimodal": return TownL10n.string("telemetry_memory_seg_multimodal", language: language)
    case "voice": return TownL10n.string("telemetry_memory_seg_voice", language: language)
    case "wired": return TownL10n.string("telemetry_memory_seg_wired", language: language)
    case "apps": return TownL10n.string("telemetry_memory_seg_apps", language: language)
    case "compressed": return TownL10n.string("telemetry_memory_seg_compressed", language: language)
    default: return id
    }
}
