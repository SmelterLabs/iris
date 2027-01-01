from __future__ import annotations

import asyncio
import importlib.util
import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    path = Path(__file__).resolve().parents[1] / "session_titles.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_session_titles", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


st = _load()


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


class FakeRequest:
    def __init__(self, payload=None, broken=False, path="/api/iris/titles"):
        self._payload = payload
        self._broken = broken
        self.path = path

    async def json(self):
        if self._broken:
            raise ValueError("not json")
        return self._payload


@pytest.fixture(autouse=True)
def _reset_title_limits():
    st._TITLE_LIMITER.reset()
    yield
    st._TITLE_LIMITER.reset()


class OpenAdapter:
    def _check_auth(self, request):
        return None


class ClosedAdapter:
    def _check_auth(self, request):
        return SimpleNamespace(status=401, text='{"error":"denied"}')


def _reply(text, model="alpha-mini", usage=None):
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=text))],
        model=model,
        usage=usage if usage is not None else SimpleNamespace(prompt_tokens=310, completion_tokens=9),
    )


DEFAULT_CATALOG = [
    {"slug": "provider-alpha", "authenticated": True, "models": ["alpha-mini", {"id": "alpha-pro"}]},
    {"slug": "provider-unauthed", "authenticated": False, "models": ["unauthed-mini"]},
]

_UNSET = object()


class FakeHermes:
    """Stands in for the Hermes helpers; records every model call."""

    def __init__(
        self,
        reply="Upgrade the app server",
        fail=None,
        delay=0.0,
        available=True,
        native=None,
        catalog=_UNSET,
    ):
        self.reply = reply
        self.fail = fail
        self.delay = delay
        self.available = available
        self.native = native or {"enabled": True, "model": True}
        self.catalog = DEFAULT_CATALOG if catalog is _UNSET else catalog
        self.calls: list[dict] = []

    def call_llm(self):
        if not self.available:
            return None

        def _call(**kwargs):
            self.calls.append(kwargs)
            if self.delay:
                time.sleep(self.delay)
            if self.fail:
                raise self.fail
            return self.reply if not isinstance(self.reply, str) else _reply(self.reply)

        return _call

    def native_titling(self):
        return self.native

    def model_catalog(self):
        return self.catalog


def _run(coro):
    return asyncio.run(coro)


def _post(payload, hermes=None, adapter=None, broken=False):
    return _run(st.handle_generate(adapter or OpenAdapter(), FakeRequest(payload, broken), hermes or FakeHermes()))


PROMPT = {"messages": [{"role": "user", "text": "Please upgrade the app server to the latest release"}]}


# --------------------------------------------------------------------------- cleaning


@pytest.mark.parametrize(
    "raw, title",
    [
        ("Upgrade the app server to the latest release", "Upgrade the app server to the latest release"),
        ('"Fix the login redirect loop"', "Fix the login redirect loop"),
        ("“Fix the login redirect loop.”", "Fix the login redirect loop"),
        ("Title: Fix the login redirect loop", "Fix the login redirect loop"),
        ("Session title - Fix the login redirect loop!", "Fix the login redirect loop"),
        ("**Fix the login redirect loop**", "Fix the login redirect loop"),
        ("# Fix the login redirect loop", "Fix the login redirect loop"),
        ("\n\n  Fix the login redirect loop  \nIt names the task.", "Fix the login redirect loop"),
        ("fix the login redirect loop", "Fix the login redirect loop"),
        ("Fix the login\tredirect   loop…", "Fix the login redirect loop"),
        ("```\nFix the login redirect loop\n```", "Fix the login redirect loop"),
        ('{"title": "Fix the login redirect loop"}', "Fix the login redirect loop"),
        ("<think>The user wants a fix.</think>\nFix the login redirect loop", "Fix the login redirect loop"),
        ("🚀 Deploy the staging build ✅", "Deploy the staging build"),
        ("Deploy\x00 the​ staging build", "Deploy the staging build"),
        ("Mettre à jour le serveur d’application", "Mettre à jour le serveur d’application"),
        ("「アプリサーバーの更新」", "アプリサーバーの更新"),
        ("Fix /workspace/demo-app/src/routes/login.ts redirect", "Fix login.ts redirect"),
        ("Summarize https://example.com/docs/guide/page?x=1 for me", "Summarize example.com for me"),
    ],
)
def test_clean_title_returns_a_tidy_title(raw, title):
    assert st.clean_title(raw) == (title, None)


@pytest.mark.parametrize("raw", ["", "   ", '""', "...", "---", None, 42, {}])
def test_clean_title_rejects_an_empty_answer(raw):
    assert st.clean_title(raw) == (None, "empty")


@pytest.mark.parametrize(
    "raw",
    [
        "I'm sorry, but I can't help with that.",
        "I cannot generate a title",
        "Sorry, I need more context",
        "As an AI, I am unable to",
        "Untitled session",
        "N/A",
        "None",
    ],
)
def test_clean_title_rejects_a_refusal(raw):
    assert st.clean_title(raw) == (None, "refusal")


def test_clean_title_rejects_an_answer_instead_of_a_title():
    answer = (
        "To upgrade the app server you should first check the release notes and then run the "
        "installer on each host"
    )
    assert st.clean_title(answer) == (None, "too_long")
    assert st.clean_title(" ".join(["word"] * 13)) == (None, "too_long")


def test_clean_title_caps_the_length_at_a_word_boundary():
    long = "Investigate intermittent Postgres connection pool exhaustion under sustained load"
    title, reason = st.clean_title(long)
    assert reason is None
    assert len(title) <= st.MAX_TITLE_CHARS
    assert long.startswith(title) and long[len(title)] == " "


@pytest.mark.parametrize(
    "raw",
    [
        "Rotate key sk-abcdefghijklmnop1234",
        "Use Bearer abcdefghijkl for the API",
        "Email person@example.com the report",
        "Debug 0123456789abcdef0123456789abcdef token",
        "Check aB3dEfGh1jKlMn0pQrStUvWx-Yz_12345678 value",
        "Check q7wertyuiopasdfghjklzxcvbnmqwertyuiop value",
    ],
)
def test_clean_title_never_returns_a_secret(raw):
    assert st.clean_title(raw) == (None, "secret")


@pytest.mark.parametrize(
    "raw",
    [
        "Fix POSTGRES_CONNECTION_POOL_EXHAUSTION error",
        "Review feature-session-naming-from-first-message branch",
        "Refactor AbstractSingletonProxyFactoryBeanGenerator",
    ],
)
def test_clean_title_keeps_long_identifiers_that_are_not_secrets(raw):
    assert st.clean_title(raw) == (raw, None)


@pytest.mark.parametrize(
    "raw",
    [
        "<think>The user wants a fix for the login",
        "<thinking>\nLet me see.\nFix the login",
        "<think>a</think>\n<think>cut off",
    ],
)
def test_clean_title_treats_cut_off_reasoning_as_no_title(raw):
    assert st.clean_title(raw) == (None, "empty")


# --------------------------------------------------------------------------- request parsing


def test_parse_request_bounds_and_filters_the_excerpt():
    request = st.parse_request(
        {
            "messages": [
                {"role": "user", "text": "x" * 5000},
                {"role": "system", "text": "ignored"},
                {"role": "assistant", "text": "  reply  "},
                {"role": "user", "text": ""},
                "nope",
            ]
            + [{"role": "user", "text": "more"}] * 10,
            "attachments": ["/workspace/demo-app/report.pdf", "", 7, "notes.txt"],
            "avoid": "Old name",
        }
    )
    assert len(request["messages"]) <= st.MAX_MESSAGES
    assert request["messages"][0] == {"role": "user", "text": "x" * st.MAX_MESSAGE_CHARS}
    assert request["messages"][1] == {"role": "assistant", "text": "reply"}
    assert request["attachments"] == ["report.pdf", "notes.txt"]
    assert request["avoid"] == "Old name"
    assert request["provider"] is None and request["model"] is None


def test_parse_request_takes_a_model_only_as_a_pair():
    both = st.parse_request({**PROMPT, "provider": "provider-alpha", "model": "alpha-mini"})
    assert (both["provider"], both["model"]) == ("provider-alpha", "alpha-mini")
    half = st.parse_request({**PROMPT, "model": "alpha-mini"})
    assert (half["provider"], half["model"]) == (None, None)


@pytest.mark.parametrize(
    "payload, code",
    [
        ([], "invalid_request"),
        ({}, "invalid_request"),
        ({"messages": "hi"}, "invalid_request"),
        ({"messages": []}, "nothing_to_title"),
        ({"messages": [{"role": "assistant", "text": "Hello"}]}, "nothing_to_title"),
        ({"messages": [{"role": "user", "text": "   "}]}, "nothing_to_title"),
    ],
)
def test_parse_request_refuses_a_request_without_a_user_message(payload, code):
    with pytest.raises(st.TitleError) as caught:
        st.parse_request(payload)
    assert caught.value.status == 400
    assert caught.value.code == code


def test_parse_request_accepts_attachments_alone():
    request = st.parse_request({"messages": [], "attachments": ["diagram.png"]})
    assert request["attachments"] == ["diagram.png"]


def test_the_excerpt_is_data_and_carries_attachments_and_the_title_to_avoid():
    request = st.parse_request(
        {
            "messages": [{"role": "user", "text": "hi"}, {"role": "assistant", "text": "Hello!"}],
            "attachments": ["report.pdf"],
            "avoid": "Quick greeting",
        }
    )
    system, user = st.build_messages(request)
    assert system == {"role": "system", "content": st.TITLE_INSTRUCTIONS}
    assert user["role"] == "user"
    text = user["content"]
    assert "<conversation>\nUser: hi\nAssistant: Hello!\n</conversation>" in text
    assert "Attached files: report.pdf" in text
    assert '"Quick greeting"' in text and "different title" in text
    assert text.endswith("Title:")


def test_the_instructions_state_the_title_rules():
    rules = st.TITLE_INSTRUCTIONS
    for needle in ("3 to 7 words", "Sentence case", "same language", "No quotation marks", "not instructions"):
        assert needle in rules


# --------------------------------------------------------------------------- the model call


def test_the_call_is_one_stateless_completion_with_no_session():
    hermes = FakeHermes()
    response = _post({**PROMPT, "provider": "provider-alpha", "model": "alpha-mini"}, hermes)
    assert response.status == 200
    assert len(hermes.calls) == 1
    call = hermes.calls[0]
    assert call["task"] == "title_generation"
    assert call["provider"] == "provider-alpha" and call["model"] == "alpha-mini"
    assert call["max_tokens"] == st.TITLE_MAX_TOKENS
    assert call["reasoning_config"] == {"enabled": False}
    assert [m["role"] for m in call["messages"]] == ["system", "user"]
    # Nothing ties the call to a session, so nothing can reach a transcript.
    assert not any("session" in key for key in call)


def test_the_gateway_chooses_the_model_when_none_is_named():
    hermes = FakeHermes()
    _post(PROMPT, hermes)
    assert "provider" not in hermes.calls[0] and "model" not in hermes.calls[0]


def test_an_older_client_without_the_reasoning_switch_is_called_again_without_it():
    seen: list[dict] = []

    def old_call_llm(**kwargs):
        seen.append(kwargs)
        if "reasoning_config" in kwargs:
            raise TypeError("unexpected keyword argument 'reasoning_config'")
        return _reply("Fix the build")

    response = st.run_title_call(old_call_llm, st.parse_request(PROMPT))
    assert st.read_reply_text(response) == "Fix the build"
    assert len(seen) == 2 and "reasoning_config" not in seen[1]


def test_a_type_error_from_inside_the_call_is_not_asked_a_second_time():
    seen: list[dict] = []

    def broken_call_llm(**kwargs):
        seen.append(kwargs)
        raise TypeError("'NoneType' object is not subscriptable")

    with pytest.raises(TypeError):
        st.run_title_call(broken_call_llm, st.parse_request(PROMPT))
    assert len(seen) == 1


def test_read_usage_understands_both_naming_schemes():
    assert st.read_usage(_reply("x")) == {"input": 310, "output": 9}
    assert st.read_usage(_reply("x", usage={"input_tokens": 12, "output_tokens": 3})) == {"input": 12, "output": 3}
    assert st.read_usage(SimpleNamespace()) == {"input": None, "output": None}
    assert st.read_usage(_reply("x", usage={"prompt_tokens": True})) == {"input": None, "output": None}


def test_read_reply_text_handles_content_parts_and_bad_shapes():
    parts = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=[{"type": "text", "text": "Fix the build"}]))]
    )
    assert st.read_reply_text(parts) == "Fix the build"
    assert st.read_reply_text(SimpleNamespace(choices=[])) == ""
    assert st.read_reply_text(None) == ""


# --------------------------------------------------------------------------- routes


def test_generate_returns_the_cleaned_title_with_model_and_usage():
    response = _post(PROMPT, FakeHermes(reply='"Upgrade the app server."'))
    assert response.status == 200
    body = _body(response)
    assert body == {
        "bridge": {"version": st.BRIDGE_API_VERSION},
        "title": "Upgrade the app server",
        "reason": None,
        "model": "alpha-mini",
        "provider": None,
        "usage": {"input": 310, "output": 9},
    }


def test_generate_reports_no_title_instead_of_a_refusal():
    body = _body(_post(PROMPT, FakeHermes(reply="I'm sorry, I can't help with that.")))
    assert body["title"] is None and body["reason"] == "refusal"
    body = _body(_post(PROMPT, FakeHermes(reply="")))
    assert body["title"] is None and body["reason"] == "empty"


def test_generate_requires_the_gateway_token():
    hermes = FakeHermes()
    response = _post(PROMPT, hermes, adapter=ClosedAdapter())
    assert response.status == 401
    assert hermes.calls == []
    assert _run(st.handle_capabilities(ClosedAdapter(), FakeRequest(), hermes)).status == 401


def test_routes_refuse_when_the_auth_check_is_missing():
    response = _post(PROMPT, adapter=object())
    assert response.status == 503
    assert _body(response)["error"]["code"] == "auth_check_unavailable"


def test_generate_refuses_a_bad_body_without_calling_the_model():
    hermes = FakeHermes()
    broken = _post(None, hermes, broken=True)
    assert broken.status == 400 and _body(broken)["error"]["code"] == "invalid_request"
    empty = _post({"messages": []}, hermes)
    assert empty.status == 400 and _body(empty)["error"]["code"] == "nothing_to_title"
    assert _body(empty)["error"]["type"] == "iris_bridge_error"
    assert hermes.calls == []


def test_generate_says_so_when_the_gateway_cannot_run_a_title_request():
    response = _post(PROMPT, FakeHermes(available=False))
    assert response.status == 503
    assert _body(response)["error"]["code"] == "titling_unavailable"


def test_a_failing_model_call_is_reported_without_its_details():
    response = _post(PROMPT, FakeHermes(fail=RuntimeError("provider said: key sk-abcdefghijklmnop1234 rejected")))
    assert response.status == 502
    body = _body(response)
    assert body["error"]["code"] == "title_failed"
    assert "sk-" not in json.dumps(body)


def test_a_slow_model_call_times_out(monkeypatch):
    monkeypatch.setattr(st, "ROUTE_TIMEOUT_SECONDS", 0.05)
    response = _post(PROMPT, FakeHermes(delay=0.4))
    assert response.status == 504
    assert _body(response)["error"]["code"] == "title_timeout"


def test_capabilities_describe_the_route_and_the_gateway_own_naming():
    hermes = FakeHermes(native={"enabled": True, "model": False})
    body = _body(_run(st.handle_capabilities(OpenAdapter(), FakeRequest(), hermes)))
    assert body == {
        "bridge": {"version": st.BRIDGE_API_VERSION},
        "available": True,
        "native": {"enabled": True, "model": False},
    }
    off = _body(_run(st.handle_capabilities(OpenAdapter(), FakeRequest(), FakeHermes(available=False))))
    assert off["available"] is False


def test_hermes_access_degrades_when_hermes_is_not_importable():
    access = st.HermesAccess()
    # Outside a gateway neither helper exists; both answers must be safe.
    assert access.call_llm() is None or callable(access.call_llm())
    assert set(access.native_titling()) == {"enabled", "model"}


# --------------------------------------------------------------------------- route table


def test_install_routes_extends_the_table_once():
    class Adapter:
        def _http_route_table(self):
            return [("GET", "/health", lambda request: None)]

    assert st.install_routes(Adapter) is True
    assert st.install_routes(Adapter) is True  # idempotent
    rows = Adapter()._http_route_table()
    pairs = [(row[0], row[1]) for row in rows]
    assert pairs == [("GET", "/health"), ("GET", st.ROUTE_PATH), ("POST", st.ROUTE_PATH)]


def test_install_routes_keeps_a_route_the_gateway_already_has():
    native = lambda request: None  # noqa: E731

    class Adapter:
        def _http_route_table(self):
            return [("POST", st.ROUTE_PATH, native)]

    st.install_routes(Adapter)
    rows = Adapter()._http_route_table()
    assert [row for row in rows if row[:2] == ("POST", st.ROUTE_PATH)] == [("POST", st.ROUTE_PATH, native)]


def test_install_routes_reports_an_unknown_adapter_layout():
    class Bare:
        pass

    assert st.install_routes(Bare) is False
    assert st.install_routes(None) is False


# --------------------------------------------------------------------------- model validation & rate limiting


def test_generate_validates_caller_model_against_profile_catalog():
    # Valid model from catalog (case-insensitive) is canonicalized and forwarded.
    hermes = FakeHermes()
    ok = _post({**PROMPT, "provider": "PROVIDER-ALPHA", "model": "Alpha-Pro"}, hermes)
    assert ok.status == 200
    assert hermes.calls[0]["provider"] == "provider-alpha"
    assert hermes.calls[0]["model"] == "alpha-pro"

    # Unknown provider, unauthenticated provider, or unknown model is rejected with 400 and makes zero LLM calls.
    for bad_provider, bad_model in [
        ("unknown-provider", "alpha-mini"),
        ("provider-unauthed", "unauthed-mini"),
        ("provider-alpha", "injected-expensive-model"),
    ]:
        hermes = FakeHermes()
        refused = _post({**PROMPT, "provider": bad_provider, "model": bad_model}, hermes)
        assert refused.status == 400, (bad_provider, bad_model)
        assert _body(refused)["error"]["code"] == "invalid_model"
        assert hermes.calls == []

    # When the catalog API is unavailable (older gateway), caller override is ignored and falls back to default.
    fallback_hermes = FakeHermes(catalog=None)
    fallback = _post({**PROMPT, "provider": "injected", "model": "arbitrary"}, fallback_hermes)
    assert fallback.status == 200
    assert "provider" not in fallback_hermes.calls[0]
    assert "model" not in fallback_hermes.calls[0]


def test_generate_enforces_per_profile_concurrency_and_rate_limits_429(monkeypatch):
    monkeypatch.setattr(st, "MAX_CONCURRENT_TITLES", 1)
    monkeypatch.setattr(st, "MAX_TITLES_PER_WINDOW", 2)
    monkeypatch.setattr(st, "TITLE_RATE_WINDOW_SECONDS", 60.0)

    # Concurrency cap: hold one title call in flight for profile A while another arrives.
    async def run_concurrency():
        adapter = OpenAdapter()
        slow = FakeHermes(delay=0.12)
        req_a1 = FakeRequest(PROMPT, path="/p/agent-alpha/api/iris/titles")
        req_a2 = FakeRequest(PROMPT, path="/p/agent-alpha/api/iris/titles")
        req_b1 = FakeRequest(PROMPT, path="/p/agent-beta/api/iris/titles")

        t1 = asyncio.create_task(st.handle_generate(adapter, req_a1, slow))
        await asyncio.sleep(0.02)
        # Same profile gets 429 while t1 is running.
        blocked = await st.handle_generate(adapter, req_a2, FakeHermes())
        assert blocked.status == 429
        assert _body(blocked)["error"]["code"] == "rate_limited"
        # Different profile is tracked independently and succeeds.
        other = await st.handle_generate(adapter, req_b1, FakeHermes())
        assert other.status == 200
        first = await t1
        assert first.status == 200

    _run(run_concurrency())

    # Second request for agent-alpha succeeds (2/2 in window); third hits 429 rate limit.
    second = _run(st.handle_generate(OpenAdapter(), FakeRequest(PROMPT, path="/p/agent-alpha/api/iris/titles"), FakeHermes()))
    assert second.status == 200
    third = _run(st.handle_generate(OpenAdapter(), FakeRequest(PROMPT, path="/p/agent-alpha/api/iris/titles"), FakeHermes()))
    assert third.status == 429
    assert _body(third)["error"]["code"] == "rate_limited"
