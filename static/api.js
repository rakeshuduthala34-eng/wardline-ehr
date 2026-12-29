let activeActor = "Dr. Maya Lin, MD";

export function setActiveActor(name) {
  activeActor = name || "Dr. Maya Lin, MD";
  try {
    localStorage.setItem("wardline_actor", activeActor);
  } catch {
    // Ignore storage issues in restricted browsers.
  }
}

export function getActiveActor() {
  try {
    const saved = localStorage.getItem("wardline_actor");
    if (saved) activeActor = saved;
  } catch {
    // Ignore storage issues.
  }
  return activeActor;
}

export class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function apiRequest(path, { method = "GET", body = undefined } = {}) {
  const headers = {
    "X-EHR-Actor": encodeURIComponent(activeActor),
  };
  const opts = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const contentType = res.headers.get("Content-Type") || "";
  const data = contentType.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) {
    const msg = (data && data.error) || `Request failed (${res.status})`;
    throw new ApiError(res.status, msg, data);
  }
  return data;
}

export const api = {
  meta: () => apiRequest("/api/meta"),
  dashboard: () => apiRequest("/api/dashboard"),
  listPatients: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.status && params.status !== "All") qs.set("status", params.status);
    if (params.department && params.department !== "All") qs.set("department", params.department);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiRequest(`/api/patients${suffix}`);
  },
  getPatient: (id) => apiRequest(`/api/patients/${id}`),
  createPatient: (payload) => apiRequest("/api/patients", { method: "POST", body: payload }),
  updatePatient: (id, payload) => apiRequest(`/api/patients/${id}`, { method: "PATCH", body: payload }),
  deletePatient: (id) => apiRequest(`/api/patients/${id}`, { method: "DELETE" }),
  dischargePatient: (id, discharge_summary) =>
    apiRequest(`/api/patients/${id}/discharge`, { method: "POST", body: { discharge_summary } }),
  readmitPatient: (id, payload) => apiRequest(`/api/patients/${id}/readmit`, { method: "POST", body: payload }),
  addVitals: (id, payload) => apiRequest(`/api/patients/${id}/vitals`, { method: "POST", body: payload }),
  addNote: (id, payload) => apiRequest(`/api/patients/${id}/notes`, { method: "POST", body: payload }),
  deleteNote: (id) => apiRequest(`/api/notes/${id}`, { method: "DELETE" }),
  addMed: (id, payload) => apiRequest(`/api/patients/${id}/medications`, { method: "POST", body: payload }),
  updateMed: (id, payload) => apiRequest(`/api/medications/${id}`, { method: "PATCH", body: payload }),
  addLab: (id, payload) => apiRequest(`/api/patients/${id}/labs`, { method: "POST", body: payload }),
  updateLab: (id, payload) => apiRequest(`/api/labs/${id}`, { method: "PATCH", body: payload }),
  listBeds: () => apiRequest("/api/beds"),
  listLabs: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.status && params.status !== "All") qs.set("status", params.status);
    if (params.priority && params.priority !== "All") qs.set("priority", params.priority);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiRequest(`/api/labs${suffix}`);
  },
  listAudit: (limit = 100) => apiRequest(`/api/audit?limit=${limit}`),
};
