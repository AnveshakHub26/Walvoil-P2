import { useState, useRef, useEffect } from 'react';
import type {
  WorkflowStep,
  UploadedReportImage,
  ScanProgressState,
  ScanProgressItem,
} from './types/workflow';
import type {
  ReportSheetData,
  ReportRowData,
  FieldMetadata,
  HeaderFieldKey,
} from './types/report';
import { createEmptyReportSheet } from './data/mockReportData';
import {
  recognizeReportScan,
  getScanQuotaStatus,
  isRetryableRecognitionError,
} from './services/recognitionApi';
import { convertBackendResponseToReportSheet } from './utils/recognitionAdapter';
import { Header } from './components/layout/Header';
import { StepNavigation } from './components/layout/StepNavigation';
import { UploadStage } from './components/stages/UploadStage';
import { ReviewStage } from './components/stages/ReviewStage';
import { DownloadStage } from './components/stages/DownloadStage';

export function App() {
  const [currentStep, setCurrentStep] = useState<WorkflowStep>('upload');
  const [uploadedFiles, setUploadedFiles] = useState<UploadedReportImage[]>([]);
  const [reportsData, setReportsData] = useState<Record<number, ReportSheetData>>({});
  // Data revision counter to detect any edits and invalidate stale compiled workbooks
  const [dataVersion, setDataVersion] = useState<number>(0);

  // Recognition progress states
  const [isRecognizing, setIsRecognizing] = useState<boolean>(false);
  const [scanProgress, setScanProgress] = useState<ScanProgressState | null>(null);
  const [batchRetryStatus, setBatchRetryStatus] = useState<{
    current: number;
    total: number;
    sheetIndex: number;
    detail: string;
  } | null>(null);

  // Keep a ref to uploadedFiles to safely revoke object URLs on app unmount
  const uploadedFilesRef = useRef<UploadedReportImage[]>(uploadedFiles);

  useEffect(() => {
    uploadedFilesRef.current = uploadedFiles;
  }, [uploadedFiles]);

  useEffect(() => {
    return () => {
      // Revoke all remaining object URLs on final unmount
      uploadedFilesRef.current.forEach((item) => {
        URL.revokeObjectURL(item.previewUrl);
      });
    };
  }, []);

  const handleAddFiles = (newFiles: UploadedReportImage[]) => {
    const nextUploadedFiles = [...uploadedFiles, ...newFiles];
    setUploadedFiles(nextUploadedFiles);
    setDataVersion((v) => v + 1);

    setReportsData((prev) => {
      const updated = { ...prev };
      nextUploadedFiles.forEach((file, index) => {
        const sheetIndex = index + 1;
        if (!updated[sheetIndex] || updated[sheetIndex].fileId !== file.id) {
          // New file detected: clean sheet ready for OCR recognition
          updated[sheetIndex] = createEmptyReportSheet(sheetIndex, file.name, file.id);
        } else {
          updated[sheetIndex] = {
            ...updated[sheetIndex],
            fileName: file.name,
            fileId: file.id,
          };
        }
      });
      return updated;
    });
  };

  const handleRemoveFile = (id: string) => {
    const target = uploadedFiles.find((item) => item.id === id);
    if (target) {
      URL.revokeObjectURL(target.previewUrl);
    }

    const nextUploadedFiles = uploadedFiles.filter((item) => item.id !== id);
    setUploadedFiles(nextUploadedFiles);
    setDataVersion((v) => v + 1);

    setReportsData((prev) => {
      const updated = { ...prev };
      const newReports: Record<number, ReportSheetData> = {};

      nextUploadedFiles.forEach((file, index) => {
        const newSheetIndex = index + 1;
        const existingSheet = Object.values(updated).find((s) => s.fileId === file.id);

        if (existingSheet) {
          newReports[newSheetIndex] = {
            ...existingSheet,
            sheetIndex: newSheetIndex,
            sheetName: `Report ${newSheetIndex}`,
            fileName: file.name,
            fileId: file.id,
          };
        } else {
          newReports[newSheetIndex] = createEmptyReportSheet(newSheetIndex, file.name, file.id);
        }
      });

      return newReports;
    });
  };

  const handleClearFiles = () => {
    uploadedFiles.forEach((item) => {
      URL.revokeObjectURL(item.previewUrl);
    });
    setUploadedFiles([]);
    setReportsData({});
    setDataVersion((v) => v + 1);
  };

  const handleResetWorkflow = () => {
    handleClearFiles();
    setCurrentStep('upload');
  };

  const waitCountdown = async (seconds: number, onTick: (remaining: number) => void) => {
    for (let s = seconds; s > 0; s--) {
      onTick(s);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };

  const scanSingleFileWithAutoRetry = async (
    fileItem: UploadedReportImage,
    sheetIndex: number,
    onProgressFraction: (pctFraction: number, detail: string) => void,
    onWaitTick: (waitDetail: string) => void
  ): Promise<ReportSheetData> => {
    const quota = getScanQuotaStatus();
    if (quota.remaining === 0) {
      await waitCountdown(quota.resetSeconds, (s) => {
        onWaitTick(`Paused (${s}s rate limit cooldown)`);
      });
    }

    const runAttempt = async (): Promise<ReportSheetData> => {
      const scanStart = Date.now();
      onProgressFraction(0.1, '10% — Scanning sheet...');
      const timer = window.setInterval(() => {
        const elapsed = Date.now() - scanStart;
        const frac = Math.min(0.88, 0.1 + 0.78 * (1 - Math.exp(-elapsed / 6500)));
        onProgressFraction(frac, `${Math.round(frac * 100)}% — Reading entries...`);
      }, 450);

      try {
        const recognitionRes = await recognizeReportScan(fileItem.file);
        const convertedSheet = convertBackendResponseToReportSheet(
          recognitionRes,
          sheetIndex,
          fileItem.id
        );
        return {
          ...convertedSheet,
          recognitionStatus: 'success',
          recognitionError: undefined,
        };
      } finally {
        window.clearInterval(timer);
      }
    };

    try {
      return await runAttempt();
    } catch (err: unknown) {
      const retryInfo = isRetryableRecognitionError(err);
      if (!retryInfo.retryable) throw err;

      const waitSecs = Math.min(60, Math.max(8, retryInfo.waitSeconds));
      await waitCountdown(waitSecs, (s) => {
        onWaitTick(`Free-tier limit/busy — auto-retrying in ${s}s`);
      });
      return await runAttempt();
    }
  };

  // Run recognition for all uploaded files when continuing from Upload to Review
  const handleProceedToReview = async () => {
    if (uploadedFiles.length === 0 || isRecognizing) return;

    setIsRecognizing(true);
    const totalSheets = uploadedFiles.length;
    const updatedReports: Record<number, ReportSheetData> = { ...reportsData };

    const items: ScanProgressItem[] = uploadedFiles.map((fileItem, idx) => {
      const sheetIndex = idx + 1;
      const existing = updatedReports[sheetIndex];
      const alreadyDone =
        existing?.recognitionStatus === 'success' && existing?.fileId === fileItem.id;
      return {
        sheetIndex,
        fileName: fileItem.name,
        status: alreadyDone ? 'done' : 'queued',
        statusDetail: alreadyDone ? 'Already scanned' : 'Queued',
      };
    });

    let completedCount = items.filter((it) => it.status === 'done').length;

    const pushProgress = (currentSheet: number, message: string, activeFraction = 0) => {
      const overallPct = Math.min(
        100,
        Math.max(0, Math.round(((completedCount + activeFraction) / totalSheets) * 100))
      );
      setScanProgress({
        currentSheet,
        totalSheets,
        completedSheets: completedCount,
        percent: overallPct,
        message,
        items: items.map((it) => ({ ...it })),
      });
    };

    const pendingIndices = items
      .map((it, idx) => (it.status === 'done' ? -1 : idx))
      .filter((idx) => idx >= 0);

    for (let pIdx = 0; pIdx < pendingIndices.length; pIdx++) {
      const i = pendingIndices[pIdx];
      const fileItem = uploadedFiles[i];
      const sheetIndex = i + 1;
      const currentSheet = updatedReports[sheetIndex];
      const hasMorePending = pIdx < pendingIndices.length - 1;

      try {
        const scannedSheet = await scanSingleFileWithAutoRetry(
          fileItem,
          sheetIndex,
          (frac, detail) => {
            items[i] = { ...items[i], status: 'scanning', statusDetail: detail };
            pushProgress(
              sheetIndex,
              `Report ${sheetIndex} of ${totalSheets} is being scanned — "${fileItem.name}"`,
              frac
            );
          },
          (waitDetail) => {
            items[i] = { ...items[i], status: 'waiting', statusDetail: waitDetail };
            pushProgress(
              sheetIndex,
              `Report ${sheetIndex} of ${totalSheets}: ${waitDetail}`,
              0
            );
          }
        );

        updatedReports[sheetIndex] = scannedSheet;
        completedCount += 1;
        items[i] = {
          ...items[i],
          status: 'done',
          statusDetail: `${scannedSheet.summaryStats?.recognizedCells ?? 0} fields extracted`,
        };
      } catch (err: unknown) {
        const errorMessage =
          err instanceof Error
            ? err.message
            : 'Could not reach the scanning service.';
        const fallbackSheet =
          currentSheet || createEmptyReportSheet(sheetIndex, fileItem.name, fileItem.id);
        updatedReports[sheetIndex] = {
          ...fallbackSheet,
          recognitionStatus: 'failed',
          recognitionError: errorMessage,
        };
        completedCount += 1;
        items[i] = {
          ...items[i],
          status: 'failed',
          statusDetail: 'Scan failed (you can retry on Review)',
        };
      }

      pushProgress(
        sheetIndex,
        sheetIndex < totalSheets
          ? `Completed Report ${sheetIndex} of ${totalSheets} — moving to next report...`
          : `All ${totalSheets} ${totalSheets === 1 ? 'report' : 'reports'} scanned (100% done)`,
        0
      );

      // Gentle 2.5s spacing between sheets in multi-page batches to respect Free Tier Flash-Lite RPM
      if (hasMorePending && totalSheets > 1) {
        pushProgress(
          sheetIndex,
          `Completed Report ${sheetIndex} of ${totalSheets} — pacing 2.5s before next sheet...`,
          0
        );
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
    setReportsData(updatedReports);
    setIsRecognizing(false);
    setScanProgress(null);
    setDataVersion((v) => v + 1);
    setCurrentStep('review');
  };

  // Re-run recognition for a specific sheet on demand from Review Stage
  const handleReRunRecognition = async (sheetIndex: number) => {
    const fileItem = uploadedFiles[sheetIndex - 1];
    if (!fileItem) return;

    try {
      const res = await recognizeReportScan(fileItem.file);
      const convertedSheet = convertBackendResponseToReportSheet(res, sheetIndex, fileItem.id);
      setReportsData((prev) => ({
        ...prev,
        [sheetIndex]: {
          ...convertedSheet,
          recognitionStatus: 'success',
          recognitionError: undefined,
        },
      }));
      setDataVersion((v) => v + 1);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : 'Re-recognition failed';
      setReportsData((prev) => {
        const current = prev[sheetIndex];
        if (!current) return prev;
        return {
          ...prev,
          [sheetIndex]: {
            ...current,
            recognitionStatus: current.recognitionStatus === 'success' ? 'success' : 'failed',
            recognitionError: errMsg,
          },
        };
      });
    }
  };

  // Batch retry all failed sheets from Review Stage with pacing & automatic cooldown retry
  const handleRetryFailedSheets = async () => {
    if (batchRetryStatus || isRecognizing) return;

    const failedIndices = Object.values(reportsData)
      .filter((s) => s.recognitionStatus === 'failed')
      .map((s) => s.sheetIndex)
      .sort((a, b) => a - b);

    if (failedIndices.length === 0) return;

    for (let k = 0; k < failedIndices.length; k++) {
      const sheetIndex = failedIndices[k];
      const fileItem = uploadedFiles[sheetIndex - 1];
      if (!fileItem) continue;

      try {
        const scannedSheet = await scanSingleFileWithAutoRetry(
          fileItem,
          sheetIndex,
          (_frac, detail) => {
            setBatchRetryStatus({
              current: k + 1,
              total: failedIndices.length,
              sheetIndex,
              detail: `Retrying Report ${sheetIndex} (${k + 1}/${failedIndices.length}): ${detail}`,
            });
          },
          (waitDetail) => {
            setBatchRetryStatus({
              current: k + 1,
              total: failedIndices.length,
              sheetIndex,
              detail: `Report ${sheetIndex} (${k + 1}/${failedIndices.length}): ${waitDetail}`,
            });
          }
        );

        setReportsData((prev) => ({
          ...prev,
          [sheetIndex]: scannedSheet,
        }));
        setDataVersion((v) => v + 1);
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : 'Retry failed';
        setReportsData((prev) => {
          const current = prev[sheetIndex];
          if (!current) return prev;
          return {
            ...prev,
            [sheetIndex]: {
              ...current,
              recognitionStatus: 'failed',
              recognitionError: errMsg,
            },
          };
        });
      }

      if (k < failedIndices.length - 1) {
        setBatchRetryStatus({
          current: k + 1,
          total: failedIndices.length,
          sheetIndex,
          detail: `Pacing 2.5s before next failed sheet...`,
        });
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    }

    setBatchRetryStatus(null);
  };

  // Header field edit handler
  const handleUpdateHeader = (
    sheetIndex: number,
    field: HeaderFieldKey,
    value: string
  ) => {
    setDataVersion((v) => v + 1);
    setReportsData((prev) => {
      const sheet = prev[sheetIndex];
      if (!sheet) return prev;

      const newFlagged = { ...(sheet.headers.flaggedFields || {}) };
      if (field in newFlagged) {
        delete newFlagged[field];
      }

      // Update metadata item
      const meta = sheet.headers.metadata?.[field];
      const isCorrected = meta ? value !== meta.originalValue : true;
      const updatedMeta: FieldMetadata | undefined = meta
        ? {
            ...meta,
            currentValue: value,
            isCorrected,
            status: isCorrected ? 'corrected' : meta.originalValue ? 'needs_review' : 'empty',
          }
        : undefined;

      const updatedMetaObj: Partial<Record<HeaderFieldKey, FieldMetadata>> = {
        ...(sheet.headers.metadata || {}),
        [field]: updatedMeta,
      };

      return {
        ...prev,
        [sheetIndex]: {
          ...sheet,
          headers: {
            ...sheet.headers,
            [field]: value,
            flaggedFields: newFlagged,
            metadata: updatedMetaObj,
          },
          lastEditedAt: Date.now(),
        },
      };
    });
  };

  // Table row cell edit handler
  const handleUpdateRow = (
    sheetIndex: number,
    rowId: string,
    field: keyof Omit<ReportRowData, 'id' | 'flaggedFields' | 'metadata'>,
    value: string
  ) => {
    setDataVersion((v) => v + 1);
    setReportsData((prev) => {
      const sheet = prev[sheetIndex];
      if (!sheet) return prev;

      const updatedRows = sheet.rows.map((row) => {
        if (row.id !== rowId) return row;

        const newFlagged = { ...row.flaggedFields };
        if (newFlagged && field in newFlagged) {
          delete (newFlagged as Record<string, boolean>)[field];
        }

        // Update metadata item
        const meta = row.metadata?.[field as keyof typeof row.metadata];
        const isCorrected = meta ? value !== meta.originalValue : true;
        const updatedMeta: FieldMetadata = meta
          ? {
              ...meta,
              currentValue: value,
              isCorrected,
              status: isCorrected ? 'corrected' : meta.originalValue ? 'needs_review' : 'empty',
            }
          : {
              fieldId: `${row.id}_${String(field)}`,
              fieldName: String(field),
              section: field === 'pwh' || field === 'ordNo' ? 'table_subrow' : 'table',
              originalValue: '',
              currentValue: value,
              status: value ? 'corrected' : 'empty',
              isCorrected: Boolean(value),
              isConfirmed: false,
            };

        const updatedRowMeta = {
          ...(row.metadata || {}),
          [field]: updatedMeta,
        };

        const nextPwh = field === 'pwh' ? value : (row.pwh || '');
        const nextOrd = field === 'ordNo' ? value : (row.ordNo || '');
        const nextBatchAndOrder =
          field === 'pwh' || field === 'ordNo'
            ? [nextPwh ? `PWH: ${nextPwh}` : '', nextOrd ? `Ord No: ${nextOrd}` : '']
                .filter(Boolean)
                .join('\n')
            : field === 'batchAndOrder'
            ? value
            : row.batchAndOrder;

        return {
          ...row,
          [field]: value,
          batchAndOrder: nextBatchAndOrder,
          flaggedFields: newFlagged,
          metadata: updatedRowMeta,
        };
      });

      return {
        ...prev,
        [sheetIndex]: {
          ...sheet,
          rows: updatedRows,
          lastEditedAt: Date.now(),
        },
      };
    });
  };

  // Explicit confirmation of an individual field
  const handleConfirmField = (
    sheetIndex: number,
    rowId: string | 'header',
    fieldKey: string
  ) => {
    setDataVersion((v) => v + 1);
    setReportsData((prev) => {
      const sheet = prev[sheetIndex];
      if (!sheet) return prev;

      if (rowId === 'header') {
        const hKey = fieldKey as HeaderFieldKey;
        const meta = sheet.headers.metadata?.[hKey];
        if (!meta) return prev;

        const newFlagged = { ...(sheet.headers.flaggedFields || {}) };
        delete newFlagged[hKey];

        const newMeta: Partial<Record<HeaderFieldKey, FieldMetadata>> = {
          ...(sheet.headers.metadata || {}),
          [hKey]: { ...meta, status: 'confirmed', isConfirmed: true },
        };

        return {
          ...prev,
          [sheetIndex]: {
            ...sheet,
            headers: {
              ...sheet.headers,
              flaggedFields: newFlagged,
              metadata: newMeta,
            },
            lastEditedAt: Date.now(),
          },
        };
      }

      // Row cell confirm
      const updatedRows = sheet.rows.map((row) => {
        if (row.id !== rowId) return row;

        const meta = row.metadata?.[fieldKey as keyof typeof row.metadata];
        if (!meta) return row;

        const newFlagged = { ...row.flaggedFields };
        delete (newFlagged as Record<string, boolean>)[fieldKey];

        return {
          ...row,
          flaggedFields: newFlagged,
          metadata: {
            ...row.metadata,
            [fieldKey]: { ...meta, status: 'confirmed', isConfirmed: true },
          },
        };
      });

      return {
        ...prev,
        [sheetIndex]: {
          ...sheet,
          rows: updatedRows,
          lastEditedAt: Date.now(),
        },
      };
    });
  };

  // Revert a corrected field back to original OCR prediction
  const handleRevertField = (
    sheetIndex: number,
    rowId: string | 'header',
    fieldKey: string
  ) => {
    setDataVersion((v) => v + 1);
    setReportsData((prev) => {
      const sheet = prev[sheetIndex];
      if (!sheet) return prev;

      if (rowId === 'header') {
        const hKey = fieldKey as HeaderFieldKey;
        const meta = sheet.headers.metadata?.[hKey];
        if (!meta) return prev;

        const newMeta: Partial<Record<HeaderFieldKey, FieldMetadata>> = {
          ...(sheet.headers.metadata || {}),
          [hKey]: {
            ...meta,
            currentValue: meta.originalValue,
            isCorrected: false,
            status: meta.originalValue ? 'needs_review' : 'empty',
          },
        };

        return {
          ...prev,
          [sheetIndex]: {
            ...sheet,
            headers: {
              ...sheet.headers,
              [hKey]: meta.originalValue,
              metadata: newMeta,
            },
            lastEditedAt: Date.now(),
          },
        };
      }

      // Row cell revert
      const updatedRows = sheet.rows.map((row) => {
        if (row.id !== rowId) return row;

        const meta = row.metadata?.[fieldKey as keyof typeof row.metadata];
        if (!meta) return row;

        return {
          ...row,
          [fieldKey]: meta.originalValue,
          metadata: {
            ...row.metadata,
            [fieldKey]: {
              ...meta,
              currentValue: meta.originalValue,
              isCorrected: false,
              status: meta.originalValue ? 'needs_review' : 'empty',
            },
          },
        };
      });

      return {
        ...prev,
        [sheetIndex]: {
          ...sheet,
          rows: updatedRows,
          lastEditedAt: Date.now(),
        },
      };
    });
  };

  // Confirm all fields in an entire row
  const handleConfirmRow = (sheetIndex: number, rowId: string) => {
    setDataVersion((v) => v + 1);
    setReportsData((prev) => {
      const sheet = prev[sheetIndex];
      if (!sheet) return prev;

      const updatedRows = sheet.rows.map((row) => {
        if (row.id !== rowId) return row;

        const updatedRowMeta = { ...row.metadata };
        if (row.metadata) {
          Object.keys(row.metadata).forEach((k) => {
            const m = updatedRowMeta[k as keyof typeof updatedRowMeta];
            if (m && m.status === 'needs_review') {
              updatedRowMeta[k as keyof typeof updatedRowMeta] = {
                ...m,
                status: 'confirmed',
                isConfirmed: true,
              };
            }
          });
        }

        return {
          ...row,
          flaggedFields: {},
          metadata: updatedRowMeta,
        };
      });

      return {
        ...prev,
        [sheetIndex]: {
          ...sheet,
          rows: updatedRows,
          lastEditedAt: Date.now(),
        },
      };
    });
  };

  // Confirm all remaining review fields in the entire sheet
  const handleConfirmAllSheet = (sheetIndex: number) => {
    setDataVersion((v) => v + 1);
    setReportsData((prev) => {
      const sheet = prev[sheetIndex];
      if (!sheet) return prev;

      // Confirm headers
      const updatedHdrMeta: Partial<Record<HeaderFieldKey, FieldMetadata>> = {
        ...(sheet.headers.metadata || {}),
      };
      if (sheet.headers.metadata) {
        (Object.keys(sheet.headers.metadata) as HeaderFieldKey[]).forEach((k) => {
          const m = updatedHdrMeta[k];
          if (m && m.status === 'needs_review') {
            updatedHdrMeta[k] = {
              ...m,
              status: 'confirmed',
              isConfirmed: true,
            };
          }
        });
      }

      // Confirm rows
      const updatedRows = sheet.rows.map((row) => {
        const updatedRowMeta = { ...row.metadata };
        if (row.metadata) {
          Object.keys(row.metadata).forEach((k) => {
            const m = updatedRowMeta[k as keyof typeof updatedRowMeta];
            if (m && m.status === 'needs_review') {
              updatedRowMeta[k as keyof typeof updatedRowMeta] = {
                ...m,
                status: 'confirmed',
                isConfirmed: true,
              };
            }
          });
        }

        return {
          ...row,
          flaggedFields: {},
          metadata: updatedRowMeta,
        };
      });

      return {
        ...prev,
        [sheetIndex]: {
          ...sheet,
          headers: {
            ...sheet.headers,
            flaggedFields: {},
            metadata: updatedHdrMeta,
          },
          rows: updatedRows,
          lastEditedAt: Date.now(),
        },
      };
    });
  };

  // Set the selected active field for image scan coordinate highlighting
  const handleSelectField = (sheetIndex: number, fieldId: string) => {
    setReportsData((prev) => {
      const sheet = prev[sheetIndex];
      if (!sheet) return prev;
      return {
        ...prev,
        [sheetIndex]: {
          ...sheet,
          selectedFieldId: fieldId,
        },
      };
    });
  };

  // Toggle or clear verification flag for a cell
  const handleToggleFieldFlag = (sheetIndex: number, rowId: string, field: string) => {
    setDataVersion((v) => v + 1);
    setReportsData((prev) => {
      const sheet = prev[sheetIndex];
      if (!sheet) return prev;

      const updatedRows = sheet.rows.map((row) => {
        if (row.id !== rowId) return row;

        const currentFlag = Boolean(row.flaggedFields?.[field as keyof typeof row.flaggedFields]);
        const newFlagged = {
          ...row.flaggedFields,
          [field]: !currentFlag,
        };

        return {
          ...row,
          flaggedFields: newFlagged,
        };
      });

      return {
        ...prev,
        [sheetIndex]: {
          ...sheet,
          rows: updatedRows,
          lastEditedAt: Date.now(),
        },
      };
    });
  };

  // Reset a sheet back to empty DPR form
  const handleClearSheet = (sheetIndex: number) => {
    const file = uploadedFiles[sheetIndex - 1];
    setReportsData((prev) => ({
      ...prev,
      [sheetIndex]: createEmptyReportSheet(
        sheetIndex,
        file?.name || `Report_${sheetIndex}.jpg`,
        file?.id
      ),
    }));
    setDataVersion((v) => v + 1);
  };

  return (
    <div className="min-h-screen bg-[#f4f7fb] flex flex-col font-sans text-slate-800">
      {/* Top Application Header */}
      <Header />

      {/* Workflow Navigation */}
      <StepNavigation
        currentStep={currentStep}
        onStepChange={(step) => {
          if (step === 'review' && currentStep === 'upload' && uploadedFiles.length > 0) {
            handleProceedToReview();
          } else {
            setCurrentStep(step);
          }
        }}
        canNavigateToReview={uploadedFiles.length > 0}
      />

      {/* Main Workspace Stage */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {currentStep === 'upload' && (
          <UploadStage
            uploadedFiles={uploadedFiles}
            onAddFiles={handleAddFiles}
            onRemoveFile={handleRemoveFile}
            onClearFiles={handleClearFiles}
            onContinue={handleProceedToReview}
            isRecognizing={isRecognizing}
            scanProgress={scanProgress}
          />
        )}

        {currentStep === 'review' && (
          <ReviewStage
            uploadedFiles={uploadedFiles}
            reportsData={reportsData}
            onUpdateHeader={handleUpdateHeader}
            onUpdateRow={handleUpdateRow}
            onConfirmField={handleConfirmField}
            onRevertField={handleRevertField}
            onConfirmRow={handleConfirmRow}
            onConfirmAllSheet={handleConfirmAllSheet}
            onSelectField={handleSelectField}
            onReRunRecognition={handleReRunRecognition}
            onRetryFailedSheets={handleRetryFailedSheets}
            batchRetryStatus={batchRetryStatus}
            onToggleFieldFlag={handleToggleFieldFlag}
            onClearSheet={handleClearSheet}
            onBack={() => setCurrentStep('upload')}
            onContinue={() => setCurrentStep('download')}
          />
        )}

        {currentStep === 'download' && (
          <DownloadStage
            reportsData={reportsData}
            uploadedFiles={uploadedFiles}
            dataVersion={dataVersion}
            onBack={() => setCurrentStep('review')}
            onReset={handleResetWorkflow}
          />
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-200/60 py-4 text-xs text-slate-400">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 text-center">
          <span>Walvoil Production Planning &amp; Digitisation System • Process Completed</span>
        </div>
      </footer>
    </div>
  );
}

export default App;
