"""Run with Python Playwright and Chromium against the chat width page under pnpm run dev."""

from playwright.sync_api import Page, sync_playwright


def check(page: Page) -> None:
    box = page.locator("[data-composer] textarea")
    transcript = page.locator("[data-transcript-scroll]")
    box.evaluate("""el => {
        const style = getComputedStyle(el);
        const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
        el.style.height = Math.ceil(3 * parseFloat(style.lineHeight) + padding) + 'px';
        el.style.width = '28ch';
    }""")
    height = box.evaluate("el => el.clientHeight")
    transcript.evaluate("el => el.scrollTop = 100")
    position = transcript.evaluate("el => el.scrollTop")

    def newline(expected: str) -> None:
        box.press("Shift+Enter")
        # Inspect the first frame, before another key can reveal the new line.
        state = box.evaluate("""el => new Promise(resolve => requestAnimationFrame(() => {
            resolve({text: el.value, start: el.selectionStart, end: el.selectionEnd,
                     height: el.clientHeight, scroll: el.scrollTop,
                     overflow: el.scrollHeight - el.clientHeight});
        }))""")
        assert state["text"] == expected, state
        assert state["start"] == state["end"] == len(expected), state
        assert state["height"] == height, state
        assert state["overflow"] > 0 and abs(state["scroll"] - state["overflow"]) <= 1, state
        assert transcript.evaluate("el => el.scrollTop") == position

    for draft, fourth, fifth in [
        ("1. first\n2. second\n3. third", "4. ", "5. "),
        ("- first\n- second\n- third", "- ", "- "),
        ("first\nsecond\nthird", "", ""),
        ("1. 123456789012345 123456789012345\n2. second", "3. ", "4. "),
    ]:
        box.fill(draft)
        assert box.evaluate("el => el.scrollHeight === el.clientHeight"), draft
        draft += "\n" + fourth
        newline(draft)
        page.keyboard.type("next")
        newline(draft + "next\n" + fifth)
        if fifth:
            newline(draft + "next\n")  # Ending the list leaves a visible empty line.

    # The replacement spans all the subsequent numbers. Only the new item should scroll into view.
    draft = "\n".join(f"{i}. item" for i in range(1, 21))
    box.fill(draft)
    box.evaluate("""el => {
        const end = el.value.indexOf('8. item') - 1;
        el.setSelectionRange(end, end);
        el.scrollTop = 4 * parseFloat(getComputedStyle(el).lineHeight);
    }""")
    box.press("Shift+Enter")
    edited = box.input_value()
    assert box.evaluate("el => el.selectionStart") == edited.index("8. \n9. item") + 3
    line_height = box.evaluate("el => parseFloat(getComputedStyle(el).lineHeight)")
    assert abs(box.evaluate("el => el.scrollTop") - 5 * line_height) <= 1
    assert transcript.evaluate("el => el.scrollTop") == position
    box.press("Control+z")
    assert box.input_value() == draft
    box.press("Control+y")
    assert box.input_value() == edited

    # Splitting an item already in view should leave the viewport alone.
    box.evaluate("""el => {
        const end = el.value.indexOf('7. item') - 1;
        el.setSelectionRange(end, end);
        el.scrollTop = 5 * parseFloat(getComputedStyle(el).lineHeight);
    }""")
    before = box.evaluate("el => el.scrollTop")
    box.press("Shift+Enter")
    assert box.evaluate("el => el.scrollTop") == before
    box.press("Enter")
    assert box.input_value() == ""


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            page = browser.new_page()
            page.goto("http://localhost:1420/dev-checks/chat-width.html")
            check(page)
        finally:
            browser.close()
