import asyncio
import importlib.util
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace


spec = importlib.util.spec_from_file_location("iris_system_gpu", Path(__file__).resolve().parents[1] / "system_gpu.py")
gpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu)


def test_parse_readings():
    devices = gpu.parse_readings("0, NVIDIA Demo, 13, 5734, 32768, 48\n1, NVIDIA Demo, 99, 10, 10, N/A\n2, Unsupported, N/A, 0, 12, 0\n3, Invalid, 1, 11, 10, 8")
    assert len(devices) == 2
    assert devices[0]["memoryUsedBytes"] == 5734 * 1024 * 1024
    assert devices[1]["temperature"] is None


def test_bounded_probe_and_missing_driver(monkeypatch):
    def timeout(*args, **kwargs):
        assert kwargs["timeout"] == 2
        assert args[0][0] == "nvidia-smi"
        raise subprocess.TimeoutExpired(args[0], 2)

    monkeypatch.setattr(gpu.subprocess, "run", timeout)
    assert gpu.read_gpus() == []


def test_route_auth_and_registration(monkeypatch):
    class Adapter:
        def _http_route_table(self):
            return []

        def _check_auth(self, request):
            return None if request == "allowed" else SimpleNamespace(status=401)

    calls = []
    monkeypatch.setattr(gpu, "read_gpus", lambda: calls.append(True) or [])
    assert gpu.install_routes(Adapter)
    assert gpu.install_routes(Adapter)
    [(method, path, handler)] = Adapter()._http_route_table()
    assert (method, path) == ("GET", "/api/iris/system/gpu")
    assert asyncio.run(handler("denied")).status == 401
    assert asyncio.run(gpu.handle_gpu(object(), None)).status == 503
    assert not calls
    response = asyncio.run(handler("allowed"))
    assert response.status == 200
    assert json.loads(response.text) == {"gpus": []}
    assert calls == [True]
