"""Verify desktop Tauri / web Axum / frontend IPC command parity.

Checks that:
1. Every Tauri command registered in `tauri::generate_handler![...]` in `src-tauri/src/lib.rs`
   is either handled or explicitly rejected as desktop-only in `dispatch_command`'s `match name`
   in `src-tauri/src/web_server.rs`.
2. Every command arm in `src-tauri/src/web_server.rs`'s `dispatch_command` corresponds to a
   registered command in `src-tauri/src/lib.rs` (no dead arms).
3. Every command invoked via `invokeCommand(...)` in `src/lib/ipc.ts` is registered in
   `src-tauri/src/lib.rs`.

Usage:
    python scripts/check_ipc_parity.py
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIB_RS = Path("src-tauri/src/lib.rs")
WEB_SERVER_RS = Path("src-tauri/src/web_server.rs")
WEB_ACCESS_RS = Path("src-tauri/src/web_access.rs")
IPC_TS = Path("src/lib/ipc.ts")

# HTTP-SSE transport catch-up commands served exclusively by `web_server.rs`
# (the native desktop app delivers events in-process and never invokes these).
WEB_ONLY_COMMANDS: frozenset[str] = frozenset(
    {
        "list_announced_turns",
        "missed_run_events",
    }
)

_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_INVOKE_CMD_RE = re.compile(
    r"\binvokeCommand\s*(?:<[^;{}]*?>)?\s*\(\s*(['\"])([A-Za-z0-9_]+)\1",
    re.DOTALL,
)


@dataclass(frozen=True)
class ParityReport:
    lib_commands: frozenset[str]
    web_commands: frozenset[str]
    hidden_desktop_commands: frozenset[str]
    ipc_commands: frozenset[str]
    duplicate_lib_commands: tuple[str, ...]
    missing_in_web: tuple[str, ...]
    dead_in_web: tuple[str, ...]
    leaked_hidden_in_web: tuple[str, ...]
    stale_web_only: tuple[str, ...]
    missing_in_lib_from_ipc: tuple[str, ...]

    @property
    def ok(self) -> bool:
        return not (
            self.duplicate_lib_commands
            or self.missing_in_web
            or self.dead_in_web
            or self.leaked_hidden_in_web
            or self.stale_web_only
            or self.missing_in_lib_from_ipc
        )


def _strip_rust_comments(text: str) -> str:
    """Remove `//` and `/* ... */` comments while preserving string literals and newlines."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == '"':
            out.append(ch)
            i += 1
            while i < n:
                c = text[i]
                out.append(c)
                if c == "\\" and i + 1 < n:
                    out.append(text[i + 1])
                    i += 2
                    continue
                i += 1
                if c == '"':
                    break
            continue
        if ch == "/" and nxt == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and nxt == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if text[i] == "/" and i + 1 < n and text[i + 1] == "*":
                    depth += 1
                    i += 2
                elif text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    if text[i] == "\n":
                        out.append("\n")
                    i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def parse_tauri_handlers(lib_rs_text: str) -> tuple[list[str], list[str]]:
    """Return `(unique_commands_in_order, duplicate_commands)` from `tauri::generate_handler![...]`."""
    cleaned = _strip_rust_comments(lib_rs_text)
    marker = "tauri::generate_handler!["
    start = cleaned.find(marker)
    if start < 0:
        raise ValueError("Could not find `tauri::generate_handler![` in lib.rs")
    idx = start + len(marker)
    depth = 1
    end = idx
    while end < len(cleaned) and depth > 0:
        ch = cleaned[end]
        if ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
        end += 1
    if depth != 0:
        raise ValueError("Unterminated `tauri::generate_handler![` block in lib.rs")

    body = cleaned[idx : end - 1]
    seen: set[str] = set()
    ordered: list[str] = []
    duplicates: list[str] = []
    for raw_entry in body.split(","):
        entry = raw_entry.strip()
        if not entry:
            continue
        # Strip any leading `#[cfg(...)]` attributes on individual handler entries.
        entry = re.sub(r"#\[[^\]]*\]", "", entry).strip()
        if not entry:
            continue
        cmd = entry.split("::")[-1].strip()
        if not _IDENT_RE.match(cmd):
            raise ValueError(f"Unexpected handler entry in generate_handler!: {raw_entry!r}")
        if cmd in seen:
            duplicates.append(cmd)
        else:
            seen.add(cmd)
            ordered.append(cmd)
    return ordered, duplicates


def _skip_string(text: str, i: int) -> int:
    """Given `text[i] == '"'`, return index just past the closing quote."""
    i += 1
    n = len(text)
    while i < n:
        c = text[i]
        if c == "\\" and i + 1 < n:
            i += 2
            continue
        i += 1
        if c == '"':
            return i
    return n


def _skip_raw_string(text: str, i: int) -> int | None:
    """If `text[i:]` starts a Rust raw string (`r"..."` or `r#"..."#`), return end index."""
    if text[i] != "r":
        return None
    j = i + 1
    n = len(text)
    hashes = 0
    while j < n and text[j] == "#":
        hashes += 1
        j += 1
    if j >= n or text[j] != '"':
        return None
    j += 1
    closing = '"' + ("#" * hashes)
    end = text.find(closing, j)
    return (end + len(closing)) if end >= 0 else n


def _extract_balanced(text: str, open_idx: int, open_ch: str, close_ch: str) -> str:
    """Return contents inside balanced delimiters starting at `open_idx`."""
    assert text[open_idx] == open_ch
    depth = 1
    i = open_idx + 1
    n = len(text)
    while i < n and depth > 0:
        ch = text[i]
        if ch == '"':
            i = _skip_string(text, i)
            continue
        if ch == "r":
            raw_end = _skip_raw_string(text, i)
            if raw_end is not None:
                i = raw_end
                continue
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
        i += 1
    if depth != 0:
        raise ValueError(f"Unterminated delimiter {open_ch!r}")
    return text[open_idx + 1 : i - 1]


def parse_web_dispatch_commands(web_server_rs_text: str) -> set[str]:
    """Extract every command name matched in `dispatch_command`'s top-level `match name { ... }`."""
    cleaned = _strip_rust_comments(web_server_rs_text)
    fn_match = re.search(r"\basync\s+fn\s+dispatch_command\b", cleaned)
    if not fn_match:
        raise ValueError("Could not find `async fn dispatch_command` in web_server.rs")
    match_stmt = re.search(r"\bmatch\s+name\s*\{", cleaned[fn_match.start() :])
    if not match_stmt:
        raise ValueError("Could not find `match name {` in dispatch_command")
    brace_idx = fn_match.start() + match_stmt.end() - 1
    body = _extract_balanced(cleaned, brace_idx, "{", "}")

    commands: set[str] = set()
    i = 0
    n = len(body)
    in_pattern = True
    brace_depth = 0
    paren_depth = 0
    bracket_depth = 0

    while i < n:
        ch = body[i]
        nxt = body[i + 1] if i + 1 < n else ""

        # Skip attributes like `#[cfg(feature = "desktop")]` in pattern position.
        if in_pattern and brace_depth == 0 and paren_depth == 0 and bracket_depth == 0 and ch == "#" and nxt == "[":
            attr_end = i + 2
            adepth = 1
            while attr_end < n and adepth > 0:
                if body[attr_end] == '"':
                    attr_end = _skip_string(body, attr_end)
                    continue
                if body[attr_end] == "[":
                    adepth += 1
                elif body[attr_end] == "]":
                    adepth -= 1
                attr_end += 1
            i = attr_end
            continue

        if ch == '"':
            end = _skip_string(body, i)
            if in_pattern and brace_depth == 0 and paren_depth == 0 and bracket_depth == 0:
                literal = body[i + 1 : end - 1]
                if literal:
                    commands.add(literal)
            i = end
            continue

        if ch == "r":
            raw_end = _skip_raw_string(body, i)
            if raw_end is not None:
                i = raw_end
                continue

        if in_pattern and brace_depth == 0 and paren_depth == 0 and bracket_depth == 0 and ch == "=" and nxt == ">":
            in_pattern = False
            i += 2
            continue

        if not in_pattern:
            if ch == "{":
                brace_depth += 1
            elif ch == "}":
                brace_depth -= 1
                if brace_depth == 0 and paren_depth == 0 and bracket_depth == 0:
                    # A block-bodied match arm ends at `}` (optional trailing comma skipped below).
                    in_pattern = True
            elif ch == "(":
                paren_depth += 1
            elif ch == ")":
                paren_depth -= 1
            elif ch == "[":
                bracket_depth += 1
            elif ch == "]":
                bracket_depth -= 1
            elif ch == "," and brace_depth == 0 and paren_depth == 0 and bracket_depth == 0:
                in_pattern = True
        i += 1

    return commands


def parse_web_access_desktop_commands(web_access_rs_text: str) -> set[str]:
    """Extract `pub const DESKTOP_COMMANDS: [&str; N] = [...]` from `web_access.rs`."""
    cleaned = _strip_rust_comments(web_access_rs_text)
    match = re.search(r"\bpub\s+const\s+DESKTOP_COMMANDS\b[^=]*=\s*\[", cleaned)
    if not match:
        return set()
    body = _extract_balanced(cleaned, match.end() - 1, "[", "]")
    return set(re.findall(r'"([A-Za-z0-9_]+)"', body))


def parse_ipc_invocations(ipc_ts_text: str) -> set[str]:
    """Extract every command name invoked via `invokeCommand(...)` in `src/lib/ipc.ts`."""
    # Strip line and block comments so commented examples never count.
    cleaned = re.sub(r"/\*.*?\*/", "", ipc_ts_text, flags=re.DOTALL)
    cleaned = re.sub(r"//[^\n]*", "", cleaned)
    return {m.group(2) for m in _INVOKE_CMD_RE.finditer(cleaned)}


def check_parity(
    root: Path = ROOT,
    web_only_commands: frozenset[str] = WEB_ONLY_COMMANDS,
) -> ParityReport:
    lib_ordered, duplicates = parse_tauri_handlers((root / LIB_RS).read_text(encoding="utf-8"))
    lib_set = frozenset(lib_ordered)
    web_set = frozenset(
        parse_web_dispatch_commands((root / WEB_SERVER_RS).read_text(encoding="utf-8"))
    )
    web_access_path = root / WEB_ACCESS_RS
    hidden_desktop = frozenset(
        parse_web_access_desktop_commands(web_access_path.read_text(encoding="utf-8"))
        if web_access_path.exists()
        else ()
    )
    ipc_set = frozenset(parse_ipc_invocations((root / IPC_TS).read_text(encoding="utf-8")))
    return ParityReport(
        lib_commands=lib_set,
        web_commands=web_set,
        hidden_desktop_commands=hidden_desktop,
        ipc_commands=ipc_set,
        duplicate_lib_commands=tuple(sorted(set(duplicates))),
        missing_in_web=tuple(sorted(lib_set - web_set - hidden_desktop)),
        dead_in_web=tuple(sorted(web_set - lib_set - web_only_commands)),
        leaked_hidden_in_web=tuple(sorted(hidden_desktop & web_set)),
        stale_web_only=tuple(sorted(web_only_commands - web_set)),
        missing_in_lib_from_ipc=tuple(sorted(ipc_set - lib_set - web_only_commands)),
    )


def format_report(report: ParityReport) -> str:
    if report.ok:
        return (
            f"IPC parity OK: {len(report.lib_commands)} Tauri handlers "
            f"({len(report.hidden_desktop_commands)} hidden desktop-only in web_access.rs), "
            f"{len(report.web_commands)} web dispatch arms, "
            f"{len(report.ipc_commands)} ipc.ts invocations."
        )
    lines = ["IPC parity check failed:"]
    if report.duplicate_lib_commands:
        lines.append(
            f"  Duplicate handlers in {LIB_RS}: {', '.join(report.duplicate_lib_commands)}"
        )
    if report.missing_in_web:
        lines.append(
            f"  Registered in {LIB_RS} but missing in {WEB_SERVER_RS} "
            f"(add handler or desktop-only rejection arm): {', '.join(report.missing_in_web)}"
        )
    if report.dead_in_web:
        lines.append(
            f"  Matched in {WEB_SERVER_RS} but not registered in {LIB_RS}: "
            f"{', '.join(report.dead_in_web)}"
        )
    if report.leaked_hidden_in_web:
        lines.append(
            f"  Listed in {WEB_ACCESS_RS} DESKTOP_COMMANDS but present in {WEB_SERVER_RS}: "
            f"{', '.join(report.leaked_hidden_in_web)}"
        )
    if report.stale_web_only:
        lines.append(
            f"  Listed in WEB_ONLY_COMMANDS but absent from {WEB_SERVER_RS}: "
            f"{', '.join(report.stale_web_only)}"
        )
    if report.missing_in_lib_from_ipc:
        lines.append(
            f"  Invoked in {IPC_TS} but not registered in {LIB_RS}: "
            f"{', '.join(report.missing_in_lib_from_ipc)}"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    root = Path(argv[0]) if argv else ROOT
    report = check_parity(root)
    print(format_report(report))
    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
