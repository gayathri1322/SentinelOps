import { renderSeverityBar, renderTimelineChart } from "./charts.js";
import { renderTopology } from "./topology.js";

const PRODUCTION_API_BASE_URL = "https://sentinelops-5jyz.onrender.com";
const configuredApiBaseUrl = window.SENTINELOPS_API_BASE_URL;
const isVercelHost = window.location.hostname.endsWith(".vercel.app");
const API_BASE_URL = (configuredApiBaseUrl ?? (isVercelHost ? PRODUCTION_API_BASE_URL : ""))
  .trim()
  .replace(/\/+$/, "");

function apiUrl(path) {
  return `${API_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

const VIEW_TITLES = {
  overview: "Command Overview",
  incidents: "Incident Queue",
  logs: "Log Telemetry",
  topology: "Service Topology",
};

// These service names were used by the stored Docker and metrics verification
// traffic. The records remain in SQLite and can be shown with the scope control.
const VERIFICATION_SERVICE_PATTERNS = [
  /^metrics-audit-/,
  /^docker-(?:normal|payments|repeat)-\d{19}$/,
];

const PAYLOAD_TEMPLATES = {
  normal: {
    service_name: "ledger-api",
    severity: "INFO",
    message: "Settlement batch committed successfully (batch_size=142)",
    repeat: 1,
  },
  "db-timeout": {
    service_name: "payments-api",
    severity: "ERROR",
    message: "Database timeout while acquiring connection pool slot",
    repeat: 3,
  },
  critical: {
    service_name: "payments-api",
    severity: "CRITICAL",
    message: "Payment processing gateway unreachable: upstream TLS handshake failed",
    repeat: 1,
  },
  oom: {
    service_name: "clearing-worker",
    severity: "ERROR",
    message: "Worker process out of memory during reconciliation snapshot",
    repeat: 3,
  },
};

const state = {
  activeView: "overview",
  snapshot: null,
  rawSnapshot: null,
  showVerificationRecords: false,
  verificationCounts: { logs: 0, incidents: 0 },
  apiHealthy: false,
  loadingInitial: true,
  isRefreshing: false,
  telemetryError: null,
  selectedIncidentId: null,
  selectedService: null,
  reportsCache: new Map(), // incidentId -> InvestigationReport
  previousStatuses: new Map(), // incidentId -> status (for restrained transition highlight)
  changedIncidentIds: new Set(),
  loadingReportId: null,
  investigatingId: null,
  updatingStatusId: null,
  investigationError: null,
  pollMs: 5000,
  pollTimer: null,
  filters: {
    overview: { status: "all", severity: "all", search: "" },
    full: { status: "all", severity: "all", search: "" },
    logs: { anomalyOnly: false, severity: "all", search: "" },
  },
};

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatUtcTimestamp(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return escapeHtml(iso);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = String(Math.floor(totalSec / 3600)).padStart(2, "0");
  const mins = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${hrs}:${mins}:${secs}`;
}

function shortId(uuid) {
  return String(uuid || "").slice(0, 8);
}

// ============================================================================
// API CALLS
// ============================================================================
async function extractErrorDetail(res, fallback) {
  try {
    const body = await res.json();
    if (typeof body?.detail === "string" && body.detail.trim()) {
      return `${fallback}: ${body.detail}`;
    }
    if (Array.isArray(body?.detail) && body.detail[0]?.msg) {
      return `${fallback}: ${body.detail[0].msg}`;
    }
  } catch {
    // Non-JSON error response
  }
  return fallback;
}

async function fetchTelemetry() {
  state.isRefreshing = true;
  try {
    const [healthRes, telemetryRes] = await Promise.all([
      fetch(apiUrl("/health"), { cache: "no-store" }),
      fetch(apiUrl("/telemetry"), { cache: "no-store" }),
    ]);

    state.apiHealthy = healthRes.ok;
    if (!telemetryRes.ok) {
      throw new Error(
        await extractErrorDetail(telemetryRes, `GET /telemetry failed (${telemetryRes.status})`)
      );
    }

    const data = await telemetryRes.json();
    state.rawSnapshot = data;
    state.verificationCounts = getVerificationCounts(data);
    state.snapshot = buildScopedSnapshot(data, state.showVerificationRecords);
    state.telemetryError = null;
    detectStatusTransitions(state.snapshot.incidents || []);

    if (state.selectedService && !state.snapshot.services.some((service) => service.service_name === state.selectedService)) {
      state.selectedService = null;
    }

    // Auto-select most recent incident if none selected or selected no longer exists
    const incidents = state.snapshot.incidents || [];
    if (incidents.length > 0) {
      const stillExists = incidents.some((i) => i.id === state.selectedIncidentId);
      if (!stillExists) {
        state.selectedIncidentId = incidents[0].id;
      }
      const selected = incidents.find((i) => i.id === state.selectedIncidentId);
      if (selected && selected.has_report && !state.reportsCache.has(selected.id)) {
        await fetchReport(selected.id, false);
      }
    } else {
      state.selectedIncidentId = null;
    }
  } catch (err) {
    state.apiHealthy = false;
    state.telemetryError = err?.message || "Unable to reach telemetry backend.";
  } finally {
    state.loadingInitial = false;
    state.isRefreshing = false;
    renderAll();
  }
}

function isVerificationService(serviceName) {
  return VERIFICATION_SERVICE_PATTERNS.some((pattern) => pattern.test(serviceName || ""));
}

function getVerificationCounts(data) {
  const isVerification = (record) => isVerificationService(record.service_name || record.affected_service);
  return {
    logs: (data.logs || []).filter(isVerification).length,
    incidents: (data.incidents || []).filter(isVerification).length,
  };
}

function buildScopedSnapshot(data, includeVerificationRecords) {
  const isVisible = (record) => includeVerificationRecords || !isVerificationService(record.service_name || record.affected_service);
  const logs = (data.logs || []).filter(isVisible);
  const incidents = (data.incidents || []).filter(isVisible);
  const services = (data.services || []).filter((service) => isVisible(service));
  const logSeverities = Object.fromEntries(
    ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"].map((severity) => [
      severity,
      logs.filter((log) => log.severity === severity).length,
    ])
  );
  const incidentSeverities = Object.fromEntries(
    ["low", "medium", "high", "critical"].map((severity) => [
      severity,
      incidents.filter((incident) => incident.severity === severity).length,
    ])
  );
  const statusCount = (status) => incidents.filter((incident) => incident.status === status).length;
  const anomalyLogs = logs.filter((log) => log.status === "anomaly").length;
  const reportIncidents = incidents.filter((incident) => incident.has_report);

  return {
    ...data,
    logs,
    incidents,
    services,
    counts: {
      ...data.counts,
      total_logs: logs.length,
      normal_logs: logs.length - anomalyLogs,
      anomaly_logs: anomalyLogs,
      total_incidents: incidents.length,
      open_incidents: statusCount("open"),
      investigated_incidents: statusCount("investigated"),
      acknowledged_incidents: statusCount("acknowledged"),
      resolved_incidents: statusCount("resolved"),
      reports_count: reportIncidents.length,
      pending_approval_count: reportIncidents.filter(
        (incident) => incident.human_approval_required && incident.status !== "resolved"
      ).length,
      log_severities: logSeverities,
      incident_severities: incidentSeverities,
    },
  };
}

function toggleVerificationRecords() {
  state.showVerificationRecords = !state.showVerificationRecords;
  if (state.rawSnapshot) {
    state.snapshot = buildScopedSnapshot(state.rawSnapshot, state.showVerificationRecords);
    detectStatusTransitions(state.snapshot.incidents || []);
    if (state.selectedService && !state.snapshot.services.some((service) => service.service_name === state.selectedService)) {
      state.selectedService = null;
    }
    if (!state.snapshot.incidents.some((incident) => incident.id === state.selectedIncidentId)) {
      state.selectedIncidentId = state.snapshot.incidents[0]?.id || null;
    }
    const selected = state.snapshot.incidents.find((incident) => incident.id === state.selectedIncidentId);
    if (selected?.has_report && !state.reportsCache.has(selected.id)) {
      fetchReport(selected.id, true);
    }
  }
  renderAll();
}

function detectStatusTransitions(incidents) {
  state.changedIncidentIds.clear();
  for (const inc of incidents) {
    const prev = state.previousStatuses.get(inc.id);
    if (prev && prev !== inc.status) {
      state.changedIncidentIds.add(inc.id);
    }
    state.previousStatuses.set(inc.id, inc.status);
  }
}

async function fetchReport(incidentId, shouldRender = true) {
  state.loadingReportId = incidentId;
  state.investigationError = null;
  if (shouldRender) renderInvestigationPanes();
  try {
    const res = await fetch(apiUrl(`/incidents/${incidentId}/report`), { cache: "no-store" });
    if (res.ok) {
      const report = await res.json();
      state.reportsCache.set(incidentId, report);
    } else if (res.status !== 404) {
      state.investigationError = await extractErrorDetail(
        res,
        `GET /incidents/${shortId(incidentId)}/report failed (${res.status})`
      );
    }
  } catch (err) {
    state.investigationError = err?.message || "Failed to load saved investigation report.";
  } finally {
    state.loadingReportId = null;
    if (shouldRender) renderInvestigationPanes();
  }
}

async function runInvestigation(incidentId) {
  if (!incidentId || state.investigatingId) return;
  state.investigatingId = incidentId;
  state.investigationError = null;
  renderInvestigationPanes();

  try {
    const res = await fetch(apiUrl(`/incidents/${incidentId}/investigate`), {
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(
        await extractErrorDetail(res, `POST /incidents/${shortId(incidentId)}/investigate failed (${res.status})`)
      );
    }
    const report = await res.json();
    state.reportsCache.set(incidentId, report);
    await fetchTelemetry();
  } catch (err) {
    state.investigationError = err?.message || "Investigation request failed.";
  } finally {
    state.investigatingId = null;
    renderInvestigationPanes();
  }
}

async function transitionIncidentStatus(incidentId, status) {
  if (!incidentId || state.updatingStatusId) return;
  state.updatingStatusId = incidentId;
  state.investigationError = null;
  renderInvestigationPanes();

  try {
    const res = await fetch(apiUrl(`/incidents/${incidentId}/status`), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    if (!res.ok) {
      throw new Error(
        await extractErrorDetail(res, `PATCH /incidents/${shortId(incidentId)}/status failed (${res.status})`)
      );
    }
    await fetchTelemetry();
  } catch (err) {
    state.investigationError = err?.message || "Failed to update incident status.";
  } finally {
    state.updatingStatusId = null;
    renderInvestigationPanes();
  }
}

// ============================================================================
// RENDERING
// ============================================================================
function renderHealthStatus() {
  const dot = document.getElementById("api-health-dot");
  const text = document.getElementById("api-health-text");
  if (!dot || !text) return;
  if (state.apiHealthy) {
    dot.className = "live-dot live-dot-mint";
    text.textContent = "API HEALTHY";
    text.style.color = "var(--text-secondary)";
  } else {
    dot.className = "live-dot live-dot-red";
    text.textContent = "API UNREACHABLE";
    text.style.color = "var(--red)";
  }
}

function renderApiBanner() {
  const banner = document.getElementById("api-error-banner");
  const msg = document.getElementById("api-error-message");
  if (!banner || !msg) return;
  if (state.telemetryError) {
    msg.textContent = state.telemetryError;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

function renderSidebarAndTopbar() {
  renderHealthStatus();
  renderApiBanner();
  const snap = state.snapshot;
  if (!snap) return;

  const { counts, rules, llm_enabled } = snap;
  const activeIncidents =
    (counts.open_incidents || 0) +
    (counts.investigated_incidents || 0) +
    (counts.acknowledged_incidents || 0);

  document.getElementById("nav-badge-overview").textContent = activeIncidents > 0 ? `${activeIncidents} ACT` : "OK";
  const incBadge = document.getElementById("nav-badge-incidents");
  incBadge.textContent = String(counts.total_incidents || 0);
  incBadge.classList.toggle("has-alert", activeIncidents > 0);

  document.getElementById("nav-badge-logs").textContent = String(counts.total_logs || 0);
  document.getElementById("nav-badge-services").textContent = String((snap.services || []).length);

  if (rules) {
    document.getElementById("rule-repeat").textContent = `${rules.repeated_error_threshold}× identical`;
    document.getElementById("rule-burst").textContent = `${rules.error_frequency_threshold} / ${rules.error_frequency_window_minutes}m`;
    document.getElementById("rule-window").textContent = `-${rules.lookback_minutes}m / +${rules.lookahead_minutes}m`;
  }

  const engineModeLabel = document.getElementById("engine-mode-label");
  const engineModeNote = document.getElementById("engine-mode-note");
  if (llm_enabled) {
    engineModeLabel.textContent = "LLM-ASSISTED + EVIDENCE";
    engineModeNote.textContent = "Optional LLM hypothesis enabled; evidence strictly sourced from stored logs.";
  } else {
    engineModeLabel.textContent = "EVIDENCE-BASED LOCAL";
    engineModeNote.textContent = "Deterministic log correlation active. Human approval enforced on all recovery actions.";
  }

  const filterPill = document.getElementById("service-filter-pill");
  const filterName = document.getElementById("service-filter-name");
  if (state.selectedService) {
    filterPill.classList.remove("hidden");
    filterName.textContent = state.selectedService;
  } else {
    filterPill.classList.add("hidden");
  }
}

function renderKpis() {
  const snap = state.snapshot;
  if (!snap) return;
  const { counts } = snap;

  document.getElementById("kpi-total-logs").textContent = String(counts.total_logs);
  document.getElementById("kpi-logs-sub").textContent = `${counts.normal_logs} normal · ${counts.anomaly_logs} anomaly`;

  const rateEl = document.getElementById("kpi-anomaly-rate");
  const rateSubEl = document.getElementById("kpi-anomaly-sub");
  if (counts.total_logs === 0) {
    rateEl.textContent = "—";
    rateEl.style.color = "var(--text-primary)";
    rateSubEl.textContent = "Awaiting log stream";
  } else {
    const pct = ((counts.anomaly_logs / counts.total_logs) * 100).toFixed(1);
    rateEl.textContent = `${pct}%`;
    rateEl.style.color = counts.anomaly_logs > 0 ? "var(--red)" : "var(--mint)";
    rateSubEl.textContent = `${counts.anomaly_logs} of ${counts.total_logs} flagged`;
  }

  const activeCount =
    counts.open_incidents + counts.investigated_incidents + counts.acknowledged_incidents;
  const activeEl = document.getElementById("kpi-active-incidents");
  activeEl.textContent = String(activeCount);
  const critCount = counts.incident_severities?.critical || 0;
  const highCount = counts.incident_severities?.high || 0;
  activeEl.style.color = critCount > 0 ? "var(--red)" : activeCount > 0 ? "var(--amber)" : "var(--text-primary)";
  document.getElementById("kpi-incidents-sub").textContent = `${critCount} critical · ${highCount} high`;

  const pendingEl = document.getElementById("kpi-pending-approval");
  pendingEl.textContent = String(counts.pending_approval_count);
  pendingEl.style.color = counts.pending_approval_count > 0 ? "var(--amber)" : "var(--text-primary)";
  document.getElementById("kpi-approval-sub").textContent = `${counts.reports_count} reports saved`;
}

function filterIncidents(incidents, filterCfg) {
  return incidents.filter((inc) => {
    if (state.selectedService && inc.affected_service !== state.selectedService) {
      return false;
    }
    if (filterCfg.status !== "all" && inc.status !== filterCfg.status) {
      return false;
    }
    if (filterCfg.severity !== "all" && inc.severity !== filterCfg.severity) {
      return false;
    }
    if (filterCfg.search) {
      const q = filterCfg.search.toLowerCase();
      const hay = `${inc.id} ${inc.affected_service} ${inc.description}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderIncidentTable(wrapEl, countEl, incidents, filterCfg, compact = false) {
  if (!wrapEl) return;

  if (state.loadingInitial) {
    if (countEl) countEl.textContent = "LOADING…";
    wrapEl.innerHTML = `
      <div class="empty-state">
        <span class="empty-code mono">LOADING TELEMETRY</span>
        <div class="empty-title">Synchronizing incident queue…</div>
      </div>
    `;
    return;
  }

  if (!state.snapshot && state.telemetryError) {
    if (countEl) countEl.textContent = "ERROR";
    wrapEl.innerHTML = `
      <div class="empty-state">
        <span class="empty-code mono" style="color:var(--red);border-color:var(--red-border);">API ERROR</span>
        <div class="empty-title">Unable to fetch incident queue</div>
        <div class="empty-desc">${escapeHtml(state.telemetryError)}</div>
      </div>
    `;
    return;
  }

  const filtered = filterIncidents(incidents, filterCfg);
  if (countEl) {
    countEl.textContent = `${filtered.length} OF ${incidents.length} RECORDS`;
  }

  if (incidents.length === 0) {
    const archivedIncidentCount = state.verificationCounts.incidents || 0;
    wrapEl.innerHTML = `
      <div class="empty-state">
        <span class="empty-code mono">0 INCIDENTS IN SCOPE</span>
        <div class="empty-title">No incidents in this data scope</div>
        <div class="empty-desc">
          ${archivedIncidentCount > 0 && !state.showVerificationRecords
            ? `Historical verification incidents remain stored. Use the data-scope control to include ${archivedIncidentCount} archived incidents.`
            : "The detector uses actual stored logs: CRITICAL entries, repeated errors, and unusual error frequency create incidents."}
        </div>
      </div>
    `;
    return;
  }

  if (filtered.length === 0) {
    wrapEl.innerHTML = `
      <div class="empty-state">
        <span class="empty-code mono">0 MATCHES</span>
        <div class="empty-title">No incidents match active filters</div>
        <div class="empty-desc">Adjust status, severity, service, or search filters to view recorded incidents.</div>
      </div>
    `;
    return;
  }

  const rowsHtml = filtered
    .map((inc) => {
      const isSelected = inc.id === state.selectedIncidentId;
      const isChanged = state.changedIncidentIds.has(inc.id);
      const rowCls = [
        isSelected ? "selected" : "",
        isChanged ? "row-status-changed" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const reportCol = inc.has_report
        ? `<span class="mono" style="color:var(--mint);font-size:10px;white-space:nowrap;">${compact ? "RCA ✓" : `REPORT (${escapeHtml(inc.confidence_level || "—").toUpperCase()})`}</span>`
        : `<span class="mono" style="color:var(--text-muted);font-size:10px;white-space:nowrap;">${compact ? "—" : "PENDING RCA"}</span>`;

      const timeDisplay = compact ? formatUtcTimestamp(inc.timestamp).slice(11) : formatUtcTimestamp(inc.timestamp);

      return `
        <tr class="${rowCls}" data-incident-id="${escapeHtml(inc.id)}" data-severity="${escapeHtml(inc.severity)}">
          <td><span class="badge sev-${escapeHtml(inc.severity)}">${escapeHtml(inc.severity)}</span></td>
          <td><span class="badge status-${escapeHtml(inc.status)}">${escapeHtml(inc.status)}</span></td>
          ${compact ? "" : `<td class="mono" style="color:var(--text-secondary);font-size:11px;">${escapeHtml(shortId(inc.id))}</td>`}
          <td class="mono cell-service" style="color:var(--text-primary);font-size:11px;" title="${escapeHtml(inc.affected_service)}">${escapeHtml(inc.affected_service)}</td>
          <td class="${compact ? "cell-truncate" : ""}" title="${escapeHtml(inc.description)}">${escapeHtml(inc.description)}</td>
          <td class="mono" style="color:var(--text-secondary);font-size:11px;white-space:nowrap;">${timeDisplay}</td>
          <td>${reportCol}</td>
        </tr>
      `;
    })
    .join("");

  wrapEl.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>SEV</th>
          <th>STATUS</th>
          ${compact ? "" : "<th>ID</th>"}
          <th>SERVICE</th>
          <th>DESCRIPTION</th>
          <th>${compact ? "TIME (UTC)" : "TIMESTAMP (UTC)"}</th>
          <th>RCA</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
  `;

  wrapEl.querySelectorAll("tbody tr").forEach((tr) => {
    tr.addEventListener("click", async () => {
      const id = tr.getAttribute("data-incident-id");
      if (!id) return;
      state.selectedIncidentId = id;
      renderIncidentTables();
      const inc = (state.snapshot?.incidents || []).find((i) => i.id === id);
      if (inc && inc.has_report && !state.reportsCache.has(id)) {
        await fetchReport(id, true);
      } else {
        renderInvestigationPanes();
      }
    });
  });
}

function renderIncidentTables() {
  const incidents = state.snapshot?.incidents || [];
  renderIncidentTable(
    document.getElementById("overview-incident-table-wrap"),
    document.getElementById("overview-incident-count"),
    incidents,
    state.filters.overview,
    true
  );
  renderIncidentTable(
    document.getElementById("full-incident-table-wrap"),
    document.getElementById("full-incident-count"),
    incidents,
    state.filters.full,
    false
  );
}

function renderConfidenceMeter(level) {
  const filledCount = level === "high" ? 3 : level === "medium" ? 2 : 1;
  const cls = `filled-${level || "low"}`;
  const pips = [1, 2, 3]
    .map((n) => `<span class="conf-pip ${n <= filledCount ? cls : ""}"></span>`)
    .join("");
  return `<span class="conf-meter" aria-hidden="true">${pips}</span><span>${escapeHtml((level || "low").toUpperCase())}</span>`;
}

function renderInvestigationWorkspace(container) {
  if (!container) return;

  if (state.loadingInitial) {
    container.innerHTML = `
      <div class="inv-header">
        <div>
          <div class="inv-id-row"><span class="panel-title">Investigation Workspace</span></div>
          <div class="inv-meta">Evidence-based RCA &amp; human approval gate</div>
        </div>
      </div>
      <div class="empty-state" style="flex:1;">
        <span class="empty-code mono">LOADING…</span>
        <div class="empty-title">Connecting to SentinelOps API</div>
      </div>
    `;
    return;
  }

  const incidents = state.snapshot?.incidents || [];
  const incident = incidents.find((i) => i.id === state.selectedIncidentId);

  if (!incident) {
    const archiveHint = state.verificationCounts.incidents > 0 && !state.showVerificationRecords
      ? ` ${state.verificationCounts.incidents} historical verification incidents are held aside; include them with the data-scope control.`
      : "";
    container.innerHTML = `
      <div class="inv-header">
        <div>
          <div class="inv-id-row"><span class="panel-title">Investigation Workspace</span></div>
          <div class="inv-meta">Evidence-based RCA &amp; human approval gate</div>
        </div>
      </div>
      <div class="empty-state" style="flex:1;">
        <span class="empty-code mono">NO INCIDENT SELECTED</span>
        <div class="empty-title">Select an incident to inspect or run RCA</div>
        <div class="empty-desc">
          RCA uses verbatim logs for the affected service across a -15m / +5m window around the incident timestamp.${archiveHint}
        </div>
      </div>
    `;
    return;
  }

  const report = state.reportsCache.get(incident.id);
  const isInvestigating = state.investigatingId === incident.id;
  const isLoadingReport = state.loadingReportId === incident.id;
  const isUpdatingStatus = state.updatingStatusId === incident.id;
  const errorHtml = state.investigationError
    ? `<div class="inv-error-banner mono" role="alert">${escapeHtml(state.investigationError)}</div>`
    : "";

  const headerHtml = `
    <div class="inv-header">
      <div style="min-width:0;">
        <div class="inv-id-row">
          <span class="badge sev-${escapeHtml(incident.severity)}">${escapeHtml(incident.severity)}</span>
          <span class="badge status-${escapeHtml(incident.status)}">${escapeHtml(incident.status)}</span>
          <span class="inv-uuid mono">${escapeHtml(incident.id)}</span>
        </div>
        <h3 class="inv-title">${escapeHtml(incident.description)}</h3>
        <div class="inv-meta mono">
          SERVICE: <strong style="color:var(--text-primary)">${escapeHtml(incident.affected_service)}</strong> · ${formatUtcTimestamp(incident.timestamp)} UTC
        </div>
      </div>
      <button type="button" class="btn btn-accent inv-run-btn" data-incident-id="${escapeHtml(incident.id)}" ${isInvestigating ? "disabled" : ""}>
        ${isInvestigating ? "Investigating…" : report ? "Re-run RCA" : "Run Investigation"}
      </button>
    </div>
  `;

  if (isLoadingReport && !report) {
    container.innerHTML = `
      ${headerHtml}
      <div class="inv-body">
        ${errorHtml}
        <div class="empty-state" style="flex:1;">
          <span class="empty-code mono">GET /incidents/${escapeHtml(shortId(incident.id))}/report</span>
          <div class="empty-title">Loading saved investigation report…</div>
        </div>
      </div>
    `;
  } else if (!report) {
    container.innerHTML = `
      ${headerHtml}
      <div class="inv-body">
        ${errorHtml}
        <div class="empty-state" style="padding:22px 14px;border:1px dashed var(--border-strong);background:var(--bg-inset);">
          <span class="empty-code mono">POST /incidents/${escapeHtml(shortId(incident.id))}/investigate</span>
          <div class="empty-title">Investigation report has not been generated</div>
          <div class="empty-desc">
            Run deterministic log correlation to inspect verbatim evidence, possible root cause, confidence level, and human-reviewed recovery steps.
          </div>
          <button type="button" class="btn btn-accent inv-run-btn" style="margin-top:6px;" data-incident-id="${escapeHtml(incident.id)}" ${isInvestigating ? "disabled" : ""}>
            ${isInvestigating ? "Correlating Logs…" : "Execute Investigation"}
          </button>
        </div>

        <div class="inv-section">
          <div class="inv-section-label"><span>OPERATOR STATUS CONTROLS</span></div>
          <div class="gate-actions">
            ${incident.status === "open" ? `<button type="button" class="btn btn-ghost status-action-btn" data-status="acknowledged" data-incident-id="${escapeHtml(incident.id)}" ${isUpdatingStatus ? "disabled" : ""}>Acknowledge Incident</button>` : ""}
            ${incident.status !== "resolved" ? `<button type="button" class="btn btn-ghost status-action-btn" data-status="resolved" data-incident-id="${escapeHtml(incident.id)}" ${isUpdatingStatus ? "disabled" : ""}>Mark Resolved</button>` : `<button type="button" class="btn btn-ghost status-action-btn" data-status="open" data-incident-id="${escapeHtml(incident.id)}" ${isUpdatingStatus ? "disabled" : ""}>Reopen Incident</button>`}
          </div>
        </div>
      </div>
    `;
  } else {
    const evidenceHtml =
      report.supporting_evidence && report.supporting_evidence.length > 0
        ? report.supporting_evidence
            .map(
              (ev) => `
              <div class="evidence-item mono">
                <span class="evidence-ref">[#${ev.reference}]</span>
                <span class="evidence-ts">${formatUtcTimestamp(ev.timestamp)}</span>
                <span class="badge sev-${escapeHtml(ev.severity.toLowerCase())}">${escapeHtml(ev.severity)}</span>
                <span class="evidence-msg">${escapeHtml(ev.message)}</span>
              </div>
            `
            )
            .join("")
        : `<div class="mono" style="font-size:11px;color:var(--text-muted);padding:4px;">0 correlated log entries found within -15m / +5m window for ${escapeHtml(incident.affected_service)}.</div>`;

    const stepsHtml = (report.recommended_troubleshooting_steps || [])
      .map((step) => `<li>${escapeHtml(step)}</li>`)
      .join("");

    const isResolved = incident.status === "resolved";

    container.innerHTML = `
      ${headerHtml}
      <div class="inv-body">
        ${errorHtml}
        <div class="confidence-strip">
          <div class="conf-cell">
            <div class="conf-key mono">CONFIDENCE</div>
            <div class="conf-val mono">${renderConfidenceMeter(report.confidence_level)}</div>
          </div>
          <div class="conf-cell">
            <div class="conf-key mono">METHOD</div>
            <div class="conf-val mono">${escapeHtml(report.investigation_method)}</div>
          </div>
          <div class="conf-cell">
            <div class="conf-key mono">INVESTIGATED AT</div>
            <div class="conf-val mono">${formatUtcTimestamp(report.investigated_at).slice(11)} UTC</div>
          </div>
        </div>

        <div class="inv-section">
          <div class="inv-section-label">
            <span>POSSIBLE ROOT CAUSE</span>
            <span class="mono">${report.supporting_evidence.length} CITATIONS</span>
          </div>
          <div class="inv-prose">${escapeHtml(report.possible_root_cause)}</div>
        </div>

        <div class="inv-section">
          <div class="inv-section-label"><span>INCIDENT SUMMARY</span></div>
          <div class="inv-prose" style="color:var(--text-secondary);">${escapeHtml(report.incident_summary)}</div>
        </div>

        <div class="inv-section">
          <div class="inv-section-label">
            <span>SUPPORTING LOG EVIDENCE (VERBATIM)</span>
            <span class="mono">-15m / +5m</span>
          </div>
          <div class="evidence-list">${evidenceHtml}</div>
        </div>

        <div class="inv-section">
          <div class="inv-section-label"><span>RECOMMENDED TROUBLESHOOTING STEPS</span></div>
          <ol class="steps-list">${stepsHtml}</ol>
        </div>

        <div class="recovery-gate ${isResolved ? "resolved-gate" : ""}">
          <div class="gate-header">
            <span class="gate-flag mono">
              ${isResolved ? "OPERATOR APPROVED & RESOLVED" : report.human_approval_required ? "HUMAN APPROVAL REQUIRED — SUGGESTED RECOVERY ACTION" : "SUGGESTED RECOVERY ACTION"}
            </span>
            <span class="mono" style="font-size:10px;color:var(--text-muted);">NON-EXECUTING</span>
          </div>
          <div class="gate-text">${escapeHtml(report.suggested_recovery_action)}</div>
          <div class="gate-actions">
            ${incident.status !== "acknowledged" && !isResolved ? `<button type="button" class="btn btn-ghost status-action-btn" data-status="acknowledged" data-incident-id="${escapeHtml(incident.id)}" ${isUpdatingStatus ? "disabled" : ""}>Acknowledge</button>` : ""}
            ${!isResolved ? `<button type="button" class="btn btn-amber status-action-btn" data-status="resolved" data-incident-id="${escapeHtml(incident.id)}" ${isUpdatingStatus ? "disabled" : ""}>Approve &amp; Mark Resolved</button>` : `<button type="button" class="btn btn-ghost status-action-btn" data-status="investigated" data-incident-id="${escapeHtml(incident.id)}" ${isUpdatingStatus ? "disabled" : ""}>Reopen to Investigated</button>`}
          </div>
        </div>
      </div>
    `;
  }

  container.querySelectorAll(".inv-run-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-incident-id");
      if (id) runInvestigation(id);
    });
  });

  container.querySelectorAll(".status-action-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-incident-id");
      const status = btn.getAttribute("data-status");
      if (id && status) transitionIncidentStatus(id, status);
    });
  });
}

function renderInvestigationPanes() {
  renderInvestigationWorkspace(document.getElementById("overview-investigation-pane"));
  renderInvestigationWorkspace(document.getElementById("full-investigation-pane"));
}

function renderLogsTable() {
  const wrapEl = document.getElementById("logs-table-wrap");
  const countEl = document.getElementById("logs-view-count");
  if (!wrapEl) return;

  if (state.loadingInitial) {
    if (countEl) countEl.textContent = "LOADING…";
    wrapEl.innerHTML = `
      <div class="empty-state" style="padding:48px 18px;">
        <span class="empty-code mono">LOADING TELEMETRY</span>
        <div class="empty-title">Fetching stored application logs…</div>
      </div>
    `;
    return;
  }

  if (!state.snapshot && state.telemetryError) {
    if (countEl) countEl.textContent = "ERROR";
    wrapEl.innerHTML = `
      <div class="empty-state" style="padding:48px 18px;">
        <span class="empty-code mono" style="color:var(--red);border-color:var(--red-border);">API ERROR</span>
        <div class="empty-title">Unable to fetch log telemetry</div>
        <div class="empty-desc">${escapeHtml(state.telemetryError)}</div>
      </div>
    `;
    return;
  }

  const logs = state.snapshot?.logs || [];
  const cfg = state.filters.logs;
  const filtered = logs.filter((log) => {
    if (state.selectedService && log.service_name !== state.selectedService) return false;
    if (cfg.anomalyOnly && log.status !== "anomaly") return false;
    if (cfg.severity !== "all" && log.severity !== cfg.severity) return false;
    if (cfg.search) {
      const q = cfg.search.toLowerCase();
      if (!`${log.service_name} ${log.message}`.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  if (countEl) {
    countEl.textContent = `${filtered.length} OF ${logs.length} EVENTS`;
  }

  if (logs.length === 0) {
    wrapEl.innerHTML = `
      <div class="empty-state" style="padding:48px 18px;">
        <span class="empty-code mono">GET /logs · EMPTY</span>
        <div class="empty-title">No application logs ingested yet</div>
        <div class="empty-desc">
          Submit log records to POST /logs via API or click Ingest Log to inspect real-time anomaly detection and log correlation.
        </div>
      </div>
    `;
    return;
  }

  if (filtered.length === 0) {
    wrapEl.innerHTML = `
      <div class="empty-state">
        <span class="empty-code mono">0 MATCHES</span>
        <div class="empty-title">No logs match current filters</div>
        <div class="empty-desc">Clear search or severity/anomaly filters to view stored log entries.</div>
      </div>
    `;
    return;
  }

  const rowsHtml = filtered
    .map(
      (log) => `
      <tr>
        <td class="mono" style="color:var(--text-muted);font-size:11px;">#${log.seq}</td>
        <td class="mono" style="color:var(--text-secondary);font-size:11px;white-space:nowrap;">${formatUtcTimestamp(log.timestamp)}</td>
        <td class="mono" style="font-size:11px;">${escapeHtml(log.service_name)}</td>
        <td><span class="badge sev-${escapeHtml(log.severity.toLowerCase())}">${escapeHtml(log.severity)}</span></td>
        <td><span class="badge status-${escapeHtml(log.status)}">${escapeHtml(log.status)}</span></td>
        <td class="mono" style="font-size:11px;word-break:break-word;">${escapeHtml(log.message)}</td>
      </tr>
    `
    )
    .join("");

  wrapEl.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>SEQ</th>
          <th>TIMESTAMP (UTC)</th>
          <th>SERVICE</th>
          <th>SEVERITY</th>
          <th>DETECTOR</th>
          <th>MESSAGE</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
}

function renderServicesMatrix() {
  const wrapEl = document.getElementById("services-matrix-wrap");
  const countEl = document.getElementById("services-matrix-count");
  if (!wrapEl) return;

  const services = state.snapshot?.services || [];
  if (countEl) countEl.textContent = `${services.length} OBSERVED`;

  if (services.length === 0) {
    wrapEl.innerHTML = `
      <div class="empty-state">
        <span class="empty-code mono">0 SERVICES</span>
        <div class="empty-title">No services have reported telemetry</div>
        <div class="empty-desc">Services appear dynamically as soon as logs are ingested into SentinelOps.</div>
      </div>
    `;
    return;
  }

  const rows = services
    .map((svc) => {
      const badgeCls =
        svc.health_state === "critical"
          ? "sev-critical"
          : svc.health_state === "degraded"
            ? "sev-high"
            : "status-resolved";
      const isSelected = state.selectedService === svc.service_name;
      return `
        <tr class="${isSelected ? "selected" : ""}" data-service="${escapeHtml(svc.service_name)}">
          <td class="mono" style="font-weight:600;">${escapeHtml(svc.service_name)}</td>
          <td><span class="badge ${badgeCls}">${escapeHtml(svc.health_state)}</span></td>
          <td class="mono">${svc.log_count}</td>
          <td class="mono" style="color:${svc.error_count > 0 ? "var(--amber)" : "inherit"}">${svc.error_count}</td>
          <td class="mono" style="color:${svc.critical_count > 0 ? "var(--red)" : "inherit"}">${svc.critical_count}</td>
          <td class="mono" style="color:${svc.anomaly_count > 0 ? "var(--red)" : "inherit"}">${svc.anomaly_count}</td>
          <td class="mono">${svc.open_incident_count} / ${svc.incident_count}</td>
          <td class="mono" style="color:var(--text-secondary);font-size:11px;">${formatUtcTimestamp(svc.last_seen)}</td>
        </tr>
      `;
    })
    .join("");

  wrapEl.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>SERVICE</th>
          <th>HEALTH</th>
          <th>LOGS</th>
          <th>ERRORS</th>
          <th>CRITICAL</th>
          <th>ANOMALIES</th>
          <th>ACTIVE / TOTAL INC</th>
          <th>LAST SEEN (UTC)</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;

  wrapEl.querySelectorAll("tbody tr").forEach((tr) => {
    tr.addEventListener("click", () => {
      const svc = tr.getAttribute("data-service");
      if (svc) toggleServiceFilter(svc);
    });
  });
}

function toggleServiceFilter(serviceName) {
  state.selectedService = state.selectedService === serviceName ? null : serviceName;
  renderAll();
}

function renderVisualizations() {
  const snap = state.snapshot;
  if (!snap) return;

  const filteredLogs = state.selectedService
    ? (snap.logs || []).filter((l) => l.service_name === state.selectedService)
    : snap.logs || [];

  renderTimelineChart(
    document.getElementById("overview-timeline-chart"),
    document.getElementById("timeline-window-label"),
    filteredLogs
  );

  renderSeverityBar(
    document.getElementById("severity-bar-track"),
    document.getElementById("severity-counts-row"),
    snap.counts.log_severities,
    snap.counts.total_logs
  );

  const topoCountEl = document.getElementById("topology-count-label");
  if (topoCountEl) {
    topoCountEl.textContent = `${(snap.services || []).length} OBSERVED SERVICES`;
  }

  renderTopology(
    document.getElementById("overview-topology-svg"),
    document.getElementById("overview-topology-strip"),
    {
      services: snap.services || [],
      totalLogs: snap.counts.total_logs || 0,
      selectedService: state.selectedService,
      onSelectService: toggleServiceFilter,
      large: false,
    }
  );

  renderTopology(
    document.getElementById("full-topology-svg"),
    document.getElementById("full-topology-strip"),
    {
      services: snap.services || [],
      totalLogs: snap.counts.total_logs || 0,
      selectedService: state.selectedService,
      onSelectService: toggleServiceFilter,
      large: true,
    }
  );
}

function renderAll() {
  renderSidebarAndTopbar();
  renderDataScope();
  renderKpis();
  renderVisualizations();
  renderIncidentTables();
  renderInvestigationPanes();
  renderLogsTable();
  renderServicesMatrix();
}

function renderDataScope() {
  const scopeLabel = document.getElementById("data-scope-label");
  const scopeSummary = document.getElementById("data-scope-summary");
  const toggle = document.getElementById("toggle-verification-records");
  if (!scopeLabel || !scopeSummary || !toggle) return;

  const { logs, incidents } = state.verificationCounts;
  const countText = `${logs} logs · ${incidents} incidents`;
  scopeLabel.textContent = state.showVerificationRecords ? "All stored records" : "Operational view";
  scopeSummary.textContent = logs || incidents
    ? state.showVerificationRecords
      ? `Showing all API records, including ${countText} from verification traffic.`
      : `${countText} from verification traffic remain stored in SQLite and are held aside.`
    : "No known verification records are being held aside.";
  toggle.textContent = state.showVerificationRecords ? "Hide verification records" : `Include verification records · ${countText}`;
  toggle.setAttribute("aria-pressed", String(state.showVerificationRecords));
  toggle.disabled = logs + incidents === 0;
}

// ============================================================================
// NAVIGATION, POLLING, CLOCK & INGEST MODAL
// ============================================================================
function switchView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll(".nav-item, .mobile-nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-view") === viewName);
  });
  document.querySelectorAll(".view-pane").forEach((pane) => {
    pane.classList.toggle("active", pane.id === `view-${viewName}`);
  });
  document.getElementById("topbar-view-title").textContent = VIEW_TITLES[viewName] || "Console";
}

function updateClockAndUptime() {
  const now = new Date();
  const clockEl = document.getElementById("utc-clock");
  if (clockEl) {
    clockEl.textContent = `${formatUtcTimestamp(now.toISOString())} UTC`;
  }
  const uptimeEl = document.getElementById("process-uptime");
  if (uptimeEl && state.snapshot?.started_at) {
    const startMs = Date.parse(state.snapshot.started_at);
    if (!Number.isNaN(startMs)) {
      uptimeEl.textContent = formatDuration(now.getTime() - startMs);
    }
  }
}

function restartPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.pollMs > 0) {
    state.pollTimer = setInterval(fetchTelemetry, state.pollMs);
  }
}

function updateCurlPreview() {
  const service = document.getElementById("ingest-service").value.trim() || "payments-api";
  const severity = document.getElementById("ingest-severity").value;
  const message = document.getElementById("ingest-message").value.trim() || "Database timeout";
  const payload = JSON.stringify({ service_name: service, severity, message });
  const preview = `curl -X POST ${apiUrl("/logs")} \\\n  -H 'Content-Type: application/json' \\\n  -d '${payload.replaceAll("'", "\\'")}'`;
  document.getElementById("ingest-curl-preview").textContent = preview;
}

function openIngestModal() {
  const modal = document.getElementById("ingest-modal");
  const feedback = document.getElementById("ingest-feedback");
  feedback.classList.add("hidden");
  feedback.classList.remove("error");
  updateCurlPreview();
  modal.classList.remove("hidden");
}

function closeIngestModal() {
  document.getElementById("ingest-modal").classList.add("hidden");
}

function bindEvents() {
  document.querySelectorAll(".nav-item, .mobile-nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.getAttribute("data-view");
      if (view) switchView(view);
    });
  });

  document.getElementById("clear-service-filter").addEventListener("click", () => {
    state.selectedService = null;
    renderAll();
  });

  document.getElementById("poll-interval-select").addEventListener("change", (e) => {
    state.pollMs = Number(e.target.value);
    restartPolling();
  });

  document.getElementById("manual-refresh-btn").addEventListener("click", () => {
    fetchTelemetry();
  });

  document.getElementById("toggle-verification-records").addEventListener("click", toggleVerificationRecords);

  document.getElementById("api-error-retry-btn").addEventListener("click", () => {
    fetchTelemetry();
  });

  // Incident & log filters
  const bindFilter = (id, group, key, renderFn, prop = "value") => {
    const el = document.getElementById(id);
    if (!el) return;
    const evt = el.type === "checkbox" || el.tagName === "SELECT" ? "change" : "input";
    el.addEventListener(evt, () => {
      state.filters[group][key] = el[prop];
      renderFn();
    });
  };

  bindFilter("filter-status-overview", "overview", "status", renderIncidentTables);
  bindFilter("filter-severity-overview", "overview", "severity", renderIncidentTables);
  bindFilter("filter-search-overview", "overview", "search", renderIncidentTables);

  bindFilter("filter-status-full", "full", "status", renderIncidentTables);
  bindFilter("filter-severity-full", "full", "severity", renderIncidentTables);
  bindFilter("filter-search-full", "full", "search", renderIncidentTables);

  bindFilter("logs-anomaly-only", "logs", "anomalyOnly", renderLogsTable, "checked");
  bindFilter("logs-severity-filter", "logs", "severity", renderLogsTable);
  bindFilter("logs-search-input", "logs", "search", renderLogsTable);

  // Modal controls
  document.getElementById("sidebar-ingest-btn").addEventListener("click", openIngestModal);
  document.getElementById("topbar-ingest-btn").addEventListener("click", openIngestModal);
  document.getElementById("close-ingest-modal").addEventListener("click", closeIngestModal);
  document.getElementById("cancel-ingest-btn").addEventListener("click", closeIngestModal);
  document.getElementById("ingest-modal").addEventListener("click", (e) => {
    if (e.target.id === "ingest-modal") closeIngestModal();
  });

  ["ingest-service", "ingest-severity", "ingest-message"].forEach((id) => {
    document.getElementById(id).addEventListener("input", updateCurlPreview);
    document.getElementById(id).addEventListener("change", updateCurlPreview);
  });

  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tpl = PAYLOAD_TEMPLATES[btn.getAttribute("data-preset")];
      if (!tpl) return;
      document.getElementById("ingest-service").value = tpl.service_name;
      document.getElementById("ingest-severity").value = tpl.severity;
      document.getElementById("ingest-message").value = tpl.message;
      document.getElementById("ingest-repeat-count").value = String(tpl.repeat);
      updateCurlPreview();
    });
  });

  document.getElementById("copy-curl-btn").addEventListener("click", async () => {
    const code = document.getElementById("ingest-curl-preview").textContent;
    try {
      await navigator.clipboard.writeText(code);
      document.getElementById("copy-curl-btn").textContent = "COPIED";
      setTimeout(() => {
        document.getElementById("copy-curl-btn").textContent = "COPY CURL";
      }, 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  });

  document.getElementById("ingest-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const service = document.getElementById("ingest-service").value.trim();
    const severity = document.getElementById("ingest-severity").value;
    const message = document.getElementById("ingest-message").value.trim();
    const count = Math.min(5, Math.max(1, Number(document.getElementById("ingest-repeat-count").value) || 1));

    const submitBtn = document.getElementById("submit-ingest-btn");
    const feedback = document.getElementById("ingest-feedback");
    submitBtn.disabled = true;
    feedback.classList.add("hidden");
    feedback.classList.remove("error");

    try {
      let totalAnomalies = 0;
      let totalIncidentsCreated = 0;
      let latestIncidentId = null;

      for (let i = 0; i < count; i += 1) {
        const res = await fetch(apiUrl("/logs"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ service_name: service, severity, message }),
        });
        if (!res.ok) {
          throw new Error(await extractErrorDetail(res, `POST /logs failed (${res.status})`));
        }
        const data = await res.json();
        totalAnomalies += data.anomalies_detected || 0;
        if (data.incidents_created && data.incidents_created.length > 0) {
          totalIncidentsCreated += data.incidents_created.length;
          latestIncidentId = data.incidents_created[data.incidents_created.length - 1].id;
        }
      }

      if (latestIncidentId) {
        state.selectedIncidentId = latestIncidentId;
      }

      feedback.textContent = `Ingested ${count} log${count > 1 ? "s" : ""} for ${service} · ${totalAnomalies} anomal${totalAnomalies === 1 ? "y" : "ies"} detected · ${totalIncidentsCreated} incident${totalIncidentsCreated === 1 ? "" : "s"} created.`;
      feedback.classList.remove("hidden");
      await fetchTelemetry();
    } catch (err) {
      feedback.textContent = err.message || "Failed to ingest log payload.";
      feedback.classList.add("error");
      feedback.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
    }
  });
}

// Boot
bindEvents();
updateClockAndUptime();
setInterval(updateClockAndUptime, 1000);
fetchTelemetry();
restartPolling();
