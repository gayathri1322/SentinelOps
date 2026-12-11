# SentinelOps

SentinelOps is an AI-powered SRE incident intelligence and root cause analysis platform. It is planned as a Python FastAPI application that collects and analyzes application logs, detects anomalies, investigates incidents with AI, and generates root cause analysis (RCA). The project will also include Prometheus monitoring, Grafana dashboards, Docker configuration, and AWS deployment support.

## Project structure

- `app/` — FastAPI application and its supporting modules.
  - `api/` — HTTP routes and API endpoints.
  - `core/` — Shared application settings and foundational configuration.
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
