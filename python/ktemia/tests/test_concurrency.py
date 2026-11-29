"""Client-side concurrency cap: learned from X-Concurrency-Limit, or fixed by the caller."""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest

from ktemia import AsyncKtemia, Ktemia, KtemiaError


class Peak:
    def __init__(self) -> None:
        self.now = 0
        self.peak = 0
        self.lock = threading.Lock()

    def enter(self) -> None:
        with self.lock:
            self.now += 1
            self.peak = max(self.peak, self.now)

    def leave(self) -> None:
        with self.lock:
            self.now -= 1


def sync_client(limit_header: str | None, **kw) -> tuple[Ktemia, Peak]:
    peak = Peak()

    def handler(request: httpx.Request) -> httpx.Response:
        peak.enter()
        time.sleep(0.03)
        peak.leave()
        headers = {"X-Concurrency-Limit": limit_header} if limit_header else {}
        return httpx.Response(200, json={"plan": {"name": "pro"}}, headers=headers)

    return Ktemia(api_key="k", http_client=httpx.Client(transport=httpx.MockTransport(handler)), **kw), peak


def run_parallel(kt: Ktemia, n: int) -> None:
    with ThreadPoolExecutor(max_workers=n) as pool:
        list(pool.map(lambda _: kt.key_status(), range(n)))


def test_sync_learns_limit_from_header():
    kt, peak = sync_client("2")
    kt.key_status()  # teaches the limit
    run_parallel(kt, 8)
    assert peak.peak == 2


def test_sync_fixed_limit_ignores_header():
    kt, peak = sync_client("10", max_concurrent=1)
    run_parallel(kt, 5)
    assert peak.peak == 1


def test_sync_cap_can_be_turned_off():
    kt, peak = sync_client("2", max_concurrent=False)
    kt.key_status()
    run_parallel(kt, 6)
    assert peak.peak == 6


async def test_async_learns_limit_from_header():
    peak = Peak()

    async def handler(request: httpx.Request) -> httpx.Response:
        peak.enter()
        await asyncio.sleep(0.03)
        peak.leave()
        return httpx.Response(200, json={"plan": {}}, headers={"X-Concurrency-Limit": "3"})

    kt = AsyncKtemia(api_key="k", http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    await kt.key_status()
    await asyncio.gather(*(kt.key_status() for _ in range(9)))
    assert peak.peak == 3


def test_concurrency_refusal_message():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            429,
            json={"success": False, "error": {"code": "RATE_LIMIT_EXCEEDED",
                                              "message": "Too many requests running at once. The free plan allows 2 at the same time."}},
            headers={"Retry-After": "1", "X-Concurrency-Limit": "2"},
        )

    kt = Ktemia(api_key="k", http_client=httpx.Client(transport=httpx.MockTransport(handler)), max_retries=0)
    with pytest.raises(KtemiaError) as info:
        kt.key_status()
    assert info.value.code == "RATE_LIMIT_EXCEEDED" and info.value.retryable
    assert "allows 2 at the same time" in info.value.message
    assert "rate limit, not the monthly quota: wait 1 second and retry" in info.value.message
