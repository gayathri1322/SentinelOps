"""Persistent monitoring totals reconcile after an application process restart."""

import os
import subprocess
import sys
from datetime import datetime, timezone

from app.db import database, repository
from app.models.log import LogEntry
from app.services.log_ingestion import ingest_log
from tests.database_test_case import DatabaseTestCase


class MonitoringPersistenceTests(DatabaseTestCase):
    def test_log_and_anomaly_totals_restore_from_sqlite_without_double_counting(self):
        base = datetime(2026, 12, 11, 12, 0, tzinfo=timezone.utc)
        entries = [
            LogEntry(
                timestamp=base,
                service_name="metrics-restore-info",
                severity="INFO",
                message="Healthy request",
            ),
            *[
                LogEntry(
                    timestamp=base.replace(minute=minute),
                    service_name="metrics-restore-repeat",
                    severity="ERROR",
                    message="Persistent timeout",
                )
                for minute in range(3)
            ],
            LogEntry(
                timestamp=base,
                service_name="metrics-restore-critical",
                severity="CRITICAL",
                message="Payment failure",
            ),
        ]
        for entry in entries:
            ingest_log(self.session, entry)

        before_logs = len(repository.list_logs(self.session))
        before_incidents = len(repository.list_incidents(self.session))
        child_code = """
from app.db.database import init_db, new_session
from app.monitoring.metrics import restore_persisted_totals, render_metrics
init_db()
with new_session() as session:
    restore_persisted_totals(session)
    restore_persisted_totals(session)
payload, _ = render_metrics()
print(payload.decode())
"""
        child_environment = os.environ.copy()
        child_environment["SENTINELOPS_DATABASE_URL"] = database.DATABASE_URL

        for _restart in range(2):
            process = subprocess.run(
                [sys.executable, "-c", child_code],
                cwd=database.PROJECT_ROOT,
                env=child_environment,
                capture_output=True,
                text=True,
                check=True,
            )
            exposition = process.stdout
            self.assertIn('sentinelops_logs_persisted{severity="INFO"} 1.0', exposition)
            self.assertIn('sentinelops_logs_persisted{severity="ERROR"} 3.0', exposition)
            self.assertIn('sentinelops_logs_persisted{severity="CRITICAL"} 1.0', exposition)
            self.assertIn('sentinelops_anomaly_matches_persisted{rule="repeated_error"} 1.0', exposition)
            self.assertIn('sentinelops_anomaly_matches_persisted{rule="critical_log"} 1.0', exposition)
            self.assertIn('sentinelops_logs_ingested_total{severity="INFO"} 0.0', exposition)
            self.assertIn('sentinelops_anomalies_detected_total{rule="critical_log"} 0.0', exposition)

        self.assertEqual(len(repository.list_logs(self.session)), before_logs)
        self.assertEqual(len(repository.list_incidents(self.session)), before_incidents)
