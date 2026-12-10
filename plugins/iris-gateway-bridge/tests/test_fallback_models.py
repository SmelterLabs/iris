from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    path = Path(__file__).resolve().parents[1] / "fallback_models.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_fallback_models", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fb = _load()


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


class FakeRequest:
    def __init__(self, body=None, broken=False):
        self._body = body
        self._broken = broken

    async def json(self):
        if self._broken:
            raise ValueError("not json")
        return self._body


class OpenAdapter:
    def _check_auth(self, request):
        return None


class ClosedAdapter:
    def _check_auth(self, request):
        return SimpleNamespace(status=401, text='{"error":"denied"}')


class FakeAccess:
    """Stands in for Hermes: one profile's configuration, kept in memory."""

    def __init__(self, chain=None, *, writable=True, managed=False, fail=None):
        self.config = {"fallback_providers": list(chain or []), "model": {"default": "alpha-large"}}
        self.writable = writable
        self.is_managed = managed
        self.fail = fail
        self.saves = 0

    def can_read(self):
        return True

    def can_write(self):
        return self.writable

    def managed(self):
        return self.is_managed

    def read_chain(self):
        if self.fail:
            raise self.fail
        return [dict(e) for e in self.config["fallback_providers"]]

    def write_choice(self, choice):
        if self.fail:
            raise self.fail
        if self.is_managed:
            raise fb.FallbackError("managed", 409, "config_managed")
        self.config["fallback_providers"] = fb.plan_chain(self.read_chain(), choice)
        self.saves += 1
        return self.read_chain()


def _run(coro):
    return asyncio.run(coro)


ALPHA = {"provider": "provider-alpha", "model": "alpha-large"}
BETA = {"provider": "provider-beta", "model": "beta-one"}
SECRET_ENTRY = {
    "provider": "provider-gamma",
    "model": "gamma-one",
    "base_url": "https://gamma.example/v1",
    "api_key": "sk-never-returned",
    "key_env": "GAMMA_API_KEY",
}


# --------------------------------------------------------------------------- pure helpers


def test_parse_choice_accepts_a_model_or_none():
    assert fb.parse_choice({"provider": " provider-alpha ", "model": " alpha-large "}) == ALPHA
    assert fb.parse_choice({"none": True}) is None
    # A model wins over the none flag.
    assert fb.parse_choice({"none": True, **BETA}) == BETA


@pytest.mark.parametrize(
    "body",
    [
        None,
        [],
        "provider-alpha",
        {},
        {"none": False},
        {"provider": "provider-alpha"},
        {"model": "alpha-large"},
        {"provider": "provider-alpha", "model": 7},
        {"provider": "provider-alpha", "model": "x" * 201},
        {"provider": "provider-alpha", "model": "alpha\nlarge"},
        {"provider": "provider-alpha", "model": "  ", "none": True},
    ],
)
def test_parse_choice_refuses_everything_else(body):
    with pytest.raises(fb.FallbackError) as caught:
        fb.parse_choice(body)
    assert caught.value.status == 400


def test_plan_chain_puts_the_choice_first_and_keeps_the_rest():
    assert fb.plan_chain([], ALPHA) == [ALPHA]
    assert fb.plan_chain(None, ALPHA) == [ALPHA]
    assert fb.plan_chain([BETA, SECRET_ENTRY], ALPHA) == [ALPHA, BETA, SECRET_ENTRY]


def test_plan_chain_moves_an_existing_entry_to_the_front_unchanged():
    chosen = {"provider": "provider-gamma", "model": "gamma-one"}
    planned = fb.plan_chain([BETA, SECRET_ENTRY, ALPHA], chosen)
    assert planned == [SECRET_ENTRY, BETA, ALPHA]
    assert planned[0]["base_url"] == "https://gamma.example/v1", "its own route stays with it"
    # The provider id is compared without regard to case; an exact repeat of the route is dropped.
    doubled = fb.plan_chain([{"provider": "Provider-Alpha", "model": "alpha-large"}, BETA, ALPHA], ALPHA)
    assert [e["model"] for e in doubled] == ["alpha-large", "beta-one"]


def test_plan_chain_keeps_other_routes_to_the_chosen_model():
    here = {"provider": "provider-beta", "model": "beta-one", "base_url": "https://one.example/v1"}
    there = {"provider": "provider-beta", "model": "beta-one", "base_url": "https://two.example/v1", "key_env": "TWO_KEY"}
    planned = fb.plan_chain([ALPHA, here, there], BETA)
    # Only the first matching entry moves; the second route to the same model stays in the chain.
    assert planned == [here, ALPHA, there]
    assert fb.plan_chain([ALPHA, there, here, dict(there)], BETA) == [there, ALPHA, here]


def test_plan_chain_does_not_change_its_input():
    existing = [BETA]
    fb.plan_chain(existing, ALPHA)
    assert existing == [BETA]


def test_none_empties_the_chain():
    assert fb.plan_chain([BETA, SECRET_ENTRY], None) == []


def test_chain_view_returns_ids_only():
    view = fb.chain_view([ALPHA, SECRET_ENTRY, "junk", {"provider": "", "model": "x"}])
    assert view == [
        {"provider": "provider-alpha", "model": "alpha-large", "custom_route": False},
        {"provider": "provider-gamma", "model": "gamma-one", "custom_route": True},
    ]
    serialized = json.dumps(view)
    for secret in ("sk-never-returned", "gamma.example", "GAMMA_API_KEY"):
        assert secret not in serialized
    assert fb.chain_view(None) == []
    assert len(fb.chain_view([ALPHA] * 50)) == fb.MAX_CHAIN_VIEW


# --------------------------------------------------------------------------- handlers


def test_get_reports_the_chain_and_what_the_bridge_can_do():
    access = FakeAccess([BETA, SECRET_ENTRY])
    response = _run(fb.handle_get(OpenAdapter(), FakeRequest(), access))
    assert response.status == 200
    body = _body(response)
    assert body["bridge"] == {"version": fb.BRIDGE_API_VERSION, "write": True}
    assert body["managed"] is False
    assert [row["model"] for row in body["chain"]] == ["beta-one", "gamma-one"]
    assert "sk-never-returned" not in json.dumps(body)


def test_get_with_an_empty_chain():
    body = _body(_run(fb.handle_get(OpenAdapter(), FakeRequest(), FakeAccess())))
    assert body["chain"] == []


def test_put_sets_the_first_entry_and_answers_with_the_new_chain():
    access = FakeAccess([BETA])
    response = _run(fb.handle_put(OpenAdapter(), FakeRequest(ALPHA), access))
    assert response.status == 200
    assert [row["model"] for row in _body(response)["chain"]] == ["alpha-large", "beta-one"]
    assert access.config["fallback_providers"] == [ALPHA, BETA]
    assert access.config["model"] == {"default": "alpha-large"}, "nothing else is touched"
    assert access.saves == 1


def test_put_none_clears_the_chain():
    access = FakeAccess([BETA, SECRET_ENTRY])
    response = _run(fb.handle_put(OpenAdapter(), FakeRequest({"none": True}), access))
    assert response.status == 200
    assert _body(response)["chain"] == []
    assert access.config["fallback_providers"] == []


def test_put_refuses_a_bad_body_without_writing():
    access = FakeAccess([BETA])
    for request in (FakeRequest(broken=True), FakeRequest({"provider": "provider-alpha"}), FakeRequest([])):
        response = _run(fb.handle_put(OpenAdapter(), request, access))
        assert response.status == 400
        assert _body(response)["error"]["type"] == "iris_bridge_error"
    assert access.saves == 0
    assert access.config["fallback_providers"] == [BETA]


def test_put_is_refused_for_a_managed_configuration():
    access = FakeAccess([BETA], managed=True)
    response = _run(fb.handle_put(OpenAdapter(), FakeRequest(ALPHA), access))
    assert response.status == 409
    assert _body(response)["error"]["code"] == "config_managed"
    assert access.config["fallback_providers"] == [BETA]
    assert _body(_run(fb.handle_get(OpenAdapter(), FakeRequest(), access)))["managed"] is True


def test_unexpected_errors_are_answered_without_their_text():
    access = FakeAccess(fail=RuntimeError("config.yaml holds sk-never-returned"))
    for handler, request in ((fb.handle_get, FakeRequest()), (fb.handle_put, FakeRequest(ALPHA))):
        response = _run(handler(OpenAdapter(), request, access))
        assert response.status == 500
        assert "sk-never-returned" not in json.dumps(_body(response))


def test_an_unsupported_hermes_is_reported_as_such():
    access = FakeAccess(fail=fb.FallbackError("unsupported", 501, "unsupported"))
    assert _run(fb.handle_get(OpenAdapter(), FakeRequest(), access)).status == 501


def test_every_route_runs_the_gateway_auth_check_first():
    access = FakeAccess([BETA])
    for handler, request in ((fb.handle_get, FakeRequest()), (fb.handle_put, FakeRequest(ALPHA))):
        assert _run(handler(ClosedAdapter(), request, access)).status == 401
        missing = _run(handler(object(), request, access))
        assert missing.status == 503
    assert access.saves == 0


# --------------------------------------------------------------------------- Hermes access


def test_hermes_access_degrades_when_hermes_is_not_importable():
    access = fb.HermesAccess()
    # The test environment has no Hermes: nothing can be read or written, and nothing raises.
    if access.can_read():
        pytest.skip("Hermes is importable here")
    assert access.can_write() is False
    assert access.managed() is False
    for call in (access.read_chain, lambda: access.write_choice(None)):
        with pytest.raises(fb.FallbackError) as caught:
            call()
        assert caught.value.status == 501


def test_hermes_access_writes_the_list_and_drops_the_legacy_key(monkeypatch):
    stored = {"fallback_model": dict(BETA), "model": {"default": "alpha-large"}}
    saved = []

    def chain_of(config):
        return [dict(e) for e in config.get("fallback_providers", [])] + (
            [dict(config["fallback_model"])] if "fallback_model" in config else []
        )

    access = fb.HermesAccess()
    monkeypatch.setattr(access, "_chain_reader", lambda: chain_of)
    monkeypatch.setattr(
        access, "_config_io", lambda: (lambda: json.loads(json.dumps(stored)), lambda cfg: saved.append(cfg))
    )
    monkeypatch.setattr(access, "managed", lambda: False)

    access.write_choice(ALPHA)
    assert saved[0]["fallback_providers"] == [ALPHA, BETA]
    assert "fallback_model" not in saved[0]
    assert saved[0]["model"] == {"default": "alpha-large"}

    monkeypatch.setattr(access, "managed", lambda: True)
    with pytest.raises(fb.FallbackError) as caught:
        access.write_choice(None)
    assert caught.value.code == "config_managed"
    assert len(saved) == 1


def test_hermes_access_stores_one_change_at_a_time(monkeypatch):
    import threading

    stored = {"fallback_providers": []}
    loads = []
    first_is_writing = threading.Event()
    release = threading.Event()

    def load():
        loads.append(threading.get_ident())
        return json.loads(json.dumps(stored))

    def save(config):
        first_is_writing.set()
        release.wait(timeout=5)
        stored.clear()
        stored.update(config)

    access = fb.HermesAccess()
    monkeypatch.setattr(access, "_chain_reader", lambda: lambda config: list(config.get("fallback_providers", [])))
    monkeypatch.setattr(access, "_config_io", lambda: (load, save))
    monkeypatch.setattr(access, "managed", lambda: False)

    first = threading.Thread(target=access.write_choice, args=(ALPHA,))
    first.start()
    assert first_is_writing.wait(timeout=5)
    second = threading.Thread(target=access.write_choice, args=(BETA,))
    second.start()
    second.join(timeout=0.2)
    # The second change waits for the first instead of reading the file from under it.
    assert second.is_alive()
    assert set(loads) == {first.ident}
    release.set()
    first.join(timeout=5)
    second.join(timeout=5)

    assert stored["fallback_providers"] == [BETA, ALPHA]


# --------------------------------------------------------------------------- route table


def test_install_routes_extends_the_route_table_idempotently():
    class FakeAdapter:
        def _http_route_table(self):
            return [("GET", "/health", "health-handler")]

        def _check_auth(self, request):
            return None

    access = FakeAccess([BETA])
    assert fb.install_routes(FakeAdapter, access) is True
    assert fb.install_routes(FakeAdapter, access) is True

    routes = FakeAdapter()._http_route_table()
    assert routes[0] == ("GET", "/health", "health-handler")
    assert [(m, p) for m, p, _ in routes[1:]] == [("GET", fb.ROUTE_PATH), ("PUT", fb.ROUTE_PATH)]
    assert _run(routes[1][2](FakeRequest())).status == 200
    assert _run(routes[2][2](FakeRequest({"none": True}))).status == 200
    assert access.config["fallback_providers"] == []


def test_install_routes_skips_when_the_adapter_layout_changed():
    class NoTable:
        pass

    assert fb.install_routes(NoTable) is False
    assert fb.install_routes(None) is False
