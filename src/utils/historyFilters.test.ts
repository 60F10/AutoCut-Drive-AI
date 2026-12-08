import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  AnalyzeJobSyncEntry,
  PcJobSyncEntry,
  QueueItem,
} from '../types';
import {
  bucketForItem,
  classifyForCleanup,
  groupRenderJobs,
  latestAnalyzeByQueueItem,
} from './historyFilters';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse('2026-12-08T12:00:00.000Z');

function makeItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'item-1',
    source: 'drive',
    originalName: 'clip_1.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 25_000_000,
    stage: 'pending',
    progress: 0,
    lastUpdated: NOW_MS - 1 * DAY_MS,
    ...overrides,
  };
}

function makeAnalyzeJob(
  overrides: Partial<AnalyzeJobSyncEntry['manifest']> = {},
  entryOverrides: Partial<Omit<AnalyzeJobSyncEntry, 'manifest'>> = {}
): AnalyzeJobSyncEntry {
  const jobFileId = entryOverrides.jobFileId ?? 'analyze-file-1';
  return {
    jobFileId,
    jobFileName: entryOverrides.jobFileName ?? `analyze_${jobFileId}.json`,
    ...entryOverrides,
    manifest: {
      jobId: `an-${jobFileId}`,
      kind: 'analyze',
      target: 'cloud',
      createdAt: '2026-12-01T10:00:00.000Z',
      status: 'analyzed',
      progress: 100,
      sourceFiles: [{ name: 'clip_1.mp4', driveFileId: 'drv-src-1' }],
      options: {
        model: 'gemini-3.8-flash',
        stylePreset: 'funny_jumpcut',
        targetDurationSec: 45,
        silenceTrimEnabled: true,
        subtitlesEnabled: false,
      },
      ...overrides,
    },
  };
}

function makeRenderJob(
  overrides: Partial<PcJobSyncEntry['manifest']> = {},
  entryOverrides: Partial<Omit<PcJobSyncEntry, 'manifest'>> = {}
): PcJobSyncEntry {
  const jobFileId = entryOverrides.jobFileId ?? 'render-file-1';
  return {
    jobFileId,
    jobFileName: entryOverrides.jobFileName ?? `job_${jobFileId}.json`,
    ...entryOverrides,
    manifest: {
      jobId: `rn-${jobFileId}`,
      kind: 'render',
      target: 'pc',
      createdAt: '2026-12-01T10:00:00.000Z',
      status: 'completed',
      progress: 100,
      outputFileName: 'clip_1_EDITADO.mp4',
      sourceFiles: [{ name: 'clip_1.mp4', driveFileId: 'drv-src-1' }],
      cuts: [{ clipIndex: 0, start: 0, end: 5 }],
      options: {
        quality: '1080p',
        framing: 'center_crop',
        removeSilences: true,
        normalizeAudio: true,
        subtitlesEnabled: false,
      },
      ...overrides,
    },
  };
}

test('latestAnalyzeByQueueItem groups by queueItemId, keeps most recent createdAt as latest, and falls back to jobFileId', () => {
  const aOld = makeAnalyzeJob(
    { queueItemId: 'item-a', createdAt: '2026-12-01T10:00:00.000Z', status: 'analyzed' },
    { jobFileId: 'an-a-1' }
  );
  const aMid = makeAnalyzeJob(
    { queueItemId: 'item-a', createdAt: '2026-12-02T10:00:00.000Z', status: 'error' },
    { jobFileId: 'an-a-2' }
  );
  const aNew = makeAnalyzeJob(
    { queueItemId: 'item-a', createdAt: '2026-12-05T10:00:00.000Z', status: 'analyzed' },
    { jobFileId: 'an-a-3' }
  );
  const noQueue1 = makeAnalyzeJob(
    { queueItemId: undefined, createdAt: '2026-12-03T10:00:00.000Z', status: 'analyzed' },
    { jobFileId: 'an-orphan-1' }
  );
  const noQueue2 = makeAnalyzeJob(
    { queueItemId: undefined, createdAt: '2026-12-04T10:00:00.000Z', status: 'analyzed' },
    { jobFileId: 'an-orphan-2' }
  );

  const input = [aOld, noQueue1, aNew, aMid, noQueue2];
  const snapshot = [...input];
  const { latest, older } = latestAnalyzeByQueueItem(input);

  assert.deepEqual(input, snapshot, 'input array must not be mutated');
  assert.deepEqual(
    latest.map((e) => e.jobFileId),
    ['an-a-3', 'an-orphan-2', 'an-orphan-1']
  );
  assert.deepEqual(
    older.map((e) => e.jobFileId),
    ['an-a-2', 'an-a-1']
  );
});

test('groupRenderJobs handles 5 renders of the same video (4 error + 1 completed) -> 1 latest, 4 superseded, and all 4 errors in conError', () => {
  const err1 = makeRenderJob(
    {
      queueItemId: 'item-video-1',
      createdAt: '2026-12-01T10:00:00.000Z',
      finishedAt: '2026-12-01T10:02:00.000Z',
      status: 'error',
      errorMessage: 'FFmpeg error 1',
    },
    { jobFileId: 'job-err-1' }
  );
  const err2 = makeRenderJob(
    {
      queueItemId: 'item-video-1',
      createdAt: '2026-12-01T11:00:00.000Z',
      finishedAt: '2026-12-01T11:02:00.000Z',
      status: 'error',
      errorMessage: 'FFmpeg error 2',
    },
    { jobFileId: 'job-err-2' }
  );
  const err3 = makeRenderJob(
    {
      queueItemId: 'item-video-1',
      createdAt: '2026-12-01T12:00:00.000Z',
      finishedAt: '2026-12-01T12:02:00.000Z',
      status: 'error',
      errorMessage: 'FFmpeg error 3',
    },
    { jobFileId: 'job-err-3' }
  );
  const err4 = makeRenderJob(
    {
      queueItemId: 'item-video-1',
      createdAt: '2026-12-01T13:00:00.000Z',
      finishedAt: '2026-12-01T13:02:00.000Z',
      status: 'error',
      errorMessage: 'FFmpeg error 4',
    },
    { jobFileId: 'job-err-4' }
  );
  const completed = makeRenderJob(
    {
      queueItemId: 'item-video-1',
      createdAt: '2026-12-01T14:00:00.000Z',
      finishedAt: '2026-12-01T14:05:00.000Z',
      status: 'completed',
      outputDriveId: 'mp4-output-drive-id',
    },
    {
      jobFileId: 'job-ok-5',
      outputFile: { id: 'mp4-output-drive-id', name: 'clip_1_EDITADO.mp4' },
    }
  );

  const pcJobs = [err2, completed, err1, err4, err3];
  const grouped = groupRenderJobs(pcJobs);

  assert.equal(grouped.latest.length, 1);
  assert.equal(grouped.latest[0].jobFileId, 'job-ok-5');
  assert.equal(grouped.superseded.length, 4);
  assert.deepEqual(
    grouped.superseded.map((j) => j.jobFileId),
    ['job-err-4', 'job-err-3', 'job-err-2', 'job-err-1']
  );

  const cleanup = classifyForCleanup({
    items: [
      makeItem({
        id: 'item-video-1',
        stage: 'completed',
        pcJobStatus: 'completed',
        pcOutputDriveId: 'mp4-output-drive-id',
        completedAt: Date.parse('2026-12-01T14:05:00.000Z'),
      }),
    ],
    pcJobs,
    analyzeJobs: [],
    activeItemId: null,
    nowMs: NOW_MS,
  });

  assert.deepEqual(
    [...cleanup.conError.jobFileIds].sort(),
    ['job-err-1', 'job-err-2', 'job-err-3', 'job-err-4']
  );
  assert.equal(cleanup.conError.items.length, 0);
  assert.deepEqual(cleanup.terminados.jobFileIds, ['job-ok-5']);
  assert.ok(
    !cleanup.terminados.jobFileIds.includes('mp4-output-drive-id'),
    'MP4 file ID must never be included in cleanup jobFileIds'
  );
  assert.deepEqual(
    cleanup.terminados.items.map((i) => i.id),
    ['item-video-1']
  );
});

test('groupRenderJobs falls back to outputFileName when queueItemId is missing and keeps newer error over older completed', () => {
  const olderCompleted = makeRenderJob(
    {
      queueItemId: undefined,
      outputFileName: 'vacaciones_EDITADO.mp4',
      createdAt: '2026-12-01T10:00:00.000Z',
      status: 'completed',
    },
    { jobFileId: 'job-out-1' }
  );
  const newerError = makeRenderJob(
    {
      queueItemId: undefined,
      outputFileName: 'vacaciones_EDITADO.mp4',
      createdAt: '2026-12-02T10:00:00.000Z',
      status: 'error',
    },
    { jobFileId: 'job-out-2' }
  );
  const otherOutput = makeRenderJob(
    {
      queueItemId: undefined,
      outputFileName: 'otro_EDITADO.mp4',
      createdAt: '2026-12-01T12:00:00.000Z',
      status: 'completed',
    },
    { jobFileId: 'job-other-1' }
  );

  const { latest, superseded } = groupRenderJobs([olderCompleted, otherOutput, newerError]);
  assert.deepEqual(
    latest.map((j) => j.jobFileId),
    ['job-out-2', 'job-other-1']
  );
  assert.deepEqual(
    superseded.map((j) => j.jobFileId),
    ['job-out-1']
  );
});

test('bucketForItem classifies en_curso, con_error, listos, and sin_usar accurately', () => {
  // Active stages -> en_curso even if lastUpdated is old
  for (const stage of ['downloading', 'analyzing', 'rendering', 'uploading'] as const) {
    assert.equal(
      bucketForItem(makeItem({ stage, lastUpdated: NOW_MS - 30 * DAY_MS }), NOW_MS),
      'en_curso',
      `stage ${stage} should be en_curso`
    );
  }

  // Pending / processing remote jobs -> en_curso
  assert.equal(
    bucketForItem(
      makeItem({ stage: 'review', pcJobStatus: 'pending', lastUpdated: NOW_MS - 30 * DAY_MS }),
      NOW_MS
    ),
    'en_curso'
  );
  assert.equal(
    bucketForItem(
      makeItem({ stage: 'review', pcJobStatus: 'processing', lastUpdated: NOW_MS - 30 * DAY_MS }),
      NOW_MS
    ),
    'en_curso'
  );
  assert.equal(
    bucketForItem(
      makeItem({ stage: 'pending', analyzeJobStatus: 'pending', lastUpdated: NOW_MS - 30 * DAY_MS }),
      NOW_MS
    ),
    'en_curso'
  );
  assert.equal(
    bucketForItem(
      makeItem({
        stage: 'pending',
        analyzeJobStatus: 'processing',
        lastUpdated: NOW_MS - 30 * DAY_MS,
      }),
      NOW_MS
    ),
    'en_curso'
  );

  // con_error cases
  assert.equal(bucketForItem(makeItem({ stage: 'error' }), NOW_MS), 'con_error');
  assert.equal(
    bucketForItem(makeItem({ stage: 'review', pcJobStatus: 'error' }), NOW_MS),
    'con_error'
  );
  assert.equal(
    bucketForItem(makeItem({ stage: 'pending', analyzeJobStatus: 'error' }), NOW_MS),
    'con_error'
  );
  // Error posterior to an earlier completion -> con_error
  assert.equal(
    bucketForItem(
      makeItem({
        stage: 'completed',
        completedAt: Date.parse('2026-12-01T10:00:00.000Z'),
        pcJobStatus: 'error',
        pcJobCreatedAt: '2026-12-02T10:00:00.000Z',
      }),
      NOW_MS
    ),
    'con_error'
  );

  // listos cases
  assert.equal(bucketForItem(makeItem({ stage: 'completed' }), NOW_MS), 'listos');
  assert.equal(
    bucketForItem(makeItem({ stage: 'review', editedUrl: 'blob:local-video' }), NOW_MS),
    'listos'
  );
  assert.equal(
    bucketForItem(makeItem({ stage: 'review', uploadedDriveId: 'drv-up-1' }), NOW_MS),
    'listos'
  );
  assert.equal(
    bucketForItem(makeItem({ stage: 'review', pcOutputDriveId: 'drv-pc-1' }), NOW_MS),
    'listos'
  );
  // Earlier error superseded by posterior completed -> listos
  assert.equal(
    bucketForItem(
      makeItem({
        stage: 'completed',
        pcOutputDriveId: 'drv-pc-2',
        completedAt: Date.parse('2026-12-03T10:00:00.000Z'),
        pcJobStatus: 'error',
        pcJobCreatedAt: '2026-12-01T10:00:00.000Z',
      }),
      NOW_MS
    ),
    'listos'
  );
  assert.equal(
    bucketForItem(
      makeItem({
        stage: 'completed',
        pcJobStatus: 'completed',
        analyzeJobStatus: 'error',
      }),
      NOW_MS
    ),
    'listos'
  );

  // sin_usar vs recent pending/analyzed items
  assert.equal(
    bucketForItem(makeItem({ stage: 'pending', lastUpdated: NOW_MS - 8 * DAY_MS }), NOW_MS, 7),
    'sin_usar'
  );
  assert.equal(
    bucketForItem(
      makeItem({
        stage: 'review',
        analyzeJobStatus: 'analyzed',
        lastUpdated: NOW_MS - 7 * DAY_MS - 1,
      }),
      NOW_MS,
      7
    ),
    'sin_usar'
  );
  assert.equal(
    bucketForItem(makeItem({ stage: 'pending', lastUpdated: NOW_MS - 7 * DAY_MS }), NOW_MS, 7),
    'en_curso'
  );
  assert.equal(
    bucketForItem(
      makeItem({
        stage: 'review',
        analyzeJobStatus: 'analyzed',
        lastUpdated: NOW_MS - 2 * DAY_MS,
      }),
      NOW_MS,
      7
    ),
    'en_curso'
  );
  // Custom staleDays
  assert.equal(
    bucketForItem(makeItem({ stage: 'pending', lastUpdated: NOW_MS - 3 * DAY_MS }), NOW_MS, 2),
    'sin_usar'
  );
});

test('classifyForCleanup never includes pending, processing, or claimedBy-without-finishedAt jobs in any list', () => {
  const staleItem = makeItem({
    id: 'item-stale',
    stage: 'review',
    analyzeJobStatus: 'analyzed',
    lastUpdated: NOW_MS - 15 * DAY_MS,
  });

  const processingRender = makeRenderJob(
    {
      queueItemId: 'item-1',
      status: 'processing',
      claimedBy: 'pc',
      createdAt: '2026-12-08T11:00:00.000Z',
    },
    { jobFileId: 'render-processing' }
  );
  const pendingRender = makeRenderJob(
    {
      queueItemId: 'item-1',
      status: 'pending',
      createdAt: '2026-12-08T11:10:00.000Z',
    },
    { jobFileId: 'render-pending' }
  );
  const claimedUnfinishedErrorRender = makeRenderJob(
    {
      queueItemId: 'item-1',
      status: 'error',
      claimedBy: 'cloud',
      finishedAt: undefined,
      createdAt: '2026-12-01T10:00:00.000Z',
    },
    { jobFileId: 'render-claimed-no-finish-err' }
  );
  const claimedUnfinishedCompletedRender = makeRenderJob(
    {
      queueItemId: 'item-1',
      status: 'completed',
      claimedBy: 'pc',
      finishedAt: undefined,
      createdAt: '2026-12-01T11:00:00.000Z',
    },
    { jobFileId: 'render-claimed-no-finish-ok' }
  );
  const claimedFinishedErrorRender = makeRenderJob(
    {
      queueItemId: 'item-1',
      status: 'error',
      claimedBy: 'pc',
      finishedAt: '2026-12-01T12:05:00.000Z',
      createdAt: '2026-12-01T12:00:00.000Z',
    },
    { jobFileId: 'render-claimed-finished-err' }
  );

  const processingAnalyze = makeAnalyzeJob(
    {
      queueItemId: 'item-stale',
      status: 'processing',
      claimedBy: 'cloud',
      createdAt: '2026-12-01T09:00:00.000Z',
    },
    { jobFileId: 'analyze-processing' }
  );
  const claimedUnfinishedOlderAnalyze = makeAnalyzeJob(
    {
      queueItemId: 'item-stale',
      status: 'analyzed',
      claimedBy: 'pc',
      finishedAt: undefined,
      createdAt: '2026-12-01T08:00:00.000Z',
    },
    { jobFileId: 'analyze-claimed-no-finish' }
  );
  const latestAnalyze = makeAnalyzeJob(
    {
      queueItemId: 'item-stale',
      status: 'analyzed',
      claimedBy: 'cloud',
      finishedAt: '2026-12-02T10:05:00.000Z',
      createdAt: '2026-12-02T10:00:00.000Z',
    },
    { jobFileId: 'analyze-finished-latest' }
  );

  const cleanup = classifyForCleanup({
    items: [staleItem],
    pcJobs: [
      processingRender,
      pendingRender,
      claimedUnfinishedErrorRender,
      claimedUnfinishedCompletedRender,
      claimedFinishedErrorRender,
    ],
    analyzeJobs: [processingAnalyze, claimedUnfinishedOlderAnalyze, latestAnalyze],
    activeItemId: null,
    nowMs: NOW_MS,
  });

  const allJobIds = [
    ...cleanup.conError.jobFileIds,
    ...cleanup.sinUsar.jobFileIds,
    ...cleanup.terminados.jobFileIds,
    ...cleanup.analisisAntiguos.jobFileIds,
  ];

  for (const protectedId of [
    'render-processing',
    'render-pending',
    'render-claimed-no-finish-err',
    'render-claimed-no-finish-ok',
    'analyze-processing',
    'analyze-claimed-no-finish',
  ]) {
    assert.ok(!allJobIds.includes(protectedId), `protected job ${protectedId} must never appear`);
  }

  assert.deepEqual(cleanup.conError.jobFileIds, ['render-claimed-finished-err']);
  assert.deepEqual(cleanup.sinUsar.jobFileIds, ['analyze-finished-latest']);
  assert.deepEqual(cleanup.analisisAntiguos.jobFileIds, []);
});

test('classifyForCleanup never includes activeItemId in any item list regardless of bucket', () => {
  const errItem = makeItem({ id: 'active-err', stage: 'error' });
  const staleItem = makeItem({
    id: 'active-stale',
    stage: 'review',
    analyzeJobStatus: 'analyzed',
    analyzeJobFileId: 'an-stale-active',
    lastUpdated: NOW_MS - 20 * DAY_MS,
  });
  const doneItem = makeItem({
    id: 'active-done',
    stage: 'completed',
    pcOutputDriveId: 'drv-out-1',
  });
  const staleAnalyze = makeAnalyzeJob(
    { queueItemId: 'active-stale', status: 'analyzed', createdAt: '2026-11-15T10:00:00.000Z' },
    { jobFileId: 'an-stale-active' }
  );

  // Active item in con_error
  const resErr = classifyForCleanup({
    items: [errItem, staleItem, doneItem],
    pcJobs: [],
    analyzeJobs: [staleAnalyze],
    activeItemId: 'active-err',
    nowMs: NOW_MS,
  });
  assert.ok(!resErr.conError.items.some((i) => i.id === 'active-err'));
  assert.ok(!resErr.sinUsar.items.some((i) => i.id === 'active-err'));
  assert.ok(!resErr.terminados.items.some((i) => i.id === 'active-err'));

  // Active item in sin_usar (also ensures its analyze_*.json is not placed in sinUsar.jobFileIds)
  const resStale = classifyForCleanup({
    items: [errItem, staleItem, doneItem],
    pcJobs: [],
    analyzeJobs: [staleAnalyze],
    activeItemId: 'active-stale',
    nowMs: NOW_MS,
  });
  assert.ok(!resStale.conError.items.some((i) => i.id === 'active-stale'));
  assert.ok(!resStale.sinUsar.items.some((i) => i.id === 'active-stale'));
  assert.ok(!resStale.sinUsar.jobFileIds.includes('an-stale-active'));
  assert.ok(!resStale.terminados.items.some((i) => i.id === 'active-stale'));

  // Active item in listos with Drive output
  const resDone = classifyForCleanup({
    items: [errItem, staleItem, doneItem],
    pcJobs: [],
    analyzeJobs: [staleAnalyze],
    activeItemId: 'active-done',
    nowMs: NOW_MS,
  });
  assert.ok(!resDone.conError.items.some((i) => i.id === 'active-done'));
  assert.ok(!resDone.sinUsar.items.some((i) => i.id === 'active-done'));
  assert.ok(!resDone.terminados.items.some((i) => i.id === 'active-done'));
});

test('classifyForCleanup marks older analyses per queueItemId in analisisAntiguos and preserves the latest', () => {
  const oldAnalyzed = makeAnalyzeJob(
    {
      queueItemId: 'item-1',
      status: 'analyzed',
      createdAt: '2026-12-01T08:00:00.000Z',
    },
    { jobFileId: 'an-old-1' }
  );
  const oldError = makeAnalyzeJob(
    {
      queueItemId: 'item-1',
      status: 'error',
      createdAt: '2026-12-02T08:00:00.000Z',
    },
    { jobFileId: 'an-old-2-err' }
  );
  const latestAnalyzed = makeAnalyzeJob(
    {
      queueItemId: 'item-1',
      status: 'analyzed',
      createdAt: '2026-12-05T08:00:00.000Z',
    },
    { jobFileId: 'an-latest-1' }
  );
  const otherItemOnly = makeAnalyzeJob(
    {
      queueItemId: 'item-2',
      status: 'analyzed',
      createdAt: '2026-12-01T09:00:00.000Z',
    },
    { jobFileId: 'an-latest-2' }
  );

  const cleanup = classifyForCleanup({
    items: [
      makeItem({ id: 'item-1', stage: 'review', lastUpdated: NOW_MS - 1 * DAY_MS }),
      makeItem({ id: 'item-2', stage: 'review', lastUpdated: NOW_MS - 1 * DAY_MS }),
    ],
    pcJobs: [],
    analyzeJobs: [oldAnalyzed, latestAnalyzed, oldError, otherItemOnly],
    activeItemId: null,
    nowMs: NOW_MS,
  });

  assert.deepEqual(cleanup.analisisAntiguos.jobFileIds, ['an-old-2-err', 'an-old-1']);
  assert.ok(!cleanup.analisisAntiguos.jobFileIds.includes('an-latest-1'));
  assert.ok(!cleanup.analisisAntiguos.jobFileIds.includes('an-latest-2'));
  // Older error analysis also appears in conError
  assert.deepEqual(cleanup.conError.jobFileIds, ['an-old-2-err']);
});

test('classifyForCleanup only includes Drive-backed ready items in terminados and excludes local-only editedUrl items', () => {
  const localOnly = makeItem({
    id: 'local-only',
    stage: 'completed',
    editedUrl: 'blob:local-only',
  });
  const uploaded = makeItem({
    id: 'drive-uploaded',
    stage: 'completed',
    uploadedDriveId: 'drv-up-1',
  });
  const pcRendered = makeItem({
    id: 'drive-pc',
    stage: 'completed',
    pcOutputDriveId: 'drv-pc-1',
  });

  const cleanup = classifyForCleanup({
    items: [localOnly, uploaded, pcRendered],
    pcJobs: [],
    analyzeJobs: [],
    activeItemId: null,
    nowMs: NOW_MS,
  });

  assert.deepEqual(
    cleanup.terminados.items.map((i) => i.id),
    ['drive-uploaded', 'drive-pc']
  );
});
