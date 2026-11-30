// The frame a page from the computer runs in (src/app/sandboxedFrames.ts): a manifest `sandbox`
// page, so its origin is opaque, it reaches no extension API, and its own policy (manifest.json
// content_security_policy.sandbox) lets the page's inline scripts run while loading script from
// nowhere else. The tab reads the page and hands it over once; it replaces this document, so the
// page's window is still the frame's and T3's messages (height, theme, links) go to and from T3.
(() => {
  const ticket = new URLSearchParams(location.search).get("ticket");
  if (window.parent === window || ticket === null || ticket === "") return;
  let written = false;
  const take = (event) => {
    const data = event.data;
    if (written || event.source !== window.parent || data === null || typeof data !== "object") return;
    if (data.cupolaPage !== ticket || typeof data.html !== "string") return;
    written = true;
    removeEventListener("message", take);
    document.open();
    document.write(data.html);
    document.close();
  };
  addEventListener("message", take);
  window.parent.postMessage({ cupolaFrameReady: ticket }, "*");
})();
