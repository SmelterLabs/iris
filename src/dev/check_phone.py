"""The phone check: opens the real interface at phone sizes and measures every state.

    python src/dev/check_phone.py                         everything, one to two minutes
    python src/dev/check_phone.py --only 'nav-*,chat-end'  some states
    python src/dev/check_phone.py --profile landscape      one size
    python src/dev/check_phone.py --desktop                also the desktop picture of each state

Needs Python Playwright with Chromium and the frontend dependencies (`pnpm install`). It builds and
serves its own copy of the page; `--origin` uses a development server that already runs instead.

It fails when a state cannot be reached, and on: a page wider than the screen, a control outside
the screen, a control cut off by what holds it, a touch target under 44 px, a sideways scroller
that is not listed in SIDEWAYS_SCROLLERS, and a text field under 16 px (a phone zooms the page when
it is tapped). Pictures, `findings.json` and `index.html` (every size beside the desktop) go to
`--out`.
"""

from __future__ import annotations

import argparse
import fnmatch
import html
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter, defaultdict
from dataclasses import dataclass
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import Browser, Error, sync_playwright

from phone_states import STATES, Iris, State

ROOT = Path(__file__).resolve().parents[2]
PAGE = "/dev-checks/phone.html"


@dataclass(frozen=True)
class Profile:
    width: int
    height: int
    query: str = ""
    phone: bool = True
    #: The height left when the keyboard is up; only states with a text field in use run.
    keyboard: int | None = None
    #: Limits the size to the states it can change, by the start of their names.
    states: tuple[str, ...] = ("",)

    def covers(self, state: State) -> bool:
        return (
            state.name.startswith(self.states)
            and (state.typing or not self.keyboard)
            and (self.phone or not state.phone_only)
        )


# The chat text size reaches the chat, the sidebar and the workers, not Settings or Schedules.
PROFILES = {
    "small": Profile(360, 800),
    "large": Profile(412, 915, "theme=morning"),
    "landscape": Profile(800, 360),
    "big-text": Profile(360, 800, "text=150", states=("nav-", "chat-", "rail-agents")),
    "keyboard": Profile(360, 800, keyboard=480),
    "desktop": Profile(1440, 900, phone=False),
}
ANDROID = (
    "Mozilla/5.0 (Linux; Android 15; Phone) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/140.0.0.0 Mobile Safari/537.36"
)
#: What may scroll sideways inside a page that does not, and why.
SIDEWAYS_SCROLLERS = {
    ".iris-md pre": "code keeps its lines",
    ".iris-md .iris-table-wrap": "a wide table keeps its columns",
    "[data-artifact-view]": "source text and diffs keep their lines",
    ".iris-overflow-scroller": "chips in one row, faded at an edge that has more",
    "[data-compare-grid]": "answers side by side, one column at a time",
    '[role="tablist"]': "tabs in one row",
}

MEASURE = r"""
({ width, height, scrollers }) => {
  const CONTROLS = 'button, a[href], input:not([type=hidden]):not([type=file]), textarea, select, summary, ' +
    '[role=button], [role=tab], [role=menuitem], [role=option], [role=radio], [role=switch], [role=checkbox], ' +
    '[contenteditable=""], [contenteditable=true], [contenteditable=plaintext-only]';
  const TARGET = 43.5;
  const found = [];
  const name = (el) => {
    const label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || el.title || '';
    return `${el.tagName.toLowerCase()} "${label.trim().replace(/\s+/g, ' ').slice(0, 60)}"`;
  };
  const holder = (el) => {
    for (let at = el; at && at !== document.body; at = at.parentElement) {
      const mark = Object.keys(at.dataset)[0];
      if (mark) return `[data-${mark.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}]`;
    }
    return el.className?.toString().split(' ')[0] || el.tagName.toLowerCase();
  };
  const add = (kind, el, detail) => found.push({ kind, what: name(el), where: holder(el), detail });
  const shown = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !el.closest('[inert]');
  const round = Math.round;

  if (innerWidth > width + 1 || document.documentElement.scrollWidth > width + 1)
    found.push({ kind: 'page-overflow', what: 'page', where: 'page',
      detail: `${Math.max(innerWidth, document.documentElement.scrollWidth)} px wide on a ${width} px screen` });

  for (const el of document.querySelectorAll('body *')) {
    if (el.scrollWidth <= el.clientWidth + 1 || el.clientWidth === 0) continue;
    const flow = getComputedStyle(el).overflowX;
    if ((flow !== 'auto' && flow !== 'scroll') || !shown(el) || el.matches('input, textarea')) continue;
    if (!scrollers.some((selector) => el.matches(selector)))
      add('sideways-scroller', el, `${el.scrollWidth} px of content in ${el.clientWidth} px`);
  }

  for (const el of document.querySelectorAll(CONTROLS)) {
    if (!shown(el)) continue;
    const box = el.matches('input[type=checkbox], input[type=radio]') ? (el.closest('label') ?? el) : el;
    const full = box.getBoundingClientRect();
    if (full.width < 2 || full.height < 2) continue;
    // What is left of it after everything that holds it: a holder that scrolls only hides it
    // for now, one that does not cuts it off.
    const seen = { left: full.left, top: full.top, right: full.right, bottom: full.bottom };
    const lost = { x: 0, y: 0, by: null };
    const cut = (edge, scrollsX, scrollsY, by) => {
      const x = Math.max(0, edge.left - seen.left) + Math.max(0, seen.right - edge.right);
      const y = Math.max(0, edge.top - seen.top) + Math.max(0, seen.bottom - edge.bottom);
      if (x > 1 && !scrollsX) { lost.x += x; lost.by ??= by; }
      if (y > 1 && !scrollsY) { lost.y += y; lost.by ??= by; }
      seen.left = Math.max(seen.left, edge.left); seen.right = Math.min(seen.right, edge.right);
      seen.top = Math.max(seen.top, edge.top); seen.bottom = Math.min(seen.bottom, edge.bottom);
      return seen.right > seen.left && seen.bottom > seen.top;
    };
    let visible = true, away = false;
    for (let at = box; visible; ) {
      const place = getComputedStyle(at).position;
      if (place === 'fixed') break;
      at = place === 'absolute' ? at.offsetParent : at.parentElement;
      if (!at || at === document.body || at === document.documentElement) break;
      const style = getComputedStyle(at);
      if (style.display === 'contents') continue;
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const r = at.getBoundingClientRect();
      const scrolls = (flow, size, room) => (flow === 'auto' || flow === 'scroll') && size > room;
      const sideways = scrolls(style.overflowX, at.scrollWidth, at.clientWidth);
      const down = scrolls(style.overflowY, at.scrollHeight, at.clientHeight);
      visible = cut(r, sideways, down, holder(at));
      away = !visible && (sideways || down);
    }
    if (away) {
      // Scrolled out of view: only its size can be told.
    } else if (lost.x || lost.y) {
      add('clipped', el, `${round(lost.x || lost.y)} px of its ${lost.x ? 'width' : 'height'} cut off by ${lost.by}`);
    } else if (visible && !cut({ left: 0, top: 0, right: width, bottom: height }, false, false, 'screen') || (visible && lost.by === 'screen')) {
      add('off-screen', el, `at ${round(full.left)},${round(full.top)}, ${round(full.width)} x ${round(full.height)} px`);
    }

    // A link inside a sentence is as tall as its line, and so is the line number of a diff.
    const inSentence =
      (getComputedStyle(el).display === 'inline' && el.closest('p, li, td, .iris-md')) || el.matches('.iris-diff-numbers');
    if (!inSentence && (full.width < TARGET || full.height < TARGET)) {
      const x = (full.left + full.right) / 2, y = (full.top + full.bottom) / 2;
      const answers = (px, py) => { const hit = document.elementFromPoint(px, py); return hit && box.contains(hit); };
      // A panel that is open for now covers only a part of what is around the control.
      const panel = (at) => at?.closest('.iris-float') ?? null;
      const reaches = (px, py) => {
        const over = panel(document.elementFromPoint(px, py));
        return answers(px, py) || (over !== null && over !== panel(el));
      };
      // Behind an open dialog or drawer nothing can be touched; the state without it is measured.
      const inView = x >= 0 && y >= 0 && x < width && y < height;
      if (inView && !away && !answers(x, y)) continue;
      // It may answer to touches around it. Out of view only the size of that area can be told.
      const around = getComputedStyle(el, '::after');
      if ((!inView || away) && around.position === 'absolute' &&
        parseFloat(around.width) >= TARGET && parseFloat(around.height) >= TARGET) continue;
      const wide = full.width >= TARGET || (reaches(x - 21.5, y) && reaches(x + 21.5, y));
      const tall = full.height >= TARGET || (reaches(x, y - 21.5) && reaches(x, y + 21.5));
      if (!wide || !tall) add('small-target', el, `${round(full.width)} x ${round(full.height)} px`);
    }
    if (el.matches('input:not([type=checkbox], [type=radio], [type=range], [type=color]), textarea, select, [contenteditable]')) {
      const size = parseFloat(getComputedStyle(el).fontSize);
      if (size < 16) add('small-field', el, `${size} px text`);
    }
  }
  const unique = new Map(found.map((entry) => [`${entry.kind}|${entry.what}|${entry.where}`, entry]));
  return [...unique.values()];
}
"""


BUILD = """
import { build } from 'vite';
await build({
  logLevel: 'error',
  build: { outDir: process.argv[1], emptyOutDir: true, rolldownOptions: { input: 'dev-checks/phone.html' } },
});
"""


def build_page(folder: Path) -> None:
    """Bundle the check's page, so that opening it hundreds of times is quick."""
    node = shutil.which("node")
    if not node or not (ROOT / "node_modules" / "vite").exists():
        sys.exit("Node and the frontend dependencies are needed: run `pnpm install` first.")
    subprocess.run([node, "--input-type=module", "-e", BUILD, str(folder)], cwd=ROOT, check=True)


class Files(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript"}

    def end_headers(self) -> None:
        # Bundled files carry a hash in their name, so a browser may keep them.
        if "/assets/" in self.path:
            self.send_header("Cache-Control", "max-age=3600, immutable")
        super().end_headers()

    def log_message(self, *_args) -> None:
        pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # Several browsers ask at once; the default queue of 5 refuses some of them.
    request_queue_size = 128

    def handle_error(self, request, client_address) -> None:
        """A closed page drops its connections; that is no news."""
        if not isinstance(sys.exc_info()[1], ConnectionError):
            super().handle_error(request, client_address)


def serve(folder: Path) -> tuple[ThreadingHTTPServer, str]:
    server = Server(("127.0.0.1", 0), partial(Files, directory=str(folder)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_port}"


def check_head() -> None:
    """The check is worth nothing if its page is laid out by another viewport rule."""
    lines = [
        re.search(r'<meta name="viewport"[^>]*>', (ROOT / path).read_text(encoding="utf-8"))
        for path in ("index.html", "dev-checks/phone.html")
    ]
    if not all(lines) or lines[0][0] != lines[1][0]:
        sys.exit("dev-checks/phone.html and index.html have different viewport lines.")


def capture(
    browser: Browser, contexts: dict, origin: str, names: tuple[str, ...], state: State, out: Path
) -> list[dict]:
    """Open a state once and look at it in each of `names`, which differ in height only."""
    first = PROFILES[names[0]]
    if names[0] not in contexts:
        contexts[names[0]] = browser.new_context(
            viewport={"width": first.width, "height": first.height},
            is_mobile=first.phone,
            has_touch=first.phone,
            device_scale_factor=1.5 if first.phone else 1,
            reduced_motion="reduce",
            user_agent=ANDROID if first.phone else None,
        )
    page = contexts[names[0]].new_page()
    page.set_default_timeout(10_000)
    findings: list[dict] = []

    def add(profile: str, kind: str, what: str, where: str = "", detail: str = "") -> None:
        entry = {"kind": kind, "what": what, "where": where, "detail": detail}
        findings.append({"state": state.name, "profile": profile, "stage": state.stage, **entry})

    page.on("pageerror", lambda error: add(names[0], "page-error", str(error)[:200]))
    try:
        page.goto(f"{origin}{PAGE}?{first.query}&scene={state.scene}")
        page.locator("[data-composer], [data-no-chat]").first.wait_for(timeout=30_000)
        if not page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--accent')"):
            raise Error("the page came without its stylesheet")
        page.evaluate("document.fonts.ready")
        page.wait_for_timeout(150)
        try:
            state.open(Iris(page, first.phone))
        except Error as error:
            add(names[0], "not-reached", state.name, detail=error.message.splitlines()[0])
        for name in names:
            profile = PROFILES[name]
            height = profile.keyboard or profile.height
            if profile.keyboard:
                page.set_viewport_size({"width": profile.width, "height": height})
            page.wait_for_timeout(150)
            page.screenshot(path=out / f"{state.name}--{name}.png")
            if profile.phone:
                size = {"width": profile.width, "height": height, "scrollers": list(SIDEWAYS_SCROLLERS)}
                for found in page.evaluate(MEASURE, size):
                    add(name, **found)
    except Error as error:
        add(names[0], "not-reached", state.name, detail=error.message.splitlines()[0])
    finally:
        page.close()
    return findings


def plan(profiles: list[str], states: list[State]) -> list[tuple[tuple[str, ...], State]]:
    """What to open. The keyboard comes up over a page of the small size, so they share one."""
    tasks = []
    for state in states:
        names = [name for name in profiles if PROFILES[name].covers(state)]
        if "small" in names and "keyboard" in names:
            names = [name for name in names if name not in ("small", "keyboard")]
            tasks.append((("small", "keyboard"), state))
        tasks += [((name,), state) for name in names]
    return tasks


def run(tasks: list[tuple[tuple[str, ...], State]], origin: str, jobs: int, out: Path) -> list[dict]:
    waiting: queue.SimpleQueue = queue.SimpleQueue()
    for task in tasks:
        waiting.put(task)
    findings: list[dict] = []
    crashes: list[BaseException] = []

    def work() -> None:
        # One browser per thread: Playwright's objects belong to the thread that made them.
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch()
                contexts: dict = {}
                while True:
                    try:
                        names, state = waiting.get_nowait()
                    except queue.Empty:
                        break
                    found = capture(browser, contexts, origin, names, state, out)
                    if any(finding["kind"] == "not-reached" for finding in found):
                        # A busy computer can be too slow once; a state that is gone fails twice.
                        found = capture(browser, contexts, origin, names, state, out)
                    findings.extend(found)
                browser.close()
        except BaseException as error:  # noqa: BLE001 - reported by the caller
            crashes.append(error)

    threads = [threading.Thread(target=work) for _ in range(min(jobs, len(tasks)))]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    if crashes:
        raise crashes[0]
    return findings


def write_page(states: list[State], profiles: list[str], findings: list[dict], out: Path) -> None:
    by_state = defaultdict(list)
    for finding in findings:
        by_state[finding["state"]].append(finding)
    rows = []
    for state in states:
        pictures = "".join(
            f'<figure><img loading="lazy" src="{state.name}--{name}.png"><figcaption>{name}</figcaption></figure>'
            for name in profiles
            if (out / f"{state.name}--{name}.png").exists()
        )
        notes = Counter(f'{f["kind"]}: {f["what"]} in {f["where"]} ({f["detail"]})' for f in by_state[state.name])
        items = "".join(f"<li>{html.escape(note)}</li>" for note in notes)
        rows.append(f"<h2>{state.name}</h2><div>{pictures}</div><ul>{items}</ul>")
    style = "body{font:14px sans-serif;margin:24px}div{display:flex;gap:12px;overflow:auto}figure{margin:0}img{height:560px}"
    (out / "index.html").write_text(
        f"<!doctype html><meta charset=utf-8><title>Phone check</title><style>{style}</style>{''.join(rows)}",
        encoding="utf-8",
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--only", default="*", help="states to open, as names or patterns separated by commas")
    parser.add_argument("--stage", choices=sorted({state.stage for state in STATES}))
    parser.add_argument("--profile", action="append", choices=list(PROFILES), help="sizes to use; repeat for more")
    parser.add_argument("--desktop", action="store_true", help="also take the desktop picture of each state")
    parser.add_argument("--origin", help="a development server that already runs")
    parser.add_argument("--jobs", type=int, default=max(2, min(8, (os.cpu_count() or 4) // 2)))
    parser.add_argument("--out", type=Path, help="folder for the pictures and findings")
    options = parser.parse_args()
    check_head()

    patterns = options.only.split(",")
    states = [
        state
        for state in STATES
        if any(fnmatch.fnmatch(state.name, pattern) for pattern in patterns)
        and options.stage in (None, state.stage)
    ]
    if not states:
        parser.error(f"no state matches {options.only}")
    profiles = options.profile or [name for name in PROFILES if name != "desktop"]
    if options.desktop and "desktop" not in profiles:
        profiles.append("desktop")
    tasks = plan(profiles, states)
    if not tasks:
        parser.error("none of these states is looked at in these sizes")
    out = options.out or Path(tempfile.mkdtemp(prefix="iris-phone-"))
    out.mkdir(parents=True, exist_ok=True)

    began = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="iris-phone-page-") as folder:
        if options.origin:
            findings = run(tasks, options.origin, options.jobs, out)
        else:
            build_page(Path(folder))
            server, origin = serve(Path(folder))
            try:
                findings = run(tasks, origin, options.jobs, out)
            finally:
                server.shutdown()
                server.server_close()

    findings.sort(key=lambda f: (f["state"], f["profile"], f["kind"], f["what"]))
    (out / "findings.json").write_text(json.dumps(findings, indent=1, ensure_ascii=False), encoding="utf-8")
    write_page(states, profiles, findings, out)

    # The same control is on many pictures: one line for it, with where it was seen.
    grouped: dict[tuple, list[dict]] = defaultdict(list)
    for finding in findings:
        grouped[(finding["kind"], finding["where"], finding["what"])].append(finding)
    last = None
    for (kind, where, what), group in sorted(grouped.items()):
        if kind != last:
            print(f"\n{kind}")
            last = kind
        seen = sorted({f["state"] for f in group})
        more = f" and {len(seen) - 2} more" if len(seen) > 2 else ""
        sizes = ", ".join(sorted({f["profile"] for f in group}))
        print(f"  {where} {what}: {group[0]['detail']} [{sizes}] in {', '.join(seen[:2])}{more}")
    counts = Counter(finding["kind"] for finding in findings)
    print(f"\n{sum(len(names) for names, _ in tasks)} pictures of {len(states)} states in {time.monotonic() - began:.0f} s: {out}")
    print(", ".join(f"{count} {kind}" for kind, count in counts.most_common()) or "Nothing found.")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
