import { useCallback, useMemo, useRef, useState } from 'react';
import type {
  AnalyzeJobSyncEntry,
  AppErrorBanner,
  PcJobSyncEntry,
  QueueItem,
} from '../types';
import {
  classifyForCleanup,
  type CleanupCandidates,
} from '../utils/historyFilters';
import {
  DriveAuthExpiredError,
  archiveJobFiles,
  requestPcCleanup,
} from '../services/driveApi';
import { logError, logInfo } from '../services/debugLogger';

export const CLEANUP_RECONNECT_MESSAGE =
  'Limpieza local hecha. Reconecta Google para archivar también los trabajos en Drive.';

export interface CleanupSelection {
  conError: boolean;
  sinUsar: boolean;
  terminados: boolean;
  analisisAntiguos: boolean;
}

export interface CleanupResult {
  itemsQuitados: number;
  archivados: number;
  fallidos: number;
}

export interface UseCleanupOptions {
  items: QueueItem[];
  pcJobs: PcJobSyncEntry[];
  analyzeJobs: AnalyzeJobSyncEntry[];
  activeItemId: string | null;
  accessToken: string | null;
  folderId: string;
  removeItems: (ids: string[]) => void | Promise<void>;
  syncPcJobs: (silent?: boolean, tokenOverride?: string) => Promise<void>;
  onError: (error: string | AppErrorBanner | null) => void;
}

export function collectCleanupSelectionIds(
  candidates: CleanupCandidates,
  selection: CleanupSelection
): { itemIds: string[]; jobFileIds: string[] } {
  const itemIdSet = new Set<string>();
  const jobFileIdSet = new Set<string>();

  const addItems = (list: QueueItem[]) => {
    for (const item of list) {
      if (item?.id) itemIdSet.add(item.id);
    }
  };

  const addJobIds = (list: string[]) => {
    for (const id of list) {
      const trimmed = typeof id === 'string' ? id.trim() : '';
      if (trimmed) jobFileIdSet.add(trimmed);
    }
  };

  if (selection.conError) {
    addItems(candidates.conError.items);
    addJobIds(candidates.conError.jobFileIds);
  }
  if (selection.sinUsar) {
    addItems(candidates.sinUsar.items);
    addJobIds(candidates.sinUsar.jobFileIds);
  }
  if (selection.terminados) {
    addItems(candidates.terminados.items);
    addJobIds(candidates.terminados.jobFileIds);
  }
  if (selection.analisisAntiguos) {
    addJobIds(candidates.analisisAntiguos.jobFileIds);
  }

  return {
    itemIds: Array.from(itemIdSet),
    jobFileIds: Array.from(jobFileIdSet),
  };
}

export interface ExecuteCleanupDeps {
  candidates: CleanupCandidates;
  selection: CleanupSelection;
  accessToken: string | null;
  folderId: string;
  removeItems: (ids: string[]) => void | Promise<void>;
  syncPcJobs: (silent?: boolean, tokenOverride?: string) => Promise<void>;
  onError: (error: string | AppErrorBanner | null) => void;
  archiveFn?: typeof archiveJobFiles;
}

export async function executeCleanupRun({
  candidates,
  selection,
  accessToken,
  folderId,
  removeItems,
  syncPcJobs,
  onError,
  archiveFn = archiveJobFiles,
}: ExecuteCleanupDeps): Promise<CleanupResult> {
  const { itemIds, jobFileIds } = collectCleanupSelectionIds(candidates, selection);

  if (itemIds.length === 0 && jobFileIds.length === 0) {
    return { itemsQuitados: 0, archivados: 0, fallidos: 0 };
  }

  onError(null);

  if (itemIds.length > 0) {
    await removeItems(itemIds);
  }
  const itemsQuitados = itemIds.length;

  const trimmedFolderId = (folderId || '').trim();
  const token = (accessToken || '').trim();

  let archivados = 0;
  let fallidos = 0;
  let authExpired = false;

  if (!token) {
    onError(CLEANUP_RECONNECT_MESSAGE);
  } else if (trimmedFolderId && jobFileIds.length > 0) {
    try {
      const res = await archiveFn(trimmedFolderId, jobFileIds, token);
      archivados = res.archivados;
      fallidos = res.fallidos;
    } catch (err) {
      if (err instanceof DriveAuthExpiredError) {
        authExpired = true;
        fallidos = jobFileIds.length;
        onError(CLEANUP_RECONNECT_MESSAGE);
      } else {
        fallidos = jobFileIds.length;
        logError('Drive', 'Error archivando trabajos durante limpieza', {
          cantidad: jobFileIds.length,
        });
        onError(
          err instanceof Error
            ? err.message
            : 'No se pudieron archivar los trabajos en Google Drive.'
        );
      }
    }
  }

  if (token && trimmedFolderId && !authExpired) {
    await syncPcJobs(true);
  }

  logInfo('UI', 'Limpieza completada', {
    itemsQuitados,
    archivados,
    fallidos,
  });

  return { itemsQuitados, archivados, fallidos };
}

export interface ExecutePcTempCleanupDeps {
  accessToken: string | null;
  folderId: string;
  onError: (error: string | AppErrorBanner | null) => void;
  requestCleanupFn?: typeof requestPcCleanup;
}

export async function executePcTempCleanup({
  accessToken,
  folderId,
  onError,
  requestCleanupFn = requestPcCleanup,
}: ExecutePcTempCleanupDeps): Promise<string | null> {
  const token = (accessToken || '').trim();
  const trimmedFolderId = (folderId || '').trim();

  if (!token) {
    onError('Reconecta Google para solicitar la limpieza de temporales en el PC.');
    return null;
  }
  if (!trimmedFolderId) {
    onError('Configura el ID de carpeta de Google Drive en Ajustes para solicitar la limpieza en el PC.');
    return null;
  }

  onError(null);
  try {
    const commandFileId = await requestCleanupFn(
      trimmedFolderId,
      ['jobs_terminados', 'temp_pc'],
      token
    );
    logInfo('PC', 'Solicitud de limpieza de temporales enviada al PC', {
      scopes: 'jobs_terminados,temp_pc',
    });
    return commandFileId;
  } catch (err) {
    if (err instanceof DriveAuthExpiredError) {
      onError('Tu sesión de Google Drive expiró. Reconecta Google para solicitar la limpieza en el PC.');
    } else {
      logError('PC', 'Error solicitando limpieza de temporales en PC');
      onError(
        err instanceof Error
          ? err.message
          : 'No se pudo solicitar la limpieza de temporales en el PC.'
      );
    }
    return null;
  }
}

export function useCleanup({
  items,
  pcJobs,
  analyzeJobs,
  activeItemId,
  accessToken,
  folderId,
  removeItems,
  syncPcJobs,
  onError,
}: UseCleanupOptions) {
  const [isCleaning, setIsCleaning] = useState(false);
  const [lastResult, setLastResult] = useState<CleanupResult | null>(null);
  const cleaningRef = useRef(false);

  const candidates = useMemo(
    () =>
      classifyForCleanup({
        items,
        pcJobs,
        analyzeJobs,
        activeItemId,
      }),
    [items, pcJobs, analyzeJobs, activeItemId]
  );

  const runCleanup = useCallback(
    async (selection: CleanupSelection): Promise<CleanupResult> => {
      if (cleaningRef.current) {
        return { itemsQuitados: 0, archivados: 0, fallidos: 0 };
      }
      cleaningRef.current = true;
      setIsCleaning(true);
      try {
        const result = await executeCleanupRun({
          candidates,
          selection,
          accessToken,
          folderId,
          removeItems,
          syncPcJobs,
          onError,
        });
        setLastResult(result);
        return result;
      } finally {
        cleaningRef.current = false;
        setIsCleaning(false);
      }
    },
    [candidates, accessToken, folderId, removeItems, syncPcJobs, onError]
  );

  const requestPcTempCleanup = useCallback(async (): Promise<string | null> => {
    if (cleaningRef.current) return null;
    cleaningRef.current = true;
    setIsCleaning(true);
    try {
      return await executePcTempCleanup({
        accessToken,
        folderId,
        onError,
      });
    } finally {
      cleaningRef.current = false;
      setIsCleaning(false);
    }
  }, [accessToken, folderId, onError]);

  return {
    candidates,
    isCleaning,
    lastResult,
    runCleanup,
    requestPcTempCleanup,
  };
}
