import test from 'node:test';
import assert from 'node:assert/strict';
import type { AnalyzeJobSyncEntry, CloudEditPlan } from '../types';
import {
  buildQueueItemFromAnalyzeJob,
  isAnalyzeJobHidden,
  removeAnalyzeJobFromHiddenEntries,
} from './hydrateFromRemote';

function makePlan(overrides: Partial<CloudEditPlan> = {}): CloudEditPlan {
  return {
    titulo: 'Viaje a Asturias',
    etiqueta: 'ViajeAsturias',
    gancho: 'Mira este mirador escondido',
    historia: 'Resumen ágil del día de montaña.',
    ordenClips: [0],
    duracionTotalSec: 18,
    guionResultante: 'Mira este mirador escondido y cómo llegamos.',
    revision: { coherente: true, notas: [] },
    cortes: [
      {
        id: 'cut-1',
        clip_index: 0,
        start_sec: 1.5,
        end_sec: 9.5,
        funcion: 'gancho',
        motivo: 'Apertura con fuerza',
        texto: 'Mira este mirador escondido',
        words: [
          { start: 1.5, end: 2.0, text: 'Mira' },
          { start: 2.0, end: 2.5, text: 'este' },
        ],
        puntuacion_interes: 9,
      },
    ],
    ...overrides,
  };
}

function makeAnalyzeEntry(overrides: {
  jobId?: string;
  jobFileId?: string;
  status?: 'pending' | 'processing' | 'analyzed' | 'error';
  target?: 'pc' | 'cloud';
  queueItemId?: string;
  projectName?: string;
  projectFolderId?: string;
  projectFolderName?: string;
  isMultiClip?: boolean;
  plan?: CloudEditPlan;
  sourceFiles?: AnalyzeJobSyncEntry['manifest']['sourceFiles'];
  imageFiles?: AnalyzeJobSyncEntry['manifest']['imageFiles'];
} = {}): AnalyzeJobSyncEntry {
  const jobId = overrides.jobId ?? 'an_123';
  const status = overrides.status ?? 'analyzed';
  return {
    jobFileId: overrides.jobFileId ?? 'drive_job_file_1',
    jobFileName: `analyze_${jobId}.json`,
    manifest: {
      jobId,
      kind: 'analyze',
      target: overrides.target ?? 'cloud',
      createdAt: '2026-12-08T10:00:00.000Z',
      status,
      progress: status === 'analyzed' ? 100 : 40,
      stage: status === 'analyzed' ? 'revision' : 'guion',
      queueItemId: overrides.queueItemId,
      projectName: overrides.projectName,
      projectFolderId: overrides.projectFolderId,
      projectFolderName: overrides.projectFolderName,
      isMultiClip: overrides.isMultiClip,
      imageFiles: overrides.imageFiles,
      sourceFiles: overrides.sourceFiles ?? [
        {
          name: 'VID_001.mp4',
          driveFileId: 'drv_clip_1',
          modifiedTime: '2026-12-08T09:00:00.000Z',
        },
      ],
      options: {
        model: 'gemini-3.8-flash',
        whisperModel: 'small',
        stylePreset: 'agile_vlog',
        customInstruction: 'Ritmo dinámico',
        targetDurationSec: 45,
        durationMode: 'objetivo',
        coverageMode: 'principal',
        silenceTrimEnabled: true,
        subtitlesEnabled: true,
      },
      plan: 'plan' in overrides ? overrides.plan : status === 'analyzed' ? makePlan() : undefined,
    },
  };
}

test('buildQueueItemFromAnalyzeJob hydrates analyzed single-clip job into review stage with analysis', () => {
  const nowMs = 1_796_000_000_000;
  const entry = makeAnalyzeEntry({
    jobId: 'an_single_1',
    jobFileId: 'job_file_single_1',
    target: 'pc',
    queueItemId: 'drive-drv_clip_1',
  });

  const item = buildQueueItemFromAnalyzeJob(entry, nowMs);
  assert.ok(item);
  assert.equal(item.id, 'drive-drv_clip_1');
  assert.equal(item.source, 'drive');
  assert.equal(item.driveFileId, 'drv_clip_1');
  assert.equal(item.isMultiClip, false);
  assert.equal(item.sourceClips, undefined);
  assert.equal(item.originalName, 'VID_001.mp4');
  assert.equal(item.modifiedTime, '2026-12-08T09:00:00.000Z');
  assert.equal(item.stage, 'review');
  assert.equal(item.stageDetail, 'Historia lista · Revisa los cortes y renderiza');
  assert.equal(item.progress, 100);
  assert.equal(item.geminiFileCleaned, true);
  assert.equal(item.outputFileName, 'VID_001_EDITADO_VIAJEASTURIAS.mp4');
  assert.equal(item.analyzeJobId, 'an_single_1');
  assert.equal(item.analyzeJobFileId, 'job_file_single_1');
  assert.equal(item.analyzeJobTarget, 'pc');
  assert.equal(item.analyzeJobStatus, 'analyzed');
  assert.equal(item.analyzeJobStage, 'revision');
  assert.equal(item.analyzeJobProgress, 100);
  assert.equal(item.stylePreset, 'agile_vlog');
  assert.equal(item.customInstruction, 'Ritmo dinámico');
  assert.equal(item.analyzeDurationMode, 'objetivo');
  assert.equal(item.analyzeCoverageMode, 'principal');
  assert.equal(item.analyzeTargetDurationSec, 45);
  assert.equal(item.lastUpdated, nowMs);

  assert.ok(item.analysis);
  assert.equal(item.analysis.etiqueta, 'VIAJEASTURIAS');
  assert.equal(item.analysis.cortes.length, 1);
  assert.equal(item.analysis.cortes[0].start_sec, 1.5);
  assert.equal(item.analysis.cortes[0].end_sec, 9.5);
  assert.equal(item.analysis.cortes[0].enabled, true);

  // Fallback ID when queueItemId is absent
  const withoutQueueId = buildQueueItemFromAnalyzeJob(
    makeAnalyzeEntry({ jobId: 'an_no_qid', queueItemId: undefined }),
    nowMs
  );
  assert.equal(withoutQueueId?.id, 'cloud-analyzed-an_no_qid');
});

test('buildQueueItemFromAnalyzeJob returns null when status is processing or plan is missing', () => {
  const processingEntry = makeAnalyzeEntry({ status: 'processing', plan: undefined });
  assert.equal(buildQueueItemFromAnalyzeJob(processingEntry), null);

  const pendingEntry = makeAnalyzeEntry({ status: 'pending', plan: undefined });
  assert.equal(buildQueueItemFromAnalyzeJob(pendingEntry), null);

  const errorEntry = makeAnalyzeEntry({ status: 'error', plan: undefined });
  assert.equal(buildQueueItemFromAnalyzeJob(errorEntry), null);

  const analyzedWithoutPlan = makeAnalyzeEntry({ status: 'analyzed', plan: undefined });
  assert.equal(buildQueueItemFromAnalyzeJob(analyzedWithoutPlan), null);
});

test('buildQueueItemFromAnalyzeJob hydrates multi-clip analyze with sourceClips for every clip', () => {
  const nowMs = 1_796_000_123_456;
  const entry = makeAnalyzeEntry({
    jobId: 'an_multi_1',
    jobFileId: 'job_file_multi_1',
    queueItemId: 'project-folder_asturias',
    isMultiClip: true,
    projectName: 'Asturias',
    projectFolderId: 'folder_asturias',
    projectFolderName: 'Asturias 2026',
    sourceFiles: [
      {
        name: 'clip_1.mp4',
        driveFileId: 'drv_1',
        relativePath: 'Asturias 2026/clip_1.mp4',
        modifiedTime: '2026-12-08T08:00:00.000Z',
      },
      {
        name: 'clip_2.mp4',
        driveFileId: 'drv_2',
        relativePath: 'Asturias 2026/clip_2.mp4',
        modifiedTime: '2026-12-08T08:05:00.000Z',
      },
      {
        name: 'clip_3.mp4',
        driveFileId: 'drv_3',
        modifiedTime: '2026-12-08T08:10:00.000Z',
      },
    ],
    imageFiles: [
      {
        name: 'foto_1.jpg',
        driveFileId: 'img_1',
        mimeType: 'image/jpeg',
      },
    ],
  });

  const item = buildQueueItemFromAnalyzeJob(entry, nowMs);
  assert.ok(item);
  assert.equal(item.id, 'project-folder_asturias');
  assert.equal(item.isMultiClip, true);
  assert.equal(item.driveFileId, undefined);
  assert.equal(item.originalName, 'Asturias 2026');
  assert.equal(item.projectName, 'Asturias');
  assert.equal(item.projectFolderId, 'folder_asturias');
  assert.equal(item.projectFolderName, 'Asturias 2026');
  assert.equal(item.outputFileName, 'Asturias_COMBINADO_EDITADO_VIAJEASTURIAS.mp4');
  assert.equal(item.stage, 'review');
  assert.equal(item.imageFiles?.length, 1);

  assert.ok(item.sourceClips);
  assert.equal(item.sourceClips.length, 3);
  assert.deepEqual(
    item.sourceClips.map((c) => ({
      id: c.id,
      driveFileId: c.driveFileId,
      originalName: c.originalName,
      relativePath: c.relativePath,
      modifiedTime: c.modifiedTime,
    })),
    [
      {
        id: 'project-folder_asturias-clip-0',
        driveFileId: 'drv_1',
        originalName: 'clip_1.mp4',
        relativePath: 'Asturias 2026/clip_1.mp4',
        modifiedTime: '2026-12-08T08:00:00.000Z',
      },
      {
        id: 'project-folder_asturias-clip-1',
        driveFileId: 'drv_2',
        originalName: 'clip_2.mp4',
        relativePath: 'Asturias 2026/clip_2.mp4',
        modifiedTime: '2026-12-08T08:05:00.000Z',
      },
      {
        id: 'project-folder_asturias-clip-2',
        driveFileId: 'drv_3',
        originalName: 'clip_3.mp4',
        relativePath: undefined,
        modifiedTime: '2026-12-08T08:10:00.000Z',
      },
    ]
  );
});

test('isAnalyzeJobHidden and removeAnalyzeJobFromHiddenEntries match hidden Drive IDs and modifiedTime', () => {
  const singleEntry = makeAnalyzeEntry();
  const hiddenMatching = [
    { driveFileId: 'drv_clip_1', modifiedTime: '2026-12-08T09:00:00.000Z' },
    { driveFileId: 'drv_other', modifiedTime: '2026-12-01T00:00:00.000Z' },
  ];
  const hiddenDifferentMod = [
    { driveFileId: 'drv_clip_1', modifiedTime: '2026-12-01T00:00:00.000Z' },
  ];

  assert.equal(isAnalyzeJobHidden(singleEntry, hiddenMatching), true);
  assert.equal(isAnalyzeJobHidden(singleEntry, hiddenDifferentMod), false);
  assert.equal(isAnalyzeJobHidden(singleEntry, []), false);

  const cleaned = removeAnalyzeJobFromHiddenEntries(singleEntry, hiddenMatching);
  assert.deepEqual(cleaned, [
    { driveFileId: 'drv_other', modifiedTime: '2026-12-01T00:00:00.000Z' },
  ]);

  const folderEntry = makeAnalyzeEntry({
    isMultiClip: true,
    projectFolderId: 'folder_xyz',
    sourceFiles: [
      { name: 'a.mp4', driveFileId: 'drv_a', modifiedTime: '2026-12-08T08:00:00.000Z' },
      { name: 'b.mp4', driveFileId: 'drv_b', modifiedTime: '2026-12-08T08:05:00.000Z' },
    ],
  });
  const hiddenFolder = [
    { driveFileId: 'folder_xyz', modifiedTime: '2026-12-08T08:00:00.000Z' },
  ];
  assert.equal(isAnalyzeJobHidden(folderEntry, hiddenFolder), true);
  assert.deepEqual(removeAnalyzeJobFromHiddenEntries(folderEntry, hiddenFolder), []);
});
