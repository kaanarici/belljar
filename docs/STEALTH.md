# Stealth Architecture, Personas, Human Input Physics, and Engine Gap Map

Belljar approaches browser fidelity from first principles: keep the browser looking like real Chrome without automation, never inject main-world JavaScript prototype overrides, and never call `Runtime.enable` in the page's main world.

Belljar does not solve or bypass CAPTCHAs or anti-bot challenges. Its job is to eliminate automation tells, keep identity coherent across HTTP, frames, workers, and tabs, and emit realistic trusted input streams (`isTrusted: true`).

## Quick Usage

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser();

// Host-matched coherent persona + proxy-exit geo matching + human input physics
await using session = await browser.open({
  allow: ["*"],
  stealth: true,
});

// Explicit geo-matched desktop or mobile persona with custom input speed
await using deSession = await browser.open({
  allow: ["https://example.org"],
  persona: { preset: "desktop", geo: "DE", seed: "user-42" },
  humanize: { speed: 1.2, seed: 42 },
});

// Per-call override: turn off humanization on a single fast action
await deSession.act({ op: "click", target: "@e4" }, { humanize: false });
```

## One Option Shape Everywhere (Local, Remote Daemon, CLI, MCP, Firecracker)

`{ persona, stealth, humanize }` (`SessionStealthOptions` in `@belljar/contracts`) is wired end to end across every surface with zero duplicate option shapes:

- **Remote SDK & Daemon HTTP (`POST /v1/leases`):** `createBrowser({ endpoint, apiKey }).open({ stealth, persona, humanize })` forwards the stealth fields over HTTP v1 so the daemon resolves the persona against the target host/microVM OS (for example, a macOS SDK client talking to a Linux Firecracker daemon gets a Linux-coherent persona). The daemon passes `humanize` into its `RuntimeSession` and returns the resolved `persona` and `humanize` on `LeaseStatus.ready`, which `session.persona`, `session.humanize`, and `session.fork()` preserve.
- **CLI (`belljar open` and `belljar browse`):**

  ```bash
  belljar open https://example.org --allow https://example.org --stealth --geo DE
  belljar browse open https://example.org --stealth --persona desktop --geo DE --humanize-speed 1.5
  belljar browse click @e4 --no-humanize
  ```
- **MCP (`belljar mcp`):** Pass server defaults (`belljar mcp --stealth --geo DE --allow "*"`) or per-session arguments on `browser_open` (`stealth`, `persona`, `humanize`) and per-call `humanize` overrides on `browser_act`.
- **Firecracker microVM guest (`@belljar/sandbox` + `guest/init.c`, compiled, unit-tested, and booted on real KVM by [its workflow](../.github/workflows/sandbox-kvm.yml), which checks the language and time zone):** `BIND` forwards the persona's `userAgent`, `chromeScreenInfo`, `chromeWindowSize`, `chromeWindowPosition`, `chromeLocale`, `chromeAcceptLanguages`, and `chromeTimeZone` into the guest PID 1 launcher (with `--disable-infobars`, startup `Default/Preferences` `intl.accept_languages`, `TZ`/`LANG`, and prewarmed-Chrome compatibility checks) alongside full CDP `applyCoherentIdentity` and paused child-target auto-attach.

## Coherent Geo-Matched Personas

`browser.open({ persona })` and `browser.open({ stealth })` resolve a coherent `RenderProfile` through `resolvePersona()` before launching Chrome:

- **Host-OS matching by default (`"auto"` / `"desktop"`):** selects realistic screen dimensions, viewport size, toolbar/dock workArea insets, non-zero window position (`--window-position=x,y`), DPR, `hardwareConcurrency`, and matching UA/UA-CH metadata for the host OS (`macos-desktop`, `windows-desktop`, or `linux-desktop`). Keeping the persona on the host OS preserves natural WebGL renderer, OS font corpus, and `WorkerNavigator.platform` coherence.
- **Mobile preset (`"mobile"` / `"android-mobile"`):** configures realistic Android Chrome viewport, DPR, touch emulation (`maxTouchPoints: 5`, `pointer: coarse`, `hover: none`), and mobile UA-CH (`Sec-CH-UA-Mobile: ?1`, device model).
- **Automatic proxy exit geo matching:** when `upstreamProxy` is passed to `createBrowser({ upstreamProxy })`, `browser.open({ upstreamProxy })`, or a daemon's provider options, Belljar infers exit geography from `upstreamProxy.geo`, `upstreamProxy.timeZone`, `upstreamProxy.locale`, `upstreamProxy.label`, or standard proxy username routing tags (`-country-de`, `-cc-gb`, `-region-us_ca`) in memory without logging proxy credentials. For untagged rotating or ISP proxies, pass `probeGeo: true` on `upstreamProxy` to run a bounded, cached, deduplicated exit probe through the proxy before launch (fails open if unreachable). Timezone, `navigator.language`, `Intl` locale, and HTTP `Accept-Language` are aligned together.
- **Warm pool behavior:** because persona launches customize screen geometry, platform metadata, and startup `intl.accept_languages`, stealth sessions cold-launch a fresh Chrome rather than reusing a default warm slot. Similarly, passing `enablePdfViewer: false` sets Chrome's `plugins.always_open_pdf_externally` preference so direct PDF navigations download cleanly; this matches real Chrome with that user setting (`navigator.pdfViewerEnabled === false` and empty `navigator.plugins`/`navigator.mimeTypes`), so it stays off by default (`enablePdfViewer: true`) to match default Chrome.
- **Physical-scaled `--screen-info` and `--disable-infobars`:** on `headless-new` desktop profiles, Belljar scales logical screen dimensions and workArea insets by `devicePixelRatio` inside Chrome's `--screen-info={...}` switch instead of calling `Emulation.setDeviceMetricsOverride`, and passes `--disable-infobars` (when no SPKI pin is active) to suppress Chrome's 56px unsupported-flag infobar. This keeps `window.outerHeight - window.innerHeight` aligned with stock Chrome (~87px instead of 143px) and keeps `screen.availHeight < screen.height` (avoiding headless `noTaskbar` and collapsed-outer-window tells).
- **Child-target and new-tab parity:** `Target.setAutoAttach` pauses newly spawned cross-origin iframes (OOPIFs), dedicated workers, nested workers, browser-level `SharedWorker`s, and `ServiceWorker`s (`waitForDebuggerOnStart: true`), pipelines `Emulation.setUserAgentOverride` (including `formFactors: ["Desktop"]` or `["Mobile"]`), `Emulation.setTimezoneOverride`, `Emulation.setLocaleOverride`, and `Emulation.setHardwareConcurrencyOverride` ahead of `Runtime.runIfWaitingForDebugger`, seeds `intl.accept_languages` in `Default/Preferences`, and applies the full persona to every new tab, whether `newTab()` or a page opened it, before it runs.

## Realistic Human Input Physics (`humanize`)

Default `act()` and `run()` calls stay on Belljar's 7-CDP-command fast path. Enabling `humanize` (on `open({ stealth: true })`, `open({ humanize: true })`, or per-call `act(step, { humanize: true })`) switches pointer, scroll, and keyboard dispatch to a physical human motion model using real CDP `Input.dispatchMouseEvent` and `Input.dispatchKeyEvent` (`isTrusted: true`):

- **Pointer trajectories (`click`, `drag`, `hover`, `fill`/`type` focus):** persistent cursor tracking across actions; W3C-standard `PointerEvent.pressure` (`0.5` on `mousePressed`, `0` on `mouseReleased`, also set on the 7-CDP fast path); landing points sampled from a clipped bell distribution inside the inner 55% of the target box (avoiding dead-center pixel signatures); cubic Bezier curves with lateral bow and optional slight overshoot on long moves; Fitts's Law duration with minimum-jerk velocity (`10u^3 - 15u^4 + 6u^5`) and tapered physiological micro-jitter; natural pre-click hover dwell and mousedown-to-mouseup hold time.
- **Wheel momentum (`scroll`):** splits scroll deltas into an impulse-and-decay sequence of `mouseWheel` events whose deltas sum exactly to the requested scroll distance, with increasing inter-tick intervals as inertia decays.
- **Keystroke cadence (`type`, `fill`, `press`):** replaces instant `Input.insertText` on text controls with real per-character `keyDown`/`keyUp` sequences featuring variable hold times, inter-key flight modulation (faster repeated characters, pauses on punctuation/digits, occasional micro-hesitations), and realistic `ShiftLeft` lead/trail overlap on shifted characters.

## Engine-Level Gap Map (Belljar Native vs C++ Chromium Patches)

Belljar intentionally refuses to inject main-world `Object.defineProperty` / `Proxy` spoofs into pages because modern detectors (CreepJS, Kasada, DataDome, Akamai) inspect `Function.prototype.toString`, prototype descriptor identity, and cross-realm iframe consistency.

The table below maps what Belljar handles natively via Chrome flags and quiet CDP versus what genuinely requires a C++-patched Chromium binary:

"Implemented" means the change is in the code and covered by tests. Its effect on commercial bot detection is not measured yet: the one live run so far was a single pass per site on a direct exit (14/20 with `stealth: true` vs 13/20 before), which is within run-to-run noise.

| Surface                                                                | Layer              | Status       | Notes                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------- | ------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Main-world CDP / `Runtime.enable` side channels                        | Belljar native     | Implemented  | Quiet CDP forbids main-world `Runtime.enable`; DOM reads and actions run in `Page.createIsolatedWorld`.                                                                                                                                                            |
| `navigator.webdriver` & automation switches                            | Belljar native     | Implemented  | Pipe transport (`--remote-debugging-pipe`), `--disable-blink-features=AutomationControlled`, and no background-throttling automation switches; zero JS overrides.                                                                                                  |
| UA, UA-CH, GREASE, `formFactors`, `Sec-Fetch`, `Accept-Language`       | Belljar native     | Implemented  | Exact Chromium GREASE brand permutation, `formFactors` (`Desktop`/`Mobile`), CLI `--user-agent`, startup `Preferences` `intl.accept_languages`, and native `Emulation.setUserAgentOverride` + `setLocaleOverride`.                                                 |
| Screen workArea, `outerHeight - innerHeight`, DPR, `screenX`/`screenY` | Belljar native     | Implemented  | Physical-scaled `--screen-info` with workArea insets and DPR, `--window-position`, and `--disable-infobars` (removes the 56px infobar delta); skips desktop `setDeviceMetricsOverride`.                                                                            |
| Iframe (OOPIF), Worker, nested Worker, SharedWorker, SW, and new tabs  | Belljar native     | Implemented  | Pipelined `Emulation.*` overrides before `Runtime.runIfWaitingForDebugger` on paused page, browser, and nested worker child targets; full profile applied to `openTab()`.                                                                                          |
| `navigator.hardwareConcurrency` & mobile touch media queries           | Belljar native     | Implemented  | Native `Emulation.setHardwareConcurrencyOverride` and `Emulation.setTouchEmulationEnabled`; zero prototype pollution.                                                                                                                                              |
| WebRTC IP leaks & DNS leaks                                            | Belljar native     | Implemented  | `--webrtc-ip-handling-policy=disable_non_proxied_udp`, seeded profile `Preferences`, and host-brokered DNS/egress proxy.                                                                                                                                           |
| Preloading, FedCM sign-in offers, payment apps                         | Belljar native     | Implemented  | Off in every session, since Chrome shows nobody those requests: `Preferences` a person can choose, and one feature switch. Pages find the same interfaces as anywhere. `<link rel=preconnect>` does nothing.                                                       |
| Behavioral pointer, scroll, keystroke physics, `PointerEvent.pressure` | Belljar native     | Implemented  | W3C `PointerEvent.pressure` (`0.5`/`0`) on all clicks plus opt-in `humanize` cubic Bezier + Fitts velocity + wheel momentum + variable keystroke cadence (`isTrusted: true`).                                                                                      |
| WebGL vendor/renderer & GPU identity                                   | C++ Chromium patch | Host-matched | Authentic on host-OS personas with hardware GPU. Spoofing a different GPU or masking SwiftShader/Lavapipe on GPU-less Linux requires C++ ANGLE/Blink patches.                                                                                                      |
| `navigator.deviceMemory`                                               | C++ Chromium patch | Engine gap   | Stock Chromium has no native CDP override for `deviceMemory`; requires patching `blink::NavigatorDeviceMemory` in C++.                                                                                                                                             |
| Cross-OS `WorkerNavigator.platform`                                    | C++ Chromium patch | Host-matched | Stock Blink ignores `Emulation.setUserAgentOverride.platform` inside Worker and ServiceWorker scopes; matches naturally on host-OS personas or requires a Blink C++ patch.                                                                                         |
| Cross-OS font corpus, Canvas 2D, and AudioContext hashes               | C++ Chromium patch | Host-matched | Native rasterization/audio matches real host Chrome; deterministic per-seed cross-OS rendering requires C++ Skia/Blink/WebAudio patches.                                                                                                                           |
| BoringSSL TLS (JA3/JA4) & HTTP/2 framing                               | C++ Chromium patch | Host-matched | Uses the real Chromium BoringSSL stack (55/55 against stock Chrome in `oracle --strict`, which runs with SPKI-pinned args and so does not cover the default `--disable-infobars` launch); spoofing another browser's TLS stack requires C++ BoringSSL/net patches. |

## Using Patched Chromium Binaries via `BELLJAR_CHROME_PATH`

Belljar works out of the box with any Chromium-based binary that supports `--headless=new` and `--remote-debugging-pipe`, including custom C++-patched Chromium CI builds (such as an Ardia-based Chromium build or a hardened Linux anti-detect Chromium fork):

```bash
# Linux binary
BELLJAR_CHROME_PATH=/opt/chromium-patched/chrome bun your-script.ts

# macOS .app bundle or direct executable (Belljar resolves Contents/MacOS/* automatically)
BELLJAR_CHROME_PATH="/Applications/Ardia.app" bun your-script.ts
```

Pass engine-specific non-reserved flags (for example, a C++ fingerprint seed flag) through `createBrowser({ extraChromeArgs: ["--custom-seed=42"] })`. Belljar's `assertSafeChromeExtraArgs` preserves custom non-reserved switches while still blocking any flag that could bypass the egress broker, pipe transport, or isolated user profile.

To verify binary detection, SHA-256 content digesting, cold launch, deny-all egress, and zero leaked PIDs against your custom binary:

```bash
BELLJAR_CHROME_PATH=/path/to/patched-chromium bun run doctor
```
