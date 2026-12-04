"""Redact credentials from log records and from error text shown to viewers.

Upstream URLs can carry API keys or signed tokens in their query (TMDB api_key=, TorBox token=, ...). httpx
exception messages include the URL, so a logged traceback or an error echoed to the browser could leak them.
"""

import logging
import re

_PATTERNS = [
    (re.compile(r"(?i)\b(api_?key|apikey|token|access_token|auth|key|password|secret|sig|signature|x-amz-[a-z-]+)=([^&\s\"']+)"), r"\1=[REDACTED]"),
    (re.compile(r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}"), r"\1 [REDACTED]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}"), "[REDACTED-JWT]"),
    (re.compile(r"(?i)(cf-access-jwt-assertion|x-admin-token|x-mq-session|authorization)['\"]?\s*[:=]\s*['\"]?[^'\"\s,}]+"), r"\1: [REDACTED]"),
]


def redact(text: str) -> str:
    for rx, rep in _PATTERNS:
        text = rx.sub(rep, text)
    return text


class RedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:  # noqa: BLE001
            return True
        clean = redact(msg)
        if record.exc_info and record.exc_info[1] is not None:
            # Tracebacks are formatted later from exc_info; render and redact them now.
            clean = clean + "\n" + redact(logging.Formatter().formatException(record.exc_info))
            record.exc_info = None
            record.exc_text = None
        if clean != msg or record.args:
            record.msg, record.args = clean, None
        return True


_installed = False


def install() -> None:
    global _installed
    if _installed:
        return
    _installed = True
    f = RedactingFilter()
    root = logging.getLogger()
    for h in root.handlers:
        h.addFilter(f)
    # Handlers added later (uvicorn's) also get it via the record factory below.
    old = logging.getLogRecordFactory()

    def factory(*a, **kw):
        rec = old(*a, **kw)
        f.filter(rec)
        return rec

    logging.setLogRecordFactory(factory)


def public_error(e: BaseException, limit: int = 200) -> str:
    """Error text safe to show a viewer."""
    return redact(str(e))[:limit]
