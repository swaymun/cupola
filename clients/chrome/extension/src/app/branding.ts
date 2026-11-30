/**
 * Stands in for upstream's `src/branding.ts` in the extension build (build/plugins.ts
 * `cupolaModules`): the same exports, with Cupola's name and no stage suffix. Only "Cupola" is
 * user-visible; the licenses page still credits T3 Code under MIT.
 */
export const HOSTED_APP_CHANNEL = null;
export const HOSTED_APP_CHANNEL_LABEL = null;
export const APP_BASE_NAME = "Cupola";
export const APP_STAGE_LABEL = "";
export const APP_DISPLAY_NAME = "Cupola";
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
// Upstream's download and phone-app addresses are another product's; nothing in the extension links to them.
export const DESKTOP_DOWNLOAD_URL = "";
export const MOBILE_APP_URL = "";
