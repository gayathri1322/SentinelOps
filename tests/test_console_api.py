"""Tests for telemetry snapshot, incident lifecycle transitions, and console routes."""

import asyncio
import json
import unittest
from uuid import uuid4

from app.main import app
from tests.database_test_case import DatabaseTestCase


async def _asgi_request(method: str, path: str, body: dict | None = None, headers: dict[str, str] | None = None):
    raw_headers = [(b"host", b"testserver")]
    if headers:
        for k, v in headers.items():
            raw_headers.append((k.lower().encode("latin-1"), v.encode("latin-1")))

    payload = b""
    if body is not None:
        payload = json.dumps(body).encode("utf-8")
        raw_headers.append((b"content-type", b"application/json"))

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": raw_headers,
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 80),
        "scheme": "http",
    }

    sent_once = False
    done_event = asyncio.Event()
    response_status = 500
    response_headers = {}
    response_chunks = []

    async def receive():
        nonlocal sent_once
        if not sent_once:
            sent_once = True
            return {"type": "http.request", "body": payload, "more_body": False}
        await done_event.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal response_status, response_headers
        if message["type"] == "http.response.start":
            response_status = message["status"]
            response_headers = {
                k.decode("latin-1"): v.decode("latin-1") for k, v in message.get("headers", [])
            }
        elif message["type"] == "http.response.body":
            response_chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                done_event.set()

    await app(scope, receive, send)
    return response_status, response_headers, b"".join(response_chunks)


def request(method: str, path: str, body: dict | None = None, headers: dict[str, str] | None = None):
    return asyncio.run(_asgi_request(method, path, body=body, headers=headers))


class ConsoleApiTests(DatabaseTestCase):
    def setUp(self):
        super().setUp()

    def test_root_returns_json_by_default_and_html_for_browser(self):
        status, headers, raw = request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("application/json", headers.get("content-type", ""))
        self.assertEqual(json.loads(raw), {"project": "SentinelOps", "status": "running"})

        html_status, html_headers, html_raw = request(
            "GET", "/", headers={"Accept": "text/html,application/xhtml+xml"}
        )
        self.assertEqual(html_status, 200)
        self.assertIn("text/html", html_headers.get("content-type", ""))
        self.assertIn(b"SENTINELOPS", html_raw)

    def test_console_route_serves_html(self):
        status, headers, raw = request("GET", "/console")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("content-type", ""))
        self.assertIn(b"SRE INCIDENT CONSOLE", raw)

    def test_cors_allows_configured_local_frontend(self):
        status, headers, _ = request(
            "OPTIONS",
            "/logs",
            headers={
                "Origin": "http://localhost:8080",
                "Access-Control-Request-Method": "POST",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            headers.get("access-control-allow-origin"), "http://localhost:8080"
        )

    def test_prometheus_metrics_cover_ingestion_incidents_and_api_requests(self):
        status, _, _ = request(
            "POST",
            "/logs",
            body={
                "service_name": "metrics-test-payments",
                "severity": "CRITICAL",
                "message": "Metrics test payment failure",
            },
        )
        self.assertEqual(status, 201)

        metrics_status, headers, raw = request("GET", "/metrics")
        self.assertEqual(metrics_status, 200)
        self.assertIn("text/plain", headers.get("content-type", ""))
        exposition = raw.decode("utf-8")
        self.assertIn('sentinelops_logs_ingested_total{severity="CRITICAL"}', exposition)
        self.assertIn('sentinelops_anomalies_detected_total{rule="critical_log"}', exposition)
        self.assertIn("sentinelops_active_incidents 1.0", exposition)
        self.assertIn('sentinelops_api_requests_total{method="POST",path="/logs",status_code="201"}', exposition)
        self.assertIn("sentinelops_api_request_duration_seconds_bucket", exposition)

    def test_log_response_separates_anomaly_matches_from_deduplicated_incidents(self):
        responses = []
        for _ in range(4):
            status, _, raw = request(
                "POST",
                "/logs",
                body={
                    "service_name": "repeat-response-test",
                    "severity": "ERROR",
                    "message": "Repeated response test failure",
                },
            )
            self.assertEqual(status, 201)
            responses.append(json.loads(raw))

        self.assertEqual(responses[2]["anomalies_detected"], 1)
        self.assertEqual(len(responses[2]["incidents_created"]), 1)
        self.assertEqual(responses[3]["anomalies_detected"], 1)
        self.assertEqual(responses[3]["incidents_created"], [])

        logs_status, _, logs_raw = request("GET", "/logs")
        incidents_status, _, incidents_raw = request("GET", "/incidents")
        telemetry_status, _, telemetry_raw = request("GET", "/telemetry")
        self.assertEqual(logs_status, 200)
        self.assertEqual(incidents_status, 200)
        self.assertEqual(telemetry_status, 200)
        self.assertEqual(len(json.loads(logs_raw)["logs"]), 4)
        self.assertEqual(len(json.loads(incidents_raw)["incidents"]), 1)
        telemetry = json.loads(telemetry_raw)
        self.assertEqual(telemetry["counts"]["total_logs"], 4)
        self.assertEqual(telemetry["counts"]["anomaly_logs"], 2)


    def test_empty_telemetry_has_no_fabricated_metrics(self):
        status, _, raw = request("GET", "/telemetry")
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertEqual(data["counts"]["total_logs"], 0)
        self.assertEqual(data["counts"]["total_incidents"], 0)
        self.assertEqual(data["counts"]["pending_approval_count"], 0)
        self.assertEqual(data["services"], [])
        self.assertEqual(data["incidents"], [])
        self.assertEqual(data["logs"], [])

    def test_telemetry_and_status_lifecycle_reflect_real_ingestion_and_investigation(self):
        status, _, raw = request(
            "POST",
            "/logs",
            body={
                "service_name": "payments-api",
                "severity": "CRITICAL",
                "message": "Database timeout during settlement",
            },
        )
        self.assertEqual(status, 201)
        created = json.loads(raw)
        incident_id = created["incidents_created"][0]["id"]

        _, _, t_raw = request("GET", "/telemetry")
        snap = json.loads(t_raw)
        self.assertEqual(snap["counts"]["total_logs"], 1)
        self.assertEqual(snap["counts"]["anomaly_logs"], 1)
        self.assertEqual(snap["counts"]["open_incidents"], 1)
        self.assertEqual(len(snap["services"]), 1)
        self.assertEqual(snap["services"][0]["service_name"], "payments-api")
        self.assertEqual(snap["services"][0]["health_state"], "critical")

        # Investigate transitions status from open -> investigated
        inv_status, _, _ = request("POST", f"/incidents/{incident_id}/investigate")
        self.assertEqual(inv_status, 200)

        _, _, t_raw2 = request("GET", "/telemetry")
        snap2 = json.loads(t_raw2)
        self.assertEqual(snap2["counts"]["investigated_incidents"], 1)
        self.assertEqual(snap2["counts"]["pending_approval_count"], 1)
        self.assertTrue(snap2["incidents"][0]["has_report"])

        # Operator resolves incident
        patch_status, _, patch_raw = request(
            "PATCH",
            f"/incidents/{incident_id}/status",
            body={"status": "resolved"},
        )
        self.assertEqual(patch_status, 200)
        self.assertEqual(json.loads(patch_raw)["status"], "resolved")

        metrics_status, _, metrics_raw = request("GET", "/metrics")
        self.assertEqual(metrics_status, 200)
        self.assertIn("sentinelops_active_incidents 0.0", metrics_raw.decode())
        # Refreshing metrics must not change incident or log records.
        request("GET", "/metrics")
        self.assertEqual(len(json.loads(request("GET", "/incidents")[2])["incidents"]), 1)

        _, _, t_raw3 = request("GET", "/telemetry")
        snap3 = json.loads(t_raw3)
        self.assertEqual(snap3["counts"]["resolved_incidents"], 1)
        self.assertEqual(snap3["counts"]["pending_approval_count"], 0)
        self.assertEqual(snap3["services"][0]["health_state"], "nominal")

        recreated_status, _, recreated_raw = request(
            "POST",
            "/logs",
            body={
                "service_name": "payments-api",
                "severity": "CRITICAL",
                "message": "Database timeout during settlement",
            },
        )
        self.assertEqual(recreated_status, 201)
        self.assertEqual(len(json.loads(recreated_raw)["incidents_created"]), 1)
        metrics_status, _, metrics_raw = request("GET", "/metrics")
        self.assertEqual(metrics_status, 200)
        self.assertIn("sentinelops_active_incidents 1.0", metrics_raw.decode())

    def test_status_update_missing_incident_returns_404(self):
        status, _, _ = request(
            "PATCH",
            f"/incidents/{uuid4()}/status",
            body={"status": "acknowledged"},
        )
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()
