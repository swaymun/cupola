/**
 * Stands in for `@tanstack/react-router` inside the app (build/plugins.ts `cupolaModules`): the
 * same module, except that `createBrowserHistory` is hash history. A tab's address is
 * `index.html#/…`; an extension page has no server to answer `/<environment>/<thread>` on reload.
 * Upstream already uses hash history in its desktop shell for the same reason.
 */
export * from "cupola-real:@tanstack/react-router";
export { createHashHistory as createBrowserHistory } from "cupola-real:@tanstack/react-router";
