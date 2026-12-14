"""Run with Python Playwright and Chromium against the activity page under pnpm run dev.

Checks, in a real browser, what jsdom cannot: that an `@model:` pill of a sent message can be
selected with the pointer, that a selection and the clipboard hold the typed token in its line,
and what assistive technology is given to read.

    python src/dev/check_mention_pills.py [http://localhost:1420]
"""

import sys

from playwright.sync_api import Page, sync_playwright

SENT = "[data-block='user'] [data-sent-text]"


def selected(page: Page) -> str:
    return page.evaluate("getSelection().toString()")


def copied(page: Page) -> str:
    page.keyboard.press("Control+C")
    return page.evaluate("navigator.clipboard.readText()").replace("\r\n", "\n")


def clear(page: Page) -> None:
    page.evaluate("getSelection().removeAllRanges()")


def check(page: Page) -> None:
    sent = page.locator(SENT).first
    sent.wait_for()
    sent.scroll_into_view_if_needed()
    pills = sent.locator("[data-model-mention]")
    assert pills.count() >= 2, "the first message should show several pills"
    typed = sent.evaluate("el => el.textContent")
    tokens = pills.evaluate_all("els => els.map(el => el.textContent)")
    names = pills.evaluate_all("els => els.map(el => el.querySelector('[data-name]').dataset.name)")
    assert all(token.startswith("@model:") for token in tokens), tokens

    # The whole message: the typed text, each token in its line, no readable name.
    sent.evaluate("el => getSelection().selectAllChildren(el)")
    assert selected(page) == typed, selected(page)
    assert copied(page) == typed
    assert not any(name in selected(page) for name in names)

    first = pills.nth(0).bounding_box()
    second = pills.nth(1).bounding_box()
    middle = first["y"] + first["height"] / 2

    # A drag that starts and ends inside one pill selects that pill, as its token.
    clear(page)
    page.mouse.move(first["x"] + first["width"] * 0.4, middle)
    page.mouse.down()
    page.mouse.move(first["x"] + first["width"] - 5, middle, steps=6)
    page.mouse.up()
    assert selected(page) == tokens[0], selected(page)
    assert copied(page) == tokens[0]

    # So does a double click on it.
    clear(page)
    page.mouse.dblclick(first["x"] + first["width"] / 2, middle)
    assert selected(page) == tokens[0], selected(page)

    # A drag from the words before the first pill to past the second takes both tokens whole.
    clear(page)
    page.mouse.move(first["x"] - 60, middle)
    page.mouse.down()
    page.mouse.move(second["x"] + second["width"] + 3, second["y"] + second["height"] / 2, steps=10)
    page.mouse.up()
    text = selected(page)
    assert tokens[0] in text and tokens[1] in text, text
    assert text in typed, text
    assert copied(page) == text

    # The selected pill shows the highlight over its whole width: the token is laid over it.
    box = pills.nth(0).evaluate(
        """el => {
            const pill = el.getBoundingClientRect();
            const token = el.querySelector('.iris-mention-token').getBoundingClientRect();
            return [pill.width, token.width, pill.height, token.height];
        }"""
    )
    assert abs(box[0] - box[1]) < 1 and abs(box[2] - box[3]) < 1, box
    assert pills.nth(0).evaluate("el => getComputedStyle(el.querySelector('.iris-mention-token')).color") in (
        "rgba(0, 0, 0, 0)",
        "transparent",
    )
    # Nothing in a pill is a flex, grid or block box, which would break the copied line.
    displays = pills.nth(0).evaluate(
        "el => [el, ...el.querySelectorAll('*:not(svg *)')].filter(n => !n.matches('.iris-mention-token'))"
        ".map(n => getComputedStyle(n).display)"
    )
    assert all(display in ("inline", "inline-block") for display in displays), displays
    assert displays.count("inline-block") == 1, displays  # the drawing of the logo, an inline image

    # Assistive technology: text in the sentence, the name with its lab, no picture and no token.
    clear(page)
    session = page.context.new_cdp_session(page)
    session.send("Accessibility.enable")
    root = session.send("DOM.getDocument", {"depth": 0})["root"]["nodeId"]
    node = session.send("DOM.querySelector", {"nodeId": root, "selector": SENT})["nodeId"]
    tree = session.send("Accessibility.getPartialAXTree", {"nodeId": node, "fetchRelatives": False})
    backend = session.send("DOM.describeNode", {"nodeId": node})["node"]["backendNodeId"]
    nodes = session.send("Accessibility.queryAXTree", {"backendNodeId": backend, "role": "StaticText"})["nodes"]
    read = " ".join(n["name"]["value"].strip() for n in nodes if not n.get("ignored"))
    assert not any(n["role"]["value"] in ("image", "img") for n in tree["nodes"] if not n.get("ignored")), tree
    assert "@model:google" not in read and "@model:anthropic" not in read, read
    for name in names:
        assert name in read, (name, read)
    assert "Anthropic" in read and "Google" in read, read
    print("read as:", " ".join(read.split()))


def check_composer(page: Page) -> None:
    box = page.locator("[data-composer] textarea")
    editor = page.locator('[data-composer] [role="textbox"]')
    pills = editor.locator("[data-model-mention]")
    box.fill("Ask @gemini")
    box.press("Tab")
    editor.wait_for()
    assert pills.count() == 1
    assert pills.first.get_attribute("data-model-mention") == "google/gemini-4-neon"
    assert editor.evaluate("el => el === document.activeElement")
    page.keyboard.press("Backspace")  # separator
    assert not page.locator("[data-mention-palette]").count()
    page.keyboard.press("Backspace")  # whole pill
    assert box.is_visible() and box.input_value() == "Ask "
    assert box.evaluate("el => el === document.activeElement")

    page.keyboard.type("@gemini")
    page.locator('[data-mention-index="0"]').click()
    page.keyboard.type("and @opus")
    page.keyboard.press("Enter")
    page.keyboard.type("to review.")
    page.keyboard.press("Shift+Enter")
    page.keyboard.type("Keep @model:unknown plain.")
    page.keyboard.press("Escape")
    expected = ("Ask @model:google/gemini-4-neon and @model:anthropic/claude-opus-5-5 "
                "to review.\nKeep @model:unknown plain.")
    assert editor.text_content() == expected, editor.text_content()
    assert pills.count() == 2
    page.keyboard.press("Control+a")
    assert copied(page) == expected
    page.keyboard.press("ArrowRight")
    page.keyboard.press("Enter")
    box.wait_for()
    assert box.input_value() == ""
    sent = page.locator(SENT).last
    assert sent.text_content() == expected, sent.text_content()
    assert sent.locator("[data-model-mention]").count() == 2


if __name__ == "__main__":
    origin = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:1420"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        context = browser.new_context(permissions=["clipboard-read", "clipboard-write"])
        page = context.new_page()
        page.goto(f"{origin}/dev-checks/activity-stream.html")
        check(page)
        check_composer(page)
        browser.close()
    print("mention pills: ok")
