"""Small rule-based detector for common log anomalies."""

from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256

from app.models.log import LogEntry

REPEATED_ERROR_THRESHOLD = 3
ERROR_FREQUENCY_THRESHOLD = 5
ERROR_FREQUENCY_WINDOW = timedelta(minutes=5)
CRITICAL_LOG_RULE = "critical_log"
REPEATED_ERROR_RULE = "repeated_error"
ERROR_FREQUENCY_RULE = "error_frequency"


@dataclass(frozen=True)
class DetectedAnomaly:
    """An anomaly rule result and the incident severity it should create."""

    description: str
    severity: str
    deduplication_key: str
    rule_name: str


def _deduplication_key(rule: str, service_name: str, message: str = "") -> str:
    digest = sha256(message.encode("utf-8")).hexdigest() if message else ""
    return f"{rule}:{service_name}:{digest}"


def detect_anomalies(log: LogEntry, previous_logs: list[LogEntry]) -> list[DetectedAnomaly]:
    """Check a log against recent history and return any matching rules."""
    found: list[DetectedAnomaly] = []

    if log.severity == "CRITICAL":
        found.append(
            DetectedAnomaly(
                description=f"Critical log received: {log.message}",
                severity="critical",
                deduplication_key=_deduplication_key(
                    CRITICAL_LOG_RULE, log.service_name, log.message
                ),
                rule_name=CRITICAL_LOG_RULE,
            )
        )

    if log.severity in ("ERROR", "CRITICAL"):
        matching_errors = [
            previous
            for previous in previous_logs
            if previous.service_name == log.service_name
            and previous.severity in ("ERROR", "CRITICAL")
            and previous.message == log.message
        ]
        if len(matching_errors) + 1 >= REPEATED_ERROR_THRESHOLD:
            found.append(
                DetectedAnomaly(
                    description=(
                        f"Repeated error detected {len(matching_errors) + 1} times: "
                        f"{log.message}"
                    ),
                    severity="high",
                    deduplication_key=_deduplication_key(
                        "repeated-error", log.service_name, log.message
                    ),
                    rule_name=REPEATED_ERROR_RULE,
                )
            )

        window_start = log.timestamp - ERROR_FREQUENCY_WINDOW
        recent_errors = [
            previous
            for previous in previous_logs
            if previous.service_name == log.service_name
            and previous.severity in ("ERROR", "CRITICAL")
            and window_start <= previous.timestamp <= log.timestamp
        ]
        if len(recent_errors) + 1 >= ERROR_FREQUENCY_THRESHOLD:
            found.append(
                DetectedAnomaly(
                    description=(
                        f"Unusual error frequency: {len(recent_errors) + 1} errors "
                        f"for {log.service_name} within 5 minutes"
                    ),
                    severity="high",
                    deduplication_key=_deduplication_key(
                        "error-frequency", log.service_name
                    ),
                    rule_name=ERROR_FREQUENCY_RULE,
                )
            )

    return found
