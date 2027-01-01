"""The states `check_phone.py` opens, one function each.

A state starts from a fresh page of dev-checks/phone.html and acts as a person would. The same
steps run on a phone, where they tap, and at a desktop size, where they click; `Iris` hides the
difference. `stage` groups the states: "conversation" is getting around and the chat, "rest" is
the workspace rail, Schedules, Settings and the notices.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

from playwright.sync_api import Locator, Page

LONG = "Investigate the intermittent"
SHORT = "Fix the flaky checkout test"
#: A chat in which nothing waits, so that a phone on its side has room for its messages.
CALM = "Add a dark mode toggle"


class Iris:
    def __init__(self, page: Page, phone: bool):
        self.page = page
        self.phone = phone

    def press(self, target: Locator | str) -> None:
        spot = (self.page.locator(target) if isinstance(target, str) else target).first
        spot.scroll_into_view_if_needed()
        if self.phone:
            spot.tap()
        else:
            spot.click()
        self.settle()

    def hold(self, target: Locator | str) -> None:
        """A long press, which a phone's browser reports the way a right-click is reported."""
        spot = (self.page.locator(target) if isinstance(target, str) else target).first
        spot.scroll_into_view_if_needed()
        spot.click(button="right")
        self.settle()

    def settle(self, ms: int = 120) -> None:
        self.page.wait_for_timeout(ms)

    def button(self, name: str, exact: bool = False) -> Locator:
        return self.page.get_by_role("button", name=name, exact=exact)

    def gear(self) -> Locator:
        return self.page.locator('[data-topbar-actions] [aria-label^="Settings"]')

    # Getting around ------------------------------------------------------------------------

    def sidebar(self) -> Locator:
        if self.phone:
            if not self.page.locator("[data-sidebar-drawer]").is_visible():
                self.press(self.page.get_by_label("Show sidebar"))
            return self.page.locator("[data-sidebar-drawer]")
        return self.page.locator('[data-zoom-region="sidebar"]')

    def chat(self, title: str = LONG) -> None:
        self.press(self.sidebar().get_by_text(title))
        # On its side, a phone shows an approval instead of the messages behind it.
        self.page.locator("[data-block]").first.wait_for(state="attached")
        self.settle(200)

    def scroll_chat(self, to: float) -> None:
        self.page.locator("[data-transcript-scroll]").evaluate("(el, to) => (el.scrollTop = el.scrollHeight * to)", to)
        self.settle()

    def rail(self, tab: str, title: str = LONG) -> None:
        self.chat(title)
        self.press("[data-rail-toggle]")
        self.press(self.page.get_by_role("tab", name=tab, exact=True))
        self.settle(250)

    def crons(self) -> None:
        self.press(self.button("Schedules", exact=True))
        self.page.locator("[data-job]").first.wait_for()

    def settings(self, section: str) -> None:
        self.press(self.gear())
        self.press(f'[data-settings-nav="{section}"]')
        self.settle(200)

    # The message box -----------------------------------------------------------------------

    def field(self) -> Locator:
        return self.page.locator("[data-composer] textarea, [data-composer] [contenteditable]").first

    def write(self, text: str) -> None:
        self.press(self.field())
        self.page.keyboard.insert_text(text)
        self.settle()

    def send(self, text: str) -> None:
        self.write(text)
        self.press(self.button("Send", exact=True))
        self.settle(550)


@dataclass(frozen=True)
class State:
    name: str
    stage: str
    open: Callable[[Iris], None]
    scene: str = ""
    #: Has a text field in use, so it is also looked at with the keyboard up.
    typing: bool = False
    #: Does not exist at a desktop size.
    phone_only: bool = False


STATES: list[State] = []


def state(name: str, stage: str, **options):
    def add(open_state: Callable[[Iris], None]):
        STATES.append(State(name, stage, open_state, **options))
        return open_state

    return add


CONVERSATION, REST = "conversation", "rest"

# --- Getting around ------------------------------------------------------------------------------


@state("nav-new-chat", CONVERSATION)
def _(i): pass


@state("nav-new-chat-below", CONVERSATION)
def _(i):
    i.page.locator("[data-new-chat-extras]").evaluate("el => (el.scrollTop = el.scrollHeight)")


@state("nav-new-chat-calm", CONVERSATION, scene="calm")
def _(i): i.settle(300)


@state("nav-saved-request-menu", CONVERSATION, scene="calm")
def _(i):
    i.press('[data-saved-request] [aria-label^="Actions for"]')


@state("nav-sidebar", CONVERSATION)
def _(i): i.sidebar()


@state("nav-sidebar-end", CONVERSATION)
def _(i): i.sidebar().get_by_text("Unassigned").last.scroll_into_view_if_needed()


@state("nav-sidebar-search", CONVERSATION, typing=True)
def _(i):
    i.sidebar().get_by_label("Search sessions").fill("export")
    i.settle()


@state("nav-sidebar-search-none", CONVERSATION, typing=True)
def _(i):
    i.sidebar().get_by_label("Search sessions").fill("nothing is called this")
    i.settle()


@state("nav-view-menu", CONVERSATION)
def _(i):
    i.sidebar()
    i.press(i.page.get_by_label("Grouping, ordering and filters"))
    i.press('[data-section-toggle="grouping"]')


@state("nav-session-menu", CONVERSATION)
def _(i): i.hold(i.sidebar().get_by_text(LONG))


@state("nav-session-rename", CONVERSATION, typing=True)
def _(i):
    i.hold(i.sidebar().get_by_text(LONG))
    i.press('[data-item="rename"]')


@state("nav-session-delete", CONVERSATION)
def _(i):
    i.hold(i.sidebar().get_by_text(LONG))
    i.press('[data-item="delete"]')


@state("nav-project-menu", CONVERSATION)
def _(i):
    i.sidebar()
    i.hold("[data-reorder-toggle]")


@state("nav-project-actions", CONVERSATION, phone_only=True)
def _(i):
    i.sidebar()
    i.press("[data-group-actions]")


@state("nav-search-from-drawer", CONVERSATION, typing=True, phone_only=True)
def _(i):
    i.sidebar()
    i.press("[data-search-everything]")
    i.settle(300)


@state("nav-agent-chip-menu", CONVERSATION)
def _(i):
    i.sidebar()
    i.hold("[data-agent-chip]")


@state("nav-smart-folder", CONVERSATION)
def _(i):
    i.sidebar()
    i.press("[data-smart-folder]")


@state("nav-hosts-and-accounts", CONVERSATION)
def _(i):
    i.sidebar()
    i.press(i.page.get_by_label("Switch accounts").or_(i.button("Accounts")))


@state("nav-add-project", CONVERSATION, typing=True)
def _(i):
    i.sidebar()
    i.press(i.page.get_by_label("New project", exact=True))


@state("nav-browse-folders", CONVERSATION)
def _(i):
    i.sidebar()
    i.press(i.page.get_by_label("New project", exact=True))
    i.page.get_by_label("Folder is on").select_option(label="Studio Server")
    i.press(i.button("Choose folder"))
    i.settle(300)


@state("nav-search-everything", CONVERSATION, typing=True)
def _(i):
    i.sidebar().get_by_label("Search sessions").fill("export")
    i.press(i.page.get_by_title("Search inside messages, settings and actions"))
    i.settle(300)


@state("nav-waiting-list", CONVERSATION)
def _(i): i.press('header [aria-haspopup="dialog"].iris-tint-warn')


@state("nav-host-offline", CONVERSATION, scene="offline")
def _(i): i.sidebar()


@state("nav-nothing-configured", CONVERSATION, scene="noagents")
def _(i): i.settle(300)


# --- The conversation ----------------------------------------------------------------------------


@state("chat-end", CONVERSATION)
def _(i): i.chat()


@state("chat-start", CONVERSATION)
def _(i):
    i.chat()
    i.scroll_chat(0)


@state("chat-details", CONVERSATION, phone_only=True)
def _(i):
    i.chat()
    i.press("[data-header-title]")


@state("chat-message-actions", CONVERSATION, phone_only=True)
def _(i):
    i.chat(CALM)
    i.press(i.page.locator('[data-message-more="assistant"]').last)


@state("chat-message-date", CONVERSATION, phone_only=True)
def _(i):
    i.chat(CALM)
    i.press(i.page.locator(".iris-msg-time").last)


@state("chat-activity-open", CONVERSATION)
def _(i):
    i.chat()
    i.press(i.page.locator("[data-activity-summary]").last)
    i.press(i.page.locator("[data-activity-item='tool'] button").first)


@state("chat-message-menu", CONVERSATION)
def _(i):
    i.chat(CALM)
    i.hold('[data-block="reply"] p')


@state("chat-code-menu", CONVERSATION)
def _(i):
    i.chat()
    i.hold(".iris-code-block pre")


@state("chat-picture", CONVERSATION)
def _(i):
    i.chat()
    i.press(i.page.get_by_label("Open picture"))


@state("chat-writing", CONVERSATION, typing=True)
def _(i):
    i.chat()
    i.write("Before you move the export:\n- check who reads the shared volume\n- keep the old path working for a week\n- tell the reporting team")


@state("chat-attach-menu", CONVERSATION)
def _(i):
    i.chat()
    i.press("[data-attach-trigger]")


@state("chat-attach-web-page", CONVERSATION, typing=True)
def _(i):
    i.chat()
    i.press("[data-attach-trigger]")
    i.press('[data-attach-action="url"]')


@state("chat-attach-project-files", CONVERSATION, typing=True)
def _(i):
    i.chat()
    i.press("[data-attach-trigger]")
    i.press('[data-attach-action="project"]')
    i.settle(200)


@state("chat-attached", CONVERSATION)
def _(i):
    i.chat()
    i.press("[data-attach-trigger]")
    i.press('[data-attach-action="project"]')
    i.settle(200)
    i.press('[data-entry-index="0"]')
    i.press(i.page.get_by_role("dialog").get_by_role("button", name="Attach"))


@state("chat-attached-preview", CONVERSATION)
def _(i):
    i.chat()
    i.press("[data-attach-trigger]")
    i.press('[data-attach-action="project"]')
    i.settle(200)
    i.press('[data-entry-index="0"]')
    i.press(i.page.get_by_role("dialog").get_by_role("button", name="Attach"))
    i.press("[data-attachment-chips] [data-chip] button")
    i.settle(200)


@state("chat-commands", CONVERSATION, typing=True)
def _(i):
    i.chat()
    i.write("/")


@state("chat-mentions", CONVERSATION, typing=True)
def _(i):
    i.chat()
    i.write("@")
    i.settle(250)


@state("chat-choose-agent", CONVERSATION)
def _(i): i.press('[aria-label$="Change agent"]')


@state("chat-choose-folder", CONVERSATION)
def _(i): i.press('[aria-label$="Change folder"]')


@state("chat-choose-model", CONVERSATION, typing=True)
def _(i):
    i.press("[data-model-picker-trigger]")
    i.settle(200)


@state("chat-choose-model-search", CONVERSATION, typing=True)
def _(i):
    i.press("[data-model-picker-trigger]")
    i.page.get_by_label("Search models or providers").fill("gpt")
    i.settle()


@state("chat-local-model-confirm", CONVERSATION)
def _(i):
    i.chat()
    i.write("x")
    i.press("[data-model-picker-trigger]")
    i.press(i.button("Offline demo"))
    i.press(i.page.get_by_text("Offline", exact=True))
    i.settle(250)


@state("chat-model-menu", CONVERSATION)
def _(i): i.hold("[data-model-picker-trigger]")


@state("chat-context", CONVERSATION)
def _(i):
    i.chat()
    i.write("x")
    i.press("[data-context-ring] button, button[data-context-ring]")


@state("chat-working", CONVERSATION)
def _(i):
    i.chat(SHORT)
    i.send("[work] Run the checkout tests again")


@state("chat-working-writing", CONVERSATION, typing=True)
def _(i):
    i.chat(SHORT)
    i.send("[work] Run the checkout tests again")
    i.write("Only the saved-card case, please")


@state("chat-held-message", CONVERSATION)
def _(i):
    i.chat(SHORT)
    i.send("[work] Run the checkout tests again")
    i.write("Then write down what you found, in two sentences")
    i.press("[data-hold-button]")


@state("chat-approval", CONVERSATION)
def _(i):
    i.chat("Regex for ISO dates")
    i.send("[approve] Publish the dashboard")


@state("chat-approval-file", CONVERSATION)
def _(i):
    i.chat("Regex for ISO dates")
    i.send("[write] Correct the project notes")


@state("chat-approval-file-read", CONVERSATION)
def _(i):
    i.chat("Regex for ISO dates")
    i.send("[write] Correct the project notes")
    i.page.locator("[data-approval-show-rest]").wait_for()
    for _ in range(12):
        if not i.page.locator("[data-approval-show-rest]").count():
            break
        i.press("[data-approval-show-rest]")


@state("chat-approval-writing", CONVERSATION, typing=True)
def _(i):
    i.chat("Regex for ISO dates")
    i.send("[approve] Publish the dashboard")
    i.write("Why does this delete files on the web server?")


@state("chat-approval-silent", CONVERSATION)
def _(i):
    i.chat("Regex for ISO dates")
    i.send("[silent] Clear the build folder")


@state("chat-question", CONVERSATION, typing=True)
def _(i):
    i.chat("Regex for ISO dates")
    i.send("[question] Change the alert threshold")


@state("chat-failed", CONVERSATION)
def _(i):
    i.chat("Regex for ISO dates")
    i.send("[fail] Try the other provider")


@state("chat-fallback", CONVERSATION)
def _(i):
    i.chat("Regex for ISO dates")
    i.send("Answer on the fallback")
    i.page.get_by_role("button", name="Send", exact=True).or_(i.page.locator("[data-composer-open]")).first.wait_for()
    i.settle(1000)


@state("chat-jobs", CONVERSATION)
def _(i):
    i.chat("Compare CSV parsing libraries")
    i.press("button[data-kind]")


@state("chat-background-tasks", CONVERSATION)
def _(i):
    i.chat("Add a dark mode toggle")
    i.press("[data-header-work]" if i.phone else "[data-agent-pane-handle], [data-agent-pane-collapse]")


@state("chat-sub-agents", CONVERSATION)
def _(i):
    i.chat()
    handle = i.page.locator("[data-header-work]" if i.phone else "[data-agent-pane-handle]")
    if handle.first.is_visible():
        i.press(handle)


@state("chat-voice-menu", CONVERSATION)
def _(i):
    i.chat()
    i.write("x")
    i.hold("[data-voice-start]")


@state("chat-not-loaded", CONVERSATION, scene="historyerror")
def _(i):
    i.press(i.sidebar().get_by_text(LONG))
    i.settle(250)


# --- The workspace rail --------------------------------------------------------------------------


@state("rail-environment", REST)
def _(i): i.rail("Environment")


@state("rail-environment-sections", REST)
def _(i):
    i.rail("Environment")
    i.press("[data-customize-sections]")


@state("rail-environment-usage", REST)
def _(i):
    i.rail("Environment")
    i.press(i.button("Context & Usage"))


@state("rail-artifacts-empty", REST)
def _(i): i.rail("Artifacts")


def _open_file(i: Iris, name: str) -> None:
    i.rail("Files", "Add a dark mode toggle")
    i.press(f'[data-file-row="{name}"]')
    i.settle(300)


@state("rail-artifact-markdown", REST)
def _(i): _open_file(i, "README.md")


@state("rail-artifact-source", REST)
def _(i): _open_file(i, "package.json")


@state("rail-artifact-comment", REST, typing=True)
def _(i):
    _open_file(i, "package.json")
    i.page.locator("[data-artifact-view] code, [data-artifact-view] pre").last.select_text()
    i.press(i.button("Comment"))


@state("rail-files", REST)
def _(i):
    i.rail("Files", "Add a dark mode toggle")
    i.press('[data-file-row="src"]')


@state("rail-files-filter", REST, typing=True)
def _(i):
    i.rail("Files", "Add a dark mode toggle")
    i.page.get_by_label("Filter files by name").fill("theme")
    i.settle(200)


@state("rail-files-menu", REST)
def _(i):
    i.rail("Files", "Add a dark mode toggle")
    if i.phone:
        i.press('[data-file-row="README.md"] [data-file-action="more"]')
    else:
        i.hold('[data-file-row="README.md"]')


@state("rail-changes-session", REST)
def _(i): i.rail("Changes", "Add a dark mode toggle")


@state("rail-changes-repository", REST)
def _(i):
    i.rail("Changes", "Add a dark mode toggle")
    i.press('[data-changes-scope="repo"]')
    i.settle(200)


@state("rail-changes-diff", REST)
def _(i):
    i.rail("Changes", "Add a dark mode toggle")
    i.press('[data-changes-scope="repo"]')
    i.settle(200)
    i.press("[data-change-file]")
    i.settle(250)


@state("rail-scratchpad", REST, typing=True)
def _(i):
    i.rail("Changes", "Add a dark mode toggle")
    i.press("[data-note-input]")


@state("rail-agents", REST)
def _(i): i.rail("Agents")


@state("rail-agents-worker", REST, typing=True)
def _(i):
    i.rail("Agents")
    i.press("[data-rail-subagent]")
    i.settle(300)


@state("rail-agents-worker-menu", REST)
def _(i):
    i.rail("Agents")
    i.hold("[data-rail-subagent]")


@state("rail-agents-compare", REST)
def _(i):
    i.rail("Agents")
    i.press("[data-rail-compare-subagents]")
    i.settle(250)


@state("rail-agents-tasks", REST)
def _(i):
    i.rail("Agents", "Add a dark mode toggle")
    i.press(i.page.locator("[data-task-toggle-output]").last)
    i.settle(250)


@state("rail-terminal", REST)
def _(i): i.rail("Terminal")


@state("rail-sandbox-empty", REST)
def _(i): i.rail("Sandbox")


@state("rail-sandbox-form", REST, typing=True)
def _(i):
    i.rail("Sandbox")
    i.press('[data-sandbox-template="custom"]')


@state("rail-sandbox", REST, scene="sandbox")
def _(i): i.rail("Sandbox")


@state("rail-tab-menu", REST)
def _(i):
    i.rail("Files", "Add a dark mode toggle")
    i.hold(i.page.get_by_role("tab", name="Files", exact=True))


# --- Schedules -----------------------------------------------------------------------------------


@state("schedules-list", REST)
def _(i): i.crons()


@state("schedules-list-end", REST)
def _(i):
    i.crons()
    i.page.locator("[data-job]").last.scroll_into_view_if_needed()


@state("schedules-search", REST, typing=True)
def _(i):
    i.crons()
    i.page.get_by_placeholder("Search jobs").fill("nothing")


@state("schedules-filters", REST, phone_only=True)
def _(i):
    i.crons()
    i.press("[data-crons-filters]")


@state("schedules-job-menu", REST)
def _(i):
    i.crons()
    i.press('[aria-label^="More actions for"]')


@state("schedules-new-job", REST, typing=True)
def _(i):
    i.crons()
    i.press(i.button("New Job"))


@state("schedules-edit-job", REST, typing=True)
def _(i):
    i.crons()
    i.press('[aria-label^="More actions for"]')
    i.press('[data-item="edit"]')


@state("schedules-delete-job", REST)
def _(i):
    i.crons()
    i.press('[aria-label^="More actions for"]')
    i.press('[data-item="delete"]')


# --- Settings ------------------------------------------------------------------------------------

for section in (
    "appearance",
    "sidebar",
    "new-session",
    "shortcuts",
    "about",
    "agents",
    "agent-settings",
    "voice",
    "models-providers",
    "accounts",
    "hosts",
    "sandboxes",
):
    STATES.append(State(f"settings-{section}", REST, lambda i, section=section: i.settings(section)))


@state("settings-list", REST, phone_only=True)
def _(i): i.press(i.gear())


@state("settings-list-update", REST, scene="update", phone_only=True)
def _(i):
    i.press(i.gear())
    i.settle(300)


def _status(i: Iris) -> None:
    i.chat()
    i.settings("status")
    i.page.locator('[data-status-page] [data-segment="gpu"]').wait_for()


@state("settings-status", REST, phone_only=True)
def _(i): _status(i)


@state("settings-status-end", REST, phone_only=True)
def _(i):
    _status(i)
    i.page.locator('[data-status-page] [data-segment="version"]').scroll_into_view_if_needed()


@state("settings-status-gpus", REST, phone_only=True)
def _(i):
    _status(i)
    i.press('[data-segment="gpu"]')


@state("settings-status-offline", REST, scene="offline", phone_only=True)
def _(i): i.settings("status")


@state("settings-rename-account", REST, typing=True)
def _(i):
    i.settings("accounts")
    i.press(i.button("Rename"))


@state("settings-search", REST, typing=True)
def _(i):
    i.press(i.gear())
    i.page.get_by_label("Search settings").fill("text")
    i.settle()


@state("settings-smart-folder", REST, typing=True)
def _(i):
    i.settings("sidebar")
    i.press(i.button("Edit").or_(i.button("folder")))


@state("settings-add-host", REST, typing=True)
def _(i):
    i.settings("hosts")
    i.press(i.button("Add host"))


@state("settings-add-agent", REST, typing=True)
def _(i):
    i.settings("agents")
    i.press(i.button("Add agent"))


@state("settings-remove-agent", REST)
def _(i):
    i.settings("agents")
    i.press(i.button("Remove"))


@state("settings-edit-host", REST, typing=True)
def _(i):
    i.settings("hosts")
    i.press(i.button("Edit"))


@state("settings-edit-project", REST, typing=True)
def _(i):
    i.settings("agents")
    i.press(i.page.get_by_label("Edit Demo App").or_(i.button("Edit").last))


@state("settings-provider", REST)
def _(i):
    i.settings("models-providers")
    i.press(i.button("Re-authenticate"))


@state("settings-add-endpoint", REST, typing=True)
def _(i):
    i.settings("models-providers")
    i.press(i.button("Add endpoint"))


@state("settings-local-commands", REST, typing=True)
def _(i):
    i.settings("models-providers")
    i.press(i.button("Local commands"))


@state("settings-add-sandbox", REST, scene="sandbox", typing=True)
def _(i):
    i.settings("sandboxes")
    i.press(i.button("Add sandbox", exact=True))


# --- Notices and dialogs of the whole app --------------------------------------------------------


@state("notice-gateway-restart", REST, scene="down")
def _(i): i.settle(300)


@state("notice-gateway-restart-confirm", REST, scene="down")
def _(i):
    i.settle(300)
    i.press(i.button("Restart"))


@state("notice-chats-continued", REST, scene="resume")
def _(i): i.settle(300)


@state("notice-install", REST, scene="install", phone_only=True)
def _(i): i.settle(200)


@state("notice-update", REST, scene="update")
def _(i):
    i.settings("about")
    i.press(i.button("Update"))
    i.settle(200)
