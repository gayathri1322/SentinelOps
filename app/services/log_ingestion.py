"""Store logs and create incidents when detection rules match."""

from sqlalchemy.orm import Session

from app.db import repository
from app.monitoring.metrics import record_log_ingestion
from app.models.incident import Incident
from app.models.log import LogEntry
from app.services.anomaly_detector import detect_anomalies


def ingest_log(session: Session, log: LogEntry) -> tuple[LogEntry, list[Incident], int]:
    """Analyze and persist one log, deduplicating active incidents by rule."""
    previous_logs = repository.list_logs(session)
    anomalies = detect_anomalies(log, previous_logs)
    stored_log = log.model_copy(update={"status": "anomaly" if anomalies else "normal"})
    created_incidents: list[Incident] = []

    try:
        repository.add_log(session, stored_log)
        for anomaly in anomalies:
            incident = Incident(
                severity=anomaly.severity,
                description=anomaly.description,
                affected_service=stored_log.service_name,
                timestamp=stored_log.timestamp,
            )
            persisted_incident, created = repository.add_incident(
                session, incident, anomaly.deduplication_key
            )
            if created:
                created_incidents.append(persisted_incident)
        session.commit()
    except Exception:
        session.rollback()
        raise

    record_log_ingestion(stored_log.severity, anomalies)
    return stored_log, created_incidents, len(anomalies)
