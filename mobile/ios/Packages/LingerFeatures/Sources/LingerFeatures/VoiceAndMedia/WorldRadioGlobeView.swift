import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Color tokens for the 3 Braun/Atlas World Radio globe palettes
/// (`Nocturne Brass`, `Dotscape Glass`, `Porcelain Ink`), 1:1 parity with Android `WorldRadioGlobeCanvas.kt`.
public struct WorldRadioThemePalette: Sendable {
    public let bayBackground: Color
    public let oceanFill: Color
    public let rimStroke: Color
    public let graticule: Color
    public let landmassStroke: Color
    public let nightShadow: Color
    public let beaconIdle: Color
    public let beaconFavorite: Color
    public let beaconActive: Color
    public let reticle: Color
    public let hudSurface: Color
    public let hudInk: Color
    public let hudMuted: Color

    public static func forTheme(_ theme: WorldRadioGlobeTheme) -> WorldRadioThemePalette {
        switch theme {
        case .nocturneBrass:
            return WorldRadioThemePalette(
                bayBackground: Color(sRGBHex: 0x0C1015),
                oceanFill: Color(sRGBHex: 0x121922),
                rimStroke: Color(sRGBHex: 0xC8A464, alpha: 0.55),
                graticule: Color(sRGBHex: 0xE6D3B0, alpha: 0.12),
                landmassStroke: Color(sRGBHex: 0xD2B47C, alpha: 0.56),
                nightShadow: Color(sRGBHex: 0x04070B, alpha: 0.42),
                beaconIdle: Color(sRGBHex: 0xE2CFA8, alpha: 0.50),
                beaconFavorite: Color(sRGBHex: 0xF5BD66),
                beaconActive: Color(sRGBHex: 0xFF7262),
                reticle: Color(sRGBHex: 0xC8A464, alpha: 0.75),
                hudSurface: Color(sRGBHex: 0x161D26, alpha: 0.86),
                hudInk: Color(sRGBHex: 0xF5EFE2),
                hudMuted: Color(sRGBHex: 0xB8B1A3)
            )
        case .dotscapeGlass:
            return WorldRadioThemePalette(
                bayBackground: Color(sRGBHex: 0x0E131A),
                oceanFill: Color(sRGBHex: 0x151E2B),
                rimStroke: Color(sRGBHex: 0x7BA9D8, alpha: 0.48),
                graticule: Color(sRGBHex: 0x86BAFF, alpha: 0.14),
                landmassStroke: Color(sRGBHex: 0x99C4F0, alpha: 0.52),
                nightShadow: Color(sRGBHex: 0x05080E, alpha: 0.44),
                beaconIdle: Color(sRGBHex: 0x86BAFF, alpha: 0.52),
                beaconFavorite: Color(sRGBHex: 0x5ED9AC),
                beaconActive: Color(sRGBHex: 0xFF7262),
                reticle: Color(sRGBHex: 0x86BAFF, alpha: 0.72),
                hudSurface: Color(sRGBHex: 0x16202E, alpha: 0.86),
                hudInk: Color(sRGBHex: 0xF0F5FA),
                hudMuted: Color(sRGBHex: 0x9DB0C4)
            )
        case .porcelainInk:
            return WorldRadioThemePalette(
                bayBackground: Color(sRGBHex: 0xF1EFEA),
                oceanFill: Color(sRGBHex: 0xFAF9F5),
                rimStroke: Color(sRGBHex: 0x1A1A16, alpha: 0.28),
                graticule: Color(sRGBHex: 0x1A1A16, alpha: 0.09),
                landmassStroke: Color(sRGBHex: 0x414038, alpha: 0.58),
                nightShadow: Color(sRGBHex: 0x1A1A16, alpha: 0.14),
                beaconIdle: Color(sRGBHex: 0x414038, alpha: 0.45),
                beaconFavorite: Color(sRGBHex: 0xC77B00),
                beaconActive: Color(sRGBHex: 0xD94C3D),
                reticle: Color(sRGBHex: 0x1A1A16, alpha: 0.52),
                hudSurface: Color(sRGBHex: 0xFFFFFF, alpha: 0.90),
                hudInk: Color(sRGBHex: 0x1A1A16),
                hudMuted: Color(sRGBHex: 0x66655B)
            )
        }
    }
}

/// Interactive 3D orthographic shortwave globe drawn with SwiftUI `Canvas`, real-time solar
/// day/night terminator shading, vector coastlines, station beacons, drag-to-spin, and tap-to-tune.
public struct WorldRadioGlobeView: View {
    public let theme: WorldRadioGlobeTheme
    public let stations: [WorldRadioStationDTO]
    public let currentStation: WorldRadioStationDTO?
    public let favoriteUuids: Set<String>
    public let isPlaying: Bool
    public let onSelectStation: (WorldRadioStationDTO) -> Void
    public let onDragTuneCoordinates: (Double, Double) -> Void

    @State private var centerLat: Double = 24.0
    @State private var centerLon: Double = 116.0
    @State private var dragStartLat: Double?
    @State private var dragStartLon: Double?

    public init(
        theme: WorldRadioGlobeTheme,
        stations: [WorldRadioStationDTO],
        currentStation: WorldRadioStationDTO?,
        favoriteUuids: Set<String>,
        isPlaying: Bool,
        onSelectStation: @escaping (WorldRadioStationDTO) -> Void,
        onDragTuneCoordinates: @escaping (Double, Double) -> Void
    ) {
        self.theme = theme
        self.stations = stations
        self.currentStation = currentStation
        self.favoriteUuids = favoriteUuids
        self.isPlaying = isPlaying
        self.onSelectStation = onSelectStation
        self.onDragTuneCoordinates = onDragTuneCoordinates
    }

    public var body: some View {
        let palette = WorldRadioThemePalette.forTheme(theme)

        GeometryReader { geo in
            let size = geo.size
            let radius = min(size.width, size.height) * 0.44
            let cx = size.width / 2
            let cy = size.height / 2

            Canvas { ctx, canvasSize in
                let r = min(canvasSize.width, canvasSize.height) * 0.44
                let center = CGPoint(x: canvasSize.width / 2, y: canvasSize.height / 2)
                let globeRect = CGRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2)
                let spherePath = Path(ellipseIn: globeRect)

                // Ocean fill
                ctx.fill(spherePath, with: .color(palette.oceanFill))

                // Clip interior drawings to sphere
                ctx.drawLayer { layer in
                    layer.clip(to: spherePath)

                    // 30-degree latitude/longitude graticule
                    drawGraticule(in: &layer, center: center, radius: r, palette: palette)

                    // Vector continents
                    drawCoastlines(in: &layer, center: center, radius: r, palette: palette)

                    // Real-time solar terminator night shading (sampled dots along dark hemisphere)
                    drawSolarNightShading(in: &layer, center: center, radius: r, palette: palette)

                    // Station beacons
                    drawBeacons(in: &layer, center: center, radius: r, palette: palette)
                }

                // Crisp rim hairline
                ctx.stroke(spherePath, with: .color(palette.rimStroke), lineWidth: 1.25)

                // Magnetic 44 pt center reticle
                let reticleRect = CGRect(x: center.x - 22, y: center.y - 22, width: 44, height: 44)
                ctx.stroke(Path(ellipseIn: reticleRect), with: .color(palette.reticle), lineWidth: 1)
                var crosshair = Path()
                crosshair.move(to: CGPoint(x: center.x - 6, y: center.y))
                crosshair.addLine(to: CGPoint(x: center.x + 6, y: center.y))
                crosshair.move(to: CGPoint(x: center.x, y: center.y - 6))
                crosshair.addLine(to: CGPoint(x: center.x, y: center.y + 6))
                ctx.stroke(crosshair, with: .color(palette.reticle.opacity(0.65)), lineWidth: 0.9)
            }
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 4)
                    .onChanged { value in
                        if dragStartLat == nil {
                            dragStartLat = centerLat
                            dragStartLon = centerLon
                        }
                        let startLat = dragStartLat ?? centerLat
                        let startLon = dragStartLon ?? centerLon
                        let degPerPt = 110.0 / max(100.0, Double(radius))
                        centerLon = WorldRadioAstronomy.wrapLongitude(startLon - Double(value.translation.width) * degPerPt)
                        centerLat = WorldRadioAstronomy.clampGlobeLat(startLat + Double(value.translation.height) * degPerPt)
                    }
                    .onEnded { _ in
                        dragStartLat = nil
                        dragStartLon = nil
                        onDragTuneCoordinates(centerLat, centerLon)
                    }
            )
            .simultaneousGesture(
                SpatialTapGesture()
                    .onEnded { value in
                        if let tapped = hitTestStation(
                            tapPoint: value.location,
                            cx: cx,
                            cy: cy,
                            radius: radius
                        ) {
                            withAnimation(.easeOut(duration: 0.35)) {
                                centerLat = tapped.lat
                                centerLon = tapped.lon
                            }
                            onSelectStation(tapped)
                        }
                    }
            )
        }
        .onAppear {
            if let st = currentStation {
                centerLat = st.lat
                centerLon = st.lon
            }
        }
        .onChange(of: currentStation?.stationUuid) { _, _ in
            if let st = currentStation {
                withAnimation(.easeInOut(duration: 0.38)) {
                    centerLat = st.lat
                    centerLon = st.lon
                }
            }
        }
    }

    private func drawGraticule(
        in ctx: inout GraphicsContext,
        center: CGPoint,
        radius: CGFloat,
        palette: WorldRadioThemePalette
    ) {
        var path = Path()
        for lat in stride(from: -60.0, through: 60.0, by: 30.0) {
            var started = false
            for lon in stride(from: -180.0, through: 180.0, by: 10.0) {
                let pt = WorldRadioAstronomy.projectOrthographic(
                    latDeg: lat,
                    lonDeg: lon,
                    centerLatDeg: centerLat,
                    centerLonDeg: centerLon
                )
                if pt.visible {
                    let p = CGPoint(x: center.x + CGFloat(pt.x) * radius, y: center.y + CGFloat(pt.y) * radius)
                    if started { path.addLine(to: p) } else { path.move(to: p); started = true }
                } else {
                    started = false
                }
            }
        }
        for lon in stride(from: -180.0, to: 180.0, by: 30.0) {
            var started = false
            for lat in stride(from: -80.0, through: 80.0, by: 10.0) {
                let pt = WorldRadioAstronomy.projectOrthographic(
                    latDeg: lat,
                    lonDeg: lon,
                    centerLatDeg: centerLat,
                    centerLonDeg: centerLon
                )
                if pt.visible {
                    let p = CGPoint(x: center.x + CGFloat(pt.x) * radius, y: center.y + CGFloat(pt.y) * radius)
                    if started { path.addLine(to: p) } else { path.move(to: p); started = true }
                } else {
                    started = false
                }
            }
        }
        ctx.stroke(path, with: .color(palette.graticule), lineWidth: 0.7)
    }

    private func drawCoastlines(
        in ctx: inout GraphicsContext,
        center: CGPoint,
        radius: CGFloat,
        palette: WorldRadioThemePalette
    ) {
        var path = Path()
        for poly in WorldRadioAstronomy.worldCoastlines {
            var started = false
            for (lat, lon) in poly {
                let pt = WorldRadioAstronomy.projectOrthographic(
                    latDeg: lat,
                    lonDeg: lon,
                    centerLatDeg: centerLat,
                    centerLonDeg: centerLon
                )
                if pt.visible {
                    let p = CGPoint(x: center.x + CGFloat(pt.x) * radius, y: center.y + CGFloat(pt.y) * radius)
                    if started { path.addLine(to: p) } else { path.move(to: p); started = true }
                } else {
                    started = false
                }
            }
        }
        ctx.stroke(path, with: .color(palette.landmassStroke), style: StrokeStyle(lineWidth: 1.15, lineCap: .round, lineJoin: .round))
    }

    private func drawSolarNightShading(
        in ctx: inout GraphicsContext,
        center: CGPoint,
        radius: CGFloat,
        palette: WorldRadioThemePalette
    ) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let subsolar = WorldRadioAstronomy.subsolarPoint(epochMillis: nowMs)
        let step = 12.0
        for lat in stride(from: -78.0, through: 78.0, by: step) {
            for lon in stride(from: -180.0, to: 180.0, by: step) {
                let proj = WorldRadioAstronomy.projectOrthographic(
                    latDeg: lat,
                    lonDeg: lon,
                    centerLatDeg: centerLat,
                    centerLonDeg: centerLon
                )
                guard proj.visible else { continue }
                let cosElev = WorldRadioAstronomy.solarElevationCos(latDeg: lat, lonDeg: lon, sun: subsolar)
                if cosElev < 0 {
                    let alphaFactor = min(1.0, abs(cosElev) * 2.0)
                    let dotR = max(2.2, Double(radius) * 0.042 * Double(proj.z))
                    let px = center.x + CGFloat(proj.x) * radius
                    let py = center.y + CGFloat(proj.y) * radius
                    let rect = CGRect(
                        x: px - dotR,
                        y: py - dotR,
                        width: dotR * 2,
                        height: dotR * 2
                    )
                    ctx.fill(Path(ellipseIn: rect), with: .color(palette.nightShadow.opacity(alphaFactor)))
                }
            }
        }
    }

    private func drawBeacons(
        in ctx: inout GraphicsContext,
        center: CGPoint,
        radius: CGFloat,
        palette: WorldRadioThemePalette
    ) {
        let activeId = currentStation?.stationUuid
        for station in stations {
            let proj = WorldRadioAstronomy.projectOrthographic(
                latDeg: station.lat,
                lonDeg: station.lon,
                centerLatDeg: centerLat,
                centerLonDeg: centerLon
            )
            guard proj.visible else { continue }
            let isActive = station.stationUuid == activeId
            let isFav = favoriteUuids.contains(station.stationUuid)
            let px = center.x + CGFloat(proj.x) * radius
            let py = center.y + CGFloat(proj.y) * radius

            if isActive {
                let haloR: CGFloat = isPlaying ? 12 : 9
                ctx.fill(
                    Path(ellipseIn: CGRect(x: px - haloR, y: py - haloR, width: haloR * 2, height: haloR * 2)),
                    with: .color(palette.beaconActive.opacity(0.26))
                )
                let coreR: CGFloat = 4.6
                ctx.fill(
                    Path(ellipseIn: CGRect(x: px - coreR, y: py - coreR, width: coreR * 2, height: coreR * 2)),
                    with: .color(palette.beaconActive)
                )
            } else {
                let r: CGFloat = isFav ? 3.2 : 2.2
                ctx.fill(
                    Path(ellipseIn: CGRect(x: px - r, y: py - r, width: r * 2, height: r * 2)),
                    with: .color(isFav ? palette.beaconFavorite : palette.beaconIdle)
                )
            }
        }
    }

    private func hitTestStation(
        tapPoint: CGPoint,
        cx: CGFloat,
        cy: CGFloat,
        radius: CGFloat
    ) -> WorldRadioStationDTO? {
        var best: WorldRadioStationDTO?
        var bestDist: CGFloat = 28
        for station in stations {
            let proj = WorldRadioAstronomy.projectOrthographic(
                latDeg: station.lat,
                lonDeg: station.lon,
                centerLatDeg: centerLat,
                centerLonDeg: centerLon
            )
            guard proj.visible else { continue }
            let dx = (cx + CGFloat(proj.x) * radius) - tapPoint.x
            let dy = (cy + CGFloat(proj.y) * radius) - tapPoint.y
            let dist = hypot(dx, dy)
            if dist < bestDist {
                bestDist = dist
                best = station
            }
        }
        return best
    }
}
