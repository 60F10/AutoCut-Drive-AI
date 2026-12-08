import { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CloudUpload,
  Download,
  ExternalLink,
  Film,
  Layers,
  Loader2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AnalyzeJobSyncEntry,
  DriveFileMeta,
  PcJobSyncEntry,
  QueueItem,
} from '../types';
import {
  bucketForItem,
  groupRenderJobs,
  latestAnalyzeByQueueItem,
  type HistoryBucket,
} from '../utils/historyFilters';
import { formatDriveThumbnailUrl } from '../utils/videoPipeline';

export interface HistoryViewProps {
  items: QueueItem[];
  pcJobs: PcJobSyncEntry[];
  analyzeJobs: AnalyzeJobSyncEntry[];
  pcOutputs: DriveFileMeta[];
  activeItemId: string | null;
  onOpenItem: (id: string) => void;
  onOpenRemoteAnalyze: (jobFileId: string) => string | null | void;
  onOpenRemoteRender: (jobFileId: string) => string | null | void;
  downloadingOutputId: string | null;
  downloadProgress: Record<string, number>;
  onDownloadPcOutput: (outputFile: DriveFileMeta, triggerSave?: boolean) => void;
  onRequestDriveUpload: (itemId: string) => void;
  onOpenCleanup?: () => void;
}

interface PreviousAttempt {
  id: string;
  kind: 'render' | 'analyze';
  statusLabel: string;
  timestampMs: number | null;
  detail: string | null;
}

type HistoryRowSourceKind = 'analyze' | 'render' | 'item' | 'output';

interface HistoryRow {
  rowKey: string;
  bucket: HistoryBucket;
  itemId: string | null;
  sourceJobFileId: string | null;
  sourceKind: HistoryRowSourceKind;
  analyzeStatus?: AnalyzeJobSyncEntry['manifest']['status'];
  title: string;
  projectLabel: string;
  timestampMs: number | null;
  statusLabel: string;
  statusTone: 'cyan' | 'emerald' | 'amber' | 'rose' | 'muted';
  thumbnailUrl?: string;
  isMultiClip: boolean;
  isAnalyzeOnly: boolean;
  previousAttempts: PreviousAttempt[];
  downloadableOutput?: DriveFileMeta;
  driveWebViewLink?: string;
  canUploadToDrive: boolean;
}

interface SectionConfig {
  id: HistoryBucket;
  title: string;
  emptyText: string;
  defaultOpen: boolean;
  accentClass: string;
}

const SECTION_CONFIGS: SectionConfig[] = [
  {
    id: 'en_curso',
    title: 'En curso',
    emptyText: 'No hay vídeos en curso ahora mismo.',
    defaultOpen: true,
    accentClass: 'text-[#00f0ff]',
  },
  {
    id: 'listos',
    title: 'Listos',
    emptyText: 'Todavía no hay vídeos terminados.',
    defaultOpen: true,
    accentClass: 'text-[#34d399]',
  },
  {
    id: 'con_error',
    title: 'Con error',
    emptyText: 'Sin vídeos con error.',
    defaultOpen: false,
    accentClass: 'text-[#ff5c9f]',
  },
  {
    id: 'sin_usar',
    title: 'Sin usar',
    emptyText: 'No hay vídeos antiguos sin usar.',
    defaultOpen: false,
    accentClass: 'text-[#8EA2BD]',
  },
];

const PAGE_SIZE = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function nonEmptyTrimmed(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseIsoMs(value?: string | null): number | null {
  const safe = nonEmptyTrimmed(value);
  if (!safe) return null;
  const parsed = Date.parse(safe);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatRelativeDateEs(timestampMs: number | null, nowMs: number): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) {
    return 'sin fecha';
  }
  const diffMs = Math.max(0, nowMs - timestampMs);
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return 'ahora';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes === 1 ? 'hace 1 min' : `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? 'hace 1 hora' : `hace ${hours} horas`;
  const days = Math.floor(hours / 24);
  if (days < 30) return days === 1 ? 'hace 1 día' : `hace ${days} días`;
  const months = Math.floor(days / 30);
  if (months < 12) return months === 1 ? 'hace 1 mes' : `hace ${months} meses`;
  const years = Math.floor(days / 365);
  return years === 1 ? 'hace 1 año' : `hace ${years} años`;
}

function formatRenderAttemptStatus(status: PcJobSyncEntry['manifest']['status']): string {
  switch (status) {
    case 'completed':
      return 'Completado';
    case 'error':
      return 'Error';
    case 'processing':
      return 'Procesando';
    case 'pending':
      return 'En cola';
    default:
      return status;
  }
}

function formatAnalyzeAttemptStatus(status: AnalyzeJobSyncEntry['manifest']['status']): string {
  switch (status) {
    case 'analyzed':
      return 'Analizado';
    case 'error':
      return 'Error';
    case 'processing':
      return 'Analizando';
    case 'pending':
      return 'En cola';
    default:
      return status;
  }
}

function resolveItemStatus(
  item: QueueItem,
  bucket: HistoryBucket,
  hasDriveOutput: boolean
): { label: string; tone: HistoryRow['statusTone'] } {
  if (bucket === 'con_error') {
    if (item.pcJobStatus === 'error') {
      return { label: 'Error render', tone: 'rose' };
    }
    if (item.analyzeJobStatus === 'error') {
      return { label: 'Error análisis', tone: 'rose' };
    }
    return { label: 'Con error', tone: 'rose' };
  }

  if (bucket === 'listos') {
    if (hasDriveOutput) {
      return { label: 'En Drive', tone: 'emerald' };
    }
    if (nonEmptyTrimmed(item.editedUrl)) {
      return { label: 'Listo local', tone: 'cyan' };
    }
    return { label: 'Listo', tone: 'emerald' };
  }

  if (bucket === 'sin_usar') {
    return item.analysis
      ? { label: 'Analizado', tone: 'muted' }
      : { label: 'Sin usar', tone: 'muted' };
  }

  // en_curso
  if (item.stage === 'downloading') return { label: 'Descargando', tone: 'cyan' };
  if (item.stage === 'uploading') return { label: 'Subiendo', tone: 'cyan' };
  if (item.stage === 'rendering' || item.pcJobStatus === 'processing') {
    return { label: 'Renderizando', tone: 'cyan' };
  }
  if (item.pcJobStatus === 'pending') return { label: 'En cola render', tone: 'cyan' };
  if (item.stage === 'analyzing' || item.analyzeJobStatus === 'processing') {
    return { label: 'Analizando', tone: 'cyan' };
  }
  if (item.analyzeJobStatus === 'pending') return { label: 'En cola análisis', tone: 'cyan' };
  if (item.analysis) return { label: 'Analizado', tone: 'amber' };
  return { label: 'Pendiente', tone: 'muted' };
}

function statusTextClass(tone: HistoryRow['statusTone']): string {
  switch (tone) {
    case 'cyan':
      return 'text-[#00f0ff]';
    case 'emerald':
      return 'text-[#34d399]';
    case 'amber':
      return 'text-[#fcee0a]';
    case 'rose':
      return 'text-[#ff5c9f]';
    default:
      return 'text-[#8EA2BD]';
  }
}

function actionLabelForRow(row: HistoryRow): string {
  if (row.bucket === 'listos') return 'Ver';
  if (row.bucket === 'con_error') return 'Reintentar';
  return 'Continuar';
}

function safeHttpsUrl(url?: string | null): string | null {
  const trimmed = nonEmptyTrimmed(url);
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function renderGroupKeyForJob(entry: PcJobSyncEntry): string {
  const queueId = nonEmptyTrimmed(entry.manifest.queueItemId);
  if (queueId) return `queue:${queueId}`;
  const outputName = nonEmptyTrimmed(entry.manifest.outputFileName);
  if (outputName) return `output:${outputName}`;
  return `file:${entry.jobFileId}`;
}

function analyzeGroupKeyForJob(entry: AnalyzeJobSyncEntry): string {
  const queueId = nonEmptyTrimmed(entry.manifest.queueItemId);
  if (queueId) return `queue:${queueId}`;
  return `file:${entry.jobFileId}`;
}

function RowThumbnail({
  thumbnailUrl,
  isMultiClip,
  isAnalyzeOnly,
}: {
  thumbnailUrl?: string;
  isMultiClip: boolean;
  isAnalyzeOnly: boolean;
}) {
  const [failed, setFailed] = useState(false);

  if (thumbnailUrl && !failed) {
    return (
      <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-md border border-[#00f0ff]/20 bg-[#05060a]">
        <img
          src={thumbnailUrl}
          alt=""
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      </div>
    );
  }

  return (
    <div
      className="flex h-12 w-12 shrink-0 items-center justify-center rounded-md border border-[#00f0ff]/20 bg-[#05060a] text-[#8EA2BD]"
      aria-hidden="true"
    >
      {isMultiClip ? (
        <Layers className="h-5 w-5 text-[#ff5c9f]" />
      ) : isAnalyzeOnly ? (
        <Sparkles className="h-5 w-5 text-[#fcee0a]" />
      ) : (
        <Film className="h-5 w-5 text-[#00f0ff]" />
      )}
    </div>
  );
}

export function HistoryView({
  items,
  pcJobs,
  analyzeJobs,
  pcOutputs,
  activeItemId,
  onOpenItem,
  onOpenRemoteAnalyze,
  onOpenRemoteRender,
  downloadingOutputId,
  downloadProgress,
  onDownloadPcOutput,
  onRequestDriveUpload,
  onOpenCleanup,
}: HistoryViewProps) {
  const [openSections, setOpenSections] = useState<Record<HistoryBucket, boolean>>({
    en_curso: true,
    listos: true,
    con_error: false,
    sin_usar: false,
  });

  const [visibleLimits, setVisibleLimits] = useState<Record<HistoryBucket, number>>({
    en_curso: PAGE_SIZE,
    listos: PAGE_SIZE,
    con_error: PAGE_SIZE,
    sin_usar: PAGE_SIZE,
  });

  const [expandedAttemptKeys, setExpandedAttemptKeys] = useState<Record<string, boolean>>({});

  const nowMs = useMemo(() => Date.now(), [items, pcJobs, analyzeJobs, pcOutputs]);

  const sectionsByBucket = useMemo<Record<HistoryBucket, HistoryRow[]>>(() => {
    const { latest: latestRenders, superseded: supersededRenders } = groupRenderJobs(pcJobs);
    const { latest: latestAnalyzes, older: olderAnalyzes } = latestAnalyzeByQueueItem(analyzeJobs);

    // Map superseded render jobs by group key
    const supersededRendersByGroup = new Map<string, PcJobSyncEntry[]>();
    for (const job of supersededRenders) {
      const key = renderGroupKeyForJob(job);
      const list = supersededRendersByGroup.get(key);
      if (list) list.push(job);
      else supersededRendersByGroup.set(key, [job]);
    }

    // Map older analyze jobs by group key
    const olderAnalyzesByGroup = new Map<string, AnalyzeJobSyncEntry[]>();
    for (const job of olderAnalyzes) {
      const key = analyzeGroupKeyForJob(job);
      const list = olderAnalyzesByGroup.get(key);
      if (list) list.push(job);
      else olderAnalyzesByGroup.set(key, [job]);
    }

    // Index latest renders & analyzes for O(1) lookup by queueItemId / jobFileId / outputFileName
    const renderByQueueId = new Map<string, PcJobSyncEntry>();
    const renderByFileId = new Map<string, PcJobSyncEntry>();
    const renderByOutputName = new Map<string, PcJobSyncEntry>();
    for (const job of latestRenders) {
      renderByFileId.set(job.jobFileId, job);
      const qId = nonEmptyTrimmed(job.manifest.queueItemId);
      if (qId && !renderByQueueId.has(qId)) renderByQueueId.set(qId, job);
      const outName = nonEmptyTrimmed(job.manifest.outputFileName);
      if (outName && !renderByOutputName.has(outName)) renderByOutputName.set(outName, job);
    }

    const analyzeByQueueId = new Map<string, AnalyzeJobSyncEntry>();
    const analyzeByFileId = new Map<string, AnalyzeJobSyncEntry>();
    for (const job of latestAnalyzes) {
      analyzeByFileId.set(job.jobFileId, job);
      const qId = nonEmptyTrimmed(job.manifest.queueItemId);
      if (qId && !analyzeByQueueId.has(qId)) analyzeByQueueId.set(qId, job);
    }

    const outputById = new Map<string, DriveFileMeta>();
    const outputByName = new Map<string, DriveFileMeta>();
    for (const out of pcOutputs) {
      outputById.set(out.id, out);
      if (out.name && !outputByName.has(out.name)) outputByName.set(out.name, out);
    }

    const matchedRenderFileIds = new Set<string>();
    const matchedAnalyzeFileIds = new Set<string>();
    const matchedOutputIds = new Set<string>();
    const matchedOutputNames = new Set<string>();

    const buckets: Record<HistoryBucket, HistoryRow[]> = {
      en_curso: [],
      listos: [],
      con_error: [],
      sin_usar: [],
    };

    const buildAttemptsList = (
      renderJob?: PcJobSyncEntry,
      analyzeJob?: AnalyzeJobSyncEntry
    ): PreviousAttempt[] => {
      const attempts: PreviousAttempt[] = [];
      if (renderJob) {
        const prevRenders = supersededRendersByGroup.get(renderGroupKeyForJob(renderJob)) ?? [];
        for (const prev of prevRenders) {
          attempts.push({
            id: `r:${prev.jobFileId}`,
            kind: 'render',
            statusLabel: formatRenderAttemptStatus(prev.manifest.status),
            timestampMs:
              parseIsoMs(prev.manifest.finishedAt) ??
              parseIsoMs(prev.manifest.createdAt) ??
              parseIsoMs(prev.modifiedTime),
            detail: nonEmptyTrimmed(prev.manifest.errorMessage),
          });
        }
      }
      if (analyzeJob) {
        const prevAnalyzes = olderAnalyzesByGroup.get(analyzeGroupKeyForJob(analyzeJob)) ?? [];
        for (const prev of prevAnalyzes) {
          attempts.push({
            id: `a:${prev.jobFileId}`,
            kind: 'analyze',
            statusLabel: formatAnalyzeAttemptStatus(prev.manifest.status),
            timestampMs:
              parseIsoMs(prev.manifest.finishedAt) ??
              parseIsoMs(prev.manifest.createdAt) ??
              parseIsoMs(prev.modifiedTime),
            detail: nonEmptyTrimmed(prev.manifest.errorMessage),
          });
        }
      }
      attempts.sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0));
      return attempts;
    };

    // 1. All QueueItems (each appears once)
    for (const item of items) {
      const bucket = bucketForItem(item, nowMs);

      const matchedRender =
        renderByQueueId.get(item.id) ??
        (item.pcJobFileId ? renderByFileId.get(item.pcJobFileId) : undefined) ??
        (item.outputFileName ? renderByOutputName.get(item.outputFileName) : undefined);

      const matchedAnalyze =
        analyzeByQueueId.get(item.id) ??
        (item.analyzeJobFileId ? analyzeByFileId.get(item.analyzeJobFileId) : undefined);

      if (matchedRender) matchedRenderFileIds.add(matchedRender.jobFileId);
      if (matchedAnalyze) matchedAnalyzeFileIds.add(matchedAnalyze.jobFileId);

      const matchedOutput =
        (item.pcOutputDriveId ? outputById.get(item.pcOutputDriveId) : undefined) ??
        (item.uploadedDriveId ? outputById.get(item.uploadedDriveId) : undefined) ??
        matchedRender?.outputFile ??
        (matchedRender?.manifest.outputDriveId
          ? outputById.get(matchedRender.manifest.outputDriveId)
          : undefined) ??
        (item.outputFileName ? outputByName.get(item.outputFileName) : undefined);

      if (matchedOutput) {
        matchedOutputIds.add(matchedOutput.id);
        if (matchedOutput.name) matchedOutputNames.add(matchedOutput.name);
      }
      if (item.pcOutputDriveId) matchedOutputIds.add(item.pcOutputDriveId);
      if (item.uploadedDriveId) matchedOutputIds.add(item.uploadedDriveId);
      if (item.outputFileName) matchedOutputNames.add(item.outputFileName);

      const hasDriveOutput =
        Boolean(nonEmptyTrimmed(item.uploadedDriveId)) ||
        Boolean(nonEmptyTrimmed(item.pcOutputDriveId)) ||
        Boolean(matchedOutput);

      const status = resolveItemStatus(item, bucket, hasDriveOutput);
      const rawThumb =
        matchedOutput?.thumbnailLink ??
        matchedRender?.outputFile?.thumbnailLink ??
        item.imageFiles?.find((img) => Boolean(nonEmptyTrimmed(img.thumbnailLink)))?.thumbnailLink;

      const timestampMs =
        (bucket === 'listos' && typeof item.completedAt === 'number' && Number.isFinite(item.completedAt)
          ? item.completedAt
          : null) ??
        (Number.isFinite(item.lastUpdated) && item.lastUpdated > 0 ? item.lastUpdated : null) ??
        parseIsoMs(matchedRender?.manifest.createdAt) ??
        parseIsoMs(matchedAnalyze?.manifest.createdAt) ??
        parseIsoMs(item.modifiedTime);

      const title =
        nonEmptyTrimmed(item.analysis?.titulo_interno) ??
        nonEmptyTrimmed(item.projectName) ??
        nonEmptyTrimmed(item.originalName) ??
        'Vídeo sin título';

      const projectLabel =
        nonEmptyTrimmed(item.projectFolderName) ??
        nonEmptyTrimmed(item.projectName) ??
        nonEmptyTrimmed(matchedOutput?.parentFolderName) ??
        (item.source === 'local'
          ? 'Archivo local'
          : item.source === 'demo'
            ? 'Demo'
            : 'Carpeta Drive');

      buckets[bucket].push({
        rowKey: `item:${item.id}`,
        bucket,
        itemId: item.id,
        sourceJobFileId:
          matchedRender?.jobFileId ??
          matchedAnalyze?.jobFileId ??
          item.pcJobFileId ??
          item.analyzeJobFileId ??
          null,
        sourceKind: 'item',
        title,
        projectLabel,
        timestampMs,
        statusLabel: status.label,
        statusTone: status.tone,
        thumbnailUrl: formatDriveThumbnailUrl(rawThumb, 200),
        isMultiClip: Boolean(item.isMultiClip),
        isAnalyzeOnly: false,
        previousAttempts: buildAttemptsList(matchedRender, matchedAnalyze),
        downloadableOutput: bucket === 'listos' ? matchedOutput : undefined,
        driveWebViewLink:
          bucket === 'listos'
            ? matchedOutput?.webViewLink ??
              item.pcOutputWebViewLink ??
              item.uploadedWebViewLink ??
              matchedRender?.manifest.outputWebViewLink
            : undefined,
        canUploadToDrive:
          bucket === 'listos' && Boolean(nonEmptyTrimmed(item.editedUrl)) && !hasDriveOutput,
      });
    }

    // 2. Unmatched latest render jobs (remote renders not currently in items)
    const matchedOrphanQueueIds = new Set<string>();
    for (const job of latestRenders) {
      if (matchedRenderFileIds.has(job.jobFileId)) continue;

      const qId = nonEmptyTrimmed(job.manifest.queueItemId);
      const pairedAnalyze = qId ? analyzeByQueueId.get(qId) : undefined;
      if (pairedAnalyze && !matchedAnalyzeFileIds.has(pairedAnalyze.jobFileId)) {
        matchedAnalyzeFileIds.add(pairedAnalyze.jobFileId);
      }
      if (qId) matchedOrphanQueueIds.add(qId);

      const matchedOutput =
        job.outputFile ??
        (job.manifest.outputDriveId ? outputById.get(job.manifest.outputDriveId) : undefined) ??
        (job.manifest.outputFileName ? outputByName.get(job.manifest.outputFileName) : undefined);

      if (matchedOutput) {
        matchedOutputIds.add(matchedOutput.id);
        if (matchedOutput.name) matchedOutputNames.add(matchedOutput.name);
      }
      if (job.manifest.outputDriveId) matchedOutputIds.add(job.manifest.outputDriveId);
      if (job.manifest.outputFileName) matchedOutputNames.add(job.manifest.outputFileName);

      const status = job.manifest.status;
      const bucket: HistoryBucket =
        status === 'pending' || status === 'processing'
          ? 'en_curso'
          : status === 'completed'
            ? 'listos'
            : 'con_error';

      const statusLabel =
        status === 'pending'
          ? 'En cola render'
          : status === 'processing'
            ? 'Renderizando'
            : status === 'completed'
              ? 'En Drive'
              : 'Error render';
      const statusTone: HistoryRow['statusTone'] =
        status === 'completed' ? 'emerald' : status === 'error' ? 'rose' : 'cyan';

      const rawThumb =
        matchedOutput?.thumbnailLink ??
        job.manifest.imageFiles?.find((img) => Boolean(nonEmptyTrimmed(img.thumbnailLink)))
          ?.thumbnailLink;

      const timestampMs =
        parseIsoMs(job.manifest.finishedAt) ??
        parseIsoMs(job.manifest.updatedAt) ??
        parseIsoMs(job.manifest.createdAt) ??
        parseIsoMs(job.modifiedTime);

      buckets[bucket].push({
        rowKey: `render:${job.jobFileId}`,
        bucket,
        itemId: null,
        sourceJobFileId: job.jobFileId,
        sourceKind: 'render',
        title:
          nonEmptyTrimmed(job.manifest.title) ??
          nonEmptyTrimmed(job.manifest.outputFileName) ??
          job.jobFileName,
        projectLabel:
          nonEmptyTrimmed(job.manifest.projectFolderName) ??
          nonEmptyTrimmed(matchedOutput?.parentFolderName) ??
          'Render remoto',
        timestampMs,
        statusLabel,
        statusTone,
        thumbnailUrl: formatDriveThumbnailUrl(rawThumb, 200),
        isMultiClip: Boolean(job.manifest.isMultiClip),
        isAnalyzeOnly: false,
        previousAttempts: buildAttemptsList(job, pairedAnalyze),
        downloadableOutput: bucket === 'listos' ? matchedOutput : undefined,
        driveWebViewLink:
          bucket === 'listos'
            ? matchedOutput?.webViewLink ?? job.manifest.outputWebViewLink
            : undefined,
        canUploadToDrive: false,
      });
    }

    // 3. Unmatched latest analyze jobs
    for (const job of latestAnalyzes) {
      if (matchedAnalyzeFileIds.has(job.jobFileId)) continue;
      const qId = nonEmptyTrimmed(job.manifest.queueItemId);
      if (qId && matchedOrphanQueueIds.has(qId)) continue;

      const status = job.manifest.status;
      const timestampMs =
        parseIsoMs(job.manifest.finishedAt) ??
        parseIsoMs(job.manifest.updatedAt) ??
        parseIsoMs(job.manifest.createdAt) ??
        parseIsoMs(job.modifiedTime);

      let bucket: HistoryBucket;
      let statusLabel: string;
      let statusTone: HistoryRow['statusTone'];

      if (status === 'pending' || status === 'processing') {
        bucket = 'en_curso';
        statusLabel = status === 'pending' ? 'En cola análisis' : 'Analizando';
        statusTone = 'cyan';
      } else if (status === 'error') {
        bucket = 'con_error';
        statusLabel = 'Error análisis';
        statusTone = 'rose';
      } else {
        const isStale = timestampMs !== null && nowMs - timestampMs > 7 * DAY_MS;
        bucket = isStale ? 'sin_usar' : 'en_curso';
        statusLabel = 'Analizado';
        statusTone = isStale ? 'muted' : 'amber';
      }

      const rawThumb = job.manifest.imageFiles?.find((img) =>
        Boolean(nonEmptyTrimmed(img.thumbnailLink))
      )?.thumbnailLink;

      buckets[bucket].push({
        rowKey: `analyze:${job.jobFileId}`,
        bucket,
        itemId: null,
        sourceJobFileId: job.jobFileId,
        sourceKind: 'analyze',
        analyzeStatus: status,
        title:
          nonEmptyTrimmed(job.manifest.plan?.titulo) ??
          nonEmptyTrimmed(job.manifest.projectName) ??
          nonEmptyTrimmed(job.manifest.sourceFiles[0]?.name) ??
          job.jobFileName,
        projectLabel:
          nonEmptyTrimmed(job.manifest.projectFolderName) ??
          nonEmptyTrimmed(job.manifest.projectName) ??
          'Análisis remoto',
        timestampMs,
        statusLabel,
        statusTone,
        thumbnailUrl: formatDriveThumbnailUrl(rawThumb, 200),
        isMultiClip: Boolean(job.manifest.isMultiClip),
        isAnalyzeOnly: true,
        previousAttempts: buildAttemptsList(undefined, job),
        downloadableOutput: undefined,
        canUploadToDrive: false,
      });
    }

    // 4. Unmatched Drive output MP4s (e.g. whose JSON manifest was already cleaned up)
    for (const out of pcOutputs) {
      if (matchedOutputIds.has(out.id)) continue;
      if (out.name && matchedOutputNames.has(out.name)) continue;

      buckets.listos.push({
        rowKey: `output:${out.id}`,
        bucket: 'listos',
        itemId: null,
        sourceJobFileId: null,
        sourceKind: 'output',
        title: nonEmptyTrimmed(out.name) ?? 'Vídeo en Drive',
        projectLabel: nonEmptyTrimmed(out.parentFolderName) ?? '_AutoCut_Output',
        timestampMs: parseIsoMs(out.modifiedTime),
        statusLabel: 'En Drive',
        statusTone: 'emerald',
        thumbnailUrl: formatDriveThumbnailUrl(out.thumbnailLink, 200),
        isMultiClip: false,
        isAnalyzeOnly: false,
        previousAttempts: [],
        downloadableOutput: out,
        driveWebViewLink: out.webViewLink,
        canUploadToDrive: false,
      });
    }

    // Sort each bucket newest-first
    for (const key of Object.keys(buckets) as HistoryBucket[]) {
      buckets[key].sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0));
    }

    return buckets;
  }, [items, pcJobs, analyzeJobs, pcOutputs, nowMs]);

  const totalCount =
    sectionsByBucket.en_curso.length +
    sectionsByBucket.listos.length +
    sectionsByBucket.con_error.length +
    sectionsByBucket.sin_usar.length;

  const toggleSection = (bucket: HistoryBucket) => {
    setOpenSections((prev) => ({ ...prev, [bucket]: !prev[bucket] }));
  };

  const showMoreForSection = (bucket: HistoryBucket) => {
    setVisibleLimits((prev) => ({ ...prev, [bucket]: prev[bucket] + PAGE_SIZE }));
  };

  const toggleAttempts = (rowKey: string) => {
    setExpandedAttemptKeys((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }));
  };

  return (
    <section className="space-y-5" aria-label="Historial de vídeos">
      {/* Top Toolbar */}
      <div className="flex items-center justify-between gap-3">
        <p
          data-testid="history-summary-count"
          className="text-xs font-mono text-[#8EA2BD] tabular-nums truncate"
        >
          {totalCount === 0
            ? 'Sin vídeos en el historial'
            : totalCount === 1
              ? '1 vídeo en total'
              : `${totalCount} vídeos en total`}
        </p>

        <button
          type="button"
          data-testid="history-cleanup-btn"
          onClick={() => onOpenCleanup?.()}
          disabled={!onOpenCleanup}
          title={onOpenCleanup ? 'Limpiar historial y archivos antiguos' : 'Limpieza disponible próximamente'}
          className="inline-flex min-h-[44px] sm:min-h-[40px] items-center gap-2 rounded-md border border-[#00f0ff]/35 bg-[#0c0f1a]/90 px-4 text-xs font-medium text-[#EEF5FF] hover:border-[#00f0ff]/75 hover:text-[#00f0ff] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00f0ff] disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
        >
          <Trash2 className="h-3.5 w-3.5 text-[#00f0ff]" aria-hidden="true" />
          Limpiar…
        </button>
      </div>

      {/* Four Collapsible Sections */}
      <div className="space-y-3">
        {SECTION_CONFIGS.map((section) => {
          const rows = sectionsByBucket[section.id];
          const isOpen = openSections[section.id];
          const limit = visibleLimits[section.id];
          const visibleRows = isOpen ? rows.slice(0, limit) : [];
          const remaining = Math.max(0, rows.length - limit);

          return (
            <div
              key={section.id}
              data-testid={`history-section-${section.id}`}
              className="cyber-panel rounded-md overflow-hidden"
            >
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={`history-panel-${section.id}`}
                data-testid={`history-section-toggle-${section.id}`}
                onClick={() => toggleSection(section.id)}
                className="flex w-full min-h-[48px] items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[#00f0ff]/[0.04] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#00f0ff] transition-colors"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  {isOpen ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-[#8EA2BD]" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-[#8EA2BD]" aria-hidden="true" />
                  )}
                  <span className="font-display text-sm font-semibold text-[#EEF5FF] truncate">
                    {section.title}
                  </span>
                </span>

                <span
                  data-testid={`history-section-count-${section.id}`}
                  className={`font-mono text-xs font-semibold tabular-nums shrink-0 ${section.accentClass}`}
                >
                  {rows.length}
                </span>
              </button>

              {isOpen && (
                <div
                  id={`history-panel-${section.id}`}
                  className="border-t border-[#00f0ff]/15"
                >
                  {rows.length === 0 ? (
                    <p className="px-4 py-5 text-xs text-[#7D90AA]">{section.emptyText}</p>
                  ) : (
                    <>
                      <ul className="divide-y divide-[#00f0ff]/12">
                        {visibleRows.map((row) => {
                          const isActive = Boolean(row.itemId && row.itemId === activeItemId);
                          const hasPrevious = row.previousAttempts.length > 0;
                          const attemptsExpanded = Boolean(expandedAttemptKeys[row.rowKey]);
                          const canOpenRemoteAnalyze =
                            row.sourceKind === 'analyze' &&
                            Boolean(row.sourceJobFileId) &&
                            row.analyzeStatus === 'analyzed';
                          const canOpenRemoteRender =
                            row.sourceKind === 'render' && Boolean(row.sourceJobFileId);
                          const canRowClick =
                            Boolean(row.itemId) ||
                            canOpenRemoteAnalyze ||
                            canOpenRemoteRender ||
                            Boolean(row.downloadableOutput);

                          const actionLabel = actionLabelForRow(row);
                          const outputId = row.downloadableOutput?.id ?? null;
                          const isDownloadingThis = Boolean(
                            outputId && downloadingOutputId === outputId
                          );
                          const isAnyDownloadInProgress = downloadingOutputId !== null;
                          const downloadPct = outputId ? downloadProgress[outputId] : undefined;
                          const driveWebViewUrl = safeHttpsUrl(
                            row.downloadableOutput?.webViewLink ?? row.driveWebViewLink
                          );
                          const hasSecondaryActions = Boolean(
                            row.downloadableOutput ||
                              driveWebViewUrl ||
                              (row.canUploadToDrive && row.itemId)
                          );

                          const handleRowActivate = () => {
                            if (row.itemId) {
                              onOpenItem(row.itemId);
                              return;
                            }
                            if (canOpenRemoteAnalyze && row.sourceJobFileId) {
                              onOpenRemoteAnalyze(row.sourceJobFileId);
                              return;
                            }
                            if (canOpenRemoteRender && row.sourceJobFileId) {
                              const opened = onOpenRemoteRender(row.sourceJobFileId);
                              if (!opened && row.downloadableOutput) {
                                onDownloadPcOutput(row.downloadableOutput, true);
                              }
                              return;
                            }
                            if (row.downloadableOutput) {
                              onDownloadPcOutput(row.downloadableOutput, true);
                            }
                          };

                          return (
                            <li
                              key={row.rowKey}
                              data-testid={`history-row-${row.rowKey}`}
                              className={isActive ? 'bg-[#00f0ff]/[0.07]' : undefined}
                            >
                              <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 px-3 sm:px-4 py-1.5">
                                <button
                                  type="button"
                                  onClick={handleRowActivate}
                                  disabled={!canRowClick}
                                  aria-current={isActive ? 'true' : undefined}
                                  className="flex flex-1 min-w-[220px] min-h-[56px] items-center gap-3 py-1.5 text-left rounded-sm hover:bg-[#00f0ff]/[0.04] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00f0ff] disabled:cursor-default transition-colors"
                                >
                                  <RowThumbnail
                                    thumbnailUrl={row.thumbnailUrl}
                                    isMultiClip={row.isMultiClip}
                                    isAnalyzeOnly={row.isAnalyzeOnly}
                                  />

                                  <div className="min-w-0 flex-1 space-y-1">
                                    <p className="text-sm font-medium text-[#EEF5FF] truncate leading-snug">
                                      {row.title}
                                    </p>
                                    <div className="flex items-center gap-1.5 text-xs text-[#8EA2BD] min-w-0">
                                      <span className="truncate">{row.projectLabel}</span>
                                      <span aria-hidden="true" className="shrink-0 text-[#526580]">
                                        ·
                                      </span>
                                      <span className="whitespace-nowrap shrink-0 tabular-nums">
                                        {formatRelativeDateEs(row.timestampMs, nowMs)}
                                      </span>
                                    </div>
                                  </div>

                                  <div className="flex flex-col items-end gap-0.5 shrink-0">
                                    <span
                                      className={`font-mono text-[11px] font-medium whitespace-nowrap ${statusTextClass(
                                        row.statusTone
                                      )}`}
                                    >
                                      {row.statusLabel}
                                    </span>
                                    <span
                                      className={`inline-flex items-center gap-0.5 text-[11px] font-medium whitespace-nowrap ${
                                        canRowClick ? 'text-[#EEF5FF]' : 'text-[#6A7E99]'
                                      }`}
                                    >
                                      <span>{actionLabel}</span>
                                      {canRowClick && (
                                        <ChevronRight
                                          className="h-3 w-3 text-[#00f0ff]"
                                          aria-hidden="true"
                                        />
                                      )}
                                    </span>
                                  </div>
                                </button>

                                {hasSecondaryActions && (
                                  <div className="flex items-center gap-1.5 pl-[60px] sm:pl-0 pb-1 sm:pb-0 shrink-0">
                                    {row.downloadableOutput && (
                                      <button
                                        type="button"
                                        disabled={isAnyDownloadInProgress}
                                        onClick={() =>
                                          onDownloadPcOutput(row.downloadableOutput!, true)
                                        }
                                        aria-label={
                                          isDownloadingThis
                                            ? `Descargando ${row.title} ${downloadPct ?? 0} %`
                                            : `Descargar ${row.title}`
                                        }
                                        title={
                                          isDownloadingThis
                                            ? 'Descargando MP4...'
                                            : 'Descargar MP4'
                                        }
                                        className={`inline-flex min-h-[44px] sm:min-h-[36px] shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00f0ff] transition-colors whitespace-nowrap tabular-nums ${
                                          isDownloadingThis
                                            ? 'border-[#00f0ff]/60 bg-[#00f0ff]/12 text-[#00f0ff] cursor-wait'
                                            : 'border-[#00f0ff]/25 bg-[#05060a]/70 text-[#8EA2BD] hover:border-[#00f0ff]/65 hover:bg-[#00f0ff]/10 hover:text-[#00f0ff] disabled:opacity-40 disabled:cursor-not-allowed'
                                        }`}
                                      >
                                        {isDownloadingThis ? (
                                          <>
                                            <Loader2
                                              className="h-3.5 w-3.5 shrink-0 animate-spin"
                                              aria-hidden="true"
                                            />
                                            <span>{`Descargando ${downloadPct ?? 0} %`}</span>
                                          </>
                                        ) : (
                                          <>
                                            <Download
                                              className="h-3.5 w-3.5 shrink-0"
                                              aria-hidden="true"
                                            />
                                            <span>Descargar</span>
                                          </>
                                        )}
                                      </button>
                                    )}

                                    {driveWebViewUrl && (
                                      <a
                                        href={driveWebViewUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        aria-label={`Abrir ${row.title} en Drive`}
                                        title="Abrir en Google Drive"
                                        className="inline-flex min-h-[44px] sm:min-h-[36px] shrink-0 items-center gap-1.5 rounded-md border border-[#00f0ff]/25 bg-[#05060a]/70 px-2.5 text-xs font-medium text-[#EEF5FF] hover:border-[#00f0ff]/65 hover:text-[#00f0ff] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00f0ff] transition-colors whitespace-nowrap"
                                      >
                                        <ExternalLink
                                          className="h-3.5 w-3.5 shrink-0 text-[#00f0ff]"
                                          aria-hidden="true"
                                        />
                                        <span>Abrir en Drive</span>
                                      </a>
                                    )}

                                    {row.canUploadToDrive && row.itemId && (
                                      <button
                                        type="button"
                                        onClick={() => onRequestDriveUpload(row.itemId!)}
                                        aria-label={`Subir ${row.title} a Drive`}
                                        title="Subir a Google Drive"
                                        className="inline-flex min-h-[44px] sm:min-h-[36px] shrink-0 items-center gap-1.5 rounded-md border border-[#00f0ff]/25 bg-[#05060a]/70 px-2.5 text-xs font-medium text-[#8EA2BD] hover:border-[#00f0ff]/65 hover:bg-[#00f0ff]/10 hover:text-[#00f0ff] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00f0ff] transition-colors whitespace-nowrap"
                                      >
                                        <CloudUpload
                                          className="h-3.5 w-3.5 shrink-0"
                                          aria-hidden="true"
                                        />
                                        <span>Subir</span>
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>

                              {hasPrevious && (
                                <div className="px-4 pb-2.5 pl-[4.5rem] sm:pl-[4.75rem]">
                                  <button
                                    type="button"
                                    aria-expanded={attemptsExpanded}
                                    data-testid={`history-attempts-toggle-${row.rowKey}`}
                                    onClick={() => toggleAttempts(row.rowKey)}
                                    className="inline-flex min-h-[32px] items-center gap-1.5 text-xs text-[#8EA2BD] hover:text-[#EEF5FF] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00f0ff] transition-colors"
                                  >
                                    {attemptsExpanded ? (
                                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                                    ) : (
                                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                                    )}
                                    <span>
                                      {attemptsExpanded
                                        ? `Ocultar ${row.previousAttempts.length} ${
                                            row.previousAttempts.length === 1
                                              ? 'intento anterior'
                                              : 'intentos anteriores'
                                          }`
                                        : `Ver ${row.previousAttempts.length} ${
                                            row.previousAttempts.length === 1
                                              ? 'intento anterior'
                                              : 'intentos anteriores'
                                          }`}
                                    </span>
                                  </button>

                                  {attemptsExpanded && (
                                    <ul
                                      data-testid={`history-attempts-list-${row.rowKey}`}
                                      className="mt-1.5 space-y-1.5 border-t border-[#8EA2BD]/15 pt-2"
                                    >
                                      {row.previousAttempts.map((attempt) => (
                                        <li
                                          key={attempt.id}
                                          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-xs text-[#7D90AA]"
                                        >
                                          <span className="flex items-center gap-1.5 min-w-0">
                                            {attempt.statusLabel === 'Error' ? (
                                              <AlertCircle
                                                className="h-3.5 w-3.5 shrink-0 text-[#7D90AA]"
                                                aria-hidden="true"
                                              />
                                            ) : attempt.statusLabel === 'Completado' ? (
                                              <CheckCircle2
                                                className="h-3.5 w-3.5 shrink-0 text-[#7D90AA]"
                                                aria-hidden="true"
                                              />
                                            ) : (
                                              <Clock
                                                className="h-3.5 w-3.5 shrink-0 text-[#7D90AA]"
                                                aria-hidden="true"
                                              />
                                            )}
                                            <span className="truncate">
                                              {attempt.kind === 'render' ? 'Render' : 'Análisis'} ·{' '}
                                              {attempt.statusLabel}
                                              {attempt.detail ? ` — ${attempt.detail}` : ''}
                                            </span>
                                          </span>
                                          <span className="font-mono text-[11px] tabular-nums shrink-0 text-[#6A7E99]">
                                            {formatRelativeDateEs(attempt.timestampMs, nowMs)}
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>

                      {remaining > 0 && (
                        <div className="border-t border-[#00f0ff]/12 p-2.5">
                          <button
                            type="button"
                            data-testid={`history-show-more-${section.id}`}
                            onClick={() => showMoreForSection(section.id)}
                            className="flex w-full min-h-[44px] items-center justify-center rounded-md text-xs font-medium text-[#00f0ff] hover:bg-[#00f0ff]/[0.06] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00f0ff] transition-colors tabular-nums"
                          >
                            Mostrar más ({Math.min(PAGE_SIZE, remaining)} de {remaining} restantes)
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
