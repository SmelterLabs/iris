import asyncio
import concurrent.futures
import importlib.util
import json
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

import pytest


spec = importlib.util.spec_from_file_location("iris_system_gpu", Path(__file__).resolve().parents[1] / "system_gpu.py")
gpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu)

MIB = 1024 * 1024


@pytest.fixture(autouse=True)
def _reset_reader():
    gpu.reset_gpu_reader()
    yield
    gpu.reset_gpu_reader()


class FakeNvmlLibrary:
    def __init__(
        self,
        devices: list[dict] | None = None,
        *,
        init_rc: int = 0,
        init_delay: float = 0.0,
        include_temperature: bool = True,
    ):
        self.devices = list(devices) if devices is not None else [
            {
                "name": "NVIDIA Demo A",
                "utilization": 13,
                "used": 5734 * MIB,
                "total": 32768 * MIB,
                "temperature": 48,
            },
            {
                "name": "NVIDIA Demo B",
                "utilization": 99,
                "used": 10 * MIB,
                "total": 10 * MIB,
                "temperature": None,
            },
        ]
        self.init_rc = init_rc
        self.init_delay = init_delay
        self.init_calls = 0
        self.shutdown_calls = 0
        self.count_calls = 0
        self.next_count_rc: list[int] = []
        self.next_handle_rc: list[int] = []
        self.next_memory_rc: list[int] = []
        self.next_util_rc: list[int] = []
        self.next_temp_rc: list[int] = []
        if include_temperature:
            self.nvmlDeviceGetTemperature = self._get_temperature

    def nvmlInit_v2(self) -> int:
        self.init_calls += 1
        if self.init_delay:
            time.sleep(self.init_delay)
        return self.init_rc

    def nvmlShutdown(self) -> int:
        self.shutdown_calls += 1
        return 0

    def nvmlDeviceGetCount_v2(self, out_count) -> int:
        self.count_calls += 1
        if self.next_count_rc:
            rc = self.next_count_rc.pop(0)
            if rc != 0:
                return rc
        out_count._obj.value = len(self.devices)
        return 0

    def nvmlDeviceGetHandleByIndex_v2(self, index: int, out_handle) -> int:
        if self.next_handle_rc:
            rc = self.next_handle_rc.pop(0)
            if rc != 0:
                return rc
        out_handle._obj.value = index + 1
        return 0

    def nvmlDeviceGetName(self, handle, buf, _length: int) -> int:
        dev = self.devices[handle.value - 1]
        buf.value = dev["name"].encode("utf-8")
        return 0

    def nvmlDeviceGetMemoryInfo(self, handle, out_mem) -> int:
        if self.next_memory_rc:
            rc = self.next_memory_rc.pop(0)
            if rc != 0:
                return rc
        dev = self.devices[handle.value - 1]
        out_mem._obj.total = dev["total"]
        out_mem._obj.used = dev["used"]
        out_mem._obj.free = max(0, dev["total"] - dev["used"])
        return 0

    def nvmlDeviceGetUtilizationRates(self, handle, out_util) -> int:
        if self.next_util_rc:
            rc = self.next_util_rc.pop(0)
            if rc != 0:
                return rc
        dev = self.devices[handle.value - 1]
        out_util._obj.gpu = dev["utilization"]
        out_util._obj.memory = 0
        return 0

    def _get_temperature(self, handle, _sensor: int, out_temp) -> int:
        if self.next_temp_rc:
            rc = self.next_temp_rc.pop(0)
            if rc != 0:
                return rc
        dev = self.devices[handle.value - 1]
        if dev["temperature"] is None:
            return 3  # NVML_ERROR_NOT_SUPPORTED
        out_temp._obj.value = dev["temperature"]
        return 0


def test_parse_readings():
    devices = gpu.parse_readings(
        "0, NVIDIA Demo, 13, 5734, 32768, 48\n"
        "1, NVIDIA Demo, 99, 10, 10, N/A\n"
        "2, Unsupported, N/A, 0, 12, 0\n"
        "3, Invalid, 1, 11, 10, 8"
    )
    assert len(devices) == 2
    assert devices[0]["memoryUsedBytes"] == 5734 * MIB
    assert devices[1]["temperature"] is None


def test_bounded_probe_and_missing_driver(monkeypatch):
    def timeout(*args, **kwargs):
        assert kwargs["timeout"] == 2
        assert args[0][0] == "nvidia-smi"
        raise subprocess.TimeoutExpired(args[0], 2)

    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: None)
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


def test_persistent_nvml_reuses_handle_and_skips_smi(monkeypatch):
    fake = FakeNvmlLibrary(
        devices=[
            {"name": "NVIDIA Demo A", "utilization": 13, "used": 5734 * MIB, "total": 32768 * MIB, "temperature": 48},
            {"name": "NVIDIA Demo B", "utilization": 99, "used": 10 * MIB, "total": 10 * MIB, "temperature": None},
            {"name": "Invalid Util", "utilization": 101, "used": 1 * MIB, "total": 10 * MIB, "temperature": 40},
        ]
    )
    smi_calls = 0

    def fail_smi(*args, **kwargs):
        nonlocal smi_calls
        smi_calls += 1
        raise AssertionError("nvidia-smi should not be spawned while NVML is healthy")

    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: fake)
    monkeypatch.setattr(gpu.subprocess, "run", fail_smi)

    expected = [
        {
            "index": 0,
            "name": "NVIDIA Demo A",
            "utilization": 13,
            "memoryUsedBytes": 5734 * MIB,
            "memoryTotalBytes": 32768 * MIB,
            "temperature": 48,
        },
        {
            "index": 1,
            "name": "NVIDIA Demo B",
            "utilization": 99,
            "memoryUsedBytes": 10 * MIB,
            "memoryTotalBytes": 10 * MIB,
            "temperature": None,
        },
    ]
    for _ in range(20):
        assert gpu.read_gpus() == expected

    # Count-based guard: 1 NVML init across 20 polls, 0 subprocess spawns.
    assert fake.init_calls == 1
    assert fake.shutdown_calls == 0
    assert fake.count_calls == 20
    assert smi_calls == 0

    gpu.reset_gpu_reader()
    gpu.reset_gpu_reader()
    assert fake.shutdown_calls == 1


def test_nvml_and_smi_output_schema_parity(monkeypatch):
    smi_output = (
        "0, NVIDIA Demo A, 13, 5734, 32768, 48\n"
        "1, NVIDIA Demo B, 99, 10, 10, N/A\n"
    )
    smi_devices = gpu.parse_readings(smi_output)
    fake = FakeNvmlLibrary()
    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: fake)
    nvml_devices = gpu.read_gpus()
    assert nvml_devices == smi_devices


@pytest.mark.parametrize("error_code", [1, 15, 22])
def test_nvml_driver_reset_shuts_down_and_reinitializes(monkeypatch, error_code):
    fake = FakeNvmlLibrary()
    smi_calls = 0

    def count_smi(*args, **kwargs):
        nonlocal smi_calls
        smi_calls += 1
        return SimpleNamespace(returncode=0, stdout="")

    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: fake)
    monkeypatch.setattr(gpu.subprocess, "run", count_smi)

    first = gpu.read_gpus()
    assert len(first) == 2
    assert fake.init_calls == 1
    assert fake.shutdown_calls == 0

    # Inject a driver reset / lost-GPU error on the next poll.
    fake.next_memory_rc.append(error_code)
    recovered = gpu.read_gpus()
    assert recovered == first
    assert fake.shutdown_calls == 1
    assert fake.init_calls == 2
    assert smi_calls == 0

    # Subsequent polls reuse the recovered persistent handle.
    assert gpu.read_gpus() == first
    assert fake.init_calls == 2
    assert fake.shutdown_calls == 1


def test_nvml_error_falls_back_to_smi_and_recovers_after_cooldown(monkeypatch):
    now = [1000.0]
    fake = FakeNvmlLibrary()
    smi_calls = 0
    smi_stdout = "0, NVIDIA Demo A, 13, 5734, 32768, 48\n"

    def run_smi(*args, **kwargs):
        nonlocal smi_calls
        smi_calls += 1
        return SimpleNamespace(returncode=0, stdout=smi_stdout)

    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: fake)
    monkeypatch.setattr(gpu.subprocess, "run", run_smi)
    monkeypatch.setattr(gpu.time, "monotonic", lambda: now[0])

    assert len(gpu.read_gpus()) == 2
    assert fake.init_calls == 1

    # Driver fails both live query and immediate re-init -> falls back to nvidia-smi.
    fake.next_count_rc.append(15)
    fake.init_rc = 9  # NVML_ERROR_DRIVER_NOT_LOADED
    fallback = gpu.read_gpus()
    assert len(fallback) == 1
    assert fallback[0]["name"] == "NVIDIA Demo A"
    assert fake.shutdown_calls == 1
    assert fake.init_calls == 2
    assert smi_calls == 1

    # Within cooldown, nvidia-smi keeps answering without hammering nvmlInit_v2.
    for step in (3.0, 6.0, 60.0):
        now[0] = 1000.0 + step
        assert len(gpu.read_gpus()) == 1
    assert fake.init_calls == 2
    assert smi_calls == 4

    # Once cooldown expires and NVML recovers, persistent NVML takes over again.
    fake.init_rc = 0
    now[0] = 1000.0 + gpu.PROBE_RETRY_INTERVAL_SECONDS
    assert len(gpu.read_gpus()) == 2
    assert fake.init_calls == 3
    assert smi_calls == 4

    now[0] += 3.0
    assert len(gpu.read_gpus()) == 2
    assert fake.init_calls == 3
    assert smi_calls == 4


def test_nvml_missing_symbol_falls_back_and_optional_temp_supported(monkeypatch):
    # Missing required symbol -> falls back cleanly to nvidia-smi.
    incomplete = SimpleNamespace(nvmlInit_v2=lambda: 0)
    smi_calls = 0

    def run_smi(*args, **kwargs):
        nonlocal smi_calls
        smi_calls += 1
        return SimpleNamespace(returncode=0, stdout="0, NVIDIA Demo, 25, 100, 1000, 50\n")

    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: incomplete)
    monkeypatch.setattr(gpu.subprocess, "run", run_smi)
    devices = gpu.read_gpus()
    assert len(devices) == 1
    assert devices[0]["name"] == "NVIDIA Demo"
    assert smi_calls == 1

    # Missing optional temperature symbol -> NVML still works with temperature=None.
    gpu.reset_gpu_reader()
    fake_no_temp = FakeNvmlLibrary(include_temperature=False)
    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: fake_no_temp)
    devices = gpu.read_gpus()
    assert len(devices) == 2
    assert all(device["temperature"] is None for device in devices)
    assert smi_calls == 1


def test_non_nvidia_negative_probe_cooldown_and_expiry(monkeypatch):
    now = [500.0]
    load_calls = 0
    smi_calls = 0
    fake_nvml: list[FakeNvmlLibrary | None] = [None]

    def load_lib():
        nonlocal load_calls
        load_calls += 1
        return fake_nvml[0]

    def missing_smi(*args, **kwargs):
        nonlocal smi_calls
        smi_calls += 1
        raise FileNotFoundError("nvidia-smi")

    monkeypatch.setattr(gpu, "_load_nvml_library", load_lib)
    monkeypatch.setattr(gpu.subprocess, "run", missing_smi)
    monkeypatch.setattr(gpu.time, "monotonic", lambda: now[0])

    # 200 polls inside the 5-minute cooldown trigger only 1 failed probe.
    for tick in range(200):
        now[0] = 500.0 + tick * 1.4
        assert gpu.read_gpus() == []
    assert load_calls == 1
    assert smi_calls == 1

    # After cooldown expires, a re-probe runs and picks up newly available NVML.
    fake_nvml[0] = FakeNvmlLibrary()
    now[0] = 500.0 + gpu.PROBE_RETRY_INTERVAL_SECONDS
    devices = gpu.read_gpus()
    assert len(devices) == 2
    assert load_calls == 2
    assert smi_calls == 1
    assert fake_nvml[0].init_calls == 1

    # Follow-up polls reuse the newly opened handle.
    now[0] += 3.0
    assert len(gpu.read_gpus()) == 2
    assert load_calls == 2
    assert fake_nvml[0].init_calls == 1


def test_zero_gpu_nvml_shuts_down_and_backs_off(monkeypatch):
    now = [100.0]
    fake = FakeNvmlLibrary(devices=[])
    smi_calls = 0

    def empty_smi(*args, **kwargs):
        nonlocal smi_calls
        smi_calls += 1
        return SimpleNamespace(returncode=0, stdout="")

    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: fake)
    monkeypatch.setattr(gpu.subprocess, "run", empty_smi)
    monkeypatch.setattr(gpu.time, "monotonic", lambda: now[0])

    assert gpu.read_gpus() == []
    assert fake.init_calls == 1
    assert fake.shutdown_calls == 1
    assert smi_calls == 1

    for tick in range(1, 20):
        now[0] = 100.0 + tick * 6.0
        assert gpu.read_gpus() == []
    assert fake.init_calls == 1
    assert fake.shutdown_calls == 1
    assert smi_calls == 1


def test_concurrent_reads_share_single_nvml_session(monkeypatch):
    fake = FakeNvmlLibrary(init_delay=0.02)
    smi_calls = 0

    def fail_smi(*args, **kwargs):
        nonlocal smi_calls
        smi_calls += 1
        raise AssertionError("nvidia-smi should not be called")

    monkeypatch.setattr(gpu, "_load_nvml_library", lambda: fake)
    monkeypatch.setattr(gpu.subprocess, "run", fail_smi)

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda _: gpu.read_gpus(), range(8)))

    assert all(len(devices) == 2 for devices in results)
    assert all(devices == results[0] for devices in results)
    assert fake.init_calls == 1
    assert fake.shutdown_calls == 0
    assert smi_calls == 0
