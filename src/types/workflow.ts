export type WorkflowStep = 'upload' | 'review' | 'download';

export interface WorkflowStepConfig {
  id: WorkflowStep;
  stepNumber: number;
  label: string;
  description: string;
}

export interface UploadedReportImage {
  id: string;
  file: File;
  previewUrl: string;
  name: string;
  size: number;
  formattedSize: string;
  type: string;
  lastModified: number;
}

export interface ReportSummaryInfo {
  docRevision: string;
  department: string;
  assemblyLine: string;
  activeBatch?: string;
  totalPages: number;
}

export type ScanItemStatus = 'queued' | 'scanning' | 'waiting' | 'done' | 'failed';

export interface ScanProgressItem {
  sheetIndex: number;
  fileName: string;
  status: ScanItemStatus;
  statusDetail?: string;
}

export interface ScanProgressState {
  currentSheet: number;
  totalSheets: number;
  completedSheets: number;
  percent: number;
  message: string;
  items: ScanProgressItem[];
}
