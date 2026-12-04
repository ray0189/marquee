"""Minimal S3-compatible client (PUT / GET / ListObjectsV2 / DELETE) with AWS Signature Version 4 over httpx.

No boto3: four calls don't justify ~80 MB of dependencies on a 2 GB VPS.
Specs relied on (see docs/progress/backup-migration.md for the list and dates):
- SigV4 for S3, header auth, single chunk, with the four published worked examples used as test vectors:
  https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
- Path-style addressing (still supported in every AWS region):
  https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html
- Cloudflare R2 (endpoint https://<ACCOUNT_ID>.r2.cloudflarestorage.com, region "auto"):
  https://developers.cloudflare.com/r2/api/s3/api/
- Backblaze B2 (endpoint https://s3.<region>.backblazeb2.com, SigV4 only, path-style supported):
  https://www.backblaze.com/docs/cloud-storage-call-the-s3-compatible-api
"""

import hashlib
import hmac
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx

EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()


def _h(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode(), hashlib.sha256).digest()


def _enc(s: str, safe: str) -> str:
    return quote(s, safe=safe)  # RFC 3986: A-Z a-z 0-9 - _ . ~ are never encoded by quote()


def canonical_query(params: dict[str, str] | list[tuple[str, str]]) -> str:
    items = params.items() if isinstance(params, dict) else params
    return "&".join(f"{_enc(k, '-_.~')}={_enc(v, '-_.~')}" for k, v in sorted((str(k), str(v)) for k, v in items))


def sign(method: str, host: str, path: str, query: dict | list, headers: dict[str, str], payload_sha256: str,
         access_key: str, secret_key: str, region: str, now: datetime, service: str = "s3") -> dict[str, str]:
    """Returns `headers` plus x-amz-date, x-amz-content-sha256 and Authorization. `path` is the raw object path;
    each segment is URI-encoded once here (S3 does not double-encode)."""
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    day = amz_date[:8]
    out = {**headers, "host": host, "x-amz-date": amz_date, "x-amz-content-sha256": payload_sha256}
    canon_headers = {k.lower().strip(): " ".join(str(v).strip().split()) for k, v in out.items()}
    signed = ";".join(sorted(canon_headers))
    creq = "\n".join([
        method.upper(),
        _enc(path if path.startswith("/") else "/" + path, "/-_.~"),
        canonical_query(query),
        "".join(f"{k}:{canon_headers[k]}\n" for k in sorted(canon_headers)),
        signed,
        payload_sha256,
    ])
    scope = f"{day}/{region}/{service}/aws4_request"
    sts = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(creq.encode()).hexdigest()])
    k = _h(_h(_h(_h(("AWS4" + secret_key).encode(), day), region), service), "aws4_request")
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    out["Authorization"] = f"AWS4-HMAC-SHA256 Credential={access_key}/{scope},SignedHeaders={signed},Signature={sig}"
    del out["host"]  # httpx sets Host from the URL (same value)
    return out


class S3Error(Exception):
    pass


class S3:
    def __init__(self, endpoint: str, region: str, bucket: str, access_key: str, secret_key: str,
                 addressing: str = "path", prefix: str = "", timeout: float = 60.0):
        u = urlsplit(endpoint.rstrip("/"))
        if u.scheme not in ("https", "http") or not u.netloc:
            raise S3Error("The S3 endpoint must be an http(s) URL.")
        self.scheme, self.netloc = u.scheme, u.netloc
        self.region, self.bucket = region or "us-east-1", bucket
        self.ak, self.sk = access_key, secret_key
        self.virtual = addressing == "virtual"
        self.prefix = prefix.strip("/") + "/" if prefix.strip("/") else ""
        self.timeout = timeout

    def _target(self, key: str) -> tuple[str, str]:
        if self.virtual:
            return f"{self.bucket}.{self.netloc}", "/" + key
        return self.netloc, f"/{self.bucket}/{key}" if key else f"/{self.bucket}"

    async def _req(self, method: str, key: str, query: dict | None = None, body=None, sha: str = EMPTY_SHA256,
                   extra: dict | None = None, stream_to: Path | None = None) -> httpx.Response:
        host, path = self._target(key)
        headers = sign(method, host, path, query or {}, extra or {}, sha, self.ak, self.sk, self.region, datetime.now(timezone.utc))
        url = f"{self.scheme}://{host}{_enc(path, '/-_.~')}"
        qs = canonical_query(query or {})
        if qs:
            url += "?" + qs
        async with httpx.AsyncClient(timeout=httpx.Timeout(self.timeout, connect=10.0), follow_redirects=False) as c:
            if stream_to is not None:
                async with c.stream(method, url, headers=headers) as r:
                    if r.status_code != 200:
                        await r.aread()
                        raise S3Error(_explain(r))
                    tmp = stream_to.with_suffix(stream_to.suffix + ".part")
                    with open(tmp, "wb") as f:
                        async for b in r.aiter_bytes(1 << 20):
                            f.write(b)
                    tmp.replace(stream_to)
                    return r
            r = await c.request(method, url, headers=headers, content=body)
        if r.status_code >= 300:
            raise S3Error(_explain(r))
        return r

    async def put_file(self, name: str, path: Path) -> None:
        sha = hashlib.sha256()
        with open(path, "rb") as f:
            while b := f.read(1 << 20):
                sha.update(b)
        size = path.stat().st_size

        async def body():
            with open(path, "rb") as f:
                while b := f.read(1 << 20):
                    yield b

        await self._req("PUT", self.prefix + name, body=body(), sha=sha.hexdigest(),
                        extra={"content-length": str(size), "content-type": "application/octet-stream"})

    async def get_file(self, name: str, dest: Path) -> None:
        await self._req("GET", self.prefix + name, stream_to=dest)

    async def delete(self, name: str) -> None:
        await self._req("DELETE", self.prefix + name)

    async def list(self) -> list[dict]:
        out, token = [], None
        while True:
            q = {"list-type": "2", "prefix": self.prefix}
            if token:
                q["continuation-token"] = token
            r = await self._req("GET", "", query=q)
            root = ET.fromstring(r.content)
            ns = root.tag.split("}")[0] + "}" if root.tag.startswith("{") else ""
            for c in root.findall(f"{ns}Contents"):
                key = c.findtext(f"{ns}Key") or ""
                out.append({"name": key[len(self.prefix):], "size": int(c.findtext(f"{ns}Size") or 0),
                            "modified": c.findtext(f"{ns}LastModified") or ""})
            if (root.findtext(f"{ns}IsTruncated") or "").lower() == "true":
                token = root.findtext(f"{ns}NextContinuationToken")
                if token:
                    continue
            return out


def _explain(r: httpx.Response) -> str:
    code = ""
    try:
        code = ET.fromstring(r.content).findtext("Code") or ""
    except ET.ParseError:
        pass
    return f"S3 returned HTTP {r.status_code}{' ' + code if code else ''}"
