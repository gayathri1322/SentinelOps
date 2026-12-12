"""Unit tests for log ingestion and rule-based anomaly detection."""

import unittest
from datetime import datetime, timezone

from app.db import repository
from app.models.log import LogEntry
from app.services.log_ingestion import ingest_log
from tests.database_test_case import DatabaseTestCase


class LogIngestionTests(DatabaseTestCase):
    def setUp(self):
        super().setUp()
        self.timestamp = datetime(2026, 12, 11, 10, 0, tzinfo=timezone.utc)

    def make_log(self, severity="INFO", message="Request completed", minute=0):
        timestamp = self.timestamp.replace(minute=minute)
        return LogEntry(
            timestamp=timestamp,
            service_name="payments-api",
            severity=severity,
            message=message,
        )

    def test_normal_log_is_stored_without_an_incident(self):
        stored_log, incidents, anomaly_count = ingest_log(self.session, self.make_log())

        self.assertEqual(stored_log.status, "normal")
        self.assertEqual(len(repository.list_logs(self.session)), 1)
        self.assertEqual(incidents, [])
        self.assertEqual(anomaly_count, 0)
        self.assertEqual(repository.list_incidents(self.session), [])

    def test_repeated_errors_create_an_incident(self):
        ingest_log(self.session, self.make_log("ERROR", "Database timeout"))
        ingest_log(self.session, self.make_log("ERROR", "Database timeout", minute=1))
        stored_log, incidents, anomaly_count = ingest_log(
            self.session,
            self.make_log("ERROR", "Database timeout", minute=2)
        )

        self.assertEqual(stored_log.status, "anomaly")
        self.assertEqual(len(incidents), 1)
        self.assertEqual(anomaly_count, 1)
        self.assertEqual(incidents[0].severity, "high")
        self.assertIn("Repeated error", incidents[0].description)
        self.assertEqual(incidents[0].affected_service, "payments-api")
        self.assertEqual(incidents[0].timestamp, stored_log.timestamp)
        self.assertEqual(repository.list_incidents(self.session), incidents)

    def test_active_duplicate_incidents_are_deduplicated(self):
        for minute in range(3):
            ingest_log(
                self.session,
                self.make_log("ERROR", "Database timeout", minute=minute),
            )

        repeated_log, new_incidents, anomaly_count = ingest_log(
            self.session,
            self.make_log("ERROR", "Database timeout", minute=3),
        )

        self.assertEqual(repeated_log.status, "anomaly")
        self.assertEqual(new_incidents, [])
        self.assertEqual(anomaly_count, 1)
        self.assertEqual(len(repository.list_incidents(self.session)), 1)

    def test_critical_log_creates_a_critical_incident(self):
        stored_log, incidents, anomaly_count = ingest_log(
            self.session,
            self.make_log("CRITICAL", "Payment processing is unavailable")
        )

        self.assertEqual(stored_log.status, "anomaly")
        self.assertEqual(len(incidents), 1)
        self.assertEqual(anomaly_count, 1)
        self.assertEqual(incidents[0].severity, "critical")
        self.assertIn("Payment processing is unavailable", incidents[0].description)
        self.assertEqual(incidents[0].affected_service, "payments-api")
        self.assertEqual(incidents[0].timestamp, stored_log.timestamp)

    def test_unusual_error_frequency_creates_an_incident(self):
        for minute in range(4):
            ingest_log(self.session, self.make_log("ERROR", f"Error {minute}", minute=minute))

        stored_log, incidents, anomaly_count = ingest_log(
            self.session,
            self.make_log("ERROR", "Error 4", minute=4)
        )

        self.assertEqual(stored_log.status, "anomaly")
        self.assertEqual(anomaly_count, 1)
        self.assertTrue(any("Unusual error frequency" in item.description for item in incidents))


if __name__ == "__main__":
    unittest.main()
