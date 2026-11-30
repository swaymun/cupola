/**
 * Stands in for upstream's `legalLinks.ts` (standIns.ts): Settings → About and the welcome page
 * link to Cupola's privacy policy, not T3 Code's. The sentences beside the link are swapped in
 * vite.config.ts (`cupolaWording`): Cupola collects no usage data (the host runs T3 with its
 * telemetry off, clients/t3/cupola/server/src/environment.ts).
 */
export const PRIVACY_POLICY_URL = "https://getcupola.app/privacy";
