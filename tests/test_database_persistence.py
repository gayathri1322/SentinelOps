"""Tests that persisted SentinelOps records survive a database engine restart."""

import os
import json
import subprocess
import sys
from datetime import datetime, timezone
from unittest.mock import patch

from app.db import database
from app.models.log import LogEntry
from app.services.incident_investigator import investigate_incident
from app.services.log_ingestion import ingest_log
from tests.database_test_case import DatabaseTestCase


class DatabasePersistenceTests(DatabaseTestCase):
    def setUp(self):
        super().setUp()
        self._llm_environment = patch.dict(os.environ, {"SENTINELOPS_LLM_API_KEY": ""})
        self._llm_environment.start()
        self.addCleanup(self._llm_environment.stop)

    def test_logs_incidents_and_reports_survive_engine_restart(self):
        submitted_log = LogEntry(
            timestamp=datetime(2026, 12, 11, 10, 0, tzinfo=timezone.utc),
            service_name="payments-api",
            severity="CRITICAL",
            message="Payment settlement failed",
        )
        _, created_incidents, _ = ingest_log(self.session, submitted_log)
        self.assertEqual(len(created_incidents), 1)
        incident_id = created_incidents[0].id
        report = investigate_incident(self.session, incident_id)
        self.assertIsNotNone(report)

        database_url = database.DATABASE_URL
        self.session.close()
        restarted_process_code = """
import json
from app.db.database import init_db, new_session
from app.db.repository import list_logs, list_incidents, get_report, get_incident_status
from uuid import UUID
init_db()
session = new_session()
incident_id = UUID(__import__('os').environ['SENTINELOPS_TEST_INCIDENT_ID'])
print(json.dumps({
    'logs': [item.model_dump(mode='json') for item in list_logs(session)],
    'incidents': [item.model_dump(mode='json') for item in list_incidents(session)],
    'report': get_report(session, incident_id).model_dump(mode='json'),
    'status': get_incident_status(session, incident_id),
}))
session.close()
"""
        child_environment = os.environ.copy()
        child_environment["SENTINELOPS_DATABASE_URL"] = database_url
        child_environment["SENTINELOPS_TEST_INCIDENT_ID"] = str(incident_id)
        restarted_process = subprocess.run(
            [sys.executable, "-c", restarted_process_code],
            cwd=database.PROJECT_ROOT,
            env=child_environment,
            capture_output=True,
            text=True,
            check=True,
        )
        persisted_data = json.loads(restarted_process.stdout)

        self.assertEqual(len(persisted_data["logs"]), 1)
        self.assertEqual(
            persisted_data["logs"][0]["message"], "Payment settlement failed"
        )
        self.assertEqual(len(persisted_data["incidents"]), 1)
        self.assertEqual(persisted_data["incidents"][0]["id"], str(incident_id))
        self.assertEqual(persisted_data["report"], report.model_dump(mode="json"))
        self.assertEqual(persisted_data["status"], "investigated")
