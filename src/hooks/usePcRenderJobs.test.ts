import test from 'node:test';
import assert from 'node:assert/strict';
import type { AnalyzeJobSyncEntry, PcJobSyncEntry } from '../types';
import {
  BASE_REMOTE_POLL_INTERVAL_MS,
  CLOUD_WORKFLOW_FAILED_MESSAGE,
  MAX_REMOTE_POLL_BACKOFF_MS,
  PC_HEARTBEAT_ONLINE_THRESHOLD_MS,
  PC_JOB_FALLBACK_THRESHOLD_MS,
  RemoteJobsPoller,
  STUCK_CLOUD_JOB_THRESHOLD_MS,
  canFallbackPcJobToCloud,
  computeNextPollBackoffMs,
  findActiveRenderJobForItem,
  findMatchingWorkflowRun,
  hasActiveRemoteJobs,
  inspectStuckCloudJobs,
  isBackoffTriggerHttpStatus,
  isPcWorkerOnline,
  isSafeGitHubRunUrl,
  isValidJobFileId,
  resolveProcessTarget,
  type CloudWorkflowFailureRecord,
} from '../utils/remoteJobsSync';
import { DriveAuthExpiredError, withDriveAuthRetry } from '../services/driveApi';
import { formatPcJobStatusLabel } from '../utils/videoPipeline';

function makeRenderJob(overrides: {
  jobId?: string;
  jobFileId?: string;
  queueItemId?: string;
  target?: 'cloud' | 'pc';
  status?: 'pending' | 'processing' | 'completed' | 'error';
  progress?: number;
  stage?: string;
  createdAt?: string;
}): PcJobSyncEntry {
  const jobId = overrides.jobId ?? 'job_1';
  return {
    jobFileId: overrides.jobFileId ?? '1AbCdEfGhIjKlMnOpQr',
    jobFileName: `job_${jobId}.json`,
    manifest: {
      jobId,
      kind: 'render',
      target: overrides.target ?? 'cloud',
      createdAt: overrides.createdAt ?? '2026-11-22T10:00:00.000Z',
      queueItemId: overrides.queueItemId,
      status: overrides.status ?? 'pending',
      progress: overrides.progress ?? 0,
      stage: overrides.stage,
      outputFileName: 'clip_EDITADO.mp4',
      sourceFiles: [{ name: 'clip.mp4', driveFileId: 'src_1234567890' }],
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

function makeAnalyzeJob(overrides: {
  jobId?: string;
  jobFileId?: string;
  status?: 'pending' | 'processing' | 'analyzed' | 'error';
  progress?: number;
  createdAt?: string;
}): AnalyzeJobSyncEntry {
  const jobId = overrides.jobId ?? 'an_1';
  return {
    jobFileId: overrides.jobFileId ?? '2ZyXwVuTsRqPoNmLkJi',
    jobFileName: `analyze_${jobId}.json`,
    manifest: {
      jobId,
      kind: 'analyze',
      target: 'cloud',
      createdAt: overrides.createdAt ?? '2026-11-22T10:00:00.000Z',
      status: overrides.status ?? 'pending',
      progress: overrides.progress ?? 0,
      stage: 'descarga',
      sourceFiles: [{ name: 'clip.mp4', driveFileId: 'src_1234567890' }],
      options: {
        model: 'gemini-3.8-flash',
        whisperModel: 'small',
        stylePreset: 'funny_jumpcut',
        targetDurationSec: 45,
        silenceTrimEnabled: true,
        subtitlesEnabled: true,
      },
    },
  };
}

test('RemoteJobsPoller creates a single 15 s interval even when jobs change state across renders', () => {
  let nextTimerId = 1;
  const createdIntervals: Array<{ id: number; ms: number; fn: () => void }> = [];
  const clearedIds: number[] = [];
  let visible = true;
  let tickCount = 0;

  const poller = new RemoteJobsPoller({
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      createdIntervals.push({ id, ms, fn });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (id) => {
      clearedIds.push(id as unknown as number);
    },
    isDocumentVisible: () => visible,
  });

  // Render 1: initial pending cloud job -> creates 1 interval at 15,000 ms
  const jobsState1 = [makeRenderJob({ status: 'pending', progress: 0 })];
  poller.update({
    shouldPoll: hasActiveRemoteJobs(jobsState1, []) && visible,
    intervalMs: BASE_REMOTE_POLL_INTERVAL_MS,
    onTick: () => {
      tickCount += 1;
    },
  });

  assert.equal(createdIntervals.length, 1);
  assert.equal(createdIntervals[0].ms, 15_000);
  assert.equal(clearedIds.length, 0);
  assert.equal(poller.isActive, true);

  // Render 2: job transitions to processing 25% with brand-new array and new callback
  const jobsState2 = [makeRenderJob({ status: 'processing', progress: 25 })];
  poller.update({
    shouldPoll: hasActiveRemoteJobs(jobsState2, []) && visible,
    intervalMs: BASE_REMOTE_POLL_INTERVAL_MS,
    onTick: () => {
      tickCount += 10;
    },
  });

  // Render 3: second analyze job added, render job at 75%
  const jobsState3 = [makeRenderJob({ status: 'processing', progress: 75 })];
  const analyzeState3 = [makeAnalyzeJob({ status: 'pending', progress: 0 })];
  poller.update({
    shouldPoll: hasActiveRemoteJobs(jobsState3, analyzeState3) && visible,
    intervalMs: BASE_REMOTE_POLL_INTERVAL_MS,
    onTick: () => {
      tickCount += 100;
    },
  });

  // Still ONLY ONE interval was ever created, and none were cleared
  assert.equal(createdIntervals.length, 1);
  assert.equal(clearedIds.length, 0);

  // Tick invokes the latest onTick callback without recreating the timer
  createdIntervals[0].fn();
  assert.equal(tickCount, 100);

  // When tab becomes hidden, tick is skipped and update(shouldPoll=false) clears the interval
  visible = false;
  createdIntervals[0].fn();
  assert.equal(tickCount, 100);

  poller.update({
    shouldPoll: hasActiveRemoteJobs(jobsState3, analyzeState3) && visible,
    intervalMs: BASE_REMOTE_POLL_INTERVAL_MS,
    onTick: () => {
      tickCount += 1000;
    },
  });
  assert.deepEqual(clearedIds, [1]);
  assert.equal(poller.isActive, false);

  // When all jobs complete and tab is visible again, NO new interval is created
  visible = true;
  const completedJobs = [makeRenderJob({ status: 'completed', progress: 100 })];
  const analyzedJobs = [makeAnalyzeJob({ status: 'analyzed', progress: 100 })];
  poller.update({
    shouldPoll: hasActiveRemoteJobs(completedJobs, analyzedJobs) && visible,
    intervalMs: BASE_REMOTE_POLL_INTERVAL_MS,
    onTick: () => {
      tickCount += 1;
    },
  });
  assert.equal(createdIntervals.length, 1);
  assert.equal(poller.isActive, false);

  poller.dispose();
});

test('exponential backoff scales 15 s -> 30 s -> 60 s -> 120 s (max) on Drive 429/5xx', () => {
  assert.equal(isBackoffTriggerHttpStatus(429), true);
  assert.equal(isBackoffTriggerHttpStatus(500), true);
  assert.equal(isBackoffTriggerHttpStatus(503), true);
  assert.equal(isBackoffTriggerHttpStatus(400), false);
  assert.equal(isBackoffTriggerHttpStatus(404), false);

  const step1 = computeNextPollBackoffMs(BASE_REMOTE_POLL_INTERVAL_MS);
  const step2 = computeNextPollBackoffMs(step1);
  const step3 = computeNextPollBackoffMs(step2);
  const step4 = computeNextPollBackoffMs(step3);

  assert.equal(step1, 30_000);
  assert.equal(step2, 60_000);
  assert.equal(step3, 120_000);
  assert.equal(step4, MAX_REMOTE_POLL_BACKOFF_MS);
});

test('stuck cloud render job with failed GitHub Actions run transitions to error and stops polling', async () => {
  const dispatchedAt = Date.parse('2026-11-22T10:00:00.000Z');
  const nowMs = dispatchedAt + STUCK_CLOUD_JOB_THRESHOLD_MS + 10_000; // 3 min 10 s later
  const jobFileId = '1AbCdEfGhIjKlMnOpQr';
  const failedRunUrl = 'https://github.com/60F10/AutoCut-Drive-AI/actions/runs/987654321';

  const loggedEvents: Array<{ level: string; message: string }> = [];
  let statusCalls = 0;

  const jobEntry = makeRenderJob({
    jobId: 'render_stuck_1',
    jobFileId,
    target: 'cloud',
    status: 'pending',
    progress: 0,
    createdAt: '2026-11-22T10:00:00.000Z',
  });

  const result = await inspectStuckCloudJobs({
    jobs: [jobEntry],
    analyzeJobs: [],
    cloudRenderConfigured: true,
    dispatchedAtByJobFileId: { [jobFileId]: dispatchedAt },
    existingFailures: {},
    nowMs,
    fetchWorkflowStatus: async (id) => {
      statusCalls += 1;
      assert.equal(id, jobFileId);
      return {
        status: 'completed',
        conclusion: 'failure',
        htmlUrl: failedRunUrl,
      };
    },
    logger: {
      info: (message) => loggedEvents.push({ level: 'INFO', message }),
      warn: (message) => loggedEvents.push({ level: 'WARN', message }),
      error: (message) => loggedEvents.push({ level: 'ERROR', message }),
    },
  });

  assert.equal(statusCalls, 1);
  assert.equal(result.jobs[0].manifest.status, 'error');
  assert.equal(result.jobs[0].manifest.errorMessage, CLOUD_WORKFLOW_FAILED_MESSAGE);
  assert.equal(result.jobs[0].workflowRunUrl, failedRunUrl);
  assert.equal(hasActiveRemoteJobs(result.jobs, result.analyzeJobs), false);
  assert.ok(loggedEvents.some((e) => e.level === 'INFO'));
  assert.ok(loggedEvents.some((e) => e.level === 'ERROR'));

  // Subsequent Drive sync still returns stale `pending` manifest: failure override persists without re-calling GitHub
  const secondSync = await inspectStuckCloudJobs({
    jobs: [jobEntry],
    analyzeJobs: [],
    cloudRenderConfigured: true,
    dispatchedAtByJobFileId: { [jobFileId]: dispatchedAt },
    existingFailures: result.failures,
    nowMs: nowMs + 15_000,
    fetchWorkflowStatus: async () => {
      statusCalls += 1;
      return { status: null, conclusion: null, htmlUrl: null };
    },
  });

  assert.equal(statusCalls, 1);
  assert.equal(secondSync.jobs[0].manifest.status, 'error');
  assert.equal(secondSync.jobs[0].manifest.errorMessage, CLOUD_WORKFLOW_FAILED_MESSAGE);
  assert.equal(secondSync.jobs[0].workflowRunUrl, failedRunUrl);
});

test('stuck cloud analyze job with cancelled workflow transitions to error, while non-stuck jobs are ignored', async () => {
  const dispatchedAt = Date.parse('2026-11-22T10:00:00.000Z');
  const nowMs = dispatchedAt + STUCK_CLOUD_JOB_THRESHOLD_MS + 30_000;
  const stuckAnalyzeId = '2ZyXwVuTsRqPoNmLkJi';
  const freshRenderId = '3FreshJobId12345678';
  const progressingRenderId = '4ProgressJobId12345';
  const pcRenderId = '5PcOnlyJobId1234567';

  const checkedIds: string[] = [];

  const result = await inspectStuckCloudJobs({
    jobs: [
      makeRenderJob({
        jobId: 'fresh',
        jobFileId: freshRenderId,
        status: 'pending',
        progress: 0,
        createdAt: new Date(nowMs - 60_000).toISOString(), // only 1 min old
      }),
      makeRenderJob({
        jobId: 'progressing',
        jobFileId: progressingRenderId,
        status: 'processing',
        progress: 35, // progress > 5
        createdAt: '2026-11-22T10:00:00.000Z',
      }),
      makeRenderJob({
        jobId: 'pc_job',
        jobFileId: pcRenderId,
        target: 'pc',
        status: 'pending',
        progress: 0,
        createdAt: '2026-11-22T10:00:00.000Z',
      }),
    ],
    analyzeJobs: [
      makeAnalyzeJob({
        jobId: 'analyze_cancelled',
        jobFileId: stuckAnalyzeId,
        status: 'processing',
        progress: 5, // <= 5
        createdAt: '2026-11-22T10:00:00.000Z',
      }),
    ],
    cloudRenderConfigured: true,
    dispatchedAtByJobFileId: {
      [stuckAnalyzeId]: dispatchedAt,
      [freshRenderId]: nowMs - 60_000,
      [progressingRenderId]: dispatchedAt,
      [pcRenderId]: dispatchedAt,
    },
    existingFailures: {} as Record<string, CloudWorkflowFailureRecord>,
    nowMs,
    fetchWorkflowStatus: async (id) => {
      checkedIds.push(id);
      return {
        status: 'completed',
        conclusion: 'cancelled',
        htmlUrl: 'https://github.com/60F10/AutoCut-Drive-AI/actions/runs/555666777',
      };
    },
  });

  assert.deepEqual(checkedIds, [stuckAnalyzeId]);
  assert.equal(result.analyzeJobs[0].manifest.status, 'error');
  assert.equal(result.analyzeJobs[0].manifest.errorMessage, CLOUD_WORKFLOW_FAILED_MESSAGE);
  assert.equal(
    result.analyzeJobs[0].workflowRunUrl,
    'https://github.com/60F10/AutoCut-Drive-AI/actions/runs/555666777'
  );
  // Non-stuck jobs remained untouched
  assert.equal(result.jobs[0].manifest.status, 'pending');
  assert.equal(result.jobs[1].manifest.status, 'processing');
  assert.equal(result.jobs[2].manifest.status, 'pending');
});

test('findMatchingWorkflowRun matches display_title by jobFileId and enforces safe ID/URL validation', () => {
  assert.equal(isValidJobFileId('1AbCdEfGhIjKlMn'), true);
  assert.equal(isValidJobFileId('short_123'), false);
  assert.equal(isValidJobFileId('bad/id?inject=1'), false);

  assert.equal(isSafeGitHubRunUrl('https://github.com/org/repo/actions/runs/42'), true);
  assert.equal(isSafeGitHubRunUrl('javascript:alert(1)'), false);
  assert.equal(isSafeGitHubRunUrl('https://evil.example.com/runs/42'), false);

  const matched = findMatchingWorkflowRun(
    [
      {
        display_title: 'cloud-render 9OtherJobFileId1234',
        status: 'completed',
        conclusion: 'success',
        html_url: 'https://github.com/60F10/AutoCut-Drive-AI/actions/runs/100',
      },
      {
        display_title: 'cloud-render 1TargetJobFileId999',
        status: 'completed',
        conclusion: 'failure',
        html_url: 'https://github.com/60F10/AutoCut-Drive-AI/actions/runs/200',
      },
    ],
    '1TargetJobFileId999'
  );

  assert.deepEqual(matched, {
    status: 'completed',
    conclusion: 'failure',
    htmlUrl: 'https://github.com/60F10/AutoCut-Drive-AI/actions/runs/200',
  });

  const missing = findMatchingWorkflowRun(
    [
      {
        display_title: 'cloud-render 9OtherJobFileId1234',
        status: 'completed',
        conclusion: 'success',
        html_url: 'https://github.com/60F10/AutoCut-Drive-AI/actions/runs/100',
      },
    ],
    '1NotPresentJobFileId'
  );
  assert.deepEqual(missing, { status: null, conclusion: null, htmlUrl: null });
});

test('PC heartbeat detection (< 3 min), processEngine routing (auto/pc/cloud), and PC-to-cloud manual fallback', () => {
  const nowMs = Date.parse('2026-11-22T15:00:00.000Z');
  assert.equal(PC_HEARTBEAT_ONLINE_THRESHOLD_MS, 180_000);
  assert.equal(PC_JOB_FALLBACK_THRESHOLD_MS, 180_000);

  // Online when lastSeen is 90 s ago
  assert.equal(
    isPcWorkerOnline(
      {
        lastSeen: new Date(nowMs - 90_000).toISOString(),
        version: '2.0',
        encoder: 'h264_nvenc',
        whisperDevice: 'cuda',
        whisperModel: 'medium',
        busy: false,
      },
      nowMs
    ),
    true
  );

  // Offline when lastSeen is >= 3 min ago or missing
  assert.equal(
    isPcWorkerOnline(
      {
        lastSeen: new Date(nowMs - 180_001).toISOString(),
        version: '2.0',
        encoder: 'h264_nvenc',
        whisperDevice: 'cuda',
        whisperModel: 'medium',
        busy: false,
      },
      nowMs
    ),
    false
  );
  assert.equal(isPcWorkerOnline(null, nowMs), false);

  // Auto mode routes to PC when online, cloud when offline; explicit modes override
  assert.equal(resolveProcessTarget({ processEngine: 'auto', pcOnline: true }), 'pc');
  assert.equal(resolveProcessTarget({ processEngine: 'auto', pcOnline: false }), 'cloud');
  assert.equal(resolveProcessTarget({ processEngine: 'pc', pcOnline: false }), 'pc');
  assert.equal(resolveProcessTarget({ processEngine: 'cloud', pcOnline: true }), 'cloud');

  // Manual fallback button visibility for pending PC jobs:
  // Shown ONLY when cloud render is configured, PC is offline, job is pending for PC, and waited > 3 min
  assert.equal(
    canFallbackPcJobToCloud({
      target: 'pc',
      status: 'pending',
      createdAt: new Date(nowMs - 185_000).toISOString(),
      pcOnline: false,
      cloudRenderConfigured: true,
      nowMs,
    }),
    true
  );
  // Hidden if waited <= 3 min
  assert.equal(
    canFallbackPcJobToCloud({
      target: 'pc',
      status: 'pending',
      createdAt: new Date(nowMs - 30_000).toISOString(),
      pcOnline: false,
      cloudRenderConfigured: true,
      nowMs,
    }),
    false
  );
  // Hidden if PC is online even after > 3 min
  assert.equal(
    canFallbackPcJobToCloud({
      target: 'pc',
      status: 'pending',
      createdAt: new Date(nowMs - 185_000).toISOString(),
      pcOnline: true,
      cloudRenderConfigured: true,
      nowMs,
    }),
    false
  );
  // Hidden if cloud render is not configured
  assert.equal(
    canFallbackPcJobToCloud({
      target: 'pc',
      status: 'pending',
      createdAt: new Date(nowMs - 300_000).toISOString(),
      pcOnline: false,
      cloudRenderConfigured: false,
      nowMs,
    }),
    false
  );
  // Never shown for already-processing or cloud jobs
  assert.equal(
    canFallbackPcJobToCloud({
      target: 'pc',
      status: 'processing',
      createdAt: new Date(nowMs - 300_000).toISOString(),
      pcOnline: false,
      cloudRenderConfigured: true,
      nowMs,
    }),
    false
  );
  assert.equal(
    canFallbackPcJobToCloud({
      target: 'cloud',
      status: 'pending',
      createdAt: new Date(nowMs - 300_000).toISOString(),
      pcOnline: false,
      cloudRenderConfigured: true,
      nowMs,
    }),
    false
  );
});

test('withDriveAuthRetry silently refreshes token once on 401 and retries once without looping', async () => {
  // Case A: 401 -> silent refresh succeeds -> retry succeeds with fresh token
  let opCalls = 0;
  let refreshCalls = 0;
  const seenTokens: string[] = [];

  const refreshed = await withDriveAuthRetry(
    'expired-token',
    async (token) => {
      opCalls += 1;
      seenTokens.push(token);
      if (token === 'expired-token') {
        throw new DriveAuthExpiredError('Buscar subcarpeta _AutoCut_Jobs: sesión expirada');
      }
      return { ok: true };
    },
    async () => {
      refreshCalls += 1;
      return 'fresh-token';
    }
  );

  assert.equal(opCalls, 2);
  assert.equal(refreshCalls, 1);
  assert.deepEqual(seenTokens, ['expired-token', 'fresh-token']);
  assert.equal(refreshed.tokenRefreshed, true);
  assert.equal(refreshed.token, 'fresh-token');
  assert.deepEqual(refreshed.result, { ok: true });

  // Case B: 401 -> silent refresh fails (returns null) -> throws DriveAuthExpiredError without retry
  let failOpCalls = 0;
  let failRefreshCalls = 0;
  await assert.rejects(
    () =>
      withDriveAuthRetry(
        'expired-token',
        async () => {
          failOpCalls += 1;
          throw new DriveAuthExpiredError('Buscar subcarpeta _AutoCut_Jobs: sesión expirada');
        },
        async () => {
          failRefreshCalls += 1;
          return null;
        }
      ),
    DriveAuthExpiredError
  );
  assert.equal(failOpCalls, 1);
  assert.equal(failRefreshCalls, 1);

  // Case C: 401 -> refresh returns a token that also 401s -> throws after exactly 1 retry (2 total calls)
  let double401Calls = 0;
  let double401Refresh = 0;
  await assert.rejects(
    () =>
      withDriveAuthRetry(
        'expired-1',
        async () => {
          double401Calls += 1;
          throw new DriveAuthExpiredError('Sesión caducada');
        },
        async () => {
          double401Refresh += 1;
          return 'expired-2';
        }
      ),
    DriveAuthExpiredError
  );
  assert.equal(double401Calls, 2);
  assert.equal(double401Refresh, 1);

  // Case D: non-401 error does NOT invoke silent refresh
  let nonAuthRefresh = 0;
  await assert.rejects(
    () =>
      withDriveAuthRetry(
        'valid-token',
        async () => {
          throw new Error('Network down');
        },
        async () => {
          nonAuthRefresh += 1;
          return 'unused-token';
        }
      ),
    /Network down/
  );
  assert.equal(nonAuthRefresh, 0);
});

test('RemoteJobsPoller pauses when session expires and resumes at BASE_REMOTE_POLL_INTERVAL_MS after reconnect', () => {
  let nextTimerId = 1;
  const createdIntervals: Array<{ id: number; ms: number; fn: () => void }> = [];
  const clearedIds: number[] = [];

  const poller = new RemoteJobsPoller({
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      createdIntervals.push({ id, ms, fn });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (id) => {
      clearedIds.push(id as unknown as number);
    },
    isDocumentVisible: () => true,
  });

  const activeJobs = [makeRenderJob({ target: 'pc', status: 'processing', progress: 72 })];

  // Backed-off polling at 60 s
  poller.update({
    shouldPoll: hasActiveRemoteJobs(activeJobs, []),
    intervalMs: 60_000,
    onTick: () => {},
  });
  assert.equal(createdIntervals.length, 1);
  assert.equal(createdIntervals[0].ms, 60_000);
  assert.equal(poller.isActive, true);

  // Session expires -> polling paused (shouldPoll becomes false)
  poller.update({
    shouldPoll: false,
    intervalMs: 60_000,
    onTick: () => {},
  });
  assert.deepEqual(clearedIds, [1]);
  assert.equal(poller.isActive, false);

  // User clicks "Reconectar" -> polling immediately resumes at BASE_REMOTE_POLL_INTERVAL_MS (15 s)
  poller.update({
    shouldPoll: hasActiveRemoteJobs(activeJobs, []),
    intervalMs: BASE_REMOTE_POLL_INTERVAL_MS,
    onTick: () => {},
  });
  assert.equal(createdIntervals.length, 2);
  assert.equal(createdIntervals[1].ms, BASE_REMOTE_POLL_INTERVAL_MS);
  assert.equal(poller.isActive, true);

  poller.dispose();
});

test('findActiveRenderJobForItem blocks duplicate renders for pending/processing queueItemId and ignores completed/error', () => {
  const jobs: PcJobSyncEntry[] = [
    makeRenderJob({
      jobId: 'job_completed_1',
      queueItemId: 'item-done',
      target: 'pc',
      status: 'completed',
      progress: 100,
    }),
    makeRenderJob({
      jobId: 'job_error_1',
      queueItemId: 'item-err',
      target: 'pc',
      status: 'error',
      progress: 40,
    }),
    makeRenderJob({
      jobId: 'job_pending_pc',
      queueItemId: 'item-active-1',
      target: 'pc',
      status: 'pending',
      progress: 0,
    }),
    makeRenderJob({
      jobId: 'job_processing_pc',
      queueItemId: 'item-active-2',
      target: 'pc',
      status: 'processing',
      progress: 72,
      stage: 'segment',
    }),
  ];

  assert.equal(findActiveRenderJobForItem(jobs, 'item-done'), null);
  assert.equal(findActiveRenderJobForItem(jobs, 'item-err'), null);
  assert.equal(findActiveRenderJobForItem(jobs, 'item-other'), null);

  const pendingMatch = findActiveRenderJobForItem(jobs, 'item-active-1');
  assert.equal(pendingMatch?.manifest.jobId, 'job_pending_pc');

  const processingMatch = findActiveRenderJobForItem(jobs, 'item-active-2');
  assert.equal(processingMatch?.manifest.jobId, 'job_processing_pc');
  assert.equal(processingMatch?.manifest.progress, 72);
  assert.equal(processingMatch?.manifest.stage, 'segment');

  // Fallback by jobId works when queueItemId is absent on legacy manifest
  const legacyJob = makeRenderJob({
    jobId: 'legacy_job_99',
    target: 'pc',
    status: 'processing',
    progress: 50,
  });
  assert.equal(
    findActiveRenderJobForItem([legacyJob], 'item-xyz', 'legacy_job_99')?.manifest.jobId,
    'legacy_job_99'
  );
});

test('formatPcJobStatusLabel renders stage and progress accurately while preserving legacy output', () => {
  assert.equal(formatPcJobStatusLabel('pending', 0, 'pc'), 'En cola PC');
  assert.equal(formatPcJobStatusLabel('pending', 0, 'cloud'), 'En cola nube');
  assert.equal(formatPcJobStatusLabel('processing', 72, 'pc'), 'Renderizando en PC (72%)');
  assert.equal(
    formatPcJobStatusLabel('processing', 72, 'pc', 'segment'),
    'Procesando cortes en PC (72%)'
  );
  assert.equal(
    formatPcJobStatusLabel('processing', 80, 'pc', 'concat'),
    'Uniendo segmentos (80%)'
  );
  assert.equal(
    formatPcJobStatusLabel('processing', 84, 'pc', 'loudnorm_measure'),
    'Normalizando audio (84%)'
  );
  assert.equal(
    formatPcJobStatusLabel('processing', 86, 'pc', 'final_assembly'),
    'Montaje final (86%)'
  );
  assert.equal(
    formatPcJobStatusLabel('processing', 94, 'cloud', 'subida'),
    'Subiendo MP4 final (94%)'
  );
  assert.equal(
    formatPcJobStatusLabel('processing', 65, 'pc', 'Mezclando B-roll'),
    'Mezclando B-roll (65%)'
  );
  assert.equal(formatPcJobStatusLabel('completed', 100, 'pc'), 'Completado');
  assert.equal(formatPcJobStatusLabel('error', 40, 'pc'), 'Error');
});


