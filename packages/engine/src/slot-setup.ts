// SPDX-License-Identifier: Apache-2.0
import type { ChromeDisplayMode, ChromeGraphicsMode, RenderProfile } from "@belljar/contracts";
import type { CdpSendOptions, QuietCdpClient } from "./cdp.ts";
import { detectHostTimeZone } from "./identity.ts";
export function makeRenderKey(
  profile: RenderProfile,
  spkiPins?: readonly string[],
  graphicsMode?: ChromeGraphicsMode,
  displayMode?: ChromeDisplayMode,
  extraChromeArgs?: readonly string[],
): string {
  return JSON.stringify({
    mode: displayMode === "xvfb" ? "xvfb" : displayMode === "headless" ? "headless-new" : profile.mode,
    graphicsMode: graphicsMode ?? "default",
    locale: profile.locale ?? "en-US",
    ...(profile.acceptLanguage ? { acceptLanguage: profile.acceptLanguage } : {}),
    timeZone: profile.timeZone ?? detectHostTimeZone(),
    spkiPins: [...(spkiPins ?? [])].sort(),
    viewport: profile.viewport ?? { width: 1280, height: 720 },
    ...(profile.screen ? { screen: profile.screen } : {}),
    ...(profile.windowPosition ? { windowPosition: profile.windowPosition } : {}),
    ...(profile.mobile ? { mobile: true } : {}),
    ...(profile.enablePdfViewer === false ? { enablePdfViewer: false } : {}),
    ...(profile.platform
      ? {
          platformOs: profile.platform.os,
          ...(profile.platform.userAgentTemplate ? { uaTpl: profile.platform.userAgentTemplate } : {}),
        }
      : {}),
    ...(extraChromeArgs && extraChromeArgs.length > 0 ? { extraChromeArgs: [...extraChromeArgs] } : {}),
  });
}
export async function initializePage(cdp: QuietCdpClient, nextSendOptions: () => CdpSendOptions) {
  const version = await cdp.send<{ product: string; userAgent: string }>(
    "Browser.getVersion",
    undefined,
    nextSendOptions(),
  );
  const targets = await cdp.send<{
    targetInfos: Array<{ targetId: string; type: string; url: string }>;
  }>("Target.getTargets", undefined, nextSendOptions());

  let pageTarget = targets.targetInfos.find((t) => t.type === "page");
  if (!pageTarget) {
    const created = await cdp.send<{ targetId: string }>(
      "Target.createTarget",
      {
        url: "about:blank",
      },
      nextSendOptions(),
    );
    pageTarget = { targetId: created.targetId, type: "page", url: "about:blank" };
  }

  const attached = await cdp.send<{ sessionId: string }>(
    "Target.attachToTarget",
    {
      targetId: pageTarget.targetId,
      flatten: true,
    },
    nextSendOptions(),
  );

  // Warm the renderer process off the caller's critical path (still NEVER calling Runtime.enable!).
  const warmOpts = nextSendOptions();
  const [, , frameTree] = await Promise.all([
    cdp.send("Page.enable", undefined, attached.sessionId, warmOpts),
    cdp.send("Network.enable", { maxPostDataSize: 0 }, attached.sessionId, warmOpts),
    cdp.send<{ frameTree: { frame: { id: string } } }>(
      "Page.getFrameTree",
      undefined,
      attached.sessionId,
      warmOpts,
    ),
  ]);

  return { version, attached, pageTarget, frameTree };
}
