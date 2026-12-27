"""Read-only host NVIDIA GPU telemetry, using NVML with an nvidia-smi fallback."""
from __future__ import annotations

import asyncio
import atexit
import csv
import ctypes
import functools
import json
import os
import subprocess
import threading
import time
from types import SimpleNamespace
from typing import Any

ROUTE = "/api/iris/system/gpu"
QUERY = "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu"
MIB = 1024 * 1024
PROBE_RETRY_INTERVAL_SECONDS = 300.0

_NVML_SUCCESS = 0
_NVML_TEMPERATURE_GPU = 0
_NVML_RESET_ERRORS = frozenset({
    1,   # NVML_ERROR_UNINITIALIZED
    15,  # NVML_ERROR_GPU_IS_LOST
    22,  # NVML_ERROR_RESET_REQUIRED
})


class _NvmlMemory(ctypes.Structure):
    _fields_ = [
        ("total", ctypes.c_uint64),
        ("free", ctypes.c_uint64),
        ("used", ctypes.c_uint64),
    ]


class _NvmlUtilization(ctypes.Structure):
    _fields_ = [
        ("gpu", ctypes.c_uint),
        ("memory", ctypes.c_uint),
    ]


def _build_device(
    index: int,
    name: str,
    utilization: int,
    used_bytes: int,
    total_bytes: int,
    temperature: int | None,
) -> dict[str, Any] | None:
    label = name.strip()
    if not label or not 0 <= utilization <= 100 or total_bytes <= 0 or not 0 <= used_bytes <= total_bytes:
        return None
    return {
        "index": index,
        "name": label,
        "utilization": utilization,
        "memoryUsedBytes": used_bytes,
        "memoryTotalBytes": total_bytes,
        "temperature": temperature,
    }


def parse_readings(output: str) -> list[dict[str, Any]]:
    devices = []
    for row in csv.reader(output.splitlines()):
        if len(row) != 6:
            continue
        index, name, utilization, used, total, temperature = [field.strip() for field in row]
        if not all(field.isdecimal() for field in (index, utilization, used, total)):
            continue
        device = _build_device(
            int(index),
            name,
            int(utilization),
            int(used) * MIB,
            int(total) * MIB,
            int(temperature) if temperature.isdecimal() else None,
        )
        if device is not None:
            devices.append(device)
    return devices


def _read_smi() -> list[dict[str, Any]]:
    try:
        result = subprocess.run(
            ["nvidia-smi", QUERY, "--format=csv,noheader,nounits"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            errors="replace",
            timeout=2,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0,
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    return parse_readings(result.stdout) if result.returncode == 0 else []


def _load_nvml_library() -> Any | None:
    if os.name == "nt":
        candidates = []
        if system_root := os.environ.get("SystemRoot"):
            candidates.append(os.path.join(system_root, "System32", "nvml.dll"))
        if program_files := os.environ.get("ProgramFiles"):
            candidates.append(os.path.join(program_files, "NVIDIA Corporation", "NVSMI", "nvml.dll"))
    else:
        candidates = ["libnvidia-ml.so.1"]

    for path in candidates:
        try:
            return ctypes.CDLL(path)
        except OSError:
            continue
    return None


class _NvmlSession:
    """Persistent NVML library handle initialized once and reused across polls."""

    def __init__(
        self,
        library: Any,
        shutdown: Any,
        get_count: Any,
        get_handle: Any,
        get_name: Any,
        get_memory: Any,
        get_utilization: Any,
        get_temperature: Any | None,
    ) -> None:
        self._library = library
        self._shutdown = shutdown
        self._get_count = get_count
        self._get_handle = get_handle
        self._get_name = get_name
        self._get_memory = get_memory
        self._get_utilization = get_utilization
        self._get_temperature = get_temperature
        self._closed = False

    @classmethod
    def open(cls) -> _NvmlSession | None:
        library = _load_nvml_library()
        if library is None:
            return None

        init = getattr(library, "nvmlInit_v2", None)
        shutdown = getattr(library, "nvmlShutdown", None)
        get_count = getattr(library, "nvmlDeviceGetCount_v2", None)
        get_handle = getattr(library, "nvmlDeviceGetHandleByIndex_v2", None)
        get_name = getattr(library, "nvmlDeviceGetName", None)
        get_memory = getattr(library, "nvmlDeviceGetMemoryInfo", None)
        get_utilization = getattr(library, "nvmlDeviceGetUtilizationRates", None)
        get_temperature = getattr(library, "nvmlDeviceGetTemperature", None)
        if not all((init, shutdown, get_count, get_handle, get_name, get_memory, get_utilization)):
            return None

        if isinstance(library, ctypes.CDLL):
            init.argtypes = []
            init.restype = ctypes.c_int
            shutdown.argtypes = []
            shutdown.restype = ctypes.c_int
            get_count.argtypes = [ctypes.POINTER(ctypes.c_uint)]
            get_count.restype = ctypes.c_int
            get_handle.argtypes = [ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p)]
            get_handle.restype = ctypes.c_int
            get_name.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint]
            get_name.restype = ctypes.c_int
            get_memory.argtypes = [ctypes.c_void_p, ctypes.POINTER(_NvmlMemory)]
            get_memory.restype = ctypes.c_int
            get_utilization.argtypes = [ctypes.c_void_p, ctypes.POINTER(_NvmlUtilization)]
            get_utilization.restype = ctypes.c_int
            if get_temperature is not None:
                get_temperature.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.POINTER(ctypes.c_uint)]
                get_temperature.restype = ctypes.c_int

        if init() != _NVML_SUCCESS:
            return None
        return cls(
            library,
            shutdown,
            get_count,
            get_handle,
            get_name,
            get_memory,
            get_utilization,
            get_temperature,
        )

    def query(self) -> tuple[str, list[dict[str, Any]]]:
        count = ctypes.c_uint(0)
        if self._get_count(ctypes.byref(count)) != _NVML_SUCCESS:
            return ("error", [])
        if count.value == 0:
            return ("empty", [])

        devices: list[dict[str, Any]] = []
        any_error = False
        mem = _NvmlMemory()
        util = _NvmlUtilization()
        temp = ctypes.c_uint(0)

        for index in range(count.value):
            handle = ctypes.c_void_p()
            rc = self._get_handle(index, ctypes.byref(handle))
            if rc != _NVML_SUCCESS:
                if rc in _NVML_RESET_ERRORS:
                    return ("error", [])
                any_error = True
                continue

            name_buf = ctypes.create_string_buffer(128)
            rc_name = self._get_name(handle, name_buf, len(name_buf))
            if rc_name != _NVML_SUCCESS:
                if rc_name in _NVML_RESET_ERRORS:
                    return ("error", [])
                any_error = True
                continue

            rc_mem = self._get_memory(handle, ctypes.byref(mem))
            if rc_mem != _NVML_SUCCESS:
                if rc_mem in _NVML_RESET_ERRORS:
                    return ("error", [])
                any_error = True
                continue

            rc_util = self._get_utilization(handle, ctypes.byref(util))
            if rc_util != _NVML_SUCCESS:
                if rc_util in _NVML_RESET_ERRORS:
                    return ("error", [])
                any_error = True
                continue

            temp_reading: int | None = None
            if self._get_temperature is not None:
                rc_temp = self._get_temperature(handle, _NVML_TEMPERATURE_GPU, ctypes.byref(temp))
                if rc_temp == _NVML_SUCCESS:
                    temp_reading = int(temp.value)
                elif rc_temp in _NVML_RESET_ERRORS:
                    return ("error", [])

            device = _build_device(
                index,
                name_buf.value.decode("utf-8", "replace"),
                int(util.gpu),
                int(mem.used),
                int(mem.total),
                temp_reading,
            )
            if device is not None:
                devices.append(device)

        if devices:
            return ("devices", devices)
        if any_error:
            return ("error", [])
        return ("empty", [])

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._shutdown()
        finally:
            self._library = None


class _GpuReader:
    """Thread-safe persistent NVML reader with driver-reset recovery and negative-probe cooldown."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._session: _NvmlSession | None = None
        self._nvml_retry_after: float | None = None
        self._unavailable_until: float | None = None

    def _close_session(self) -> None:
        session = self._session
        self._session = None
        if session is not None:
            session.close()

    def reset(self) -> None:
        with self._lock:
            self._close_session()
            self._nvml_retry_after = None
            self._unavailable_until = None

    def read(self) -> list[dict[str, Any]]:
        with self._lock:
            now = time.monotonic()
            if self._unavailable_until is not None and now < self._unavailable_until:
                return []

            had_session = self._session is not None
            if not had_session and (self._nvml_retry_after is None or now >= self._nvml_retry_after):
                session = _NvmlSession.open()
                if session is not None:
                    self._session = session
                    self._nvml_retry_after = None
                else:
                    self._nvml_retry_after = now + PROBE_RETRY_INTERVAL_SECONDS

            if self._session is not None:
                status, devices = self._session.query()
                if status == "devices":
                    self._unavailable_until = None
                    return devices
                if status == "empty":
                    self._close_session()
                    self._nvml_retry_after = now + PROBE_RETRY_INTERVAL_SECONDS
                else:
                    self._close_session()
                    if had_session:
                        fresh = _NvmlSession.open()
                        if fresh is not None:
                            fresh_status, fresh_devices = fresh.query()
                            if fresh_status == "devices":
                                self._session = fresh
                                self._nvml_retry_after = None
                                self._unavailable_until = None
                                return fresh_devices
                            fresh.close()
                    self._nvml_retry_after = now + PROBE_RETRY_INTERVAL_SECONDS

            smi_devices = _read_smi()
            if smi_devices:
                self._unavailable_until = None
                return smi_devices
            self._unavailable_until = now + PROBE_RETRY_INTERVAL_SECONDS
            return []


_READER = _GpuReader()


def reset_gpu_reader() -> None:
    """Close any open NVML handle and clear cached probe backoff state."""
    _READER.reset()


atexit.register(reset_gpu_reader)


def read_gpus() -> list[dict[str, Any]]:
    return _READER.read()


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web
    except ImportError:
        return SimpleNamespace(status=status, text=json.dumps(payload))
    return web.json_response(payload, status=status, headers={"Cache-Control": "no-store"})


async def handle_gpu(adapter: Any, request: Any) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _json({"error": {"message": "Gateway auth check unavailable."}}, 503)
    if (denied := check(request)) is not None:
        return denied
    devices = await asyncio.to_thread(read_gpus)
    return _json({"gpus": devices})


def install_routes(adapter_cls: Any) -> bool:
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        return False
    if getattr(orig, "_iris_gpu_route_patched", False):
        return True

    @functools.wraps(orig)
    def wrapped(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))

        async def route(request: Any) -> Any:
            return await handle_gpu(self, request)

        if not any(row[:2] == ("GET", ROUTE) or row[:2] == ["GET", ROUTE] for row in routes):
            routes.append(("GET", ROUTE, route))
        return routes

    wrapped._iris_gpu_route_patched = True
    adapter_cls._http_route_table = wrapped
    return True
