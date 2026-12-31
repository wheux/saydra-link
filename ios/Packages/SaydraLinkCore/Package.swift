// swift-tools-version: 5.9
// Saydra Link iPadOS 核心协议、安全校验与口语草稿纠错库（支持 macOS / iPadOS 双端自动化单测）

import PackageDescription

let package = Package(
    name: "SaydraLinkCore",
    platforms: [
        .iOS(.v17),
        .macOS(.v13)
    ],
    products: [
        .library(
            name: "SaydraLinkCore",
            targets: ["SaydraLinkCore"]
        )
    ],
    targets: [
        .target(
            name: "SaydraLinkCore",
            resources: [
                .process("Resources")
            ]
        ),
        .testTarget(
            name: "SaydraLinkCoreTests",
            dependencies: ["SaydraLinkCore"]
        )
    ]
)
