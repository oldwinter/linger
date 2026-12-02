// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "LingerEdgeBridge",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "LingerEdgeBridge",
            targets: ["LingerEdgeBridge"]
        ),
    ],
    targets: [
        .target(
            name: "LingerEdgeBridge",
            path: "Sources/LingerEdgeBridge"
        ),
        .testTarget(
            name: "LingerEdgeBridgeTests",
            dependencies: ["LingerEdgeBridge"],
            path: "Tests/LingerEdgeBridgeTests"
        ),
    ]
)
