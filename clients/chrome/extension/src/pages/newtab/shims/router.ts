/**
 * Stands in for `@tanstack/react-router` on the new tab page, which has no router. The model
 * picker navigates once: "Set up" on an agent opens Settings, which lives in the app page.
 */
export function useNavigate() {
  return async (options: { readonly to: string }) => {
    window.location.assign(chrome.runtime.getURL(`index.html#${options.to}`));
  };
}
