import { api, ApiError, getActiveActor, setActiveActor } from "./api.js";

const state = {
  meta: null,
  route: { view: "dashboard", id: null, tab: "overview" },
  patientsFilter: { q: "", status: "All", department: "All" },
  labsFilter: { status: "Pending", priority: "All" },
  auditFilter: { actor: "All", q: "" },
  currentDetail: null,
  searchTimer: null,
  patientsSearchTimer: null,
};

const els = {
  main: document.getElementById("main-content"),
  sidebar: document.getElementById("sidebar"),
  sidebarBackdrop: document.getElementById("sidebar-backdrop"),
  mobileMenuBtn: document.getElementById("mobile-menu-btn"),
  actorSelect: document.getElementById("actor-select"),
  actorRole: document.getElementById("actor-role"),
  globalSearch: document.getElementById("global-search-input"),
  searchPop: document.getElementById("search-results-pop"),
  newPatientBtn: document.getElementById("btn-new-patient"),
  navPatientCount: document.getElementById("nav-patient-count"),
  navLabCount: document.getElementById("nav-lab-count"),
  modal: document.getElementById("modal-dialog"),
  modalTitle: document.getElementById("modal-title"),
  modalBody: document.getElementById("modal-body"),
  modalCloseBtn: document.getElementById("modal-close-btn"),
  toasts: document.getElementById("toast-region"),
};

// ---------- Utilities ----------

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtDate(iso) {
  if (!iso) return "—";
  const parts = iso.split("-");
  if (parts.length === 3) {
    const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }
  return fmtDateTime(iso);
}

function fmtRelative(iso) {
  if (!iso) return "";
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.round(diffMs / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return `${days}d ago`;
}

function toast(message, kind = "info") {
  const node = document.createElement("div");
  node.className = `toast ${kind === "error" ? "toast-error" : kind === "ok" ? "toast-ok" : ""}`;
  node.textContent = message;
  els.toasts.appendChild(node);
  setTimeout(() => {
    node.remove();
  }, 3800);
}

function statusBadge(status) {
  const map = {
    Admitted: "badge-brand",
    Observation: "badge-warn",
    Outpatient: "badge-info",
    Discharged: "badge-neutral",
    Active: "badge-ok",
    Hold: "badge-warn",
    Completed: "badge-info",
    Discontinued: "badge-neutral",
    Ordered: "badge-info",
    "In Progress": "badge-warn",
    Resulted: "badge-ok",
    Cancelled: "badge-neutral",
    STAT: "badge-crit",
    Urgent: "badge-warn",
    Routine: "badge-neutral",
    Normal: "badge-ok",
    High: "badge-warn",
    Low: "badge-warn",
    Critical: "badge-crit",
  };
  return `<span class="badge ${map[status] || "badge-neutral"}">${esc(status)}</span>`;
}

function ewsBadge(ews) {
  if (!ews || ews.level === "No Data") return `<span class="badge badge-neutral">No vitals</span>`;
  const cls = ews.level === "Critical" ? "badge-crit" : ews.level === "Watch" ? "badge-warn" : "badge-ok";
  return `<span class="badge ${cls}" title="${esc((ews.reasons || []).join(", ") || "All parameters normal")}">EWS ${esc(ews.score)} · ${esc(ews.level)}</span>`;
}

function allergySummary(allergies) {
  if (!allergies || allergies.length === 0) {
    return `<span class="badge badge-ok">NKDA</span>`;
  }
  return allergies
    .map((a) => {
      const cls = a.severity === "Severe" ? "badge-crit" : a.severity === "Moderate" ? "badge-warn" : "badge-info";
      const prefix = a.severity === "Severe" ? "⚠ " : "";
      return `<span class="badge ${cls}">${prefix}${esc(a.substance)} (${esc(a.severity)})</span>`;
    })
    .join(" ");
}

function serializeAllergiesText(allergies) {
  if (!allergies || !allergies.length) return "";
  return allergies.map((a) => `${a.substance}:${a.severity}`).join(", ");
}

function parseAllergiesText(text) {
  return String(text || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sub, sev] = entry.split(":").map((x) => x.trim());
      const norm = ["Mild", "Moderate", "Severe"].find((x) => x.toLowerCase() === (sev || "").toLowerCase()) || "Moderate";
      return { substance: sub, severity: norm };
    })
    .filter((a) => a.substance);
}

function formatLatestVitalsLine(v) {
  if (!v) return "—";
  const parts = [];
  if (v.hr_bpm != null) parts.push(`HR ${v.hr_bpm}`);
  if (v.bp_sys != null && v.bp_dia != null) parts.push(`BP ${v.bp_sys}/${v.bp_dia}`);
  if (v.spo2_pct != null) parts.push(`SpO2 ${v.spo2_pct}%`);
  return parts.join(" · ") || "—";
}

function isVitalAbnormal(metric, val) {
  if (val == null) return false;
  switch (metric) {
    case "temp_c":
      return val <= 36.0 || val >= 38.1;
    case "hr_bpm":
      return val <= 50 || val >= 100;
    case "bp_sys":
      return val <= 100 || val >= 160;
    case "resp_rate":
      return val <= 11 || val >= 21;
    case "spo2_pct":
      return val <= 93;
    case "pain_score":
      return val >= 7;
    default:
      return false;
  }
}

// ---------- Routing ----------

function parseHash() {
  const raw = window.location.hash.replace(/^#/, "") || "/";
  const parts = raw.split("/").filter(Boolean);
  if (parts.length === 0) return { view: "dashboard", id: null, tab: "overview" };
  if (parts[0] === "patients" && parts[1] && /^\d+$/.test(parts[1])) {
    return { view: "chart", id: Number(parts[1]), tab: parts[2] || "overview" };
  }
  if (["patients", "beds", "labs", "audit"].includes(parts[0])) {
    return { view: parts[0], id: null, tab: "overview" };
  }
  return { view: "dashboard", id: null, tab: "overview" };
}

function navigate(hash) {
  if (window.location.hash === hash) {
    handleRoute();
  } else {
    window.location.hash = hash;
  }
  closeMobileSidebar();
}

function updateActiveNav() {
  const current = state.route.view === "chart" ? "patients" : state.route.view;
  document.querySelectorAll(".nav-link").forEach((a) => {
    if (a.dataset.route === current) {
      a.setAttribute("aria-current", "page");
    } else {
      a.removeAttribute("aria-current");
    }
  });
}

async function refreshBadges() {
  try {
    const dash = await api.dashboard();
    const activeCount = dash.counts.admitted + dash.counts.observation;
    els.navPatientCount.textContent = activeCount > 0 ? String(activeCount) : "";
    if (dash.counts.pending_labs > 0) {
      els.navLabCount.textContent = String(dash.counts.pending_labs);
      els.navLabCount.hidden = false;
    } else {
      els.navLabCount.hidden = true;
    }
  } catch {
    // Non-fatal badge update error.
  }
}

let prevViewKey = "";

async function handleRoute() {
  state.route = parseHash();
  const nextViewKey = state.route.view === "chart" ? `chart:${state.route.id}` : state.route.view;
  if (nextViewKey !== prevViewKey) {
    window.scrollTo(0, 0);
    prevViewKey = nextViewKey;
  }
  updateActiveNav();
  hideSearchPop();

  try {
    switch (state.route.view) {
      case "dashboard":
        document.title = "Overview · Wardline EHR";
        await renderDashboard();
        break;
      case "patients":
        document.title = "Patients · Wardline EHR";
        await renderPatients();
        break;
      case "beds":
        document.title = "Bed Board · Wardline EHR";
        await renderBeds();
        break;
      case "labs":
        document.title = "Lab Queue · Wardline EHR";
        await renderLabsQueue();
        break;
      case "audit":
        document.title = "Audit Log · Wardline EHR";
        await renderAudit();
        break;
      case "chart":
        await renderPatientChart(state.route.id, state.route.tab);
        break;
    }
  } catch (err) {
    els.main.innerHTML = `
      <div class="card">
        <div class="empty-state">
          <h1 class="page-title" style="font-size:18px;margin-bottom:8px;">Unable to load view</h1>
          <p>${esc(err.message || "Unexpected error")}</p>
          <button type="button" class="btn btn-primary" id="retry-view-btn">Retry</button>
        </div>
      </div>
    `;
    document.getElementById("retry-view-btn")?.addEventListener("click", handleRoute);
  }
}

// ---------- Mobile Sidebar ----------

function openMobileSidebar() {
  els.sidebar.classList.add("open");
  els.sidebarBackdrop.hidden = false;
  els.mobileMenuBtn.setAttribute("aria-expanded", "true");
}

function closeMobileSidebar() {
  els.sidebar.classList.remove("open");
  els.sidebarBackdrop.hidden = true;
  els.mobileMenuBtn.setAttribute("aria-expanded", "false");
}

// ---------- Modal Helpers ----------

function openModal(title, html, { wide = false } = {}) {
  els.modalTitle.textContent = title;
  els.modalBody.innerHTML = html;
  els.modal.style.width = wide ? "min(720px, calc(100vw - 28px))" : "";
  if (!els.modal.open) els.modal.showModal();
  const firstInput = els.modalBody.querySelector("input:not([type=hidden]), select, textarea");
  if (firstInput) setTimeout(() => firstInput.focus(), 10);
}

function closeModal() {
  if (els.modal.open) els.modal.close();
  els.modalBody.innerHTML = "";
}

function setFormError(form, message) {
  let box = form.querySelector(".form-error");
  if (!message) {
    box?.remove();
    return;
  }
  if (!box) {
    box = document.createElement("div");
    box.className = "form-error";
    box.setAttribute("role", "alert");
    const footer = form.querySelector(".modal-footer");
    form.insertBefore(box, footer);
  }
  box.textContent = message;
}

// ---------- Views ----------

async function renderDashboard() {
  const dash = await api.dashboard();
  const c = dash.counts;
  const activeCount = c.admitted + c.observation;
  els.navPatientCount.textContent = activeCount > 0 ? String(activeCount) : "";
  els.navLabCount.textContent = c.pending_labs > 0 ? String(c.pending_labs) : "";
  els.navLabCount.hidden = c.pending_labs === 0;

  const occPct = c.beds_total ? Math.round((c.beds_occupied / c.beds_total) * 100) : 0;

  const alertsHtml = dash.alerts.length
    ? `
      <section class="alerts-panel" aria-label="Clinical alerts">
        <div class="alerts-panel-head">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span>Active Clinical Alerts (${dash.alerts.length})</span>
        </div>
        <div class="alert-list">
          ${dash.alerts
            .map(
              (a) => `
              <div class="alert-row">
                <div class="alert-row-main">
                  <span class="badge ${a.severity === "Critical" ? "badge-crit" : "badge-warn"}">${esc(a.severity)}</span>
                  <strong>${esc(a.patient_name)}</strong>
                  <span class="mono" style="color:var(--ink-muted)">${esc(a.room_bed || a.mrn)}</span>
                  <span>${esc(a.message)}</span>
                </div>
                <a href="#/patients/${a.patient_id}" class="btn btn-sm">Open Chart</a>
              </div>
            `
            )
            .join("")}
        </div>
      </section>
    `
    : "";

  const censusRows = dash.patients
    .map(
      (p) => `
      <tr class="row-clickable" data-open-patient="${p.id}">
        <td>
          <div class="cell-primary"><a href="#/patients/${p.id}">${esc(p.full_name)}</a></div>
          <div class="cell-sub mono">${esc(p.mrn)} · ${esc(p.age ?? "—")}${esc(p.sex?.[0] || "")}</div>
        </td>
        <td>
          <div>${statusBadge(p.status)}</div>
          <div class="cell-sub">${esc(p.room_bed ? `Bed ${p.room_bed}` : "Unassigned")} · ${esc(p.department)}</div>
        </td>
        <td>${allergySummary(p.allergies)}</td>
        <td class="tabular">
          <div>${ewsBadge(p.ews)}</div>
          <div class="cell-sub">${esc(formatLatestVitalsLine(p.latest_vitals))}</div>
        </td>
        <td style="text-align:right">
          <button type="button" class="btn btn-sm" data-quick-vitals="${p.id}">+ Vitals</button>
        </td>
      </tr>
    `
    )
    .join("");

  const deptHtml = dash.departments
    .map((d) => {
      const pct = d.capacity ? Math.round((d.occupied / d.capacity) * 100) : 0;
      return `
        <div class="dept-bar-item">
          <div class="dept-bar-head">
            <span style="font-weight:600">${esc(d.department)}</span>
            <span class="tabular" style="color:var(--ink-muted)">${d.occupied}/${d.capacity} beds (${pct}%)</span>
          </div>
          <div class="progress-track" role="progressbar" aria-valuenow="${d.occupied}" aria-valuemin="0" aria-valuemax="${d.capacity}" aria-label="${esc(d.department)} occupancy">
            <div class="progress-fill ${pct >= 75 ? "high" : ""}" style="width:${pct}%"></div>
          </div>
        </div>
      `;
    })
    .join("");

  const priorityLabsHtml = dash.priority_labs.length
    ? `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Test</th>
              <th>Priority</th>
              <th style="text-align:right">Action</th>
            </tr>
          </thead>
          <tbody>
            ${dash.priority_labs
              .map(
                (l) => `
              <tr>
                <td>
                  <div class="cell-primary">${esc(l.test_name)}</div>
                  <div class="cell-sub"><a href="#/patients/${l.patient_id}/labs">${esc(l.patient_name)}</a>${l.room_bed ? ` · ${esc(l.room_bed)}` : ""}</div>
                </td>
                <td>${statusBadge(l.priority)}</td>
                <td style="text-align:right">
                  <button type="button" class="btn btn-sm" data-result-lab='${esc(JSON.stringify(l))}'>Result</button>
                </td>
              </tr>
            `
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `
    : `<div class="empty-state" style="padding:20px">All ordered labs have been resulted.</div>`;

  const auditHtml = dash.recent_audit
    .map(
      (a) => `
      <div class="audit-item">
        <div class="audit-top">
          <strong>${esc(a.actor)}</strong>
          <span class="tabular">${esc(fmtRelative(a.created_at))}</span>
        </div>
        <div class="audit-summary">${esc(a.summary)}</div>
      </div>
    `
    )
    .join("");

  els.main.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Hospital Overview</h1>
        <p class="page-subtitle">Live census, clinical alerts, bed occupancy, and pending diagnostics.</p>
      </div>
      <div class="page-actions">
        <a href="#/beds" class="btn">View Bed Board</a>
        <a href="/api/patients/export.csv" class="btn" download>Export CSV</a>
      </div>
    </div>

    <section class="kpi-grid" aria-label="Hospital metrics">
      <div class="kpi-card kpi-brand">
        <div class="kpi-label">Active Census</div>
        <div class="kpi-value">${activeCount}</div>
        <div class="kpi-meta">${c.admitted} admitted · ${c.observation} observation</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Bed Occupancy</div>
        <div class="kpi-value">${c.beds_occupied}<span style="font-size:18px;color:var(--ink-muted);font-weight:500">/${c.beds_total}</span></div>
        <div class="kpi-meta">${occPct}% utilized across 5 units</div>
      </div>
      <div class="kpi-card ${c.pending_labs > 0 ? "kpi-warn" : ""}">
        <div class="kpi-label">Pending Labs</div>
        <div class="kpi-value">${c.pending_labs}</div>
        <div class="kpi-meta">${c.outpatient} outpatient · ${c.discharged} discharged</div>
      </div>
      <div class="kpi-card ${dash.alerts.length > 0 ? "kpi-crit" : ""}">
        <div class="kpi-label">Clinical Alerts</div>
        <div class="kpi-value">${dash.alerts.length}</div>
        <div class="kpi-meta">${c.critical_labs} critical lab result${c.critical_labs === 1 ? "" : "s"}</div>
      </div>
    </section>

    ${alertsHtml}

    <div class="stack">
      <section class="card" aria-labelledby="census-heading">
        <div class="card-header">
          <h2 class="card-title" id="census-heading">Inpatient &amp; Observation Census</h2>
          <a href="#/patients" class="btn btn-sm btn-ghost">All patients (${c.total})</a>
        </div>
        ${
          dash.patients.length
            ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Patient</th>
                  <th>Status &amp; Location</th>
                  <th>Allergies</th>
                  <th>Latest Vitals / EWS</th>
                  <th style="text-align:right">Quick</th>
                </tr>
              </thead>
              <tbody>${censusRows}</tbody>
            </table>
          </div>
        `
            : `<div class="empty-state">No active inpatients. Click <strong>New Patient</strong> to admit one.</div>`
        }
      </section>

      <div class="dashboard-grid">
        <section class="card" aria-labelledby="labs-queue-heading">
          <div class="card-header">
            <h2 class="card-title" id="labs-queue-heading">Priority Pending Labs</h2>
            <a href="#/labs" class="btn btn-sm btn-ghost">Lab queue</a>
          </div>
          ${priorityLabsHtml}
        </section>

        <section class="card" aria-labelledby="dept-heading">
          <div class="card-header">
            <h2 class="card-title" id="dept-heading">Occupancy by Unit</h2>
            <a href="#/beds" class="btn btn-sm btn-ghost">Bed board</a>
          </div>
          <div class="card-body">
            <div class="dept-bar-list">${deptHtml}</div>
          </div>
        </section>
      </div>

      <section class="card" aria-labelledby="audit-preview-heading">
        <div class="card-header">
          <h2 class="card-title" id="audit-preview-heading">Recent Activity</h2>
          <a href="#/audit" class="btn btn-sm btn-ghost">Full log</a>
        </div>
        <div class="audit-list">${auditHtml || `<div class="empty-state">No activity yet.</div>`}</div>
      </section>
    </div>
  `;

  els.main.querySelectorAll("[data-open-patient]").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest("a, button")) return;
      navigate(`#/patients/${row.dataset.openPatient}`);
    });
  });
  els.main.querySelectorAll("[data-quick-vitals]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = Number(btn.dataset.quickVitals);
      const patient = dash.patients.find((x) => x.id === pid);
      openVitalsModal(pid, patient?.full_name || "Patient", handleRoute);
    });
  });
  els.main.querySelectorAll("[data-result-lab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const lab = JSON.parse(btn.dataset.resultLab);
      openResultLabModal(lab, handleRoute);
    });
  });
}

async function renderPatients() {
  const f = state.patientsFilter;
  const statuses = ["All", "Admitted", "Observation", "Outpatient", "Discharged"];
  const deptOpts = ["All", ...(state.meta?.departments || [])];

  els.main.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Patients Directory</h1>
        <p class="page-subtitle">Search, filter, register, and open patient charts.</p>
      </div>
      <div class="page-actions">
        <a href="/api/patients/export.csv" class="btn" download>Export CSV</a>
        <button type="button" class="btn btn-primary" id="dir-new-patient">+ Register Patient</button>
      </div>
    </div>

    <section class="card">
      <div class="filter-bar">
        <div class="chip-group" role="group" aria-label="Filter by patient status">
          ${statuses
            .map(
              (s) =>
                `<button type="button" class="filter-chip" data-status-chip="${s}" aria-pressed="${f.status === s}">${s}</button>`
            )
            .join("")}
        </div>
        <select class="filter-control" id="dir-dept-select" aria-label="Filter by department">
          ${deptOpts.map((d) => `<option value="${esc(d)}" ${f.department === d ? "selected" : ""}>${d === "All" ? "All Departments" : esc(d)}</option>`).join("")}
        </select>
        <input
          type="search"
          class="filter-control"
          id="dir-search-input"
          placeholder="Filter list..."
          aria-label="Filter patients list"
          value="${esc(f.q)}"
          style="margin-left:auto;min-width:200px"
        />
      </div>
      <div id="patients-table-slot">
        <div class="loading-state">Loading patients…</div>
      </div>
    </section>
  `;

  document.getElementById("dir-new-patient").addEventListener("click", () => openPatientModal(null, {}, () => loadPatientsTable()));
  document.getElementById("dir-dept-select").addEventListener("change", (e) => {
    state.patientsFilter.department = e.target.value;
    loadPatientsTable();
  });
  document.getElementById("dir-search-input").addEventListener("input", (e) => {
    state.patientsFilter.q = e.target.value;
    clearTimeout(state.patientsSearchTimer);
    state.patientsSearchTimer = setTimeout(loadPatientsTable, 160);
  });
  els.main.querySelectorAll("[data-status-chip]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.patientsFilter.status = btn.dataset.statusChip;
      els.main.querySelectorAll("[data-status-chip]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      loadPatientsTable();
    });
  });

  await loadPatientsTable();
}

async function loadPatientsTable() {
  const slot = document.getElementById("patients-table-slot");
  if (!slot) return;
  const res = await api.listPatients(state.patientsFilter);
  if (res.items.length === 0) {
    slot.innerHTML = `<div class="empty-state">No patients match your current filters.</div>`;
    return;
  }

  slot.innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Patient</th>
            <th>Status</th>
            <th>Unit / Bed</th>
            <th>Allergies</th>
            <th>Vitals / EWS</th>
            <th>Orders</th>
            <th style="text-align:right">Action</th>
          </tr>
        </thead>
        <tbody>
          ${res.items
            .map(
              (p) => `
            <tr class="row-clickable" data-open-patient="${p.id}">
              <td>
                <div class="cell-primary"><a href="#/patients/${p.id}">${esc(p.full_name)}</a></div>
                <div class="cell-sub mono">${esc(p.mrn)} · ${esc(p.age ?? "—")}y ${esc(p.sex)} · ${esc(p.blood_type)}</div>
              </td>
              <td>${statusBadge(p.status)}</td>
              <td>
                <div>${esc(p.department)}</div>
                <div class="cell-sub">${p.room_bed ? `Bed ${esc(p.room_bed)}` : "—"}</div>
              </td>
              <td>${allergySummary(p.allergies)}</td>
              <td class="tabular">
                <div>${ewsBadge(p.ews)}</div>
                <div class="cell-sub">${esc(formatLatestVitalsLine(p.latest_vitals))}</div>
              </td>
              <td class="tabular">
                <div>${p.active_meds_count} active meds</div>
                <div class="cell-sub">${p.pending_labs_count} pending labs</div>
              </td>
              <td style="text-align:right">
                <a href="#/patients/${p.id}" class="btn btn-sm">Chart</a>
              </td>
            </tr>
          `
            )
            .join("")}
        </tbody>
      </table>
    </div>
  `;

  slot.querySelectorAll("[data-open-patient]").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest("a, button")) return;
      navigate(`#/patients/${row.dataset.openPatient}`);
    });
  });
}

async function renderBeds() {
  const { beds } = await api.listBeds();
  const occupied = beds.filter((b) => b.patient).length;
  const byDept = new Map();
  for (const b of beds) {
    if (!byDept.has(b.department)) byDept.set(b.department, []);
    byDept.get(b.department).push(b);
  }

  const sections = [...byDept.entries()]
    .map(([dept, list]) => {
      const occ = list.filter((b) => b.patient).length;
      return `
        <section class="bed-dept-section" aria-labelledby="dept-${esc(dept.replace(/\s+/g, "-"))}">
          <div class="bed-dept-head">
            <h2 class="bed-dept-title" id="dept-${esc(dept.replace(/\s+/g, "-"))}">${esc(dept)}</h2>
            <span class="badge ${occ === list.length ? "badge-warn" : "badge-neutral"} tabular">${occ} / ${list.length} occupied</span>
          </div>
          <div class="bed-grid">
            ${list
              .map((b) => {
                if (!b.patient) {
                  return `
                    <button type="button" class="bed-card vacant" data-admit-bed="${esc(b.room_bed)}" data-admit-dept="${esc(b.department)}">
                      <div class="bed-card-top">
                        <span class="bed-number">Bed ${esc(b.room_bed)}</span>
                        <span class="badge badge-ok">Available</span>
                      </div>
                      <div class="cell-sub">${esc(b.type)}</div>
                      <div style="font-size:13px;font-weight:600;color:var(--brand);margin-top:auto">+ Admit patient here</div>
                    </button>
                  `;
                }
                const p = b.patient;
                const level = p.ews?.level;
                const cls = level === "Critical" ? "occupied-crit" : level === "Watch" ? "occupied-warn" : "occupied";
                return `
                  <button type="button" class="bed-card ${cls}" data-bed-patient="${p.id}">
                    <div class="bed-card-top">
                      <span class="bed-number">Bed ${esc(b.room_bed)}</span>
                      ${ewsBadge(p.ews)}
                    </div>
                    <div>
                      <div class="cell-primary">${esc(p.full_name)}</div>
                      <div class="cell-sub mono">${esc(p.mrn)} · ${esc(p.age ?? "—")}${esc(p.sex?.[0] || "")} · ${esc(p.status)}</div>
                    </div>
                    <div class="cell-sub" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(p.chief_complaint || "No complaint recorded")}</div>
                    <div>${allergySummary(p.allergies)}</div>
                  </button>
                `;
              })
              .join("")}
          </div>
        </section>
      `;
    })
    .join("");

  els.main.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Hospital Bed Board</h1>
        <p class="page-subtitle tabular">${occupied} of ${beds.length} beds occupied (${beds.length - occupied} available). Click an open bed to admit or an occupied bed to open the chart.</p>
      </div>
      <div class="page-actions">
        <button type="button" class="btn btn-primary" id="bed-refresh-btn">Refresh Board</button>
      </div>
    </div>
    ${sections}
  `;

  document.getElementById("bed-refresh-btn").addEventListener("click", renderBeds);
  els.main.querySelectorAll("[data-bed-patient]").forEach((btn) => {
    btn.addEventListener("click", () => navigate(`#/patients/${btn.dataset.bedPatient}`));
  });
  els.main.querySelectorAll("[data-admit-bed]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openPatientModal(null, { room_bed: btn.dataset.admitBed, department: btn.dataset.admitDept, status: "Admitted" }, () => {
        refreshBadges();
        renderBeds();
      });
    });
  });
}

async function renderLabsQueue() {
  const f = state.labsFilter;
  const { items } = await api.listLabs(f);
  const statuses = ["Pending", "Ordered", "In Progress", "Resulted", "All"];
  const priorities = ["All", "STAT", "Urgent", "Routine"];

  els.main.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Lab &amp; Diagnostics Queue</h1>
        <p class="page-subtitle">Track STAT, Urgent, and Routine hospital orders and enter results.</p>
      </div>
    </div>

    <section class="card">
      <div class="filter-bar">
        <div class="chip-group" role="group" aria-label="Filter by lab status">
          ${statuses
            .map(
              (s) =>
                `<button type="button" class="filter-chip" data-lab-status="${s}" aria-pressed="${f.status === s}">${s}</button>`
            )
            .join("")}
        </div>
        <select class="filter-control" id="lab-prio-select" aria-label="Filter by priority">
          ${priorities.map((p) => `<option value="${p}" ${f.priority === p ? "selected" : ""}>${p === "All" ? "All Priorities" : p}</option>`).join("")}
        </select>
      </div>

      ${
        items.length
          ? `
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Test / Category</th>
                <th>Patient</th>
                <th>Priority</th>
                <th>Status</th>
                <th>Result</th>
                <th>Ordered</th>
                <th style="text-align:right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${items
                .map(
                  (l) => `
                <tr>
                  <td>
                    <div class="cell-primary">${esc(l.test_name)}</div>
                    <div class="cell-sub">${esc(l.category)}</div>
                  </td>
                  <td>
                    <div><a href="#/patients/${l.patient_id}/labs">${esc(l.patient_name)}</a></div>
                    <div class="cell-sub mono">${esc(l.room_bed || l.patient_mrn)}</div>
                  </td>
                  <td>${statusBadge(l.priority)}</td>
                  <td>${statusBadge(l.status)}</td>
                  <td>
                    ${
                      l.status === "Resulted"
                        ? `<div class="cell-primary">${esc(l.result_value)} ${l.abnormal_flag ? statusBadge(l.abnormal_flag) : ""}</div>
                           <div class="cell-sub">Ref: ${esc(l.reference_range || "—")}</div>`
                        : `<span class="cell-sub">Ref: ${esc(l.reference_range || "—")}</span>`
                    }
                  </td>
                  <td class="tabular">
                    <div>${esc(fmtRelative(l.ordered_at))}</div>
                    <div class="cell-sub">${esc(l.ordered_by)}</div>
                  </td>
                  <td style="text-align:right">
                    <div class="action-group">
                      ${
                        l.status === "Ordered"
                          ? `<button type="button" class="btn btn-sm" data-start-lab="${l.id}">Start</button>`
                          : ""
                      }
                      ${
                        l.status !== "Cancelled"
                          ? `<button type="button" class="btn btn-sm btn-primary" data-result-lab='${esc(JSON.stringify(l))}'>${l.status === "Resulted" ? "Edit" : "Result"}</button>`
                          : ""
                      }
                    </div>
                  </td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `
          : `<div class="empty-state">No lab orders match this filter.</div>`
      }
    </section>
  `;

  els.main.querySelectorAll("[data-lab-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.labsFilter.status = btn.dataset.labStatus;
      renderLabsQueue();
    });
  });
  document.getElementById("lab-prio-select").addEventListener("change", (e) => {
    state.labsFilter.priority = e.target.value;
    renderLabsQueue();
  });
  els.main.querySelectorAll("[data-start-lab]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api.updateLab(Number(btn.dataset.startLab), { status: "In Progress" });
      toast("Lab marked In Progress.", "ok");
      renderLabsQueue();
    });
  });
  els.main.querySelectorAll("[data-result-lab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openResultLabModal(JSON.parse(btn.dataset.resultLab), () => {
        refreshBadges();
        renderLabsQueue();
      });
    });
  });
}

async function renderAudit() {
  const { items } = await api.listAudit(120);
  const actors = ["All", ...new Set(items.map((i) => i.actor))];

  els.main.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Audit Log</h1>
        <p class="page-subtitle">Read-only accountability stream across admissions, vitals, notes, medications, and labs.</p>
      </div>
    </div>

    <section class="card">
      <div class="filter-bar">
        <select class="filter-control" id="audit-actor-filter" aria-label="Filter by clinician">
          ${actors.map((a) => `<option value="${esc(a)}" ${state.auditFilter.actor === a ? "selected" : ""}>${a === "All" ? "All Clinicians" : esc(a)}</option>`).join("")}
        </select>
        <input type="search" class="filter-control" id="audit-search-filter" placeholder="Search actions..." aria-label="Search audit actions" value="${esc(state.auditFilter.q)}" style="min-width:220px" />
      </div>
      <div id="audit-table-slot"></div>
    </section>
  `;

  const paintAuditTable = () => {
    const slot = document.getElementById("audit-table-slot");
    if (!slot) return;
    const q = state.auditFilter.q.trim().toLowerCase();
    const filtered = items.filter((item) => {
      if (state.auditFilter.actor !== "All" && item.actor !== state.auditFilter.actor) return false;
      if (q && !`${item.summary} ${item.action} ${item.actor} ${item.patient_name || ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
    slot.innerHTML = filtered.length
      ? `
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Clinician</th>
                <th>Action</th>
                <th>Summary</th>
                <th>Patient</th>
              </tr>
            </thead>
            <tbody>
              ${filtered
                .map(
                  (i) => `
                <tr>
                  <td class="tabular" style="white-space:nowrap">${esc(fmtDateTime(i.created_at))}</td>
                  <td style="font-weight:600">${esc(i.actor)}</td>
                  <td><span class="badge badge-neutral mono">${esc(i.action)}</span></td>
                  <td>${esc(i.summary)}</td>
                  <td>${i.patient_id ? `<a href="#/patients/${i.patient_id}">${esc(i.patient_name || i.patient_mrn)}</a>` : "—"}</td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `
      : `<div class="empty-state">No audit events match your filter.</div>`;
  };

  paintAuditTable();
  document.getElementById("audit-actor-filter").addEventListener("change", (e) => {
    state.auditFilter.actor = e.target.value;
    paintAuditTable();
  });
  document.getElementById("audit-search-filter").addEventListener("input", (e) => {
    state.auditFilter.q = e.target.value;
    paintAuditTable();
  });
}

// ---------- Patient Chart ----------

async function renderPatientChart(id, tab = "overview") {
  const validTabs = ["overview", "vitals", "notes", "medications", "labs", "audit"];
  const activeTab = validTabs.includes(tab) ? tab : "overview";
  const detail = await api.getPatient(id);
  state.currentDetail = detail;
  const p = detail.patient;
  document.title = `${p.full_name} (${p.mrn}) · Wardline EHR`;

  const reloadChart = (nextTab = activeTab) => {
    refreshBadges();
    return renderPatientChart(id, nextTab);
  };

  let tabBody = "";
  if (activeTab === "overview") tabBody = renderChartOverviewTab(detail);
  else if (activeTab === "vitals") tabBody = renderChartVitalsTab(detail);
  else if (activeTab === "notes") tabBody = renderChartNotesTab(detail);
  else if (activeTab === "medications") tabBody = renderChartMedsTab(detail);
  else if (activeTab === "labs") tabBody = renderChartLabsTab(detail);
  else if (activeTab === "audit") tabBody = renderChartAuditTab(detail);

  const tabDefs = [
    { key: "overview", label: "Overview" },
    { key: "vitals", label: "Vitals", count: detail.vitals.length },
    { key: "notes", label: "SOAP Notes", count: detail.notes.length },
    { key: "medications", label: "Medications", count: detail.medications.filter((m) => m.status === "Active").length },
    { key: "labs", label: "Labs", count: detail.labs.filter((l) => l.status !== "Cancelled").length },
    { key: "audit", label: "Audit", count: detail.audit.length },
  ];

  els.main.innerHTML = `
    <a href="#/patients" class="breadcrumb">← Back to Patients</a>

    <section class="patient-banner" aria-label="Patient banner">
      <div class="patient-banner-top">
        <div class="patient-identity">
          <h1>
            <span>${esc(p.full_name)}</span>
            ${statusBadge(p.status)}
            ${ewsBadge(p.ews)}
          </h1>
          <div class="patient-meta-line tabular">
            <span class="mono"><strong>MRN:</strong> ${esc(p.mrn)}</span>
            <span><strong>Age/Sex:</strong> ${esc(p.age ?? "—")}y ${esc(p.sex)}</span>
            <span><strong>DOB:</strong> ${esc(fmtDate(p.dob))}</span>
            <span><strong>Blood:</strong> ${esc(p.blood_type)}</span>
            <span><strong>Unit:</strong> ${esc(p.department)}${p.room_bed ? ` · Bed ${esc(p.room_bed)}` : ""}</span>
            <span><strong>Attending:</strong> ${esc(p.attending || "Unassigned")}</span>
          </div>
        </div>
        <div class="action-group patient-actions">
          <button type="button" class="btn btn-sm" id="chart-edit-btn">Edit</button>
          <button type="button" class="btn btn-sm" id="chart-print-btn">Print</button>
          <a class="btn btn-sm" href="/api/patients/${p.id}/export.json" download>JSON</a>
          ${
            p.status === "Discharged"
              ? `<button type="button" class="btn btn-sm btn-primary" id="chart-readmit-btn">Readmit</button>`
              : `<button type="button" class="btn btn-sm btn-danger" id="chart-discharge-btn">Discharge</button>`
          }
        </div>
      </div>

      <div class="allergy-strip">
        <div class="allergy-chips">
          <span class="allergy-label">Allergies</span>
          ${allergySummary(p.allergies)}
        </div>
        <div class="cell-sub"><strong>Chief Complaint:</strong> ${esc(p.chief_complaint || "None recorded")}</div>
      </div>
    </section>

    <div class="tab-bar" role="tablist" aria-label="Chart sections">
      ${tabDefs
        .map(
          (t) => `
        <button
          type="button"
          class="tab-btn"
          role="tab"
          aria-selected="${t.key === activeTab}"
          data-chart-tab="${t.key}"
        >
          <span>${t.label}</span>
          ${t.count != null ? `<span class="tab-count">${t.count}</span>` : ""}
        </button>
      `
        )
        .join("")}
    </div>

    <div role="tabpanel">${tabBody}</div>
  `;

  // Banner handlers
  document.getElementById("chart-edit-btn").addEventListener("click", () => openPatientModal(p, {}, () => reloadChart(activeTab)));
  document.getElementById("chart-print-btn").addEventListener("click", () => window.print());
  document.getElementById("chart-discharge-btn")?.addEventListener("click", () => openDischargeModal(p, () => reloadChart("overview")));
  document.getElementById("chart-readmit-btn")?.addEventListener("click", () => openReadmitModal(p, () => reloadChart("overview")));

  els.main.querySelectorAll("[data-chart-tab]").forEach((btn) => {
    btn.addEventListener("click", () => navigate(`#/patients/${id}/${btn.dataset.chartTab}`));
  });

  // Tab-specific action bindings
  document.querySelectorAll("[data-action-vitals]").forEach((btn) =>
    btn.addEventListener("click", () => openVitalsModal(id, p.full_name, () => reloadChart(activeTab)))
  );
  document.querySelectorAll("[data-action-note]").forEach((btn) =>
    btn.addEventListener("click", () => openNoteModal(id, p.full_name, () => reloadChart("notes")))
  );
  document.querySelectorAll("[data-action-med]").forEach((btn) =>
    btn.addEventListener("click", () => openMedModal(id, p, () => reloadChart("medications")))
  );
  document.querySelectorAll("[data-action-lab]").forEach((btn) =>
    btn.addEventListener("click", () => openOrderLabModal(id, p.full_name, () => reloadChart("labs")))
  );

  els.main.querySelectorAll("[data-delete-note]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Delete this clinical note? This action will be recorded in the audit log.")) return;
      await api.deleteNote(Number(btn.dataset.deleteNote));
      toast("Clinical note deleted.", "ok");
      reloadChart("notes");
    });
  });

  els.main.querySelectorAll("[data-med-status]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api.updateMed(Number(btn.dataset.medId), { status: btn.dataset.medStatus });
      toast(`Medication marked ${btn.dataset.medStatus}.`, "ok");
      reloadChart("medications");
    });
  });

  els.main.querySelectorAll("[data-start-lab]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api.updateLab(Number(btn.dataset.startLab), { status: "In Progress" });
      toast("Lab marked In Progress.", "ok");
      reloadChart("labs");
    });
  });

  els.main.querySelectorAll("[data-cancel-lab]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Cancel this lab order?")) return;
      await api.updateLab(Number(btn.dataset.cancelLab), { status: "Cancelled" });
      toast("Lab order cancelled.", "ok");
      reloadChart("labs");
    });
  });

  els.main.querySelectorAll("[data-result-lab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openResultLabModal(JSON.parse(btn.dataset.resultLab), () => reloadChart("labs"));
    });
  });

  document.getElementById("chart-delete-btn")?.addEventListener("click", async () => {
    if (!confirm(`Permanently delete chart for ${p.full_name} (${p.mrn}) and all associated records?`)) return;
    await api.deletePatient(p.id);
    toast(`Deleted chart ${p.mrn}.`, "ok");
    refreshBadges();
    navigate("#/patients");
  });
}

function renderChartOverviewTab(detail) {
  const { patient: p, vitals, medications, labs, notes } = detail;
  const v = vitals[0];
  const activeMeds = medications.filter((m) => m.status === "Active");
  const latestNote = notes[0];

  const vitalsGrid = v
    ? `
      <div class="vitals-tile-grid">
        <div class="vital-tile ${isVitalAbnormal("temp_c", v.temp_c) ? "abnormal" : ""}">
          <div class="vital-tile-label">Temp</div>
          <div class="vital-tile-val">${esc(v.temp_c ?? "—")} <span class="vital-tile-unit">°C</span></div>
        </div>
        <div class="vital-tile ${isVitalAbnormal("hr_bpm", v.hr_bpm) ? "abnormal" : ""}">
          <div class="vital-tile-label">Heart Rate</div>
          <div class="vital-tile-val">${esc(v.hr_bpm ?? "—")} <span class="vital-tile-unit">bpm</span></div>
        </div>
        <div class="vital-tile ${isVitalAbnormal("bp_sys", v.bp_sys) ? "abnormal" : ""}">
          <div class="vital-tile-label">Blood Pressure</div>
          <div class="vital-tile-val">${v.bp_sys != null && v.bp_dia != null ? `${esc(v.bp_sys)}/${esc(v.bp_dia)}` : "—"} <span class="vital-tile-unit">mmHg</span></div>
        </div>
        <div class="vital-tile ${isVitalAbnormal("resp_rate", v.resp_rate) ? "abnormal" : ""}">
          <div class="vital-tile-label">Resp Rate</div>
          <div class="vital-tile-val">${esc(v.resp_rate ?? "—")} <span class="vital-tile-unit">/min</span></div>
        </div>
        <div class="vital-tile ${isVitalAbnormal("spo2_pct", v.spo2_pct) ? "abnormal" : ""}">
          <div class="vital-tile-label">SpO2</div>
          <div class="vital-tile-val">${esc(v.spo2_pct ?? "—")} <span class="vital-tile-unit">%</span></div>
        </div>
        <div class="vital-tile ${isVitalAbnormal("pain_score", v.pain_score) ? "abnormal" : ""}">
          <div class="vital-tile-label">Pain</div>
          <div class="vital-tile-val">${esc(v.pain_score ?? "—")} <span class="vital-tile-unit">/10</span></div>
        </div>
      </div>
      <div class="cell-sub" style="margin-top:10px">Recorded ${esc(fmtDateTime(v.recorded_at))} by ${esc(v.recorded_by)}${v.note ? ` · ${esc(v.note)}` : ""}</div>
    `
    : `<div class="empty-state" style="padding:18px">No vitals recorded yet.</div>`;

  return `
    <div class="dashboard-grid">
      <div class="stack">
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Latest Vitals</h2>
            <button type="button" class="btn btn-sm btn-primary" data-action-vitals>+ Record Vitals</button>
          </div>
          <div class="card-body">${vitalsGrid}</div>
        </section>

        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Active Medications (${activeMeds.length})</h2>
            <button type="button" class="btn btn-sm" data-action-med>+ Order Med</button>
          </div>
          ${
            activeMeds.length
              ? `
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>Medication</th><th>Sig</th><th>Instructions</th></tr></thead>
                <tbody>
                  ${activeMeds
                    .map(
                      (m) => `
                    <tr>
                      <td class="cell-primary">${esc(m.name)}</td>
                      <td class="tabular">${esc(m.dose)} · ${esc(m.route)} · ${esc(m.frequency)}</td>
                      <td class="cell-sub">${esc(m.instructions || "—")}</td>
                    </tr>
                  `
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          `
              : `<div class="empty-state" style="padding:18px">No active medication orders.</div>`
          }
        </section>

        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Most Recent Clinical Note</h2>
            <button type="button" class="btn btn-sm" data-action-note>+ Add SOAP Note</button>
          </div>
          <div class="card-body">
            ${
              latestNote
                ? `
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">
                <div><strong>${esc(latestNote.title)}</strong> ${statusBadge(latestNote.note_type)}</div>
                <span class="cell-sub tabular">${esc(fmtDateTime(latestNote.created_at))}</span>
              </div>
              <p style="margin:0;color:var(--ink-secondary);white-space:pre-wrap">${esc(latestNote.assessment || latestNote.subjective || latestNote.plan || latestNote.objective)}</p>
              <div class="cell-sub" style="margin-top:8px">Author: ${esc(latestNote.author)} · <a href="#/patients/${p.id}/notes">View all notes (${notes.length})</a></div>
            `
                : `<div class="empty-state" style="padding:14px">No clinical notes documented yet.</div>`
            }
          </div>
        </section>
      </div>

      <div class="stack">
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Recent Labs (${labs.length})</h2>
            <button type="button" class="btn btn-sm" data-action-lab>+ Order Lab</button>
          </div>
          ${
            labs.length
              ? `
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>Test</th><th>Status / Result</th></tr></thead>
                <tbody>
                  ${labs
                    .slice(0, 5)
                    .map(
                      (l) => `
                    <tr>
                      <td>
                        <div class="cell-primary">${esc(l.test_name)}</div>
                        <div class="cell-sub">${esc(l.priority)} · ${esc(l.category)}</div>
                      </td>
                      <td>
                        ${
                          l.status === "Resulted"
                            ? `<div style="font-weight:600">${esc(l.result_value)}</div><div>${statusBadge(l.abnormal_flag || "Normal")}</div>`
                            : statusBadge(l.status)
                        }
                      </td>
                    </tr>
                  `
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          `
              : `<div class="empty-state" style="padding:18px">No lab orders placed yet.</div>`
          }
        </section>

        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Patient Information</h2>
          </div>
          <div class="card-body">
            <dl class="info-kv">
              <div><dt>Phone</dt><dd class="tabular">${esc(p.phone || "—")}</dd></div>
              <div><dt>Blood Type</dt><dd>${esc(p.blood_type)}</dd></div>
              <div style="grid-column:1/-1"><dt>Emergency Contact</dt><dd>${esc(p.emergency_contact || "—")}</dd></div>
              <div><dt>Admitted</dt><dd class="tabular">${esc(fmtDateTime(p.admitted_at))}</dd></div>
              <div><dt>Discharged</dt><dd class="tabular">${esc(p.discharged_at ? fmtDateTime(p.discharged_at) : "—")}</dd></div>
              ${p.discharge_summary ? `<div style="grid-column:1/-1"><dt>Discharge Summary</dt><dd style="white-space:pre-wrap">${esc(p.discharge_summary)}</dd></div>` : ""}
            </dl>
            <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);display:flex;justify-content:flex-end">
              <button type="button" class="btn btn-sm btn-ghost" id="chart-delete-btn" style="color:var(--crit-text)">Delete Demo Chart</button>
            </div>
          </div>
        </section>
      </div>
    </div>
  `;
}

function buildLineChartSvg(title, seriesList, unit, { yMin, yMax }) {
  const w = 420;
  const h = 118;
  const padL = 34;
  const padR = 14;
  const padT = 12;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const allPts = seriesList.flatMap((s) => s.points).filter((pt) => pt.y != null);
  if (allPts.length === 0) {
    return `<div class="chart-card"><div class="chart-head"><h3 class="chart-title">${esc(title)}</h3></div><div class="empty-state" style="padding:26px">No data recorded</div></div>`;
  }

  const minVal = yMin != null ? yMin : Math.floor(Math.min(...allPts.map((p) => p.y)) - 4);
  const maxVal = yMax != null ? yMax : Math.ceil(Math.max(...allPts.map((p) => p.y)) + 4);
  const range = Math.max(maxVal - minVal, 1);

  const count = Math.max(...seriesList.map((s) => s.points.length));
  const xFor = (i) => (count <= 1 ? padL + plotW / 2 : padL + (i / (count - 1)) * plotW);
  const yFor = (val) => padT + plotH - ((val - minVal) / range) * plotH;

  const gridLines = [0, 0.5, 1]
    .map((t) => {
      const y = padT + plotH * t;
      const val = Math.round(maxVal - range * t);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#e3e9ef" stroke-width="1" />
        <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" font-size="10" fill="#536675" text-anchor="end">${val}</text>
      `;
    })
    .join("");

  const paths = seriesList
    .map((s) => {
      const valid = s.points.map((pt, idx) => ({ ...pt, idx })).filter((pt) => pt.y != null);
      if (!valid.length) return "";
      const d = valid
        .map((pt, i) => `${i === 0 ? "M" : "L"}${xFor(pt.idx).toFixed(1)},${yFor(pt.y).toFixed(1)}`)
        .join(" ");
      const dots = valid
        .map(
          (pt) => `
          <circle cx="${xFor(pt.idx).toFixed(1)}" cy="${yFor(pt.y).toFixed(1)}" r="3.4" fill="#fff" stroke="${s.color}" stroke-width="2">
            <title>${esc(s.label)}: ${esc(pt.y)} ${esc(unit)} (${esc(pt.timeLabel)})</title>
          </circle>
        `
        )
        .join("");
      return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />${dots}`;
    })
    .join("");

  const latestText = seriesList
    .map((s) => {
      const last = [...s.points].reverse().find((pt) => pt.y != null);
      return last ? `${s.short ? `${s.short} ` : ""}${last.y}` : "—";
    })
    .join(" / ");

  const firstLabel = seriesList[0].points[0]?.timeLabel || "";
  const lastLabel = seriesList[0].points[seriesList[0].points.length - 1]?.timeLabel || "";

  return `
    <div class="chart-card">
      <div class="chart-head">
        <h3 class="chart-title">${esc(title)}</h3>
        <span class="tabular" style="font-size:13px;font-weight:700;color:var(--brand)">${esc(latestText)} ${esc(unit)}</span>
      </div>
      <svg viewBox="0 0 ${w} ${h}" class="chart-svg" role="img" aria-label="${esc(title)} trend chart, latest ${esc(latestText)} ${esc(unit)}">
        ${gridLines}
        ${paths}
        <text x="${padL}" y="${h - 4}" font-size="10" fill="#536675">${esc(firstLabel)}</text>
        <text x="${w - padR}" y="${h - 4}" font-size="10" fill="#536675" text-anchor="end">${esc(lastLabel)}</text>
      </svg>
    </div>
  `;
}

function renderChartVitalsTab(detail) {
  const chrono = [...detail.vitals].reverse();
  const toPts = (key) =>
    chrono.map((v) => ({
      y: v[key],
      timeLabel: new Date(v.recorded_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
    }));

  const chartsHtml = chrono.length
    ? `
      <div class="charts-grid">
        ${buildLineChartSvg("Heart Rate", [{ label: "HR", color: "#0b5f6e", points: toPts("hr_bpm") }], "bpm", { yMin: 40, yMax: 140 })}
        ${buildLineChartSvg("Oxygen Saturation (SpO2)", [{ label: "SpO2", color: "#184983", points: toPts("spo2_pct") }], "%", { yMin: 85, yMax: 100 })}
        ${buildLineChartSvg(
          "Blood Pressure",
          [
            { label: "Systolic", short: "SBP", color: "#9d1724", points: toPts("bp_sys") },
            { label: "Diastolic", short: "DBP", color: "#536675", points: toPts("bp_dia") },
          ],
          "mmHg",
          { yMin: 50, yMax: 180 }
        )}
        ${buildLineChartSvg("Temperature", [{ label: "Temp", color: "#834700", points: toPts("temp_c") }], "°C", { yMin: 35, yMax: 40 })}
      </div>
    `
    : "";

  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
      <h2 class="card-title" style="font-size:16px">Vitals Trends &amp; Flowsheet</h2>
      <button type="button" class="btn btn-primary" data-action-vitals>+ Record Vitals</button>
    </div>

    ${chartsHtml}

    <section class="card">
      ${
        detail.vitals.length
          ? `
        <div class="table-wrap">
          <table class="data-table tabular">
            <thead>
              <tr>
                <th>Recorded</th>
                <th>Temp (°C)</th>
                <th>HR (bpm)</th>
                <th>BP (mmHg)</th>
                <th>RR (/min)</th>
                <th>SpO2 (%)</th>
                <th>Pain</th>
                <th>Note / By</th>
              </tr>
            </thead>
            <tbody>
              ${detail.vitals
                .map(
                  (v) => `
                <tr>
                  <td style="white-space:nowrap">${esc(fmtDateTime(v.recorded_at))}</td>
                  <td style="${isVitalAbnormal("temp_c", v.temp_c) ? "color:var(--crit-text);font-weight:700" : ""}">${esc(v.temp_c ?? "—")}</td>
                  <td style="${isVitalAbnormal("hr_bpm", v.hr_bpm) ? "color:var(--crit-text);font-weight:700" : ""}">${esc(v.hr_bpm ?? "—")}</td>
                  <td style="${isVitalAbnormal("bp_sys", v.bp_sys) ? "color:var(--crit-text);font-weight:700" : ""}">${v.bp_sys != null && v.bp_dia != null ? `${esc(v.bp_sys)}/${esc(v.bp_dia)}` : "—"}</td>
                  <td style="${isVitalAbnormal("resp_rate", v.resp_rate) ? "color:var(--crit-text);font-weight:700" : ""}">${esc(v.resp_rate ?? "—")}</td>
                  <td style="${isVitalAbnormal("spo2_pct", v.spo2_pct) ? "color:var(--crit-text);font-weight:700" : ""}">${esc(v.spo2_pct ?? "—")}</td>
                  <td>${v.pain_score != null ? `${esc(v.pain_score)}/10` : "—"}</td>
                  <td>
                    <div>${esc(v.note || "—")}</div>
                    <div class="cell-sub">${esc(v.recorded_by)}</div>
                  </td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `
          : `<div class="empty-state">No vital signs recorded yet. Click <strong>+ Record Vitals</strong> to log the first set.</div>`
      }
    </section>
  `;
}

function renderChartNotesTab(detail) {
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
      <h2 class="card-title" style="font-size:16px">Clinical SOAP Notes (${detail.notes.length})</h2>
      <button type="button" class="btn btn-primary" data-action-note>+ Add SOAP Note</button>
    </div>
    <div class="stack">
      ${
        detail.notes.length
          ? detail.notes
              .map(
                (n) => `
          <article class="note-card">
            <div class="note-head">
              <div>
                <h3 class="note-title">${esc(n.title)}</h3>
                <div class="cell-sub" style="margin-top:4px;display:flex;flex-wrap:wrap;align-items:center;gap:8px">
                  ${statusBadge(n.note_type)}
                  <span>${esc(n.author)}</span>
                  <span class="tabular">${esc(fmtDateTime(n.created_at))}</span>
                </div>
              </div>
              <button type="button" class="btn btn-sm btn-ghost" data-delete-note="${n.id}" aria-label="Delete note ${esc(n.title)}">Delete</button>
            </div>
            <div class="soap-grid">
              ${n.subjective ? `<div class="soap-block"><div class="soap-label">Subjective</div><p>${esc(n.subjective)}</p></div>` : ""}
              ${n.objective ? `<div class="soap-block"><div class="soap-label">Objective</div><p>${esc(n.objective)}</p></div>` : ""}
              ${n.assessment ? `<div class="soap-block"><div class="soap-label">Assessment</div><p>${esc(n.assessment)}</p></div>` : ""}
              ${n.plan ? `<div class="soap-block"><div class="soap-label">Plan</div><p>${esc(n.plan)}</p></div>` : ""}
            </div>
          </article>
        `
              )
              .join("")
          : `<div class="card"><div class="empty-state">No clinical notes documented yet.</div></div>`
      }
    </div>
  `;
}

function renderChartMedsTab(detail) {
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
      <h2 class="card-title" style="font-size:16px">Medication Orders</h2>
      <button type="button" class="btn btn-primary" data-action-med>+ Order Medication</button>
    </div>

    <section class="card">
      ${
        detail.medications.length
          ? `
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Medication</th>
                <th>Dose / Route / Freq</th>
                <th>Status</th>
                <th>Prescriber</th>
                <th>Instructions</th>
                <th style="text-align:right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${detail.medications
                .map(
                  (m) => `
                <tr>
                  <td class="cell-primary">${esc(m.name)}</td>
                  <td class="tabular">${esc(m.dose)} · ${esc(m.route)} · ${esc(m.frequency)}</td>
                  <td>${statusBadge(m.status)}</td>
                  <td>
                    <div>${esc(m.prescriber)}</div>
                    <div class="cell-sub tabular">${esc(fmtDateTime(m.started_at))}</div>
                  </td>
                  <td class="cell-sub">${esc(m.instructions || "—")}</td>
                  <td style="text-align:right">
                    <div class="action-group">
                      ${
                        m.status === "Active"
                          ? `
                        <button type="button" class="btn btn-sm" data-med-id="${m.id}" data-med-status="Hold">Hold</button>
                        <button type="button" class="btn btn-sm" data-med-id="${m.id}" data-med-status="Completed">Complete</button>
                        <button type="button" class="btn btn-sm btn-danger" data-med-id="${m.id}" data-med-status="Discontinued">D/C</button>
                      `
                          : m.status === "Hold"
                            ? `
                        <button type="button" class="btn btn-sm btn-primary" data-med-id="${m.id}" data-med-status="Active">Resume</button>
                        <button type="button" class="btn btn-sm btn-danger" data-med-id="${m.id}" data-med-status="Discontinued">D/C</button>
                      `
                            : `<span class="cell-sub">${m.ended_at ? `Ended ${esc(fmtRelative(m.ended_at))}` : "—"}</span>`
                      }
                    </div>
                  </td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `
          : `<div class="empty-state">No medications ordered for this patient.</div>`
      }
    </section>
  `;
}

function renderChartLabsTab(detail) {
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
      <h2 class="card-title" style="font-size:16px">Labs &amp; Diagnostics</h2>
      <button type="button" class="btn btn-primary" data-action-lab>+ Order Lab</button>
    </div>

    <section class="card">
      ${
        detail.labs.length
          ? `
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Test / Category</th>
                <th>Priority</th>
                <th>Status</th>
                <th>Result &amp; Reference</th>
                <th>Ordered</th>
                <th style="text-align:right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${detail.labs
                .map(
                  (l) => `
                <tr>
                  <td>
                    <div class="cell-primary">${esc(l.test_name)}</div>
                    <div class="cell-sub">${esc(l.category)}</div>
                  </td>
                  <td>${statusBadge(l.priority)}</td>
                  <td>${statusBadge(l.status)}</td>
                  <td>
                    ${
                      l.status === "Resulted"
                        ? `<div class="cell-primary">${esc(l.result_value)} ${l.abnormal_flag ? statusBadge(l.abnormal_flag) : ""}</div>
                           <div class="cell-sub">Ref: ${esc(l.reference_range || "—")} · ${esc(fmtDateTime(l.resulted_at))}</div>`
                        : `<span class="cell-sub">Ref: ${esc(l.reference_range || "—")}</span>`
                    }
                  </td>
                  <td class="tabular">
                    <div>${esc(fmtDateTime(l.ordered_at))}</div>
                    <div class="cell-sub">${esc(l.ordered_by)}</div>
                  </td>
                  <td style="text-align:right">
                    <div class="action-group">
                      ${l.status === "Ordered" ? `<button type="button" class="btn btn-sm" data-start-lab="${l.id}">Start</button>` : ""}
                      ${
                        l.status !== "Cancelled"
                          ? `<button type="button" class="btn btn-sm btn-primary" data-result-lab='${esc(JSON.stringify(l))}'>${l.status === "Resulted" ? "Edit" : "Result"}</button>`
                          : ""
                      }
                      ${
                        l.status === "Ordered" || l.status === "In Progress"
                          ? `<button type="button" class="btn btn-sm btn-ghost" data-cancel-lab="${l.id}">Cancel</button>`
                          : ""
                      }
                    </div>
                  </td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `
          : `<div class="empty-state">No lab orders placed yet.</div>`
      }
    </section>
  `;
}

function renderChartAuditTab(detail) {
  return `
    <section class="card">
      <div class="card-header"><h2 class="card-title">Chart Audit Trail</h2></div>
      <div class="audit-list">
        ${
          detail.audit.length
            ? detail.audit
                .map(
                  (a) => `
            <div class="audit-item">
              <div class="audit-top">
                <span><strong>${esc(a.actor)}</strong> · <span class="mono">${esc(a.action)}</span></span>
                <span class="tabular">${esc(fmtDateTime(a.created_at))}</span>
              </div>
              <div class="audit-summary">${esc(a.summary)}</div>
            </div>
          `
                )
                .join("")
            : `<div class="empty-state">No audit records for this patient yet.</div>`
        }
      </div>
    </section>
  `;
}

// ---------- Modals ----------

function openPatientModal(existing = null, defaults = {}, onDone = () => {}) {
  const isEdit = Boolean(existing);
  const p = existing || defaults;
  const depts = state.meta?.departments || ["General Medicine", "Cardiology", "Emergency", "Pediatrics", "Orthopedics"];
  const beds = state.meta?.beds || [];
  const bloodTypes = state.meta?.blood_types || ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "Unknown"];
  const clinicians = state.meta?.clinicians || [];

  openModal(
    isEdit ? `Edit Patient — ${p.full_name}` : "Register / Admit Patient",
    `
      <form id="patient-form" novalidate>
        <div class="form-grid">
          <div class="field field-full">
            <label for="pf-name">Full Name *</label>
            <input id="pf-name" name="full_name" required value="${esc(p.full_name || "")}" placeholder="e.g., Jordan Reyes" />
          </div>
          <div class="field">
            <label for="pf-dob">Date of Birth *</label>
            <input id="pf-dob" name="dob" type="date" required value="${esc(p.dob || "1985-06-15")}" />
          </div>
          <div class="field">
            <label for="pf-sex">Sex</label>
            <select id="pf-sex" name="sex">
              ${["Female", "Male", "Other"].map((s) => `<option ${p.sex === s ? "selected" : ""}>${s}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="pf-blood">Blood Type</label>
            <select id="pf-blood" name="blood_type">
              ${bloodTypes.map((b) => `<option ${(p.blood_type || "Unknown") === b ? "selected" : ""}>${b}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="pf-status">Care Status</label>
            <select id="pf-status" name="status">
              ${["Admitted", "Observation", "Outpatient", "Discharged"]
                .map((s) => `<option ${(p.status || "Admitted") === s ? "selected" : ""}>${s}</option>`)
                .join("")}
            </select>
          </div>
          <div class="field">
            <label for="pf-dept">Department</label>
            <select id="pf-dept" name="department">
              ${depts.map((d) => `<option ${(p.department || "General Medicine") === d ? "selected" : ""}>${esc(d)}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="pf-bed">Room / Bed</label>
            <select id="pf-bed" name="room_bed">
              <option value="">Unassigned</option>
              ${beds.map((b) => `<option value="${esc(b.room_bed)}" ${p.room_bed === b.room_bed ? "selected" : ""}>${esc(b.room_bed)} (${esc(b.department)})</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="pf-attending">Attending Provider</label>
            <select id="pf-attending" name="attending">
              ${clinicians
                .map((c) => `<option value="${esc(c.name)}" ${(p.attending || getActiveActor()) === c.name ? "selected" : ""}>${esc(c.name)}</option>`)
                .join("")}
            </select>
          </div>
          <div class="field">
            <label for="pf-phone">Phone</label>
            <input id="pf-phone" name="phone" value="${esc(p.phone || "")}" placeholder="555-0199" />
          </div>
          <div class="field field-full">
            <label for="pf-ec">Emergency Contact</label>
            <input id="pf-ec" name="emergency_contact" value="${esc(p.emergency_contact || "")}" placeholder="Name (Relationship) · Phone" />
          </div>
          <div class="field field-full">
            <label for="pf-allergies">Allergies (comma-separated, optional :Mild / :Moderate / :Severe)</label>
            <input id="pf-allergies" name="allergies" value="${esc(serializeAllergiesText(p.allergies))}" placeholder="e.g., Penicillin:Severe, NSAID:Moderate" />
            <span class="field-hint">Leave blank for No Known Drug Allergies (NKDA).</span>
          </div>
          <div class="field field-full">
            <label for="pf-cc">Chief Complaint / Reason for Visit</label>
            <input id="pf-cc" name="chief_complaint" value="${esc(p.chief_complaint || "")}" placeholder="e.g., Acute abdominal pain, rule out appendicitis" />
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "Save Changes" : "Create Chart"}</button>
        </div>
      </form>
    `,
    { wide: true }
  );

  const form = document.getElementById("patient-form");
  const statusSel = form.querySelector("#pf-status");
  const bedSel = form.querySelector("#pf-bed");
  const syncBedState = () => {
    const needsBed = statusSel.value === "Admitted" || statusSel.value === "Observation";
    bedSel.disabled = !needsBed;
    if (!needsBed) bedSel.value = "";
  };
  syncBedState();
  statusSel.addEventListener("change", syncBedState);
  form.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError(form, "");
    const fd = new FormData(form);
    const payload = {
      full_name: fd.get("full_name"),
      dob: fd.get("dob"),
      sex: fd.get("sex"),
      blood_type: fd.get("blood_type"),
      status: fd.get("status"),
      department: fd.get("department"),
      room_bed: fd.get("room_bed"),
      attending: fd.get("attending"),
      phone: fd.get("phone"),
      emergency_contact: fd.get("emergency_contact"),
      allergies: parseAllergiesText(fd.get("allergies")),
      chief_complaint: fd.get("chief_complaint"),
    };
    try {
      const res = isEdit ? await api.updatePatient(existing.id, payload) : await api.createPatient(payload);
      closeModal();
      toast(isEdit ? "Patient chart updated." : `Registered ${res.patient.full_name} (${res.patient.mrn}).`, "ok");
      refreshBadges();
      onDone(res.patient);
      if (!isEdit && state.route.view !== "beds") {
        navigate(`#/patients/${res.patient.id}`);
      }
    } catch (err) {
      setFormError(form, err.message);
    }
  });
}

function openVitalsModal(patientId, patientName, onDone) {
  openModal(
    `Record Vitals — ${patientName}`,
    `
      <form id="vitals-form" novalidate>
        <div class="form-grid">
          <div class="field">
            <label for="vf-temp">Temperature (°C)</label>
            <input id="vf-temp" name="temp_c" type="number" step="0.1" min="30" max="45" placeholder="37.0" />
          </div>
          <div class="field">
            <label for="vf-hr">Heart Rate (bpm)</label>
            <input id="vf-hr" name="hr_bpm" type="number" min="20" max="260" placeholder="76" />
          </div>
          <div class="field">
            <label for="vf-sbp">Systolic BP (mmHg)</label>
            <input id="vf-sbp" name="bp_sys" type="number" min="40" max="300" placeholder="122" />
          </div>
          <div class="field">
            <label for="vf-dbp">Diastolic BP (mmHg)</label>
            <input id="vf-dbp" name="bp_dia" type="number" min="20" max="200" placeholder="78" />
          </div>
          <div class="field">
            <label for="vf-rr">Respiratory Rate (/min)</label>
            <input id="vf-rr" name="resp_rate" type="number" min="4" max="70" placeholder="16" />
          </div>
          <div class="field">
            <label for="vf-spo2">SpO2 (%)</label>
            <input id="vf-spo2" name="spo2_pct" type="number" min="50" max="100" placeholder="98" />
          </div>
          <div class="field">
            <label for="vf-pain">Pain Score (0–10)</label>
            <input id="vf-pain" name="pain_score" type="number" min="0" max="10" placeholder="0" />
          </div>
          <div class="field">
            <label for="vf-note">Context / Note</label>
            <input id="vf-note" name="note" placeholder="e.g., Room air, resting" />
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-primary">Save Vitals</button>
        </div>
      </form>
    `
  );

  const form = document.getElementById("vitals-form");
  form.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError(form, "");
    const fd = new FormData(form);
    const payload = Object.fromEntries(fd.entries());
    try {
      const res = await api.addVitals(patientId, payload);
      closeModal();
      toast(`Vitals saved · EWS ${res.ews.score} (${res.ews.level})`, res.ews.level === "Critical" ? "error" : "ok");
      onDone();
    } catch (err) {
      setFormError(form, err.message);
    }
  });
}

function openNoteModal(patientId, patientName, onDone) {
  openModal(
    `New SOAP Note — ${patientName}`,
    `
      <form id="note-form" novalidate>
        <div class="form-grid">
          <div class="field">
            <label for="nf-type">Note Type</label>
            <select id="nf-type" name="note_type">
              ${["Progress", "Admission", "Nursing", "Consult", "Discharge"].map((t) => `<option>${t}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="nf-title">Title *</label>
            <input id="nf-title" name="title" required placeholder="e.g., Daily Medicine Progress Note" />
          </div>
          <div class="field field-full">
            <label for="nf-subj">Subjective (S)</label>
            <textarea id="nf-subj" name="subjective" placeholder="Patient symptoms, interval history…"></textarea>
          </div>
          <div class="field field-full">
            <label for="nf-obj">Objective (O)</label>
            <textarea id="nf-obj" name="objective" placeholder="Exam findings, vitals summary, notable labs…"></textarea>
          </div>
          <div class="field field-full">
            <label for="nf-assess">Assessment (A)</label>
            <textarea id="nf-assess" name="assessment" placeholder="Clinical impression and differential…"></textarea>
          </div>
          <div class="field field-full">
            <label for="nf-plan">Plan (P)</label>
            <textarea id="nf-plan" name="plan" placeholder="Orders, monitoring, consults, disposition…"></textarea>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-primary">Sign &amp; Save Note</button>
        </div>
      </form>
    `,
    { wide: true }
  );

  const form = document.getElementById("note-form");
  form.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError(form, "");
    const fd = new FormData(form);
    try {
      await api.addNote(patientId, Object.fromEntries(fd.entries()));
      closeModal();
      toast("SOAP note signed and saved.", "ok");
      onDone();
    } catch (err) {
      setFormError(form, err.message);
    }
  });
}

function openMedModal(patientId, patient, onDone) {
  openModal(
    `Order Medication — ${patient.full_name}`,
    `
      <div style="margin-bottom:12px;display:flex;align-items:center;flex-wrap:wrap;gap:6px">
        <span class="allergy-label">Patient Allergies</span>
        ${allergySummary(patient.allergies)}
      </div>
      <form id="med-form" novalidate>
        <div class="form-grid">
          <div class="field field-full">
            <label for="mf-name">Medication Name *</label>
            <input id="mf-name" name="name" required placeholder="e.g., Amoxicillin, Lisinopril, Acetaminophen" />
          </div>
          <div class="field">
            <label for="mf-dose">Dose *</label>
            <input id="mf-dose" name="dose" required placeholder="e.g., 500 mg" />
          </div>
          <div class="field">
            <label for="mf-route">Route</label>
            <select id="mf-route" name="route">
              ${["PO", "IV", "IM", "SC", "Inhaled", "Topical"].map((r) => `<option>${r}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="mf-freq">Frequency *</label>
            <input id="mf-freq" name="frequency" required placeholder="e.g., Daily, BID, q8h, PRN q6h" />
          </div>
          <div class="field">
            <label for="mf-instr">Instructions</label>
            <input id="mf-instr" name="instructions" placeholder="e.g., With meals, hold if SBP < 100" />
          </div>
        </div>
        <div id="allergy-override-slot"></div>
        <div class="modal-footer">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-primary" id="mf-submit-btn">Sign Order</button>
        </div>
      </form>
    `
  );

  const form = document.getElementById("med-form");
  const overrideSlot = document.getElementById("allergy-override-slot");
  let allowOverride = false;
  form.querySelector("#mf-name").addEventListener("input", () => {
    allowOverride = false;
    overrideSlot.innerHTML = "";
    const submitBtn = document.getElementById("mf-submit-btn");
    submitBtn.textContent = "Sign Order";
    submitBtn.className = "btn btn-primary";
    submitBtn.disabled = false;
  });

  form.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError(form, "");
    const fd = new FormData(form);
    const payload = {
      name: fd.get("name"),
      dose: fd.get("dose"),
      route: fd.get("route"),
      frequency: fd.get("frequency"),
      instructions: fd.get("instructions"),
      override_allergy: allowOverride && Boolean(form.querySelector("#mf-override-chk")?.checked),
    };
    try {
      await api.addMed(patientId, payload);
      closeModal();
      toast(`Ordered ${payload.name} ${payload.dose}.`, "ok");
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.allergy_conflicts) {
        allowOverride = true;
        const hits = err.data.allergy_conflicts
          .map((c) => `${esc(c.substance)} (${esc(c.severity)})`)
          .join(", ");
        overrideSlot.innerHTML = `
          <div class="allergy-alert-box" role="alert">
            <strong>⚠ Allergy Safety Conflict Detected</strong>
            <div>"${esc(payload.name)}" cross-reacts with documented allergy: <strong>${hits}.</strong></div>
            <label class="checkbox-row">
              <input type="checkbox" id="mf-override-chk" />
              <span>I acknowledge the allergy risk and clinically override this warning.</span>
            </label>
          </div>
        `;
        const submitBtn = document.getElementById("mf-submit-btn");
        submitBtn.textContent = "Override & Sign Order";
        submitBtn.className = "btn btn-danger";
        submitBtn.disabled = true;
        overrideSlot.querySelector("#mf-override-chk").addEventListener("change", (ev) => {
          submitBtn.disabled = !ev.target.checked;
        });
      } else {
        setFormError(form, err.message);
      }
    }
  });
}

function openOrderLabModal(patientId, patientName, onDone) {
  openModal(
    `Order Lab / Diagnostic — ${patientName}`,
    `
      <form id="lab-form" novalidate>
        <div class="form-grid">
          <div class="field field-full">
            <label for="lf-name">Test Name *</label>
            <input id="lf-name" name="test_name" required placeholder="e.g., CBC with Differential, Troponin I, Chest X-Ray" />
          </div>
          <div class="field">
            <label for="lf-cat">Category</label>
            <select id="lf-cat" name="category">
              ${["Hematology", "Chemistry", "Microbiology", "Imaging", "Cardiac"].map((c) => `<option>${c}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="lf-prio">Priority</label>
            <select id="lf-prio" name="priority">
              ${["Routine", "Urgent", "STAT"].map((p) => `<option>${p}</option>`).join("")}
            </select>
          </div>
          <div class="field field-full">
            <label for="lf-ref">Reference Range (optional)</label>
            <input id="lf-ref" name="reference_range" placeholder="e.g., 4.0-11.0 x10^9/L" />
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-primary">Place Order</button>
        </div>
      </form>
    `
  );

  const form = document.getElementById("lab-form");
  form.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError(form, "");
    const fd = new FormData(form);
    try {
      await api.addLab(patientId, Object.fromEntries(fd.entries()));
      closeModal();
      toast(`Ordered ${fd.get("priority")} ${fd.get("test_name")}.`, "ok");
      onDone();
    } catch (err) {
      setFormError(form, err.message);
    }
  });
}

function openResultLabModal(lab, onDone) {
  openModal(
    `Enter Lab Result — ${lab.test_name}`,
    `
      <p class="cell-sub" style="margin-top:0">Patient: <strong>${esc(lab.patient_name || "")}</strong> · Priority: ${esc(lab.priority)}</p>
      <form id="result-form" novalidate>
        <div class="form-grid">
          <div class="field field-full">
            <label for="rf-val">Result Value *</label>
            <input id="rf-val" name="result_value" required value="${esc(lab.result_value || "")}" placeholder="e.g., 9.4 x10^9/L or Normal sinus rhythm" />
          </div>
          <div class="field">
            <label for="rf-ref">Reference Range</label>
            <input id="rf-ref" name="reference_range" value="${esc(lab.reference_range || "")}" placeholder="e.g., 4.0-11.0 x10^9/L" />
          </div>
          <div class="field">
            <label for="rf-flag">Interpretation Flag</label>
            <select id="rf-flag" name="abnormal_flag">
              ${["Normal", "High", "Low", "Critical"].map((fl) => `<option ${(lab.abnormal_flag || "Normal") === fl ? "selected" : ""}>${fl}</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-primary">Save Result</button>
        </div>
      </form>
    `
  );

  const form = document.getElementById("result-form");
  form.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError(form, "");
    const fd = new FormData(form);
    try {
      await api.updateLab(lab.id, {
        status: "Resulted",
        result_value: fd.get("result_value"),
        reference_range: fd.get("reference_range"),
        abnormal_flag: fd.get("abnormal_flag"),
      });
      closeModal();
      toast(`Result saved for ${lab.test_name}.`, fd.get("abnormal_flag") === "Critical" ? "error" : "ok");
      onDone();
    } catch (err) {
      setFormError(form, err.message);
    }
  });
}

function openDischargeModal(patient, onDone) {
  openModal(
    `Discharge Patient — ${patient.full_name}`,
    `
      <p class="cell-sub" style="margin-top:0">This releases bed <strong>${esc(patient.room_bed || "unassigned")}</strong> and files a Discharge Summary note.</p>
      <form id="discharge-form" novalidate>
        <div class="field">
          <label for="df-summary">Discharge Summary &amp; Follow-up Instructions *</label>
          <textarea id="df-summary" name="discharge_summary" required style="min-height:110px" placeholder="Condition at discharge, home medications, follow-up plan, return precautions…"></textarea>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-danger">Confirm Discharge</button>
        </div>
      </form>
    `
  );

  const form = document.getElementById("discharge-form");
  form.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError(form, "");
    const summary = new FormData(form).get("discharge_summary");
    try {
      await api.dischargePatient(patient.id, summary);
      closeModal();
      toast(`Discharged ${patient.full_name}.`, "ok");
      onDone();
    } catch (err) {
      setFormError(form, err.message);
    }
  });
}

function openReadmitModal(patient, onDone) {
  const depts = state.meta?.departments || [];
  const beds = state.meta?.beds || [];
  openModal(
    `Readmit Patient — ${patient.full_name}`,
    `
      <form id="readmit-form" novalidate>
        <div class="form-grid">
          <div class="field">
            <label for="rm-status">Status</label>
            <select id="rm-status" name="status">
              <option>Admitted</option>
              <option>Observation</option>
              <option>Outpatient</option>
            </select>
          </div>
          <div class="field">
            <label for="rm-dept">Department</label>
            <select id="rm-dept" name="department">
              ${depts.map((d) => `<option ${patient.department === d ? "selected" : ""}>${esc(d)}</option>`).join("")}
            </select>
          </div>
          <div class="field field-full">
            <label for="rm-bed">Assign Bed</label>
            <select id="rm-bed" name="room_bed">
              <option value="">Unassigned</option>
              ${beds.map((b) => `<option value="${esc(b.room_bed)}">${esc(b.room_bed)} (${esc(b.department)})</option>`).join("")}
            </select>
          </div>
          <div class="field field-full">
            <label for="rm-cc">Chief Complaint</label>
            <input id="rm-cc" name="chief_complaint" value="${esc(patient.chief_complaint || "")}" />
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-primary">Readmit Patient</button>
        </div>
      </form>
    `
  );

  const form = document.getElementById("readmit-form");
  form.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError(form, "");
    const fd = new FormData(form);
    try {
      await api.readmitPatient(patient.id, Object.fromEntries(fd.entries()));
      closeModal();
      toast(`Readmitted ${patient.full_name}.`, "ok");
      onDone();
    } catch (err) {
      setFormError(form, err.message);
    }
  });
}

// ---------- Global Search ----------

function hideSearchPop() {
  els.searchPop.hidden = true;
  els.globalSearch.setAttribute("aria-expanded", "false");
}

async function runGlobalSearch(q) {
  const trimmed = q.trim();
  if (!trimmed) {
    hideSearchPop();
    return;
  }
  const res = await api.listPatients({ q: trimmed });
  if (res.items.length === 0) {
    els.searchPop.innerHTML = `<div class="search-empty">No patients found for "${esc(trimmed)}"</div>`;
  } else {
    els.searchPop.innerHTML = res.items
      .slice(0, 7)
      .map(
        (p) => `
        <button type="button" class="search-result-item" role="option" data-search-patient="${p.id}">
          <div>
            <div class="cell-primary">${esc(p.full_name)}</div>
            <div class="cell-sub mono">${esc(p.mrn)} · ${esc(p.department)}${p.room_bed ? ` · Bed ${esc(p.room_bed)}` : ""}</div>
          </div>
          ${statusBadge(p.status)}
        </button>
      `
      )
      .join("");
    els.searchPop.querySelectorAll("[data-search-patient]").forEach((btn) => {
      btn.addEventListener("click", () => {
        els.globalSearch.value = "";
        hideSearchPop();
        navigate(`#/patients/${btn.dataset.searchPatient}`);
      });
    });
  }
  els.searchPop.hidden = false;
  els.globalSearch.setAttribute("aria-expanded", "true");
}

// ---------- Boot ----------

async function init() {
  const meta = await api.meta();
  state.meta = meta;

  const savedActor = getActiveActor();
  els.actorSelect.innerHTML = meta.clinicians
    .map((c) => `<option value="${esc(c.name)}" ${c.name === savedActor ? "selected" : ""}>${esc(c.name)}</option>`)
    .join("");
  const updateRole = () => {
    const info = meta.clinicians.find((c) => c.name === els.actorSelect.value);
    els.actorRole.textContent = info ? `${info.role} · ${info.dept}` : "";
    setActiveActor(els.actorSelect.value);
  };
  updateRole();
  els.actorSelect.addEventListener("change", () => {
    updateRole();
    toast(`Switched clinician to ${els.actorSelect.value}.`);
  });

  els.newPatientBtn.addEventListener("click", () => openPatientModal(null, {}, () => handleRoute()));
  els.modalCloseBtn.addEventListener("click", closeModal);
  els.modal.addEventListener("click", (e) => {
    if (e.target === els.modal) closeModal();
  });

  els.mobileMenuBtn.addEventListener("click", () => {
    if (els.sidebar.classList.contains("open")) closeMobileSidebar();
    else openMobileSidebar();
  });
  els.sidebarBackdrop.addEventListener("click", closeMobileSidebar);

  els.globalSearch.addEventListener("input", (e) => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => runGlobalSearch(e.target.value), 160);
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".global-search")) hideSearchPop();
  });

  document.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable;
    if (e.key === "Escape") {
      hideSearchPop();
      closeMobileSidebar();
    } else if (!inInput && !els.modal.open && e.key === "/") {
      e.preventDefault();
      els.globalSearch.focus();
    } else if (!inInput && !els.modal.open && e.key === "n" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      openPatientModal(null, {}, () => handleRoute());
    }
  });

  window.addEventListener("hashchange", handleRoute);
  await handleRoute();
}

init().catch((err) => {
  els.main.innerHTML = `<div class="card"><div class="empty-state"><strong>Failed to start Wardline EHR</strong><p>${esc(err.message)}</p></div></div>`;
});
