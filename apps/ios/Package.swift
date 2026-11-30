// swift-tools-version: 6.0
import PackageDescription

// Deliberately independent of the app, transport packages and simulator runner.
let package = Package(
    name: "WonderPresentation",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "WonderPresentation", path: "Presentation"),
        .testTarget(name: "WonderPresentationSnapshots", dependencies: ["WonderPresentation"],
                    path: "SnapshotTests", exclude: ["Fixtures"], resources: [.copy("References")]),
    ]
)
