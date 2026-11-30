import AppKit
import ImageIO
import SwiftUI
import UniformTypeIdentifiers
import XCTest
@testable import WonderPresentation

/// Independent pixel oracle: tolerate small rasterization noise, never moved geometry.
private struct Pixels {
    let width: Int
    let height: Int
    var rgba: [UInt8]

    init(_ image: CGImage) throws {
        width = image.width; height = image.height
        rgba = .init(repeating: 0, count: width * height * 4)
        let rendered = rgba.withUnsafeMutableBytes { bytes -> Bool in
            guard let context = CGContext(data: bytes.baseAddress, width: width, height: height,
                bitsPerComponent: 8, bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard rendered else { throw SnapshotError.bitmap }
    }

    // A pixel differs only if any channel moves by > 8/255. At most 0.1% may differ.
    func difference(from expected: Pixels) -> (fraction: Double, heatmap: [UInt8])? {
        guard width == expected.width, height == expected.height else { return nil }
        var changed = 0
        var heatmap = [UInt8](repeating: 235, count: rgba.count)
        for offset in stride(from: 0, to: rgba.count, by: 4) {
            let differs = abs(Int(rgba[offset]) - Int(expected.rgba[offset])) > 8
                || abs(Int(rgba[offset + 1]) - Int(expected.rgba[offset + 1])) > 8
                || abs(Int(rgba[offset + 2]) - Int(expected.rgba[offset + 2])) > 8
                || abs(Int(rgba[offset + 3]) - Int(expected.rgba[offset + 3])) > 8
            if differs {
                changed += 1
                heatmap[offset] = 255; heatmap[offset + 1] = 0; heatmap[offset + 2] = 80
            }
            heatmap[offset + 3] = 255
        }
        return (Double(changed) / Double(width * height), heatmap)
    }
}

private enum SnapshotError: Error { case bitmap, image }

private struct Variant {
    let name: String
    let scheme: ColorScheme
    let typeSize: DynamicTypeSize
    let fonts: PreparedChatFonts

    // macOS ignores Dynamic Type for semantic fonts. Supply explicit iOS-sized
    // metrics as prepared inputs, while exercising the actual accessibility layout branch.
    static let all: [Variant] = [ColorScheme.light, .dark].flatMap { scheme in
        [false, true].map { large in
            Variant(name: "\(scheme == .dark ? "dark" : "light")-\(large ? "accessibility3" : "large")",
                scheme: scheme, typeSize: large ? .accessibility3 : .large,
                fonts: PreparedChatFonts(body: .system(size: large ? 40 : 17),
                    caption: .system(size: large ? 29 : 12), subheadline: .system(size: large ? 38 : 15),
                    permissionHeading: .system(size: large ? 38 : 15, weight: .semibold),
                    emptyHeading: .system(size: large ? 48 : 22, weight: .bold)))
        }
    }
}

/// Synthetic, prepared content; no ConnectionModel, global preferences, tasks or network.
@MainActor private struct Fixtures {
    let fonts: PreparedChatFonts
    let dark: Bool
    var surface: Color { dark ? Color(white: 0.14) : Color(white: 0.94) }
    var userSurface: Color { dark ? Color(white: 0.28) : Color(white: 0.82) }

    var chats: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Chats").font(fonts.emptyHeading)
            Text("Studio · My Mac").font(fonts.caption).foregroundStyle(.secondary)
            PreparedChatRow(title: "Review the onboarding flow", project: "Wonder", location: "main",
                            locationTint: .blue, isComputerSession: false, leading: 4) {
            } provider: {
                Image(systemName: "sparkle").font(.caption).accessibilityLabel("Claude")
            } status: { Circle().fill(Color.primary).frame(width: 9, height: 9).padding(.leading, 8) }
            PreparedChatRow(title: "A longer chat title that must leave room for its status",
                            project: "Website", location: "agent/onboarding-copy",
                            locationTint: .blue, activity: "Reading files", isComputerSession: true, leading: 4) {
            } provider: {
                Image(systemName: "curlybraces").font(.caption).accessibilityLabel("Codex")
            } status: { Circle().fill(Color.blue).frame(width: 9, height: 9).padding(.leading, 8) }
            // Too long to follow the branch: left out at standard sizes, own line at accessibility sizes.
            PreparedChatRow(title: "Fix the release build", project: "Website", location: "agent/release-signing",
                            locationTint: .blue, activity: "Waiting for a permission on your Mac",
                            isComputerSession: false, leading: 4) {
            } provider: {
                Image(systemName: "curlybraces").font(.caption).accessibilityLabel("Codex")
            } status: { Circle().fill(Color.blue).frame(width: 9, height: 9).padding(.leading, 8) }
            PreparedChatRow(title: "Outside Git", isComputerSession: false, leading: 4) {
            } provider: {
                Image(systemName: "sparkle").font(.caption).accessibilityLabel("Claude")
            } status: { EmptyView() }
            Spacer(minLength: 0)
        }.padding(16)
    }

    var messages: some View {
        VStack(spacing: 12) {
            bubble("Please check the spacing.", isUser: true)
            bubble("The preview is ready for your review.", isUser: false)
            bubble("Keep the composer visible.", isUser: true)
            // Long enough to wrap: the bubbles' widths are part of the contract.
            bubble("A longer request wraps across most of the row.", isUser: true)
            bubble("A longer reply also wraps, using nearly the whole row.", isUser: false)
        }
    }

    private func bubble(_ text: String, isUser: Bool) -> some View {
        PreparedMessageLayout(isUser: isUser) {
            Text(text).font(fonts.body)
                .modifier(PreparedBubbleSurface(foreground: .primary, background: isUser ? userSurface : surface))
                .accessibilityLabel((isUser ? "You: " : "Claude: ") + text)
        } receipt: { EmptyView() }
    }

    var timeline: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Wonder · Claude").font(fonts.subheadline).fontWeight(.semibold)
            messages
            Spacer(minLength: 0)
        }.padding(16)
    }

    var composer: some View {
        PreparedConversationLayout {
            Text("Conversation").font(fonts.subheadline).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).padding(16)
        } bottom: {
            PreparedComposerSurface(background: surface) {
                VStack(alignment: .leading, spacing: 0) {
                    // UIKit editor and control actions remain integration-owned;
                    // this fixture protects the shipped container and bottom placement.
                    Text("A draft ready to send").font(fonts.body)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(8)
                    PreparedComposerControls {
                        Image(systemName: "plus").font(.system(size: 22)).frame(width: 44, height: 44)
                        Image(systemName: "mic").font(.system(size: 22)).frame(width: 44, height: 44)
                        Spacer(minLength: 0)
                        PreparedSendSymbol(preparing: false, progressTint: dark ? .black : .white)
                            .foregroundStyle(dark ? Color.black : .white)
                            .background(Color.primary, in: Circle())
                    }
                }
            }.modifier(PreparedComposerDock())
        }
    }

    var approval: some View {
        VStack(alignment: .leading, spacing: 12) {
            PreparedPermissionDetails(reason: "Allow the agent to run the local checks?",
                command: "swift test", path: "/Projects/Website",
                permissionDetails: ["This runs a command on your Mac."])
            // As AttentionRow lays them out: one-tap choices without radios, then
            // Stop apart as a red button with its explanation under it.
            VStack(alignment: .leading, spacing: 8) {
                PreparedChoiceLabel(title: "Allow once", detail: "Only for this request",
                                    accent: .blue, background: surface)
                PreparedChoiceLabel(title: "Decline", accent: .blue, background: surface)
            }
            VStack(alignment: .leading, spacing: 4) {
                PreparedStopLabel(title: "Stop this turn")
                Text("Decline the request and stop the current response.").font(fonts.caption).foregroundStyle(.secondary)
            }.padding(.top, 8)
            Spacer(minLength: 0)
        }.padding(.vertical, 8).padding(.horizontal, 16)
    }

    var question: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Which day works best?").font(fonts.permissionHeading)
            PreparedChoiceLabel(title: "Saturday", detail: "Keep Sunday free.", selected: false,
                                accent: .blue, background: surface)
            PreparedChoiceLabel(title: "Sunday", selected: true, accent: .blue, background: surface)
            Spacer(minLength: 0)
        }.padding(.vertical, 8).padding(.horizontal, 16)
    }
}

final class PresentationSnapshotTests: XCTestCase {
    // Contract: provider slot, project preview and status remain legible; long titles wrap at AX sizes.
    @MainActor func testChatsPreserveIdentityPreviewAndStatusGap() throws {
        try snapshots("chats", height: 960) { $0.chats }
    }

    // Contract: sent messages align right; agent replies align left with distinct bubble surfaces;
    // a long message of either kind uses most of the row's width.
    @MainActor func testTimelineKeepsUserRightAgentLeftAndSpeakerSurfaces() throws {
        try snapshots("timeline", height: 920) { $0.timeline }
    }

    // Contract: the composer remains at the bottom, within margins, without clipping its draft or controls.
    @MainActor func testComposerStaysAtBottomWithReadableDraftAndControls() throws {
        try snapshots("composer", height: 600) { $0.composer }
    }

    // Contract: permission wording, command context and distinct allow/decline choices remain readable.
    @MainActor func testApprovalUsesUserLanguageAndReadableChoices() throws {
        try snapshots("approval", height: 1000) { $0.approval }
    }

    // Contract: a question's options and their radios read at full contrast, never as disabled.
    @MainActor func testQuestionOptionsReadAsAvailable() throws {
        try snapshots("question", height: 700) { $0.question }
    }

    @MainActor private func snapshots<Content: View>(_ name: String, height: CGFloat,
        @ViewBuilder content: (Fixtures) -> Content, file: StaticString = #filePath, line: UInt = #line) throws {
        let env = ProcessInfo.processInfo.environment
        let references = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("References")
        let repository = references.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let evidence = env["WONDER_SNAPSHOT_OUTPUT"].map { URL(fileURLWithPath: $0) }
            ?? repository.appendingPathComponent(".local/evidence/swiftui-snapshots/direct-\(ProcessInfo.processInfo.processIdentifier)")
        try FileManager.default.createDirectory(at: evidence, withIntermediateDirectories: true)
        for variant in Variant.all {
            let key = "\(name)-\(variant.name)"
            let page = variant.scheme == .dark ? Color(white: 0.035) : Color.white
            let view = content(Fixtures(fonts: variant.fonts, dark: variant.scheme == .dark))
                .font(variant.fonts.body)
                .frame(width: 390, height: height).background(page)
                .environment(\.colorScheme, variant.scheme)
                .environment(\.dynamicTypeSize, variant.typeSize)
                .environment(\.preparedChatFonts, variant.fonts)
                .environment(\.locale, Locale(identifier: "en_US_POSIX"))
                .environment(\.calendar, Calendar(identifier: .gregorian))
                .environment(\.timeZone, TimeZone(secondsFromGMT: 0)!)
                .transaction { $0.animation = nil }
            let renderer = ImageRenderer(content: view)
            renderer.scale = 1
            let actual = try XCTUnwrap(renderer.cgImage, "ImageRenderer must produce pixels", file: file, line: line)
            let actualURL = evidence.appendingPathComponent(key + "-actual.png")
            try write(actual, to: actualURL)
            let referenceURL = references.appendingPathComponent(key + ".png")
            if env["WONDER_SNAPSHOT_RECORD"] == "1" {
                try write(actual, to: referenceURL)
                print("SNAPSHOT recorded \(key) \(actual.width)x\(actual.height)")
                continue
            }
            guard let source = CGImageSourceCreateWithURL(referenceURL as CFURL, nil),
                  let expected = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
                XCTFail("Missing reference \(key); review and run apps/ios/snapshot-tests --record", file: file, line: line)
                continue
            }
            try write(expected, to: evidence.appendingPathComponent(key + "-reference.png"))
            let pixels = try Pixels(actual)
            guard let difference = pixels.difference(from: try Pixels(expected)) else {
                XCTFail("\(key): dimensions changed (\(actual.width)x\(actual.height) vs \(expected.width)x\(expected.height))", file: file, line: line)
                continue
            }
            if difference.fraction > 0.001 {
                let data = Data(difference.heatmap)
                let provider = try XCTUnwrap(CGDataProvider(data: data as CFData))
                let heatmap = try XCTUnwrap(CGImage(width: pixels.width, height: pixels.height,
                    bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: pixels.width * 4,
                    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: .init(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                    provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
                try write(heatmap, to: evidence.appendingPathComponent(key + "-diff.png"))
            }
            print("SNAPSHOT compared \(key) changed=\(difference.fraction)")
            XCTAssertLessThanOrEqual(difference.fraction, 0.001,
                "\(key): >0.1% pixels differ by >8/255; inspect actual/reference/diff in \(evidence.path)", file: file, line: line)
        }
    }

    private func write(_ image: CGImage, to url: URL) throws {
        guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)
        else { throw SnapshotError.image }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else { throw SnapshotError.image }
    }

    func testPixelOracleToleratesRasterNoiseButRejectsMovedContent() throws {
        let provider = CGDataProvider(data: Data(repeating: 100, count: 100 * 100 * 4) as CFData)!
        let image = CGImage(width: 100, height: 100, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 400,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: .init(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
        let reference = try Pixels(image)
        var noise = reference
        noise.rgba = noise.rgba.map { $0 + 8 }
        XCTAssertEqual(noise.difference(from: reference)?.fraction, 0)
        var moved = reference
        for offset in stride(from: 0, to: 400, by: 4) { moved.rgba[offset] = 255 }
        XCTAssertGreaterThan(try XCTUnwrap(moved.difference(from: reference)?.fraction), 0.001)
    }
}
