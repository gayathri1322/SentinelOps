"""Prometheus instrumentation for SentinelOps API and SRE activity."""

from prometheus_client import CONTENT_TYPE_LATEST, Counter, Gauge, Histogram, generate_latest
from sqlalchemy.orm import Session

from app.db.repository import count_active_incidents, list_logs
from app.services.anomaly_detector import (
    CRITICAL_LOG_RULE,
    ERROR_FREQUENCY_RULE,
    REPEATED_ERROR_RULE,
    DetectedAnomaly,
    detect_anomalies,
)

logs_ingested = Counter(
    "sentinelops_logs_ingested",
    "Application log entries successfully persisted by SentinelOps.",
    ("severity",),
)
anomalies_detected = Counter(
    "sentinelops_anomalies_detected",
    "Anomaly detection rules matched during log ingestion.",
    ("rule",),
)
persisted_logs = Gauge(
    "sentinelops_logs_persisted",
    "Application logs persisted in SQLite, grouped by severity.",
    ("severity",),
)
persisted_anomalies = Gauge(
    "sentinelops_anomaly_matches_persisted",
    "Anomaly rule matches replayed from SQLite logs, grouped by detector rule.",
    ("rule",),
)
active_incidents = Gauge(
    "sentinelops_active_incidents",
    "Persisted incidents that are not resolved.",
)
api_requests = Counter(
    "sentinelops_api_requests",
    "HTTP requests handled by the SentinelOps API.",
    ("method", "path", "status_code"),
)
api_request_latency = Histogram(
    "sentinelops_api_request_duration_seconds",
    "Time spent handling SentinelOps HTTP requests.",
    ("method", "path"),
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10),
)

# Materialize zero-valued known series at startup. Prometheus can then report a
# real zero before the first event instead of treating these metrics as absent.
for _severity in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"):
    logs_ingested.labels(severity=_severity)
    persisted_logs.labels(severity=_severity)
for _rule in (CRITICAL_LOG_RULE, REPEATED_ERROR_RULE, ERROR_FREQUENCY_RULE):
    anomalies_detected.labels(rule=_rule)
    persisted_anomalies.labels(rule=_rule)


def restore_persisted_totals(session: Session) -> None:
    """Rebuild durable total gauges from SQLite when the API starts.

    Replaying the stored log sequence restores the exact rule-match totals,
    including detections that did not create a new incident due to deduplication.
    """
    for severity in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"):
        persisted_logs.labels(severity=severity).set(0)
    for rule in (CRITICAL_LOG_RULE, REPEATED_ERROR_RULE, ERROR_FREQUENCY_RULE):
        persisted_anomalies.labels(rule=rule).set(0)

    previous_logs = []
    for log in list_logs(session):
        persisted_logs.labels(severity=log.severity).inc()
        for anomaly in detect_anomalies(log, previous_logs):
            persisted_anomalies.labels(rule=anomaly.rule_name).inc()
        previous_logs.append(log)


def record_log_ingestion(severity: str, anomalies: list[DetectedAnomaly]) -> None:
    """Increment counters only after the log transaction has committed."""
    logs_ingested.labels(severity=severity).inc()
    persisted_logs.labels(severity=severity).inc()
    for anomaly in anomalies:
        anomalies_detected.labels(rule=anomaly.rule_name).inc()
        persisted_anomalies.labels(rule=anomaly.rule_name).inc()


def update_active_incidents(session: Session) -> None:
    """Refresh the active incident gauge from persisted lifecycle records."""
    active_incidents.set(count_active_incidents(session))


def render_metrics() -> tuple[bytes, str]:
    """Return the current Prometheus exposition payload and media type."""
    return generate_latest(), CONTENT_TYPE_LATEST


def record_api_request(method: str, path: str, status_code: int, elapsed: float) -> None:
    """Record a request with bounded route labels and its elapsed time."""
    api_requests.labels(method=method, path=path, status_code=str(status_code)).inc()
    api_request_latency.labels(method=method, path=path).observe(elapsed)
