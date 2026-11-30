/**
 * Stands in for upstream's `components/settings/TelemetryExportSettings.tsx` (standIns.ts):
 * Settings → Diagnostics has no OpenTelemetry export. It sends the computer's traces to an outside
 * collector, and checking one (`server.checkOtlpEndpoint`) is refused to a browser.
 */
export function TelemetryExportSettings() {
  return null;
}
