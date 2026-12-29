"""Run against pnpm run dev with Python Playwright and Chromium.

python src/dev/measure_motion.py [origin] [seconds]

What the endless animations of the session status page cost, as the app moves them (in steps)
and left to the browser (`?smooth=1`): processor time of the page and of the graphics process,
in seconds per minute, and how often the page worked out its styles. The number grows with
the refresh rate of the screen when the browser moves them; use a real graphics card.
"""

import sys

from playwright.sync_api import CDPSession, Page, sync_playwright

ORIGIN = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:1420"
SECONDS = float(sys.argv[2]) if len(sys.argv) > 2 else 5
GPU = ["--use-angle=d3d11", "--ignore-gpu-blocklist"] if sys.platform == "win32" else []


def reading(browser: CDPSession, page: CDPSession) -> dict[str, float]:
    out = {"page": 0.0, "graphics": 0.0}
    for process in browser.send("SystemInfo.getProcessInfo")["processInfo"]:
        name = {"renderer": "page", "GPU": "graphics"}.get(process["type"])
        if name:
            out[name] += process["cpuTime"]
    for metric in page.send("Performance.getMetrics")["metrics"]:
        out[metric["name"]] = metric["value"]
    return out


def measure(browser: CDPSession, page: Page, query: str) -> None:
    page.goto(f"{ORIGIN}/dev-checks/session-status.html{query}")
    page.wait_for_selector("[data-session-row]")
    session = page.context.new_cdp_session(page)
    session.send("Performance.enable")
    page.wait_for_timeout(2000)
    before = reading(browser, session)
    page.wait_for_timeout(SECONDS * 1000)
    after = reading(browser, session)
    session.detach()
    spent = {key: after[key] - before[key] for key in before}
    minutes = spent["Timestamp"] / 60
    print(
        f"{'left to the browser' if query else 'in steps':20s}"
        f" page {spent['page'] / minutes:5.1f}  graphics {spent['graphics'] / minutes:5.1f} CPU s/min,"
        f" {spent['RecalcStyleCount'] / spent['Timestamp']:4.0f} style passes/s",
        flush=True,
    )


with sync_playwright() as playwright:
    chromium = playwright.chromium.launch(channel="chromium", args=GPU)
    browser = chromium.new_browser_cdp_session()
    tab = chromium.new_page()
    for _ in range(3):
        measure(browser, tab, "?smooth=1")
        measure(browser, tab, "")
    chromium.close()
