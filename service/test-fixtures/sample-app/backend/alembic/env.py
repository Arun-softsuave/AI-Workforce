"""Alembic: migrations run against DATABASE_URL (the same address the app uses)."""
from logging.config import fileConfig

from alembic import context

from app.db import engine

if context.config.config_file_name is not None:
    fileConfig(context.config.config_file_name)


def run_migrations_online() -> None:
    """Apply the migrations on a live connection."""
    with engine().connect() as connection:
        context.configure(connection=connection, target_metadata=None)
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    raise SystemExit("offline migrations are not supported – set DATABASE_URL")
run_migrations_online()
