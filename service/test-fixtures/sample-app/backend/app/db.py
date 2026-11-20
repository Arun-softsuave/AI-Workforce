"""The database: DATABASE_URL from the environment (Postgres in the app, any SQLAlchemy URL works)."""
import os

from sqlalchemy import create_engine
from sqlalchemy.engine import Engine

_engine: Engine | None = None


def database_url() -> str:
    """DATABASE_URL with the installed driver (psycopg 3) – plain and async Postgres URLs are both accepted."""
    url = os.environ.get("DATABASE_URL", "")
    if not url:
        raise RuntimeError("DATABASE_URL is not set (copy .env.example to .env)")
    for prefix in ("postgresql+asyncpg://", "postgresql+psycopg2://", "postgresql://", "postgres://"):
        if url.startswith(prefix):
            url = "postgresql+psycopg://" + url[len(prefix):]
            break
    # psycopg does not know asyncpg's ssl= query parameter
    return url.replace("?ssl=disable", "").replace("&ssl=disable", "")


def engine() -> Engine:
    """One engine per process, made on first use (the app starts even before the database answers)."""
    global _engine
    if _engine is None:
        _engine = create_engine(database_url(), pool_pre_ping=True)
    return _engine
