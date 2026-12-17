#!/usr/bin/env python3
"""Unmodified upstream Python clients for P10: Playwright Python (1.66.0) and Browser Use (1.0.12)."""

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
    principal = args.get("principal", "playwright-py")
    fixture_url = args["fixtureUrl"]
    step_no = int(args.get("stepNo", 1))
    nonce = args.get("nonce", f"pwpy-{step_no}")
    bench_attaches = int(args.get("benchAttaches", 0))

    headers = {
        "Authorization": f"Bearer {token}",
        "x-belljar-principal": principal,
    }

    attach_ms_list: list[float] = []
    with sync_playwright() as p:
        t0 = time.perf_counter()
        browser = p.chromium.connect_over_cdp(cdp_url, headers=headers)
        attach_ms = (time.perf_counter() - t0) * 1000.0
        attach_ms_list.append(round(attach_ms, 2))
        try:
            ctx = browser.contexts[0]
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto(fixture_url, wait_until="domcontentloaded")
            page.fill("#note-input", f"pw-py:{nonce}")
            page.evaluate(
                """([step, nonce]) => {
                    const btn = document.getElementById('commit-btn');
                    btn.dataset.step = String(step);
                    btn.dataset.nonce = String(nonce);
                }""",
                [step_no, nonce],
            )
            before = int(page.locator("#step-count").inner_text() or "0")
            page.click("#commit-btn")
            page.wait_for_function(
                f"() => Number(document.getElementById('step-count')?.textContent || '0') > {before}",
                timeout=5000,
            )
            status = page.locator("#last-status").inner_text()
            after = int(page.locator("#step-count").inner_text() or "0")
        finally:
            browser.close()

        for _ in range(bench_attaches):
            tb0 = time.perf_counter()
            b = p.chromium.connect_over_cdp(cdp_url, headers=headers)
            attach_ms_list.append(round((time.perf_counter() - tb0) * 1000.0, 2))
            b.close()

    return {
        "ok": True,
        "client": "playwright-python",
        "version": importlib.metadata.version("playwright"),
        "attachMs": attach_ms_list,
        "stepCount": after,
        "lastStatus": status,
    }


async def run_browser_use_compat(args: dict) -> dict:
    # Isolate HOME and XDG/BH dirs in a short /tmp path (macOS Unix socket limit is 103 bytes)
    tmp_home = tempfile.mkdtemp(prefix="p10bu-", dir="/tmp")
    os.chmod(tmp_home, 0o700)
    bh_rt = os.path.join(tmp_home, "r")
    os.makedirs(bh_rt, mode=0o700, exist_ok=True)
    os.environ["HOME"] = tmp_home
    os.environ["BH_HOME"] = tmp_home
    os.environ["BH_RUNTIME_DIR"] = bh_rt
    os.environ["XDG_CONFIG_HOME"] = os.path.join(tmp_home, "c")
    os.environ["XDG_CACHE_HOME"] = os.path.join(tmp_home, "k")
    os.environ["XDG_RUNTIME_DIR"] = bh_rt
    os.environ["ANONYMIZED_TELEMETRY"] = "false"
    os.environ["BROWSER_USE_LOGGING_LEVEL"] = "error"

    from browser_use import Agent, Browser, ChatOpenAI

    cdp_url = args["cdpUrl"]
    fixture_url = args["fixtureUrl"]
    model_base_url = args["modelBaseUrl"]
    step_no = int(args.get("stepNo", 1))
    nonce = args.get("nonce", f"bu-{step_no}")
    bench_attaches = int(args.get("benchAttaches", 0))

    attach_ms_list: list[float] = []
    browser = Browser(cdp_url=cdp_url, keep_alive=True, live_view=False)
    try:
        t0 = time.perf_counter()
        await browser.start()
        attach_ms = (time.perf_counter() - t0) * 1000.0
        attach_ms_list.append(round(attach_ms, 2))

        llm = ChatOpenAI(
            model="local-stub",
            api_key="local-stub",
            base_url=model_base_url,
            temperature=0.0,
        )
        task = (
            f"Open {fixture_url}, set note to 'bu:{nonce}', set commit-btn dataset.step='{step_no}' "
            f"and dataset.nonce='{nonce}', click #commit-btn, wait for #step-count > 0, and return #last-status."
        )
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

    for _ in range(bench_attaches):
        b2 = Browser(cdp_url=cdp_url, keep_alive=True, live_view=False)
        tb0 = time.perf_counter()
        try:
            await b2.start()
            attach_ms_list.append(round((time.perf_counter() - tb0) * 1000.0, 2))
        finally:
            try:
                await b2.stop()
            except Exception:
                pass

    shutil.rmtree(tmp_home, ignore_errors=True)
    return {
        "ok": True,
        "client": "browser-use",
        "version": importlib.metadata.version("browser-use"),
        "attachMs": attach_ms_list,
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
                    "traceback": traceback.format_exc()[-1500:],
                }
            )
        )
        sys.exit(1)


if __name__ == "__main__":
    main()
