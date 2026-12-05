"""One error hierarchy for every provider.

`kind` is the normalised category the rest of Marquee branches on; `code`/`detail` keep the provider's own wording
for logs and the admin panel (never a key or a signed URL: adapters must not put either into an error).
"""

from __future__ import annotations

KINDS = ("auth", "rate_limited", "not_cached", "unavailable", "unsupported", "not_found", "quota", "upstream")


class ProviderError(Exception):
    kind = "upstream"

    def __init__(self, code: str, detail: str = "", status: int | None = None, provider: str = ""):
        super().__init__(f"{code}: {detail}")
        self.code, self.detail, self.status, self.provider = code, detail, status, provider

    def public(self) -> dict:
        return {"code": self.code, "kind": self.kind, "provider": self.provider, "message": self.detail}


class ProviderAuthError(ProviderError):
    kind = "auth"


class ProviderRateLimited(ProviderError):
    kind = "rate_limited"

    def __init__(self, code: str, detail: str = "", status: int | None = None, provider: str = "", retry_after: float | None = None):
        super().__init__(code, detail, status, provider)
        self.retry_after = retry_after


class ProviderNotCached(ProviderError):
    kind = "not_cached"


class ProviderUnavailable(ProviderError):
    """Down, timing out, in maintenance, or skipped because its circuit breaker is open."""

    kind = "unavailable"


class ProviderUnsupported(ProviderError):
    kind = "unsupported"


class ProviderNotFound(ProviderError):
    kind = "not_found"


class ProviderQuota(ProviderError):
    """Account limits: fair-use, active-download slots, daily traffic, not premium."""

    kind = "quota"


class ProviderUpstream(ProviderError):
    kind = "upstream"


BY_KIND: dict[str, type[ProviderError]] = {
    "auth": ProviderAuthError,
    "rate_limited": ProviderRateLimited,
    "not_cached": ProviderNotCached,
    "unavailable": ProviderUnavailable,
    "unsupported": ProviderUnsupported,
    "not_found": ProviderNotFound,
    "quota": ProviderQuota,
    "upstream": ProviderUpstream,
}


def make(kind: str, code: str, detail: str = "", status: int | None = None, provider: str = "") -> ProviderError:
    return BY_KIND.get(kind, ProviderUpstream)(code, detail, status, provider)


# Errors that say something about the provider's health (count towards its circuit breaker). Auth/quota/not_found/
# not_cached/unsupported are answers, not outages.
HEALTH_KINDS = {"unavailable", "upstream", "rate_limited"}
