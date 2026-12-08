import test from 'node:test';
import assert from 'node:assert/strict';
import type { AnalyzeJobSyncEntry, PcJobSyncEntry, QueueItem } from '../types';
import { classifyForCleanup, type CleanupCandidates } from '../utils/historyFilters';
import { DriveAuthExpiredError } from '../services/driveApi';
import {
  CLEANUP_RECONNECT_MESSAGE,
  collectCleanupSelectionIds,
  executeCleanupRun,
  executePcTempCleanup,
} from './useCleanup';
import {
  HIDDEN_QUEUE_ITEMS_STORAGE_KEY,
  isDriveFileHidden,
  loadHiddenQueueEntries,
  mergeHiddenQueueEntries,
  saveHiddenQueueEntries,
} from './useVideoQueue';

function makeQueueItem(overrides: Partial<QueueItem> & { id: string }): QueueItem {
  return {
    source: 'drive',
    originalName: `${overrides.id}.mp4`,
    mimeType: 'video/mp4',
    sizeBytes: 1024,
    stage: 'pending',
    progress: 0,
    lastUpdated: Date.now(),
    ...overrides,
  };
}

function makePcJob(jobFileId: string, status: 'pending' | 'processing' | 'completed' | 'error'): PcJobSyncEntry {
  return {
    jobFileId,
    jobFileName: `job_${jobFileId}.json`,
    manifest: {
      jobId: jobFileId,
      kind: 'render',
      target: 'pc',
      createdAt: '2026-12-01T10:00:00.000Z',
      finishedAt: status === 'completed' || status === 'error' ? '2026-12-01T10:05:00.000Z' : undefined,
      status,
      progress: status === 'completed' ? 100 : 0,
      outputFileName: `${jobFileId}_EDITADO.mp4`,
      sourceFiles: [{ name: 'clip.mp4', driveFileId: 'src_1' }],
      cuts: [{ clipIndex: 0, start: 0, end: 5 }],
      options: {
        quality: '1080p',
        framing: 'center_crop',
        removeSilences: false,
        normalizeAudio: true,
        subtitlesEnabled: false,
      },
    },
  };
}

function makeAnalyzeJob(
  jobFileId: string,
  queueItemId: string,
  status: 'pending' | 'processing' | 'analyzed' | 'error',
  createdAt: string
): AnalyzeJobSyncEntry {
  return {
    jobFileId,
    jobFileName: `analyze_${jobFileId}.json`,
    manifest: {
      jobId: jobFileId,
      kind: 'analyze',
      target: 'pc',
      queueItemId,
      createdAt,
      finishedAt: status === 'analyzed' || status === 'error' ? createdAt : undefined,
      status,
      progress: status === 'analyzed' ? 100 : 0,
      sourceFiles: [{ name: 'clip.mp4', driveFileId: 'src_1' }],
      options: {
        model: 'gemini-3.8-flash',
        whisperModel: 'medium',
        stylePreset: 'funny_jumpcut',
        targetDurationSec: 45,
        silenceTrimEnabled: true,
        subtitlesEnabled: true,
      },
    },
  };
}

test('collectCleanupSelectionIds combines selected groups without duplicate itemIds or jobFileIds', () => {
  const itemA = makeQueueItem({ id: 'item-a', stage: 'error' });
  const itemB = makeQueueItem({ id: 'item-b', stage: 'completed', pcOutputDriveId: 'out-1' });
  const candidates: CleanupCandidates = {
    conError: { items: [itemA], jobFileIds: ['job-err-1', 'shared-job'] },
    sinUsar: { items: [itemA], jobFileIds: ['job-unused-1'] },
    terminados: { items: [itemB], jobFileIds: ['job-done-1'] },
    analisisAntiguos: { jobFileIds: ['shared-job', 'analyze-old-1'] },
  };

  const selected = collectCleanupSelectionIds(candidates, {
    conError: true,
    sinUsar: true,
    terminados: false,
    analisisAntiguos: true,
  });

  assert.deepEqual(selected.itemIds, ['item-a']);
  assert.deepEqual(selected.jobFileIds, ['job-err-1', 'shared-job', 'job-unused-1', 'analyze-old-1']);
});

test('executeCleanupRun removes local items, archives Drive jobs, refreshes syncPcJobs(true), and returns counts', async () => {
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  const staleMs = nowMs - 10 * 24 * 60 * 60 * 1000;

  const items: QueueItem[] = [
    makeQueueItem({ id: 'err-1', stage: 'error', lastUpdated: nowMs }),
    makeQueueItem({ id: 'old-1', stage: 'pending', lastUpdated: staleMs }),
    makeQueueItem({ id: 'done-1', stage: 'completed', pcOutputDriveId: 'out-1', lastUpdated: nowMs }),
  ];
  const pcJobs = [
    makePcJob('pc-err-1', 'error'),
    makePcJob('pc-done-1', 'completed'),
  ];
  const analyzeJobs = [
    makeAnalyzeJob('an-old-1', 'done-1', 'analyzed', '2026-12-01T09:00:00.000Z'),
    makeAnalyzeJob('an-new-1', 'done-1', 'analyzed', '2026-12-01T10:00:00.000Z'),
  ];

  const candidates = classifyForCleanup({
    items,
    pcJobs,
    analyzeJobs,
    activeItemId: null,
    nowMs,
  });

  const removedCalls: string[][] = [];
  const archivedCalls: Array<{ folderId: string; ids: string[]; token: string }> = [];
  const syncCalls: boolean[] = [];
  const errorCalls: Array<unknown> = [];

  const result = await executeCleanupRun({
    candidates,
    selection: {
      conError: true,
      sinUsar: true,
      terminados: true,
      analisisAntiguos: true,
    },
    accessToken: 'valid-token',
    folderId: 'folder-root-1',
    removeItems: (ids) => {
      removedCalls.push(ids);
    },
    syncPcJobs: async (silent) => {
      syncCalls.push(Boolean(silent));
    },
    onError: (err) => {
      errorCalls.push(err);
    },
    archiveFn: async (folderId, ids, token) => {
      archivedCalls.push({ folderId, ids, token });
      return { archivados: ids.length - 1, fallidos: 1 };
    },
  });

  assert.deepEqual(removedCalls, [['err-1', 'old-1', 'done-1']]);
  assert.equal(archivedCalls.length, 1);
  assert.equal(archivedCalls[0].folderId, 'folder-root-1');
  assert.equal(archivedCalls[0].token, 'valid-token');
  assert.deepEqual(archivedCalls[0].ids, ['pc-err-1', 'pc-done-1', 'an-old-1']);
  assert.deepEqual(syncCalls, [true]);
  assert.deepEqual(errorCalls, [null]);
  assert.deepEqual(result, { itemsQuitados: 3, archivados: 2, fallidos: 1 });
});

test('executeCleanupRun without token cleans locally and reports exact reconnect warning', async () => {
  const candidates: CleanupCandidates = {
    conError: { items: [makeQueueItem({ id: 'err-1', stage: 'error' })], jobFileIds: ['job-1'] },
    sinUsar: { items: [], jobFileIds: [] },
    terminados: { items: [], jobFileIds: [] },
    analisisAntiguos: { jobFileIds: [] },
  };

  let removed: string[] = [];
  let archiveCalled = false;
  let syncCalled = false;
  const errors: Array<unknown> = [];

  const result = await executeCleanupRun({
    candidates,
    selection: { conError: true, sinUsar: false, terminados: false, analisisAntiguos: false },
    accessToken: null,
    folderId: 'folder-1',
    removeItems: (ids) => {
      removed = ids;
    },
    syncPcJobs: async () => {
      syncCalled = true;
    },
    onError: (err) => {
      errors.push(err);
    },
    archiveFn: async () => {
      archiveCalled = true;
      return { archivados: 1, fallidos: 0 };
    },
  });

  assert.deepEqual(removed, ['err-1']);
  assert.equal(archiveCalled, false);
  assert.equal(syncCalled, false);
  assert.equal(errors[errors.length - 1], CLEANUP_RECONNECT_MESSAGE);
  assert.deepEqual(result, { itemsQuitados: 1, archivados: 0, fallidos: 0 });
});

test('executeCleanupRun preserves local removal and shows reconnect warning on DriveAuthExpiredError', async () => {
  const candidates: CleanupCandidates = {
    conError: {
      items: [makeQueueItem({ id: 'err-1', stage: 'error' })],
      jobFileIds: ['job-1', 'job-2'],
    },
    sinUsar: { items: [], jobFileIds: [] },
    terminados: { items: [], jobFileIds: [] },
    analisisAntiguos: { jobFileIds: [] },
  };

  let removed: string[] = [];
  let syncCalled = false;
  const errors: Array<unknown> = [];

  const result = await executeCleanupRun({
    candidates,
    selection: { conError: true, sinUsar: false, terminados: false, analisisAntiguos: false },
    accessToken: 'expired-tok',
    folderId: 'folder-1',
    removeItems: (ids) => {
      removed = ids;
    },
    syncPcJobs: async () => {
      syncCalled = true;
    },
    onError: (err) => {
      errors.push(err);
    },
    archiveFn: async () => {
      throw new DriveAuthExpiredError();
    },
  });

  assert.deepEqual(removed, ['err-1']);
  assert.equal(syncCalled, false);
  assert.equal(errors[errors.length - 1], CLEANUP_RECONNECT_MESSAGE);
  assert.deepEqual(result, { itemsQuitados: 1, archivados: 0, fallidos: 2 });
});

test('executePcTempCleanup calls requestPcCleanup strictly with jobs_terminados and temp_pc', async () => {
  const calls: Array<{ folderId: string; scopes: string[]; token: string }> = [];
  const errors: Array<unknown> = [];

  const id = await executePcTempCleanup({
    accessToken: 'tok-ok',
    folderId: 'root-folder',
    onError: (e) => errors.push(e),
    requestCleanupFn: async (folderId, scopes, token) => {
      calls.push({ folderId, scopes: [...scopes], token });
      return 'cmd_file_99';
    },
  });

  assert.equal(id, 'cmd_file_99');
  assert.deepEqual(calls, [
    { folderId: 'root-folder', scopes: ['jobs_terminados', 'temp_pc'], token: 'tok-ok' },
  ]);
  assert.deepEqual(errors, [null]);
});

test('useVideoQueue hidden list persists under autocut_drive_ai_queue_hidden_v1 and unhides on modifiedTime change or clear', () => {
  assert.equal(HIDDEN_QUEUE_ITEMS_STORAGE_KEY, 'autocut_drive_ai_queue_hidden_v1');

  const backing = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };

  const merged = mergeHiddenQueueEntries([], [
    { driveFileId: 'drv-1', modifiedTime: '2026-12-01T10:00:00.000Z' },
    { driveFileId: 'drv-2' },
  ]);
  saveHiddenQueueEntries(merged, mockStorage);

  const loaded = loadHiddenQueueEntries(mockStorage);
  assert.deepEqual(loaded, [
    { driveFileId: 'drv-1', modifiedTime: '2026-12-01T10:00:00.000Z' },
    { driveFileId: 'drv-2' },
  ]);

  // Same modifiedTime -> stays hidden
  assert.equal(isDriveFileHidden(loaded, 'drv-1', '2026-12-01T10:00:00.000Z'), true);
  // Changed modifiedTime -> visible again on scan
  assert.equal(isDriveFileHidden(loaded, 'drv-1', '2026-12-05T14:30:00.000Z'), false);
  // No modifiedTime match -> hidden until modifiedTime appears
  assert.equal(isDriveFileHidden(loaded, 'drv-2', undefined), true);
  assert.equal(isDriveFileHidden(loaded, 'drv-2', '2026-12-05T14:30:00.000Z'), false);
  // Unhidden file -> not hidden
  assert.equal(isDriveFileHidden(loaded, 'drv-other', '2026-12-01T10:00:00.000Z'), false);

  // Clearing hidden entries (unhideAll) empties storage
  saveHiddenQueueEntries([], mockStorage);
  assert.deepEqual(loadHiddenQueueEntries(mockStorage), []);
});
