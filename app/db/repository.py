"""Database queries and conversion between SQL rows and API data models."""

from datetime import datetime, timezone
from uuid import UUID

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db.models import IncidentRecord, InvestigationReportRecord, LogRecord
from app.models.incident import Incident
from app.models.investigation_report import InvestigationReport
from app.models.log import LogEntry

IncidentStatus = str


def _utc(value: datetime) -> datetime:
    """Restore UTC timezone information SQLite does not retain in DateTime."""
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def log_from_record(record: LogRecord) -> LogEntry:
    return LogEntry(
        timestamp=_utc(record.timestamp),
        service_name=record.service_name,
        severity=record.severity,
        message=record.message,
        status=record.status,
    )


def incident_from_record(record: IncidentRecord) -> Incident:
    return Incident(
        id=UUID(record.id),
        severity=record.severity,
        description=record.description,
        affected_service=record.affected_service,
        timestamp=_utc(record.timestamp),
    )


def report_from_record(record: InvestigationReportRecord) -> InvestigationReport:
    evidence = [dict(item) for item in record.supporting_evidence]
    for item in evidence:
        item["timestamp"] = _utc(datetime.fromisoformat(item["timestamp"]))
    return InvestigationReport(
        incident_id=UUID(record.incident_id),
        incident_summary=record.incident_summary,
        possible_root_cause=record.possible_root_cause,
        supporting_evidence=evidence,
        severity=record.severity,
        confidence_level=record.confidence_level,
        recommended_troubleshooting_steps=record.recommended_troubleshooting_steps,
        suggested_recovery_action=record.suggested_recovery_action,
        human_approval_required=record.human_approval_required,
        investigation_method=record.investigation_method,
        investigated_at=_utc(record.investigated_at),
    )


def list_logs(session: Session) -> list[LogEntry]:
    records = session.scalars(select(LogRecord).order_by(LogRecord.id)).all()
    return [log_from_record(record) for record in records]


def add_log(session: Session, log: LogEntry) -> None:
    session.add(
        LogRecord(
            timestamp=log.timestamp,
            service_name=log.service_name,
            severity=log.severity,
            message=log.message,
            status=log.status,
        )
    )
    session.flush()


def list_incidents(session: Session) -> list[Incident]:
    records = session.scalars(
        select(IncidentRecord).order_by(IncidentRecord.created_order)
    ).all()
    return [incident_from_record(record) for record in records]


def count_active_incidents(session: Session) -> int:
    """Count incidents that have not reached the resolved state."""
    return session.scalar(
        select(func.count())
        .select_from(IncidentRecord)
        .where(IncidentRecord.status != "resolved")
    ) or 0


def find_incident_record(session: Session, incident_id: UUID) -> IncidentRecord | None:
    return session.scalar(
        select(IncidentRecord).where(IncidentRecord.id == str(incident_id))
    )


def add_incident(
    session: Session, incident: Incident, deduplication_key: str
) -> tuple[Incident, bool]:
    """Add an incident unless the same condition already has an active record."""
    existing = session.scalar(
        select(IncidentRecord).where(
            IncidentRecord.active_deduplication_key == deduplication_key
        )
    )
    if existing is not None:
        return incident_from_record(existing), False

    record = IncidentRecord(
        id=str(incident.id),
        severity=incident.severity,
        description=incident.description,
        affected_service=incident.affected_service,
        timestamp=incident.timestamp,
        status="open",
        deduplication_key=deduplication_key,
        active_deduplication_key=deduplication_key,
    )
    try:
        with session.begin_nested():
            session.add(record)
            session.flush()
    except IntegrityError:
        # A concurrent request may have inserted the same active fingerprint.
        existing = session.scalar(
            select(IncidentRecord).where(
                IncidentRecord.active_deduplication_key == deduplication_key
            )
        )
        if existing is None:
            raise
        return incident_from_record(existing), False
    return incident, True


def get_incident_status(session: Session, incident_id: UUID) -> str:
    record = find_incident_record(session, incident_id)
    return record.status if record is not None else "open"


def set_incident_status(
    session: Session, incident_id: UUID, status: str
) -> IncidentRecord | None:
    record = find_incident_record(session, incident_id)
    if record is None:
        return None
    record.status = status
    if status == "resolved":
        record.active_deduplication_key = None
    elif record.deduplication_key:
        duplicate = session.scalar(
            select(IncidentRecord).where(
                IncidentRecord.active_deduplication_key == record.deduplication_key,
                IncidentRecord.id != record.id,
            )
        )
        if duplicate is None:
            record.active_deduplication_key = record.deduplication_key
    return record


def list_reports(session: Session) -> dict[str, InvestigationReport]:
    records = session.scalars(select(InvestigationReportRecord)).all()
    return {record.incident_id: report_from_record(record) for record in records}


def get_report(session: Session, incident_id: UUID) -> InvestigationReport | None:
    record = session.get(InvestigationReportRecord, str(incident_id))
    return report_from_record(record) if record is not None else None


def save_report(session: Session, report: InvestigationReport) -> None:
    key = str(report.incident_id)
    record = session.get(InvestigationReportRecord, key)
    values = {
        "incident_summary": report.incident_summary,
        "possible_root_cause": report.possible_root_cause,
        "supporting_evidence": [
            item.model_dump(mode="json") for item in report.supporting_evidence
        ],
        "severity": report.severity,
        "confidence_level": report.confidence_level,
        "recommended_troubleshooting_steps": report.recommended_troubleshooting_steps,
        "suggested_recovery_action": report.suggested_recovery_action,
        "human_approval_required": report.human_approval_required,
        "investigation_method": report.investigation_method,
        "investigated_at": report.investigated_at,
    }
    if record is None:
        record = InvestigationReportRecord(incident_id=key, **values)
        session.add(record)
    else:
        for name, value in values.items():
            setattr(record, name, value)


def clear_all(session: Session) -> None:
    """Clear persisted records for isolated test setup."""
    session.execute(delete(InvestigationReportRecord))
    session.execute(delete(LogRecord))
    session.execute(delete(IncidentRecord))
    session.commit()
