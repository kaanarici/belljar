#!/usr/bin/env python3
"""Pinned unmodified upstream Python clients for Slice 06:
- Playwright Python (playwright==1.66.0)
- Browser Use (browser-use==1.0.12)
"""

import asyncio
import importlib.metadata
import json
import os
import shutil
import sys
import tempfile
import time


def run_playwright_compat(args: dict) -> dict:
    from playwright.sync_api import sync_playwright

    cdp_url = args["cdpUrl"]
    token = args["token"]
    fixture_url = args["fixtureUrl"]
    tab2_url = args["tab2Url"]
    headers = {"Authorization": f"Bearer {token}"}

    with sync_playwright() as p:
        t0 = time.perf_counter()
        browser = p.chromium.connect_over_cdp(cdp_url, headers=headers)
        attach_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        try:
            ctx = browser.contexts[0]
            page1 = ctx.pages[0] if ctx.pages else ctx.new_page()
            page1.goto(fixture_url, wait_until="domcontentloaded")
            page1.fill("#note-input", "pw-py-tab1")

            page2 = ctx.new_page()
            page2.goto(tab2_url, wait_until="domcontentloaded")
            page2.fill("#note-input", "pw-py-tab2")
            before = int(page2.locator("#step-count").inner_text() or "0")
            page2.click("#commit-btn")
            page2.wait_for_function(
                f"() => Number(document.getElementById('step-count')?.textContent || '0') > {before}",
                timeout=5000,
            )
            page_count = len(ctx.pages)
            tab2_final_url = page2.url
            step_count = int(page2.locator("#step-count").inner_text() or "0")
        finally:
            browser.close()

    return {
        "ok": True,
        "client": "playwright-python",
        "version": importlib.metadata.version("playwright"),
        "attachMs": attach_ms,
        "pageCount": page_count,
        "tab2Url": tab2_final_url,
        "stepCount": step_count,
    }


def run_playwright_quiet_refusal(args: dict) -> dict:
    from playwright.sync_api import sync_playwright

    cdp_url = args["cdpUrl"]
    token = args["token"]
    headers = {"Authorization": f"Bearer {token}"}
    with sync_playwright() as p:
        try:
            browser = p.chromium.connect_over_cdp(cdp_url, headers=headers, timeout=3000)
            try:
                page = browser.contexts[0].pages[0]
                page.locator("#commit-btn").click(timeout=1500)
            finally:
                browser.close()
            return {"ok": False, "error": "quiet_mode_unexpectedly_allowed_playwright_execution"}
        except Exception as exc:
            return {
                "ok": True,
                "refused": True,
                "version": importlib.metadata.version("playwright"),
                "error": f"{type(exc).__name__}: {str(exc)[:240]}",
            }


async def run_browser_use_compat(args: dict) -> dict:
    # Private short runtime dir well under the 103-byte macOS Unix socket path limit (including socket suffix).
    tmp_home = tempfile.mkdtemp(prefix="bjbu-", dir="/tmp")
    os.chmod(tmp_home, 0o700)
    bh_rt = os.path.join(tmp_home, "r")
    os.makedirs(bh_rt, mode=0o700, exist_ok=True)
    socket_budget = len(os.path.join(bh_rt, "daemon.sock"))
    if socket_budget >= 103:
        raise RuntimeError(f"BH_RUNTIME_DIR socket path too long: {socket_budget} bytes")

    os.environ["HOME"] = tmp_home
    os.environ["BH_HOME"] = tmp_home
    os.environ["BH_RUNTIME_DIR"] = bh_rt
    os.environ["XDG_CONFIG_HOME"] = os.path.join(tmp_home, "c")
    os.environ["XDG_CACHE_HOME"] = os.path.join(tmp_home, "k")
    os.environ["XDG_RUNTIME_DIR"] = bh_rt
    os.environ["ANONYMIZED_TELEMETRY"] = "false"
    os.environ["BROWSER_USE_LOGGING_LEVEL"] = "error"
    os.environ["NO_PROXY"] = "127.0.0.1,localhost"
    os.environ["no_proxy"] = "127.0.0.1,localhost"
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        os.environ.pop(k, None)

    from browser_use import Agent, Browser, ChatOpenAI

    cdp_url = args["cdpUrl"]
    model_base_url = args["modelBaseUrl"]
    tab2_url = args["tab2Url"]

    browser = Browser(cdp_url=cdp_url, keep_alive=True, live_view=False)
    try:
        t0 = time.perf_counter()
        await browser.start()
        attach_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        llm = ChatOpenAI(
            model="local-stub",
            api_key="local-stub",
            base_url=model_base_url,
            temperature=0.0,
        )
        task = f"Open a new tab at {tab2_url}, commit step 1, switch tabs, and return status."
        agent = Agent(
            task=task,
            llm=llm,
            browser=browser,
            judge=False,
            highlight_actions=False,
            workspace=os.path.join(tmp_home, "ws"),
        )
        result = await agent.run(max_steps=4)
        final_text = str(result.final_result() if hasattr(result, "final_result") else result)
    finally:
        try:
            await browser.stop()
        except Exception:
            pass
        shutil.rmtree(tmp_home, ignore_errors=True)

    return {
        "ok": True,
        "client": "browser-use",
        "version": importlib.metadata.version("browser-use"),
        "attachMs": attach_ms,
        "bhRuntimeDirBytes": len(bh_rt),
        "socketBudgetBytes": socket_budget,
        "finalResult": final_text,
    }


def main() -> None:
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "usage: py_clients.py <mode> <json-args>"}))
        sys.exit(2)
    mode = sys.argv[1]
    args = json.loads(sys.argv[2])
    try:
        if mode == "playwright":
            out = run_playwright_compat(args)
        elif mode == "playwright-quiet":
            out = run_playwright_quiet_refusal(args)
        elif mode == "browser-use":
            out = asyncio.run(run_browser_use_compat(args))
        else:
            raise ValueError(f"unknown mode: {mode}")
        print(json.dumps(out))
    except Exception as exc:
        import traceback

        print(
            json.dumps(
                {
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                    "traceback": traceback.format_exc()[-1200:],
                }
            )
        )
        sys.exit(1)


if __name__ == "__main__":
    main()
