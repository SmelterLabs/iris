"""Exercise the real chat and Chromium media controls with a generated MP4.

Run pnpm run dev, then python src/dev/check_chat_media.py [origin].
Requires Python Playwright, Chromium and ffmpeg with libx264.
"""

import base64
import subprocess
import sys

from playwright.sync_api import Page, expect, sync_playwright


def check(page: Page) -> None:
    clip = subprocess.check_output([
        "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=10",
        "-t", "15", "-c:v", "libx264", "-crf", "32", "-movflags", "frag_keyframe+empty_moov",
        "-f", "mp4", "pipe:1",
    ])
    reset = page.get_by_role("button", name="Reset", exact=True)
    expect(reset).to_be_visible()
    # Replace only the dev page's mock history and media responses. Never use a gateway.
    page.evaluate(r"""url => {
        const mock = window.__TAURI_INTERNALS__;
        const invoke = mock.invoke;
        window.requests = [];
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 240;
        canvas.getContext('2d').fillRect(0, 0, 160, 240);
        const picture = canvas.toDataURL();
        const text = [1, 2, 3, 4, 5].map(i => 'MEDIA:/demo/' + i + '.mp4').join('\n\n');
        mock.invoke = async (command, args) => {
            if (command === 'get_session_messages')
                return {data: [
                    {id: 1, role: 'assistant', content: text},
                    {id: 2, role: 'user', content: [{type: 'input_image', image_url: picture}]},
                ]};
            if (command !== 'resolve_inline_media') return invoke(command, args);
            const name = args.path.split('/').pop();
            requests.push(name);
            if (['2.mp4','5.mp4'].includes(name))
                return {name, status: 'unavailable', reason: 'Exceeds 25 MB'};
            return {name, status: 'ok', kind: 'video', dataUrl: url};
        };
    }""", "data:video/mp4;base64," + base64.b64encode(clip).decode())
    reset.click()
    expect(page.locator(".iris-media-unavailable")).to_have_count(2)
    expect(page.locator("video")).to_have_count(3)
    page.wait_for_function("Array.from(document.querySelectorAll('video')).every(v => v.readyState >= 1)")
    page.evaluate("""() => {
        window.players = Array.from(document.querySelectorAll('video'));
        window.player = players[0];
        window.eventsSeen = [];
        for (const type of ['play', 'pause', 'loadstart', 'emptied'])
            for (const video of players) video.addEventListener(type, () => eventsSeen.push(type));
        window.transcript = document.querySelector('[data-transcript-scroll]');
        transcript.scrollTop = 50;
        player.currentTime = 2;
    }""")
    page.wait_for_function("!player.seeking && player.currentTime >= 2")
    expect(page.get_by_role("button", name="Jump to latest")).to_be_visible()
    page.evaluate("window.heightBefore = transcript.scrollHeight")
    video = page.locator("video").first
    video.click(position={"x": 120, "y": 140})
    viewer = page.locator("dialog video")
    expect(viewer).to_be_focused()
    assert page.evaluate("player.paused && player === document.querySelector('dialog video')")
    assert page.evaluate("transcript.scrollHeight === heightBefore && transcript.scrollTop === 50")
    page.keyboard.down("Space")
    page.keyboard.down("Space")  # held key
    page.keyboard.up("Space")
    page.wait_for_function("player.currentTime > 2.1")
    page.keyboard.press("Escape")
    expect(viewer).to_have_count(0)
    expect(video).to_be_focused()
    page.keyboard.press("Space")
    page.wait_for_function("player.paused")
    position = page.evaluate("player.currentTime")
    for _ in range(5):
        reset.evaluate("button => button.click()")
        assert page.evaluate("transcript.scrollTop === 50")
    video.click(position={"x": 120, "y": 140})
    page.get_by_role("button", name="Exit fullscreen").click()
    expect(video).to_be_focused()
    assert page.evaluate("player.currentTime") == position
    assert page.evaluate("players.every(v => transcript.contains(v)) && transcript.scrollTop === 50")
    assert page.evaluate("requests.length") == 5
    composer = page.locator("[data-composer] textarea")
    composer.focus()
    page.keyboard.press("Space")
    expect(composer).to_have_value(" ")
    assert page.evaluate("eventsSeen") == ["play", "pause"]

    picture = page.locator("[data-sent-pictures] button")
    picture.click()
    image = page.locator("dialog img")
    expect(image).to_be_visible()
    assert image.evaluate("img => getComputedStyle(img).objectFit === 'contain'")
    page.keyboard.press("Escape")
    expect(picture).to_be_focused()


if __name__ == "__main__":
    origin = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:1420"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(viewport={"width": 1400, "height": 1100})
        page.goto(f"{origin}/dev-checks/activity-stream.html")
        check(page)
        browser.close()
        print("Chat media passed")
