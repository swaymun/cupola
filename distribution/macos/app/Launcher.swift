// Cupola.app's main executable (Contents/MacOS/cupola). It runs the bundled Node on the bundled CLI
// (Contents/Resources/node/bin/node Contents/Resources/host/cli.mjs) as its child, so every process of
// the host descends from the app and macOS attributes Screen Recording and the other grants to Cupola,
// as the Rust app's single binary did (crates/wonderd/src/headless/macos.rs).
//
//   cupola <command> …                   the CLI, in this terminal (also through a PATH symlink)
//   cupola __macos-serve <environment>   from the LaunchAgent or `cupola start` through LaunchServices:
//                                        apply the launch environment, write to the host log, run the host
//   cupola-ask-allow <device>            (Contents/Helpers link) the "Allow … to connect?" alert; exit 0 when allowed
//   cupola-computer-helper <args>        (Contents/Helpers link, or `cupola __computer-helper <args>`) the host's
//                                        computer view helper: runs Helpers/WonderComputerUse as this
//                                        process's child with inherited stdio, so the helper's caller check
//                                        (HelperCaller: parent is Contents/MacOS/cupola, whose parent is the
//                                        app's bundled Node, both signed as the helper is) holds under Node
//   (opened from Finder)                 set up and start the host; an alert says what went wrong
//   (opened for cupola://start)          Cupola for Chrome's Start Cupola: start the host as at login
//
// Built by scripts/package-t3-mac.sh with `swiftc -O`; nothing else links it.
import AppKit
import Darwin
import Foundation

let serve = "__macos-serve"
let askAllow = "__macos-ask-allow"
let firstRun = "__macos-open"
let computerHelper = "__computer-helper"

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("cupola: \(message)\n".utf8))
    exit(1)
}

/// The app bundle's Contents folder, from this executable's real path (a PATH symlink resolves here).
func contents() -> URL {
    guard let path = Bundle.main.executablePath else { fail("cannot find this program's path") }
    let real = URL(fileURLWithPath: path).resolvingSymlinksInPath()
    return real.deletingLastPathComponent().deletingLastPathComponent()
}

/// macos.rs private_environment: the launch environment is this user's own file, private, small and a
/// JSON object of strings. Anything else is refused before a single variable is applied.
func applyLaunchEnvironment(_ path: String) {
    var info = stat()
    guard lstat(path, &info) == 0 else { fail("cannot read the host launch configuration \(path)") }
    guard (info.st_mode & S_IFMT) == S_IFREG, info.st_uid == getuid(), info.st_mode & 0o077 == 0, info.st_size <= 64 * 1024 else {
        fail("unsafe host launch configuration")
    }
    guard let data = FileManager.default.contents(atPath: path),
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { fail("invalid host launch configuration") }
    var values: [(String, String)] = []
    for (key, value) in object {
        guard let text = value as? String, !key.isEmpty, !key.contains("="), !text.contains("\0") else {
            fail("invalid host launch environment")
        }
        values.append((key, text))
    }
    for (key, value) in values { setenv(key, value, 1) }
}

/// The data folder the launch environment names: `CUPOLA_DATA_DIR`, else the older `WONDER_DATA_DIR`
/// (clients/t3/cupola/cli/src/paths.ts `chosenDataDir`); an empty value counts as unset.
func chosenDataDir() -> String? {
    let environment = ProcessInfo.processInfo.environment
    for key in ["CUPOLA_DATA_DIR", "WONDER_DATA_DIR"] {
        if let value = environment[key], !value.isEmpty { return value }
    }
    return nil
}

/// LaunchServices gives the app no terminal: output goes to the host log (`<data>/logs/wonder.log`).
func writeToHostLog() {
    let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
    let data = chosenDataDir() ?? "\(home)/.cupola"
    let logs = "\(data)/logs"
    mkdir(data, 0o700)
    mkdir(logs, 0o700)
    let log = open("\(logs)/wonder.log", O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard log >= 0 else { fail("cannot open the host log in \(logs)") }
    let null = open("/dev/null", O_RDONLY)
    if null >= 0 { dup2(null, STDIN_FILENO) }
    dup2(log, STDOUT_FILENO)
    dup2(log, STDERR_FILENO)
}

/// The Rust app's host lock (crates/wonderd/src/headless/os_unix.rs `supervisor_lock`): an exclusive
/// `flock` on `<data>/headless/supervisor.lock`, held for as long as the host runs. Cupola 1.0.x reads a
/// host as running only while this lock is held, and its `cupola update` accepts the new app only once it
/// sees the lock held by a process running this very program (`wait_updated_host`); without it that
/// update would undo itself after a minute. The launch environment names the data folder. A lock that
/// another host still holds is waited for briefly (a host that just stopped), then left to the CLI, which
/// says the host already runs. The descriptor stays open until this process exits.
func holdHostLock() {
    guard let data = chosenDataDir() else { return }
    let lock = open("\(data)/headless/supervisor.lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard lock >= 0 else { return }
    for _ in 0..<40 {
        if flock(lock, LOCK_EX | LOCK_NB) == 0 { return }
        usleep(50_000)
    }
    close(lock)
}

/// Runs Node on the CLI as this process's child, forwards the signals that stop it and exits as it did.
/// With `capture`, the child's output is collected instead and returned with its status.
@discardableResult
func runCli(_ arguments: [String], capture: Bool = false) -> (Int32, String) {
    let base = contents()
    let node = base.appendingPathComponent("Resources/node/bin/node").path
    let cli = base.appendingPathComponent("Resources/host/cli.mjs").path
    guard FileManager.default.isExecutableFile(atPath: node), FileManager.default.fileExists(atPath: cli) else {
        fail("this copy of Cupola is incomplete; install it again")
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: node)
    process.arguments = [cli] + arguments
    let pipe = Pipe()
    if capture {
        process.standardOutput = pipe
        process.standardError = pipe
    }
    var sources: [DispatchSourceSignal] = []
    for number in [SIGINT, SIGTERM, SIGHUP] {
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
        source.setEventHandler { if process.isRunning { kill(process.processIdentifier, number) } }
        source.resume()
        sources.append(source)
    }
    do { try process.run() } catch { fail("cannot start Node: \(error.localizedDescription)") }
    var output = Data()
    if capture { output = pipe.fileHandleForReading.readDataToEndOfFile() }
    while process.isRunning { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1)) }
    let status = process.terminationReason == .uncaughtSignal ? 128 + process.terminationStatus : process.terminationStatus
    return (status, String(decoding: output, as: UTF8.self))
}

func alert(_ message: String, _ detail: String, buttons: [String]) -> NSApplication.ModalResponse {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    // Without a run loop of its own, the app finishes launching here, so the alert gets a window.
    app.finishLaunching()
    // Run through the Helpers link, the main bundle may not be the app's: name the icon directly.
    let icon = NSImage(contentsOf: contents().appendingPathComponent("Resources/Cupola.icns"))
    if let icon { app.applicationIconImage = icon }
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    if let icon { alert.icon = icon }
    alert.messageText = message
    alert.informativeText = detail
    for title in buttons { alert.addButton(withTitle: title) }
    alert.window.level = .floating
    #if CUPOLA_RENDER_ALERT
    // Acceptance builds only (distribution/macos/app/accept-allow.ts): draw the alert's own window into a
    // PNG and answer it (Allow, or Don't Allow with CUPOLA_RENDER_ALERT_ANSWER=deny), because the check cannot
    // click it. Release builds lack this.
    if let target = ProcessInfo.processInfo.environment["CUPOLA_RENDER_ALERT_PNG"] {
        alert.window.appearance = NSAppearance(named: .aqua)
        alert.layout()
        let window = alert.window
        window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
        window.orderFrontRegardless()
        window.displayIfNeeded()
        if let view = window.contentView, let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
            // The alert's backdrop is a visual effect the cache leaves clear: draw the window's colour first.
            let canvas = NSImage(size: view.bounds.size)
            view.cacheDisplay(in: view.bounds, to: image)
            canvas.lockFocus()
            NSColor.windowBackgroundColor.setFill()
            view.bounds.fill()
            image.draw(in: view.bounds)
            canvas.unlockFocus()
            if let tiff = canvas.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) {
                try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: target))
            }
        }
        window.orderOut(nil)
        return ProcessInfo.processInfo.environment["CUPOLA_RENDER_ALERT_ANSWER"] == "deny" ? .alertSecondButtonReturn : .alertFirstButtonReturn
    }
    #endif
    return alert.runModal()
}

let arguments = Array(CommandLine.arguments.dropFirst())

if arguments.first == serve {
    guard arguments.count == 2 else { fail("missing host launch configuration") }
    applyLaunchEnvironment(arguments[1])
    writeToHostLog()
    holdHostLock()
    exit(runCli([serve]).0)
}

// The host runs Contents/Helpers/cupola-ask-allow (a link to this program) with the device's name when a
// browser on this Mac asks to connect (the extension's Connect button; pairing localApproval.ts).
let invokedAs = URL(fileURLWithPath: CommandLine.arguments[0]).lastPathComponent

// The host (Node) cannot be the helper's parent: the helper accepts only this program. The host runs the
// Helpers/cupola-computer-helper link instead; the helper then runs as this process's child, sharing its
// stdin, stdout and stderr (the host's protocol pipes) and answering to its signals. Anyone can run this
// link, so it grants nothing by itself: the helper also checks who started this process (the app's own
// bundled Node) and refuses anything else, as it refuses a direct launch.
if invokedAs == "cupola-computer-helper" || arguments.first == computerHelper {
    let rest = invokedAs == "cupola-computer-helper" ? arguments : Array(arguments.dropFirst())
    let helper = contents().appendingPathComponent("Helpers/WonderComputerUse").path
    guard FileManager.default.isExecutableFile(atPath: helper) else { fail("this copy of Cupola has no computer helper") }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: helper)
    process.arguments = rest
    var sources: [DispatchSourceSignal] = []
    for number in [SIGINT, SIGTERM, SIGHUP] {
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
        source.setEventHandler { if process.isRunning { kill(process.processIdentifier, number) } }
        source.resume()
        sources.append(source)
    }
    do { try process.run() } catch { fail("cannot start the computer helper: \(error.localizedDescription)") }
    while process.isRunning { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1)) }
    exit(process.terminationReason == .uncaughtSignal ? 128 + process.terminationStatus : process.terminationStatus)
}
if invokedAs == "cupola-ask-allow" || arguments.first == askAllow {
    let rest = invokedAs == "cupola-ask-allow" ? arguments : Array(arguments.dropFirst())
    let device = rest.first.map { $0.trimmingCharacters(in: .whitespaces) }.flatMap { $0.isEmpty ? nil : $0 } ?? "A browser"
    let answer = alert(
        "Allow \(device) to connect?",
        "\(device) on this Mac asked to connect to Cupola. It will be able to see and start your chats. Allow it only if you just chose Connect in \(device).",
        buttons: ["Allow", "Don’t Allow"])
    print(answer == .alertFirstButtonReturn ? "allow" : "deny")
    exit(answer == .alertFirstButtonReturn ? 0 : 1)
}

/// The URL LaunchServices opened the app for (`CFBundleURLTypes` in Info.plist, scripts/package-t3-mac.sh),
/// or nil when it was opened for none. Which it was comes as the first Apple event once the app finishes
/// launching: a URL (`GURL`), or "open the application" (`oapp`) from Finder or the Dock.
func openedUrl() -> URL? {
    final class Receiver: NSObject {
        var answered = false
        var url: URL?
        @objc func handleUrl(_ event: NSAppleEventDescriptor, withReply reply: NSAppleEventDescriptor) {
            url = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue.flatMap(URL.init(string:))
            answered = true
        }
        @objc func handleOpen(_ event: NSAppleEventDescriptor, withReply reply: NSAppleEventDescriptor) {
            answered = true
        }
    }
    let receiver = Receiver()
    let events = NSAppleEventManager.shared()
    events.setEventHandler(
        receiver, andSelector: #selector(Receiver.handleUrl(_:withReply:)),
        forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
    events.setEventHandler(
        receiver, andSelector: #selector(Receiver.handleOpen(_:withReply:)),
        forEventClass: AEEventClass(kCoreEventClass), andEventID: AEEventID(kAEOpenApplication))
    let app = NSApplication.shared
    // Windowless and never in front: Cupola for Chrome stays where the person is.
    app.setActivationPolicy(.prohibited)
    app.finishLaunching()
    let deadline = Date(timeIntervalSinceNow: 1)
    while !receiver.answered && Date() < deadline {
        if let event = app.nextEvent(matching: .any, until: Date(timeIntervalSinceNow: 0.05), inMode: .default, dequeue: true) {
            app.sendEvent(event)
        }
    }
    return receiver.url
}

/// `cupola://start`: start the host the way login does. With the login service installed that is its
/// LaunchAgent (`<bundle id>.cli`, clients/t3/cupola/cli/src/macApp.ts), run now with launchctl, so the
/// host gets the launch environment and data folder that login gives it; without one, `cupola start`.
/// A host already running is left alone either way.
func startAsAtLogin() -> Int32 {
    guard let bundleId = Bundle.main.bundleIdentifier else { fail("this copy of Cupola has no bundle identifier") }
    let label = "\(bundleId).cli"
    let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
    let plist = "\(home)/Library/LaunchAgents/\(label).plist"
    guard FileManager.default.fileExists(atPath: plist) else {
        // `cupola start` refuses while a host runs for the data folder (`already_running`): here that is the host left alone.
        let (status, output) = runCli(["--json", "start"], capture: true)
        return output.contains("\"code\":\"already_running\"") ? 0 : status
    }
    func launchctl(_ words: [String]) -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = words
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return 1 }
        process.waitUntilExit()
        return process.terminationStatus
    }
    let domain = "gui/\(getuid())"
    // Loaded, it runs again now; not loaded (booted out), loading it runs it (RunAtLoad).
    if launchctl(["print", "\(domain)/\(label)"]) == 0 { return launchctl(["kickstart", "\(domain)/\(label)"]) }
    return launchctl(["bootstrap", domain, plist])
}

// Opened from Finder or the Dock, or for a URL: launchd is the parent and there are no arguments (older
// macOS adds -psn_).
if getppid() == 1 && arguments.allSatisfy({ $0.hasPrefix("-psn_") }) {
    if let url = openedUrl() {
        guard url.scheme == "cupola", url.host == "start" else { exit(2) }
        exit(startAsAtLogin())
    }
    let (status, output) = runCli([firstRun], capture: true)
    if status != 0 {
        let reason = output.split(separator: "\n").last.map(String.init) ?? "Cupola could not start."
        _ = alert("Cupola could not start", reason.replacingOccurrences(of: "cupola: ", with: ""), buttons: ["OK"])
    }
    exit(status)
}

exit(runCli(arguments).0)
