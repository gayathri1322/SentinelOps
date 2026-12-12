# SentinelOps

SentinelOps is an AI-powered SRE incident intelligence and root cause analysis platform. Its current MVP is a Python FastAPI service that accepts application logs, detects rule-based anomalies, creates incidents, and generates evidence-based investigation reports. Logs, incidents, lifecycle status, and reports are stored in SQLite so they remain available after the API restarts. Monitoring, dashboards, Docker, and AWS support are planned for later.

## Run the API

From the project folder, activate the virtual environment and start the development server:

```bash
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

The API is available at `http://127.0.0.1:8000`. FastAPI's interactive API page is at `http://127.0.0.1:8000/docs`.

## API endpoints

- `GET /` — project name and running status.
- `GET /health` — health status.
- `GET /metrics` — Prometheus metrics for log ingestion, anomalies, active incidents, API traffic, and request latency.
- `POST /logs` — accept a log, evaluate anomaly rules, and return the stored log and any created incidents.
- `GET /logs` — list persisted application logs.
- `GET /incidents` — list persisted incidents.
- `POST /incidents/{incident_id}/investigate` — investigate an incident and save a structured report.
- `GET /incidents/{incident_id}/report` — retrieve the saved report.

Example log submission:

```bash
curl -X POST http://127.0.0.1:8000/logs \
  -H 'Content-Type: application/json' \
  -d '{"service_name":"payments-api","severity":"ERROR","message":"Database timeout"}'
```

`timestamp` is optional and defaults to the current UTC time. `status` is set by the detector to `normal` or `anomaly`.

The detector creates an incident for a `CRITICAL` log, for the third matching `ERROR` or `CRITICAL` message from the same service, or when a service reports five errors within five minutes. Repeated-error and frequency incidents have `high` severity; critical logs create `critical` incidents. An active incident is reused for the same detection rule, service, and error signature to prevent duplicates. Once resolved, a later recurrence can create a new incident.

### Investigate an incident

Use an incident ID returned by `POST /logs` or listed by `GET /incidents`:

```bash
curl -X POST http://127.0.0.1:8000/incidents/<incident-id>/investigate
curl http://127.0.0.1:8000/incidents/<incident-id>/report
```

The report includes a summary, possible root cause, verbatim related log evidence, incident severity, confidence, troubleshooting steps, and a suggested recovery action. Logs are correlated by affected service and a 15-minute lookback/5-minute lookahead around the incident timestamp. If evidence is insufficient, the report says so and uses low confidence. Recovery actions are suggestions only; the API never executes them, and the report marks `human_approval_required` as `true`.

The deterministic evidence-based investigator works without an API key. To enable an optional OpenAI-compatible LLM hypothesis, set `SENTINELOPS_LLM_API_KEY`. You can also set `SENTINELOPS_LLM_API_URL` and `SENTINELOPS_LLM_MODEL`; the defaults target the OpenAI chat completions API. The model receives the related log records and must return references to supplied evidence. The report's evidence list always comes directly from stored logs, and the deterministic analysis is used if the LLM is not configured or its response cannot be validated. Only configure this option if sending the relevant log messages to that endpoint is acceptable.

## Run with Docker Compose

The current frontend in this repository is the existing static HTML, CSS, and JavaScript dashboard; it does not contain a React/Vite project or build manifest. The multi-stage frontend image packages those existing assets and serves them with Nginx. Nginx proxies the dashboard's same-origin API paths to FastAPI on the private Compose network, so no browser-side API URL or dashboard integration changes are needed.

Check that Docker Desktop or Docker Engine with the Compose plugin is running, then build and start both services from the project folder:

```bash
docker compose up --build -d
docker compose ps
```

Open the dashboard at [http://localhost:8080](http://localhost:8080). The API is available directly at [http://localhost:8000](http://localhost:8000), with interactive docs at [http://localhost:8000/docs](http://localhost:8000/docs) or [http://localhost:8080/docs](http://localhost:8080/docs) through Nginx. The backend health endpoint is [http://localhost:8000/health](http://localhost:8000/health). Compose waits for the backend health check before starting the frontend.

The backend writes SQLite data to `/data/sentinelops.db` inside the container. Compose mounts that directory on the persistent `sentinelops-data` named volume. Stop the services with `docker compose down`; the database volume remains so data is available on the next `docker compose up -d`. To intentionally remove the database and all stored records, run `docker compose down -v`.

### Prometheus and Grafana

Compose also starts Prometheus and Grafana on the same private network. Prometheus scrapes the backend's `/metrics` endpoint every 15 seconds. The provisioned Grafana data source points to Prometheus, and the **SentinelOps SRE Overview** dashboard is provisioned automatically.

- Grafana: [http://localhost:3000](http://localhost:3000) (default local login: `admin` / `sentinelops-admin`; set `GRAFANA_ADMIN_PASSWORD` before starting to change it).
- Prometheus: [http://localhost:9090](http://localhost:9090).
- Backend metrics directly: [http://localhost:8000/metrics](http://localhost:8000/metrics).

The dashboard shows persisted log and anomaly totals, current active incidents, API request rate, ingestion and anomaly rates, p95 request latency, API request rate by route, and HTTP 5xx rate. The total panels use database-backed gauges rebuilt from SQLite at startup, so Docker restarts do not reset totals or create false rate spikes. Separate Prometheus counters feed rate panels and follow normal process-reset semantics; Prometheus handles those resets when calculating rates. The active-incident gauge is refreshed from SQLite on each scrape.

Useful commands:

```bash
docker compose logs -f backend frontend
docker compose restart backend
docker compose logs -f prometheus grafana
docker compose down
```

For optional LLM investigations, export `SENTINELOPS_LLM_API_KEY` before starting Compose. `SENTINELOPS_CORS_ORIGINS` can be set to a comma-separated list of browser origins; the Compose defaults allow the local frontend origins. Browser requests normally go through Nginx as same-origin requests.

## SQLite storage

SQLAlchemy initializes the SQLite tables when the application starts and provides a separate database session for each API request. By default, the database file is `sentinelops.db` in the project folder. Set `SENTINELOPS_DATABASE_URL` to use another SQLAlchemy database URL, for example `sqlite:////absolute/path/to/sentinelops.db`. The database file is ignored by Git. Back up this file to preserve the MVP's data.

Run the tests with:

```bash
pytest -q
```

## Project structure

- `app/` — FastAPI application and its supporting modules.
  - `api/` — HTTP routes and API endpoints.
  - `core/` — Shared application settings and foundational configuration.
  - `db/` — SQLite engine, SQLAlchemy tables, and persistence queries.
  - `collectors/` — Collection and intake of application logs.
  - `detection/` — Log anomaly detection logic.
  - `investigation/` — AI-assisted incident investigation workflows.
  - `rca/` — Root cause analysis generation.
  - `schemas/` — Data shapes used for API requests and responses.
  - `models/` — Application data models.
- `tests/` — Automated checks for the application.
- `monitoring/` — Prometheus and Grafana monitoring configuration.
  - `prometheus/` — Prometheus configuration.
  - `grafana/` — Grafana dashboard and configuration files.
- `docker/` — Docker-related configuration for packaging and running the application.
- `deployment/aws/` — AWS deployment configuration and resources.
