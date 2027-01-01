"""Optional Hermes gateway plugin exposing and persisting session project/git metadata over :8642.

Applies clean, idempotent wrappers to ``gateway.platforms.api_server`` at plugin load time:
- Includes ``cwd``, ``git_branch``, ``git_repo_root``, ``billing_provider``, and
  ``last_activity_at`` in session rows and ``_session_response`` payloads.
- Persists an optional ``cwd`` supplied to ``POST /api/sessions`` into the session store
  and includes it in the create-session JSON response so newly created API sessions record
  their working folder immediately instead of staying NULL until a terminal tool runs.
- Fails open with a warning if upstream renames internal helpers.
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import json
import logging
import sqlite3
import threading
from typing import Any

logger = logging.getLogger(__name__)
_CONN_WRITE_LOCK = threading.Lock()

EXTRA_SESSION_FIELDS: tuple[str, ...] = (
    "cwd",
    "git_branch",
    "git_repo_root",
    "billing_provider",
    "last_activity_at",
    # Who named the session: ``derived`` (cut from the first message), ``llm`` or ``user``.
    "title_source",
)

CREATE_SESSION_HANDLER_NAMES: tuple[str, ...] = (
    "_handle_create_session",
    "_handle_sessions_create",
    "handle_create_session",
)


def enrich_session_row(row: dict[str, Any], session: Any) -> dict[str, Any]:
    """Attach project/git metadata from a persistence session object to a row dict."""
    enriched = dict(row)
    for field in EXTRA_SESSION_FIELDS:
        if field not in enriched and hasattr(session, field):
            enriched[field] = _plain(getattr(session, field))
    return enriched


def _plain(value: Any) -> Any:
    """An enum member as its stored value, so the row stays JSON-serializable."""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    inner = getattr(value, "value", None)
    return inner if isinstance(inner, (str, int, float, bool)) else None


def enrich_session_response(payload: dict[str, Any], session: dict[str, Any]) -> dict[str, Any]:
    """Attach project/git metadata from a session dict to the client-safe response."""
    enriched = dict(payload)
    for field in EXTRA_SESSION_FIELDS:
        if field not in enriched and field in session:
            enriched[field] = _plain(session.get(field))
    return enriched


def extract_requested_cwd(payload: Any) -> str | None:
    """Return a trimmed non-empty ``cwd`` string from a create-session request payload."""
    if not isinstance(payload, dict):
        return None
    raw = payload.get("cwd")
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    return cleaned or None


def _is_usable_session_store(candidate: Any) -> bool:
    """Return True when ``candidate`` exposes a known session-cwd update method or DB connection."""
    if candidate is None or inspect.isawaitable(candidate):
        return False
    for method_name in ("update_session_cwd", "set_session_cwd", "update_session"):
        if callable(getattr(candidate, method_name, None)):
            return True
    conn = getattr(candidate, "_conn", None) or getattr(candidate, "conn", None)
    return conn is not None and callable(getattr(conn, "execute", None))


def _resolve_session_store(adapter: Any, request: Any = None) -> Any:
    """Find the session store for ``adapter`` (preferring a request-scoped resolver if usable)."""
    if request is not None:
        for getter_name in ("_session_db_for_request", "_get_session_db", "_resolve_session_db"):
            getter = getattr(adapter, getter_name, None)
            if callable(getter):
                try:
                    candidate = getter(request)
                except TypeError:
                    try:
                        candidate = getter()
                    except Exception:
                        candidate = None
                except Exception:
                    candidate = None
                if inspect.isawaitable(candidate):
                    if inspect.iscoroutine(candidate):
                        candidate.close()
                    continue
                if _is_usable_session_store(candidate):
                    return candidate

    for attr in ("_db", "db", "_session_db", "session_db", "_session_store", "session_store"):
        candidate = getattr(adapter, attr, None)
        if _is_usable_session_store(candidate):
            return candidate
    return None


def _resolve_holder_write(adapter: Any) -> Any:
    """Find a modern Hermes ``SessionStore`` holder ``_execute_write`` callable when available."""
    ensure = getattr(adapter, "_ensure_store", None)
    if not callable(ensure):
        return None
    try:
        base_store = ensure()
    except Exception:
        return None
    store_beside = getattr(adapter, "_store_beside", None)
    store = store_beside(base_store) if callable(store_beside) else base_store
    if store is None:
        return None
    sessions_repo = getattr(store, "sessions", None)
    holder = getattr(sessions_repo, "_holder", None) or getattr(store, "_holder", None)
    exec_write = getattr(holder, "_execute_write", None)
    return exec_write if callable(exec_write) else None


def persist_session_cwd(adapter: Any, session_id: str, cwd: str, request: Any = None) -> bool:
    """Persist ``cwd`` for ``session_id`` on the adapter's session store without forking Hermes."""
    cleaned = cwd.strip()
    if not session_id or not cleaned:
        return False

    store = _resolve_session_store(adapter, request=request)
    if store is not None:
        for method_name in ("update_session_cwd", "set_session_cwd"):
            fn = getattr(store, method_name, None)
            if callable(fn):
                fn(session_id, cleaned)
                return True

        update_fn = getattr(store, "update_session", None)
        if callable(update_fn):
            try:
                update_fn(session_id, cwd=cleaned)
                return True
            except TypeError:
                pass

        conn = getattr(store, "_conn", None) or getattr(store, "conn", None)
        if conn is not None and callable(getattr(conn, "execute", None)):
            with _CONN_WRITE_LOCK:
                conn.execute(
                    "UPDATE sessions SET cwd = ? WHERE id = ? AND (cwd IS NULL OR TRIM(cwd) = '')",
                    (cleaned, session_id),
                )
                commit = getattr(conn, "commit", None)
                if callable(commit):
                    commit()
            return True

    exec_write = _resolve_holder_write(adapter)
    if exec_write is not None:
        def _write(conn: Any) -> None:
            conn.execute(
                "UPDATE sessions SET cwd = ? WHERE id = ? AND (cwd IS NULL OR TRIM(cwd) = '')",
                (cleaned, session_id),
            )
        exec_write(_write)
        return True

    return False


def _extract_session_id_from_response(response: Any) -> str | None:
    """Extract the created ``session.id`` from a JSON response without mutating it."""
    body_bytes = getattr(response, "body", None)
    text_body = getattr(response, "text", None)
    raw_text: str | None = None
    if isinstance(body_bytes, (bytes, bytearray)):
        try:
            raw_text = body_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return None
    elif isinstance(text_body, str):
        raw_text = text_body
    if not raw_text:
        return None
    try:
        data = json.loads(raw_text)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    session_obj = data.get("session") if isinstance(data.get("session"), dict) else data
    session_id = session_obj.get("id")
    return session_id if isinstance(session_id, str) and session_id.strip() else None


def _inject_cwd_into_response(response: Any, cwd: str) -> str | None:
    """Extract the created ``session.id`` from a JSON response and fill in ``session.cwd`` if blank."""
    body_bytes = getattr(response, "body", None)
    text_body = getattr(response, "text", None)
    raw_text: str | None = None
    if isinstance(body_bytes, (bytes, bytearray)):
        try:
            raw_text = body_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return None
    elif isinstance(text_body, str):
        raw_text = text_body
    if not raw_text:
        return None

    try:
        data = json.loads(raw_text)
    except Exception:
        return None

    if not isinstance(data, dict):
        return None

    session_obj = data.get("session") if isinstance(data.get("session"), dict) else data
    session_id = session_obj.get("id")
    if not isinstance(session_id, str) or not session_id.strip():
        return None

    existing_cwd = session_obj.get("cwd")
    if not isinstance(existing_cwd, str) or not existing_cwd.strip():
        session_obj["cwd"] = cwd
        encoded = json.dumps(data).encode("utf-8")
        if hasattr(response, "body"):
            try:
                response.body = encoded
            except Exception:
                pass
        elif hasattr(response, "text"):
            try:
                response.text = encoded.decode("utf-8")
            except Exception:
                pass

    return session_id


async def _run_with_cwd_persistence(
    adapter: Any,
    request: Any,
    call_orig: Any,
) -> Any:
    requested_cwd: str | None = None
    json_fn = getattr(request, "json", None)
    if callable(json_fn):
        try:
            payload = await json_fn()
            requested_cwd = extract_requested_cwd(payload)
        except Exception:
            requested_cwd = None

    response = await call_orig()
    status = getattr(response, "status", 200)
    if requested_cwd and isinstance(status, int) and 200 <= status < 300:
        session_id = _extract_session_id_from_response(response)
        if session_id:
            persisted = False
            try:
                persisted = await asyncio.to_thread(
                    persist_session_cwd, adapter, session_id, requested_cwd, request=request
                )
            except sqlite3.ProgrammingError as exc:
                if "same thread" in str(exc).lower():
                    # Legacy or test stores may hold a connection bound to the event-loop thread.
                    try:
                        persisted = persist_session_cwd(
                            adapter, session_id, requested_cwd, request=request
                        )
                    except Exception as fallback_exc:
                        logger.warning(
                            "iris-gateway-bridge: failed persisting cwd for session %s: %s",
                            session_id,
                            fallback_exc,
                        )
                else:
                    logger.warning(
                        "iris-gateway-bridge: failed persisting cwd for session %s: %s",
                        session_id,
                        exc,
                    )
            except Exception as exc:
                logger.warning(
                    "iris-gateway-bridge: failed persisting cwd for session %s: %s",
                    session_id,
                    exc,
                )
            if persisted:
                _inject_cwd_into_response(response, requested_cwd)
    return response


def _patch_create_session_route_table(adapter_cls: Any) -> bool:
    """Wrap the ``POST /api/sessions`` route in ``_http_route_table`` regardless of handler name."""
    orig = adapter_cls.__dict__.get("_http_route_table")
    if not callable(orig):
        return False
    if getattr(orig, "_iris_create_session_route_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[Any]:
        routes = list(orig(self, *args, **kwargs))
        out: list[Any] = []
        handled_create_route = False
        for row in routes:
            if (
                isinstance(row, (tuple, list))
                and len(row) >= 3
                and isinstance(row[0], str)
                and row[0].upper() == "POST"
                and row[1] == "/api/sessions"
                and callable(row[2])
            ):
                handled_create_route = True
                if getattr(row[2], "_iris_bridge_patched", False):
                    out.append(row)
                    continue
                orig_route = row[2]

                @functools.wraps(orig_route)
                async def _wrapped_route(
                    request: Any, *r_args: Any, __adapter: Any = self, __orig: Any = orig_route, **r_kwargs: Any
                ) -> Any:
                    return await _run_with_cwd_persistence(
                        __adapter,
                        request,
                        lambda: __orig(request, *r_args, **r_kwargs),
                    )

                _wrapped_route._iris_bridge_patched = True  # type: ignore[attr-defined]
                updated = (row[0], row[1], _wrapped_route, *row[3:])
                out.append(list(updated) if isinstance(row, list) else updated)
            else:
                out.append(row)
        if not handled_create_route:
            logger.debug(
                "iris-gateway-bridge: no POST /api/sessions route found in _http_route_table"
            )
        return out

    _wrapped_route_table._iris_create_session_route_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True


def patch_create_session_handler(adapter_cls: Any) -> bool:
    """Wrap the adapter's ``POST /api/sessions`` handler idempotently so ``cwd`` is persisted."""
    patched = False
    for name in CREATE_SESSION_HANDLER_NAMES:
        orig_handler = adapter_cls.__dict__.get(name)
        if not callable(orig_handler):
            continue
        if getattr(orig_handler, "_iris_bridge_patched", False):
            patched = True
            break

        @functools.wraps(orig_handler)
        async def _wrapped_create_session(
            self: Any, request: Any, *args: Any, __orig: Any = orig_handler, **kwargs: Any
        ) -> Any:
            return await _run_with_cwd_persistence(
                self,
                request,
                lambda: __orig(self, request, *args, **kwargs),
            )

        _wrapped_create_session._iris_bridge_patched = True  # type: ignore[attr-defined]
        setattr(adapter_cls, name, _wrapped_create_session)
        patched = True
        break

    if _patch_create_session_route_table(adapter_cls):
        patched = True

    return patched


def apply_api_server_patches(api_server_module: Any) -> bool:
    """Wrap ``_session_row``, ``_session_response``, and create-session handler idempotently."""
    orig_row = getattr(api_server_module, "_session_row", None)
    adapter_cls = getattr(api_server_module, "APIServerAdapter", None)
    if not callable(orig_row) or adapter_cls is None:
        logger.warning("iris-gateway-bridge: api_server layout changed upstream; skipping patch")
        return False

    orig_resp_descriptor = adapter_cls.__dict__.get("_session_response")
    if not isinstance(orig_resp_descriptor, staticmethod):
        logger.warning("iris-gateway-bridge: _session_response layout changed upstream; skipping patch")
        return False

    if not getattr(orig_row, "_iris_bridge_patched", False):
        def _wrapped_session_row(session: Any, entry: Any = None) -> dict[str, Any]:
            base = orig_row(session, entry=entry)
            return enrich_session_row(base, session)

        _wrapped_session_row._iris_bridge_patched = True  # type: ignore[attr-defined]
        api_server_module._session_row = _wrapped_session_row

    inner_resp = orig_resp_descriptor.__func__
    if not getattr(inner_resp, "_iris_bridge_patched", False):
        def _wrapped_session_response(session: dict[str, Any]) -> dict[str, Any]:
            base = inner_resp(session)
            return enrich_session_response(base, session)

        _wrapped_session_response._iris_bridge_patched = True  # type: ignore[attr-defined]
        adapter_cls._session_response = staticmethod(_wrapped_session_response)

    if not patch_create_session_handler(adapter_cls):
        logger.debug("iris-gateway-bridge: no create-session handler found on APIServerAdapter")

    return True


def register(ctx: Any) -> None:  # noqa: ARG001 - Hermes plugin hook signature
    try:
        from gateway.platforms import api_server
    except Exception as exc:
        logger.warning("iris-gateway-bridge: unable to import gateway.platforms.api_server: %s", exc)
        return
    try:
        apply_api_server_patches(api_server)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: patch failed: %s", exc)
    try:
        # Provider sign-in status and sign-in helpers (see provider_auth.py); independent of the
        # session patches above so either can degrade alone.
        from . import provider_auth

        provider_auth.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: provider auth routes unavailable: %s", exc)
    try:
        # Folder listing for the Iris folder browser (see folders.py); degrades on its own too.
        from . import folders

        folders.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: folder routes unavailable: %s", exc)
    try:
        # Context, token and prompt-cache figures per session (see session_metrics.py).
        from . import session_metrics

        session_metrics.install(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: session metrics unavailable: %s", exc)
    try:
        # Which sessions have a turn in progress, so the sidebar can show work that another
        # client started (see running_sessions.py).
        from . import running_sessions

        running_sessions.install(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: running sessions unavailable: %s", exc)
    try:
        from . import message_forks

        message_forks.install(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: message forks unavailable: %s", exc)
    try:
        # Fallback model chain of the profile, and the switches it causes (see model_chain.py).
        from . import model_chain

        model_chain.install(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: fallback chain routes unavailable: %s", exc)
    try:
        # Sub-agent default model and reasoning effort of the profile (see delegation_defaults.py).
        from . import delegation_defaults

        delegation_defaults.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: delegation defaults routes unavailable: %s", exc)
    try:
        # Profile-scoped tool_routes config sync and scope discovery (see tool_routes.py).
        from . import tool_routes

        tool_routes.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: tool routes unavailable: %s", exc)
    try:
        from . import custom_endpoints

        custom_endpoints.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: custom endpoint routes unavailable: %s", type(exc).__name__)
    try:
        # One-shot session naming through the gateway's own auxiliary model client
        # (see session_titles.py).
        from . import session_titles

        session_titles.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: title routes unavailable: %s", exc)
    try:
        # File uploads, project file search and the vision lookup for the Iris composer (see
        # attachments.py).
        from . import attachments

        attachments.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: attachment routes unavailable: %s", exc)
    try:
        # Read-only file previews for the Artifacts tab of Iris (see file_preview.py).
        from . import file_preview

        file_preview.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: file preview route unavailable: %s", exc)
    try:
        # Folder contents and git status for the Files tab of Iris (see file_tree.py).
        from . import file_tree

        file_tree.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: file tree routes unavailable: %s", exc)
    try:
        # Changed files and diffs of a session's repository, for the Changes tab (see git_changes.py).
        from . import git_changes

        git_changes.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: git routes unavailable: %s", exc)
    try:
        # Gateway-wide pending approval listing and resolution (see approvals.py).
        from . import approvals

        approvals.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: approval routes unavailable: %s", exc)
    try:
        # Stock Hermes credential pool listing, priority switching, and cooldown reset
        # (see account_pool.py).
        from . import account_pool

        account_pool.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: account pool routes unavailable: %s", exc)
    try:
        from . import system_gpu

        system_gpu.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: GPU route unavailable: %s", exc)
    try:
        # Whether this Hermes has an update (see hermes_update.py).
        from . import hermes_update

        hermes_update.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: Hermes update route unavailable: %s", exc)
    try:
        # Fast read-only full-text session search (see session_search.py).
        from . import session_search

        session_search.install(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: session search route unavailable: %s", exc)
    try:
        # Verified self-update routes (see bridge_update.py).
        from . import bridge_update

        bridge_update.install_routes(getattr(api_server, "APIServerAdapter", None))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: bridge update routes unavailable: %s", exc)
    try:
        # Native WS plugin-rpc-v1 handlers for approvals, fallback chain, account pool, and titles.
        from . import plugin_rpc

        plugin_rpc.install_rpc(ctx)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: plugin RPC handlers unavailable: %s", exc)
    try:
        # Pluggable per-task @model delegation provider (see delegation_models.py).
        from . import delegation_models

        delegation_models.install_delegation_provider(ctx)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: delegation provider unavailable: %s", exc)
    try:
        # Record successful plugin load (used by bridge_update health verification) and
        # reconcile any interrupted self-update whose detached worker exited unexpectedly.
        from . import bridge_update

        bridge_update.record_plugin_loaded()
        bridge_update.reconcile_interrupted_update()
        bridge_update.resume_busy_monitor_if_updating()
    except Exception as exc:
        logger.warning("iris-gateway-bridge: bridge update load marker unavailable: %s", exc)
