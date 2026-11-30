// @effect-diagnostics nodeBuiltinImport:off -- the app bundles are real folders, as in the Rust tests.
/**
 * crates/wonderd/src/computer_apps.rs `mod tests`, each under its Rust name. Not here:
 * `live_mac_dock_prints_json`, an ignored test that prints a real Mac's Dock when run by hand.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Serde } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";
import { PNG } from "pngjs";

import * as Apps from "../src/apps.ts";

const json = (plain: unknown): Serde.Value => Result.getOrThrow(Serde.parse(JSON.stringify(plain)));

/** `tempfile::tempdir()`, removed by the test's `finally`. */
const tempdir = (): string => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-apps-"));

function plist(id: string, icon: string | undefined): string {
  const iconKey = icon === undefined ? "" : `<key>CFBundleIconFile</key>\n\t<string>${icon}</string>`;
  return `<?xml version="1.0"?>\n<plist version="1.0"><dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>${id}</string>\n\t${iconKey}\n</dict></plist>`;
}

function app(root: string, relative: string, id: string): string {
  const path = NodePath.join(root, relative);
  NodeFS.mkdirSync(NodePath.join(path, "Contents/Resources"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(path, "Contents/Info.plist"), plist(id, "Icon"));
  return path;
}

/** A square opaque blue PNG `width` pixels wide. */
function png(width: number): Buffer {
  const image = new PNG({ width, height: width });
  for (let at = 0; at < image.data.length; at += 4) image.data.set([10, 120, 240, 255], at);
  return PNG.sync.write(image);
}

function icns(chunks: ReadonlyArray<readonly [string, Uint8Array]>): Buffer {
  const body = Buffer.concat(
    chunks.map(([kind, data]) => {
      const header = Buffer.alloc(8);
      header.write(kind, 0, "latin1");
      header.writeUInt32BE(data.length + 8, 4);
      return Buffer.concat([header, data]);
    }),
  );
  const header = Buffer.alloc(8);
  header.write("icns", 0, "latin1");
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

const size = (image: Uint8Array): [number, number] => {
  const decoded = PNG.sync.read(Buffer.from(image));
  return [decoded.width, decoded.height];
};

const be32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};

function dockApp(id: string, running: boolean, icon: Uint8Array | undefined): Record<string, unknown> {
  const entry: Record<string, unknown> = { id, name: `App ${id}`, running };
  if (icon !== undefined) entry["iconPNG"] = Buffer.from(icon).toString("base64");
  return entry;
}

const DOCK_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
	<key>persistent-apps</key>
	<array>
		<dict><key>tile-data</key><dict>
			<key>bundle-identifier</key>
			<string>com.apple.finder</string>
			<key>file-data</key><dict><key>_CFURLString</key><string>file:///System/Library/CoreServices/Finder.app/</string><key>_CFURLStringType</key><integer>15</integer></dict>
			<key>file-label</key>
			<string>Finder</string>
		</dict><key>tile-type</key><string>file-tile</string></dict>
		<dict><key>tile-data</key><dict></dict><key>tile-type</key><string>spacer-tile</string></dict>
		<dict><key>tile-data</key><dict>
			<key>bundle-identifier</key>
			<string>com.google.Chrome</string>
			<key>dock-extra</key><array><string>x</string></array>
			<key>file-data</key><dict><key>_CFURLString</key><string>file:///Applications/Google%20Chrome.app/</string></dict>
			<key>file-label</key>
			<string>Google &amp; Chrome</string>
		</dict></dict>
	</array>
	<key>recent-apps</key>
	<array>
		<dict><key>tile-data</key><dict><key>bundle-identifier</key><string>com.apple.Notes</string><key>file-label</key><string>Notes</string></dict></dict>
	</array>
	<key>show-recents</key>
	<false/>
</dict></plist>`;

describe("computer_apps tests", () => {
  it("scan_finds_nested_apps_dedupes_by_bundle_id_and_never_opens_bundles", () => {
    const first = tempdir();
    const second = tempdir();
    try {
      app(first, "Zed.app", "dev.zed.Zed");
      app(first, "Utilities/Terminal.app", "com.apple.Terminal");
      app(first, "Adobe Photoshop 2026/Adobe Photoshop 2026.app", "com.adobe.Photoshop");
      // An app inside another app's bundle is a helper, not a launcher entry.
      app(first, "Zed.app/Contents/Helpers/Zed Helper.app", "dev.zed.helper");
      // Frameworks and other packages stay closed.
      app(first, "Thing.framework/Inner.app", "com.example.inner");
      // Too deep to be an install.
      app(first, "a/b/c/d/Deep.app", "com.example.deep");
      // Hidden folders and apps without a usable identifier are skipped.
      app(first, ".hidden/Secret.app", "com.example.secret");
      app(first, "Broken.app", "not valid!");
      // The first folder wins a duplicate bundle ID.
      app(second, "Terminal copy.app", "com.apple.Terminal");
      app(second, "calculator.app", "com.apple.calculator");
      NodeFS.symlinkSync(NodePath.join(first, "Utilities"), NodePath.join(second, "Linked"));

      const apps = Apps.scan([first, second]);
      assert.deepStrictEqual(
        apps.map((found) => [found.name, found.id]),
        [
          ["Adobe Photoshop 2026", "com.adobe.Photoshop"],
          ["calculator", "com.apple.calculator"],
          ["Terminal", "com.apple.Terminal"],
          ["Zed", "dev.zed.Zed"],
        ],
      );
      assert.isTrue(apps[2]!.path.endsWith(NodePath.join("Utilities", "Terminal.app")));
    } finally {
      NodeFS.rmSync(first, { recursive: true, force: true });
      NodeFS.rmSync(second, { recursive: true, force: true });
    }
  });

  it("plist_reading_takes_the_top_string_and_decodes_entities", () => {
    const xml = plist("com.example.a&amp;b", undefined);
    assert.strictEqual(Apps.plistString(xml, "CFBundleIdentifier"), "com.example.a&b");
    assert.isUndefined(Apps.plistString(xml, "CFBundleIconFile"));
    assert.isUndefined(Apps.plistString("<key>CFBundleIdentifier</key><true/>", "CFBundleIdentifier"));
    assert.isFalse(Apps.validBundleId("com.example.a&b"));
    assert.isTrue(Apps.validBundleId("com.apple.Safari"));
  });

  it("icns_picks_the_smallest_png_at_least_the_icon_size", () => {
    const file = icns([
      ["ic07", png(128)],
      ["icp4", png(16)],
      ["ic12", png(64)],
      ["ic10", png(1024)],
      // JPEG 2000 and other artwork is ignored.
      ["ic09", Buffer.from([0, 0, 0, 12, 0x6a, 0x50, 0, 0, 0, 0, 0, 0])],
    ]);
    const chosen = Apps.bestIcnsPng(file, 64);
    assert.isDefined(chosen);
    assert.isTrue(Buffer.from(chosen!.subarray(16, 20)).equals(be32(64)));
    // Only small artwork: take the largest.
    const small = icns([
      ["icp4", png(16)],
      ["icp5", png(32)],
    ]);
    assert.isTrue(Buffer.from(Apps.bestIcnsPng(small, 64)!.subarray(16, 20)).equals(be32(32)));
    // Truncated or foreign files give nothing rather than a panic.
    assert.isUndefined(Apps.bestIcnsPng(Buffer.from("icns\0\0\0\x20ic07\0\0\xff\xff", "latin1"), 64));
    assert.isUndefined(Apps.bestIcnsPng(Buffer.from("\x89PNG", "latin1"), 64));
    Apps.bestIcnsPng(file.subarray(0, Math.floor(file.length / 2)), 64);
  });

  it("icon_png_is_a_64_pixel_png_from_the_named_or_default_icns", () => {
    const root = tempdir();
    try {
      const named = app(root, "Named.app", "com.example.named");
      NodeFS.writeFileSync(NodePath.join(named, "Contents/Resources/Icon.icns"), icns([["ic07", png(128)]]));
      const fallback = NodePath.join(root, "Fallback.app");
      NodeFS.mkdirSync(NodePath.join(fallback, "Contents/Resources"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(fallback, "Contents/Info.plist"), plist("com.example.fallback", undefined));
      NodeFS.writeFileSync(NodePath.join(fallback, "Contents/Resources/AppIcon.icns"), icns([["ic11", png(64)]]));
      for (const path of [named, fallback]) {
        const icon = Apps.iconPng(path);
        assert.isDefined(icon, path);
        assert.deepStrictEqual(size(icon!), [64, 64]);
      }
      const bare = app(root, "Bare.app", "com.example.bare");
      assert.isUndefined(Apps.iconPng(bare));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  /** The protocol contract of `GET /api/v1/computer/dock`: shape, caps and icon size. */
  it("dock_answers_are_validated_and_bounded", () => {
    const pinned = Array.from({ length: 80 }, (_, n) => dockApp(`pin.${n}`, n % 2 === 0, png(20)));
    pinned.splice(1, 0, dockApp("bad id!", false, undefined));
    pinned.splice(2, 0, dockApp("pin.0", true, undefined));
    const recent = Array.from({ length: 20 }, (_, n) => dockApp(`recent.${n}`, true, undefined));
    // A pinned app is never also recent; junk icons are dropped, not trusted.
    recent.splice(0, 0, dockApp("pin.3", true, undefined));
    recent.splice(1, 0, dockApp("junk.icon", true, Buffer.from("not a png")));
    recent.splice(2, 0, dockApp("huge.icon", true, png(900)));
    const dock = Apps.fromHelper(json({ available: true, pinned, recent }));
    assert.isDefined(dock);
    assert.strictEqual(dock!.pinned.length, Apps.MAX_LISTED);
    assert.strictEqual(dock!.recent.length, Apps.MAX_RECENT);
    assert.strictEqual(dock!.pinned[0]!.id, "pin.0");
    assert.strictEqual(dock!.pinned[1]!.id, "pin.1", "invalid and duplicate IDs are dropped");
    assert.strictEqual(dock!.recent[0]!.id, "junk.icon");
    assert.isUndefined(dock!.recent[0]!.icon);
    assert.strictEqual(Apps.findDockApp(dock!, "pin.3")?.name, "App pin.3");
    assert.isFalse(dock!.recent.some((entry) => entry.id === "pin.3"));
    for (const entry of [...dock!.pinned, ...dock!.recent]) {
      assert.isTrue(Apps.validBundleId(entry.id) && entry.name !== "");
      if (entry.icon !== undefined) {
        assert.isAtMost(entry.icon.length, Apps.MAX_ICON_BYTES);
        assert.deepStrictEqual(size(entry.icon), [Apps.ICON_PIXELS, Apps.ICON_PIXELS]);
      }
    }
    // The wire shape: exactly these keys, and iconURL only with an icon.
    const wire = JSON.parse(Serde.toStringSorted(Apps.dockJson(dock!))) as {
      pinned: Array<Record<string, unknown>>;
      recent: Array<Record<string, unknown>>;
    };
    assert.deepStrictEqual(Object.keys(wire), ["available", "pinned", "recent"]);
    const firstApp = wire.pinned[0]!;
    assert.deepStrictEqual(Object.keys(firstApp), ["iconURL", "id", "name", "running"]);
    assert.strictEqual(firstApp["iconURL"], "/api/v1/computer/apps/icon?id=pin.0");
    assert.strictEqual(firstApp["running"], true);
    assert.strictEqual(wire.pinned[1]!["running"], false);
    assert.notProperty(wire.recent[0]!, "iconURL");
    assert.isTrue(wire.pinned.every((entry) => typeof entry["iconURL"] === "string"));
    // Malformed answers are refused whole rather than guessed at.
    for (const bad of [
      { pinned: [], recent: [] },
      { available: true, pinned: [{ id: "a.b", name: "A" }], recent: [] },
      { available: true, pinned: {}, recent: [] },
    ]) {
      assert.isUndefined(Apps.fromHelper(json(bad)));
    }
    const off = Apps.fromHelper(json({ available: false, pinned: [], recent: [] }));
    assert.isDefined(off);
    assert.isFalse(off!.available);
    assert.deepStrictEqual(Apps.dockJson(off!)["pinned"], []);
  });

  it("dock_preferences_give_pinned_and_recent_tiles", () => {
    const pinned = Apps.dockTiles(DOCK_PLIST, "persistent-apps");
    assert.deepStrictEqual(pinned, [
      { id: "com.apple.finder", label: "Finder", path: "/System/Library/CoreServices/Finder.app" },
      { id: "com.google.Chrome", label: "Google & Chrome", path: "/Applications/Google Chrome.app" },
    ]);
    const recent = Apps.dockTiles(DOCK_PLIST, "recent-apps");
    assert.strictEqual(recent.length, 1);
    assert.strictEqual(recent[0]!.id, "com.apple.Notes");
    assert.isFalse(Apps.dockShowsRecents(DOCK_PLIST));
    assert.isTrue(Apps.dockShowsRecents("<plist><dict></dict></plist>"));
    assert.deepStrictEqual(Apps.dockTiles(DOCK_PLIST, "persistent-others"), []);
    assert.isUndefined(Apps.fileUrlPath("file:///a/../b"));
    assert.isUndefined(Apps.fileUrlPath("http://x"));
  });

  it("lsappinfo_lists_foreground_apps_only", () => {
    const text =
      ' 1) "loginwindow" ASN:0x0-0x1001:\n    bundleID="com.apple.loginwindow"\n    bundle path="/System/Library/CoreServices/loginwindow.app"\n    pid = 6 !signalled type="BackgroundOnly" flavor=3\n\n 2) "Finder" ASN:0x0-0x2002:\n    bundleID="com.apple.finder"\n    bundle path="/System/Library/CoreServices/Finder.app"\n    pid = 7 type="Foreground" flavor=3\n\n 3) "Safari" ASN:0x0-0x3003:\n    bundleID="com.apple.Safari"\n    pid = 8 type="Foreground" flavor=3\n\n 4) "Control Center" ASN:0x0-0x4004:\n    bundleID="com.apple.controlcenter"\n    bundle path="/System/Library/CoreServices/ControlCenter.app"\n    pid = 9 type="UIElement" flavor=3\n';
    const apps = Apps.parseLsappinfo(text);
    assert.deepStrictEqual(
      apps.map((found) => [found.id, found.name]),
      [
        ["com.apple.finder", "Finder"],
        ["com.apple.Safari", "Safari"],
      ],
    );
    assert.isUndefined(apps[1]!.path);
  });
});
