import type {
  AnalyzeJobSyncEntry,
  PcJobSyncEntry,
  QueueItem,
} from '../types';

export type HistoryBucket = 'en_curso' | 'listos' | 'con_error' | 'sin_usar';

export interface CleanupCandidates {
  conError: { items: QueueItem[]; jobFileIds: string[] };
  sinUsar: { items: QueueItem[]; jobFileIds: string[] };
  terminados: { items: QueueItem[]; jobFileIds: string[] };
  analisisAntiguos: { jobFileIds: string[] };
}

const DAY_MS = 24 * 60 * 60 * 1000;

const ACTIVE_QUEUE_STAGES = new Set<QueueItem['stage']>([
  'downloading',
  'analyzing',
  'rendering',
  'uploading',
]);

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

function getCreatedAtSortMs(entry: {
  manifest: { createdAt?: string; updatedAt?: string };
  modifiedTime?: string;
}): number {
  return (
    parseIsoMs(entry.manifest.createdAt) ??
    parseIsoMs(entry.manifest.updatedAt) ??
    parseIsoMs(entry.modifiedTime) ??
    Number.NEGATIVE_INFINITY
  );
}

function getSecondarySortMs(entry: {
  manifest: { finishedAt?: string; updatedAt?: string };
  modifiedTime?: string;
}): number {
  return (
    parseIsoMs(entry.manifest.finishedAt) ??
    parseIsoMs(entry.manifest.updatedAt) ??
    parseIsoMs(entry.modifiedTime) ??
    Number.NEGATIVE_INFINITY
  );
}

function renderStatusTieBreaker(status: PcJobSyncEntry['manifest']['status']): number {
  switch (status) {
    case 'completed':
      return 4;
    case 'processing':
      return 3;
    case 'pending':
      return 2;
    case 'error':
      return 1;
    default:
      return 0;
  }
}

function compareAnalyzeRecencyDesc(a: AnalyzeJobSyncEntry, b: AnalyzeJobSyncEntry): number {
  const createdDiff = getCreatedAtSortMs(b) - getCreatedAtSortMs(a);
  if (createdDiff !== 0) return createdDiff;
  return getSecondarySortMs(b) - getSecondarySortMs(a);
}

function compareRenderRecencyDesc(a: PcJobSyncEntry, b: PcJobSyncEntry): number {
  const createdDiff = getCreatedAtSortMs(b) - getCreatedAtSortMs(a);
  if (createdDiff !== 0) return createdDiff;
  const secondaryDiff = getSecondarySortMs(b) - getSecondarySortMs(a);
  if (secondaryDiff !== 0) return secondaryDiff;
  return renderStatusTieBreaker(b.manifest.status) - renderStatusTieBreaker(a.manifest.status);
}

function isProtectedJob(entry: PcJobSyncEntry | AnalyzeJobSyncEntry): boolean {
  const status = entry.manifest.status;
  if (status === 'pending' || status === 'processing') {
    return true;
  }
  const hasClaimedBy = Boolean(nonEmptyTrimmed(entry.manifest.claimedBy));
  const hasFinishedAt = Boolean(nonEmptyTrimmed(entry.manifest.finishedAt));
  if (hasClaimedBy && !hasFinishedAt) {
    return true;
  }
  return false;
}

function pushUniqueId(target: string[], seen: Set<string>, id?: string | null): void {
  const safe = nonEmptyTrimmed(id);
  if (!safe || seen.has(safe)) return;
  seen.add(safe);
  target.push(safe);
}

/**
 * Groups analyze jobs by `manifest.queueItemId` (falling back to `jobFileId`).
 * Within each group, the entry with the most recent `createdAt` goes into `latest`
 * and all remaining entries go into `older`.
 */
export function latestAnalyzeByQueueItem(entries: AnalyzeJobSyncEntry[]): {
  latest: AnalyzeJobSyncEntry[];
  older: AnalyzeJobSyncEntry[];
} {
  const groups = new Map<string, AnalyzeJobSyncEntry[]>();

  for (const entry of entries) {
    const queueId = nonEmptyTrimmed(entry.manifest.queueItemId);
    const key = queueId ? `queue:${queueId}` : `file:${entry.jobFileId}`;
    const list = groups.get(key);
    if (list) {
      list.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }

  const latest: AnalyzeJobSyncEntry[] = [];
  const older: AnalyzeJobSyncEntry[] = [];

  for (const groupEntries of groups.values()) {
    const sorted = [...groupEntries].sort(compareAnalyzeRecencyDesc);
    latest.push(sorted[0]);
    for (let i = 1; i < sorted.length; i += 1) {
      older.push(sorted[i]);
    }
  }

  latest.sort(compareAnalyzeRecencyDesc);
  older.sort(compareAnalyzeRecencyDesc);

  return { latest, older };
}

/**
 * Groups render jobs by `manifest.queueItemId` (falling back to `manifest.outputFileName`,
 * then `jobFileId`). The most recent job of each group goes into `latest` and the rest
 * into `superseded`. An error job is superseded whenever a posterior `'completed'` job
 * exists in the same group.
 */
export function groupRenderJobs(entries: PcJobSyncEntry[]): {
  latest: PcJobSyncEntry[];
  superseded: PcJobSyncEntry[];
} {
  const groups = new Map<string, PcJobSyncEntry[]>();

  for (const entry of entries) {
    const queueId = nonEmptyTrimmed(entry.manifest.queueItemId);
    const outputName = nonEmptyTrimmed(entry.manifest.outputFileName);
    const key = queueId
      ? `queue:${queueId}`
      : outputName
        ? `output:${outputName}`
        : `file:${entry.jobFileId}`;

    const list = groups.get(key);
    if (list) {
      list.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }

  const latest: PcJobSyncEntry[] = [];
  const superseded: PcJobSyncEntry[] = [];

  for (const groupEntries of groups.values()) {
    const sorted = [...groupEntries].sort(compareRenderRecencyDesc);
    latest.push(sorted[0]);
    for (let i = 1; i < sorted.length; i += 1) {
      superseded.push(sorted[i]);
    }
  }

  latest.sort(compareRenderRecencyDesc);
  superseded.sort(compareRenderRecencyDesc);

  return { latest, superseded };
}

function hasPosteriorCompleted(item: QueueItem, isReady: boolean): boolean {
  if (item.stage === 'error' || !isReady) {
    return false;
  }

  const completedAtMs =
    typeof item.completedAt === 'number' && Number.isFinite(item.completedAt)
      ? item.completedAt
      : null;

  if (completedAtMs !== null) {
    if (item.pcJobStatus === 'error') {
      const pcErrMs = parseIsoMs(item.pcJobCreatedAt);
      if (pcErrMs !== null && pcErrMs > completedAtMs) {
        return false;
      }
    }
    if (item.analyzeJobStatus === 'error') {
      const analyzeErrMs = parseIsoMs(item.analyzeJobCreatedAt);
      if (analyzeErrMs !== null && analyzeErrMs > completedAtMs) {
        return false;
      }
    }
  }

  if (item.stage !== 'completed' && item.pcJobStatus === 'error') {
    const pcErrMs = parseIsoMs(item.pcJobCreatedAt);
    if (completedAtMs === null || pcErrMs === null || completedAtMs < pcErrMs) {
      return false;
    }
  }

  return true;
}

/**
 * Classifies a `QueueItem` into its history bucket:
 * - `en_curso`: actively downloading/analyzing/rendering/uploading, pending/processing remote job,
 *   or pending/reviewed item updated within `staleDays`.
 * - `con_error`: item or remote job in error without a posterior completion.
 * - `listos`: completed stage or available output (`editedUrl`, `uploadedDriveId`, `pcOutputDriveId`).
 * - `sin_usar`: remaining unrendered items whose `lastUpdated` is older than `staleDays`.
 */
export function bucketForItem(
  item: QueueItem,
  nowMs = Date.now(),
  staleDays = 7
): HistoryBucket {
  if (
    ACTIVE_QUEUE_STAGES.has(item.stage) ||
    item.pcJobStatus === 'pending' ||
    item.pcJobStatus === 'processing' ||
    item.analyzeJobStatus === 'pending' ||
    item.analyzeJobStatus === 'processing'
  ) {
    return 'en_curso';
  }

  const isReady =
    item.stage === 'completed' ||
    Boolean(nonEmptyTrimmed(item.editedUrl)) ||
    Boolean(nonEmptyTrimmed(item.uploadedDriveId)) ||
    Boolean(nonEmptyTrimmed(item.pcOutputDriveId));

  const hasError =
    item.stage === 'error' ||
    item.pcJobStatus === 'error' ||
    item.analyzeJobStatus === 'error';

  if (hasError && !hasPosteriorCompleted(item, isReady)) {
    return 'con_error';
  }

  if (isReady) {
    return 'listos';
  }

  const safeStaleDays = Number.isFinite(staleDays) && staleDays >= 0 ? staleDays : 7;
  const staleThresholdMs = safeStaleDays * DAY_MS;
  const lastUpdatedMs = Number.isFinite(item.lastUpdated) ? item.lastUpdated : 0;

  return nowMs - lastUpdatedMs > staleThresholdMs ? 'sin_usar' : 'en_curso';
}

/**
 * Classifies queue items and Drive job JSON files into safe cleanup categories.
 * Never includes `activeItemId`, `pending`/`processing` jobs, or jobs with `claimedBy`
 * and no `finishedAt`.
 */
export function classifyForCleanup(params: {
  items: QueueItem[];
  pcJobs: PcJobSyncEntry[];
  analyzeJobs: AnalyzeJobSyncEntry[];
  activeItemId: string | null;
  nowMs?: number;
  staleDays?: number;
}): CleanupCandidates {
  const {
    items,
    pcJobs,
    analyzeJobs,
    activeItemId,
    nowMs = Date.now(),
    staleDays = 7,
  } = params;

  const conErrorItems: QueueItem[] = [];
  const conErrorJobIds: string[] = [];
  const conErrorJobIdSet = new Set<string>();

  const sinUsarItems: QueueItem[] = [];
  const sinUsarJobIds: string[] = [];
  const sinUsarJobIdSet = new Set<string>();

  const terminadosItems: QueueItem[] = [];
  const terminadosJobIds: string[] = [];
  const terminadosJobIdSet = new Set<string>();

  const analisisAntiguosJobIds: string[] = [];
  const analisisAntiguosJobIdSet = new Set<string>();

  const sinUsarItemIds = new Set<string>();
  const sinUsarAnalyzeFileIds = new Set<string>();

  for (const item of items) {
    if (activeItemId !== null && item.id === activeItemId) {
      continue;
    }

    const bucket = bucketForItem(item, nowMs, staleDays);
    if (bucket === 'con_error') {
      conErrorItems.push(item);
    } else if (bucket === 'sin_usar') {
      sinUsarItems.push(item);
      sinUsarItemIds.add(item.id);
      const analyzeFileId = nonEmptyTrimmed(item.analyzeJobFileId);
      if (analyzeFileId) {
        sinUsarAnalyzeFileIds.add(analyzeFileId);
      }
    } else if (bucket === 'listos') {
      const hasDriveOutput =
        Boolean(nonEmptyTrimmed(item.uploadedDriveId)) ||
        Boolean(nonEmptyTrimmed(item.pcOutputDriveId));
      if (hasDriveOutput) {
        terminadosItems.push(item);
      }
    }
  }

  for (const job of pcJobs) {
    if (isProtectedJob(job)) {
      continue;
    }
    if (job.manifest.status === 'error') {
      pushUniqueId(conErrorJobIds, conErrorJobIdSet, job.jobFileId);
    } else if (job.manifest.status === 'completed') {
      pushUniqueId(terminadosJobIds, terminadosJobIdSet, job.jobFileId);
    }
  }

  for (const job of analyzeJobs) {
    if (isProtectedJob(job)) {
      continue;
    }
    if (job.manifest.status === 'error') {
      pushUniqueId(conErrorJobIds, conErrorJobIdSet, job.jobFileId);
    } else if (job.manifest.status === 'analyzed') {
      const queueId = nonEmptyTrimmed(job.manifest.queueItemId);
      const belongsToSinUsar =
        (queueId !== null && sinUsarItemIds.has(queueId)) ||
        sinUsarAnalyzeFileIds.has(job.jobFileId);
      if (belongsToSinUsar) {
        pushUniqueId(sinUsarJobIds, sinUsarJobIdSet, job.jobFileId);
      }
    }
  }

  const { older } = latestAnalyzeByQueueItem(analyzeJobs);
  for (const job of older) {
    if (isProtectedJob(job)) {
      continue;
    }
    if (job.manifest.status === 'analyzed' || job.manifest.status === 'error') {
      pushUniqueId(analisisAntiguosJobIds, analisisAntiguosJobIdSet, job.jobFileId);
    }
  }

  return {
    conError: { items: conErrorItems, jobFileIds: conErrorJobIds },
    sinUsar: { items: sinUsarItems, jobFileIds: sinUsarJobIds },
    terminados: { items: terminadosItems, jobFileIds: terminadosJobIds },
    analisisAntiguos: { jobFileIds: analisisAntiguosJobIds },
  };
}
