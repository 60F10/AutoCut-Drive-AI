import type {
  AnalyzeJobStage,
  AnalyzeJobSyncEntry,
  PcJobSyncEntry,
  QueueItem,
  RenderJobTarget,
} from '../types';
import { formatPcJobStatusLabel } from './videoPipeline';

export type FlowStep = 'carpeta' | 'analizar' | 'renderizar' | 'acabado';

export type TaskStatus = 'idle' | 'running' | 'waiting' | 'error' | 'done';

export interface ActiveTask {
  step: FlowStep;
  status: TaskStatus;
  task: string;
  subtask: string | null;
  percent: number | null;
  engine: 'pc' | 'cloud' | 'local' | null;
  errorMessage: string | null;
  updatedAt: number | null;
}

export interface DeriveActiveTaskInput {
  item: QueueItem | null;
  analyzeJob?: AnalyzeJobSyncEntry;
  renderJob?: PcJobSyncEntry;
  uploadProgress?: {
    clipIndex: number;
    totalClips: number;
    percent: number;
    message: string;
  } | null;
  isUploadingThisItem: boolean;
  localRenderProgress?: { percent: number; message: string } | null;
  isLocalRenderingThisItem: boolean;
}

export const FLOW_STEPS: { id: FlowStep; label: string }[] = [
  { id: 'carpeta', label: 'Carpeta' },
  { id: 'analizar', label: 'Analizar' },
  { id: 'renderizar', label: 'Renderizar' },
  { id: 'acabado', label: 'Acabado' },
];

export function stepIndex(step: FlowStep): number {
  return FLOW_STEPS.findIndex((entry) => entry.id === step);
}

const ANALYZE_STAGE_SUBTASKS: Record<AnalyzeJobStage, string> = {
  descarga: 'Descargando brutos de Drive',
  transcripcion: 'Transcribiendo audio (Whisper)',
  vision: 'Revisando imágenes con Gemini',
  guion: 'Escribiendo la historia',
  revision: 'Revisando el guion',
};

const TRAILING_PERCENT_REGEX = /\s*\(\d+%\)\s*$/;

function clampPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function parseTimestampMs(value?: string | number | null): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveUpdatedAt(...candidates: Array<string | number | null | undefined>): number | null {
  for (const candidate of candidates) {
    const ts = parseTimestampMs(candidate);
    if (ts !== null) {
      return ts;
    }
  }
  return null;
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

function resolveAnalyzeEngine(
  analyzeJob?: AnalyzeJobSyncEntry,
  item?: QueueItem
): RenderJobTarget {
  const target =
    analyzeJob?.manifest.claimedBy ?? analyzeJob?.manifest.target ?? item?.analyzeJobTarget;
  return target === 'pc' ? 'pc' : 'cloud';
}

function resolveRenderEngine(
  renderJob?: PcJobSyncEntry,
  item?: QueueItem
): RenderJobTarget {
  const target = renderJob?.manifest.claimedBy ?? renderJob?.manifest.target ?? item?.pcJobTarget;
  return target === 'cloud' ? 'cloud' : 'pc';
}

function stripTrailingPercent(label: string): string | null {
  const cleaned = label.replace(TRAILING_PERCENT_REGEX, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function deriveActiveTask(input: DeriveActiveTaskInput): ActiveTask {
  const {
    item,
    analyzeJob,
    renderJob,
    uploadProgress,
    isUploadingThisItem,
    localRenderProgress,
    isLocalRenderingThisItem,
  } = input;

  // 1. No active item selected
  if (!item) {
    return {
      step: 'carpeta',
      status: 'idle',
      task: 'Elige una carpeta o un vídeo',
      subtask: null,
      percent: null,
      engine: null,
      errorMessage: null,
      updatedAt: null,
    };
  }

  // 2. Uploading raw clips to Drive for this item
  if (isUploadingThisItem && uploadProgress) {
    const uploadStep: FlowStep =
      item.stage === 'analyzing' || !item.analysis ? 'analizar' : 'renderizar';
    const uploadEngine =
      uploadStep === 'analizar'
        ? (analyzeJob?.manifest.claimedBy ??
            analyzeJob?.manifest.target ??
            item.analyzeJobTarget ??
            null)
        : (renderJob?.manifest.claimedBy ?? renderJob?.manifest.target ?? item.pcJobTarget ?? null);

    return {
      step: uploadStep,
      status: 'running',
      task: 'Subiendo brutos a Drive',
      subtask: `Clip ${uploadProgress.clipIndex}/${uploadProgress.totalClips}`,
      percent: clampPercent(uploadProgress.percent),
      engine: uploadEngine,
      errorMessage: null,
      updatedAt: parseTimestampMs(item.lastUpdated),
    };
  }

  // 3. Analyzing (including "Rehacer historia" when item.analysis already exists and item.stage === 'analyzing')
  const activeAnalyzeJob =
    analyzeJob &&
    (analyzeJob.manifest.status === 'pending' || analyzeJob.manifest.status === 'processing')
      ? analyzeJob
      : undefined;
  const isItemAnalyzeJobActive =
    !analyzeJob &&
    item.stage !== 'error' &&
    item.stage !== 'completed' &&
    (item.analyzeJobStatus === 'pending' || item.analyzeJobStatus === 'processing');

  if (item.stage === 'analyzing' || activeAnalyzeJob || isItemAnalyzeJobActive) {
    const isPending = activeAnalyzeJob
      ? activeAnalyzeJob.manifest.status === 'pending'
      : item.analyzeJobStatus === 'pending';
    const engine = resolveAnalyzeEngine(activeAnalyzeJob, item);
    const stage = activeAnalyzeJob?.manifest.stage ?? item.analyzeJobStage;
    const subtask = isPending
      ? 'Esperando a que el PC o la nube lo recoja'
      : stage
        ? (ANALYZE_STAGE_SUBTASKS[stage] ?? null)
        : firstNonEmpty(item.stageDetail);
    const percent = clampPercent(
      activeAnalyzeJob?.manifest.progress ?? item.analyzeJobProgress ?? item.progress
    );

    return {
      step: 'analizar',
      status: isPending ? 'waiting' : 'running',
      task: engine === 'pc' ? 'Analizando en el PC' : 'Analizando en la nube',
      subtask,
      percent,
      engine,
      errorMessage: null,
      updatedAt: resolveUpdatedAt(
        activeAnalyzeJob?.manifest.updatedAt,
        activeAnalyzeJob?.modifiedTime,
        activeAnalyzeJob?.manifest.createdAt,
        item.analyzeJobCreatedAt,
        item.lastUpdated
      ),
    };
  }

  // 4. Local FFmpeg.wasm render on this device
  if (isLocalRenderingThisItem) {
    return {
      step: 'renderizar',
      status: 'running',
      task: 'Renderizando en este dispositivo',
      subtask: firstNonEmpty(localRenderProgress?.message),
      percent: localRenderProgress ? clampPercent(localRenderProgress.percent) : null,
      engine: 'local',
      errorMessage: null,
      updatedAt: parseTimestampMs(item.lastUpdated),
    };
  }

  // 5. Remote PC or Cloud render job in pending/processing state
  const activeRenderJob =
    renderJob &&
    (renderJob.manifest.status === 'pending' || renderJob.manifest.status === 'processing')
      ? renderJob
      : undefined;
  const effectiveRenderStatus: 'pending' | 'processing' | null = activeRenderJob
    ? (activeRenderJob.manifest.status as 'pending' | 'processing')
    : !renderJob &&
        item.stage !== 'error' &&
        (item.pcJobStatus === 'pending' || item.pcJobStatus === 'processing')
      ? item.pcJobStatus
      : null;

  if (effectiveRenderStatus) {
    const engine = resolveRenderEngine(activeRenderJob, item);
    const rawProgress = activeRenderJob?.manifest.progress ?? item.pcJobProgress ?? item.progress;
    const percent = clampPercent(rawProgress);
    const stage = activeRenderJob?.manifest.stage ?? item.pcJobStage;
    const formattedLabel = formatPcJobStatusLabel(
      effectiveRenderStatus,
      percent ?? 0,
      engine,
      stage
    );

    return {
      step: 'renderizar',
      status: effectiveRenderStatus === 'pending' ? 'waiting' : 'running',
      task: engine === 'cloud' ? 'Renderizando en la nube' : 'Renderizando en el PC',
      subtask: stripTrailingPercent(formattedLabel),
      percent,
      engine,
      errorMessage: null,
      updatedAt: resolveUpdatedAt(
        activeRenderJob?.manifest.updatedAt,
        activeRenderJob?.modifiedTime,
        activeRenderJob?.manifest.createdAt,
        item.pcJobCreatedAt,
        item.lastUpdated
      ),
    };
  }

  // 6. Error state on item, analyze job, or render job
  const hasAnalyzeError =
    analyzeJob?.manifest.status === 'error' || (!analyzeJob && item.analyzeJobStatus === 'error');
  const hasRenderError =
    renderJob?.manifest.status === 'error' || (!renderJob && item.pcJobStatus === 'error');

  if (item.stage === 'error' || hasAnalyzeError || hasRenderError) {
    let errorStep: 'analizar' | 'renderizar';
    if (hasRenderError && !hasAnalyzeError) {
      errorStep = 'renderizar';
    } else if (hasAnalyzeError && !hasRenderError) {
      errorStep = 'analizar';
    } else if (hasRenderError && hasAnalyzeError) {
      const analyzeTs = resolveUpdatedAt(
        analyzeJob?.manifest.finishedAt,
        analyzeJob?.manifest.updatedAt,
        analyzeJob?.modifiedTime,
        item.analyzeJobCreatedAt
      );
      const renderTs = resolveUpdatedAt(
        renderJob?.manifest.finishedAt,
        renderJob?.manifest.updatedAt,
        renderJob?.modifiedTime,
        item.pcJobCreatedAt
      );
      if (analyzeTs !== null && renderTs !== null) {
        errorStep = renderTs >= analyzeTs ? 'renderizar' : 'analizar';
      } else {
        errorStep = item.analysis ? 'renderizar' : 'analizar';
      }
    } else {
      errorStep = item.analysis || firstNonEmpty(item.pcJobError) ? 'renderizar' : 'analizar';
    }

    const errorMessage =
      errorStep === 'analizar'
        ? firstNonEmpty(
            analyzeJob?.manifest.errorMessage,
            item.analyzeJobError,
            item.errorMessage,
            renderJob?.manifest.errorMessage,
            item.pcJobError
          )
        : firstNonEmpty(
            renderJob?.manifest.errorMessage,
            item.pcJobError,
            item.errorMessage,
            analyzeJob?.manifest.errorMessage,
            item.analyzeJobError
          );

    const engine =
      errorStep === 'analizar'
        ? (analyzeJob?.manifest.claimedBy ??
            analyzeJob?.manifest.target ??
            item.analyzeJobTarget ??
            null)
        : (renderJob?.manifest.claimedBy ?? renderJob?.manifest.target ?? item.pcJobTarget ?? null);

    return {
      step: errorStep,
      status: 'error',
      task: errorStep === 'analizar' ? 'Error al analizar' : 'Error al renderizar',
      subtask: null,
      percent: null,
      engine,
      errorMessage,
      updatedAt:
        errorStep === 'analizar'
          ? resolveUpdatedAt(
              analyzeJob?.manifest.finishedAt,
              analyzeJob?.manifest.updatedAt,
              analyzeJob?.modifiedTime,
              item.lastUpdated
            )
          : resolveUpdatedAt(
              renderJob?.manifest.finishedAt,
              renderJob?.manifest.updatedAt,
              renderJob?.modifiedTime,
              item.lastUpdated
            ),
    };
  }

  // 7. Completed video
  const isCompleted =
    item.stage === 'completed' ||
    renderJob?.manifest.status === 'completed' ||
    (!renderJob && item.pcJobStatus === 'completed') ||
    Boolean(item.editedUrl) ||
    Boolean(item.pcOutputDriveId);

  if (isCompleted) {
    const engine =
      renderJob?.manifest.claimedBy ??
      renderJob?.manifest.target ??
      item.pcJobTarget ??
      (item.editedUrl && !item.pcOutputDriveId ? 'local' : null);

    return {
      step: 'acabado',
      status: 'done',
      task: 'Vídeo listo',
      subtask: null,
      percent: 100,
      engine,
      errorMessage: null,
      updatedAt: resolveUpdatedAt(
        item.completedAt,
        renderJob?.manifest.finishedAt,
        renderJob?.manifest.updatedAt,
        renderJob?.modifiedTime,
        item.lastUpdated
      ),
    };
  }

  // 8. Analysis ready -> review cuts & render
  if (item.analysis) {
    return {
      step: 'renderizar',
      status: 'idle',
      task: 'Revisa los cortes y renderiza',
      subtask: null,
      percent: null,
      engine: null,
      errorMessage: null,
      updatedAt: resolveUpdatedAt(
        analyzeJob?.manifest.finishedAt,
        analyzeJob?.manifest.updatedAt,
        item.lastUpdated
      ),
    };
  }

  // 9. Fallback -> ready to analyze
  return {
    step: 'analizar',
    status: 'idle',
    task: 'Listo para analizar',
    subtask: null,
    percent: null,
    engine: null,
    errorMessage: null,
    updatedAt: parseTimestampMs(item.lastUpdated),
  };
}
