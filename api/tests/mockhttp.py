"""Mocked outbound HTTP for provider tests: swaps the shared httpx client for one on an httpx.MockTransport.

    with mock_http(handler) as calls: ...   # handler(request) -> httpx.Response; `calls` records every request
"""

import contextlib
import json

import httpx

from app import http


@contextlib.contextmanager
def mock_http(handler):
    calls: list[httpx.Request] = []

    def wrapped(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return handler(req)

    old = http._client
    http._client = httpx.AsyncClient(transport=httpx.MockTransport(wrapped), follow_redirects=False)
    try:
        yield calls
    finally:
        http._client = old


def j(data, status: int = 200, headers: dict | None = None) -> httpx.Response:
    return httpx.Response(status, content=json.dumps(data).encode(), headers={"content-type": "application/json", **(headers or {})})


def form(req: httpx.Request) -> dict:
    """Decode an x-www-form-urlencoded body (lists for repeated keys)."""
    from urllib.parse import parse_qs

    return {k: (v if len(v) > 1 else v[0]) for k, v in parse_qs(req.content.decode()).items()}
