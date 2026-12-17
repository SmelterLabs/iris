"""Run against pnpm run dev with Python Playwright and Chromium.

python src/dev/check_live_reasoning.py [origin] [optional screenshot directory]

Plays the streamed reasoning run of the activity stream page and checks what jsdom cannot
lay out: the reasoning block wraps, stays under its height cap at two text sizes and on a
phone-sized window, follows its end, stops following after a scroll up, goes back to one
line when a tool call follows, and never moves the transcript under a reader.
"""

import sys
from pathlib import Path

from playwright.sync_api import Page, expect, sync_playwright

BOX = "[data-reasoning-box]"
LIVE_BOX = '[data-reasoning-box][data-live="true"]'

GEOMETRY = """el => ({
    top: el.scrollTop,
    height: el.clientHeight,
    full: el.scrollHeight,
    width: el.clientWidth,
    wide: el.scrollWidth,
    outer: el.getBoundingClientRect().height,
    rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
    scale: parseFloat(getComputedStyle(el).getPropertyValue('--iris-text-scale')) || 1,
    following: el.dataset.following,
    italic: getComputedStyle(el).fontStyle,
})"""


def play(page: Page, text_size: str, speed: str = "normal") -> None:
    page.get_by_role("button", name="Reset").click()
    page.locator('[data-check-control="text-size"]').select_option(label=text_size)
    page.get_by_label("Speed").select_option(label=speed)
    page.get_by_role("button", name="Play streamed reasoning").click()


def check_live(page: Page, text_size: str, cap_rem: float, shots: Path | None, name: str) -> None:
    play(page, text_size)
    transcript = page.locator("[data-transcript-scroll]")
    box = page.locator(LIVE_BOX)
    expect(box).to_be_visible(timeout=15000)
    expect(box).to_have_attribute("data-scrollable", "true", timeout=15000)
    expect(box).to_have_attribute("role", "group")
    expect(box).to_have_attribute("aria-label", "Reasoning, still arriving")
    expect(box).to_have_attribute("tabindex", "0")
    expect(page.locator(BOX)).to_have_count(1)

    g = box.evaluate(GEOMETRY)
    print(name, g, flush=True)
    assert g["wide"] <= g["width"] + 1, "the reasoning block scrolls sideways"
    assert g["outer"] <= cap_rem * g["rem"] * g["scale"] + 1, "the reasoning block is taller than its cap"
    assert g["italic"] == "italic"
    # It follows its end while text arrives.
    assert g["full"] - g["top"] - g["height"] <= 12
    assert g["following"] == "true"
    before = g["full"]
    page.wait_for_function("([sel, n]) => document.querySelector(sel)?.scrollHeight > n", arg=[LIVE_BOX, before + 30])
    g = box.evaluate(GEOMETRY)
    assert g["full"] - g["top"] - g["height"] <= 12, "the block did not follow new text"
    if shots:
        page.locator(".iris-activity").last.screenshot(path=shots / f"{name}-live.png")

    # A scroll up inside the block stops following; new text moves neither it nor the transcript.
    box.evaluate("el => { el.scrollTop = 10; }")
    expect(box).to_have_attribute("data-following", "false")
    chat_top = transcript.evaluate("el => el.scrollTop")
    page.wait_for_function("([sel, n]) => document.querySelector(sel)?.scrollHeight > n", arg=[LIVE_BOX, g["full"] + 30])
    assert box.evaluate("el => el.scrollTop") == 10
    assert transcript.evaluate("el => el.scrollTop") == chat_top
    # Back at the end, it follows again.
    box.evaluate("el => { el.scrollTop = el.scrollHeight; }")
    expect(box).to_have_attribute("data-following", "true")

    # A tool call follows: the step is one line again and nothing is left open.
    expect(page.locator(".iris-activity-name").first).to_be_visible(timeout=30000)
    expect(page.locator(BOX)).to_have_count(0)
    first = page.locator('[data-activity-item="reasoning"]').first
    expect(first.locator("button")).to_have_attribute("aria-expanded", "false")
    line = first.locator(".iris-activity-line").evaluate(
        "el => ({ height: el.getBoundingClientRect().height, font: parseFloat(getComputedStyle(el).fontSize) })"
    )
    assert line["height"] <= line["font"] * 1.55 + 3, "a settled reasoning step takes more than one row"

    # The second step opens by itself; the first stays one line.
    expect(page.locator(LIVE_BOX)).to_be_visible(timeout=30000)
    expect(page.locator(BOX)).to_have_count(1)
    expect(page.locator('[data-activity-item="reasoning"]')).to_have_count(2)
    if shots:
        page.locator(".iris-activity").last.screenshot(path=shots / f"{name}-second-step.png")

    # The turn ends: one summary line, and a click on a step opens the same block.
    expect(page.get_by_role("button", name="Play streamed reasoning")).to_be_enabled(timeout=60000)
    expect(page.locator(BOX)).to_have_count(0)
    page.get_by_role("button", name="Run check").click()
    expect(page.locator("[data-verdict]")).to_have_attribute("data-verdict", "pass")


def check_reader_is_not_moved(page: Page) -> None:
    """A reader scrolled up in the transcript stays where they are through a whole run."""
    play(page, "100%", "4x")
    transcript = page.locator("[data-transcript-scroll]")
    expect(page.locator(LIVE_BOX)).to_be_visible(timeout=15000)
    transcript.evaluate("el => { el.scrollTop = 40; el.dispatchEvent(new Event('scroll')); }")
    anchor = "el => el.querySelector('[data-block]').getBoundingClientRect().top"
    top = transcript.evaluate(anchor)
    expect(page.locator(".iris-activity-name").first).to_be_visible(timeout=30000)
    assert abs(transcript.evaluate(anchor) - top) < 1, "the transcript moved when the step collapsed"
    expect(page.get_by_role("button", name="Play streamed reasoning")).to_be_enabled(timeout=60000)
    assert abs(transcript.evaluate(anchor) - top) < 1, "the transcript moved during the run"


def check_close_while_live(page: Page) -> None:
    """The user can close the block of the step that is arriving, and open it again."""
    play(page, "100%", "half")
    line = page.locator("[data-live-reasoning] button")
    expect(page.locator(LIVE_BOX)).to_have_attribute("data-scrollable", "true", timeout=30000)
    expect(line).to_contain_text("Thinking")
    line.click()
    expect(page.locator(BOX)).to_have_count(0)
    expect(line).to_have_attribute("aria-expanded", "false")
    # Closed, the line follows the newest words.
    assert line.locator(".iris-activity-summary").inner_text().strip().startswith("…")
    line.click()
    expect(page.locator(LIVE_BOX)).to_be_visible()
    page.get_by_role("button", name="Reset").click()


def check_finished(page: Page, shots: Path | None) -> None:
    """After the run: a click on a folded step opens the block at its first line."""
    summary = page.locator("[data-activity-summary]").last
    turn = page.locator("[data-turn]").last
    turn.locator("[data-activity-summary]").first.click()
    step = turn.locator('[data-activity-item="reasoning"]').first
    step.locator("button").click()
    box = step.locator(BOX)
    expect(box).to_be_visible()
    expect(box).to_have_attribute("aria-label", "Reasoning")
    expect(box).to_have_attribute("data-live", "false")
    g = box.evaluate(GEOMETRY)
    print("finished", g, flush=True)
    assert g["top"] == 0 and g["full"] > g["height"]
    assert g["wide"] <= g["width"] + 1
    # Keyboard: the block takes the focus and the arrow keys scroll it.
    box.focus()
    page.keyboard.press("PageDown")
    page.wait_for_function("el => el.scrollTop > 0", arg=box.element_handle())
    if shots:
        turn.screenshot(path=shots / "finished-opened.png")
    step.locator("button").click()
    expect(step.locator(BOX)).to_have_count(0)
    del summary


def main() -> None:
    origin = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "http://localhost:1420"
    shots = Path(sys.argv[2]) if len(sys.argv) > 2 else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1280, "height": 860})
        page.goto(f"{origin}/dev-checks/activity-stream.html")
        check_live(page, "100%", 9, shots, "default")
        check_finished(page, shots)
        check_live(page, "160%", 9, shots, "enlarged")
        check_reader_is_not_moved(page)
        check_close_while_live(page)
        page.close()

        # A phone-sized window with reduced motion: a shorter block, and still no jump.
        phone = browser.new_page(viewport={"width": 384, "height": 832}, reduced_motion="reduce")
        phone.goto(f"{origin}/dev-checks/activity-stream.html")
        check_live(phone, "100%", 7, shots, "phone")
        browser.close()
    print("live reasoning check passed")


if __name__ == "__main__":
    main()
