# What to look for when reviewing Iris

For anyone, person or model, who reviews a change before it merges. GitHub already runs the type check, tests, build and security scans on every pull request, so spend the review on what those cannot see.

## Raise as a blocker

**The change does not do what was asked.** Compare it with the "done when" lines or the request. Say which line is not met.

**A test was made weaker.** A test removed, skipped, loosened or rewritten to match new behavior that nobody asked for.

**A conversation can be lost, mixed up or sent twice.**
- A typed draft, a held message or an attachment disappears when the person switches chats, reconnects or restarts.
- A reply, approval or title lands in another session, agent or host.
- A reconnect or retry sends a message, approval or command a second time.
- Stop, Steer or an approval acts on something other than what the person saw when they pressed it.

**A secret or a file can get out.**
- A gateway token reaches the interface, a log, an error text or browser storage. Tokens stay in the Rust backend.
- A file is shown or sent by a route that does not go through `SecretRule` and `open_checked`. The Rust rule and the bridge plugin's rule must stay the same.
- A path, link, repository or web address from outside is followed without the existing checks: network paths, links that lead elsewhere, addresses that are not `http` or `https`.
- Something the desktop app may do becomes possible from a paired phone or browser without that being the purpose of the change.
- Text from a gateway, a file or a model is rendered or run as if Iris had written it.

**Iris stops working when something around it does.** A gateway that restarts, is slow, is an older version or lacks the bridge plugin must leave the other hosts usable and recover without restarting Iris.

**The window can freeze or grow without limit.** Work repeated for every piece of a streaming reply, a list or file loaded whole without a limit, a loop that may not advance, or a background timer that never stops.

**Guides are out of date.** The change adds, changes or removes something a user can see or do, or how the app works, and `USER-GUIDE.md`, `TECHNICAL-GUIDE.md`, `FEATURE-MAP.md` or `CHANGELOG.md` still describes the old behavior. If no guide needs a change, the pull request says why.

## Raise as a warning

- A new screen or state with no empty, loading, error or phone-sized version.
- A failure shown to the person without what went wrong and what they can do.
- Code that repeats what a helper in the repository already does, or handles a case that cannot happen.
- Personal names, private host names or paths from one computer in code, tests, commits or the pull request.

## Leave out

- Style the formatter or type checker accepts, and other names you would have chosen.
- Problems that were there before and that the change does not touch or make worse. Mention a serious one once, separately.
- Anything you have not confirmed in the code. Name the file and line, and say what the person would see go wrong.

After a repair, review what changed since your last review. Do not start over.
