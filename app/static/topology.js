/**
 * Subtle animated SVG Service Ingestion Topology.
 * Reflects strictly observed services from backend logs & incidents.
 */

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function stateColors(healthState) {
  if (healthState === "critical") {
    return {
      stroke: "#DC6670",
      fill: "rgba(220, 102, 112, 0.08)",
      dot: "#DC6670",
      label: "CRITICAL",
    };
  }
  if (healthState === "degraded") {
    return {
      stroke: "#DFAD57",
      fill: "rgba(223, 173, 87, 0.08)",
      dot: "#DFAD57",
      label: "DEGRADED",
    };
  }
  return {
      stroke: "#42D3A0",
      fill: "rgba(66, 211, 160, 0.06)",
      dot: "#42D3A0",
    label: "NOMINAL",
  };
}

const renderedTopologyKeys = new WeakMap();

function flowDetails(service) {
  const timestamp = Date.parse(service.last_seen || "");
  const ageMs = Number.isFinite(timestamp) ? Math.max(0, Date.now() - timestamp) : Infinity;
  if (ageMs > 60_000) return { className: "topo-flow-idle", duration: "4.8s" };
  const duration = 1.8 + (Math.min(ageMs, 60_000) / 60_000) * 2.2;
  return { className: "topo-flow-live", duration: `${duration.toFixed(1)}s` };
}

export function renderTopology(
  container,
  stripEl,
  { services, totalLogs, selectedService, onSelectService, large = false }
) {
  if (!container) return;

  const liveServices = services
    .filter((service) => Date.now() - Date.parse(service.last_seen || "") <= 60_000)
    .map((service) => service.service_name);
  const renderKey = JSON.stringify({ services, totalLogs, selectedService, large, liveServices });
  if (renderedTopologyKeys.get(container) === renderKey) return;
  renderedTopologyKeys.set(container, renderKey);

  const width = large ? 960 : 520;
  const height = large ? 300 : 162;
  const busX = large ? 58 : 20;
  const busW = large ? 176 : 124;
  const busH = large ? 66 : 54;
  const busY = (height - busH) / 2;
  const busRight = busX + busW;
  const busMidY = busY + busH / 2;

  const visibleServices = services.slice(0, large ? 10 : 5);
  const hasMore = services.length > visibleServices.length;

  // Empty standby topology (no invented services)
  if (visibleServices.length === 0) {
    const slots = [0, 1, 2];
    const slotW = large ? 220 : 172;
    const slotH = large ? 42 : 30;
    const slotX = width - slotW - (large ? 64 : 20);
    const totalSpan = slots.length * slotH + (slots.length - 1) * (large ? 22 : 12);
    const startY = (height - totalSpan) / 2;

    const traces = slots
      .map((i) => {
        const sy = startY + i * (slotH + (large ? 22 : 12)) + slotH / 2;
        const midX = busRight + (slotX - busRight) * 0.45;
        return `
          <path d="M ${busRight} ${busMidY} L ${midX} ${busMidY} L ${midX} ${sy} L ${slotX} ${sy}"
                fill="none" stroke="#1E2530" stroke-width="1" stroke-dasharray="3 4" />
          <rect x="${slotX}" y="${sy - slotH / 2}" width="${slotW}" height="${slotH}" rx="2"
                fill="#0B0E12" stroke="#1C222D" stroke-width="1" stroke-dasharray="3 3" />
          <text x="${slotX + 10}" y="${sy + 3}" fill="#465060" font-family="ui-monospace, monospace" font-size="9">
            SLOT-0${i + 1} // AWAITING TELEMETRY
          </text>
        `;
      })
      .join("");

    container.innerHTML = `
      <svg width="100%" height="100%" viewBox="0 0 ${width} ${height}" role="img" aria-label="Standby ingestion topology">
        ${traces}
        <rect x="${busX}" y="${busY}" width="${busW}" height="${busH}" rx="2" fill="#11151B" stroke="#283140" stroke-width="1" />
        <circle cx="${busX + 12}" cy="${busY + 16}" r="3" fill="#42D3A0" />
        <text x="${busX + 21}" y="${busY + 19}" fill="#E4E9F0" font-family="ui-monospace, monospace" font-size="10" font-weight="600">INGEST BUS</text>
        <text x="${busX + 12}" y="${busY + 34}" fill="#566171" font-family="ui-monospace, monospace" font-size="9">POST /logs · STANDBY</text>
        ${large ? `<text x="${busX + 12}" y="${busY + 49}" fill="#566171" font-family="ui-monospace, monospace" font-size="9">0 SERVICES REGISTERED</text>` : ""}
      </svg>
    `;
    if (stripEl) {
      stripEl.textContent = "Topology idle — nodes appear automatically as services emit logs to POST /logs.";
    }
    return;
  }

  // Two-column layout for large view if >5 services, single column otherwise
  const useTwoCols = large && visibleServices.length > 5;
  const col1Count = useTwoCols ? Math.ceil(visibleServices.length / 2) : visibleServices.length;

  const nodeW = large ? 228 : 194;
  const nodeH = visibleServices.length >= 4 && !large ? 26 : large ? 42 : 34;
  const gapY = visibleServices.length >= 4 && !large ? 5 : large ? 12 : 9;

  const nodesMeta = visibleServices.map((svc, idx) => {
    const colIdx = useTwoCols && idx >= col1Count ? 1 : 0;
    const rowIdx = colIdx === 1 ? idx - col1Count : idx;
    const rowsInCol = colIdx === 1 ? visibleServices.length - col1Count : col1Count;
    const colSpan = rowsInCol * nodeH + Math.max(0, rowsInCol - 1) * gapY;
    const startY = (height - colSpan) / 2;

    const x = useTwoCols
      ? colIdx === 0
        ? busRight + 115
        : width - nodeW - 24
      : width - nodeW - (large ? 48 : 16);
    const y = startY + rowIdx * (nodeH + gapY);
    return { svc, x, y, w: nodeW, h: nodeH, colIdx };
  });

  const pathsSvg = nodesMeta
    .map(({ svc, x, y, h, colIdx }, idx) => {
      const targetY = y + h / 2;
      const colors = stateColors(svc.health_state);
      const isAlert = svc.health_state !== "nominal";
      const isSelected = selectedService === svc.service_name;
      const flow = flowDetails(svc);
      const strokeColor = isSelected
        ? "#42D3A0"
        : isAlert
          ? colors.stroke
          : flow.className === "topo-flow-live"
            ? "#3B816C"
            : "#2A3444";
      const flowClass = `${flow.className} ${isAlert ? "topo-flow-anomaly" : "topo-flow-line"}`;

      const startX = busRight;
      const endX = x;
      const bendRatio = colIdx === 1 ? 0.28 : 0.42 + (idx % 3) * 0.06;
      const midX = startX + (endX - startX) * bendRatio;
      const d = `M ${startX} ${busMidY} L ${midX} ${busMidY} L ${midX} ${targetY} L ${endX} ${targetY}`;

      return `
        <path d="${d}" fill="none" stroke="#181F2A" stroke-width="1.5" />
        <path d="${d}" fill="none" stroke="${strokeColor}" stroke-width="${isSelected || isAlert ? "1.3" : "1"}"
              stroke-opacity="${isSelected || isAlert ? "0.75" : "0.45"}" class="${flowClass}" style="--flow-duration:${flow.duration}" />
      `;
    })
    .join("");

  const nodesSvg = nodesMeta
    .map(({ svc, x, y, w, h }) => {
      const colors = stateColors(svc.health_state);
      const isSelected = selectedService === svc.service_name;
      const stroke = isSelected ? "#42D3A0" : svc.health_state !== "nominal" ? colors.stroke : "#283140";
      const nameLabel = svc.service_name.length > 18 ? `${svc.service_name.slice(0, 17)}…` : svc.service_name;
      const pulseRing =
        svc.open_incident_count > 0
          ? `<circle cx="${x + 11}" cy="${y + h / 2}" r="5.5" fill="none" stroke="${colors.dot}" stroke-width="1" class="topo-node-pulse" />`
          : "";

      return `
        <g class="topo-node-group" data-service="${escapeHtml(svc.service_name)}" tabindex="0" role="button" aria-label="Filter by ${escapeHtml(svc.service_name)}">
          <rect class="topo-node-box" x="${x}" y="${y}" width="${w}" height="${h}" rx="2"
                fill="${isSelected ? "rgba(66, 211, 160, 0.08)" : "#11151B"}" stroke="${stroke}" stroke-width="1" />
          ${pulseRing}
          <circle cx="${x + 11}" cy="${y + h / 2}" r="3" fill="${colors.dot}" />
          <text x="${x + 21}" y="${y + h / 2 + 3.5}" fill="#E4E9F0" font-family="ui-monospace, monospace" font-size="10" font-weight="600">
            ${escapeHtml(nameLabel)}
          </text>
          <text x="${x + w - 8}" y="${y + h / 2 + 3.5}" fill="${svc.open_incident_count > 0 ? colors.dot : "#8B96A6"}" font-family="ui-monospace, monospace" font-size="9" text-anchor="end">
            ${svc.log_count}L · ${svc.open_incident_count}I
          </text>
        </g>
      `;
    })
    .join("");

  const overflowNote = hasMore
    ? `<text x="${width - 16}" y="${height - 6}" fill="#566171" font-family="ui-monospace, monospace" font-size="9" text-anchor="end">+${services.length - visibleServices.length} MORE SERVICES IN MATRIX</text>`
    : "";

  container.innerHTML = `
    <svg width="100%" height="100%" viewBox="0 0 ${width} ${height}" role="img" aria-label="Service ingestion topology">
      ${pathsSvg}
      <rect x="${busX}" y="${busY}" width="${busW}" height="${busH}" rx="2" fill="#11151B" stroke="#283140" stroke-width="1" />
      <circle cx="${busX + 12}" cy="${busY + 17}" r="3" fill="#42D3A0" class="live-dot-mint" />
      <text x="${busX + 21}" y="${busY + 20}" fill="#E4E9F0" font-family="ui-monospace, monospace" font-size="10" font-weight="600">INGEST BUS</text>
      <text x="${busX + 12}" y="${busY + 35}" fill="#8B96A6" font-family="ui-monospace, monospace" font-size="9">POST /logs (${totalLogs})</text>
      ${large ? `<text x="${busX + 12}" y="${busY + 50}" fill="#566171" font-family="ui-monospace, monospace" font-size="9">${services.length} ACTIVE SERVICES</text>` : ""}
      ${nodesSvg}
      ${overflowNote}
    </svg>
  `;

  // Wire node click & keyboard selection
  container.querySelectorAll(".topo-node-group").forEach((nodeEl) => {
    const svcName = nodeEl.getAttribute("data-service");
    const activate = () => {
      if (onSelectService && svcName) onSelectService(svcName);
    };
    nodeEl.addEventListener("click", activate);
    nodeEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  });

  if (stripEl) {
    if (selectedService) {
      const match = services.find((s) => s.service_name === selectedService);
      if (match) {
        stripEl.innerHTML = `
          <span>FILTERED: <strong style="color:var(--text-primary)">${escapeHtml(match.service_name)}</strong> · ${match.log_count} logs · ${match.error_count} errors · ${match.critical_count} critical · ${match.open_incident_count} active incidents</span>
          <span style="color:var(--mint)">CLICK NODE TO CLEAR</span>
        `;
        return;
      }
    }
    const criticalCount = services.filter((s) => s.health_state === "critical").length;
    const degradedCount = services.filter((s) => s.health_state === "degraded").length;
    stripEl.textContent = `${services.length} observed services · ${criticalCount} critical · ${degradedCount} degraded — click a node to filter`;
  }
}
