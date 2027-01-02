"""Run with Python Playwright and Chromium against pnpm run dev.

python src/dev/check_chat_links.py [origin]
"""

import sys

from playwright.sync_api import Page, expect, sync_playwright


def check(page: Page) -> None:
    transcript = page.locator("[data-transcript-scroll]")
    reply = transcript.locator('[data-block="reply"]').last
    links = reply.locator("[data-artifact-path]")
    expect(links).to_have_count(3)
    expected = page.evaluate("""async () => {
        const { INLINE_PATHS, INLINE_URL, INLINE_TOKEN } = await import('/src/dev/chatWidthFixtures.ts');
        const { registerArtifactRail } = await import('/src/lib/artifacts.ts');
        navigator.clipboard.writeText = async text => { window.copied = text; };
        window.opens = 0;
        registerArtifactRail(() => window.opens++);
        return [...INLINE_PATHS, INLINE_URL, INLINE_TOKEN];
    }""")
    labels = reply.locator("code, a")
    page.get_by_role("button", name="Full", exact=True).click()
    for panel in ["0", "740"]:
        page.get_by_label("Side panel").fill(panel)
        page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
        width = reply.bounding_box()["width"]
        narrow = panel != "0"
        assert (240 <= width <= 330 if narrow else width > 600), width
        assert transcript.evaluate("el => el.scrollWidth <= el.clientWidth")
        assert labels.all_text_contents() == expected
        lines = labels.evaluate_all("""els => els.map(el => {
            const within = (rects, holder) => {
                const bounds = el.closest(holder).getBoundingClientRect();
                for (const r of rects) {
                    if (r.left < bounds.left - 1 || r.right > bounds.right + 1)
                        throw Error('Outside ' + holder + ': ' + el.textContent);
                }
            };
            const text = document.createRange();
            text.selectNodeContents(el);
            within(text.getClientRects(), '.iris-md');
            // The rounded end of a pill may reach into the margin of the bubble, not out of it.
            within((el.closest('.iris-artifact-link') ?? el).getClientRects(), '.iris-bubble');
            const rects = Array.from(el.getClientRects());
            // A dimmed folder is a rectangle of its own on the same line.
            return new Set(rects.map(r => Math.round(r.top))).size;
        })""")
        if narrow:
            assert min(lines) > 1, lines
        else:
            assert lines[0] == 1, lines
        print(f"Bubble {width}px, lines {lines}")

    reply.scroll_into_view_if_needed()
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    first = labels.first.evaluate("el => el.getClientRects()[0].toJSON()")
    page.mouse.click(first["x"] + 12, first["y"] + 8, button="right")
    page.locator('[data-item="copy-message"]').click()
    copied = page.evaluate("window.copied")
    source, report, long_path, url, token = expected
    assert copied == (
        f"Updated {source} and saved the report to {report}.\n\n"
        f"Also check {long_path}.\n\n{url}\n\n{token}"
    ), repr(copied)
    opened = 0
    for index, link in enumerate(links.all()):
        link.scroll_into_view_if_needed()
        rects = link.evaluate("""el => Array.from(el.getClientRects(),
            r => [r.left, r.right, r.y + r.height / 2])""")
        # Drag across the line breaks. Selection must contain no extra characters or newlines.
        page.mouse.move(rects[-1][1] - 6, rects[-1][2])
        page.mouse.down()
        page.mouse.move(rects[0][0] + 6, rects[0][2], steps=12)
        page.mouse.up()
        selection = page.evaluate("getSelection().toString()")
        assert selection == expected[index], (index, selection, rects)
        assert page.evaluate("window.opens") == opened
        page.evaluate("getSelection().removeAllRanges()")
        for left, right, y in rects:
            x = (left + right) / 2
            page.mouse.click(x, y, button="right")
            expect(page.locator('[data-item="reveal"]')).to_be_visible()
            page.keyboard.press("Escape")
            page.mouse.click(x, y)
            opened += 1
            assert page.evaluate("window.opens") == opened
        for key in ["Enter", "Space"]:
            link.locator("button").press(key)
            opened += 1
            assert page.evaluate("window.opens") == opened

    assert transcript.locator("pre").first.evaluate("""el => {
        el.scrollLeft = 20;
        return el.scrollLeft > 0;
    }""")

if __name__ == "__main__":
    origin = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:1420"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(viewport={"width": 1440, "height": 1050}, reduced_motion="reduce")
        # The fixture installs mock IPC after imports. Enable desktop menus before imports.
        page.add_init_script("window.__TAURI_INTERNALS__ = {}")
        page.set_default_timeout(8000)
        page.goto(f"{origin}/dev-checks/chat-width.html")
        check(page)
        browser.close()
