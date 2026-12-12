/**
 * Backend-driven SVG telemetry histogram and severity distribution bar.
 * Never fabricates or extrapolates synthetic metrics.
 */

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatUtcShort(ms) {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function renderTimelineChart(container, windowLabelEl, logs) {
  if (!container) return;

  if (!logs || logs.length === 0) {
    if (windowLabelEl) windowLabelEl.textContent = "0 EVENTS · STANDBY";
    container.innerHTML = `
      <svg width="100%" height="100%" viewBox="0 0 600 156" preserveAspectRatio="none" role="img" aria-label="Empty telemetry timeline">
        <line x1="34" y1="24" x2="586" y2="24" stroke="#161B23" stroke-width="1" />
        <line x1="34" y1="60" x2="586" y2="60" stroke="#161B23" stroke-width="1" />
        <line x1="34" y1="96" x2="586" y2="96" stroke="#161B23" stroke-width="1" />
        <line x1="34" y1="132" x2="586" y2="132" stroke="#283140" stroke-width="1" stroke-dasharray="3 3" />
        <text x="26" y="135" fill="#566171" font-family="ui-monospace, monospace" font-size="9" text-anchor="end">0</text>
        <text x="310" y="78" fill="#566171" font-family="ui-monospace, monospace" font-size="10" letter-spacing="1.2" text-anchor="middle">
          NO LOG TELEMETRY IN THIS DATA SCOPE
        </text>
        <text x="310" y="95" fill="#3E4756" font-family="ui-monospace, monospace" font-size="9" text-anchor="middle">
          INGEST A LOG OR WIDEN THE DATA SCOPE
        </text>
      </svg>
    `;
    return;
  }

  const timestamps = logs.map((l) => Date.parse(l.timestamp)).filter((t) => !Number.isNaN(t));
  const maxTs = Math.max(...timestamps);
  let minTs = Math.min(...timestamps);
  if (maxTs === minTs) {
    minTs = maxTs - 60_000;
  }

  const bucketCount = 18;
  const span = maxTs - minTs;
  const bucketWidthMs = span / bucketCount;

  const buckets = Array.from({ length: bucketCount }, (_, i) => ({
    index: i,
    startMs: minTs + i * bucketWidthMs,
    endMs: minTs + (i + 1) * bucketWidthMs,
    normal: 0,
    errWarn: 0,
    anomaly: 0,
    total: 0,
  }));

  for (const log of logs) {
    const t = Date.parse(log.timestamp);
    if (Number.isNaN(t)) continue;
    let idx = Math.floor((t - minTs) / bucketWidthMs);
    if (idx >= bucketCount) idx = bucketCount - 1;
    if (idx < 0) idx = 0;
    const b = buckets[idx];
    b.total += 1;
    if (log.status === "anomaly") {
      b.anomaly += 1;
    } else if (log.severity === "WARNING" || log.severity === "ERROR" || log.severity === "CRITICAL") {
      b.errWarn += 1;
    } else {
      b.normal += 1;
    }
  }

  const rawMax = Math.max(2, ...buckets.map((b) => b.total));
  const maxBucketTotal = rawMax % 2 === 1 ? rawMax + 1 : rawMax;
  if (windowLabelEl) {
    windowLabelEl.textContent = `${formatUtcShort(minTs)} – ${formatUtcShort(maxTs)} UTC`;
  }

  const svgW = 600;
  const svgH = 156;
  const padLeft = 34;
  const padRight = 14;
  const padTop = 16;
  const padBottom = 24;
  const plotW = svgW - padLeft - padRight;
  const plotH = svgH - padTop - padBottom;
  const colStep = plotW / bucketCount;
  const barW = Math.max(6, Math.floor(colStep * 0.64));

  const yMid = maxBucketTotal / 2;
  const gridLines = [
    { val: maxBucketTotal, y: padTop },
    { val: yMid, y: padTop + plotH / 2 },
    { val: 0, y: padTop + plotH },
  ];

  const gridSvg = gridLines
    .map(
      (g) => `
      <line x1="${padLeft}" y1="${g.y}" x2="${svgW - padRight}" y2="${g.y}" stroke="${g.val === 0 ? "#283140" : "#161B23"}" stroke-width="1" />
      <text x="${padLeft - 6}" y="${g.y + 3}" fill="#566171" font-family="ui-monospace, monospace" font-size="9" text-anchor="end">${g.val}</text>
    `
    )
    .join("");

  const barsSvg = buckets
    .map((b, i) => {
      const x = padLeft + i * colStep + (colStep - barW) / 2;
      const baseY = padTop + plotH;
      const hNormal = (b.normal / maxBucketTotal) * plotH;
      const hErr = (b.errWarn / maxBucketTotal) * plotH;
      const hAnomaly = (b.anomaly / maxBucketTotal) * plotH;

      let curY = baseY;
      let segs = "";
      if (b.normal > 0) {
        curY -= hNormal;
        segs += `<rect x="${x}" y="${curY.toFixed(1)}" width="${barW}" height="${Math.max(1.5, hNormal).toFixed(1)}" fill="#38465A" />`;
      }
      if (b.errWarn > 0) {
        curY -= hErr;
        segs += `<rect x="${x}" y="${curY.toFixed(1)}" width="${barW}" height="${Math.max(1.5, hErr).toFixed(1)}" fill="#DFAD57" />`;
      }
      if (b.anomaly > 0) {
        curY -= hAnomaly;
        segs += `<rect x="${x}" y="${curY.toFixed(1)}" width="${barW}" height="${Math.max(2, hAnomaly).toFixed(1)}" fill="#DC6670" />`;
      }

      return `
        <g class="chart-bucket-hit" data-bucket="${i}">
          <rect x="${padLeft + i * colStep}" y="${padTop}" width="${colStep}" height="${plotH}" fill="transparent" />
          ${segs}
        </g>
      `;
    })
    .join("");

  const xLabels = `
    <text x="${padLeft}" y="${svgH - 7}" fill="#566171" font-family="ui-monospace, monospace" font-size="9">${formatUtcShort(minTs)}</text>
    <text x="${padLeft + plotW / 2}" y="${svgH - 7}" fill="#566171" font-family="ui-monospace, monospace" font-size="9" text-anchor="middle">${formatUtcShort(minTs + span / 2)}</text>
    <text x="${svgW - padRight}" y="${svgH - 7}" fill="#566171" font-family="ui-monospace, monospace" font-size="9" text-anchor="end">${formatUtcShort(maxTs)}</text>
  `;

  container.innerHTML = `
    <svg width="100%" height="100%" viewBox="0 0 ${svgW} ${svgH}" preserveAspectRatio="none" role="img" aria-label="Log volume and anomaly histogram">
      ${gridSvg}
      ${barsSvg}
      ${xLabels}
    </svg>
    <div class="chart-tooltip hidden" id="timeline-tooltip"></div>
  `;

  const tooltip = container.querySelector("#timeline-tooltip");
  const hits = container.querySelectorAll(".chart-bucket-hit");
  hits.forEach((el) => {
    el.addEventListener("mouseenter", (evt) => {
      const idx = Number(el.getAttribute("data-bucket"));
      const b = buckets[idx];
      if (!b || !tooltip) return;
      tooltip.innerHTML = `${escapeHtml(formatUtcShort(b.startMs))}–${escapeHtml(formatUtcShort(b.endMs))} · total:${b.total} · err/warn:${b.errWarn} · anomaly:${b.anomaly}`;
      tooltip.classList.remove("hidden");
      const rect = container.getBoundingClientRect();
      const left = Math.min(rect.width - 210, Math.max(8, evt.clientX - rect.left + 8));
      tooltip.style.left = `${left}px`;
      tooltip.style.top = "8px";
    });
    el.addEventListener("mouseleave", () => {
      if (tooltip) tooltip.classList.add("hidden");
    });
  });
}

export function renderSeverityBar(trackEl, countsRowEl, logSeverities, totalLogs) {
  if (!trackEl || !countsRowEl) return;

  const crit = logSeverities?.CRITICAL || 0;
  const err = logSeverities?.ERROR || 0;
  const warn = logSeverities?.WARNING || 0;
  const info = logSeverities?.INFO || 0;
  const dbg = logSeverities?.DEBUG || 0;

  countsRowEl.innerHTML = `
    <span style="color: ${crit > 0 ? "var(--red)" : "inherit"}">CRIT: ${crit}</span>
    <span style="color: ${err > 0 ? "var(--amber)" : "inherit"}">ERR: ${err}</span>
    <span>WARN: ${warn}</span>
    <span>INFO: ${info}</span>
    <span>DBG: ${dbg}</span>
  `;

  if (!totalLogs) {
    trackEl.innerHTML = "";
    return;
  }

  const segments = [
    { cls: "sev-seg-critical", count: crit },
    { cls: "sev-seg-error", count: err },
    { cls: "sev-seg-warning", count: warn },
    { cls: "sev-seg-info", count: info },
    { cls: "sev-seg-debug", count: dbg },
  ];

  trackEl.innerHTML = segments
    .filter((s) => s.count > 0)
    .map((s) => `<div class="sev-seg ${s.cls}" style="width: ${((s.count / totalLogs) * 100).toFixed(2)}%"></div>`)
    .join("");
}
