"""RFC 6238 authenticator codes (SHA-1, 30 s, 6 digits) – standard library only."""
import base64
import hashlib
import hmac
import secrets
import struct
import time

STEP = 30


def new_secret() -> str:
    """A fresh base32 secret, as an authenticator app would scan it."""
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def counter(at: float | None = None) -> int:
    """The 30-second step number at a time (now by default)."""
    return int((time.time() if at is None else at) // STEP)


def code_at(secret: str, step: int) -> str:
    """The 6-digit code of a secret for one step."""
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    number = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(number % 1_000_000).zfill(6)


def match(secret: str, code: str, at: float | None = None) -> int | None:
    """The step a code belongs to (now, or one step either side for clock drift); None when it is wrong."""
    now = counter(at)
    for step in (now, now - 1, now + 1):
        if hmac.compare_digest(code_at(secret, step), str(code).strip()):
            return step
    return None
