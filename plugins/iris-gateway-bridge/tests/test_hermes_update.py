import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

spec = importlib.util.spec_from_file_location(
    "iris_hermes_update", Path(__file__).resolve().parents[1] / "hermes_update.py"
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class Adapter:
    def _http_route_table(self):
        return [("GET", "/health", None)]

    def _check_auth(self, request):
        return None if request == "allowed" else SimpleNamespace(status=401)


@pytest.fixture
def hermes(monkeypatch):
    """A Hermes whose update check answers `status`; the calls it got are in `calls`."""
    fake = SimpleNamespace(status={}, calls=[])

    def check_for_updates(**kwargs):
        fake.calls.append(kwargs)
        if isinstance(fake.status, Exception):
            raise fake.status
        return fake.status

    config, source = ModuleType("hermes_cli.config"), ModuleType("hermes_cli.source_check")
    config.recommended_update_command = lambda: "hermes update"
    source.check_for_updates = check_for_updates
    monkeypatch.setitem(sys.modules, "hermes_cli", ModuleType("hermes_cli"))
    monkeypatch.setitem(sys.modules, "hermes_cli.config", config)
    monkeypatch.setitem(sys.modules, "hermes_cli.source_check", source)
    return fake


def ask(request="allowed"):
    response = asyncio.run(mod.handle_update(Adapter(), request))
    return response.status, json.loads(response.text) if getattr(response, "text", None) else None


@pytest.mark.parametrize(
    ("status", "available", "rollback"),
    [
        ({"behind": 3}, True, None),
        ({"behind": -1, "sourceVersion": "2.4.0"}, True, None),
        ({"behind": 0}, False, None),
        ({"behind": None, "reason": "disabled"}, False, None),
        ({"behind": 1, "sourceVersion": "2.3.0", "rollback": True}, True, "2.3.0"),
    ],
)
def test_answer_follows_the_passive_check(hermes, status, available, rollback):
    hermes.status = status
    code, body = ask()
    assert code == 200
    assert (body["update_available"], body["rollback_to"]) == (available, rollback)
    assert body["behind"] == status["behind"]
    assert body["update_command"] == "hermes update"
    assert hermes.calls == [{"passive": True}]


def test_a_refused_caller_starts_no_check(hermes):
    assert ask("denied")[0] == 401
    assert asyncio.run(mod.handle_update(object(), None)).status == 503
    assert hermes.calls == []


def test_a_failed_or_missing_check_is_not_an_answer(hermes, monkeypatch):
    hermes.status = RuntimeError("private detail")
    code, body = ask()
    assert code == 502 and "private detail" not in json.dumps(body)
    monkeypatch.setitem(sys.modules, "hermes_cli.source_check", None)
    assert ask()[0] == 404


def test_route_is_added_once():
    class Table(Adapter):
        def _http_route_table(self):
            return super()._http_route_table()

    assert mod.install_routes(Table) and mod.install_routes(Table)
    assert [row[:2] for row in Table()._http_route_table()] == [("GET", "/health"), ("GET", mod.ROUTE)]
    assert not mod.install_routes(None)
