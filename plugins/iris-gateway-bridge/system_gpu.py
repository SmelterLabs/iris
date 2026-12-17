"""Read-only host NVIDIA GPU telemetry, using the installed driver utility."""
from __future__ import annotations

import asyncio
import csv
import functools
import json
import os
import subprocess
from types import SimpleNamespace
from typing import Any

ROUTE = "/api/iris/system/gpu"
QUERY = "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu"
MIB = 1024 * 1024


def parse_readings(output: str) -> list[dict[str, Any]]:
    devices = []
    for row in csv.reader(output.splitlines()):
        if len(row) != 6:
            continue
        index, name, utilization, used, total, temperature = [field.strip() for field in row]
        if not name or not all(field.isdecimal() for field in (index, utilization, used, total)):
            continue
        if int(utilization) > 100 or not 0 <= int(used) <= int(total) or int(total) == 0:
            continue
        devices.append({
            "index": int(index),
            "name": name,
            "utilization": int(utilization),
            "memoryUsedBytes": int(used) * MIB,
            "memoryTotalBytes": int(total) * MIB,
            "temperature": int(temperature) if temperature.isdecimal() else None,
        })
    return devices


def read_gpus() -> list[dict[str, Any]]:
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
