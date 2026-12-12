"""Evidence-based investigation of incidents using related application logs."""

from collections import Counter
from datetime import timedelta
from uuid import UUID

from sqlalchemy.orm import Session

from app.db import repository
from app.models.incident import Incident
from app.models.investigation_report import InvestigationReport, LogEvidence
from app.models.log import LogEntry
from app.services.optional_llm import suggest_root_cause

LOG_LOOKBACK = timedelta(minutes=15)
LOG_LOOKAHEAD = timedelta(minutes=5)


def _related_logs(incident: Incident, stored_logs: list[LogEntry]) -> list[LogEntry]:
    """Select logs from the affected service close to the incident time."""
    start = incident.timestamp - LOG_LOOKBACK
    end = incident.timestamp + LOG_LOOKAHEAD
    related = [
        log
        for log in stored_logs
        if log.service_name == incident.affected_service
        and start <= log.timestamp <= end
    ]
    return sorted(related, key=lambda log: log.timestamp)


def _evidence_based_findings(
    incident: Incident, logs: list[LogEntry]
) -> tuple[str, str, str, list[str], str]:
    """Build cautious findings from literal log messages and timestamps."""
    errors = [log for log in logs if log.severity in ("ERROR", "CRITICAL")]
    repeated = Counter(log.message for log in errors)
    repeated_message, repeated_count = repeated.most_common(1)[0] if repeated else ("", 0)
    error_text = " ".join(log.message.lower() for log in errors)

    if not logs:
        root_cause = "Insufficient related log evidence to identify a possible root cause."
        confidence = "low"
        steps = [
            f"Collect logs for {incident.affected_service} around the incident timestamp.",
            "Compare application logs with service metrics, traces, and recent deployments.",
        ]
        recovery = (
            "After confirming the cause, choose an appropriate recovery action and obtain "
            "human approval before carrying it out."
        )
    elif repeated_count >= 2:
        root_cause = (
            f"A recurring error condition is the strongest observed explanation: "
            f'"{repeated_message}" appears {repeated_count} times. The logs confirm the '
            "repeated symptom but do not prove its underlying cause."
        )
        confidence = "medium"
        steps = [
            f"Inspect the {repeated_count} occurrences of the repeated message and their surrounding traces.",
            "Check service metrics and recent changes near the listed timestamps.",
            "Verify any dependency named in the error before changing service configuration.",
        ]
        recovery = (
            "Once the underlying cause is confirmed, apply the service-specific remediation "
            "approved by the on-call engineer."
        )
    elif "database" in error_text and any(word in error_text for word in ("timeout", "timed out", "connection")):
        root_cause = (
            "The related logs report a database connection or response-time problem. "
            "They do not identify why the database request failed."
        )
        confidence = "medium"
        steps = [
            "Check database availability and latency at the evidence timestamps.",
            "Review application connection-pool usage and database connectivity metrics.",
            "Compare the incident window with recent database or application changes.",
        ]
        recovery = (
            "If a database outage is confirmed, use the approved database recovery or "
            "failover procedure after human review."
        )
    elif "out of memory" in error_text or "memory exhausted" in error_text:
        root_cause = (
            "The related logs explicitly report memory exhaustion in the affected service. "
            "They do not establish what caused memory use to rise."
        )
        confidence = "medium"
        steps = [
            "Review memory usage and container or host limits around the evidence timestamps.",
            "Inspect recent workload changes and memory-related application metrics.",
        ]
        recovery = (
            "After confirming resource exhaustion, an on-call engineer can approve a "
            "restart or capacity adjustment as appropriate."
        )
    elif "connection refused" in error_text:
        root_cause = (
            "The related logs report a refused connection. The logs alone do not establish "
            "whether the destination was stopped, unreachable, or rejecting traffic."
        )
        confidence = "medium"
        steps = [
            "Identify the connection destination from application configuration and traces.",
            "Check destination health, network reachability, and service discovery at the evidence timestamps.",
        ]
        recovery = (
            "If the destination service is confirmed unhealthy, follow its approved recovery "
            "procedure with human approval."
        )
    elif errors:
        root_cause = (
            "The logs confirm an error in the affected service, but their messages do not "
            "provide enough detail to identify the underlying cause."
        )
        confidence = "low"
        steps = [
            "Inspect surrounding logs and distributed traces for the affected service.",
            "Correlate the error timestamps with service metrics and recent deployments.",
        ]
        recovery = (
            "After confirming the cause, select a targeted recovery action and obtain "
            "human approval before execution."
        )
    else:
        root_cause = (
            "No related error messages were found. The available logs are insufficient to "
            "identify a possible root cause."
        )
        confidence = "low"
        steps = [
            "Collect error-level logs and traces for the affected service around the incident time.",
            "Correlate new evidence with service metrics and recent deployments.",
        ]
        recovery = (
            "Wait for sufficient evidence, then have the on-call engineer select and approve "
            "a suitable recovery action."
        )

    summary = (
        f"{incident.description} Affected service: {incident.affected_service}. "
        f"Incident time: {incident.timestamp.isoformat()}. "
        f"Related logs reviewed: {len(logs)} ({len(errors)} error or critical)."
    )
    return summary, root_cause, confidence, steps, recovery


def investigate_incident(
    session: Session, incident_id: UUID
) -> InvestigationReport | None:
    """Investigate a stored incident and save the resulting report.

    Deterministic local analysis is always available. If configured, an optional
    LLM may suggest a cited hypothesis; all report evidence still comes from stored logs.
    """
    record = repository.find_incident_record(session, incident_id)
    if record is None:
        return None

    incident = repository.incident_from_record(record)
    related_logs = _related_logs(incident, repository.list_logs(session))
    summary, root_cause, confidence, steps, recovery = _evidence_based_findings(
        incident, related_logs
    )
    llm_suggestion = suggest_root_cause(related_logs, root_cause)
    method = "evidence-based"
    if llm_suggestion is not None:
        root_cause, _cited_references = llm_suggestion
        method = "llm-assisted"

    # Keep the evidence list sourced only from stored log records, never model output.
    report = InvestigationReport(
        incident_id=incident.id,
        incident_summary=summary,
        possible_root_cause=root_cause,
        supporting_evidence=[
            LogEvidence(
                reference=index,
                timestamp=log.timestamp,
                service_name=log.service_name,
                severity=log.severity,
                message=log.message,
            )
            for index, log in enumerate(related_logs, start=1)
        ],
        severity=incident.severity,
        confidence_level=confidence,
        recommended_troubleshooting_steps=steps,
        suggested_recovery_action=recovery,
        human_approval_required=True,
        investigation_method=method,
    )
    repository.save_report(session, report)
    if record.status == "open":
        record.status = "investigated"
    session.commit()
    return report


def get_investigation_report(
    session: Session, incident_id: UUID
) -> InvestigationReport | None:
    """Return the stored report for an incident, if one has been created."""
    return repository.get_report(session, incident_id)


def get_incident_status(session: Session, incident_id: UUID) -> str:
    """Return the current lifecycle status for an incident."""
    return repository.get_incident_status(session, incident_id)


def set_incident_status(
    session: Session, incident_id: UUID, status: str
) -> dict[str, str] | None:
    """Update lifecycle status for an existing incident."""
    record = repository.set_incident_status(session, incident_id, status)
    if record is None:
        return None
    session.commit()
    return {"incident_id": str(incident_id), "status": status}
