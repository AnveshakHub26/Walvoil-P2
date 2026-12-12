# Walvoil DPR Digitisation Tool (Phase 2)

Web application to digitise Walvoil handwritten Daily Production Reports (ASLY-DPR-REV01) and export them directly into official formatted Excel sheets.

Built using FastAPI for the backend, React + Vite + Tailwind for the UI, and Google Gemini Vision for handwriting recognition.

---

## What it does

1. **Uploads DPR Scans & Multi-Page PDFs**: Takes mobile photos, single images (JPG/PNG/WEBP), or entire multi-page PDF scans (containing 10–15+ reports). The app automatically splits every PDF page into high-resolution report sheets.
2. **Vision Extraction**: Transcribes handwritten text, operator names, part numbers, quantities, batches, and remarks in about 5 seconds.
3. **Interactive Review**: Split screen viewer where operators can review the extracted table side-by-side with the scanned photo, click on cells to inspect bounding boxes, and make quick edits.
4. **Excel Export**: Generates an exact `.xlsx` file matching the Walvoil paper layout (proper column widths, row heights, headers, and footer) directly to your Downloads folder.
5. **Privacy First**: Zero database storage. Everything is processed in memory and deleted when done.

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS, Lucide icons, pdfjs-dist, xlsx-js-style
- **Backend**: Python 3.12, FastAPI, OpenCV (layout alignment and deskew), Requests, Pydantic v2
- **AI Engine**: Google Gemini Flash-Lite Vision (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-flash-lite-latest` primary with backup to `gemini-3.6-flash` and `gemini-3-flash-preview`, plus 15 RPM quota tracking)

---

## Setup & Running Locally

### Prerequisites
- Node.js (v18+)
- Python 3.10+
- A Google Gemini API key

### 1. Backend Setup

Open a terminal in the project root:

```bash
cd backend
python -m venv .venv
```

Activate virtual environment:
- Windows (PowerShell):
  ```powershell
  .venv\Scripts\Activate.ps1
  ```
- Linux/Mac:
  ```bash
  source .venv/bin/activate
  ```

Install dependencies:
```bash
pip install -r requirements.txt
```

Create a `.env` file inside `backend/`:
```env
GEMINI_API_KEY=your_actual_gemini_api_key_here
```

Start the FastAPI server:
```bash
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --app-dir backend
```
Backend runs at `http://localhost:8000`.

---

### 2. Frontend Setup

Open a second terminal in the project root:

```bash
npm install
npm run dev
```

Frontend runs at `http://localhost:5173`.

---

## Deploying to Vercel (Unified Frontend + Backend)

The repository includes `api/index.py`, `vercel.json`, and root `requirements.txt` so both the React UI and FastAPI backend deploy together on one Vercel domain:

1. Remove any stale `VITE_API_URL` from Vercel Environment Variables so the frontend calls same-origin `/api/v1/...`.
2. Add `GEMINI_API_KEY` and `ENVIRONMENT=production` under Vercel → Project Settings → Environment Variables (plus `VERCEL_SUPPORT_LARGE_FUNCTIONS=1` if your project needs the 5 GB Python bundle cap).
3. Optional: set `GEMINI_MODELS` (comma-separated, e.g. `gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-lite-latest,gemini-3.6-flash,gemini-3-flash-preview`), `GEMINI_VERTEX_MODELS`, or `GEMINI_THINKING_BUDGET_ZERO_MODELS` in Environment Variables to change or upgrade Gemini models in seconds without touching code.
4. Oversized camera photos are automatically resized in-browser before upload to stay comfortably under Vercel's 4.5 MB payload limit, while multi-page PDFs (up to 50 MB) are split locally page-by-page before scanning.

---

## Rate Limits & Usage Notes

- The recognition engine tracks a 15 scans/minute sliding window (`X of 15 scans available this min`).
- Multi-page PDF batches automatically wait and resume when the minute cap is reached instead of failing with rate-limit errors.

---

## Project Structure

```text
├── api/
│   └── index.py                       # Vercel serverless FastAPI entrypoint
├── backend/
│   ├── app/
│   │   ├── api/routes.py              # API endpoints (/upload, /recognize, /layout)
│   │   ├── core/config.py             # Server config and CORS
│   │   ├── schemas/recognition.py     # Pydantic models for tables and fields
│   │   └── services/
│   │       ├── gemini_service.py      # Vision extraction & fallback routing
│   │       ├── layout_detection.py    # OpenCV deskew and cell bounding boxes
│   │       └── image_preprocessing.py # Bilateral filtering and contrast (CLAHE)
│   ├── samples/                       # Reference Walvoil DPR test sheets
│   ├── tests/                         # Backend test suites (API, preprocessing, layout, readiness)
│   ├── Dockerfile                     # Non-root Python 3.12 container for Docker / Cloud Run
│   └── requirements.txt               # Full backend dependencies
├── docs/
│   └── Walvoil_DPR_Technical_Report.pdf # Living 15-page project & architecture report tracker
├── src/
│   ├── components/
│   │   ├── common/                    # Shared UI buttons, badges, and quota indicator
│   │   ├── review/                    # ScanViewer & ReportTable split view
│   │   └── stages/                    # Upload, Review, and Export stages
│   ├── services/                      # API client functions
│   └── utils/                         # PDF splitter, image compressor, Excel export
├── tests/
│   └── test_phase14.ts                # Frontend adaptation, review state & Excel export checks
├── docker-compose.yml                 # Local / internal Docker container setup
├── requirements.txt                   # Root Python dependencies for Vercel
├── vercel.json                        # Unified Vite + Python routing & region config
├── package.json
└── README.md
```
