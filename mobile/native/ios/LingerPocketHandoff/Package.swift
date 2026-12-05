// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "LingerPocketHandoff",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "LingerPocketHandoff",
            targets: ["LingerPocketHandoff"]
        ),
    ],
    targets: [
        .target(
            name: "LingerPocketHandoff",
            path: "Sources/LingerPocketHandoff"
        ),
        .testTarget(
            name: "LingerPocketHandoffTests",
            dependencies: ["LingerPocketHandoff"],
            path: "Tests/LingerPocketHandoffTests"
        ),
    ]
)
