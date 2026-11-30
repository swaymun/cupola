/**
 * Stands in for upstream's `cloud/publicConfig.ts` (standIns.ts): the same module, except that
 * this build never has T3 Connect. Upstream's T3 Connect, hosted sign-in (Clerk) and relay surfaces
 * all ask `hasCloudPublicConfig()`, so they stay off even if a build setting named a key.
 */
export * from "~/cloud/publicConfig";

export function hasCloudPublicConfig(): boolean {
  return false;
}
