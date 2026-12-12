/**
 * Recognition API Service (Phase 14)
 *
 * Connects the frontend directly to the Phase 13 FastAPI backend:
 * - POST /api/v1/reports/recognize
 * - GET /api/v1/reports/status
 *
 * Configurable via VITE_API_URL environment variable.
 * Never invents OCR values or uses fabricated text.
 */

import { compressImageForUpload } from '../utils/imageCompressor';

export interface BackendBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BackendPolygonPoint {
  x: number;
  y: number;
}

export interface BackendOriginalCoordinates {
  boundingBox: BackendBoundingBox;
  polygon: BackendPolygonPoint[];
}

export interface BackendRecognizedField {
  fieldId: string;
  section: string;
  fieldName: string;
  rowIndex?: number | null;
  colIndex?: number | null;
  subField?: string | null;
  rawText?: string | null;
  cleanedText?: string | null;
  modelUsed?: string | null;
  confidence?: number | null;
  status: string; // 'recognized' | 'empty' | 'cancelled' | 'signature_region' | 'model_offline' | 'error'
  needsReview: boolean;
  deskewedBox: BackendBoundingBox;
  originalCoordinates: BackendOriginalCoordinates;
  latencyMs?: number | null;
}

export interface BackendProductionTableRow {
  rowIndex: number;
  isCancelled: boolean;
  pwhSubrow?: BackendRecognizedField | null;
  ordSubrow?: BackendRecognizedField | null;
  family?: BackendRecognizedField | null;
  partNumber?: BackendRecognizedField | null;
  timeStart?: BackendRecognizedField | null;
  timeEnd?: BackendRecognizedField | null;
  qty?: BackendRecognizedField | null;
  remarks?: BackendRecognizedField | null;
  idleCode?: BackendRecognizedField | null;
  idleFrom?: BackendRecognizedField | null;
  idleTo?: BackendRecognizedField | null;
  totalTime?: BackendRecognizedField | null;
}

export interface BackendRecognitionSummary {
  totalCells: number;
  recognizedCells: number;
  emptyCells: number;
  cancelledCells: number;
  signatureCells: number;
  cellsNeedingReview: number;
  byModel: Record<string, number>;
}

export interface BackendRecognitionResponse {
  success: boolean;
  filename: string;
  templateName: string;
  alignmentConfidence: number;
  processingTimeMs: number;
  header: Record<string, BackendRecognizedField>;
  tableRows: BackendProductionTableRow[];
  footer: Record<string, BackendRecognizedField>;
  summary: BackendRecognitionSummary;
  allFields: BackendRecognizedField[];
  warnings: string[];
}

export function getBackendBaseUrl(): string {
  const envUrl = import.meta.env.VITE_API_URL;
  if (envUrl && typeof envUrl === 'string' && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, '');
  }
  // Empty base URL uses same-origin `/api/...` on unified Vercel deployments & Vite dev proxy
  return '';
}

export async function checkBackendStatus(): Promise<{
  online: boolean;
  handwritingActive: boolean;
  error?: string;
}> {
  const baseUrl = getBackendBaseUrl();
  try {
    const res = await fetch(`${baseUrl}/api/v1/reports/status`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      return { online: false, handwritingActive: false, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    const handwritingActive = data?.pipeline?.handwriting_recognition === 'active';
    return { online: true, handwritingActive };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Connection failed';
    return { online: false, handwritingActive: false, error: message };
  }
}

// Sliding window rate limit tracker (15 requests/minute)
const STORAGE_KEY = 'walvoil_scan_timestamps';

function getStoredTimestamps(): number[] {
  try {
    const raw = typeof window !== 'undefined' ? sessionStorage.getItem(STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const now = Date.now();
        return parsed.filter((t: unknown): t is number => typeof t === 'number' && now - t < 60000);
      }
    }
  } catch {
    // Fallback if sessionStorage is not accessible
  }
  return [];
}

function saveStoredTimestamps(timestamps: number[]) {
  try {
    if (typeof window !== 'undefined') {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(timestamps));
      window.dispatchEvent(new CustomEvent('walvoil_quota_updated'));
    }
  } catch {
    // Ignore storage errors
  }
}

let scanTimestamps: number[] = getStoredTimestamps();

export function recordScanAttempt() {
  const now = Date.now();
  scanTimestamps = [...scanTimestamps.filter((t) => now - t < 60000), now];
  saveStoredTimestamps(scanTimestamps);
}

export function getScanQuotaStatus(): { remaining: number; resetSeconds: number; currentCount: number } {
  const now = Date.now();
  // Filter out timestamps older than 60 seconds
  scanTimestamps = scanTimestamps.filter((t) => now - t < 60000);
  const count = scanTimestamps.length;
  const remaining = Math.max(0, 15 - count);
  let resetSeconds = 0;
  if (scanTimestamps.length > 0) {
    const oldest = Math.min(...scanTimestamps);
    resetSeconds = Math.max(1, Math.ceil((60000 - (now - oldest)) / 1000));
  }
  return { remaining, resetSeconds, currentCount: count };
}

export class RecognitionApiError extends Error {
  status: number;
  retryAfterSeconds?: number;
  retryable: boolean;

  constructor(
    message: string,
    status: number,
    retryAfterSeconds?: number,
    retryable: boolean = false
  ) {
    super(message);
    this.name = 'RecognitionApiError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.retryable = retryable;
  }
}

export function isRetryableRecognitionError(err: unknown): {
  retryable: boolean;
  waitSeconds: number;
  message: string;
} {
  if (err instanceof RecognitionApiError) {
    const defaultWait = err.status === 429 ? 45 : 12;
    const waitSeconds =
      err.retryAfterSeconds && err.retryAfterSeconds > 0
        ? err.retryAfterSeconds
        : defaultWait;
    return {
      retryable: err.retryable,
      waitSeconds,
      message: err.message,
    };
  }

  const msg = err instanceof Error ? err.message : 'Could not reach the scanning service.';
  const lower = msg.toLowerCase();
  const matchesTransient =
    err instanceof TypeError ||
    lower.includes('429') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('high demand') ||
    lower.includes('temporarily busy') ||
    lower.includes('temporarily unavailable') ||
    lower.includes('rate limit') ||
    lower.includes('quota') ||
    lower.includes('timed out') ||
    lower.includes('failed to fetch');

  const waitSeconds = lower.includes('429') || lower.includes('quota') || lower.includes('rate limit') ? 45 : 12;
  return {
    retryable: matchesTransient,
    waitSeconds,
    message: msg,
  };
}

export async function recognizeReportScan(
  file: File
): Promise<BackendRecognitionResponse> {
  recordScanAttempt();
  const baseUrl = getBackendBaseUrl();
  const uploadFile = await compressImageForUpload(file);
  const formData = new FormData();
  formData.append('file', uploadFile, uploadFile.name);

  const response = await fetch(`${baseUrl}/api/v1/reports/recognize`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    let errorDetail = `Recognition request failed with HTTP ${response.status}`;
    const retryHeader = response.headers.get('Retry-After');
    const parsedRetry = retryHeader ? parseInt(retryHeader, 10) : NaN;
    const retryAfterSeconds = Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : undefined;

    if (response.status === 413) {
      errorDetail = 'Image file is too large for upload (max 4.5 MB). Please try a clearer crop or lower-resolution photo.';
    } else if (response.status === 504) {
      errorDetail = 'Recognition timed out while waiting for Gemini Vision. Retrying or clicking Retry Scan will try again.';
    } else {
      try {
        const rawText = await response.text();
        if (rawText) {
          try {
            const errorJson = JSON.parse(rawText);
            if (errorJson.detail) {
              errorDetail =
                typeof errorJson.detail === 'string'
                  ? errorJson.detail
                  : JSON.stringify(errorJson.detail);
            }
          } catch {
            errorDetail = `Recognition failed (HTTP ${response.status}): ${rawText.slice(0, 160)}`;
          }
        }
      } catch {
        // Use fallback errorDetail
      }
    }
    const lowerErr = errorDetail.toLowerCase();
    const isRetryable =
      response.status === 429 ||
      response.status === 503 ||
      response.status === 504 ||
      lowerErr.includes('503') ||
      lowerErr.includes('429') ||
      lowerErr.includes('high demand') ||
      lowerErr.includes('quota') ||
      lowerErr.includes('rate limit');

    throw new RecognitionApiError(errorDetail, response.status, retryAfterSeconds, isRetryable);
  }

  const result: BackendRecognitionResponse = await response.json();
  return result;
}

