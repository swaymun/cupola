/**
 * Cupola in Chrome and Cupola on the computer ship together at one release version: the extension
 * expects a computer at its own version (src/app/versionSkew.tsx). The host's packagers take that
 * version from `WONDER_BUILD_VERSION` (scripts/package-t3-mac.sh, scripts/release-t3-linux.sh,
 * scripts/windows/t3-package.ts); build.ts stamps the same variable into the built manifest, so a
 * release build of the extension carries the version of the host it ships with. Without it the
 * build keeps manifest.json's `0.1.0`, the version a host run from source reports, and is marked a
 * development build (src/app/developmentBuild.ts), which shows no version notice.
 */

/** What is wrong with `version` as a Chrome manifest version (one to four integers 0-65535), or undefined. */
export function chromeVersionProblem(version: string): string | undefined {
  const parts = version.split(".");
  if (parts.length < 1 || parts.length > 4) return `"${version}" needs one to four dot-separated numbers`;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,4})$/.test(part) || Number(part) > 65535) {
      return `"${version}" has "${part}", which is not a number from 0 to 65535 without leading zeros`;
    }
  }
  return undefined;
}

/** The release version this build is for (`WONDER_BUILD_VERSION`), or undefined for a development build. */
export function releaseVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const version = env["WONDER_BUILD_VERSION"];
  if (version === undefined || version === "") return undefined;
  const problem = chromeVersionProblem(version);
  if (problem !== undefined) throw new Error(`WONDER_BUILD_VERSION ${problem}; Chrome refuses that manifest version.`);
  return version;
}
