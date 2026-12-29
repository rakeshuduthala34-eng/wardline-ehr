#!/usr/bin/env python3
"""Wardline EHR - Zero-dependency tiny hospital EHR server.

Uses only the Python standard library (http.server + sqlite3).
Stores data in ./data/ehr.db and auto-seeds fictional demo data on first run.
"""

from __future__ import annotations

import csv
import io
import json
import mimetypes
import os
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DATA_DIR = BASE_DIR / "data"
DB_PATH = Path(os.environ.get("EHR_DB_PATH") or (DATA_DIR / "ehr.db"))

_ENV_PORT = os.environ.get("PORT")
DEFAULT_HOST = os.environ.get("EHR_HOST") or ("0.0.0.0" if _ENV_PORT else "127.0.0.1")
DEFAULT_PORT = int(_ENV_PORT or os.environ.get("EHR_PORT") or "8000")

DEPARTMENTS = [
    "General Medicine",
    "Cardiology",
    "Emergency",
    "Pediatrics",
    "Orthopedics",
]

HOSPITAL_BEDS = [
    {"room_bed": "101-A", "department": "Emergency", "type": "Acute"},
    {"room_bed": "101-B", "department": "Emergency", "type": "Acute"},
    {"room_bed": "102-A", "department": "Emergency", "type": "Observation"},
    {"room_bed": "102-B", "department": "Emergency", "type": "Observation"},
    {"room_bed": "201-A", "department": "General Medicine", "type": "Inpatient"},
    {"room_bed": "201-B", "department": "General Medicine", "type": "Inpatient"},
    {"room_bed": "202-A", "department": "General Medicine", "type": "Inpatient"},
    {"room_bed": "202-B", "department": "General Medicine", "type": "Inpatient"},
    {"room_bed": "203-A", "department": "General Medicine", "type": "Inpatient"},
    {"room_bed": "203-B", "department": "General Medicine", "type": "Inpatient"},
    {"room_bed": "301-A", "department": "Cardiology", "type": "Telemetry"},
    {"room_bed": "301-B", "department": "Cardiology", "type": "Telemetry"},
    {"room_bed": "302-A", "department": "Cardiology", "type": "Step-Down"},
    {"room_bed": "302-B", "department": "Cardiology", "type": "Step-Down"},
    {"room_bed": "401-A", "department": "Pediatrics", "type": "Inpatient"},
    {"room_bed": "401-B", "department": "Pediatrics", "type": "Inpatient"},
    {"room_bed": "501-A", "department": "Orthopedics", "type": "Post-Op"},
    {"room_bed": "501-B", "department": "Orthopedics", "type": "Post-Op"},
]

CLINICIANS = [
    {"name": "Dr. Maya Lin, MD", "role": "Attending Physician", "dept": "General Medicine"},
    {"name": "Dr. Arjun Patel, DO", "role": "Hospitalist", "dept": "Cardiology"},
    {"name": "RN Carla Gomez", "role": "Charge Nurse", "dept": "General Medicine"},
    {"name": "Dr. Hannah Brooks, MD", "role": "Emergency Physician", "dept": "Emergency"},
    {"name": "Sam Ortiz", "role": "Admissions Desk", "dept": "Registration"},
]

VALID_STATUSES = {"Admitted", "Observation", "Outpatient", "Discharged"}
VALID_SEX = {"Female", "Male", "Other"}
VALID_BLOOD = {"A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "Unknown"}
VALID_NOTE_TYPES = {"Progress", "Admission", "Nursing", "Consult", "Discharge"}
VALID_ROUTES = {"PO", "IV", "IM", "SC", "Inhaled", "Topical"}
VALID_MED_STATUSES = {"Active", "Hold", "Completed", "Discontinued"}
VALID_LAB_CATEGORIES = {"Hematology", "Chemistry", "Microbiology", "Imaging", "Cardiac"}
VALID_LAB_PRIORITIES = {"Routine", "Urgent", "STAT"}
VALID_LAB_STATUSES = {"Ordered", "In Progress", "Resulted", "Cancelled"}
VALID_ABNORMAL = {"Normal", "High", "Low", "Critical"}

ALLERGY_CLASS_MAP: dict[str, list[str]] = {
    "penicillin": ["penicillin", "amoxicillin", "ampicillin", "piperacillin", "augmentin", "zosyn"],
    "sulfa": ["sulfa", "sulfamethoxazole", "bactrim", "trimethoprim-sulfamethoxazole", "sulfasalazine"],
    "cephalosporin": ["cephalosporin", "ceftriaxone", "cephalexin", "cefepime", "cefazolin", "keflex"],
    "nsaid": ["nsaid", "ibuprofen", "naproxen", "ketorolac", "aspirin", "diclofenac", "toradol"],
    "opioid": ["opioid", "morphine", "hydromorphone", "oxycodone", "fentanyl", "codeine"],
    "latex": ["latex"],
    "contrast": ["contrast", "iodine", "gadolinium"],
}


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def iso_hours_ago(hours: float) -> str:
    dt = datetime.now(timezone.utc) - timedelta(hours=hours)
    return dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    return conn


def init_db() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS patients (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mrn TEXT UNIQUE NOT NULL,
                full_name TEXT NOT NULL,
                dob TEXT NOT NULL,
                sex TEXT NOT NULL,
                blood_type TEXT NOT NULL DEFAULT 'Unknown',
                phone TEXT NOT NULL DEFAULT '',
                emergency_contact TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'Admitted',
                department TEXT NOT NULL DEFAULT 'General Medicine',
                room_bed TEXT NOT NULL DEFAULT '',
                attending TEXT NOT NULL DEFAULT '',
                allergies_json TEXT NOT NULL DEFAULT '[]',
                chief_complaint TEXT NOT NULL DEFAULT '',
                admitted_at TEXT,
                discharged_at TEXT,
                discharge_summary TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS vitals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
                recorded_at TEXT NOT NULL,
                recorded_by TEXT NOT NULL,
                temp_c REAL,
                hr_bpm INTEGER,
                bp_sys INTEGER,
                bp_dia INTEGER,
                resp_rate INTEGER,
                spo2_pct INTEGER,
                pain_score INTEGER,
                note TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS clinical_notes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
                note_type TEXT NOT NULL,
                title TEXT NOT NULL,
                subjective TEXT NOT NULL DEFAULT '',
                objective TEXT NOT NULL DEFAULT '',
                assessment TEXT NOT NULL DEFAULT '',
                plan TEXT NOT NULL DEFAULT '',
                author TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS medications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                dose TEXT NOT NULL,
                route TEXT NOT NULL,
                frequency TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'Active',
                prescriber TEXT NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                instructions TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS lab_orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
                test_name TEXT NOT NULL,
                category TEXT NOT NULL,
                priority TEXT NOT NULL DEFAULT 'Routine',
                status TEXT NOT NULL DEFAULT 'Ordered',
                result_value TEXT NOT NULL DEFAULT '',
                reference_range TEXT NOT NULL DEFAULT '',
                abnormal_flag TEXT,
                ordered_by TEXT NOT NULL,
                ordered_at TEXT NOT NULL,
                resulted_at TEXT
            );

            CREATE TABLE IF NOT EXISTS audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_id INTEGER REFERENCES patients(id) ON DELETE SET NULL,
                actor TEXT NOT NULL,
                action TEXT NOT NULL,
                summary TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_vitals_patient ON vitals(patient_id, recorded_at DESC);
            CREATE INDEX IF NOT EXISTS idx_notes_patient ON clinical_notes(patient_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_meds_patient ON medications(patient_id, status);
            CREATE INDEX IF NOT EXISTS idx_labs_patient ON lab_orders(patient_id, ordered_at DESC);
            CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
            """
        )

        count = conn.execute("SELECT COUNT(*) FROM patients").fetchone()[0]
        if count == 0:
            seed_demo_data(conn)


def seed_demo_data(conn: sqlite3.Connection) -> None:
    """Populate clearly fictional hospital demo patients so the app is ready immediately."""
    demo_patients = [
        {
            "mrn": "MRN-2026-0001",
            "full_name": "Elena Alvarez",
            "dob": "1958-04-12",
            "sex": "Female",
            "blood_type": "O+",
            "phone": "555-0142",
            "emergency_contact": "Marco Alvarez (Son) · 555-0198",
            "status": "Admitted",
            "department": "Cardiology",
            "room_bed": "301-A",
            "attending": "Dr. Arjun Patel, DO",
            "allergies": [{"substance": "Penicillin", "severity": "Severe"}],
            "chief_complaint": "Substernal chest pressure with exertional dyspnea",
            "admitted_at": iso_hours_ago(30),
            "vitals": [
                (29, "RN Carla Gomez", 36.8, 104, 152, 92, 22, 93, 6, "ED intake reading"),
                (22, "RN Carla Gomez", 36.9, 98, 144, 88, 20, 95, 4, "Post-nitroglycerin"),
                (14, "RN Carla Gomez", 36.7, 90, 136, 82, 19, 96, 2, "Resting comfortably"),
                (6, "RN Carla Gomez", 36.8, 86, 132, 80, 18, 96, 1, "Morning shift check"),
                (1.5, "RN Carla Gomez", 36.9, 108, 148, 90, 22, 92, 3, "Recurrent tightness on ambulation; provider notified"),
            ],
            "notes": [
                (
                    "Admission",
                    "Cardiology Admission Note",
                    "68yo female presenting with 3 hours of substernal chest pressure radiating to left jaw.",
                    "Alert, mild diaphoresis initially. Telemetry sinus tachycardia at 104. Lungs clear to auscultation.",
                    "Non-ST elevation ACS suspected; rule out pulmonary edema.",
                    "Serial troponins q6h, continuous telemetry, aspirin 81 mg daily, heparin protocol per cardiology.",
                    "Dr. Arjun Patel, DO",
                    28,
                ),
                (
                    "Nursing",
                    "Shift Assessment — Mild Dyspnea",
                    "Patient reports mild pressure (3/10) after walking to restroom.",
                    "SpO2 dipped to 92% on room air; placed on 2L nasal cannula with recovery to 96%.",
                    "Worsening hemodynamic trend; early warning alert flagged.",
                    "Paged Dr. Patel to bedside. Repeat ECG and STAT troponin pending.",
                    "RN Carla Gomez",
                    1.2,
                ),
            ],
            "meds": [
                ("Aspirin", "81 mg", "PO", "Daily", "Active", "Dr. Arjun Patel, DO", 29, "With food"),
                ("Atorvastatin", "40 mg", "PO", "QHS", "Active", "Dr. Arjun Patel, DO", 28, "Evening lipid therapy"),
                ("Metoprolol Tartrate", "25 mg", "PO", "BID", "Active", "Dr. Arjun Patel, DO", 26, "Hold if HR < 55 or SBP < 100"),
                ("Nitroglycerin", "0.4 mg", "PO", "PRN q5min", "Active", "Dr. Arjun Patel, DO", 29, "Sublingual for chest pain, max 3 doses"),
            ],
            "labs": [
                ("Troponin I (High-Sens)", "Cardiac", "STAT", "Resulted", "184 ng/L", "< 14 ng/L", "Critical", "Dr. Arjun Patel, DO", 28, 27),
                ("Basic Metabolic Panel", "Chemistry", "Routine", "Resulted", "K+ 3.8, Cr 0.9, Na 139", "K+ 3.5-5.1 mmol/L", "Normal", "Dr. Arjun Patel, DO", 28, 26),
                ("Repeat Troponin I", "Cardiac", "STAT", "Ordered", "", "< 14 ng/L", None, "Dr. Arjun Patel, DO", 1.1, None),
                ("12-Lead ECG", "Cardiac", "STAT", "In Progress", "", "Sinus rhythm", None, "Dr. Arjun Patel, DO", 1.1, None),
            ],
        },
        {
            "mrn": "MRN-2026-0002",
            "full_name": "Marcus Chen",
            "dob": "1986-11-03",
            "sex": "Male",
            "blood_type": "A+",
            "phone": "555-0174",
            "emergency_contact": "Grace Chen (Spouse) · 555-0175",
            "status": "Admitted",
            "department": "General Medicine",
            "room_bed": "201-A",
            "attending": "Dr. Maya Lin, MD",
            "allergies": [{"substance": "Sulfa", "severity": "Moderate"}],
            "chief_complaint": "Community-acquired pneumonia with fever and productive cough",
            "admitted_at": iso_hours_ago(52),
            "vitals": [
                (50, "RN Carla Gomez", 38.9, 108, 118, 72, 22, 94, 2, "Admission febrile"),
                (38, "RN Carla Gomez", 38.1, 96, 120, 74, 20, 95, 2, "Post-antipyretic"),
                (26, "RN Carla Gomez", 37.6, 88, 122, 76, 18, 96, 1, "Improved cough"),
                (14, "RN Carla Gomez", 37.2, 82, 120, 75, 17, 97, 0, "Afebrile overnight"),
                (3, "RN Carla Gomez", 37.0, 78, 118, 74, 16, 98, 0, "Room air, eating well"),
            ],
            "notes": [
                (
                    "Progress",
                    "Day 2 Medicine Progress Note",
                    "Cough frequency improved, no chest pain or rigors. Appetite returning.",
                    "Tmax 37.6 in last 24h. RLL crackles improved. SpO2 98% on room air.",
                    "Right lower lobe CAP responding well to IV ceftriaxone + azithromycin.",
                    "Transition to oral antibiotics tomorrow if afebrile > 24h. Repeat CBC in AM.",
                    "Dr. Maya Lin, MD",
                    12,
                ),
            ],
            "meds": [
                ("Ceftriaxone", "1 g", "IV", "Daily", "Active", "Dr. Maya Lin, MD", 50, "Infuse over 30 min"),
                ("Azithromycin", "500 mg", "PO", "Daily", "Active", "Dr. Maya Lin, MD", 50, "Complete 5-day course"),
                ("Acetaminophen", "650 mg", "PO", "PRN q6h", "Active", "Dr. Maya Lin, MD", 50, "For temp > 38.0 C or pain"),
            ],
            "labs": [
                ("CBC with Differential", "Hematology", "Routine", "Resulted", "WBC 13.8 x10^9/L", "4.0-11.0 x10^9/L", "High", "Dr. Maya Lin, MD", 50, 48),
                ("Chest X-Ray (PA/Lat)", "Imaging", "Urgent", "Resulted", "RLL patchy consolidation", "No acute opacity", "High", "Dr. Maya Lin, MD", 51, 49),
                ("Blood Culture x2", "Microbiology", "Routine", "In Progress", "", "No growth at 48h", None, "Dr. Maya Lin, MD", 50, None),
            ],
        },
        {
            "mrn": "MRN-2026-0003",
            "full_name": "Priya Nair",
            "dob": "1994-07-29",
            "sex": "Female",
            "blood_type": "B+",
            "phone": "555-0129",
            "emergency_contact": "Rohan Nair (Brother) · 555-0130",
            "status": "Observation",
            "department": "Emergency",
            "room_bed": "102-A",
            "attending": "Dr. Hannah Brooks, MD",
            "allergies": [],
            "chief_complaint": "Acute asthma exacerbation after pollen exposure",
            "admitted_at": iso_hours_ago(9),
            "vitals": [
                (8.5, "RN Carla Gomez", 36.7, 114, 128, 78, 26, 91, 2, "Moderate wheezing on arrival"),
                (6, "RN Carla Gomez", 36.8, 102, 124, 76, 22, 95, 1, "After 2nd nebulizer"),
                (3, "RN Carla Gomez", 36.7, 94, 120, 74, 19, 97, 0, "Minimal end-expiratory wheeze"),
                (1, "RN Carla Gomez", 36.6, 86, 118, 72, 17, 98, 0, "Peak flow 85% baseline"),
            ],
            "notes": [
                (
                    "Consult",
                    "ED Observation Re-evaluation",
                    "Breathing feels nearly back to baseline. Speaking in full sentences.",
                    "Lungs mostly clear with faint scattered wheeze. SpO2 98% on room air.",
                    "Improving acute asthma exacerbation.",
                    "One final observation check in 2 hours; likely discharge with prednisone taper.",
                    "Dr. Hannah Brooks, MD",
                    2.5,
                ),
            ],
            "meds": [
                ("Albuterol", "2.5 mg", "Inhaled", "q4h PRN", "Active", "Dr. Hannah Brooks, MD", 8.5, "Nebulized via mouthpiece"),
                ("Prednisone", "40 mg", "PO", "Daily", "Active", "Dr. Hannah Brooks, MD", 8, "5-day burst"),
            ],
            "labs": [
                ("Venous Blood Gas", "Chemistry", "Urgent", "Resulted", "pH 7.38, pCO2 41", "pH 7.35-7.45", "Normal", "Dr. Hannah Brooks, MD", 8, 7.2),
            ],
        },
        {
            "mrn": "MRN-2026-0004",
            "full_name": "Arthur Pendelton",
            "dob": "1949-01-18",
            "sex": "Male",
            "blood_type": "AB-",
            "phone": "555-0188",
            "emergency_contact": "Clara Pendelton (Daughter) · 555-0189",
            "status": "Admitted",
            "department": "Orthopedics",
            "room_bed": "501-A",
            "attending": "Dr. Maya Lin, MD",
            "allergies": [{"substance": "NSAID", "severity": "Moderate"}],
            "chief_complaint": "Post-op Day 1 right total knee arthroplasty",
            "admitted_at": iso_hours_ago(36),
            "vitals": [
                (30, "RN Carla Gomez", 36.4, 72, 126, 70, 15, 97, 5, "PACU arrival"),
                (20, "RN Carla Gomez", 36.8, 78, 130, 74, 16, 98, 4, "Tolerated clears"),
                (10, "RN Carla Gomez", 36.9, 80, 128, 72, 16, 97, 3, "Walked 40 ft with PT"),
                (2, "RN Carla Gomez", 36.8, 75, 124, 70, 15, 98, 2, "Dressing clean, dry, intact"),
            ],
            "notes": [
                (
                    "Progress",
                    "POD 1 Ortho/Medicine Co-Management",
                    "Pain well controlled with scheduled acetaminophen. No numbness in toes.",
                    "Incision intact, mild expected swelling, intact distal pulses and sensation.",
                    "Recovering appropriately post right TKA.",
                    "Continue PT twice daily, DVT prophylaxis with enoxaparin, plan discharge POD 2.",
                    "Dr. Maya Lin, MD",
                    5,
                ),
            ],
            "meds": [
                ("Enoxaparin", "40 mg", "SC", "Daily", "Active", "Dr. Maya Lin, MD", 28, "DVT prophylaxis"),
                ("Acetaminophen", "1000 mg", "PO", "q8h", "Active", "Dr. Maya Lin, MD", 30, "Multimodal pain plan — avoid NSAIDs"),
                ("Cefazolin", "2 g", "IV", "q8h", "Completed", "Dr. Maya Lin, MD", 36, "Peri-op prophylaxis completed"),
            ],
            "labs": [
                ("Hemoglobin / Hematocrit", "Hematology", "Routine", "Resulted", "Hgb 10.6 g/dL", "13.5-17.5 g/dL", "Low", "Dr. Maya Lin, MD", 18, 16),
                ("Basic Metabolic Panel", "Chemistry", "Routine", "Ordered", "", "Normal electrolytes", None, "Dr. Maya Lin, MD", 2, None),
            ],
        },
        {
            "mrn": "MRN-2026-0005",
            "full_name": "Noah Kowalski",
            "dob": "2018-09-14",
            "sex": "Male",
            "blood_type": "O-",
            "phone": "555-0161",
            "emergency_contact": "Anna Kowalski (Mother) · 555-0162",
            "status": "Admitted",
            "department": "Pediatrics",
            "room_bed": "401-A",
            "attending": "Dr. Maya Lin, MD",
            "allergies": [{"substance": "Latex", "severity": "Severe"}],
            "chief_complaint": "Moderate dehydration secondary to viral gastroenteritis",
            "admitted_at": iso_hours_ago(19),
            "vitals": [
                (18, "RN Carla Gomez", 37.8, 128, 96, 60, 22, 98, 2, "Dry mucous membranes"),
                (12, "RN Carla Gomez", 37.4, 118, 98, 62, 20, 99, 1, "IV fluids started"),
                (6, "RN Carla Gomez", 37.0, 108, 100, 62, 20, 99, 0, "Keeping down oral rehydration"),
                (2, "RN Carla Gomez", 36.8, 102, 100, 64, 18, 99, 0, "Active, good urine output"),
            ],
            "notes": [
                (
                    "Nursing",
                    "Pediatric Hydration Check",
                    "No emesis in past 10 hours. Drank 180 mL electrolyte solution.",
                    "Moist mucous membranes, cap refill < 2 sec. Latex-free precautions maintained.",
                    "Rehydration progressing steadily.",
                    "Monitor next void; anticipate discharge review this afternoon.",
                    "RN Carla Gomez",
                    2.5,
                ),
            ],
            "meds": [
                ("Ondansetron", "2 mg", "PO", "PRN q8h", "Active", "Dr. Maya Lin, MD", 18, "For nausea/vomiting"),
                ("0.9% Sodium Chloride", "500 mL", "IV", "Daily", "Hold", "Dr. Maya Lin, MD", 18, "Heplocked — tolerating PO"),
            ],
            "labs": [
                ("Basic Metabolic Panel", "Chemistry", "Routine", "Resulted", "Na 137, K+ 3.9, HCO3 22", "Normal range", "Normal", "Dr. Maya Lin, MD", 17, 15.5),
            ],
        },
        {
            "mrn": "MRN-2026-0006",
            "full_name": "Simone Baptiste",
            "dob": "1972-12-05",
            "sex": "Female",
            "blood_type": "A-",
            "phone": "555-0115",
            "emergency_contact": "Jean Baptiste (Spouse) · 555-0116",
            "status": "Admitted",
            "department": "General Medicine",
            "room_bed": "202-B",
            "attending": "Dr. Arjun Patel, DO",
            "allergies": [{"substance": "Contrast", "severity": "Moderate"}],
            "chief_complaint": "Poorly controlled Type 2 diabetes with mild DKA",
            "admitted_at": iso_hours_ago(24),
            "vitals": [
                (23, "RN Carla Gomez", 37.1, 102, 114, 70, 22, 98, 1, "Anion gap elevated on intake"),
                (16, "RN Carla Gomez", 36.9, 92, 118, 72, 18, 99, 0, "Gap closing"),
                (8, "RN Carla Gomez", 36.8, 84, 122, 74, 17, 99, 0, "Transitioned to SC insulin"),
                (2, "RN Carla Gomez", 36.7, 79, 120, 74, 16, 99, 0, "Glucose 164 mg/dL"),
            ],
            "notes": [
                (
                    "Progress",
                    "Endocrine Follow-up",
                    "Feeling much clearer today, eating diabetic diet.",
                    "Anion gap closed at 9. Blood glucose ranging 148–176 mg/dL.",
                    "Mild DKA resolved; transitioning home regimen.",
                    "Diabetes educator consult requested prior to discharge.",
                    "Dr. Arjun Patel, DO",
                    4,
                ),
            ],
            "meds": [
                ("Insulin Glargine", "22 units", "SC", "QHS", "Active", "Dr. Arjun Patel, DO", 10, "Basal insulin"),
                ("Insulin Lispro", "4 units", "SC", "BID", "Active", "Dr. Arjun Patel, DO", 10, "Sliding scale meal coverage"),
                ("Metformin", "500 mg", "PO", "BID", "Hold", "Dr. Arjun Patel, DO", 23, "Resume once renal function stable"),
            ],
            "labs": [
                ("Serum Glucose", "Chemistry", "Urgent", "Resulted", "164 mg/dL", "70-110 mg/dL", "High", "Dr. Arjun Patel, DO", 4, 3),
                ("HbA1c", "Chemistry", "Routine", "Ordered", "", "< 5.7%", None, "Dr. Arjun Patel, DO", 16, None),
            ],
        },
        {
            "mrn": "MRN-2026-0007",
            "full_name": "David Okafor",
            "dob": "1981-03-22",
            "sex": "Male",
            "blood_type": "O+",
            "phone": "555-0155",
            "emergency_contact": "Tomi Okafor (Sister) · 555-0156",
            "status": "Outpatient",
            "department": "Cardiology",
            "room_bed": "",
            "attending": "Dr. Arjun Patel, DO",
            "allergies": [],
            "chief_complaint": "Routine hypertension medication follow-up",
            "admitted_at": iso_hours_ago(3),
            "vitals": [
                (2.5, "RN Carla Gomez", 36.6, 68, 128, 78, 14, 99, 0, "Clinic visit seated BP"),
            ],
            "notes": [
                (
                    "Progress",
                    "Outpatient Cardiology Clinic",
                    "Adherent to lisinopril with home readings averaging 126/78. No dizziness.",
                    "BP 128/78, HR 68 regular. No peripheral edema.",
                    "Hypertension well controlled.",
                    "Continue current regimen; recheck lipids and BMP in 6 months.",
                    "Dr. Arjun Patel, DO",
                    2,
                ),
            ],
            "meds": [
                ("Lisinopril", "10 mg", "PO", "Daily", "Active", "Dr. Arjun Patel, DO", 720, "Morning dose"),
            ],
            "labs": [
                ("Lipid Panel", "Chemistry", "Routine", "Resulted", "LDL 96 mg/dL", "< 100 mg/dL", "Normal", "Dr. Arjun Patel, DO", 24, 18),
            ],
        },
        {
            "mrn": "MRN-2026-0008",
            "full_name": "Margaret Holloway",
            "dob": "1965-08-09",
            "sex": "Female",
            "blood_type": "B-",
            "phone": "555-0108",
            "emergency_contact": "Thomas Holloway (Spouse) · 555-0109",
            "status": "Discharged",
            "department": "General Medicine",
            "room_bed": "",
            "attending": "Dr. Maya Lin, MD",
            "allergies": [{"substance": "Opioid", "severity": "Mild"}],
            "chief_complaint": "Uncomplicated pyelonephritis — resolved",
            "admitted_at": iso_hours_ago(96),
            "discharged_at": iso_hours_ago(20),
            "discharge_summary": "Completed 72h inpatient stabilization with rapid defervescence. Discharged home on oral cephalexin x7 days with PCP follow-up in 1 week.",
            "vitals": [
                (94, "RN Carla Gomez", 38.7, 102, 118, 70, 20, 97, 5, "ED intake"),
                (48, "RN Carla Gomez", 37.3, 82, 122, 74, 16, 98, 2, "Flank pain eased"),
                (22, "RN Carla Gomez", 36.7, 74, 120, 74, 15, 99, 0, "Discharge vitals stable"),
            ],
            "notes": [
                (
                    "Discharge",
                    "Discharge Summary — Pyelonephritis",
                    "Fever and flank pain completely resolved. Tolerating PO liquids and solids.",
                    "Discharge vitals normal; CVAT negative.",
                    "Resolved uncomplicated pyelonephritis.",
                    "Oral cephalexin 500 mg BID x7 days. Return precautions reviewed.",
                    "Dr. Maya Lin, MD",
                    20,
                ),
            ],
            "meds": [
                ("Cephalexin", "500 mg", "PO", "BID", "Active", "Dr. Maya Lin, MD", 20, "7-day outpatient finish"),
                ("Ceftriaxone", "1 g", "IV", "Daily", "Completed", "Dr. Maya Lin, MD", 94, "Inpatient course complete"),
            ],
            "labs": [
                ("Urine Culture", "Microbiology", "Routine", "Resulted", "E. coli susceptible to cephalexin", "No growth", "High", "Dr. Maya Lin, MD", 94, 46),
            ],
        },
    ]

    for p in demo_patients:
        created = p["admitted_at"]
        updated = p.get("discharged_at") or iso_hours_ago(1)
        cur = conn.execute(
            """
            INSERT INTO patients (
                mrn, full_name, dob, sex, blood_type, phone, emergency_contact,
                status, department, room_bed, attending, allergies_json,
                chief_complaint, admitted_at, discharged_at, discharge_summary,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                p["mrn"],
                p["full_name"],
                p["dob"],
                p["sex"],
                p["blood_type"],
                p["phone"],
                p["emergency_contact"],
                p["status"],
                p["department"],
                p["room_bed"],
                p["attending"],
                json.dumps(p["allergies"]),
                p["chief_complaint"],
                p["admitted_at"],
                p.get("discharged_at"),
                p.get("discharge_summary", ""),
                created,
                updated,
            ),
        )
        pid = cur.lastrowid

        for hrs, by, temp, hr, sbp, dbp, rr, spo2, pain, note in p["vitals"]:
            conn.execute(
                """
                INSERT INTO vitals (
                    patient_id, recorded_at, recorded_by, temp_c, hr_bpm,
                    bp_sys, bp_dia, resp_rate, spo2_pct, pain_score, note
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (pid, iso_hours_ago(hrs), by, temp, hr, sbp, dbp, rr, spo2, pain, note),
            )

        for ntype, title, subj, obj, assess, plan, author, hrs in p["notes"]:
            conn.execute(
                """
                INSERT INTO clinical_notes (
                    patient_id, note_type, title, subjective, objective,
                    assessment, plan, author, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (pid, ntype, title, subj, obj, assess, plan, author, iso_hours_ago(hrs)),
            )

        for name, dose, route, freq, status, prescriber, hrs, instr in p["meds"]:
            ended = iso_hours_ago(max(hrs - 24, 1)) if status in {"Completed", "Discontinued"} else None
            conn.execute(
                """
                INSERT INTO medications (
                    patient_id, name, dose, route, frequency, status,
                    prescriber, started_at, ended_at, instructions
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (pid, name, dose, route, freq, status, prescriber, iso_hours_ago(hrs), ended, instr),
            )

        for tname, cat, prio, status, val, ref, flag, ordered_by, o_hrs, r_hrs in p["labs"]:
            conn.execute(
                """
                INSERT INTO lab_orders (
                    patient_id, test_name, category, priority, status,
                    result_value, reference_range, abnormal_flag,
                    ordered_by, ordered_at, resulted_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    pid,
                    tname,
                    cat,
                    prio,
                    status,
                    val,
                    ref,
                    flag,
                    ordered_by,
                    iso_hours_ago(o_hrs),
                    iso_hours_ago(r_hrs) if r_hrs is not None else None,
                ),
            )

    audit_seeds = [
        (1, "RN Carla Gomez", "VITALS_RECORDED", "Elevated HR 108 bpm and SpO2 92% logged for Elena Alvarez", 1.5),
        (1, "Dr. Arjun Patel, DO", "LAB_ORDERED", "Ordered STAT Repeat Troponin I for Elena Alvarez", 1.1),
        (4, "Dr. Maya Lin, MD", "LAB_ORDERED", "Ordered Basic Metabolic Panel for Arthur Pendelton", 2.0),
        (3, "Dr. Hannah Brooks, MD", "NOTE_ADDED", "Added ED Observation Re-evaluation for Priya Nair", 2.5),
        (8, "Dr. Maya Lin, MD", "PATIENT_DISCHARGED", "Discharged Margaret Holloway home in stable condition", 20.0),
    ]
    for pid, actor, action, summary, hrs in audit_seeds:
        conn.execute(
            "INSERT INTO audit_log (patient_id, actor, action, summary, created_at) VALUES (?, ?, ?, ?, ?)",
            (pid, actor, action, summary, iso_hours_ago(hrs)),
        )


def compute_ews(vital: dict[str, Any] | None) -> dict[str, Any]:
    """Compute a simple NEWS2-inspired early warning score from latest vitals."""
    if not vital:
        return {"score": 0, "level": "No Data", "reasons": []}

    score = 0
    reasons: list[str] = []

    rr = vital.get("resp_rate")
    if rr is not None:
        if rr <= 8 or rr >= 25:
            score += 3
            reasons.append(f"RR {rr}")
        elif rr >= 21:
            score += 2
            reasons.append(f"RR {rr}")
        elif rr <= 11:
            score += 1
            reasons.append(f"RR {rr}")

    spo2 = vital.get("spo2_pct")
    if spo2 is not None:
        if spo2 <= 91:
            score += 3
            reasons.append(f"SpO2 {spo2}%")
        elif spo2 <= 93:
            score += 2
            reasons.append(f"SpO2 {spo2}%")
        elif spo2 <= 95:
            score += 1
            reasons.append(f"SpO2 {spo2}%")

    sbp = vital.get("bp_sys")
    if sbp is not None:
        if sbp <= 90 or sbp >= 220:
            score += 3
            reasons.append(f"SBP {sbp}")
        elif sbp <= 100:
            score += 2
            reasons.append(f"SBP {sbp}")
        elif sbp <= 110:
            score += 1
            reasons.append(f"SBP {sbp}")

    hr = vital.get("hr_bpm")
    if hr is not None:
        if hr <= 40 or hr >= 131:
            score += 3
            reasons.append(f"HR {hr}")
        elif hr >= 111:
            score += 2
            reasons.append(f"HR {hr}")
        elif hr <= 50 or hr >= 91:
            score += 1
            reasons.append(f"HR {hr}")

    temp = vital.get("temp_c")
    if temp is not None:
        if temp <= 35.0:
            score += 3
            reasons.append(f"Temp {temp}°C")
        elif temp >= 39.1:
            score += 2
            reasons.append(f"Temp {temp}°C")
        elif temp <= 36.0 or temp >= 38.1:
            score += 1
            reasons.append(f"Temp {temp}°C")

    if score >= 5:
        level = "Critical"
    elif score >= 3:
        level = "Watch"
    else:
        level = "Stable"

    return {"score": score, "level": level, "reasons": reasons}


def check_allergy_conflicts(allergies: list[dict[str, str]], med_name: str) -> list[dict[str, str]]:
    """Return any allergy entries whose substance or drug class matches the medication name."""
    lower_med = med_name.strip().lower()
    if not lower_med:
        return []
    hits: list[dict[str, str]] = []
    for entry in allergies:
        sub = str(entry.get("substance", "")).strip()
        if not sub:
            continue
        sub_l = sub.lower()
        matched = sub_l in lower_med or lower_med in sub_l
        if not matched:
            for cls, terms in ALLERGY_CLASS_MAP.items():
                if cls in sub_l or any(t in sub_l for t in terms):
                    if any(t in lower_med for t in terms):
                        matched = True
                        break
        if matched:
            hits.append({"substance": sub, "severity": entry.get("severity", "Moderate")})
    return hits


def parse_allergies(raw: Any) -> list[dict[str, str]]:
    if raw is None:
        return []
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            items = [x.strip() for x in raw.split(",") if x.strip()]
            return [{"substance": x, "severity": "Moderate"} for x in items]
    if not isinstance(raw, list):
        return []
    out: list[dict[str, str]] = []
    for item in raw:
        if isinstance(item, str) and item.strip():
            out.append({"substance": item.strip(), "severity": "Moderate"})
        elif isinstance(item, dict) and str(item.get("substance", "")).strip():
            sev = str(item.get("severity", "Moderate")).strip()
            if sev not in {"Mild", "Moderate", "Severe"}:
                sev = "Moderate"
            out.append({"substance": str(item["substance"]).strip(), "severity": sev})
    return out


def calc_age(dob: str) -> int | None:
    try:
        birth = datetime.strptime(dob, "%Y-%m-%d").date()
        today = datetime.now().date()
        return today.year - birth.year - ((today.month, today.day) < (birth.month, birth.day))
    except Exception:
        return None


def row_to_patient(row: sqlite3.Row, conn: sqlite3.Connection | None = None, include_summary: bool = True) -> dict[str, Any]:
    allergies = parse_allergies(row["allergies_json"])
    data: dict[str, Any] = {
        "id": row["id"],
        "mrn": row["mrn"],
        "full_name": row["full_name"],
        "dob": row["dob"],
        "age": calc_age(row["dob"]),
        "sex": row["sex"],
        "blood_type": row["blood_type"],
        "phone": row["phone"],
        "emergency_contact": row["emergency_contact"],
        "status": row["status"],
        "department": row["department"],
        "room_bed": row["room_bed"],
        "attending": row["attending"],
        "allergies": allergies,
        "chief_complaint": row["chief_complaint"],
        "admitted_at": row["admitted_at"],
        "discharged_at": row["discharged_at"],
        "discharge_summary": row["discharge_summary"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }
    if include_summary and conn is not None:
        vrow = conn.execute(
            "SELECT * FROM vitals WHERE patient_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1",
            (row["id"],),
        ).fetchone()
        latest_vitals = dict(vrow) if vrow else None
        data["latest_vitals"] = latest_vitals
        data["ews"] = compute_ews(latest_vitals)
        data["active_meds_count"] = conn.execute(
            "SELECT COUNT(*) FROM medications WHERE patient_id = ? AND status = 'Active'",
            (row["id"],),
        ).fetchone()[0]
        data["pending_labs_count"] = conn.execute(
            "SELECT COUNT(*) FROM lab_orders WHERE patient_id = ? AND status IN ('Ordered', 'In Progress')",
            (row["id"],),
        ).fetchone()[0]
        data["critical_labs_count"] = conn.execute(
            "SELECT COUNT(*) FROM lab_orders WHERE patient_id = ? AND status = 'Resulted' AND abnormal_flag = 'Critical'",
            (row["id"],),
        ).fetchone()[0]
    return data


def log_audit(conn: sqlite3.Connection, patient_id: int | None, actor: str, action: str, summary: str) -> None:
    conn.execute(
        "INSERT INTO audit_log (patient_id, actor, action, summary, created_at) VALUES (?, ?, ?, ?, ?)",
        (patient_id, actor.strip() or "System", action, summary, now_iso()),
    )


def generate_mrn(conn: sqlite3.Connection) -> str:
    year = datetime.now().year
    row = conn.execute("SELECT MAX(id) FROM patients").fetchone()
    seq = (row[0] or 0) + 1
    while True:
        candidate = f"MRN-{year}-{seq:04d}"
        exists = conn.execute("SELECT 1 FROM patients WHERE mrn = ?", (candidate,)).fetchone()
        if not exists:
            return candidate
        seq += 1


def clean_str(val: Any, max_len: int = 500) -> str:
    if val is None:
        return ""
    return str(val).strip()[:max_len]


def parse_opt_int(val: Any, name: str, lo: int, hi: int) -> int | None:
    if val is None or val == "":
        return None
    try:
        n = int(val)
    except (TypeError, ValueError):
        raise ValueError(f"{name} must be a whole number.")
    if n < lo or n > hi:
        raise ValueError(f"{name} must be between {lo} and {hi}.")
    return n


def parse_opt_float(val: Any, name: str, lo: float, hi: float) -> float | None:
    if val is None or val == "":
        return None
    try:
        n = round(float(val), 1)
    except (TypeError, ValueError):
        raise ValueError(f"{name} must be a valid number.")
    if n < lo or n > hi:
        raise ValueError(f"{name} must be between {lo} and {hi}.")
    return n


def ensure_bed_available(conn: sqlite3.Connection, room_bed: str, status: str, exclude_id: int | None = None) -> None:
    if not room_bed or status in {"Discharged", "Outpatient"}:
        return
    if exclude_id is None:
        row = conn.execute(
            "SELECT full_name FROM patients WHERE room_bed = ? AND status IN ('Admitted', 'Observation')",
            (room_bed,),
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT full_name FROM patients WHERE room_bed = ? AND status IN ('Admitted', 'Observation') AND id != ?",
            (room_bed, exclude_id),
        ).fetchone()
    if row:
        raise ValueError(f"Bed {room_bed} is already occupied by {row['full_name']}.")


class EHRHandler(BaseHTTPRequestHandler):
    server_version = "WardlineEHR/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        # Keep console output crisp and readable.
        print(f"[EHR] {self.address_string()} - {fmt % args}")

    def send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        if length > 2_000_000:
            raise ValueError("Payload too large.")
        raw = self.rfile.read(length).decode("utf-8")
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object.")
        return data

    def actor_header(self, body: dict[str, Any] | None = None) -> str:
        hdr = unquote(self.headers.get("X-EHR-Actor", "")).strip()
        if hdr:
            return hdr[:100]
        if body and body.get("actor"):
            return clean_str(body.get("actor"), 100)
        return CLINICIANS[0]["name"]

    def serve_static(self, rel_path: str) -> None:
        if rel_path in ("", "/"):
            rel_path = "index.html"
        rel_path = rel_path.lstrip("/")
        candidate = (STATIC_DIR / rel_path).resolve()
        if not candidate.is_relative_to(STATIC_DIR.resolve()) or not candidate.is_file():
            # SPA fallback for client routes without extension
            if "." not in Path(rel_path).name:
                candidate = (STATIC_DIR / "index.html").resolve()
            else:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
                return

        content_type, _ = mimetypes.guess_type(str(candidate))
        if candidate.suffix == ".js":
            content_type = "application/javascript; charset=utf-8"
        elif candidate.suffix == ".css":
            content_type = "text/css; charset=utf-8"
        elif candidate.suffix == ".html":
            content_type = "text/html; charset=utf-8"
        elif content_type is None:
            content_type = "application/octet-stream"

        data = candidate.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache" if candidate.suffix in {".html", ".js", ".css"} else "max-age=3600")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if not path.startswith("/api/"):
            self.serve_static(path)
            return

        try:
            with get_conn() as conn:
                if path == "/api/health":
                    self.send_json(HTTPStatus.OK, {"status": "ok"})
                    return

                if path == "/api/meta":
                    self.send_json(
                        HTTPStatus.OK,
                        {
                            "departments": DEPARTMENTS,
                            "beds": HOSPITAL_BEDS,
                            "clinicians": CLINICIANS,
                            "statuses": sorted(VALID_STATUSES),
                            "blood_types": sorted(VALID_BLOOD),
                            "note_types": sorted(VALID_NOTE_TYPES),
                            "routes": sorted(VALID_ROUTES),
                            "lab_categories": sorted(VALID_LAB_CATEGORIES),
                            "lab_priorities": ["Routine", "Urgent", "STAT"],
                        },
                    )
                    return

                if path == "/api/dashboard":
                    self.handle_dashboard(conn)
                    return

                if path == "/api/patients":
                    self.handle_list_patients(conn, qs)
                    return

                if path == "/api/patients/export.csv":
                    self.handle_export_csv(conn)
                    return

                if path == "/api/beds":
                    self.handle_beds(conn)
                    return

                if path == "/api/labs":
                    self.handle_list_labs(conn, qs)
                    return

                if path == "/api/audit":
                    limit = min(int(qs.get("limit", ["60"])[0]), 200)
                    rows = conn.execute(
                        """
                        SELECT a.*, p.full_name AS patient_name, p.mrn AS patient_mrn
                        FROM audit_log a
                        LEFT JOIN patients p ON p.id = a.patient_id
                        ORDER BY a.created_at DESC, a.id DESC
                        LIMIT ?
                        """,
                        (limit,),
                    ).fetchall()
                    self.send_json(HTTPStatus.OK, {"items": [dict(r) for r in rows]})
                    return

                m = re.fullmatch(r"/api/patients/(\d+)", path)
                if m:
                    self.handle_get_patient(conn, int(m.group(1)))
                    return

                m = re.fullmatch(r"/api/patients/(\d+)/export\.json", path)
                if m:
                    pid = int(m.group(1))
                    detail = self.build_patient_detail(conn, pid)
                    if not detail:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
                        return
                    body = json.dumps(detail, indent=2).encode("utf-8")
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header(
                        "Content-Disposition",
                        f'attachment; filename="{detail["patient"]["mrn"]}.json"',
                    )
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found"})
        except ValueError as exc:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except Exception as exc:
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Server error: {exc}"})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            body = self.read_json_body()
            actor = self.actor_header(body)
            with get_conn() as conn:
                if path == "/api/patients":
                    self.handle_create_patient(conn, body, actor)
                    return

                m = re.fullmatch(r"/api/patients/(\d+)/vitals", path)
                if m:
                    self.handle_add_vitals(conn, int(m.group(1)), body, actor)
                    return

                m = re.fullmatch(r"/api/patients/(\d+)/notes", path)
                if m:
                    self.handle_add_note(conn, int(m.group(1)), body, actor)
                    return

                m = re.fullmatch(r"/api/patients/(\d+)/medications", path)
                if m:
                    self.handle_add_med(conn, int(m.group(1)), body, actor)
                    return

                m = re.fullmatch(r"/api/patients/(\d+)/labs", path)
                if m:
                    self.handle_add_lab(conn, int(m.group(1)), body, actor)
                    return

                m = re.fullmatch(r"/api/patients/(\d+)/discharge", path)
                if m:
                    self.handle_discharge_patient(conn, int(m.group(1)), body, actor)
                    return

                m = re.fullmatch(r"/api/patients/(\d+)/readmit", path)
                if m:
                    self.handle_readmit_patient(conn, int(m.group(1)), body, actor)
                    return

                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found"})
        except json.JSONDecodeError:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body"})
        except ValueError as exc:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except sqlite3.IntegrityError as exc:
            self.send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except Exception as exc:
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Server error: {exc}"})

    def do_PATCH(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            body = self.read_json_body()
            actor = self.actor_header(body)
            with get_conn() as conn:
                m = re.fullmatch(r"/api/patients/(\d+)", path)
                if m:
                    self.handle_update_patient(conn, int(m.group(1)), body, actor)
                    return

                m = re.fullmatch(r"/api/medications/(\d+)", path)
                if m:
                    self.handle_update_med(conn, int(m.group(1)), body, actor)
                    return

                m = re.fullmatch(r"/api/labs/(\d+)", path)
                if m:
                    self.handle_update_lab(conn, int(m.group(1)), body, actor)
                    return

                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found"})
        except json.JSONDecodeError:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body"})
        except ValueError as exc:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except sqlite3.IntegrityError as exc:
            self.send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except Exception as exc:
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Server error: {exc}"})

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            actor = self.actor_header()
            with get_conn() as conn:
                m = re.fullmatch(r"/api/patients/(\d+)", path)
                if m:
                    pid = int(m.group(1))
                    row = conn.execute("SELECT full_name, mrn FROM patients WHERE id = ?", (pid,)).fetchone()
                    if not row:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
                        return
                    conn.execute("DELETE FROM patients WHERE id = ?", (pid,))
                    log_audit(conn, None, actor, "PATIENT_DELETED", f"Removed chart {row['mrn']} ({row['full_name']})")
                    self.send_json(HTTPStatus.OK, {"deleted": pid})
                    return

                m = re.fullmatch(r"/api/notes/(\d+)", path)
                if m:
                    nid = int(m.group(1))
                    row = conn.execute("SELECT patient_id, title FROM clinical_notes WHERE id = ?", (nid,)).fetchone()
                    if not row:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Note not found"})
                        return
                    conn.execute("DELETE FROM clinical_notes WHERE id = ?", (nid,))
                    log_audit(conn, row["patient_id"], actor, "NOTE_DELETED", f"Deleted note '{row['title']}'")
                    self.send_json(HTTPStatus.OK, {"deleted": nid})
                    return

                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found"})
        except Exception as exc:
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Server error: {exc}"})

    # ---------- Read Handlers ----------

    def handle_dashboard(self, conn: sqlite3.Connection) -> None:
        rows = conn.execute("SELECT * FROM patients ORDER BY updated_at DESC").fetchall()
        patients = [row_to_patient(r, conn, include_summary=True) for r in rows]

        counts = {
            "total": len(patients),
            "admitted": sum(1 for p in patients if p["status"] == "Admitted"),
            "observation": sum(1 for p in patients if p["status"] == "Observation"),
            "outpatient": sum(1 for p in patients if p["status"] == "Outpatient"),
            "discharged": sum(1 for p in patients if p["status"] == "Discharged"),
            "beds_total": len(HOSPITAL_BEDS),
            "beds_occupied": sum(1 for p in patients if p["status"] in {"Admitted", "Observation"} and p["room_bed"]),
        }
        pending_labs = conn.execute(
            "SELECT COUNT(*) FROM lab_orders WHERE status IN ('Ordered', 'In Progress')"
        ).fetchone()[0]
        critical_labs = conn.execute(
            "SELECT COUNT(*) FROM lab_orders WHERE status = 'Resulted' AND abnormal_flag = 'Critical'"
        ).fetchone()[0]
        counts["pending_labs"] = pending_labs
        counts["critical_labs"] = critical_labs

        alerts = []
        for p in patients:
            if p["status"] in {"Admitted", "Observation"}:
                if p["ews"]["level"] in {"Critical", "Watch"}:
                    alerts.append(
                        {
                            "kind": "ews",
                            "severity": p["ews"]["level"],
                            "patient_id": p["id"],
                            "patient_name": p["full_name"],
                            "mrn": p["mrn"],
                            "room_bed": p["room_bed"],
                            "message": f"EWS {p['ews']['score']} ({', '.join(p['ews']['reasons'])})",
                        }
                    )
        crit_rows = conn.execute(
            """
            SELECT l.*, p.full_name, p.mrn, p.room_bed
            FROM lab_orders l
            JOIN patients p ON p.id = l.patient_id
            WHERE l.status = 'Resulted' AND l.abnormal_flag = 'Critical'
            ORDER BY l.resulted_at DESC
            LIMIT 8
            """
        ).fetchall()
        for r in crit_rows:
            alerts.append(
                {
                    "kind": "lab",
                    "severity": "Critical",
                    "patient_id": r["patient_id"],
                    "patient_name": r["full_name"],
                    "mrn": r["mrn"],
                    "room_bed": r["room_bed"],
                    "message": f"Critical Lab: {r['test_name']} = {r['result_value']} (ref {r['reference_range']})",
                }
            )

        dept_summary = []
        for dept in DEPARTMENTS:
            dept_beds = [b for b in HOSPITAL_BEDS if b["department"] == dept]
            occ = sum(
                1
                for p in patients
                if p["department"] == dept and p["status"] in {"Admitted", "Observation"}
            )
            dept_summary.append({"department": dept, "occupied": occ, "capacity": len(dept_beds)})

        recent_audit = [
            dict(r)
            for r in conn.execute(
                """
                SELECT a.*, p.full_name AS patient_name, p.mrn AS patient_mrn
                FROM audit_log a
                LEFT JOIN patients p ON p.id = a.patient_id
                ORDER BY a.created_at DESC, a.id DESC
                LIMIT 10
                """
            ).fetchall()
        ]

        priority_labs = [
            dict(r)
            for r in conn.execute(
                """
                SELECT l.*, p.full_name AS patient_name, p.mrn AS patient_mrn, p.room_bed
                FROM lab_orders l
                JOIN patients p ON p.id = l.patient_id
                WHERE l.status IN ('Ordered', 'In Progress')
                ORDER BY CASE l.priority WHEN 'STAT' THEN 0 WHEN 'Urgent' THEN 1 ELSE 2 END, l.ordered_at ASC
                LIMIT 8
                """
            ).fetchall()
        ]

        self.send_json(
            HTTPStatus.OK,
            {
                "counts": counts,
                "alerts": alerts,
                "departments": dept_summary,
                "priority_labs": priority_labs,
                "recent_audit": recent_audit,
                "patients": [p for p in patients if p["status"] in {"Admitted", "Observation"}],
            },
        )

    def handle_list_patients(self, conn: sqlite3.Connection, qs: dict[str, list[str]]) -> None:
        q = (qs.get("q", [""])[0] or "").strip()
        status = (qs.get("status", [""])[0] or "").strip()
        department = (qs.get("department", [""])[0] or "").strip()

        clauses = []
        params: list[Any] = []
        if status and status != "All":
            clauses.append("status = ?")
            params.append(status)
        if department and department != "All":
            clauses.append("department = ?")
            params.append(department)
        if q:
            like = f"%{q}%"
            clauses.append(
                "(full_name LIKE ? OR mrn LIKE ? OR room_bed LIKE ? OR chief_complaint LIKE ? OR allergies_json LIKE ? OR department LIKE ?)"
            )
            params.extend([like, like, like, like, like, like])

        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"""
            SELECT * FROM patients
            {where}
            ORDER BY
              CASE status WHEN 'Admitted' THEN 0 WHEN 'Observation' THEN 1 WHEN 'Outpatient' THEN 2 ELSE 3 END,
              updated_at DESC
        """
        rows = conn.execute(sql, params).fetchall()
        items = [row_to_patient(r, conn, include_summary=True) for r in rows]
        self.send_json(HTTPStatus.OK, {"items": items, "total": len(items)})

    def build_patient_detail(self, conn: sqlite3.Connection, pid: int) -> dict[str, Any] | None:
        row = conn.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
        if not row:
            return None
        patient = row_to_patient(row, conn, include_summary=True)
        vitals = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM vitals WHERE patient_id = ? ORDER BY recorded_at DESC, id DESC",
                (pid,),
            ).fetchall()
        ]
        notes = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM clinical_notes WHERE patient_id = ? ORDER BY created_at DESC, id DESC",
                (pid,),
            ).fetchall()
        ]
        meds = [
            dict(r)
            for r in conn.execute(
                """
                SELECT * FROM medications WHERE patient_id = ?
                ORDER BY CASE status WHEN 'Active' THEN 0 WHEN 'Hold' THEN 1 WHEN 'Completed' THEN 2 ELSE 3 END, started_at DESC
                """,
                (pid,),
            ).fetchall()
        ]
        labs = [
            dict(r)
            for r in conn.execute(
                """
                SELECT * FROM lab_orders WHERE patient_id = ?
                ORDER BY CASE status WHEN 'Ordered' THEN 0 WHEN 'In Progress' THEN 1 WHEN 'Resulted' THEN 2 ELSE 3 END, ordered_at DESC
                """,
                (pid,),
            ).fetchall()
        ]
        audit = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM audit_log WHERE patient_id = ? ORDER BY created_at DESC, id DESC LIMIT 40",
                (pid,),
            ).fetchall()
        ]
        return {
            "patient": patient,
            "vitals": vitals,
            "notes": notes,
            "medications": meds,
            "labs": labs,
            "audit": audit,
        }

    def handle_get_patient(self, conn: sqlite3.Connection, pid: int) -> None:
        detail = self.build_patient_detail(conn, pid)
        if not detail:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
            return
        self.send_json(HTTPStatus.OK, detail)

    def handle_beds(self, conn: sqlite3.Connection) -> None:
        occ_rows = conn.execute(
            "SELECT * FROM patients WHERE status IN ('Admitted', 'Observation') AND room_bed != ''"
        ).fetchall()
        by_bed = {r["room_bed"]: row_to_patient(r, conn, include_summary=True) for r in occ_rows}
        beds = []
        for bed in HOSPITAL_BEDS:
            entry = dict(bed)
            entry["patient"] = by_bed.get(bed["room_bed"])
            beds.append(entry)
        self.send_json(HTTPStatus.OK, {"beds": beds})

    def handle_list_labs(self, conn: sqlite3.Connection, qs: dict[str, list[str]]) -> None:
        status = (qs.get("status", [""])[0] or "").strip()
        priority = (qs.get("priority", [""])[0] or "").strip()
        clauses = []
        params: list[Any] = []
        if status == "Pending":
            clauses.append("l.status IN ('Ordered', 'In Progress')")
        elif status and status != "All":
            clauses.append("l.status = ?")
            params.append(status)
        if priority and priority != "All":
            clauses.append("l.priority = ?")
            params.append(priority)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = conn.execute(
            f"""
            SELECT l.*, p.full_name AS patient_name, p.mrn AS patient_mrn, p.room_bed, p.department
            FROM lab_orders l
            JOIN patients p ON p.id = l.patient_id
            {where}
            ORDER BY
              CASE l.status WHEN 'Ordered' THEN 0 WHEN 'In Progress' THEN 1 WHEN 'Resulted' THEN 2 ELSE 3 END,
              CASE l.priority WHEN 'STAT' THEN 0 WHEN 'Urgent' THEN 1 ELSE 2 END,
              l.ordered_at DESC
            """,
            params,
        ).fetchall()
        self.send_json(HTTPStatus.OK, {"items": [dict(r) for r in rows]})

    def handle_export_csv(self, conn: sqlite3.Connection) -> None:
        rows = conn.execute("SELECT * FROM patients ORDER BY mrn ASC").fetchall()
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(
            [
                "MRN",
                "Full Name",
                "DOB",
                "Sex",
                "Blood Type",
                "Status",
                "Department",
                "Room/Bed",
                "Attending",
                "Allergies",
                "Chief Complaint",
                "Phone",
                "Emergency Contact",
                "Admitted At",
                "Discharged At",
            ]
        )
        for r in rows:
            allergies = "; ".join(f"{a['substance']} ({a['severity']})" for a in parse_allergies(r["allergies_json"]))
            writer.writerow(
                [
                    r["mrn"],
                    r["full_name"],
                    r["dob"],
                    r["sex"],
                    r["blood_type"],
                    r["status"],
                    r["department"],
                    r["room_bed"],
                    r["attending"],
                    allergies,
                    r["chief_complaint"],
                    r["phone"],
                    r["emergency_contact"],
                    r["admitted_at"] or "",
                    r["discharged_at"] or "",
                ]
            )
        data = buf.getvalue().encode("utf-8")
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", 'attachment; filename="wardline-patients.csv"')
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # ---------- Write Handlers ----------

    def handle_create_patient(self, conn: sqlite3.Connection, body: dict[str, Any], actor: str) -> None:
        full_name = clean_str(body.get("full_name"), 120)
        dob = clean_str(body.get("dob"), 10)
        if not full_name:
            raise ValueError("Full name is required.")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", dob):
            raise ValueError("Date of birth must be in YYYY-MM-DD format.")
        sex = clean_str(body.get("sex") or "Female", 20)
        if sex not in VALID_SEX:
            raise ValueError("Invalid sex value.")
        blood_type = clean_str(body.get("blood_type") or "Unknown", 10)
        if blood_type not in VALID_BLOOD:
            raise ValueError("Invalid blood type.")
        status = clean_str(body.get("status") or "Admitted", 20)
        if status not in VALID_STATUSES:
            raise ValueError("Invalid patient status.")
        department = clean_str(body.get("department") or "General Medicine", 60)
        room_bed = clean_str(body.get("room_bed"), 20)
        if status in {"Outpatient", "Discharged"}:
            room_bed = ""
        ensure_bed_available(conn, room_bed, status)

        allergies = parse_allergies(body.get("allergies"))
        mrn = clean_str(body.get("mrn"), 30) or generate_mrn(conn)
        ts = now_iso()
        cur = conn.execute(
            """
            INSERT INTO patients (
                mrn, full_name, dob, sex, blood_type, phone, emergency_contact,
                status, department, room_bed, attending, allergies_json,
                chief_complaint, admitted_at, discharged_at, discharge_summary,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                mrn,
                full_name,
                dob,
                sex,
                blood_type,
                clean_str(body.get("phone"), 40),
                clean_str(body.get("emergency_contact"), 140),
                status,
                department,
                room_bed,
                clean_str(body.get("attending") or actor, 100),
                json.dumps(allergies),
                clean_str(body.get("chief_complaint"), 300),
                ts if status != "Discharged" else ts,
                ts if status == "Discharged" else None,
                "",
                ts,
                ts,
            ),
        )
        pid = cur.lastrowid
        loc = f" · Bed {room_bed}" if room_bed else ""
        log_audit(conn, pid, actor, "PATIENT_CREATED", f"Registered {full_name} ({mrn}, {status}{loc})")
        row = conn.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
        self.send_json(HTTPStatus.CREATED, {"patient": row_to_patient(row, conn)})

    def handle_update_patient(self, conn: sqlite3.Connection, pid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
            return

        full_name = clean_str(body.get("full_name", existing["full_name"]), 120)
        if not full_name:
            raise ValueError("Full name is required.")
        dob = clean_str(body.get("dob", existing["dob"]), 10)
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", dob):
            raise ValueError("DOB must be YYYY-MM-DD.")
        sex = clean_str(body.get("sex", existing["sex"]), 20)
        if sex not in VALID_SEX:
            raise ValueError("Invalid sex.")
        blood_type = clean_str(body.get("blood_type", existing["blood_type"]), 10)
        if blood_type not in VALID_BLOOD:
            raise ValueError("Invalid blood type.")
        status = clean_str(body.get("status", existing["status"]), 20)
        if status not in VALID_STATUSES:
            raise ValueError("Invalid status.")
        department = clean_str(body.get("department", existing["department"]), 60)
        room_bed = clean_str(body.get("room_bed", existing["room_bed"]), 20)
        if status in {"Outpatient", "Discharged"}:
            room_bed = ""
        ensure_bed_available(conn, room_bed, status, exclude_id=pid)
        allergies = parse_allergies(body["allergies"]) if "allergies" in body else parse_allergies(existing["allergies_json"])
        ts = now_iso()

        conn.execute(
            """
            UPDATE patients SET
                full_name = ?, dob = ?, sex = ?, blood_type = ?, phone = ?,
                emergency_contact = ?, status = ?, department = ?, room_bed = ?,
                attending = ?, allergies_json = ?, chief_complaint = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                full_name,
                dob,
                sex,
                blood_type,
                clean_str(body.get("phone", existing["phone"]), 40),
                clean_str(body.get("emergency_contact", existing["emergency_contact"]), 140),
                status,
                department,
                room_bed,
                clean_str(body.get("attending", existing["attending"]), 100),
                json.dumps(allergies),
                clean_str(body.get("chief_complaint", existing["chief_complaint"]), 300),
                ts,
                pid,
            ),
        )
        log_audit(conn, pid, actor, "PATIENT_UPDATED", f"Updated demographics/location for {full_name}")
        row = conn.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
        self.send_json(HTTPStatus.OK, {"patient": row_to_patient(row, conn)})

    def handle_discharge_patient(self, conn: sqlite3.Connection, pid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
            return
        summary = clean_str(body.get("discharge_summary"), 2000)
        if not summary:
            raise ValueError("Discharge summary is required.")
        ts = now_iso()
        conn.execute(
            """
            UPDATE patients SET status = 'Discharged', room_bed = '', discharged_at = ?,
                discharge_summary = ?, updated_at = ?
            WHERE id = ?
            """,
            (ts, summary, ts, pid),
        )
        conn.execute(
            """
            INSERT INTO clinical_notes (
                patient_id, note_type, title, subjective, objective, assessment, plan, author, created_at
            ) VALUES (?, 'Discharge', 'Discharge Summary', '', '', ?, '', ?, ?)
            """,
            (pid, summary, actor, ts),
        )
        log_audit(conn, pid, actor, "PATIENT_DISCHARGED", f"Discharged {existing['full_name']} ({existing['mrn']})")
        row = conn.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
        self.send_json(HTTPStatus.OK, {"patient": row_to_patient(row, conn)})

    def handle_readmit_patient(self, conn: sqlite3.Connection, pid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
            return
        status = clean_str(body.get("status") or "Admitted", 20)
        if status not in {"Admitted", "Observation", "Outpatient"}:
            raise ValueError("Invalid admission status.")
        department = clean_str(body.get("department") or existing["department"], 60)
        room_bed = clean_str(body.get("room_bed"), 20) if status != "Outpatient" else ""
        ensure_bed_available(conn, room_bed, status, exclude_id=pid)
        cc = clean_str(body.get("chief_complaint") or existing["chief_complaint"], 300)
        ts = now_iso()
        conn.execute(
            """
            UPDATE patients SET status = ?, department = ?, room_bed = ?, chief_complaint = ?,
                admitted_at = ?, discharged_at = NULL, updated_at = ?
            WHERE id = ?
            """,
            (status, department, room_bed, cc, ts, ts, pid),
        )
        loc = f" to {room_bed}" if room_bed else ""
        log_audit(conn, pid, actor, "PATIENT_ADMITTED", f"Readmitted {existing['full_name']} ({status}{loc})")
        row = conn.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
        self.send_json(HTTPStatus.OK, {"patient": row_to_patient(row, conn)})

    def handle_add_vitals(self, conn: sqlite3.Connection, pid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute("SELECT full_name FROM patients WHERE id = ?", (pid,)).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
            return
        temp = parse_opt_float(body.get("temp_c"), "Temperature (°C)", 30.0, 45.0)
        hr = parse_opt_int(body.get("hr_bpm"), "Heart rate", 20, 260)
        sbp = parse_opt_int(body.get("bp_sys"), "Systolic BP", 40, 300)
        dbp = parse_opt_int(body.get("bp_dia"), "Diastolic BP", 20, 200)
        rr = parse_opt_int(body.get("resp_rate"), "Respiratory rate", 4, 70)
        spo2 = parse_opt_int(body.get("spo2_pct"), "SpO2", 50, 100)
        pain = parse_opt_int(body.get("pain_score"), "Pain score", 0, 10)
        if all(v is None for v in (temp, hr, sbp, dbp, rr, spo2)):
            raise ValueError("Enter at least one vital sign.")
        if (sbp is None) != (dbp is None):
            raise ValueError("Enter both systolic and diastolic blood pressure.")

        ts = now_iso()
        cur = conn.execute(
            """
            INSERT INTO vitals (
                patient_id, recorded_at, recorded_by, temp_c, hr_bpm,
                bp_sys, bp_dia, resp_rate, spo2_pct, pain_score, note
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (pid, ts, actor, temp, hr, sbp, dbp, rr, spo2, pain, clean_str(body.get("note"), 300)),
        )
        conn.execute("UPDATE patients SET updated_at = ? WHERE id = ?", (ts, pid))
        vrow = dict(conn.execute("SELECT * FROM vitals WHERE id = ?", (cur.lastrowid,)).fetchone())
        ews = compute_ews(vrow)
        parts = []
        if hr is not None:
            parts.append(f"HR {hr}")
        if sbp is not None and dbp is not None:
            parts.append(f"BP {sbp}/{dbp}")
        if spo2 is not None:
            parts.append(f"SpO2 {spo2}%")
        if temp is not None:
            parts.append(f"T {temp}°C")
        log_audit(conn, pid, actor, "VITALS_RECORDED", f"{existing['full_name']}: {', '.join(parts)} (EWS {ews['score']})")
        self.send_json(HTTPStatus.CREATED, {"vital": vrow, "ews": ews})

    def handle_add_note(self, conn: sqlite3.Connection, pid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute("SELECT full_name FROM patients WHERE id = ?", (pid,)).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
            return
        note_type = clean_str(body.get("note_type") or "Progress", 30)
        if note_type not in VALID_NOTE_TYPES:
            raise ValueError("Invalid note type.")
        title = clean_str(body.get("title"), 160)
        subj = clean_str(body.get("subjective"), 3000)
        obj = clean_str(body.get("objective"), 3000)
        assess = clean_str(body.get("assessment"), 3000)
        plan = clean_str(body.get("plan"), 3000)
        if not title:
            raise ValueError("Note title is required.")
        if not any([subj, obj, assess, plan]):
            raise ValueError("Enter content in at least one SOAP section.")
        ts = now_iso()
        cur = conn.execute(
            """
            INSERT INTO clinical_notes (
                patient_id, note_type, title, subjective, objective,
                assessment, plan, author, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (pid, note_type, title, subj, obj, assess, plan, actor, ts),
        )
        conn.execute("UPDATE patients SET updated_at = ? WHERE id = ?", (ts, pid))
        log_audit(conn, pid, actor, "NOTE_ADDED", f"Added {note_type} note '{title}' for {existing['full_name']}")
        nrow = dict(conn.execute("SELECT * FROM clinical_notes WHERE id = ?", (cur.lastrowid,)).fetchone())
        self.send_json(HTTPStatus.CREATED, {"note": nrow})

    def handle_add_med(self, conn: sqlite3.Connection, pid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute("SELECT full_name, allergies_json FROM patients WHERE id = ?", (pid,)).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
            return
        name = clean_str(body.get("name"), 140)
        dose = clean_str(body.get("dose"), 60)
        route = clean_str(body.get("route") or "PO", 20)
        freq = clean_str(body.get("frequency"), 60)
        if not name or not dose or not freq:
            raise ValueError("Medication name, dose, and frequency are required.")
        if route not in VALID_ROUTES:
            raise ValueError("Invalid medication route.")

        allergies = parse_allergies(existing["allergies_json"])
        conflicts = check_allergy_conflicts(allergies, name)
        override = bool(body.get("override_allergy"))
        if conflicts and not override:
            self.send_json(
                HTTPStatus.CONFLICT,
                {
                    "error": "Allergy safety alert",
                    "allergy_conflicts": conflicts,
                },
            )
            return

        ts = now_iso()
        cur = conn.execute(
            """
            INSERT INTO medications (
                patient_id, name, dose, route, frequency, status,
                prescriber, started_at, instructions
            ) VALUES (?, ?, ?, ?, ?, 'Active', ?, ?, ?)
            """,
            (pid, name, dose, route, freq, actor, ts, clean_str(body.get("instructions"), 300)),
        )
        conn.execute("UPDATE patients SET updated_at = ? WHERE id = ?", (ts, pid))
        extra = " [ALLERGY OVERRIDE]" if conflicts else ""
        log_audit(conn, pid, actor, "MED_ORDERED", f"Ordered {name} {dose} {route} {freq} for {existing['full_name']}{extra}")
        mrow = dict(conn.execute("SELECT * FROM medications WHERE id = ?", (cur.lastrowid,)).fetchone())
        self.send_json(HTTPStatus.CREATED, {"medication": mrow, "allergy_conflicts": conflicts})

    def handle_update_med(self, conn: sqlite3.Connection, mid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute(
            """
            SELECT m.*, p.full_name FROM medications m JOIN patients p ON p.id = m.patient_id WHERE m.id = ?
            """,
            (mid,),
        ).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Medication order not found"})
            return
        status = clean_str(body.get("status"), 20)
        if status not in VALID_MED_STATUSES:
            raise ValueError("Invalid medication status.")
        ts = now_iso()
        ended_at = ts if status in {"Completed", "Discontinued"} else None
        conn.execute(
            "UPDATE medications SET status = ?, ended_at = ? WHERE id = ?",
            (status, ended_at, mid),
        )
        conn.execute("UPDATE patients SET updated_at = ? WHERE id = ?", (ts, existing["patient_id"]))
        log_audit(
            conn,
            existing["patient_id"],
            actor,
            "MED_UPDATED",
            f"Marked {existing['name']} as {status} for {existing['full_name']}",
        )
        mrow = dict(conn.execute("SELECT * FROM medications WHERE id = ?", (mid,)).fetchone())
        self.send_json(HTTPStatus.OK, {"medication": mrow})

    def handle_add_lab(self, conn: sqlite3.Connection, pid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute("SELECT full_name FROM patients WHERE id = ?", (pid,)).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Patient not found"})
            return
        test_name = clean_str(body.get("test_name"), 140)
        if not test_name:
            raise ValueError("Test name is required.")
        category = clean_str(body.get("category") or "Chemistry", 30)
        if category not in VALID_LAB_CATEGORIES:
            raise ValueError("Invalid lab category.")
        priority = clean_str(body.get("priority") or "Routine", 20)
        if priority not in VALID_LAB_PRIORITIES:
            raise ValueError("Invalid priority.")
        ts = now_iso()
        cur = conn.execute(
            """
            INSERT INTO lab_orders (
                patient_id, test_name, category, priority, status,
                reference_range, ordered_by, ordered_at
            ) VALUES (?, ?, ?, ?, 'Ordered', ?, ?, ?)
            """,
            (pid, test_name, category, priority, clean_str(body.get("reference_range"), 120), actor, ts),
        )
        conn.execute("UPDATE patients SET updated_at = ? WHERE id = ?", (ts, pid))
        log_audit(conn, pid, actor, "LAB_ORDERED", f"Ordered {priority} {test_name} for {existing['full_name']}")
        lrow = dict(conn.execute("SELECT * FROM lab_orders WHERE id = ?", (cur.lastrowid,)).fetchone())
        self.send_json(HTTPStatus.CREATED, {"lab": lrow})

    def handle_update_lab(self, conn: sqlite3.Connection, lid: int, body: dict[str, Any], actor: str) -> None:
        existing = conn.execute(
            """
            SELECT l.*, p.full_name FROM lab_orders l JOIN patients p ON p.id = l.patient_id WHERE l.id = ?
            """,
            (lid,),
        ).fetchone()
        if not existing:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Lab order not found"})
            return
        status = clean_str(body.get("status") or existing["status"], 20)
        if status not in VALID_LAB_STATUSES:
            raise ValueError("Invalid lab status.")
        result_value = clean_str(body.get("result_value", existing["result_value"]), 300)
        ref_range = clean_str(body.get("reference_range", existing["reference_range"]), 120)
        abnormal = body.get("abnormal_flag", existing["abnormal_flag"])
        if status == "Resulted":
            if not result_value:
                raise ValueError("Result value is required when marking a lab as Resulted.")
            abnormal = clean_str(abnormal or "Normal", 20)
            if abnormal not in VALID_ABNORMAL:
                raise ValueError("Invalid abnormal flag.")
            resulted_at = now_iso()
        else:
            abnormal = None
            resulted_at = None

        ts = now_iso()
        conn.execute(
            """
            UPDATE lab_orders SET status = ?, result_value = ?, reference_range = ?,
                abnormal_flag = ?, resulted_at = ?
            WHERE id = ?
            """,
            (status, result_value, ref_range, abnormal, resulted_at, lid),
        )
        conn.execute("UPDATE patients SET updated_at = ? WHERE id = ?", (ts, existing["patient_id"]))
        detail = f"{existing['test_name']} → {status}"
        if status == "Resulted":
            detail = f"Resulted {existing['test_name']}: {result_value} ({abnormal})"
        log_audit(conn, existing["patient_id"], actor, "LAB_UPDATED", f"{existing['full_name']} · {detail}")
        lrow = dict(conn.execute("SELECT * FROM lab_orders WHERE id = ?", (lid,)).fetchone())
        self.send_json(HTTPStatus.OK, {"lab": lrow})


def main() -> None:
    init_db()
    server = ThreadingHTTPServer((DEFAULT_HOST, DEFAULT_PORT), EHRHandler)
    print(f"Wardline EHR running at http://{DEFAULT_HOST}:{DEFAULT_PORT}", flush=True)
    print(f"SQLite database: {DB_PATH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Wardline EHR...", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
