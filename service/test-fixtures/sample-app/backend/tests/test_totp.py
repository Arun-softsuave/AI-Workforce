"""The authenticator codes follow RFC 6238 (the plugin's own code generator must agree with them)."""
import base64

from app import totp

# RFC 6238 appendix B: the ASCII secret "12345678901234567890", SHA-1, at 59 s -> 94287082 (6 digits: 287082)
RFC_SECRET = base64.b32encode(b"12345678901234567890").decode()


def test_rfc_vector():
    assert totp.code_at(RFC_SECRET, totp.counter(59)) == "287082"


def test_match_accepts_the_current_and_neighbouring_steps_only():
    now = 1_700_000_000
    step = totp.counter(now)
    assert totp.match(RFC_SECRET, totp.code_at(RFC_SECRET, step), now) == step
    assert totp.match(RFC_SECRET, totp.code_at(RFC_SECRET, step - 1), now) == step - 1
    assert totp.match(RFC_SECRET, totp.code_at(RFC_SECRET, step + 5), now) is None
