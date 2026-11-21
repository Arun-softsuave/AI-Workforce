"""sample-notes API – a tiny generic backend for the plugin's live tests.

Sign-up and sign-in work like many real backends: the users live in an identity service (here: in memory), every
sign-in needs an authenticator code (TOTP), a code already used in its 30-second window is refused, and the identity
service may throttle (HTTP 429). The notes live in the database (Alembic migrations).

Test controls (only with SAMPLE_TEST_CONTROLS=1): POST /api/_test/throttle {"count": n} makes the next n sign-ins
answer 429; SAMPLE_THROTTLE_LOGINS=n does the same from the start. GET /api/_test/stats counts what happened.
"""
import hashlib
import os
import secrets
import sys
import threading

from fastapi import APIRouter, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import text

from app import records, totp
from app.db import engine

app = FastAPI(title="sample-notes API")
api = APIRouter(prefix="/api")

_lock = threading.Lock()
USERS: dict[str, dict] = {}          # email -> {salt, hash, secret, pending_secret, last_step}
CHALLENGES: dict[str, dict] = {}     # mfa_token -> {email, purpose}
SESSIONS: dict[str, str] = {}        # access token -> email
STATS = {"logins": 0, "throttled": 0, "reused_refused": 0, "verified_steps": []}
THROTTLE = {"left": int(os.environ.get("SAMPLE_THROTTLE_LOGINS", "0") or 0)}


def log(line: str) -> None:
    """One line on the backend's own output (what the plugin reads as evidence)."""
    print(line, file=sys.stderr, flush=True)


def fail(status: int, code: str, message: str) -> JSONResponse:
    """An error answer in the common {"error": {"code", "message"}} shape."""
    return JSONResponse(status_code=status, content={"error": {"code": code, "message": message}})


def password_hash(password: str, salt: str) -> str:
    """PBKDF2 hash of a password (standard library)."""
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 100_000).hex()


def issue_session(email: str) -> dict:
    """A signed-in session: an access and a refresh token."""
    access = secrets.token_urlsafe(32)
    SESSIONS[access] = email
    return {"access_token": access, "refresh_token": secrets.token_urlsafe(32), "token_type": "bearer"}


def user_of(authorization: str | None) -> str:
    """The signed-in user's email from "Authorization: Bearer <token>", else 401."""
    token = (authorization or "").removeprefix("Bearer ").strip()
    email = SESSIONS.get(token)
    if not email:
        raise HTTPException(status_code=401, detail="not signed in")
    return email


class SignUp(BaseModel):
    email: str
    password: str


class SignIn(BaseModel):
    email: str
    password: str


class Challenge(BaseModel):
    mfa_token: str


class Code(BaseModel):
    mfa_token: str
    code: str


class Throttle(BaseModel):
    count: int = 1


@app.get("/health")
def health() -> dict:
    """Up and answering."""
    return {"status": "ok"}


@api.post("/auth/register", status_code=201)
def register(body: SignUp):
    """Create an account and give it a welcome note (proves the database and its migrations work)."""
    email = body.email.strip().lower()
    if "@" not in email or len(body.password) < 8:
        return fail(422, "INVALID_INPUT", "a valid email and a password of 8+ characters are needed")
    with _lock:
        if email in USERS:
            return fail(409, "UsernameExistsException", "an account with this email exists")
        salt = secrets.token_hex(8)
        USERS[email] = {"salt": salt, "hash": password_hash(body.password, salt), "secret": None, "pending_secret": None, "last_step": -1}
    with engine().begin() as conn:
        conn.execute(text("INSERT INTO notes (owner, title, body) VALUES (:o, :t, :b)"), {"o": email, "t": "Welcome", "b": "Your first note."})
    return {"email": email}


@api.post("/auth/login")
def login(body: SignIn):
    """Password first; the answer is an MFA challenge (setup for a new account, a code for the others)."""
    with _lock:
        STATS["logins"] += 1
        if THROTTLE["left"] > 0:
            THROTTLE["left"] -= 1
            STATS["throttled"] += 1
            log("sign-in refused: TooManyRequestsException: Rate exceeded")
            return fail(429, "TooManyRequestsException", "Rate exceeded")
    email = body.email.strip().lower()
    user = USERS.get(email)
    if not user or password_hash(body.password, user["salt"]) != user["hash"]:
        log("sign-in refused: NotAuthorizedException: Incorrect username or password")
        return fail(401, "NotAuthorizedException", "Incorrect username or password")
    token = secrets.token_urlsafe(24)
    CHALLENGES[token] = {"email": email, "purpose": "verify" if user["secret"] else "setup"}
    return {"mfa_token": token, "mfa_required": True, "mfa_setup_required": not user["secret"]}


def take_challenge(token: str, purpose: str) -> str | None:
    """The email of an open challenge for this purpose (used once)."""
    c = CHALLENGES.pop(token, None)
    return c["email"] if c and c["purpose"] == purpose else None


def check_code(email: str, secret: str, code: str):
    """None when the code is right and new; an error answer otherwise (a code already used in its window is refused)."""
    step = totp.match(secret, code)
    user = USERS[email]
    if step is None:
        log("MFA verify refused: CodeMismatchException: invalid authenticator code")
        return fail(401, "CodeMismatchException", "invalid authenticator code")
    if step <= user["last_step"]:
        STATS["reused_refused"] += 1
        log("MFA verify refused: the authenticator code was already used")
        return fail(401, "CODE_ALREADY_USED", "the authenticator code was already used")
    user["last_step"] = step
    STATS["verified_steps"].append(step)
    return None


@api.post("/auth/mfa/setup")
def mfa_setup(body: Challenge):
    """A new authenticator secret for the account (shown once) and the challenge to confirm it with."""
    email = take_challenge(body.mfa_token, "setup")
    if not email:
        return fail(401, "NotAuthorizedException", "the sign-in challenge is not valid")
    secret = totp.new_secret()
    USERS[email]["pending_secret"] = secret
    token = secrets.token_urlsafe(24)
    CHALLENGES[token] = {"email": email, "purpose": "confirm"}
    return {"secret": secret, "otpauth_url": f"otpauth://totp/sample-notes:{email}?secret={secret}", "mfa_token": token}


@api.post("/auth/mfa/setup/verify")
def mfa_setup_verify(body: Code):
    """Confirm the authenticator with its first code: signed in."""
    email = take_challenge(body.mfa_token, "confirm")
    if not email or not USERS[email]["pending_secret"]:
        return fail(401, "NotAuthorizedException", "the sign-in challenge is not valid")
    refused = check_code(email, USERS[email]["pending_secret"], body.code)
    if refused:
        return refused
    USERS[email]["secret"] = USERS[email]["pending_secret"]
    USERS[email]["pending_secret"] = None
    return issue_session(email)


@api.post("/auth/mfa/verify")
def mfa_verify(body: Code):
    """The authenticator code of a sign-in: signed in."""
    email = take_challenge(body.mfa_token, "verify")
    if not email:
        return fail(401, "NotAuthorizedException", "the sign-in challenge is not valid")
    refused = check_code(email, USERS[email]["secret"], body.code)
    if refused:
        # the challenge stays usable for one more try with the next code
        CHALLENGES[body.mfa_token] = {"email": email, "purpose": "verify"}
        return refused
    return issue_session(email)


@api.get("/auth/me")
def me(authorization: str | None = Header(default=None)) -> dict:
    """Who is signed in."""
    email = user_of(authorization)
    return {"id": hashlib.sha1(email.encode()).hexdigest()[:12], "email": email, "role": "member"}


@api.get("/notes")
def notes(authorization: str | None = Header(default=None)) -> list[dict]:
    """The signed-in user's notes, newest first."""
    email = user_of(authorization)
    with engine().connect() as conn:
        rows = conn.execute(text("SELECT id, title, body FROM notes WHERE owner = :o ORDER BY id DESC"), {"o": email}).mappings().all()
    return [dict(r) for r in rows]


def controls_on() -> None:
    """The test controls exist only when SAMPLE_TEST_CONTROLS=1."""
    if os.environ.get("SAMPLE_TEST_CONTROLS") != "1":
        raise HTTPException(status_code=404, detail="Not Found")


@api.post("/_test/throttle", include_in_schema=False)
def throttle(body: Throttle) -> dict:
    """The next `count` sign-ins answer 429, as a throttling identity service would."""
    controls_on()
    THROTTLE["left"] = max(0, body.count)
    return {"left": THROTTLE["left"]}


@api.get("/_test/stats", include_in_schema=False)
def stats() -> dict:
    """What happened so far (sign-ins, throttled answers, refused reused codes, accepted code steps)."""
    controls_on()
    return {**STATS, "throttle_left": THROTTLE["left"]}


api.include_router(records.router)
app.include_router(api)
