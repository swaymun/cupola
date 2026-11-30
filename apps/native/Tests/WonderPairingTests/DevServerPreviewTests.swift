import XCTest
@testable import WonderPairing

// Contract: preview page addresses map only to a path on their own port that
// cannot leave the dev server's root, and only public pages offer Safari.
final class DevServerPreviewTests: XCTestCase {
    func testPageAddressesMapToTheirPortOnly() throws {
        let page = try XCTUnwrap(DevServerPreview.url(port: 5173, path: "/assets/app.js?v=1"))
        XCTAssertEqual(page.absoluteString, "wonder-preview://port-5173/assets/app.js?v=1")
        XCTAssertEqual(DevServerPreview.port(of: page), 5173)
        XCTAssertEqual(DevServerPreview.pagePath(for: page), "/assets/app.js?v=1")
        XCTAssertEqual(DevServerPreview.pagePath(for: URL(string: "wonder-preview://port-5173")!), "/")
        XCTAssertEqual(DevServerPreview.pagePath(for: URL(string: "wonder-preview://port-5173/@vite/client")!), "/@vite/client")
        for refused in [
            "wonder-preview://port-5173/a/%2e%2e/%2e%2e/conversations",
            "wonder-preview://port-5173/a%2f..%2fb",
            "wonder-preview://port-5173/a%5Cb",
            "wonder-preview://port-0/",
            "wonder-preview://port-70000/",
            "wonder-preview://port-5173:80/",
            "wonder-preview://user@port-5173/",
            "wonder-preview://evil.example/",
            "https://port-5173/",
        ] {
            XCTAssertNil(DevServerPreview.pagePath(for: URL(string: refused)!), refused)
        }
    }

    func testSafariIsOfferedOnlyForPublicPages() {
        XCTAssertTrue(DevServerPreview.isPublicWebURL(URL(string: "https://example.com/docs")))
        XCTAssertTrue(DevServerPreview.isPublicWebURL(URL(string: "http://93.184.216.34/")))
        for local in ["wonder-preview://port-5173/", "http://localhost:5173/", "http://127.0.0.1:3000/", "http://192.168.1.4/",
                      "http://10.0.0.2/", "http://172.20.1.1/", "http://100.101.102.103/", "https://mac.example-tailnet.ts.net/",
                      "http://devbox/", "http://printer.local/", "http://[::1]:3000/", "http://[fd00::1]/"] {
            XCTAssertFalse(DevServerPreview.isPublicWebURL(URL(string: local)), local)
        }
        XCTAssertFalse(DevServerPreview.isPublicWebURL(nil))
    }
}
