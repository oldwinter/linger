// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "LingerModules",
    defaultLocalization: "en",
    platforms: [
        .iOS(.v17),
    ],
    products: [
        .library(name: "LingerCoreBridge", targets: ["LingerCoreBridge"]),
        .library(name: "LingerDesignSystem", targets: ["LingerDesignSystem"]),
        .library(name: "LingerDomain", targets: ["LingerDomain"]),
        .library(name: "LingerFeatures", targets: ["LingerFeatures"]),
    ],
    dependencies: [
        .package(path: "../native/ios/LingerPocketHandoff"),
        .package(path: "../native/ios/LingerEdgeBridge"),
    ],
    targets: [
        .binaryTarget(
            name: "LingerCore",
            path: "Frameworks/LingerCore.xcframework"
        ),
        .target(
            name: "LingerCoreBridge",
            dependencies: [
                "LingerCore",
            ],
            path: "Packages/LingerCoreBridge/Sources/LingerCoreBridge",
            linkerSettings: [
                .linkedLibrary("resolv"),
                .linkedFramework("CoreFoundation"),
                .linkedFramework("Security"),
                .linkedFramework("SystemConfiguration"),
            ]
        ),
        .target(
            name: "LingerDesignSystem",
            dependencies: [],
            path: "Packages/LingerDesignSystem/Sources/LingerDesignSystem",
            resources: [
                .process("Resources"),
            ]
        ),
        .target(
            name: "LingerDomain",
            dependencies: [
                "LingerCoreBridge",
                "LingerDesignSystem",
            ],
            path: "Packages/LingerDomain/Sources/LingerDomain"
        ),
        .target(
            name: "LingerFeatures",
            dependencies: [
                "LingerCoreBridge",
                "LingerDesignSystem",
                "LingerDomain",
                .product(name: "LingerPocketHandoff", package: "LingerPocketHandoff"),
                .product(name: "LingerEdgeBridge", package: "LingerEdgeBridge"),
            ],
            path: "Packages/LingerFeatures/Sources/LingerFeatures"
        ),
    ]
)
