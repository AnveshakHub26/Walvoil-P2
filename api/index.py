"""Vercel Serverless entrypoint wrapping the Walvoil FastAPI backend."""

import sys
from pathlib import Path

# Add backend/ to Python module search path so `from app...` imports resolve cleanly
BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.main import app  # noqa: E402, F401
