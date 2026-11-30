/**
 * Stands in for upstream's `components/preview/openDiscoveredPort.ts` (standIns.ts): a dev server in
 * a chat's details panel (Servers) opens as a Chrome tab beside this one, not in T3's browser panel.
 * That panel is a Playwright preview on the computer which the host refuses to a browser
 * (`preview.open`); Chrome runs on the paired computer (it dials only 127.0.0.1), so the server's
 * own `localhost` address reaches it. Only a loopback http(s) address opens; a failure goes back to
 * the panel, which shows it ("Unable to open preview").
 */
import type { DiscoveredLocalServer, ScopedThreadRef } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import type { OpenPreviewMutation } from "~/browser/openFileInPreview";

export async function openDiscoveredPort<E>(input: {
  readonly threadRef: ScopedThreadRef;
  readonly port: DiscoveredLocalServer;
  readonly openPreview: OpenPreviewMutation<E>;
}): Promise<AsyncResult.Success<void, E | Error> | AsyncResult.Failure<void, E | Error>> {
  try {
    const url = new URL(input.port.url);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !isLoopbackHost(url.hostname)) {
      throw new Error(`${input.port.url} is not an address on this computer.`);
    }
    const current = await chrome.tabs.getCurrent();
    await chrome.tabs.create({
      url: url.href,
      active: true,
      ...(current === undefined ? {} : { index: current.index + 1, windowId: current.windowId }),
    });
    return AsyncResult.success(undefined);
  } catch (error) {
    return AsyncResult.failure(Cause.fail(error instanceof Error ? error : new Error(String(error))));
  }
}
