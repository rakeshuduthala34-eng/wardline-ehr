# Wardline EHR

A lightweight, zero-dependency hospital Electronic Health Record (EHR) web app built with Python's standard library (`http.server` + `sqlite3`) and vanilla HTML/CSS/JS.

> **Demo Only:** Seeded records are strictly fictional. Do not enter real patient health information (PHI).

## Quick Start

Requires Python 3.10+ (no `pip` or `npm` packages needed).

```powershell
cd C:\Users\uduth\.gemini\antigravity\scratch\tiny-ehr
python server.py
```

Open `http://127.0.0.1:8000` in your browser. Data persists in `data/ehr.db` (SQLite, WAL mode) and auto-seeds 8 fictional demo patients on first launch.

## Features

- **Overview Dashboard:** Live census, bed occupancy, department breakdown, Early Warning Score (EWS) & critical lab alerts, STAT/Urgent pending lab queue, and audit stream.
- **Patients Directory:** Instant search (name, MRN, bed, department, allergy, complaint), status/department filters, CSV export, and patient intake registration.
- **Hospital Bed Board:** Interactive 18-bed view across Emergency, General Medicine, Cardiology, Pediatrics, and Orthopedics. Click occupied beds to open charts or open beds to admit directly.
- **Patient Chart:**
  - Sticky clinical banner with age/sex, MRN, blood type, bed, attending, and severity-coded **Allergy Alerts**.
  - **Vitals & Trends:** Record temp, HR, BP, RR, SpO2, pain score with automatic NEWS2-inspired EWS calculation and inline SVG trend charts.
  - **SOAP Notes:** Structured Admission, Progress, Nursing, Consult, and Discharge notes.
  - **Medications:** Order, hold, complete, or discontinue meds with **automated drug-allergy cross-check warnings** (including common drug classes like Penicillin, Sulfa, NSAIDs, Cephalosporins, Opioids).
  - **Labs & Diagnostics:** Order Routine/Urgent/STAT labs and enter results with reference ranges and abnormal/critical flags.
  - **Discharge / Readmit** workflow, **Audit Trail**, **JSON export**, and clean **Print Summary**.
- **Lab Queue:** Dedicated pending/resulted lab worklist across the hospital.
- **Audit Log:** Full accountability trail attributed to the active demo clinician role switcher.

## Keyboard Shortcuts

- `/` — Focus global patient search
- `n` — Open New Patient Intake modal
- `Escape` — Close open modal or mobile drawer

## Environment Variables

- `PORT` (auto-set by cloud hosts like Render; when set, binds to `0.0.0.0`)
- `EHR_HOST` (default `127.0.0.1` locally, `0.0.0.0` when `PORT` is set)
- `EHR_PORT` (default `8000`)
- `EHR_DB_PATH` (default `data/ehr.db`)

## Deploy for Free (Render)

1. Push/upload this folder to a GitHub repository (skip `data/` and `__pycache__/`).
2. Create a free account at [Render](https://render.com) and click **New → Blueprint** (uses `render.yaml`) or **New → Web Service** connected to your repo:
   - Runtime: `Python`
   - Build Command: `echo "No external dependencies"`
   - Start Command: `python server.py`
   - Instance Type: `Free`
3. Wait ~1 minute for Render to deploy your live `https://<name>.onrender.com` URL.

> **Free-tier caveat:** Free services sleep after ~15 minutes of inactivity (30–60s cold start) and use ephemeral storage, so SQLite resets to the 8 seeded demo patients after restarts/redeploys. Do not store real PHI.

A `Dockerfile` is also included if you prefer deploying on another container host.

## Reset Demo Data

Stop the server, delete `data/ehr.db`, and run `python server.py` again.
