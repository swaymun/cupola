// swift-tools-version: 6.0
import PackageDescription
let package = Package(
    name: "WonderPairing",
    platforms: [.macOS(.v14), .iOS("26.0")],
    products: [
        .library(name: "WonderPairing", targets: ["WonderPairing"]),
        .library(name: "WonderComputerView", targets: ["WonderComputerView"]),
    ],
    dependencies: [
        .package(url: "https://github.com/stasel/WebRTC.git", exact: "153.0.0"),
    ],
    targets: [
        .target(name: "WonderPairing", resources: [.copy("Resources/Highlight")]),
        // The scripted T3 pipe, server and fixture recipes. Not a product: the
        // app compiles these sources itself into Diagnostics builds only, so
        // Release links none of it (unused package code survives dead-stripping).
        .target(name: "WonderT3Fixtures", dependencies: ["WonderPairing"]),
        // The app compiles these sources itself instead of linking this
        // target; the target exists for the tests.
        .target(name: "WonderVoice", dependencies: ["WonderPairing"]),
        .target(
            name: "WonderComputerView",
            dependencies: [
                "WonderPairing",
                .product(name: "WebRTC", package: "WebRTC"),
            ]
        ),
        .testTarget(name: "WonderPairingTests", dependencies: ["WonderPairing", "WonderT3Fixtures"]),
        .testTarget(name: "WonderVoiceTests", dependencies: ["WonderVoice", "WonderPairing"]),
        .testTarget(
            name: "WonderComputerViewTests",
            dependencies: [
                "WonderComputerView",
                .product(name: "WebRTC", package: "WebRTC"),
            ]
        ),
    ]
)
