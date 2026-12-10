from __future__ import annotations

import importlib.util
from pathlib import Path
import pytest

MODULE_PATH = Path(__file__).resolve().parent.parent / "account_pool.py"
spec = importlib.util.spec_from_file_location("account_pool", MODULE_PATH)
assert spec and spec.loader
account_pool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(account_pool)


def test_list_pool_strips_secrets_and_sorts_multi_account_first():
    raw = {
        "deepseek": [
            {"id": "d1", "label": "DEEPSEEK_API_KEY", "auth_type": "api_key", "priority": 0, "api_key": "sk-secret"}
        ],
        "claude-subscription-directsdk-experimental": [
            {"id": "c2", "label": "second@example.com", "auth_type": "oauth", "priority": 1, "access_token": "tok-2"},
            {"id": "c1", "label": "first@example.com", "auth_type": "oauth", "priority": 0, "access_token": "tok-1"},
        ],
    }
    payload = account_pool.list_pool_payload(read_pool=lambda: raw)
    assert len(payload["providers"]) == 2
    assert payload["providers"][0]["provider"] == "claude-subscription-directsdk-experimental"
    accounts = payload["providers"][0]["accounts"]
    assert [a["id"] for a in accounts] == ["c1", "c2"]
    assert accounts[0]["active"] is True
    assert accounts[1]["active"] is False
    for acc in accounts:
        assert "access_token" not in acc
        assert "api_key" not in acc


def test_promote_credential_moves_target_to_priority_zero():
    store = {
        "openai-codex": [
            {"id": "a1", "label": "acct-one", "auth_type": "oauth", "priority": 0, "access_token": "secret-1"},
            {"id": "a2", "label": "acct-two", "auth_type": "oauth", "priority": 1, "access_token": "secret-2"},
            {"id": "a3", "label": "acct-three", "auth_type": "oauth", "priority": 2, "access_token": "secret-3"},
        ]
    }

    def fake_read(provider_id=None):
        return store.get(provider_id, []) if provider_id else store

    def fake_write(provider_id, entries, **_kwargs):
        store[provider_id] = entries
        return entries

    res = account_pool.promote_credential("openai-codex", "a3", read_pool=fake_read, write_pool=fake_write)
    assert [a["id"] for a in res["accounts"]] == ["a3", "a1", "a2"]
    assert [a["priority"] for a in res["accounts"]] == [0, 1, 2]
    assert res["accounts"][0]["active"] is True
    # Tokens remain preserved on disk even though omitted from the response.
    assert store["openai-codex"][0]["access_token"] == "secret-3"


def test_reset_provider_cooldowns_clears_status_and_records_cleared_ids():
    store = {
        "openai-codex": [
            {
                "id": "a1",
                "label": "acct-one",
                "auth_type": "oauth",
                "priority": 0,
                "last_status": "rate_limited",
                "last_error_reason": "429",
            }
        ]
    }
    seen_cleared = []

    def fake_read(provider_id=None):
        return store.get(provider_id, []) if provider_id else store

    def fake_write(provider_id, entries, **kwargs):
        seen_cleared.extend(kwargs.get("status_cleared_ids") or [])
        store[provider_id] = entries
        return entries

    res = account_pool.reset_provider_cooldowns("openai-codex", read_pool=fake_read, write_pool=fake_write)
    assert seen_cleared == ["a1"]
    assert res["accounts"][0]["status"] == "ready"
    assert res["accounts"][0]["status_detail"] is None


def test_promote_unknown_credential_raises_key_error():
    with pytest.raises(KeyError):
        account_pool.promote_credential(
            "openai-codex",
            "missing",
            read_pool=lambda _p=None: [{"id": "a1", "label": "acct-one", "priority": 0}],
            write_pool=lambda _p, e, **_k: e,
        )


def test_reorder_credentials_assigns_sequential_priorities():
    store = {
        "claude": [
            {"id": "c1", "label": "one@example.com", "auth_type": "oauth", "priority": 0},
            {"id": "c2", "label": "two@example.com", "auth_type": "oauth", "priority": 1},
            {"id": "c3", "label": "three@example.com", "auth_type": "oauth", "priority": 2},
        ]
    }
    res = account_pool.reorder_credentials(
        "claude",
        ["c3", "c1", "c2"],
        read_pool=lambda p=None: store.get(p, []) if p else store,
        write_pool=lambda p, e, **_k: store.__setitem__(p, e) or e,
    )
    assert [a["id"] for a in res["accounts"]] == ["c3", "c1", "c2"]
    assert [a["priority"] for a in res["accounts"]] == [0, 1, 2]
    assert res["accounts"][0]["active"] is True

