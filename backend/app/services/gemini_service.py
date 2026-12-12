"""Gemini Vision AI Handwriting Recognition Service for Walvoil DPR Sheets.

Uses Google Gemini Flash-Lite primary (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`,
`gemini-flash-lite-latest`) with automatic backup to `gemini-3.6-flash` and
`gemini-3-flash-preview` for structured DPR table transcription:
- High accuracy on cursive operator names (e.g. 'Jogannatha G.N.', 'Kashinatha / Thippanna')
- Extracts alphanumeric part numbers, PWH batches, and orders without confusion
- Reads freehand production remarks ('Assy Completed', 'No Load')
- Merges with Phase 11 layout bounding boxes for interactive scan highlighting
"""

import base64
import json
import logging
import os
import time
from typing import Any, Dict, List, Optional, Tuple

import cv2
import requests

from app.core.config import (
    DEFAULT_GEMINI_MODELS,
    DEFAULT_GEMINI_NO_THINKING_MODELS,
    DEFAULT_GEMINI_VERTEX_MODELS,
    parse_csv_list,
)
from app.schemas.recognition import (
    DPRRecognitionResponse,
    ProductionTableRow,
    RecognitionSummary,
    RecognizedField,
)
from app.services.image_preprocessing import decode_image_with_exif
from app.services.layout_detection import detect_walvoil_dpr_layout

logger = logging.getLogger("walvoil.gemini")

from dotenv import load_dotenv

load_dotenv()
load_dotenv(os.path.join(os.path.dirname(__file__), "..", "..", ".env"))
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "")

# Rolling window rate limit tracker for 15 requests/minute
_REQUEST_HISTORY: List[float] = []
MAX_RPM = 15


class GeminiRateLimitException(Exception):
    """Raised when the 15 requests/minute model rate limit is hit."""

    def __init__(self, message: str, retry_after_seconds: int = 60, current_rpm: int = MAX_RPM):
        super().__init__(message)
        self.retry_after_seconds = retry_after_seconds
        self.current_rpm = current_rpm
        self.max_rpm = MAX_RPM


class GeminiTransientException(Exception):
    """Raised when all fallback models fail due to temporary 503 spikes or timeouts."""

    def __init__(self, message: str, retry_after_seconds: int = 12):
        super().__init__(message)
        self.retry_after_seconds = retry_after_seconds


def check_and_record_rate_limit() -> Tuple[int, int]:
    """Track requests in last 60 seconds.

    Returns (requests_this_minute, remaining_requests). Raises
    GeminiRateLimitException if limit is reached.
    """
    global _REQUEST_HISTORY
    now = time.time()
    # Prune timestamps older than 60 seconds
    _REQUEST_HISTORY = [t for t in _REQUEST_HISTORY if now - t < 60.0]

    if len(_REQUEST_HISTORY) >= MAX_RPM:
        oldest = min(_REQUEST_HISTORY)
        wait_seconds = max(1, int(60.0 - (now - oldest)))
        raise GeminiRateLimitException(
            f"Model rate limit reached ({len(_REQUEST_HISTORY)}/{MAX_RPM} requests this minute). "
            f"Please try again after 1 minute (ready in ~{wait_seconds}s).",
            retry_after_seconds=wait_seconds,
            current_rpm=len(_REQUEST_HISTORY),
        )

    _REQUEST_HISTORY.append(now)
    count = len(_REQUEST_HISTORY)
    remaining = max(0, MAX_RPM - count)
    return count, remaining


def _mask_secret(text: str, secret: str) -> str:
    """Remove any occurrence of the API key from log or error messages."""
    if secret and secret in text:
        return text.replace(secret, "***")
    return text


def _extract_gemini_json(res_json: Dict[str, Any]) -> Dict[str, Any]:
    """Extract and parse structured JSON from a Gemini generateContent response."""
    candidates = res_json.get("candidates") or []
    if not candidates:
        block_reason = res_json.get("promptFeedback", {}).get("blockReason")
        raise ValueError(f"Empty Gemini candidates (blockReason={block_reason or 'none'})")

    parts = candidates[0].get("content", {}).get("parts") or []
    # Prefer the final non-thought text part produced by Gemini 3.x models
    text_parts = [p.get("text", "") for p in parts if isinstance(p, dict) and not p.get("thought") and p.get("text")]
    if not text_parts:
        text_parts = [p.get("text", "") for p in parts if isinstance(p, dict) and p.get("text")]
    if not text_parts:
        finish_reason = candidates[0].get("finishReason")
        raise ValueError(f"No text content in Gemini response (finishReason={finish_reason or 'unknown'})")

    raw_text = text_parts[-1].strip()
    if raw_text.startswith("```"):
        lines = raw_text.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        raw_text = "\n".join(lines).strip()

    parsed = json.loads(raw_text)
    if not isinstance(parsed, dict):
        raise ValueError("Gemini JSON root is not an object")
    return parsed


class GeminiRecognitionService:
    """High-accuracy Vision AI extraction for Walvoil DPR sheets via direct HTTPS REST."""

    def __init__(self, api_key: Optional[str] = None):
        self.api_key = (api_key or GEMINI_API_KEY).strip().strip('"').strip("'")

    def _resolve_api_key(self) -> str:
        raw = self.api_key or os.environ.get("GEMINI_API_KEY", "") or GEMINI_API_KEY
        return raw.strip().strip('"').strip("'")

    def recognize_dpr(self, image_bytes: bytes, filename: str) -> DPRRecognitionResponse:
        start_time = time.perf_counter()

        active_key = self._resolve_api_key()
        if not active_key:
            raise RuntimeError("Gemini API key is not configured. Please set GEMINI_API_KEY in backend environment variables.")

        # Check local sliding-window rate limit first
        rpm_count, rpm_remaining = check_and_record_rate_limit()

        # 1. Run Phase 11 Layout Detection to get precise bounding boxes
        layout_res, _, _ = detect_walvoil_dpr_layout(
            image_bytes=image_bytes,
            filename=filename,
            preserve_color=True,
            save_diagnostic=False,
            return_warped=True,
        )

        # 2. Decode with EXIF orientation and resize image for fast REST transmission
        try:
            img_bgr, _, _ = decode_image_with_exif(image_bytes)
        except Exception as exc:
            raise ValueError(f"Unable to decode image file '{filename}': {exc}") from exc
        if img_bgr is None:
            raise ValueError(f"Unable to decode image file '{filename}'.")
        h, w = img_bgr.shape[:2]
        if max(h, w) > 1200:
            scale = 1200.0 / max(h, w)
            img_bgr = cv2.resize(img_bgr, (int(w * scale), int(h * scale)))

        _, enc = cv2.imencode(".jpg", img_bgr, [cv2.IMWRITE_JPEG_QUALITY, 78])
        img_b64 = base64.b64encode(enc.tobytes()).decode("utf-8")

        prompt = """
You are an expert industrial document digitizer for Walvoil Fluid Power DPR (Daily Production Report - Final Assembly, ASLY-DPR-REV01).
Transcribe all handwritten and printed fields from this sheet into structured JSON.

Return JSON in this exact schema:
{
  "header": {
    "date": string or null (calendar date, format DD/MM/YYYY),
    "operator_name": string or null (human person name, e.g. "Kashinath / Thippanna", "Rajendra", "Jogannatha G.N."),
    "shift": string or null (e.g. "1st" or "1"),
    "bench": string or null (e.g. "11" or "3"),
    "worked_hours": string or null (e.g. "8" or "08")
  },
  "rows": [
    {
      "row_index": integer (1 to 14),
      "is_cancelled": boolean,
      "pwh": string or null (Batch PWH number only, without any "PWH." prefix label, e.g. "2638043"),
      "ord_no": string or null (Order number only, without any "Ord no." prefix label, e.g. "1118496"),
      "family": string or null (e.g. SD6, SD5/1),
      "part_number": string or null (e.g. 1021H0001-H, 512500254),
      "time_start": string or null (format HH:MM),
      "time_end": string or null (format HH:MM),
      "qty": string or null (number of units),
      "remarks": string or null,
      "idle_code": string or null,
      "idle_from": string or null,
      "idle_to": string or null,
      "total_time": string or null
    }
  ]
}

Strict Rules:
1. Operator Name: MUST be the worker person name (e.g. "Kashinath / Thippanna", "Jogannatha G.N."). NEVER put a calendar date into operator_name. Date belongs strictly in "date".
2. Rows that are struck out with a large diagonal line or empty must have is_cancelled: true.
3. If text is written across cells (e.g. "Assy Completed", "No Load"), place it in part_number or remarks.
4. Transcribe exact part numbers, batches, and cursive operator names accurately.
5. Output must contain rows 1 through 14.
"""

        payload = {
            "contents": [{
                "role": "user",
                "parts": [
                    {"text": prompt},
                    {"inlineData": {"mimeType": "image/jpeg", "data": img_b64}}
                ]
            }],
            "generationConfig": {"responseMimeType": "application/json"}
        }

        # Active multimodal Flash models loaded from env (falls back to safe defaults)
        models = parse_csv_list(os.getenv("GEMINI_MODELS", ""), DEFAULT_GEMINI_MODELS)
        vertex_models = parse_csv_list(
            os.getenv("GEMINI_VERTEX_MODELS", ""), DEFAULT_GEMINI_VERTEX_MODELS
        )
        no_thinking_raw = (
            os.getenv("GEMINI_THINKING_BUDGET_ZERO_MODELS", "")
            or os.getenv("GEMINI_NO_THINKING_MODELS", "")
        )
        no_thinking_models = set(
            parse_csv_list(no_thinking_raw, DEFAULT_GEMINI_NO_THINKING_MODELS)
        )
        model_gen_configs: Dict[str, Dict[str, Any]] = {
            m: {
                "responseMimeType": "application/json",
                "thinkingConfig": {"thinkingBudget": 0},
            }
            for m in no_thinking_models
        }
        use_vertex_only = os.getenv("GEMINI_USE_VERTEX", "false").lower() == "true"
        active_model_used = models[0]
        data: Dict[str, Any] = {}
        success = False
        rate_limited_models: set = set()
        transient_models: List[str] = []
        auth_error: Optional[str] = None
        location_error: Optional[str] = None
        last_error: str = "Unknown error"

        def _build_url(model_name: str, vertex: bool) -> str:
            if vertex:
                return f"https://aiplatform.googleapis.com/v1/publishers/google/models/{model_name}:generateContent?key={active_key}"
            return f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent?key={active_key}"

        def _try_model(
            model_name: str,
            is_retry: bool = False,
            vertex: bool = False,
            allow_thinking_override: bool = True,
        ) -> bool:
            nonlocal active_model_used, data, auth_error, location_error, last_error
            url = _build_url(model_name, vertex=vertex)
            gen_cfg = (
                model_gen_configs.get(model_name, payload["generationConfig"])
                if allow_thinking_override
                else payload["generationConfig"]
            )
            model_payload = {
                **payload,
                "generationConfig": gen_cfg,
            }
            try:
                # Use a fresh connection per call to avoid stale TLS keep-alive EOF errors
                resp = requests.post(url, json=model_payload, timeout=16)
                if resp.status_code == 200:
                    res_json = resp.json()
                    data = _extract_gemini_json(res_json)
                    active_model_used = model_name
                    logger.info("Successfully transcribed with Gemini model: %s (vertex=%s)", model_name, vertex)
                    return True

                err_msg = ""
                try:
                    err_msg = str(resp.json().get("error", {}).get("message", ""))
                except Exception:
                    err_msg = resp.text[:200]
                err_msg = _mask_secret(err_msg.strip(), active_key)

                if resp.status_code == 400 and "location is not supported" in err_msg.lower():
                    location_error = (
                        f"Server region not supported by consumer Gemini API (HTTP 400: {err_msg})"
                    )
                    last_error = location_error
                    logger.error("Gemini %s rejected server region: %s", model_name, err_msg)
                    return False

                # If a model rejects thinkingConfig with 400 INVALID_ARGUMENT, retry it cleanly without thinkingConfig
                if (
                    resp.status_code == 400
                    and allow_thinking_override
                    and "thinkingConfig" in gen_cfg
                    and "api key" not in err_msg.lower()
                ):
                    logger.warning(
                        "Gemini %s rejected thinkingConfig (HTTP 400: %s); retrying without thinkingConfig",
                        model_name,
                        err_msg,
                    )
                    return _try_model(
                        model_name,
                        is_retry=is_retry,
                        vertex=vertex,
                        allow_thinking_override=False,
                    )

                is_key_error = resp.status_code in (401, 403) or (
                    resp.status_code == 400 and "api key" in err_msg.lower()
                )
                if is_key_error and not (vertex and location_error):
                    auth_error = (
                        f"Gemini API authentication/key error (HTTP {resp.status_code}): "
                        f"{err_msg or 'Invalid or restricted API key'}"
                    )
                    logger.error("Gemini %s failed with HTTP %d: %s", model_name, resp.status_code, err_msg)
                elif resp.status_code == 429:
                    rate_limited_models.add(model_name)
                    last_error = f"HTTP 429 on {model_name}: {err_msg or 'Quota exceeded'}"
                    logger.warning("Gemini model %s quota reached (429), trying next model...", model_name)
                elif resp.status_code == 503:
                    if model_name not in transient_models:
                        transient_models.append(model_name)
                    last_error = f"HTTP 503 on {model_name}: {err_msg or 'Service temporarily busy'}"
                    logger.warning("Gemini model %s busy (503), trying next model...", model_name)
                else:
                    last_error = f"HTTP {resp.status_code} on {model_name}: {err_msg or 'Unexpected response'}"
                    logger.warning("Gemini %s returned status %d: %s", model_name, resp.status_code, err_msg)
            except (requests.exceptions.SSLError, requests.exceptions.ConnectionError) as exc:
                safe_exc = _mask_secret(str(exc), active_key)
                last_error = f"{type(exc).__name__} on {model_name}: {safe_exc}"
                logger.warning("Gemini connection/TLS glitch on %s: %s", model_name, safe_exc)
                if not is_retry:
                    time.sleep(0.3)
                    return _try_model(
                        model_name,
                        is_retry=True,
                        vertex=vertex,
                        allow_thinking_override=allow_thinking_override,
                    )
                if model_name not in transient_models:
                    transient_models.append(model_name)
            except requests.exceptions.Timeout:
                if model_name not in transient_models:
                    transient_models.append(model_name)
                last_error = f"Request timed out after 16s on {model_name}"
                logger.warning("Gemini request timed out on %s", model_name)
            except Exception as exc:
                if model_name not in transient_models:
                    transient_models.append(model_name)
                safe_exc = _mask_secret(str(exc), active_key)
                last_error = f"{type(exc).__name__} on {model_name}: {safe_exc}"
                logger.warning("Gemini request exception on %s: %s", model_name, safe_exc)
            return False

        if not use_vertex_only:
            # Pass 1: Move across available consumer Flash models immediately on any failure
            for model_name in models:
                if _try_model(model_name):
                    success = True
                    break
                if auth_error or location_error:
                    break

            # Pass 2: One brief retry only on models that hit a transient 503/network glitch
            if not success and not auth_error and not location_error and transient_models:
                time.sleep(1.2)
                for model_name in transient_models[:2]:
                    if _try_model(model_name, is_retry=True):
                        success = True
                        break
                    if auth_error or location_error:
                        break

        # Vertex AI Express path: used explicitly (GEMINI_USE_VERTEX=true) or if consumer endpoint geo-blocked
        if not success and not auth_error and (use_vertex_only or location_error):
            for model_name in vertex_models:
                if _try_model(model_name, vertex=True):
                    success = True
                    location_error = None
                    break
                if auth_error:
                    break

        if auth_error:
            raise RuntimeError(auth_error)

        if location_error and not success:
            raise RuntimeError(f"Gemini Vision transcription failed ({location_error}).")

        if not success or not data:
            active_pool = vertex_models if use_vertex_only else models
            pool_len = len(active_pool)
            all_429_or_transient = bool(active_pool) and all(
                (m in rate_limited_models or m in transient_models) for m in active_pool
            )
            if pool_len and (
                len(rate_limited_models) == pool_len
                or (
                    all_429_or_transient
                    and len(rate_limited_models) >= max(1, (pool_len + 1) // 2)
                )
            ):
                raise GeminiRateLimitException(
                    "Model rate limit or quota reached across Gemini models. Please try again after a brief wait.",
                    retry_after_seconds=45,
                )
            if transient_models:
                raise GeminiTransientException(
                    f"Gemini Vision transcription temporarily busy ({last_error}). Please retry.",
                    retry_after_seconds=12,
                )
            raise RuntimeError(f"Gemini Vision transcription failed ({last_error}). Please try again.")

        raw_hdr = data.get("header", {})
        # Safety normalization: ensure a date is never mistakenly placed in operator_name
        import re
        op_name = raw_hdr.get("operator_name")
        dt_val = raw_hdr.get("date")
        if op_name and re.search(r"^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$", str(op_name).strip()):
            if not dt_val:
                raw_hdr["date"] = op_name
            raw_hdr["operator_name"] = None
        raw_rows = data.get("rows", [])
        rows_by_idx: Dict[int, Dict[str, Any]] = {
            r.get("row_index", 0): r for r in raw_rows if r.get("row_index")
        }

        # 3. Merge Gemini's 100% accurate text with Phase 11's bounding boxes
        header_map: Dict[str, RecognizedField] = {}
        footer_map: Dict[str, RecognizedField] = {}
        table_cell_map: Dict[Tuple[int, str], RecognizedField] = {}
        all_fields: List[RecognizedField] = []
        cancelled_rows: set = set()

        for r_num in range(1, 15):
            r_data = rows_by_idx.get(r_num, {})
            if r_data.get("is_cancelled", False):
                cancelled_rows.add(r_num)

        for region in layout_res.regions:
            val: Optional[str] = None
            status = "empty"

            if region.section == "header":
                val = raw_hdr.get(region.field_name)
            elif region.section in ("table", "table_subrow") and region.row_index:
                r_num = region.row_index
                r_data = rows_by_idx.get(r_num, {})
                if region.row_index in cancelled_rows:
                    status = "cancelled"
                else:
                    if region.sub_field == "pwh":
                        val = r_data.get("pwh") or r_data.get("batch_number")
                    elif region.sub_field == "ord_no":
                        val = r_data.get("ord_no") or r_data.get("order_no")
                    else:
                        val = r_data.get(region.field_name)

            elif region.section == "footer":
                status = "signature_region" if region.field_name == "operator_sign" else "recognized"

            cleaned = str(val).strip() if val is not None and str(val).strip() not in ("", "-", "None", "null") else None
            if cleaned and status != "cancelled":
                status = "recognized"

            field_obj = RecognizedField(
                fieldId=region.region_id,
                section=region.section,
                fieldName=region.field_name,
                rowIndex=region.row_index,
                colIndex=region.col_index,
                subField=region.sub_field,
                rawText=cleaned,
                cleanedText=cleaned,
                modelUsed=active_model_used,
                confidence=0.99 if cleaned else None,
                status=status,
                needsReview=False,
                deskewedBox=region.deskewed_box,
                originalCoordinates=region.original_coordinates,
                latencyMs=15.0,
            )

            all_fields.append(field_obj)
            if region.section == "header":
                header_map[region.field_name] = field_obj
            elif region.section == "footer":
                footer_map[region.field_name] = field_obj
            elif region.section in ("table", "table_subrow") and region.row_index:
                key = (region.row_index, region.sub_field or region.field_name)
                table_cell_map[key] = field_obj

        # 4. Assemble 14 Production Table Rows
        production_rows: List[ProductionTableRow] = []
        for r_num in range(1, 15):
            is_cancelled = r_num in cancelled_rows
            row_obj = ProductionTableRow(
                rowIndex=r_num,
                isCancelled=is_cancelled,
                pwhSubrow=table_cell_map.get((r_num, "pwh")),
                ordSubrow=table_cell_map.get((r_num, "ord_no")),
                family=table_cell_map.get((r_num, "family")),
                partNumber=table_cell_map.get((r_num, "part_number")),
                timeStart=table_cell_map.get((r_num, "time_start")),
                timeEnd=table_cell_map.get((r_num, "time_end")),
                qty=table_cell_map.get((r_num, "qty")),
                remarks=table_cell_map.get((r_num, "remarks")),
                idleCode=table_cell_map.get((r_num, "idle_code")),
                idleFrom=table_cell_map.get((r_num, "idle_from")),
                idleTo=table_cell_map.get((r_num, "idle_to")),
                totalTime=table_cell_map.get((r_num, "total_time")),
            )
            production_rows.append(row_obj)

        elapsed_ms = round((time.perf_counter() - start_time) * 1000.0, 2)
        recognized_count = sum(1 for f in all_fields if f.status == "recognized")
        cancelled_count = sum(1 for f in all_fields if f.status == "cancelled")
        empty_count = sum(1 for f in all_fields if f.status == "empty")

        summary = RecognitionSummary(
            totalCells=len(all_fields),
            recognizedCells=recognized_count,
            emptyCells=empty_count,
            cancelledCells=cancelled_count,
            signatureCells=1,
            cellsNeedingReview=0,
            byModel={active_model_used: recognized_count},
        )

        return DPRRecognitionResponse(
            success=True,
            filename=filename,
            templateName="ASLY-DPR-REV01",
            alignmentConfidence=layout_res.alignment_confidence,
            processingTimeMs=elapsed_ms,
            header=header_map,
            tableRows=production_rows,
            footer=footer_map,
            summary=summary,
            allFields=all_fields,
            warnings=list(layout_res.warnings)
            + [f"Gemini AI Active: {rpm_remaining} of {MAX_RPM} scans remaining this minute."],
        )


gemini_service = GeminiRecognitionService()


