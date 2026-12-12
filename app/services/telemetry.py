"""Real-time telemetry aggregation derived strictly from stored backend records."""

from collections import Counter
from datetime import datetime, timezone
import os
from typing import Any

from app.core import memory_store
from app.db import repository
from sqlalchemy.orm import Session
from app.services.anomaly_detector import (
    ERROR_FREQUENCY_THRESHOLD,
    ERROR_FREQUENCY_WINDOW,
    REPEATED_ERROR_THRESHOLD,
)
from app.services.incident_investigator import LOG_LOOKAHEAD, LOG_LOOKBACK

SEVERITY_ORDER = {"low": 1, "medium": 2, "high": 3, "critical": 4}


def build_telemetry_snapshot(session: Session) -> dict[str, Any]:
    """Compute a complete console snapshot from persisted application records."""
    logs = repository.list_logs(session)
    incidents = repository.list_incidents(session)
    reports = repository.list_reports(session)

    log_sev_counts = Counter(log.severity for log in logs)
    inc_sev_counts = Counter(inc.severity for inc in incidents)
    anomaly_logs = sum(1 for log in logs if log.status == "anomaly")

    status_counts = Counter()
    enriched_incidents: list[dict[str, Any]] = []
    for inc in sorted(incidents, key=lambda item: item.timestamp, reverse=True):
        inc_id = str(inc.id)
        status = repository.get_incident_status(session, inc.id)
        status_counts[status] += 1
        report = reports.get(inc_id)
        enriched_incidents.append(
            {
                "id": inc_id,
                "severity": inc.severity,
                "description": inc.description,
                "affected_service": inc.affected_service,
                "timestamp": inc.timestamp.isoformat(),
                "status": status,
                "has_report": report is not None,
                "confidence_level": report.confidence_level if report else None,
                "investigation_method": report.investigation_method if report else None,
                "human_approval_required": (
                    report.human_approval_required if report else None
                ),
            }
        )

    pending_approval = sum(
        1
        for inc in incidents
        if str(inc.id) in reports
        and reports[str(inc.id)].human_approval_required
        and repository.get_incident_status(session, inc.id) != "resolved"
    )

    services_map: dict[str, dict[str, Any]] = {}

    def ensure_service(name: str) -> dict[str, Any]:
        if name not in services_map:
            services_map[name] = {
                "service_name": name,
                "log_count": 0,
                "anomaly_count": 0,
                "error_count": 0,
                "critical_count": 0,
                "incident_count": 0,
                "open_incident_count": 0,
                "unresolved_critical": False,
                "unresolved_any": False,
                "last_seen": None,
            }
        return services_map[name]

    for log in logs:
        entry = ensure_service(log.service_name)
        entry["log_count"] += 1
        if log.status == "anomaly":
            entry["anomaly_count"] += 1
        if log.severity == "ERROR":
            entry["error_count"] += 1
        elif log.severity == "CRITICAL":
            entry["critical_count"] += 1
        ts_iso = log.timestamp.isoformat()
        if entry["last_seen"] is None or ts_iso > entry["last_seen"]:
            entry["last_seen"] = ts_iso

    for inc in incidents:
        entry = ensure_service(inc.affected_service)
        entry["incident_count"] += 1
        status = repository.get_incident_status(session, inc.id)
        if status != "resolved":
            entry["open_incident_count"] += 1
            entry["unresolved_any"] = True
            if inc.severity == "critical":
                entry["unresolved_critical"] = True
        ts_iso = inc.timestamp.isoformat()
        if entry["last_seen"] is None or ts_iso > entry["last_seen"]:
            entry["last_seen"] = ts_iso

    services: list[dict[str, Any]] = []
    for svc in sorted(services_map.values(), key=lambda item: item["service_name"]):
        if svc["unresolved_critical"]:
            health_state = "critical"
        elif svc["unresolved_any"]:
            health_state = "degraded"
        else:
            health_state = "nominal"
        services.append(
            {
                "service_name": svc["service_name"],
                "log_count": svc["log_count"],
                "anomaly_count": svc["anomaly_count"],
                "error_count": svc["error_count"],
                "critical_count": svc["critical_count"],
                "incident_count": svc["incident_count"],
                "open_incident_count": svc["open_incident_count"],
                "health_state": health_state,
                "last_seen": svc["last_seen"],
            }
        )

    ordered_logs = [
        {
            "seq": idx,
            "timestamp": log.timestamp.isoformat(),
            "service_name": log.service_name,
            "severity": log.severity,
            "message": log.message,
            "status": log.status,
        }
        for idx, log in sorted(
            enumerate(logs, start=1),
            key=lambda pair: (pair[1].timestamp, pair[0]),
            reverse=True,
        )
    ]

    return {
        "server_time": datetime.now(timezone.utc).isoformat(),
        "started_at": memory_store.started_at.isoformat(),
        "llm_enabled": bool(os.getenv("SENTINELOPS_LLM_API_KEY")),
        "rules": {
            "repeated_error_threshold": REPEATED_ERROR_THRESHOLD,
            "error_frequency_threshold": ERROR_FREQUENCY_THRESHOLD,
            "error_frequency_window_minutes": int(
                ERROR_FREQUENCY_WINDOW.total_seconds() // 60
            ),
            "lookback_minutes": int(LOG_LOOKBACK.total_seconds() // 60),
            "lookahead_minutes": int(LOG_LOOKAHEAD.total_seconds() // 60),
        },
        "counts": {
            "total_logs": len(logs),
            "normal_logs": len(logs) - anomaly_logs,
            "anomaly_logs": anomaly_logs,
            "total_incidents": len(incidents),
            "open_incidents": status_counts["open"],
            "investigated_incidents": status_counts["investigated"],
            "acknowledged_incidents": status_counts["acknowledged"],
            "resolved_incidents": status_counts["resolved"],
            "reports_count": len(reports),
            "pending_approval_count": pending_approval,
            "log_severities": {
                sev: log_sev_counts[sev]
                for sev in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL")
            },
            "incident_severities": {
                sev: inc_sev_counts[sev]
                for sev in ("low", "medium", "high", "critical")
            },
        },
        "services": services,
        "incidents": enriched_incidents,
        "logs": ordered_logs,
    }
