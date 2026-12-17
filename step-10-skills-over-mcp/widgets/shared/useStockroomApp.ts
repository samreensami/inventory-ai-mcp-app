// The one hook every Stockroom widget starts with: connect to the host and
// follow its theme, using the standard MCP Apps API only
// (@modelcontextprotocol/ext-apps), so the same widget runs in Claude and ChatGPT.
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const NO_INSETS: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * Connects the widget to the host.
 *
 * onAppCreated runs before the connection is made: register ontoolresult and
 * the other one-shot handlers there, or the first result can arrive before
 * anyone is listening.
 */
export function useStockroomApp(name: string, onAppCreated: (app: App) => void) {
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // The iframe's height follows the rendered content.
    autoResize: true,
    onAppCreated,
  });

  // The host's theme (light or dark) and its CSS variables (--color-*,
  // --font-*, --border-radius-*), applied to the page now and on every change.
  useHostStyles(app, app?.getHostContext());

  // Space the host covers (a notch, the composer), so nothing hides under it.
  const [insets, setInsets] = useState<SafeAreaInsets>(NO_INSETS);
  useEffect(() => {
    if (!app) return;
    setInsets(app.getHostContext()?.safeAreaInsets ?? NO_INSETS);
    // addEventListener, not onhostcontextchanged: that setter would replace
    // the listener useHostStyles relies on.
    const onChange = (context: { safeAreaInsets?: SafeAreaInsets }) => {
      if (context.safeAreaInsets) setInsets(context.safeAreaInsets);
    };
    app.addEventListener("hostcontextchanged", onChange);
    return () => app.removeEventListener("hostcontextchanged", onChange);
  }, [app]);

  return { app, isConnected, error, insets };
}
