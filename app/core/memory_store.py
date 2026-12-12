"""Compatibility helpers for database-backed application state."""

from datetime import datetime, timezone
from typing import Literal

from app.db.database import init_db, new_session
from app.db.repository import clear_all

IncidentStatus = Literal["open", "investigated", "acknowledged", "resolved"]
started_at: datetime = datetime.now(timezone.utc)


def clear_store() -> None:
    """Clear persisted records, primarily for isolated test setup."""
    init_db()
    with new_session() as session:
        clear_all(session)
