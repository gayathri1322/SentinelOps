"""SQLAlchemy table models for persisted SentinelOps records."""

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Integer, JSON, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.database import Base


class LogRecord(Base):
    """Stored application log row."""

    __tablename__ = "application_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    service_name: Mapped[str] = mapped_column(String(100), nullable=False, index=True)
    severity: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False)


class IncidentRecord(Base):
    """Stored incident and its lifecycle/deduplication state."""

    __tablename__ = "incidents"

    created_order: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    id: Mapped[str] = mapped_column(String(36), unique=True, nullable=False, index=True)
    severity: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    description: Mapped[str] = mapped_column(Text, nullable=False)
    affected_service: Mapped[str] = mapped_column(String(100), nullable=False, index=True)
    timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="open", index=True)
    deduplication_key: Mapped[str | None] = mapped_column(String(512), nullable=True)
    active_deduplication_key: Mapped[str | None] = mapped_column(String(512), nullable=True)

    report: Mapped["InvestigationReportRecord | None"] = relationship(
        back_populates="incident", cascade="all, delete-orphan", uselist=False
    )


Index(
    "uq_incidents_active_deduplication_key",
    IncidentRecord.active_deduplication_key,
    unique=True,
    sqlite_where=IncidentRecord.active_deduplication_key.is_not(None),
    postgresql_where=IncidentRecord.active_deduplication_key.is_not(None),
)


class InvestigationReportRecord(Base):
    """Stored structured investigation report linked to an incident."""

    __tablename__ = "investigation_reports"

    incident_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("incidents.id", ondelete="CASCADE"), primary_key=True
    )
    incident_summary: Mapped[str] = mapped_column(Text, nullable=False)
    possible_root_cause: Mapped[str] = mapped_column(Text, nullable=False)
    supporting_evidence: Mapped[list[dict]] = mapped_column(JSON, nullable=False)
    severity: Mapped[str] = mapped_column(String(20), nullable=False)
    confidence_level: Mapped[str] = mapped_column(String(20), nullable=False)
    recommended_troubleshooting_steps: Mapped[list[str]] = mapped_column(JSON, nullable=False)
    suggested_recovery_action: Mapped[str] = mapped_column(Text, nullable=False)
    human_approval_required: Mapped[bool] = mapped_column(nullable=False)
    investigation_method: Mapped[str] = mapped_column(String(30), nullable=False)
    investigated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    incident: Mapped[IncidentRecord] = relationship(back_populates="report")
