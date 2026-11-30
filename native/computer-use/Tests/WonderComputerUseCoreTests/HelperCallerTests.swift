import XCTest
@testable import WonderComputerUseCore

final class HelperCallerTests: XCTestCase {
    private let helper = URL(fileURLWithPath: "/Applications/Cupola.app/Contents/Helpers/WonderComputerUse")

    func testOnlyTheBundledHostMayStartTheHelper() {
        let host = URL(fileURLWithPath: "/Applications/Cupola.app/Contents/MacOS/cupola")
        XCTAssertTrue(HelperCaller.permits(parentExecutable: host, helperAt: helper))
    }

    func testAnotherProgramOrAnotherCopyOfCupolaIsRefused() {
        for parent in ["/bin/zsh", "/usr/bin/python3", "/Users/other/Cupola.app/Contents/MacOS/cupola",
                       "/Applications/Cupola.app/Contents/Helpers/WonderComputerUse"] {
            XCTAssertFalse(HelperCaller.permits(parentExecutable: URL(fileURLWithPath: parent), helperAt: helper), parent)
        }
        XCTAssertFalse(HelperCaller.permits(parentExecutable: nil, helperAt: helper))
    }

    func testAHelperOutsideAnAppBundleHasNoHostSoNothingMayStartIt() {
        let loose = URL(fileURLWithPath: "/tmp/WonderComputerUse")
        XCTAssertNil(HelperCaller.hostExecutable(forHelperAt: loose))
        XCTAssertFalse(HelperCaller.permits(parentExecutable: URL(fileURLWithPath: "/tmp/cupola"), helperAt: loose))
    }

    // The host is the bundled Node; it starts the helper through the launcher. Team "TEAM" signed the helper.
    private let launcher = URL(fileURLWithPath: "/Applications/Cupola.app/Contents/MacOS/cupola")
    private let node = URL(fileURLWithPath: "/Applications/Cupola.app/Contents/Resources/node/bin/node")
    private func caller(_ path: String?, _ team: String?) -> HelperCaller.Caller {
        .init(executable: path.map { URL(fileURLWithPath: $0) }, team: team)
    }

    func testTheBundledSignedHostMayStartTheHelperThroughTheLauncher() {
        XCTAssertEqual(HelperCaller.hostRuntime(forHelperAt: helper), node)
        XCTAssertTrue(HelperCaller.permits(launcher: caller(launcher.path, "TEAM"), host: caller(node.path, "TEAM"),
                                           helperAt: helper, helperTeam: "TEAM"))
    }

    func testAForeignOrUnsignedCallerIsRefusedEvenThroughTheLauncher() {
        let signedLauncher = caller(launcher.path, "TEAM")
        let signedNode = caller(node.path, "TEAM")
        // Whoever runs the launcher: a shell, another Node, another copy's Node, the launcher itself, nobody.
        for (path, team) in [("/bin/zsh", nil), ("/usr/bin/python3", nil), ("/opt/homebrew/bin/node", "OTHER"),
                             ("/Users/other/Cupola.app/Contents/Resources/node/bin/node", "TEAM"),
                             (launcher.path, "TEAM"), (nil, nil)] as [(String?, String?)] {
            XCTAssertFalse(HelperCaller.permits(launcher: signedLauncher, host: caller(path, team),
                                                helperAt: helper, helperTeam: "TEAM"), path ?? "no process")
        }
        // The right files, running code that is unsigned or another team's: a copy with a file replaced.
        for team in [nil, "", "OTHER"] as [String?] {
            XCTAssertFalse(HelperCaller.permits(launcher: signedLauncher, host: caller(node.path, team),
                                                helperAt: helper, helperTeam: "TEAM"), "host \(team ?? "unsigned")")
            XCTAssertFalse(HelperCaller.permits(launcher: caller(launcher.path, team), host: signedNode,
                                                helperAt: helper, helperTeam: "TEAM"), "launcher \(team ?? "unsigned")")
        }
        // The bundled Node may not start the helper itself, nor may a foreign launcher stand in.
        XCTAssertFalse(HelperCaller.permits(launcher: signedNode, host: signedLauncher, helperAt: helper, helperTeam: "TEAM"))
        XCTAssertFalse(HelperCaller.permits(launcher: caller("/tmp/cupola", "TEAM"), host: signedNode,
                                            helperAt: helper, helperTeam: "TEAM"))
    }

    func testAnUnsignedDevelopmentPackageChecksThePathsOnly() {
        for team in [nil, ""] as [String?] {
            XCTAssertTrue(HelperCaller.permits(launcher: caller(launcher.path, nil), host: caller(node.path, nil),
                                               helperAt: helper, helperTeam: team))
            XCTAssertFalse(HelperCaller.permits(launcher: caller(launcher.path, nil), host: caller("/bin/zsh", nil),
                                                helperAt: helper, helperTeam: team))
        }
    }

    func testAProcessReportsItsParentAndAnUnsignedOneHasNoTeam() {
        XCTAssertEqual(HelperCaller.parent(ofProcess: getpid()), getppid())
        XCTAssertNil(HelperCaller.parent(ofProcess: -1))
        // Apple's own programs carry no team, and a process that is gone has none.
        XCTAssertNil(HelperCaller.team(ofProcess: 1))
        XCTAssertNil(HelperCaller.team(ofProcess: -1))
        // The test runner is unsigned or signed ad hoc: no team either, so it could not stand in for the host.
        XCTAssertNil(HelperCaller.ownTeam())
    }

    func testAProcessReportsItsOwnExecutable() {
        XCTAssertNotNil(HelperCaller.executable(ofProcess: getpid()))
        XCTAssertNil(HelperCaller.executable(ofProcess: -1))
    }
}
