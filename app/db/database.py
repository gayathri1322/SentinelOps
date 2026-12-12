"""SQLAlchemy engine and request-scoped database sessions."""

import os
from pathlib import Path
from threading import Lock
from typing import Generator

from sqlalchemy import Engine, create_engine, event
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker


PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATABASE_URL = f"sqlite:///{PROJECT_ROOT / 'sentinelops.db'}"
DATABASE_URL = os.getenv("SENTINELOPS_DATABASE_URL", DEFAULT_DATABASE_URL)


class Base(DeclarativeBase):
    """Declarative base shared by all persisted table models."""


def _make_engine(database_url: str) -> Engine:
    connect_args = {"check_same_thread": False} if database_url.startswith("sqlite") else {}
    new_engine = create_engine(database_url, connect_args=connect_args)

    if database_url.startswith("sqlite"):
        @event.listens_for(new_engine, "connect")
        def enable_sqlite_foreign_keys(connection, _record):
            cursor = connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

    return new_engine


engine = _make_engine(DATABASE_URL)
SessionFactory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
_initialized_engine: Engine | None = None
_initialization_lock = Lock()


def init_db() -> None:
    """Create any database tables that do not exist yet."""
    global _initialized_engine
    if _initialized_engine is engine:
        return
    from app.db import models  # Import table declarations before create_all.

    with _initialization_lock:
        if _initialized_engine is not engine:
            Base.metadata.create_all(bind=engine)
            _initialized_engine = engine


def configure_database(database_url: str, initialize: bool = True) -> None:
    """Replace the active database, primarily for isolated tests and deployments."""
    global DATABASE_URL, engine, SessionFactory, _initialized_engine
    engine.dispose()
    DATABASE_URL = database_url
    engine = _make_engine(database_url)
    SessionFactory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    _initialized_engine = None
    if initialize:
        init_db()


def new_session() -> Session:
    """Create a session from the currently configured session factory."""
    return SessionFactory()


def get_db() -> Generator[Session, None, None]:
    """FastAPI dependency that opens and closes one session per request."""
    init_db()
    session = new_session()
    try:
        yield session
    finally:
        session.close()
