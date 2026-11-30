/**
 * How a development build of Cupola for Chrome says so. A release build carries the version of the
 * host release it ships with (build/releaseVersion.ts, `WONDER_BUILD_VERSION`); a build without it
 * keeps manifest.json's placeholder version and build/build.ts writes this manifest `version_name`
 * (which Chrome's extensions page shows in place of the version). Such a build has no release
 * version to compare with the computer's, so it shows no version notice (versionSkew.tsx), and
 * Settings → About names it (AboutVersionTitle.tsx).
 */
export const DEVELOPMENT_VERSION_NAME = "development build";

/** Whether `manifest` (this extension's: `chrome.runtime.getManifest()`) is a development build's. */
export const isDevelopmentBuild = (manifest: { readonly version_name?: string | undefined }): boolean =>
  manifest.version_name === DEVELOPMENT_VERSION_NAME;
