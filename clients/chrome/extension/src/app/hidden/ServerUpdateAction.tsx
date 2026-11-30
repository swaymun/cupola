/**
 * Stands in for upstream's `components/ServerUpdateAction.tsx` (standIns.ts): the same module,
 * except that no server is offered an update from Chrome. The actions run `server.updateServer`,
 * `server.updateServerWithProgress` or `server.commitDesktopUpdate`, which the host refuses to a
 * browser; Cupola's own updater (CUPOLA-UPDATER) updates the computer's host. `canUpdateServer`
 * is false, so Update everything and the update track count no server either.
 */
import type {
  canUpdateServer as upstreamCanUpdateServer,
  OutdatedServerUpdateAction as UpstreamOutdatedServerUpdateAction,
  ServerUpdateAction as UpstreamServerUpdateAction,
  ServerUpdatesAction as UpstreamServerUpdatesAction,
} from "~/components/ServerUpdateAction";

export * from "~/components/ServerUpdateAction";

export const canUpdateServer: typeof upstreamCanUpdateServer = () => false;
type Props<Component> = Component extends (props: infer P) => unknown ? P : never;

export function ServerUpdateAction(_props: Props<typeof UpstreamServerUpdateAction>) {
  return null;
}
export function ServerUpdatesAction(_props: Props<typeof UpstreamServerUpdatesAction>) {
  return null;
}
export function OutdatedServerUpdateAction(_props: Props<typeof UpstreamOutdatedServerUpdateAction>) {
  return null;
}
