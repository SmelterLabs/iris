"""Run against pnpm run dev with Python Playwright and Chromium.

python src/dev/check_chat_fences.py [origin] [optional screenshot directory]
"""

import sys
from pathlib import Path

from playwright.sync_api import Page, expect, sync_playwright


def check(page: Page, shots: Path | None) -> None:
    play = page.get_by_role("button", name="Play fenced blocks")
    page.get_by_label("Speed").select_option(label="4x")
    play.click()
    transcript = page.locator("[data-transcript-scroll]")
    reply = transcript.locator('[data-block="reply"]').last
    blocks = reply.locator(".iris-code-block")
    review, short, code = (blocks.nth(i) for i in range(3))

    review_lines = [
        f"  Paragraph {i + 1}: " + ("Give the source for the estimate." if i % 2 else "Lead with the result.")
        for i in range(80)
    ]
    full_review = "\n".join(review_lines + ["", "  End of review.  "])

    def measure():
        height = transcript.evaluate("el => el.clientHeight")
        sizes = reply.evaluate("el => Array.from(el.querySelectorAll('.iris-code-block'), b => b.offsetHeight)")
        print(height, sizes, flush=True)
        for size in sizes:
            assert size <= height / 2 + 1
        assert abs(sizes[0] - height / 2) <= 1
        return height

    expect(review).to_contain_text("Paragraph 45", timeout=30000)
    expect(play).to_be_disabled()
    measure()
    # A new delta replaces the Markdown HTML while the reader is partway down.
    reply.evaluate("""el => {
        const body = el.querySelector('.iris-code-block pre');
        body.focus();
        body.scrollTop = 120;
    }""")
    expect(review).to_contain_text("Paragraph 70", timeout=30000)
    assert reply.evaluate("el => el.querySelector('.iris-code-block pre').scrollTop") == 120
    assert reply.evaluate("el => el.querySelector('.iris-code-block pre') === document.activeElement")
    expect(code).to_contain_text("value20", timeout=30000)
    # Perform both actions within a single render while subsequent code is arriving.
    reply.evaluate("""el => {
        const body = el.querySelector('.iris-code-block pre');
        body.scrollTop = body.scrollHeight;
        el.querySelector('.iris-code-copy').click();
    }""")
    assert page.evaluate("navigator.clipboard.readText()").replace("\r\n", "\n") == full_review
    expect(play).to_be_disabled()
    measure()
    expect(play).to_be_enabled(timeout=30000)
    expect(code).to_contain_text("value79")
    expect(code.locator(".hljs-keyword").first).to_be_attached()
    expect(reply.locator("p code")).to_have_text("value")
    height = measure()
    small = short.evaluate("el => el.offsetHeight")
    assert small < height / 3
    page.set_viewport_size({"width": 1100, "height": 740})
    resized = measure()
    assert resized < height
    composer = page.locator("[data-composer] textarea")
    composer.evaluate("el => el.style.height = '155px'")
    page.wait_for_function("(h) => document.querySelector('[data-transcript-scroll]').clientHeight < h", arg=resized)
    assert measure() < resized
    assert short.evaluate("el => el.offsetHeight") == small
    composer.evaluate("el => el.style.height = ''")
    page.set_viewport_size({"width": 1200, "height": 900})

    source = [f"\tconst value{i} = {i};" for i in range(80)]
    for block, expected, name in [
        (review, full_review, "01-review-bottom"),
        (short, "  value  ", "02-short-text"),
        (code, "\n".join(source + ["// " + "long line " * 24]), "03-highlighted-code"),
    ]:
        block.evaluate("el => el.scrollIntoView({block:'center'})")
        body = block.locator("pre")
        copy = block.locator(".iris-code-copy")
        if block is not short:
            assert abs(block.evaluate("el => el.offsetHeight") - measure() / 2) <= 1
            copy.focus()
            page.keyboard.press("Tab")
            expect(body).to_be_focused()
            page.keyboard.press("End")
            page.wait_for_function("el => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 1",
                                   arg=body.element_handle(), timeout=3000)
            expect(copy).to_be_in_viewport(ratio=1)
        if block is code:
            body.evaluate("el => el.scrollLeft = el.scrollWidth")
            assert body.evaluate("el => el.scrollLeft") > 0
            body.evaluate("el => el.scrollLeft = 0")
        copy.click()
        expect(copy).to_have_text("Copied!")
        actual = page.evaluate("navigator.clipboard.readText()").replace("\r\n", "\n")
        assert actual == expected, (repr(actual[-80:]), repr(expected[-80:]))
        if shots:
            shots.mkdir(exist_ok=True, parents=True)
            block.screenshot(path=shots / f"{name}.png")
    review.evaluate("el => el.scrollIntoView({block:'center'})")
    body = review.locator("pre")
    box = body.bounding_box()
    x, y = box["x"] + 12, box["y"] + 40
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 160, y, steps=8)
    page.mouse.up()
    selection = page.evaluate("getSelection().toString()")
    assert "Paragraph" in selection, repr(selection)
    before = transcript.evaluate("el => el.scrollTop")
    page.mouse.wheel(0, 160)
    page.wait_for_function("(top) => document.querySelector('[data-transcript-scroll]').scrollTop > top",
                           arg=before, timeout=3000)
    print("Chat fences passed")


if __name__ == "__main__":
    origin = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:1420"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(timeout=90000)
        page = browser.new_page(permissions=["clipboard-read", "clipboard-write"],
                                viewport={"width": 1200, "height": 900})
        page.goto(f"{origin}/dev-checks/activity-stream.html")
        check(page, Path(sys.argv[2]) if len(sys.argv) > 2 else None)
        browser.close()
