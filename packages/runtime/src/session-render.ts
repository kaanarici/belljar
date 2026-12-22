// SPDX-License-Identifier: Apache-2.0
// What a session's Chrome looks like: persona, render profile and input physics, resolved on the host that runs it.
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { normalizeSessionStealth } from "@belljar/contracts";
import { inferGeoFromUpstreamProxy, normalizeGeoCode, resolvePersona } from "@belljar/engine";
import { fetchPage } from "./fetch/index.ts";

const GEO_PROBE_URL = "https://ipinfo.io/json";
const GEO_CACHE_MS = 5 * 60_000;
const geoCache = new Map<
  string,
  { hint: Promise<Partial<Contracts.UpstreamProxyConfig>>; expiresAtMs: number }
>();

async function askProxyExit(
  proxy: Contracts.UpstreamProxyConfig,
): Promise<Partial<Contracts.UpstreamProxyConfig>> {
  const { json } = await fetchPage(GEO_PROBE_URL, {
    allowedOrigins: ["https://ipinfo.io"],
    format: "json",
    upstreamProxy: proxy,
    maxBytes: 16 * 1024,
    timeoutMs: Math.min(10_000, Math.max(100, proxy.probeTimeoutMs ?? 3_000)),
  });
  const { country, timezone } = json as { country?: string; timezone?: string };
  const geo = normalizeGeoCode(country);
  return { ...(geo ? { geo } : {}), ...(timezone ? { timeZone: timezone } : {}) };
}

/** `probeGeo` proxies with no geo hint of their own are asked where they exit; no answer means no hint. */
async function withExitGeo(
  proxy: Contracts.UpstreamProxyConfig | undefined,
): Promise<Contracts.UpstreamProxyConfig | undefined> {
  if (!proxy?.probeGeo || Object.keys(inferGeoFromUpstreamProxy(proxy)).length > 0) return proxy;
  let cached = geoCache.get(proxy.url);
  if (!cached || cached.expiresAtMs < Date.now()) {
    const hint = askProxyExit(proxy).catch((error: unknown) => {
      debuglog("belljar")(`persona: exit geo probe failed: ${String(error)}`);
      geoCache.delete(proxy.url);
      return {};
    });
    if (geoCache.size >= 128) geoCache.clear();
    cached = { hint, expiresAtMs: Date.now() + GEO_CACHE_MS };
    geoCache.set(proxy.url, cached);
  }
  return { ...proxy, ...(await cached.hint) };
}

export interface SessionRender {
  readonly renderProfile: Contracts.RenderProfile;
  readonly persona?: Contracts.ResolvedPersona;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
}

/** Explicit render fields win over the persona's, which win over the host's defaults. */
export async function resolveSessionRender(
  options: Contracts.SessionStealthOptions & {
    renderProfile?: Contracts.RenderProfile;
    enablePdfViewer?: boolean;
  },
  host: {
    defaults: Contracts.RenderProfile;
    modes?: readonly Contracts.RenderMode[];
    upstreamProxy?: Contracts.UpstreamProxyConfig;
    platform?: NodeJS.Platform;
    arch?: string;
  },
): Promise<SessionRender> {
  const { persona: wanted, humanize } = normalizeSessionStealth(options);
  const { defaults, modes } = host;
  const mode =
    options.renderProfile?.mode ??
    (!modes || modes.includes(defaults.mode) ? defaults.mode : (modes[0] ?? "headless-new"));
  const pdf = options.enablePdfViewer === undefined ? {} : { enablePdfViewer: options.enablePdfViewer };
  const persona =
    wanted === undefined
      ? undefined
      : resolvePersona(wanted, {
          mode,
          upstreamProxy: await withExitGeo(host.upstreamProxy),
          ...(host.platform ? { hostPlatform: host.platform } : {}),
          ...(host.arch ? { hostArch: host.arch } : {}),
        });
  const renderProfile = { ...(persona?.renderProfile ?? defaults), mode, ...options.renderProfile, ...pdf };
  return {
    renderProfile,
    ...(persona ? { persona: { ...persona, renderProfile } } : {}),
    ...(humanize !== undefined ? { humanize } : {}),
  };
}
