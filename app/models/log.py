"""Data model for an application log entry."""

from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel, Field


LogSeverity = Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]


class LogEntry(BaseModel):
    """A single log line submitted by an application service."""

    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    service_name: str = Field(min_length=1, max_length=100)
    severity: LogSeverity
    message: str = Field(min_length=1, max_length=2000)
    status: Literal["normal", "anomaly"] = "normal"
