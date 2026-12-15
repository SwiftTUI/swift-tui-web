import { createWebHostApp } from "./WebHostApp.ts";
import type { WebHostSceneFrameMode } from "./WebHostSceneRuntime.ts";
import type { WebHostTerminalStyle } from "./WebHostTerminalStyle.ts";

declare global {
  interface Window {
    __WEBTUI__?: {
      manifestUrl?: string;
      initialSceneId?: string;
      style?: WebHostTerminalStyle;
      sceneFrame?: WebHostSceneFrameMode;
      embeddedHost?: {
        token?: string;
        webSocketBaseURL?: string;
      };
    };
    __WEBTUI_APP__?: Awaited<ReturnType<typeof createWebHostApp>>;
  }
}

async function bootstrap(): Promise<void> {
  const mount = document.getElementById("webhost-root");
  if (!mount) {
    throw new Error("webhost root element not found");
  }

  const config = window.__WEBTUI__ ?? {};
  const pageURL = new URL(globalThis.location?.href ?? import.meta.url);
  const embeddedToken =
    config.embeddedHost?.token ??
    pageURL.searchParams.get("token") ??
    undefined;
  const manifestUrl = tokenizedURL(
    config.manifestUrl ?? new URL("./scene-manifest.json", pageURL),
    embeddedToken,
  );
  const controller = await createWebHostApp({
    mount,
    manifestUrl,
    initialSceneId: config.initialSceneId,
    style: config.style,
    // The standalone local-server page is the one experience that wants the
    // user-resizable scene frame; embedders calling createWebHostApp directly
    // default to "fill".
    sceneFrame: config.sceneFrame ?? "resizable",
    embeddedHost: embeddedToken
      ? {
          token: embeddedToken,
          webSocketBaseURL:
            config.embeddedHost?.webSocketBaseURL ??
            new URL("./", pageURL).href,
        }
      : undefined,
  });

  window.__WEBTUI_APP__ = controller;
}

void bootstrap().catch((error: unknown) => {
  const mount = document.getElementById("webhost-root");
  if (!mount) throw error;
  mount.setAttribute("role", "alert");
  mount.textContent = error instanceof Error ? error.message : String(error);
});

function tokenizedURL(
  value: string | URL,
  token: string | undefined,
): string | URL {
  if (!token) {
    return value;
  }
  const url = new URL(
    String(value),
    globalThis.location?.href ?? import.meta.url,
  );
  url.searchParams.set("token", token);
  return url;
}
