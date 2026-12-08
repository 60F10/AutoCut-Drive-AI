import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  AnalyzeJobStage,
  AnalyzeJobSyncEntry,
  GeminiEditPlan,
  PcJobSyncEntry,
  QueueItem,
} from '../types';
import { FLOW_STEPS, deriveActiveTask, stepIndex } from './activeTask';

const SAMPLE_ANALYSIS: GeminiEditPlan = {
  etiqueta: 'VLOG',
  titulo_interno: 'Historia de prueba',
  duracion_objetivo_seg: 30,
  cortes: [
    {
      id: 'cut-1',
      clip_index: 0,
      start_sec: 1,
      end_sec: 6,
      motivo: 'Gancho',
      enabled: true,
    },
  ],
};

function makeItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: 'item-1',
    source: 'drive',
    originalName: 'clip_prueba.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 50_000_000,
    stage: 'pending',
    progress: 0,
    lastUpdated: 1_700_000_000_000,
    ...overrides,
  };
}

function makeAnalyzeJob(
  overrides: Partial<AnalyzeJobSyncEntry['manifest']> = {},
  entryOverrides: Partial<Omit<AnalyzeJobSyncEntry, 'manifest'>> = {}
): AnalyzeJobSyncEntry {
  return {
    jobFileId: 'drv-analyze-1',
    jobFileName: 'analyze_job_1.json',
    ...entryOverrides,
    manifest: {
      jobId: 'an-1',
      kind: 'analyze',
      target: 'cloud',
      createdAt: '2026-12-08T10:00:00.000Z',
      status: 'processing',
      progress: 40,
      sourceFiles: [{ name: 'clip_prueba.mp4', driveFileId: 'drv-src-1' }],
      options: {
        model: 'gemini-3.8-flash',
        stylePreset: 'funny_jumpcut',
        targetDurationSec: 42,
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
  return {
    jobFileId: 'drv-render-1',
    jobFileName: 'render_job_1.json',
    ...entryOverrides,
    manifest: {
      jobId: 'rn-1',
      kind: 'render',
      target: 'pc',
      createdAt: '2026-12-08T11:00:00.000Z',
      status: 'processing',
      progress: 55,
      outputFileName: 'clip_prueba_EDITADO_VLOG.mp4',
      sourceFiles: [{ name: 'clip_prueba.mp4', driveFileId: 'drv-src-1' }],
      cuts: [{ clipIndex: 0, start: 1, end: 6 }],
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

test('FLOW_STEPS and stepIndex expose ordered flow metadata', () => {
  assert.deepEqual(FLOW_STEPS, [
    { id: 'carpeta', label: 'Carpeta' },
    { id: 'analizar', label: 'Analizar' },
    { id: 'renderizar', label: 'Renderizar' },
    { id: 'acabado', label: 'Acabado' },
  ]);
  assert.equal(stepIndex('carpeta'), 0);
  assert.equal(stepIndex('analizar'), 1);
  assert.equal(stepIndex('renderizar'), 2);
  assert.equal(stepIndex('acabado'), 3);
});

test('Rule 1: null item returns carpeta idle prompt', () => {
  const result = deriveActiveTask({
    item: null,
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.deepEqual(result, {
    step: 'carpeta',
    status: 'idle',
    task: 'Elige una carpeta o un vídeo',
    subtask: null,
    percent: null,
    engine: null,
    errorMessage: null,
    updatedAt: null,
  });
});

test('Rule 2: uploading raw clips routes to analizar or renderizar depending on analysis/stage', () => {
  const uploadingForAnalyze = deriveActiveTask({
    item: makeItem({ stage: 'pending', analyzeJobTarget: 'cloud' }),
    uploadProgress: { clipIndex: 2, totalClips: 5, percent: 42, message: 'Subiendo...' },
    isUploadingThisItem: true,
    isLocalRenderingThisItem: false,
  });

  assert.equal(uploadingForAnalyze.step, 'analizar');
  assert.equal(uploadingForAnalyze.status, 'running');
  assert.equal(uploadingForAnalyze.task, 'Subiendo brutos a Drive');
  assert.equal(uploadingForAnalyze.subtask, 'Clip 2/5');
  assert.equal(uploadingForAnalyze.percent, 42);
  assert.equal(uploadingForAnalyze.engine, 'cloud');

  const uploadingForRedoStory = deriveActiveTask({
    item: makeItem({ stage: 'analyzing', analysis: SAMPLE_ANALYSIS }),
    uploadProgress: { clipIndex: 1, totalClips: 3, percent: 15, message: 'Subiendo...' },
    isUploadingThisItem: true,
    isLocalRenderingThisItem: false,
  });
  assert.equal(uploadingForRedoStory.step, 'analizar');

  const uploadingForRender = deriveActiveTask({
    item: makeItem({ stage: 'review', analysis: SAMPLE_ANALYSIS, pcJobTarget: 'pc' }),
    uploadProgress: { clipIndex: 3, totalClips: 4, percent: 78, message: 'Subiendo...' },
    isUploadingThisItem: true,
    isLocalRenderingThisItem: false,
  });
  assert.equal(uploadingForRender.step, 'renderizar');
  assert.equal(uploadingForRender.status, 'running');
  assert.equal(uploadingForRender.task, 'Subiendo brutos a Drive');
  assert.equal(uploadingForRender.subtask, 'Clip 3/4');
  assert.equal(uploadingForRender.percent, 78);
  assert.equal(uploadingForRender.engine, 'pc');
});

test('Rule 3: analyzing maps every AnalyzeJobStage, pending waiting status, PC vs cloud target, and Rehacer historia', () => {
  const expectedStageMap: Record<AnalyzeJobStage, string> = {
    descarga: 'Descargando brutos de Drive',
    transcripcion: 'Transcribiendo audio (Whisper)',
    vision: 'Revisando imágenes con Gemini',
    guion: 'Escribiendo la historia',
    revision: 'Revisando el guion',
  };

  for (const [stage, expectedSubtask] of Object.entries(expectedStageMap) as Array<
    [AnalyzeJobStage, string]
  >) {
    const res = deriveActiveTask({
      item: makeItem({ stage: 'analyzing', progress: 10 }),
      analyzeJob: makeAnalyzeJob({
        status: 'processing',
        target: 'cloud',
        stage,
        progress: 64,
        updatedAt: '2026-12-08T10:15:00.000Z',
      }),
      isUploadingThisItem: false,
      isLocalRenderingThisItem: false,
    });

    assert.equal(res.step, 'analizar');
    assert.equal(res.status, 'running');
    assert.equal(res.task, 'Analizando en la nube');
    assert.equal(res.subtask, expectedSubtask);
    assert.equal(res.percent, 64);
    assert.equal(res.engine, 'cloud');
    assert.equal(res.updatedAt, Date.parse('2026-12-08T10:15:00.000Z'));
  }

  // Pending analyze job -> status 'waiting' and waiting subtask, PC target
  const pendingPc = deriveActiveTask({
    item: makeItem({ stage: 'pending', analyzeJobProgress: 0 }),
    analyzeJob: makeAnalyzeJob({
      status: 'pending',
      target: 'pc',
      progress: 0,
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(pendingPc.step, 'analizar');
  assert.equal(pendingPc.status, 'waiting');
  assert.equal(pendingPc.task, 'Analizando en el PC');
  assert.equal(pendingPc.subtask, 'Esperando a que el PC o la nube lo recoja');
  assert.equal(pendingPc.percent, 0);
  assert.equal(pendingPc.engine, 'pc');

  // Percent fallback: item.analyzeJobProgress then item.progress
  const fromItemProgress = deriveActiveTask({
    item: makeItem({
      stage: 'analyzing',
      analyzeJobTarget: 'pc',
      analyzeJobStage: 'transcripcion',
      analyzeJobProgress: 33,
      progress: 12,
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });
  assert.equal(fromItemProgress.percent, 33);
  assert.equal(fromItemProgress.task, 'Analizando en el PC');
  assert.equal(fromItemProgress.subtask, 'Transcribiendo audio (Whisper)');

  // "Rehacer historia": item with existing analysis and stage 'analyzing' MUST return step 'analizar' with status 'running'
  const redoStory = deriveActiveTask({
    item: makeItem({
      stage: 'analyzing',
      analysis: SAMPLE_ANALYSIS,
      editedUrl: 'blob:previous-output',
      progress: 18,
    }),
    analyzeJob: makeAnalyzeJob({
      status: 'analyzed',
      progress: 100,
      stage: 'revision',
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });
  assert.equal(redoStory.step, 'analizar');
  assert.equal(redoStory.status, 'running');
  assert.equal(redoStory.percent, 18);
});

test('Rule 4: local rendering takes precedence over remote render and reports engine local', () => {
  const result = deriveActiveTask({
    item: makeItem({ stage: 'rendering', analysis: SAMPLE_ANALYSIS }),
    localRenderProgress: { percent: 71, message: 'Codificando corte 3/5' },
    isUploadingThisItem: false,
    isLocalRenderingThisItem: true,
  });

  assert.equal(result.step, 'renderizar');
  assert.equal(result.status, 'running');
  assert.equal(result.engine, 'local');
  assert.equal(result.task, 'Renderizando en este dispositivo');
  assert.equal(result.subtask, 'Codificando corte 3/5');
  assert.equal(result.percent, 71);
  assert.equal(result.errorMessage, null);
});

test('Rule 5: remote render job (PC and cloud) strips trailing percentage from formatPcJobStatusLabel', () => {
  const cloudProcessing = deriveActiveTask({
    item: makeItem({ stage: 'rendering', analysis: SAMPLE_ANALYSIS }),
    renderJob: makeRenderJob({
      status: 'processing',
      target: 'cloud',
      stage: 'segment',
      progress: 48,
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(cloudProcessing.step, 'renderizar');
  assert.equal(cloudProcessing.status, 'running');
  assert.equal(cloudProcessing.engine, 'cloud');
  assert.equal(cloudProcessing.task, 'Renderizando en la nube');
  assert.equal(cloudProcessing.subtask, 'Procesando cortes en la nube');
  assert.equal(cloudProcessing.percent, 48);

  const pcProcessing = deriveActiveTask({
    item: makeItem({ stage: 'rendering', analysis: SAMPLE_ANALYSIS }),
    renderJob: makeRenderJob({
      status: 'processing',
      target: 'pc',
      stage: 'loudnorm',
      progress: 82,
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(pcProcessing.step, 'renderizar');
  assert.equal(pcProcessing.status, 'running');
  assert.equal(pcProcessing.engine, 'pc');
  assert.equal(pcProcessing.task, 'Renderizando en el PC');
  assert.equal(pcProcessing.subtask, 'Normalizando audio');
  assert.equal(pcProcessing.percent, 82);

  // Fallback to item.pcJobStatus when renderJob is not passed
  const pendingFromItem = deriveActiveTask({
    item: makeItem({
      stage: 'review',
      analysis: SAMPLE_ANALYSIS,
      pcJobStatus: 'pending',
      pcJobTarget: 'pc',
      pcJobProgress: 0,
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(pendingFromItem.step, 'renderizar');
  assert.equal(pendingFromItem.status, 'waiting');
  assert.equal(pendingFromItem.engine, 'pc');
  assert.equal(pendingFromItem.task, 'Renderizando en el PC');
  assert.equal(pendingFromItem.subtask, 'En cola PC');
  assert.equal(pendingFromItem.percent, 0);
});

test('Rule 6: error state identifies failing step and extracts existing errorMessage', () => {
  const analyzeError = deriveActiveTask({
    item: makeItem({ stage: 'error', analysis: SAMPLE_ANALYSIS }),
    analyzeJob: makeAnalyzeJob({
      status: 'error',
      target: 'cloud',
      errorMessage: 'Whisper timeout en la nube',
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(analyzeError.step, 'analizar');
  assert.equal(analyzeError.status, 'error');
  assert.equal(analyzeError.engine, 'cloud');
  assert.equal(analyzeError.errorMessage, 'Whisper timeout en la nube');

  const renderError = deriveActiveTask({
    item: makeItem({ stage: 'review', analysis: SAMPLE_ANALYSIS }),
    renderJob: makeRenderJob({
      status: 'error',
      target: 'pc',
      errorMessage: 'FFmpeg sin espacio en disco',
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(renderError.step, 'renderizar');
  assert.equal(renderError.status, 'error');
  assert.equal(renderError.engine, 'pc');
  assert.equal(renderError.errorMessage, 'FFmpeg sin espacio en disco');

  const itemOnlyAnalyzeError = deriveActiveTask({
    item: makeItem({ stage: 'error', errorMessage: 'Error descargando de Drive' }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(itemOnlyAnalyzeError.step, 'analizar');
  assert.equal(itemOnlyAnalyzeError.status, 'error');
  assert.equal(itemOnlyAnalyzeError.errorMessage, 'Error descargando de Drive');

  const itemOnlyRenderError = deriveActiveTask({
    item: makeItem({
      stage: 'error',
      analysis: SAMPLE_ANALYSIS,
      pcJobError: 'Fallo al subir MP4 final',
    }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(itemOnlyRenderError.step, 'renderizar');
  assert.equal(itemOnlyRenderError.status, 'error');
  assert.equal(itemOnlyRenderError.errorMessage, 'Fallo al subir MP4 final');
});

test('Rule 7: completed video via stage, renderJob, editedUrl, or pcOutputDriveId returns acabado done', () => {
  const byStage = deriveActiveTask({
    item: makeItem({ stage: 'completed', analysis: SAMPLE_ANALYSIS, completedAt: 1_700_000_500_000 }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });
  assert.equal(byStage.step, 'acabado');
  assert.equal(byStage.status, 'done');
  assert.equal(byStage.task, 'Vídeo listo');
  assert.equal(byStage.updatedAt, 1_700_000_500_000);

  const byRenderJob = deriveActiveTask({
    item: makeItem({ stage: 'review', analysis: SAMPLE_ANALYSIS }),
    renderJob: makeRenderJob({ status: 'completed', progress: 100, target: 'cloud' }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });
  assert.equal(byRenderJob.step, 'acabado');
  assert.equal(byRenderJob.status, 'done');
  assert.equal(byRenderJob.task, 'Vídeo listo');
  assert.equal(byRenderJob.engine, 'cloud');

  const byEditedUrl = deriveActiveTask({
    item: makeItem({ stage: 'review', analysis: SAMPLE_ANALYSIS, editedUrl: 'blob:video-final' }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });
  assert.equal(byEditedUrl.step, 'acabado');
  assert.equal(byEditedUrl.status, 'done');
  assert.equal(byEditedUrl.engine, 'local');

  const byPcOutputDriveId = deriveActiveTask({
    item: makeItem({ stage: 'review', analysis: SAMPLE_ANALYSIS, pcOutputDriveId: 'drv-out-123' }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });
  assert.equal(byPcOutputDriveId.step, 'acabado');
  assert.equal(byPcOutputDriveId.status, 'done');
});

test('Rule 8: item with analysis ready returns renderizar idle', () => {
  const result = deriveActiveTask({
    item: makeItem({ stage: 'review', analysis: SAMPLE_ANALYSIS }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(result.step, 'renderizar');
  assert.equal(result.status, 'idle');
  assert.equal(result.task, 'Revisa los cortes y renderiza');
  assert.equal(result.subtask, null);
  assert.equal(result.percent, null);
  assert.equal(result.engine, null);
  assert.equal(result.errorMessage, null);
});

test('Rule 9: default pending item without analysis returns analizar idle', () => {
  const result = deriveActiveTask({
    item: makeItem({ stage: 'pending' }),
    isUploadingThisItem: false,
    isLocalRenderingThisItem: false,
  });

  assert.equal(result.step, 'analizar');
  assert.equal(result.status, 'idle');
  assert.equal(result.task, 'Listo para analizar');
  assert.equal(result.subtask, null);
  assert.equal(result.percent, null);
  assert.equal(result.engine, null);
  assert.equal(result.errorMessage, null);
});
