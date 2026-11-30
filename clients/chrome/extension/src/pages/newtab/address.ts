/**
 * Whether what was typed in the new tab field is an address to go to. Anything else is a search.
 * Pure, so it is tested without a browser (address.test.ts).
 */
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const TOP_LEVEL = /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/i;

/** The address to open for `text`, or undefined when `text` should be searched for. */
export function addressFrom(text: string): string | undefined {
  const typed = text.trim();
  if (typed === "" || /\s/.test(typed)) return undefined;
  if (/^https?:\/\//i.test(typed)) {
    try {
      return new URL(typed).href;
    } catch {
      return undefined;
    }
  }
  // Another scheme (mailto:, javascript:, chrome:) is not something this field opens.
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(typed)) return undefined;
  let url: URL;
  try {
    url = new URL(`http://${typed}`);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  const host = url.hostname;
  if (host === "localhost" || host.startsWith("[")) return url.href;
  if (IPV4.test(host)) {
    // The URL parser normalizes numbers it accepts; one it rejects never gets here.
    return url.href;
  }
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return undefined;
  if (!TOP_LEVEL.test(labels.at(-1)!)) return undefined;
  url.protocol = "https:";
  return url.href;
}
