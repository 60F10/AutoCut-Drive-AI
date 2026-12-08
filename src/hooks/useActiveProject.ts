import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnalyzeJobSyncEntry, PcJobSyncEntry, QueueItem } from '../types';
import {
  FLOW_STEPS,
  deriveActiveTask,
  stepIndex,
  type ActiveTask,
  type FlowStep,
} from '../utils/activeTask';
import type { CloudUploadProgress } from './usePcRenderJobs';

export const ACTIVE_PROJECT_STORAGE_KEY = 'autocut_active_project_v1';

export interface UseActiveProjectParams {
  items: QueueItem[];
  analyzeJobs: AnalyzeJobSyncEntry[];
  pcJobs: PcJobSyncEntry[];
  sendingAnalyzeId: string | null;
  sendingToPcId: string | null;
  cloudUploadProgress: CloudUploadProgress | null;
  studioRenderProgress: { percent: number; message: string } | null;
  isStudioRendering: boolean;
  studioSelectedId: string | null;
}

export interface UseActiveProjectResult {
  activeItemId: string | null;
  activeItem: QueueItem | null;
  activeTask: ActiveTask;
  viewedStep: FlowStep;
  setViewedStep: (step: FlowStep) => void;
  setActiveItemId: (itemId: string | null) => void;
  clearActiveItem: () => void;
  reachableSteps: FlowStep[];
}

const IN_PROGRESS_STAGES = new Set<QueueItem['stage']>([
  'analyzing',
  'rendering',
  'uploading',
]);

function readStoredActiveItemId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function writeStoredActiveItemId(itemId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, itemId);
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function removeStoredActiveItemId(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(ACTIVE_PROJECT_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

function parseIsoMs(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getJobRecencyMs(entry: {
  modifiedTime?: string;
  manifest: { updatedAt?: string; createdAt?: string };
}): number {
  return (
    parseIsoMs(entry.modifiedTime) ||
    parseIsoMs(entry.manifest.updatedAt) ||
    parseIsoMs(entry.manifest.createdAt)
  );
}

function pickMostRecentJob<
  T extends {
    modifiedTime?: string;
    manifest: { updatedAt?: string; createdAt?: string };
  },
>(entries: T[]): T | undefined {
  if (entries.length === 0) return undefined;
  let best = entries[0];
  let bestMs = getJobRecencyMs(best);
  for (let i = 1; i < entries.length; i += 1) {
    const current = entries[i];
    const currentMs = getJobRecencyMs(current);
    if (currentMs > bestMs) {
      best = current;
      bestMs = currentMs;
    }
  }
  return best;
}

function hasWorkInProgress(
  item: QueueItem,
  analyzeJobs: AnalyzeJobSyncEntry[],
  pcJobs: PcJobSyncEntry[]
): boolean {
  if (IN_PROGRESS_STAGES.has(item.stage)) {
    return true;
  }

  const hasActiveAnalyzeJob = analyzeJobs.some(
    (entry) =>
      (entry.manifest.status === 'pending' || entry.manifest.status === 'processing') &&
      (entry.manifest.queueItemId === item.id ||
        (Boolean(item.analyzeJobFileId) && entry.jobFileId === item.analyzeJobFileId))
  );
  if (hasActiveAnalyzeJob) {
    return true;
  }

  const hasActiveRenderJob = pcJobs.some(
    (entry) =>
      (entry.manifest.status === 'pending' || entry.manifest.status === 'processing') &&
      (entry.manifest.queueItemId === item.id ||
        (Boolean(item.pcJobFileId) && entry.jobFileId === item.pcJobFileId))
  );
  if (hasActiveRenderJob) {
    return true;
  }

  if (item.stage !== 'error' && item.stage !== 'completed') {
    if (
      item.analyzeJobStatus === 'pending' ||
      item.analyzeJobStatus === 'processing' ||
      item.pcJobStatus === 'pending' ||
      item.pcJobStatus === 'processing'
    ) {
      return true;
    }
  }

  return false;
}

function findMostRecentInProgressItemId(
  items: QueueItem[],
  analyzeJobs: AnalyzeJobSyncEntry[],
  pcJobs: PcJobSyncEntry[]
): string | null {
  let latestItem: QueueItem | null = null;
  for (const item of items) {
    if (!hasWorkInProgress(item, analyzeJobs, pcJobs)) continue;
    if (!latestItem || (item.lastUpdated || 0) > (latestItem.lastUpdated || 0)) {
      latestItem = item;
    }
  }
  return latestItem ? latestItem.id : null;
}

export function useActiveProject(params: UseActiveProjectParams): UseActiveProjectResult {
  const {
    items,
    analyzeJobs,
    pcJobs,
    sendingAnalyzeId,
    sendingToPcId,
    cloudUploadProgress,
    studioRenderProgress,
    isStudioRendering,
    studioSelectedId,
  } = params;

  const userClearedRef = useRef(false);

  const [activeItemIdState, setActiveItemIdState] = useState<string | null>(() => {
    const storedId = readStoredActiveItemId();
    if (storedId) {
      if (items.some((item) => item.id === storedId)) {
        return storedId;
      }
      removeStoredActiveItemId();
    }
    return findMostRecentInProgressItemId(items, analyzeJobs, pcJobs);
  });

  // Discard activeItemId if the item no longer exists in items, or auto-pick
  // the most recent in-progress item when nothing is selected and the user hasn't explicitly cleared it.
  useEffect(() => {
    if (activeItemIdState) {
      const exists = items.some((item) => item.id === activeItemIdState);
      if (!exists) {
        removeStoredActiveItemId();
        const fallbackId = userClearedRef.current
          ? null
          : findMostRecentInProgressItemId(items, analyzeJobs, pcJobs);
        setActiveItemIdState(fallbackId);
        if (fallbackId) {
          writeStoredActiveItemId(fallbackId);
        }
      }
      return;
    }

    if (!userClearedRef.current) {
      const inProgressId = findMostRecentInProgressItemId(items, analyzeJobs, pcJobs);
      if (inProgressId) {
        setActiveItemIdState(inProgressId);
        writeStoredActiveItemId(inProgressId);
      }
    }
  }, [activeItemIdState, items, analyzeJobs, pcJobs]);

  const activeItem = useMemo<QueueItem | null>(() => {
    if (!activeItemIdState) return null;
    return items.find((item) => item.id === activeItemIdState) ?? null;
  }, [activeItemIdState, items]);

  const activeItemId = activeItem ? activeItem.id : null;

  const analyzeJob = useMemo<AnalyzeJobSyncEntry | undefined>(() => {
    if (!activeItem) return undefined;
    const matches = analyzeJobs.filter(
      (entry) =>
        entry.manifest.queueItemId === activeItem.id ||
        (Boolean(activeItem.analyzeJobFileId) && entry.jobFileId === activeItem.analyzeJobFileId)
    );
    return pickMostRecentJob(matches);
  }, [activeItem, analyzeJobs]);

  const renderJob = useMemo<PcJobSyncEntry | undefined>(() => {
    if (!activeItem) return undefined;
    const matches = pcJobs.filter(
      (entry) =>
        entry.manifest.queueItemId === activeItem.id ||
        (Boolean(activeItem.pcJobFileId) && entry.jobFileId === activeItem.pcJobFileId)
    );
    return pickMostRecentJob(matches);
  }, [activeItem, pcJobs]);

  const isUploadingThisItem = Boolean(
    activeItem &&
      cloudUploadProgress &&
      (sendingAnalyzeId === activeItem.id || sendingToPcId === activeItem.id)
  );

  const isLocalRenderingThisItem = Boolean(
    activeItem && isStudioRendering && studioSelectedId === activeItem.id
  );

  const activeTask = useMemo<ActiveTask>(
    () =>
      deriveActiveTask({
        item: activeItem,
        analyzeJob,
        renderJob,
        uploadProgress: cloudUploadProgress,
        isUploadingThisItem,
        localRenderProgress: studioRenderProgress,
        isLocalRenderingThisItem,
      }),
    [
      activeItem,
      analyzeJob,
      renderJob,
      cloudUploadProgress,
      isUploadingThisItem,
      studioRenderProgress,
      isLocalRenderingThisItem,
    ]
  );

  const [viewedStep, setViewedStepState] = useState<FlowStep>(activeTask.step);
  const prevTaskStepRef = useRef<FlowStep>(activeTask.step);
  const prevActiveItemIdRef = useRef<string | null>(activeItemId);

  // Follow activeTask.step automatically whenever the task advances/changes or the active project changes
  useEffect(() => {
    if (
      prevTaskStepRef.current !== activeTask.step ||
      prevActiveItemIdRef.current !== activeItemId
    ) {
      prevTaskStepRef.current = activeTask.step;
      prevActiveItemIdRef.current = activeItemId;
      setViewedStepState(activeTask.step);
    }
  }, [activeTask.step, activeItemId]);

  const setViewedStep = useCallback((step: FlowStep) => {
    setViewedStepState(step);
  }, []);

  const clearActiveItem = useCallback(() => {
    userClearedRef.current = true;
    removeStoredActiveItemId();
    setActiveItemIdState(null);
    prevActiveItemIdRef.current = null;
    prevTaskStepRef.current = 'carpeta';
    setViewedStepState('carpeta');
  }, []);

  const setActiveItemId = useCallback(
    (itemId: string | null) => {
      if (!itemId) {
        clearActiveItem();
        return;
      }
      userClearedRef.current = false;
      writeStoredActiveItemId(itemId);
      setActiveItemIdState(itemId);
      if (itemId === activeItemId) {
        setViewedStepState(activeTask.step);
      }
    },
    [activeItemId, activeTask.step, clearActiveItem]
  );

  const reachableSteps = useMemo<FlowStep[]>(() => {
    const maxIdx = stepIndex(activeTask.step);
    return FLOW_STEPS.filter((step, idx) => step.id === 'carpeta' || idx <= maxIdx).map(
      (step) => step.id
    );
  }, [activeTask.step]);

  return {
    activeItemId,
    activeItem,
    activeTask,
    viewedStep,
    setViewedStep,
    setActiveItemId,
    clearActiveItem,
    reachableSteps,
  };
}

export default useActiveProject;
