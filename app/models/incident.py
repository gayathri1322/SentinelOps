"""Data model for incidents created from detected log anomalies."""

from datetime import datetime, timezone
from typing import Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, Field


class Incident(BaseModel):
    """A lightweight record describing a detected SRE incident."""

    id: UUID = Field(default_factory=uuid4)
    severity: Literal["low", "medium", "high", "critical"]
    description: str
    affected_service: str
    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
