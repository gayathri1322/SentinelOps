"""SentinelOps MVP API."""

from pathlib import Path
import os
from time import perf_counter
from typing import Literal
from uuid import UUID
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.db.database import get_db, init_db, new_session
from app.db.repository import list_incidents, list_logs
from app.models.investigation_report import InvestigationReport
from app.models.log import LogEntry
from app.monitoring.metrics import (
    record_api_request,
    render_metrics,
    restore_persisted_totals,
    update_active_incidents,
)
from app.services.incident_investigator import (
    get_investigation_report,
    investigate_incident,
    set_incident_status,
)
from app.services.log_ingestion import ingest_log
from app.services.telemetry import build_telemetry_snapshot

STATIC_DIR = Path(__file__).resolve().parent / "static"
INDEX_FILE = STATIC_DIR / "index.html"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Initialize the SQLite schema before serving requests."""
    init_db()
    with new_session() as session:
        restore_persisted_totals(session)
    yield


app = FastAPI(title="SentinelOps", lifespan=lifespan)

cors_origins = [
    origin.strip()
    for origin in os.getenv(
        "SENTINELOPS_CORS_ORIGINS",
        "http://localhost:8080,http://127.0.0.1:8080",
    ).split(",")
    if origin.strip()
]
if cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization"],
    )


@app.middleware("http")
async def collect_api_metrics(request: Request, call_next):
    """Measure API request counts and latency using bounded route labels."""
    if request.url.path == "/metrics" or request.url.path.startswith("/static/"):
        return await call_next(request)

    started_at = perf_counter()
    status_code = 500
    try:
        response = await call_next(request)
        status_code = response.status_code
        return response
    finally:
        route = request.scope.get("route")
        route_path = getattr(route, "path", "unmatched")
        record_api_request(
            request.method,
            route_path,
            status_code,
            perf_counter() - started_at,
        )

if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class IncidentStatusUpdate(BaseModel):
    """Operator status transition for an existing incident."""

    status: Literal["open", "investigated", "acknowledged", "resolved"]


@app.get("/")
def read_root(request: Request):
    """Serve the SRE console to browser requests or JSON status to API clients."""
    accept = request.headers.get("accept", "")
    if "text/html" in accept and INDEX_FILE.exists():
        return FileResponse(INDEX_FILE)
    return JSONResponse({"project": "SentinelOps", "status": "running"})


@app.get("/console")
def read_console():
    """Serve the SentinelOps SRE operations console."""
    if not INDEX_FILE.exists():
        raise HTTPException(status_code=404, detail="Console frontend not found")
    return FileResponse(INDEX_FILE)


@app.get("/health")
def read_health():
    """Report whether the API is healthy."""
    return {"status": "healthy"}


@app.get("/metrics", include_in_schema=False)
def read_metrics(session: Session = Depends(get_db)):
    """Expose Prometheus metrics and refresh database-backed incident count."""
    update_active_incidents(session)
    payload, content_type = render_metrics()
    return Response(content=payload, headers={"Content-Type": content_type})


@app.get("/telemetry")
def read_telemetry(session: Session = Depends(get_db)):
    """Return real-time operational telemetry derived strictly from stored records."""
    return build_telemetry_snapshot(session)


@app.get("/incidents")
def read_incidents(session: Session = Depends(get_db)):
    """Return incidents created by the anomaly detector."""
    return {"incidents": list_incidents(session)}


@app.patch("/incidents/{incident_id}/status")
def update_incident_status(
    incident_id: UUID,
    payload: IncidentStatusUpdate,
    session: Session = Depends(get_db),
):
    """Update incident lifecycle status after operator review."""
    updated = set_incident_status(session, incident_id, payload.status)
    if updated is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    return updated


@app.post("/incidents/{incident_id}/investigate", response_model=InvestigationReport)
def investigate(incident_id: UUID, session: Session = Depends(get_db)):
    """Investigate one incident and store its report."""
    report = investigate_incident(session, incident_id)
    if report is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    return report


@app.get("/incidents/{incident_id}/report", response_model=InvestigationReport)
def read_investigation_report(
    incident_id: UUID, session: Session = Depends(get_db)
):
    """Return the saved report for an investigated incident."""
    report = get_investigation_report(session, incident_id)
    if report is None:
        raise HTTPException(status_code=404, detail="Investigation report not found")
    return report


@app.get("/logs")
def read_logs(session: Session = Depends(get_db)):
    """Return all persisted application logs."""
    return {"logs": list_logs(session)}


@app.post("/logs", status_code=201)
def create_log(log: LogEntry, session: Session = Depends(get_db)):
    """Accept, analyze, and store one application log."""
    stored_log, created_incidents, anomaly_count = ingest_log(session, log)
    return {
        "log": stored_log,
        "anomalies_detected": anomaly_count,
        "incidents_created": created_incidents,
    }
