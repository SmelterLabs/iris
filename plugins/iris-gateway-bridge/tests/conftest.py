from __future__ import annotations

import os

import pytest


@pytest.fixture
def link_in_place_of():
    """Puts a link to one folder in the place of another, as anyone who can write there can do
    between the check of a path and its use. The links are removed before the folders are."""
    links = []

    def put(folder, target):
        if folder.exists():
            folder.rename(folder.with_name(f"{folder.name}-before"))
        if os.name == "nt":  # a junction needs no special rights
            import _winapi

            _winapi.CreateJunction(str(target), str(folder))
        else:
            folder.symlink_to(target, target_is_directory=True)
        links.append(folder)

    yield put
    for link in links:
        os.rmdir(link) if os.name == "nt" else os.unlink(link)


@pytest.fixture
def no_known_homes(tmp_path, monkeypatch):
    """No Hermes or Iris folder of the computer the tests run on is known; ``~`` is an empty one."""
    account = tmp_path / "account"
    account.mkdir()
    for name in ("HERMES_HOME", "IRIS_CONFIG_PATH", "XDG_CONFIG_HOME"):
        monkeypatch.delenv(name, raising=False)
    for name in ("HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA"):
        monkeypatch.setenv(name, str(account))
    return account
