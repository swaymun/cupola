import Darwin
import Foundation
import Security

/// Which process may start the computer-use helper. The helper holds Cupola's
/// Screen Recording and Accessibility grants, so only the Cupola host may run
/// it. The host is the Node bundled in the same app
/// (`Contents/Resources/node/bin/node`), which starts the helper through the
/// app's launcher (`Contents/MacOS/cupola`, run as
/// `Contents/Helpers/cupola-computer-helper`), so the helper's parent is the
/// launcher and the launcher's parent is that Node. Both are checked: the
/// launcher alone proves nothing, because any program can run it.
///
/// In a signed app each of the two must also be running code signed by the
/// helper's own team, so a copy of the app with either file replaced is
/// refused. Another program of the same user that launches the helper
/// directly, through the launcher, or from a copy of it, is refused before it
/// can read the screen or send input.
public enum HelperCaller {
    /// A process on the way up from the helper: its executable, and the team
    /// that signed the code it is running (nil when unsigned, ad hoc or invalid).
    public struct Caller: Equatable, Sendable {
        public var executable: URL?
        public var team: String?
        public init(executable: URL?, team: String?) {
            self.executable = executable
            self.team = team
        }
    }

    private static func contents(ofHelperAt helper: URL) -> URL? {
        let helpers = helper.resolvingSymlinksInPath().deletingLastPathComponent()
        let contents = helpers.deletingLastPathComponent()
        guard helpers.lastPathComponent == "Helpers", contents.lastPathComponent == "Contents" else { return nil }
        return contents
    }

    /// The launcher that belongs to a helper at `<app>/Contents/Helpers/<name>`,
    /// or nil when the helper is not inside an app bundle's `Helpers` folder.
    public static func hostExecutable(forHelperAt helper: URL) -> URL? {
        contents(ofHelperAt: helper)?.appendingPathComponent("MacOS/cupola")
    }

    /// The host's runtime in the same app: the Node the launcher runs the host on.
    public static func hostRuntime(forHelperAt helper: URL) -> URL? {
        contents(ofHelperAt: helper)?.appendingPathComponent("Resources/node/bin/node")
    }

    private static func same(_ left: URL?, _ right: URL?) -> Bool {
        guard let left, let right else { return false }
        return left.resolvingSymlinksInPath().path == right.resolvingSymlinksInPath().path
    }

    /// True only when the helper is bundled and `parent` is its own launcher.
    public static func permits(parentExecutable parent: URL?, helperAt helper: URL) -> Bool {
        same(parent, hostExecutable(forHelperAt: helper))
    }

    /// The whole rule. `launcher` is the helper's parent and `host` the
    /// launcher's parent. `helperTeam` is the team that signed the helper: with
    /// one, both callers must run code of that team; without one (an unsigned
    /// development package) only the two paths are checked.
    public static func permits(launcher: Caller, host: Caller, helperAt helper: URL, helperTeam: String?) -> Bool {
        guard same(launcher.executable, hostExecutable(forHelperAt: helper)),
              same(host.executable, hostRuntime(forHelperAt: helper)) else { return false }
        guard let helperTeam, !helperTeam.isEmpty else { return true }
        return launcher.team == helperTeam && host.team == helperTeam
    }

    /// The executable image of a running process, or nil if it cannot be read.
    public static func executable(ofProcess pid: pid_t) -> URL? {
        var buffer = [CChar](repeating: 0, count: 4 * 1024)
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
        return URL(fileURLWithPath: String(cString: buffer))
    }

    /// The parent of a running process, or nil if it cannot be read.
    public static func parent(ofProcess pid: pid_t) -> pid_t? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return pid_t(info.pbi_ppid)
    }

    private static func team(of code: SecCode) -> String? {
        // Valid as it runs now (not only as it was on disk when it started).
        guard SecCodeCheckValidity(code, [], nil) == errSecSuccess else { return nil }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return nil }
        var information: CFDictionary?
        guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess,
              let values = information as? [String: Any] else { return nil }
        return values[kSecCodeInfoTeamIdentifier as String] as? String
    }

    /// The team that signed the code a process is running; nil when it is
    /// unsigned, signed ad hoc, no longer valid, or gone.
    public static func team(ofProcess pid: pid_t) -> String? {
        var code: SecCode?
        let attributes = [kSecGuestAttributePid: pid] as CFDictionary
        guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess, let code else { return nil }
        return team(of: code)
    }

    /// The team that signed this process.
    public static func ownTeam() -> String? {
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
        return team(of: code)
    }

    private static func caller(_ pid: pid_t?) -> Caller {
        guard let pid, pid > 1 else { return Caller(executable: nil, team: nil) }
        return Caller(executable: executable(ofProcess: pid), team: team(ofProcess: pid))
    }

    /// Whether this process was started by its Cupola host.
    public static func currentProcessIsHostLaunched() -> Bool {
        guard let helper = Bundle.main.executableURL ?? CommandLine.arguments.first.map({ URL(fileURLWithPath: $0) }) else { return false }
        let launcher = getppid()
        return permits(launcher: caller(launcher), host: caller(parent(ofProcess: launcher)),
                       helperAt: helper, helperTeam: ownTeam())
    }
}
