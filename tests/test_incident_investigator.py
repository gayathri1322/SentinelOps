"""Unit tests for evidence-based incident investigation."""

import unittest
import os
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from uuid import uuid4

from app.db import repository
from app.models.incident import Incident
from app.models.log import LogEntry
from app.services.incident_investigator import (
    get_investigation_report,
    investigate_incident,
)
from tests.database_test_case import DatabaseTestCase


class IncidentInvestigatorTests(DatabaseTestCase):
    def setUp(self):
        super().setUp()
        self.timestamp = datetime(2026, 12, 11, 10, 0, tzinfo=timezone.utc)
        self.incident = Incident(
            severity="high",
            description="Repeated database timeout errors",
            affected_service="payments-api",
            timestamp=self.timestamp,
        )
        repository.add_incident(self.session, self.incident, "test:incident")
        self.session.commit()
        self._llm_environment = patch.dict(os.environ, {"SENTINELOPS_LLM_API_KEY": ""})
        self._llm_environment.start()
        self.addCleanup(self._llm_environment.stop)

    def test_successful_investigation_uses_related_log_evidence(self):
        for minute in (0, 1):
            repository.add_log(
                self.session,
                LogEntry(
                    timestamp=self.timestamp - timedelta(minutes=minute),
                    service_name="payments-api",
                    severity="ERROR",
                    message="Database connection timed out",
                )
            )
        repository.add_log(
            self.session,
            LogEntry(
                timestamp=self.timestamp,
                service_name="catalog-api",
                severity="ERROR",
                message="Unrelated service failure",
            )
        )

        report = investigate_incident(self.session, self.incident.id)

        self.assertIsNotNone(report)
        self.assertEqual(report.severity, "high")
        self.assertEqual(report.confidence_level, "medium")
        self.assertIn("Database connection timed out", report.possible_root_cause)
        self.assertEqual(len(report.supporting_evidence), 2)
        self.assertTrue(all(item.service_name == "payments-api" for item in report.supporting_evidence))
        self.assertTrue(report.human_approval_required)
        self.assertIn("approved", report.suggested_recovery_action.lower())
        self.assertEqual(get_investigation_report(self.session, self.incident.id), report)

    def test_missing_incident_returns_no_report(self):
        report = investigate_incident(self.session, uuid4())

        self.assertIsNone(report)

    def test_insufficient_evidence_is_reported_without_invented_logs(self):
        report = investigate_incident(self.session, self.incident.id)

        self.assertIsNotNone(report)
        self.assertEqual(report.supporting_evidence, [])
        self.assertEqual(report.confidence_level, "low")
        self.assertIn("Insufficient related log evidence", report.possible_root_cause)
        self.assertTrue(report.human_approval_required)


if __name__ == "__main__":
    unittest.main()
