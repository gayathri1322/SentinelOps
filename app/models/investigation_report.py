"""Structured output produced by an incident investigation."""

from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.models.log import LogSeverity


class LogEvidence(BaseModel):
    """A verbatim log record supporting an investigation finding."""

    reference: int
    timestamp: datetime
    service_name: str
    severity: LogSeverity
    message: str


class InvestigationReport(BaseModel):
    """Evidence-based incident analysis and human-reviewed suggestions."""

    incident_id: UUID
    incident_summary: str
    possible_root_cause: str
    supporting_evidence: list[LogEvidence]
    severity: str
    confidence_level: Literal["low", "medium", "high"]
    recommended_troubleshooting_steps: list[str]
    suggested_recovery_action: str
    human_approval_required: bool = True
    investigation_method: Literal["evidence-based", "llm-assisted"] = "evidence-based"
    investigated_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
