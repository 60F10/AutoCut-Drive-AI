/**
 * AutoCut Drive AI — Cloud Multimodal Video Analysis Core (Node 20+, zero deps)
 *
 * Pipeline:
 * 1. Extract 16kHz mono WAV per clip -> run `worker/transcribe.py` (or reuse Drive cache)
 * 2. Split Whisper word-level transcript into addressable sentences `C{clip}-F{nnn}`
 * 3. Generate lightweight 640p 2fps + 48kbps mono proxy per clip & upload to Gemini Files API
 * 4. Phase A (per clip): Gemini watches video + audio proxy with numbered sentences
 * 5. Phase B (global): Gemini writes a cohesive vertical story script across all clips
 * 6. Deterministic conversion: phrase/recurso -> exact timestamps, silence sub-cuts (> 0.45 s),
 *    target duration trimming (±15 %)
 * 7. Phase C (review): Coherence audit; if `coherente: false`, re-runs Phase B once with feedback
 */

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { prepareProjectImages } from './image-core.mjs';
import {
  fileHasAudioStream,
  resolveFfprobeBin,
  runProcess,
  summarizeFfmpegError,
} from './render-core.mjs';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
const RETRY_DELAYS_MS = [2000, 5000, 15000];
const VALID_FUNCTIONS = new Set([
  'gancho',
  'contexto',
  'desarrollo',
  'climax',
  'remate',
  'cierre',
  'recurso',
]);

const SENTENCE_GAP_SEC = 0.7;
const PHRASE_PRE_MARGIN_SEC = 0.12;
const PHRASE_POST_MARGIN_SEC = 0.25;
const SILENCE_SPLIT_GAP_SEC = 0.45;
const SILENCE_SUBCUT_MARGIN_SEC = 0.08;
const MIN_SUBCUT_DURATION_SEC = 0.35;
const RECURSO_MIN_SEC = 1.0;
const RECURSO_MAX_SEC = 4.0;

export const PHOTO_CUT_MIN_SEC = 1.5;
export const PHOTO_CUT_MAX_SEC = 3.0;
export const PHOTO_OVERLAY_MIN_SEC = 1.5;
export const PHOTO_OVERLAY_MAX_SEC = 4.0;
export const PHASE_A_PHOTOS_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const VALID_PHOTO_QUALITIES = new Set(['ok', 'movida', 'oscura', 'desenfocada']);
const VALID_PHOTO_USAGES = new Set(['overlay', 'plano', 'ambos', 'descartar']);

function isPhotoCut(cut) {
  return Boolean(cut && Number.isInteger(cut.imageIndex) && cut.imageIndex >= 0);
}

export const OVERLAY_MIN_SEC = 1.5;
export const OVERLAY_MAX_SEC = 5.0;
export const OVERLAY_GANCHO_SAFE_START_SEC = 1.5;
export const OVERLAY_MAX_ANCHOR_COVERAGE_RATIO = 0.7;
export const OVERLAY_DENSITY_WINDOWS_SEC = {
  baja: 20,
  media: 10,
  alta: 6,
};

export function normalizeBrollDensity(raw, fallback = 'media') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase();
  if (cleaned === 'baja' || cleaned === 'media' || cleaned === 'alta') {
    return cleaned;
  }
  return fallback;
}

const PRESET_GUIDANCE = {
  funny_jumpcut:
    'Estilo GRACIOSO / JUMP-CUT: ritmo ágil, prioriza comentarios divertidos, reacciones, improvisos y remates cómicos; corta pausas y rodeos sin piedad.',
  agile_vlog:
    'Estilo VLOG ÁGIL: narrativa fluida y cercana con contexto claro de qué ocurre y adónde vamos, transiciones limpias y cierre redondo.',
  express_summary:
    'Estilo RESUMEN EXPRÉS: máximo valor informativo en poco tiempo, directo al grano, priorizando momentos clave y conclusiones claras.',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round3(n) {
  return Number((Number(n) || 0).toFixed(3));
}

export function sanitizeTag(rawTag) {
  const cleaned = String(rawTag || 'GENERAL')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)[0];
  return cleaned || 'GENERAL';
}

export function sanitizeModelName(model, fallback = 'gemini-3.8-flash') {
  const cleaned = String(model || '')
    .trim()
    .replace(/^models\//i, '');
  if (!cleaned || !/^[a-zA-Z0-9._-]{3,80}$/.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

export function normalizeWhisperDevice(raw, fallback = 'cpu') {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (cleaned === 'auto' || cleaned === 'cuda' || cleaned === 'cpu') {
    return cleaned;
  }
  return fallback;
}

export function normalizeDurationMode(raw, fallback = 'objetivo') {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (cleaned === 'libre' || cleaned === 'objetivo') {
    return cleaned;
  }
  return fallback;
}

export function normalizeCoverageMode(raw, fallback = 'principal') {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (cleaned === 'todo' || cleaned === 'principal') {
    return cleaned;
  }
  return fallback;
}

export function normalizeTranscriptionVocabulary(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .split(',')
    .map((term) => term.trim())
    .filter(Boolean)
    .join(', ');
}

export function computeSuggestedMaxSec(sentencesByClip) {
  let totalUsefulSpeechSec = 0;
  const lists =
    sentencesByClip instanceof Map
      ? Array.from(sentencesByClip.values())
      : Array.isArray(sentencesByClip)
      ? sentencesByClip
      : [];

  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const sentence of list) {
      const start = Number(sentence?.start);
      const end = Number(sentence?.end);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        totalUsefulSpeechSec += end - start;
      }
    }
  }

  return Math.round(Math.max(60, Math.min(300, totalUsefulSpeechSec * 0.35)));
}

export function buildTranscriptCacheFilename(driveFileId, modifiedTime = '', options = {}) {
  const safeId = String(driveFileId || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_');
  const safeMod = String(modifiedTime || 'nomod').replace(/[^A-Za-z0-9_-]/g, '_');
  const normalizedVocab = normalizeTranscriptionVocabulary(options?.vocab || '');
  if (!normalizedVocab) {
    return `transcript_${safeId}_${safeMod}.json`;
  }
  const normalizedModel = String(options?.whisperModel || 'small').trim().toLowerCase() || 'small';
  const hash8 = crypto
    .createHash('sha256')
    .update(`${normalizedModel}|${normalizedVocab}`)
    .digest('hex')
    .slice(0, 8);
  return `transcript_${safeId}_${safeMod}_${hash8}.json`;
}

/**
 * Atomic double-read job claim shared by `pc-worker.mjs` and `cloud-worker.mjs`:
 * 1. Re-read the manifest and verify `status === "pending"` (and optional `canClaim`).
 * 2. Write `status: "processing"`, `claimedBy: "pc" | "cloud"`, and `claimedAt` (ISO).
 * 3. Re-read the manifest and confirm `claimedBy` and `claimedAt` match before proceeding.
 */
export async function claimJobAtomically({
  readManifest,
  writeManifest,
  workerId,
  canClaim,
  extraPatch,
  nowIso,
}) {
  const latest = await readManifest();
  if (!latest || typeof latest !== 'object') {
    return { claimed: false, manifest: latest ?? null };
  }
  if (latest.status !== 'pending') {
    return { claimed: false, manifest: latest };
  }
  if (typeof canClaim === 'function' && !canClaim(latest)) {
    return { claimed: false, manifest: latest };
  }

  const claimedAt =
    typeof nowIso === 'function'
      ? nowIso()
      : typeof nowIso === 'string' && nowIso.trim()
      ? nowIso.trim()
      : new Date().toISOString();

  const candidate = {
    ...latest,
    ...(extraPatch && typeof extraPatch === 'object' ? extraPatch : {}),
    status: 'processing',
    claimedBy: workerId,
    claimedAt,
    errorMessage: undefined,
  };
  delete candidate.errorMessage;

  await writeManifest(candidate);

  const confirmed = await readManifest();
  const matched = Boolean(
    confirmed &&
      typeof confirmed === 'object' &&
      confirmed.status === 'processing' &&
      confirmed.claimedBy === workerId &&
      confirmed.claimedAt === claimedAt
  );

  return {
    claimed: matched,
    manifest: confirmed ?? null,
    claimedAt,
  };
}

/**
 * Splits a Whisper transcript JSON into sentence units with deterministic IDs `C{clip}-F{nnn}`.
 * Cuts a sentence after `.`, `?`, `!` or whenever the silence gap between consecutive words > 0.7 s.
 */
export function splitTranscriptIntoSentences(transcript, clipIndex) {
  const safeClipIdx = Math.max(0, Number(clipIndex) || 0);
  const clipNumber = safeClipIdx + 1;
  const segments = Array.isArray(transcript?.segments) ? transcript.segments : [];

  const allWords = [];
  for (const seg of segments) {
    const segWords = Array.isArray(seg?.words) ? seg.words : [];
    if (segWords.length > 0) {
      for (const w of segWords) {
        const text = String(w?.text || '').trim();
        const start = Number(w?.start);
        const end = Number(w?.end);
        if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
        allWords.push({
          start: round3(Math.max(0, start)),
          end: round3(Math.max(start, end)),
          text,
          prob: Number.isFinite(Number(w?.prob)) ? Number(w.prob) : 1,
        });
      }
    } else if (typeof seg?.text === 'string' && seg.text.trim()) {
      // Graceful fallback if a segment has no word timestamps
      const start = Number(seg.start);
      const end = Number(seg.end);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        allWords.push({
          start: round3(Math.max(0, start)),
          end: round3(Math.max(start, end)),
          text: seg.text.trim(),
          prob: 1,
        });
      }
    }
  }

  allWords.sort((a, b) => a.start - b.start || a.end - b.end);

  const sentences = [];
  let current = [];

  const flush = () => {
    if (current.length === 0) return;
    const seq = sentences.length + 1;
    sentences.push({
      id: `C${clipNumber}-F${String(seq).padStart(3, '0')}`,
      clipIndex: safeClipIdx,
      start: current[0].start,
      end: current[current.length - 1].end,
      text: current.map((w) => w.text).join(' '),
      words: current.map((w) => ({ start: w.start, end: w.end, text: w.text })),
    });
    current = [];
  };

  for (const word of allWords) {
    if (current.length > 0) {
      const prev = current[current.length - 1];
      if (word.start - prev.end > SENTENCE_GAP_SEC) {
        flush();
      }
    }

    current.push(word);

    // Close sentence after terminal punctuation (., ?, !) optionally followed by quotes/closing brackets
    if (/[.?!]["'»)\]]*$/.test(word.text)) {
      flush();
    }
  }

  flush();
  return sentences;
}

/**
 * Formats sentences for Gemini prompts: `C2-F014 [83.42–88.10] "texto"`.
 */
export function formatSentencesForPrompt(sentences) {
  if (!Array.isArray(sentences) || sentences.length === 0) {
    return '(Sin voz detectada en este clip)';
  }
  return sentences
    .map(
      (s) =>
        `${s.id} [${Number(s.start).toFixed(2)}–${Number(s.end).toFixed(2)}] "${s.text.replace(/"/g, "'")}"`
    )
    .join('\n');
}

/**
 * Computes chronological clip order from `creationTimeMs` metadata.
 * Falls back cleanly to user order when creation timestamps are missing.
 */
export function sortClipsChronologically(clipsMeta) {
  if (!Array.isArray(clipsMeta) || clipsMeta.length === 0) return [];
  const hasAnyTimestamp = clipsMeta.some((c) => Number.isFinite(c?.creationTimeMs));
  if (!hasAnyTimestamp) {
    return clipsMeta.map((c, idx) => (Number.isInteger(c?.originalIndex) ? c.originalIndex : idx));
  }

  return [...clipsMeta]
    .map((c, idx) => ({
      originalIndex: Number.isInteger(c?.originalIndex) ? c.originalIndex : idx,
      creationTimeMs: Number.isFinite(c?.creationTimeMs) ? c.creationTimeMs : null,
    }))
    .sort((a, b) => {
      if (a.creationTimeMs !== null && b.creationTimeMs !== null) {
        if (a.creationTimeMs !== b.creationTimeMs) return a.creationTimeMs - b.creationTimeMs;
        return a.originalIndex - b.originalIndex;
      }
      if (a.creationTimeMs !== null) return -1;
      if (b.creationTimeMs !== null) return 1;
      return a.originalIndex - b.originalIndex;
    })
    .map((c) => c.originalIndex);
}

/**
 * Probes clip duration and QuickTime/MP4 creation timestamp via ffprobe.
 */
export async function probeClipMediaInfo(ffprobeBin, clipPath) {
  try {
    const res = await runProcess(ffprobeBin, [
      '-v',
      'error',
      '-show_entries',
      'format=duration:format_tags=creation_time,com.apple.quicktime.creationdate:stream_tags=creation_time',
      '-of',
      'json',
      clipPath,
    ]);
    if (res.code !== 0) {
      return { durationSec: 0, creationTimeIso: null, creationTimeMs: null };
    }
    const parsed = JSON.parse(res.stdout || '{}');
    const durationSec = Math.max(0, Number(parsed?.format?.duration) || 0);
    const fmtTags = parsed?.format?.tags || {};
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const streamCreation = streams.find((s) => s?.tags?.creation_time)?.tags?.creation_time;

    const rawDate =
      fmtTags['com.apple.quicktime.creationdate'] ||
      fmtTags['COM.APPLE.QUICKTIME.CREATIONDATE'] ||
      fmtTags.creation_time ||
      streamCreation ||
      null;

    const parsedMs = rawDate ? Date.parse(String(rawDate)) : NaN;
    return {
      durationSec: round3(durationSec),
      creationTimeIso: Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null,
      creationTimeMs: Number.isFinite(parsedMs) ? parsedMs : null,
    };
  } catch {
    return { durationSec: 0, creationTimeIso: null, creationTimeMs: null };
  }
}

/**
 * Extracts 16 kHz mono PCM WAV from `0:a:0` for faster-whisper.
 */
export async function extractAudioWavForWhisper(ffmpegBin, inputPath, outputWavPath) {
  const res = await runProcess(ffmpegBin, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-map',
    '0:a:0',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
    outputWavPath,
  ]);
  if (res.code !== 0) {
    throw new Error(`No se pudo extraer audio WAV para Whisper: ${summarizeFfmpegError(res.stderr)}`);
  }
  return outputWavPath;
}

/**
 * Creates a lightweight 640p 2 fps + 48 kbps mono proxy MP4 for Gemini video+audio understanding.
 */
export async function createGeminiProxyVideo(ffmpegBin, inputPath, outputProxyPath, hasAudio = true) {
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-map',
    '0:v:0',
    ...(hasAudio ? ['-map', '0:a:0'] : []),
    '-vf',
    'scale=-2:640,fps=2',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '32',
    ...(hasAudio ? ['-c:a', 'aac', '-b:a', '48k', '-ac', '1'] : ['-an']),
    '-movflags',
    '+faststart',
    outputProxyPath,
  ];
  const res = await runProcess(ffmpegBin, args);
  if (res.code !== 0) {
    throw new Error(`No se pudo generar proxy para Gemini: ${summarizeFfmpegError(res.stderr)}`);
  }
  return outputProxyPath;
}

/**
 * Extrae `whisper-device: cuda/float16` (o `cpu/int8`) de stderr de transcribe.py.
 */
export function parseWhisperDeviceLine(stderr) {
  const match = /whisper-device:\s*(cuda|cpu)\/([a-z0-9_]+)/i.exec(String(stderr || ''));
  if (!match) return null;
  return { device: match[1].toLowerCase(), computeType: match[2].toLowerCase() };
}

/**
 * Quita de stderr las líneas informativas que no son errores (aviso de Hugging Face sobre
 * peticiones no autenticadas, línea whisper-device y marca fallback-cpu).
 */
export function stripBenignWhisperStderr(stderr) {
  return String(stderr || '')
    .split(/\r?\n/)
    .filter((line) => {
      const lower = line.toLowerCase();
      if (lower.includes('unauthenticated requests')) return false;
      if (lower.includes('hf_token') && lower.includes('hf hub')) return false;
      if (lower.startsWith('whisper-device:')) return false;
      if (lower.trim() === 'fallback-cpu') return false;
      return true;
    })
    .join('\n');
}

/**
 * Runs `worker/transcribe.py` via Python 3 and returns parsed transcript JSON.
 */
export async function runWhisperTranscription({
  pythonBin = process.env.AUTOCUT_PYTHON_BIN || 'python3',
  scriptPath,
  wavPath,
  outJsonPath,
  whisperModel = 'small',
  whisperDevice = normalizeWhisperDevice(process.env.WHISPER_DEVICE, 'cpu'),
  whisperComputeType = '',
  lang = 'es',
  vocab = '',
  onWhisperFallbackCpu,
  onWhisperDevice,
  env,
}) {
  const device = normalizeWhisperDevice(whisperDevice, 'cpu');
  const args = [
    scriptPath,
    '--in',
    wavPath,
    '--out',
    outJsonPath,
    '--model',
    whisperModel,
    '--lang',
    lang,
    '--device',
    device,
  ];
  if (whisperComputeType && String(whisperComputeType).trim()) {
    args.push('--compute-type', String(whisperComputeType).trim());
  }
  const normalizedVocab = normalizeTranscriptionVocabulary(vocab);
  if (normalizedVocab) {
    args.push('--vocab', normalizedVocab);
  }

  const res = await runProcess(pythonBin, args, env ? { env } : {});
  if (typeof res.stderr === 'string' && res.stderr.includes('fallback-cpu')) {
    if (typeof onWhisperFallbackCpu === 'function') {
      await onWhisperFallbackCpu();
    }
  }
  const reported = parseWhisperDeviceLine(res.stderr);
  if (reported && typeof onWhisperDevice === 'function') {
    await onWhisperDevice(reported.device, reported.computeType);
  }
  if (res.code !== 0) {
    throw new Error(
      `Fallo en Whisper (${whisperModel}): ${summarizeFfmpegError(stripBenignWhisperStderr(res.stderr))}`
    );
  }
  const raw = await fsp.readFile(outJsonPath, 'utf8');
  return JSON.parse(raw);
}

/**
 * HTTP fetch with exponential backoff (2 s, 5 s, 15 s) on 429 / 500 / 503 or transient network errors.
 */
export async function fetchWithRetry(url, init = {}, retryDelaysMs = RETRY_DELAYS_MS) {
  let lastError = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      const res = await fetch(url, init);
      if ((res.status === 429 || res.status === 500 || res.status === 503) && attempt < retryDelaysMs.length) {
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < retryDelaysMs.length) {
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
    }
  }
  throw lastError || new Error('Error de red al conectar con Gemini.');
}

function sanitizeGeminiErrorMessage(rawMessage) {
  if (typeof rawMessage !== 'string') return '';
  let cleaned = rawMessage
    // Remove full URLs containing a key= query param
    .replace(/https?:\/\/[^\s"'`<>()]*[?&]key=[^\s"'`<>()&]+[^\s"'`<>()]*/gi, '[URL omitida]')
    // Remove any remaining key=<value> fragments so "key=" never leaks
    .replace(/([?&]|\b)key\s*=\s*[^\s"'`<>()&,;]+/gi, '[clave omitida]')
    // Redact Google API key tokens (AIza...)
    .replace(/\bAIza[0-9A-Za-z_-]{15,}\b/g, '[clave omitida]')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length > 200) {
    cleaned = `${cleaned.slice(0, 197).trimEnd()}...`;
  }
  return cleaned;
}

/**
 * Formats an HTTP error from Gemini (Files API or generateContent) into a Spanish message
 * with a sanitized, <=200-char excerpt of `error.message` when available.
 */
export function describeGeminiHttpError(status, bodyText = '', options = {}) {
  const numericStatus = Number(status);
  const operation = options?.operation || 'generateContent';

  let baseDescription;
  if (numericStatus === 402) {
    baseDescription =
      'Saldo de prepago de Gemini agotado. Recarga en AI Studio → Billing o usa una clave de un proyecto sin facturación.';
  } else if (numericStatus === 403) {
    baseDescription =
      'La clave de Gemini no tiene permiso para esta operación (Files API o modelo).';
  } else if (numericStatus === 429) {
    baseDescription =
      'Límite de uso de Gemini alcanzado. Espera unos minutos o cambia a un modelo Flash.';
  } else if (numericStatus === 404 && operation !== 'files') {
    baseDescription =
      'El modelo configurado no existe o no está disponible para esta clave.';
  } else {
    baseDescription = `Error HTTP ${numericStatus} de Gemini`;
  }

  let originalMessage = '';
  if (typeof bodyText === 'string' && bodyText.trim()) {
    try {
      const parsed = JSON.parse(bodyText);
      if (typeof parsed?.error?.message === 'string') {
        originalMessage = sanitizeGeminiErrorMessage(parsed.error.message);
      }
    } catch {
      // Non-JSON error body: fall back to baseDescription only
    }
  }

  if (originalMessage) {
    return `${baseDescription} (${originalMessage})`;
  }
  return baseDescription;
}

/**
 * Uploads a proxy MP4 to Gemini Files API using the resumable protocol and waits for `state === "ACTIVE"`.
 */
export async function uploadProxyToGeminiFilesApi(apiKey, filePath, displayName = 'autocut_proxy') {
  const stat = await fsp.stat(filePath);
  const numBytes = stat.size;
  if (numBytes <= 0) {
    throw new Error('[Análisis IA] El vídeo proxy para Gemini está vacío.');
  }

  // 1. Start resumable upload session
  const startRes = await fetchWithRetry(`${GEMINI_API_BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(numBytes),
      'X-Goog-Upload-Header-Content-Type': 'video/mp4',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
  });

  if (!startRes.ok) {
    const bodyText = await startRes.text().catch(() => '');
    throw new Error(
      `[Análisis IA] ${describeGeminiHttpError(startRes.status, bodyText, { operation: 'files' })} (HTTP ${startRes.status})`
    );
  }

  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('[Análisis IA] Gemini Files API no devolvió x-goog-upload-url.');
  }

  // 2. Upload proxy bytes & finalize
  const fileBuffer = await fsp.readFile(filePath);
  const uploadRes = await fetchWithRetry(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(numBytes),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: fileBuffer,
  });

  if (!uploadRes.ok) {
    const bodyText = await uploadRes.text().catch(() => '');
    throw new Error(
      `[Análisis IA] ${describeGeminiHttpError(uploadRes.status, bodyText, { operation: 'files' })} (HTTP ${uploadRes.status})`
    );
  }

  const uploadedData = await uploadRes.json();
  const fileObj = uploadedData?.file || uploadedData;
  const fileName = fileObj?.name;
  let fileUri = fileObj?.uri;
  let state = fileObj?.state || 'PROCESSING';

  if (!fileName || !fileUri) {
    throw new Error('[Análisis IA] Respuesta incompleta de Gemini Files API al subir proxy.');
  }

  // 3. Poll until state === ACTIVE (up to 4 minutes). Clean up fileName if polling fails.
  const deadline = Date.now() + 4 * 60 * 1000;
  try {
    while (state !== 'ACTIVE') {
      if (state === 'FAILED') {
        throw new Error('[Análisis IA] Gemini no pudo procesar el vídeo proxy (state=FAILED).');
      }
      if (Date.now() > deadline) {
        throw new Error('[Análisis IA] Tiempo de espera agotado esperando activación en Gemini Files API.');
      }
      await sleep(2500);
      const pollRes = await fetchWithRetry(`${GEMINI_API_BASE}/v1beta/${fileName}`, {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
      });
      if (!pollRes.ok) {
        const bodyText = await pollRes.text().catch(() => '');
        throw new Error(
          `[Análisis IA] ${describeGeminiHttpError(pollRes.status, bodyText, { operation: 'files' })} (HTTP ${pollRes.status})`
        );
      }
      const pollData = await pollRes.json();
      const polled = pollData?.file || pollData;
      state = polled?.state || state;
      if (polled?.uri) fileUri = polled.uri;
    }
  } catch (err) {
    await deleteGeminiUploadedFile(apiKey, fileName);
    throw err;
  }

  return { name: fileName, uri: fileUri, mimeType: 'video/mp4' };
}

export async function deleteGeminiUploadedFile(apiKey, fileName) {
  if (!apiKey || !fileName) return;
  try {
    await fetch(`${GEMINI_API_BASE}/v1beta/${fileName}`, {
      method: 'DELETE',
      headers: { 'x-goog-api-key': apiKey },
    });
  } catch {
    // Best-effort cleanup
  }
}

function extractGeminiJsonText(responseJson) {
  const parts = responseJson?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new Error('[Análisis IA] Gemini devolvió una respuesta vacía.');
  }
  const text = parts
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('')
    .trim();
  if (!text) {
    throw new Error('[Análisis IA] Gemini no devolvió contenido JSON.');
  }
  const stripped = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(stripped);
  } catch {
    throw new Error('[Análisis IA] La respuesta JSON de Gemini no es válida.');
  }
}

export async function callGeminiGenerateContent({
  apiKey,
  model,
  systemInstruction,
  parts,
  responseSchema,
  mediaResolution = 'MEDIA_RESOLUTION_LOW',
}) {
  const cleanModel = sanitizeModelName(model);
  const isGemini4 = /^gemini-4-/i.test(cleanModel);

  const generationConfig = {
    responseMimeType: 'application/json',
    responseSchema,
    ...(mediaResolution ? { mediaResolution } : {}),
    ...(isGemini4 ? {} : { temperature: 0.4 }),
  };

  const payload = {
    ...(systemInstruction
      ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
      : {}),
    contents: [{ role: 'user', parts }],
    generationConfig,
  };

  const url = `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(
      `[Análisis IA] ${describeGeminiHttpError(res.status, bodyText, { operation: 'generateContent' })} (HTTP ${res.status})`
    );
  }

  const data = await res.json();
  return extractGeminiJsonText(data);
}

// ---------- Gemini JSON Schemas for Phases A, B, C ----------

const PHASE_A_SCHEMA = {
  type: 'OBJECT',
  properties: {
    resumen: { type: 'STRING' },
    lugar: { type: 'STRING' },
    momentos: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          desde: { type: 'NUMBER' },
          hasta: { type: 'NUMBER' },
          tipo: { type: 'STRING', enum: ['habla', 'visual', 'transicion'] },
          descripcion: { type: 'STRING' },
          energia: { type: 'INTEGER' },
          calidad: { type: 'STRING', enum: ['ok', 'movido', 'oscuro', 'desenfocado'] },
        },
        required: ['desde', 'hasta', 'tipo', 'descripcion', 'energia', 'calidad'],
      },
    },
    frases_destacadas: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id_frase: { type: 'STRING' },
          puntuacion: { type: 'INTEGER' },
          por_que: { type: 'STRING' },
        },
        required: ['id_frase', 'puntuacion', 'por_que'],
      },
    },
  },
  required: ['resumen', 'lugar', 'momentos', 'frases_destacadas'],
};

const PHASE_A_WITH_RECURSOS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    ...PHASE_A_SCHEMA.properties,
    recursos: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          desde: { type: 'NUMBER' },
          hasta: { type: 'NUMBER' },
          descripcion: { type: 'STRING' },
          encuadreX: { type: 'NUMBER' },
        },
        required: ['desde', 'hasta', 'descripcion', 'encuadreX'],
      },
    },
  },
  required: [...PHASE_A_SCHEMA.required, 'recursos'],
};

export const PHASE_A_PHOTOS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    fotos: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          foto_index: { type: 'INTEGER' },
          descripcion: { type: 'STRING' },
          lugar: { type: 'STRING' },
          calidad: {
            type: 'STRING',
            enum: ['ok', 'movida', 'oscura', 'desenfocada'],
          },
          encuadreX: { type: 'NUMBER' },
          uso_sugerido: {
            type: 'STRING',
            enum: ['overlay', 'plano', 'ambos', 'descartar'],
          },
        },
        required: ['foto_index', 'descripcion', 'lugar', 'calidad', 'encuadreX', 'uso_sugerido'],
      },
    },
  },
  required: ['fotos'],
};

export const PHASE_B_SCHEMA = {
  type: 'OBJECT',
  properties: {
    titulo: { type: 'STRING' },
    etiqueta: { type: 'STRING' },
    gancho: { type: 'STRING' },
    historia: { type: 'STRING' },
    segmentos: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          tipo: { type: 'STRING', enum: ['frases', 'recurso', 'foto'] },
          desde_frase: {
            type: 'STRING',
            description:
              'ID de frase existente en la transcripción con formato exacto C{clip}-F{nnn} (ej. C1-F004), o vacío solo si funcion es "recurso" o tipo es "foto".',
          },
          hasta_frase: {
            type: 'STRING',
            description:
              'ID de frase existente del mismo clip con formato exacto C{clip}-F{nnn} (>= desde_frase), o vacío solo si funcion es "recurso" o tipo es "foto".',
          },
          clip_index: { type: 'INTEGER' },
          desde: { type: 'NUMBER' },
          hasta: { type: 'NUMBER' },
          foto_index: { type: 'INTEGER' },
          duracion_sec: { type: 'NUMBER' },
          funcion: {
            type: 'STRING',
            enum: ['gancho', 'contexto', 'desarrollo', 'climax', 'remate', 'cierre', 'recurso'],
          },
          motivo: { type: 'STRING' },
        },
        required: ['tipo', 'funcion', 'motivo'],
      },
    },
    guion_resultante: { type: 'STRING' },
    clips_descartados: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          clip_index: { type: 'INTEGER' },
          motivo: { type: 'STRING' },
        },
        required: ['clip_index', 'motivo'],
      },
    },
  },
  required: ['titulo', 'etiqueta', 'gancho', 'historia', 'segmentos', 'guion_resultante'],
};

export const PHASE_B_WITH_OVERLAYS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    ...PHASE_B_SCHEMA.properties,
    overlays: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          anchor_frase: {
            type: 'STRING',
            description:
              'ID de frase hablada existente (formato exacto C{clip}-F{nnn}) sobre la que se muestra este plano recurso mientras sigue sonando la voz.',
          },
          clip_index: { type: 'INTEGER' },
          start_sec: { type: 'NUMBER' },
          end_sec: { type: 'NUMBER' },
          foto_index: { type: 'INTEGER' },
          duracion_sec: { type: 'NUMBER' },
          offset_sec: { type: 'NUMBER' },
          motivo: { type: 'STRING' },
          encuadreX: { type: 'NUMBER' },
        },
        required: ['anchor_frase', 'motivo'],
      },
    },
  },
  required: [...PHASE_B_SCHEMA.required, 'overlays'],
};

const PHASE_C_SCHEMA = {
  type: 'OBJECT',
  properties: {
    coherente: { type: 'BOOLEAN' },
    problemas: { type: 'ARRAY', items: { type: 'STRING' } },
    cambios: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['coherente', 'problemas', 'cambios'],
};

// ---------- Phase A: Per-Clip Multimodal Logging ----------

export async function runPhaseAClipLog({
  apiKey,
  model,
  clipIndex,
  durationSec,
  fileUri,
  sentences,
  voiceoverBrollEnabled = false,
}) {
  const clipNum = clipIndex + 1;
  const transcriptText = formatSentencesForPrompt(sentences);
  const brollPromptBlock = voiceoverBrollEnabled
    ? `\n- recursos[]: inventario de planos visuales aprovechables como B-roll ("Voz sobre recursos") en este clip, con desde/hasta en segundos (tramos limpios de 1.5 a 5 s), descripcion concreta de qué objeto/lugar/acción se ve, y encuadreX (número 0..1 indicando dónde centrar horizontalmente el recorte 9:16 si el plano es horizontal, o 0.5 si es vertical/centrado).`
    : '';
  const prompt = `Analiza el Clip ${clipNum} (duración ${durationSec.toFixed(1)} s) viendo el vídeo con audio y usando esta transcripción numerada real:

${transcriptText}

Devuelve un registro estructurado en español con:
- resumen: 1 o 2 frases describiendo qué pasa realmente en este clip.
- lugar: escenario/ubicación visible (ej. "cocina", "calle", "coche", "playa").
- momentos[]: intervalos relevantes (habla, visual o transicion) con desde/hasta en segundos, descripcion breve, energia (1-10) y calidad ("ok", "movido", "oscuro", "desenfocado").
- frases_destacadas[]: las frases más potentes usando EXCLUSIVAMENTE los IDs existentes arriba (ej. C${clipNum}-F001), con puntuacion (1-10) y por_que (gracioso, información clave, reacción, remate, gancho...).${brollPromptBlock}

REGLA ESTRICTA: NO inventes frases ni IDs. Referencia únicamente IDs presentes en la lista anterior.`;

  return callGeminiGenerateContent({
    apiKey,
    model,
    systemInstruction:
      'Eres un documentalista y editor de vídeo experto en formatos cortos verticales. Registras con precisión visual y narrativa lo que ocurre en cada clip sin inventar texto ni IDs.',
    parts: [
      { fileData: { fileUri, mimeType: 'video/mp4' } },
      { text: prompt },
    ],
    responseSchema: voiceoverBrollEnabled ? PHASE_A_WITH_RECURSOS_SCHEMA : PHASE_A_SCHEMA,
    mediaResolution: 'MEDIA_RESOLUTION_LOW',
  });
}

// ---------- Phase A (Photos): Single-Call Project Photo Inventory ----------

export async function runPhaseAPhotoInventory({
  apiKey,
  model,
  preparedImages,
  workDir,
  pythonBin = process.env.AUTOCUT_PYTHON_BIN || 'python3',
  env,
  prepareImagesFn = prepareProjectImages,
  generateContentFn = callGeminiGenerateContent,
}) {
  const validImages = (Array.isArray(preparedImages) ? preparedImages : []).filter(
    (img) => img && img.ok && img.aiPath && Number.isInteger(img.index) && img.index >= 0
  );
  if (validImages.length === 0) {
    return [];
  }

  let activeImages = validImages;
  let totalAiBytes = 0;
  for (const img of activeImages) {
    try {
      const stat = await fsp.stat(img.aiPath);
      totalAiBytes += Number(stat.size) || 0;
    } catch {
      // Missing file handled below when reading
    }
  }

  if (totalAiBytes > PHASE_A_PHOTOS_MAX_TOTAL_BYTES && workDir && typeof prepareImagesFn === 'function') {
    const downscaled = await prepareImagesFn({
      imagePaths: validImages.map((img) => ({
        index: img.index,
        path: img.sourcePath || img.renderPath || img.aiPath,
        name: img.name,
        driveFileId: img.driveFileId,
        modifiedTime: img.modifiedTime,
      })),
      workDir,
      pythonBin,
      aiMaxEdge: 768,
      aiOnly: true,
      env,
    });
    const byIndex = new Map(
      (Array.isArray(downscaled) ? downscaled : [])
        .filter((item) => item && item.ok && item.aiPath)
        .map((item) => [item.index, item])
    );
    activeImages = validImages.map((img) => {
      const updated = byIndex.get(img.index);
      return updated ? { ...img, aiPath: updated.aiPath } : img;
    });
  }

  const parts = [];
  const validIndexSet = new Set();
  for (const img of activeImages) {
    let buffer;
    try {
      buffer = await fsp.readFile(img.aiPath);
    } catch {
      continue;
    }
    validIndexSet.add(img.index);
    parts.push({ text: `Foto F${img.index} (${img.orientation || 'cuadrada'})` });
    parts.push({
      inlineData: {
        mimeType: 'image/jpeg',
        data: buffer.toString('base64'),
      },
    });
  }

  if (validIndexSet.size === 0) {
    return [];
  }

  const prompt = `Analiza todas las fotos del proyecto mostradas arriba y devuelve su inventario en español en \`fotos[]\`.
Para cada foto incluye exactamente su \`foto_index\` (entero 0-based correspondiente a Foto F{n}):
- \`descripcion\`: qué muestra concretamente la foto (objeto, resultado final, detalle, persona, escena).
- \`lugar\`: ubicación/escenario visible (ej. "cocina", "terraza", "calle", "mesa").
- \`calidad\`: "ok", "movida", "oscura" o "desenfocada".
- \`encuadreX\`: número entre 0 y 1 indicando el centro horizontal del motivo principal para recorte vertical 9:16 (0.5 si es vertical o está centrado).
- \`uso_sugerido\`:
  - "overlay": buena para mostrarse sobre la voz mientras alguien habla.
  - "plano": buena como plano independiente breve (resultado final, detalle clave o lugar).
  - "ambos": sirve tanto como overlay como plano independiente.
  - "descartar": si está movida, oscura, desenfocada o no aporta valor visual.

REGLA ESTRICTA: Devuelve únicamente entradas con \`foto_index\` presentes arriba (F${Array.from(validIndexSet).join(', F')}).`;

  parts.push({ text: prompt });

  const rawResult = await generateContentFn({
    apiKey,
    model,
    systemInstruction:
      'Eres director de fotografía y editor de vídeo vertical. Catalogas fotos de proyecto con precisión visual, criterio de encuadre 9:16 y utilidad narrativa sin inventar índices.',
    parts,
    responseSchema: PHASE_A_PHOTOS_SCHEMA,
    mediaResolution: 'MEDIA_RESOLUTION_LOW',
  });

  const rawFotos = Array.isArray(rawResult?.fotos) ? rawResult.fotos : [];
  const seen = new Set();
  const normalized = [];

  for (const entry of rawFotos) {
    if (!entry || typeof entry !== 'object') continue;
    const fotoIndex = Number(entry.foto_index);
    if (!Number.isInteger(fotoIndex) || !validIndexSet.has(fotoIndex) || seen.has(fotoIndex)) {
      continue;
    }
    seen.add(fotoIndex);
    const calidad = VALID_PHOTO_QUALITIES.has(entry.calidad) ? entry.calidad : 'ok';
    const usoSugerido = VALID_PHOTO_USAGES.has(entry.uso_sugerido)
      ? entry.uso_sugerido
      : calidad === 'ok'
      ? 'ambos'
      : 'descartar';
    const rawEncuadre = Number(entry.encuadreX);
    const encuadreX = Number.isFinite(rawEncuadre)
      ? round3(Math.max(0, Math.min(1, rawEncuadre)))
      : 0.5;
    normalized.push({
      foto_index: fotoIndex,
      descripcion: String(entry.descripcion || '').trim(),
      lugar: String(entry.lugar || 'desconocido').trim(),
      calidad,
      encuadreX,
      uso_sugerido: usoSugerido,
    });
  }

  normalized.sort((a, b) => a.foto_index - b.foto_index);
  return normalized;
}

// ---------- Phase B: Global Cohesive Story Script ----------

export const PHASE_B_MANDATORY_COVERAGE_INSTRUCTION =
  "COBERTURA OBLIGATORIA: cada clip con frases o momentos útiles aporta al menos un segmento (frases o recurso). Cuenta el día como una crónica en orden cronológico, con un bloque por lugar o situación (salida, recogida, parada, llegada, paseo, bares, cierre). En cada bloque elige las 1-3 frases que mejor lo resumen y apóyalas con recursos visuales. Un clip solo queda fuera si no tiene frases y todos sus momentos son 'movido', 'oscuro' o 'desenfocado', o si dura menos de 2 s; en ese caso indícalo en clips_descartados con el motivo. Reparte la duración en proporción al contenido de cada clip: los cortes de contexto suman como máximo el 20 % del total.";

export function buildPhaseBSystemInstruction(
  stylePreset,
  voiceoverBrollEnabled = false,
  brollDensity = 'media',
  options = {}
) {
  const presetText = PRESET_GUIDANCE[stylePreset] || PRESET_GUIDANCE.funny_jumpcut;
  const densitySec = OVERLAY_DENSITY_WINDOWS_SEC[normalizeBrollDensity(brollDensity)] || 10;
  const durationMode = normalizeDurationMode(options?.durationMode, 'objetivo');
  const coverageMode = normalizeCoverageMode(options?.coverageMode, 'principal');
  const suggestedMaxSec = Math.round(
    Math.max(60, Math.min(300, Number(options?.suggestedMaxSec) || 120))
  );
  const hasCustomInstruction = Boolean(String(options?.customInstruction || '').trim());
  const hasPhotos = Boolean(options?.hasPhotos);

  const durationRuleText =
    durationMode === 'libre'
      ? `apunta a una duración libre entre 60 s y ${suggestedMaxSec} s según la riqueza del material`
      : 'respeta la duración objetivo ±15 %';

  const customDurationLine = hasCustomInstruction
    ? ' La instrucción del usuario prevalece también sobre la duración.'
    : '';

  const coverageBlock =
    coverageMode === 'todo' ? `\n\n${PHASE_B_MANDATORY_COVERAGE_INSTRUCTION}` : '';

  const photoSegmentInstruction = hasPhotos
    ? `\n\nREGLA DE FOTOS DEL PROYECTO (segmento tipo "foto"): Puedes incluir segmentos con \`tipo: "foto"\`, \`foto_index\` (entero 0-based correspondiente a F{n}) y \`duracion_sec\` (entre 1.5 y 3.0 s). Úsalos SOLO cuando la foto aporte algo que no aporten los vídeos (resultado final, detalle importante, lugar). NUNCA uses una foto como primer segmento del vídeo (el gancho siempre empieza con cara o acción en vídeo). No uses fotos marcadas como "descartar" y usa cada foto como máximo una vez como plano independiente.`
    : '';

  const photoOverlayLine =
    hasPhotos && voiceoverBrollEnabled
      ? `\n- También puedes usar una foto del proyecto como overlay indicando \`foto_index\` y \`duracion_sec\` (1.5 a 4.0 s) en lugar de \`clip_index\`/\`start_sec\`/\`end_sec\`, siguiendo exactamente las mismas reglas de ancla, densidad, 70 %, sin solapes, nunca fotos "descartar" y máximo una vez como overlay por foto.`
      : '';

  const brollInstruction = voiceoverBrollEnabled
    ? `\n\nREGLA DE VOZ SOBRE RECURSOS (overlays / B-roll): Mientras la persona habla a cámara, propón entradas en \`overlays[]\` cuando mencione o describa algo que aparezca en el inventario de planos recurso de cualquier clip (puedes reutilizar tramos visuales de clips que también aparezcan en el montaje normal). Requisitos estrictos de cada overlay:
- \`anchor_frase\`: ID exacto \`C{clip}-F{nnn}\` de una frase hablada incluida en \`segmentos\`.
- \`offset_sec\`: segundo dentro de esa frase/corte donde entra el recurso (>= 0). En cortes \`gancho\`, nunca pongas overlay en los primeros 1.5 s (se debe ver la cara al empezar).
- \`clip_index\`, \`start_sec\`, \`end_sec\`: tramo del clip recurso con duración entre 1.5 y 5.0 s, que no supere el 70 % de la duración de la frase/corte ancla ni se solape con otros overlays.
- Densidad objetivo "${normalizeBrollDensity(brollDensity)}": como máximo 1 overlay cada ${densitySec} s de vídeo final.
- \`encuadreX\`: centro horizontal (0..1) del recorte 9:16 si el plano recurso es horizontal (0.5 si es vertical).${photoOverlayLine}`
    : '';

  return `Eres editor de vídeo vertical para TikTok/Reels. Construye UNA historia con sentido a partir de todos los clips. Estructura: GANCHO (0-3 s, la frase o imagen más potente; puedes adelantar un momento posterior) → CONTEXTO (qué está pasando y adónde vamos) → DESARROLLO (lo mejor de lo que se cuenta, en orden cronológico) → CLÍMAX o momento más gracioso → REMATE/CIERRE. Reglas: usa frases completas, nunca cortes una frase a la mitad; una idea por corte; elimina repeticiones y divagaciones; los planos sin voz (\`recurso\`) duran 1-4 s y sirven de transición entre lugares; ${durationRuleText}; cada corte debe hacer avanzar la historia. Un ID de frase o tramo de un clip solo puede aparecer una vez en todo el guion; si el gancho adelanta un momento posterior, usa otra frase de ese momento o un recurso, nunca la misma frase que el clímax. Si la instrucción del usuario pide algo concreto, prevalece.${customDurationLine}

${presetText}${coverageBlock}

REGLA DE IDENTIDAD: Para segmentos de tipo "frases", usa EXCLUSIVAMENTE IDs exactos (desde_frase y hasta_frase) de la lista de frases numeradas proporcionada, ambos pertenecientes al mismo clip y con hasta_frase >= desde_frase. Nunca inventes IDs. Para segmentos "recurso", indica clip_index (0-based), desde y hasta en segundos (1-4 s).${photoSegmentInstruction}${brollInstruction}`;
}

export async function runPhaseBGlobalScript({
  apiKey,
  model,
  stylePreset,
  customInstruction,
  targetDurationSec,
  durationMode = 'objetivo',
  coverageMode = 'principal',
  suggestedMaxSec = 120,
  orderedClipIndices,
  clipLogsByIndex,
  sentencesByClip,
  clipDurations,
  revisionFeedback = null,
  voiceoverBrollEnabled = false,
  brollDensity = 'media',
  photoInventory = [],
}) {
  const normalizedDurationMode = normalizeDurationMode(durationMode, 'objetivo');
  const normalizedCoverageMode = normalizeCoverageMode(coverageMode, 'principal');
  const safeSuggestedMaxSec = Math.round(Math.max(60, Math.min(300, Number(suggestedMaxSec) || 120)));
  const safePhotoInventory = Array.isArray(photoInventory) ? photoInventory : [];
  const hasPhotos = safePhotoInventory.length > 0;

  const sections = orderedClipIndices.map((clipIdx, chronoPos) => {
    const log = clipLogsByIndex.get(clipIdx) || {};
    const sentences = sentencesByClip.get(clipIdx) || [];
    const dur = clipDurations[clipIdx] || 0;
    const momentsText = Array.isArray(log.momentos) && log.momentos.length > 0
      ? log.momentos
          .map(
            (m) =>
              `  - [${Number(m.desde || 0).toFixed(1)}–${Number(m.hasta || 0).toFixed(1)}s] (${m.tipo}, energía ${m.energia}/10, ${m.calidad}): ${m.descripcion}`
          )
          .join('\n')
      : '  - (Sin momentos registrados)';

    const featuredText = Array.isArray(log.frases_destacadas) && log.frases_destacadas.length > 0
      ? log.frases_destacadas
          .map((f) => `  - ${f.id_frase} (${f.puntuacion}/10): ${f.por_que}`)
          .join('\n')
      : '  - (Sin frases destacadas)';

    const recursosBlock =
      voiceoverBrollEnabled && Array.isArray(log.recursos) && log.recursos.length > 0
        ? `\nPlanos recurso disponibles (B-roll):\n${log.recursos
            .map(
              (r) =>
                `  - clip_index=${clipIdx} [${Number(r.desde || 0).toFixed(1)}–${Number(
                  r.hasta || 0
                ).toFixed(1)}s, encuadreX=${Number(r.encuadreX ?? 0.5).toFixed(2)}]: ${
                  r.descripcion || ''
                }`
            )
            .join('\n')}`
        : voiceoverBrollEnabled
        ? '\nPlanos recurso disponibles (B-roll):\n  - (Ninguno inventariado explícitamente)'
        : '';

    return `=== CLIP C${clipIdx + 1} (clip_index=${clipIdx}, orden cronológico #${chronoPos + 1}, duración ${dur.toFixed(1)}s) ===
Lugar: ${log.lugar || 'desconocido'}
Resumen: ${log.resumen || 'Sin resumen'}
Momentos visuales/habla:
${momentsText}
Frases destacadas:
${featuredText}${recursosBlock}
Frases numeradas completas:
${formatSentencesForPrompt(sentences)}`;
  });

  const photoInventoryBlock = hasPhotos
    ? `\n\n=== FOTOS DEL PROYECTO ===\n${safePhotoInventory
        .map(
          (f) =>
            `F${f.foto_index}: ${f.descripcion || 'Sin descripción'} · ${f.lugar || 'desconocido'} · ${
              f.calidad || 'ok'
            } · ${f.uso_sugerido || 'ambos'}`
        )
        .join('\n')}`
    : '';

  const userDirectiveBlock = customInstruction?.trim()
    ? `\nINSTRUCCIÓN PRIORITARIA DEL USUARIO (prevalece sobre todo lo demás; la instrucción del usuario prevalece también sobre la duración):\n${customInstruction.trim()}\n`
    : '';

  const feedbackBlock = revisionFeedback
    ? `\nFEEDBACK DE REVISIÓN (CORRIGE ESTOS PROBLEMAS EN ESTA NUEVA VERSIÓN):\nProblemas detectados:\n${(revisionFeedback.problemas || [])
        .map((p) => `- ${p}`)
        .join('\n')}\nCambios sugeridos:\n${(revisionFeedback.cambios || [])
        .map((c) => `- ${c}`)
        .join('\n')}\n`
    : '';

  const segmentsPromptLine = hasPhotos
    ? `- segmentos[]: lista ordenada de montaje ("frases" con desde_frase y hasta_frase exactos, "recurso" con clip_index, desde y hasta de 1 a 4 s, o "foto" con foto_index y duracion_sec de 1.5 a 3 s — nunca como primer segmento), cada uno con funcion y motivo.`
    : `- segmentos[]: lista ordenada de montaje ("frases" con desde_frase y hasta_frase exactos, o "recurso" con clip_index, desde y hasta de 1 a 4 s), cada uno con funcion y motivo.`;

  const overlaysPromptLine = voiceoverBrollEnabled
    ? hasPhotos
      ? `\n- overlays[]: planos recurso superpuestos mientras habla una frase incluida en \`segmentos\` (anchor_frase, offset_sec, motivo, encuadreX y bien clip_index/start_sec/end_sec de vídeo o bien foto_index/duracion_sec de 1.5 a 4 s de foto).`
      : `\n- overlays[]: planos recurso superpuestos mientras habla una frase incluida en \`segmentos\` (anchor_frase, clip_index, start_sec, end_sec, offset_sec, motivo, encuadreX).`
    : '';

  const discardedPromptLine =
    normalizedCoverageMode === 'todo'
      ? `\n- clips_descartados[]: lista de clips omitidos ({ clip_index, motivo }) solo si no tienen frases y todos sus momentos son "movido"/"oscuro"/"desenfocado", o duran menos de 2 s.`
      : '';

  const durationHeader =
    normalizedDurationMode === 'libre'
      ? `Monta el guion global definitivo para un vídeo vertical de entre 60 s y ${safeSuggestedMaxSec} s (modo libre: prioriza cubrir bien la historia completa).`
      : `Monta el guion global definitivo para un vídeo vertical de aproximadamente ${targetDurationSec} segundos (±15 %, es decir entre ${Math.round(
          targetDurationSec * 0.85
        )} s y ${Math.round(targetDurationSec * 1.15)} s).`;

  const userPrompt = `${durationHeader}
${userDirectiveBlock}${feedbackBlock}
Material disponible en orden cronológico:

${sections.join('\n\n')}${photoInventoryBlock}

Devuelve JSON con:
- titulo: título atractivo en español.
- etiqueta: 1 sola palabra en MAYÚSCULAS sin tildes (ej. VIAJE, COCINA, VLOG, HUMOR).
- gancho: la frase o momento gancho elegido para los primeros 0-3 s.
- historia: resumen narrativo de 3 a 5 líneas explicando principio, nudo y final.
${segmentsPromptLine}${overlaysPromptLine}${discardedPromptLine}
- guion_resultante: texto completo seguido de lo que se oirá en el vídeo final.`;

  return callGeminiGenerateContent({
    apiKey,
    model,
    systemInstruction: buildPhaseBSystemInstruction(
      stylePreset,
      voiceoverBrollEnabled,
      brollDensity,
      {
        durationMode: normalizedDurationMode,
        coverageMode: normalizedCoverageMode,
        suggestedMaxSec: safeSuggestedMaxSec,
        customInstruction,
        ...(hasPhotos ? { hasPhotos: true } : {}),
      }
    ),
    parts: [{ text: userPrompt }],
    responseSchema: voiceoverBrollEnabled ? PHASE_B_WITH_OVERLAYS_SCHEMA : PHASE_B_SCHEMA,
    mediaResolution: 'MEDIA_RESOLUTION_LOW',
  });
}

// ---------- Deterministic Segment-to-Cut Conversion ----------

/**
 * Splits a word list into sub-cuts whenever silence gap between adjacent words exceeds 0.45 s.
 * Discards sub-cuts shorter than 0.35 s.
 */
export function splitWordsBySilencePauses({
  words,
  cutStartSec,
  cutEndSec,
  minBoundSec,
  maxBoundSec,
}) {
  if (!Array.isArray(words) || words.length === 0) {
    return [{ start_sec: round3(cutStartSec), end_sec: round3(cutEndSec), words: [] }];
  }

  const groups = [];
  let currentGroup = [words[0]];

  for (let i = 1; i < words.length; i += 1) {
    const prev = words[i - 1];
    const curr = words[i];
    if (curr.start - prev.end > SILENCE_SPLIT_GAP_SEC) {
      groups.push(currentGroup);
      currentGroup = [curr];
    } else {
      currentGroup.push(curr);
    }
  }
  groups.push(currentGroup);

  if (groups.length === 1) {
    return [
      {
        start_sec: round3(cutStartSec),
        end_sec: round3(cutEndSec),
        words,
      },
    ];
  }

  const subCuts = [];
  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const group = groups[gIdx];
    const isFirst = gIdx === 0;
    const isLast = gIdx === groups.length - 1;
    const rawStart = isFirst ? cutStartSec : group[0].start - SILENCE_SUBCUT_MARGIN_SEC;
    const rawEnd = isLast
      ? cutEndSec
      : group[group.length - 1].end + SILENCE_SUBCUT_MARGIN_SEC;

    const clampedStart = round3(Math.max(minBoundSec, rawStart));
    const clampedEnd = round3(Math.min(maxBoundSec, rawEnd));
    if (clampedEnd - clampedStart < MIN_SUBCUT_DURATION_SEC) {
      continue;
    }

    const groupWords = group.filter((w) => w.start >= clampedStart - 0.001 && w.end <= clampedEnd + 0.001);
    subCuts.push({
      start_sec: clampedStart,
      end_sec: clampedEnd,
      words: groupWords.length > 0 ? groupWords : group,
    });
  }

  return subCuts;
}

const SHORTEN_LONG_CUT_THRESHOLD_SEC = 6.0;
const SHORTEN_MIN_CUT_DURATION_SEC = 2.5;

function calcCutsTotalSec(list) {
  return list.reduce(
    (sum, c) => sum + Math.max(0, (Number(c?.end_sec) || 0) - (Number(c?.start_sec) || 0)),
    0
  );
}

/**
 * Removes duplicate/overlapping cuts (> 50% overlap on the same clip_index).
 * When a `'gancho'` cut overlaps a non-`'gancho'` cut (e.g., gancho reusing climax),
 * discards the `'gancho'` duplicate and keeps the non-`'gancho'` cut.
 */
export function deduplicateOverlappingCuts(cuts) {
  const safeCuts = Array.isArray(cuts) ? cuts : [];
  if (safeCuts.length <= 1) {
    return { cuts: [...safeCuts], notes: [], removedCuts: [] };
  }

  const droppedIndices = new Set();
  const notes = [];
  const removedCuts = [];

  for (let i = 0; i < safeCuts.length; i += 1) {
    if (droppedIndices.has(i)) continue;
    const a = safeCuts[i];
    const aStart = Number(a.start_sec) || 0;
    const aEnd = Number(a.end_sec) || 0;
    const aDur = Math.max(0, aEnd - aStart);
    if (aDur <= 0) continue;

    for (let j = i + 1; j < safeCuts.length; j += 1) {
      if (droppedIndices.has(j)) continue;
      const b = safeCuts[j];
      const aIsPhoto = isPhotoCut(a);
      const bIsPhoto = isPhotoCut(b);
      if (aIsPhoto || bIsPhoto) {
        if (!(aIsPhoto && bIsPhoto && a.imageIndex === b.imageIndex)) continue;
      } else if (a.clip_index !== b.clip_index) {
        continue;
      }

      const bStart = Number(b.start_sec) || 0;
      const bEnd = Number(b.end_sec) || 0;
      const bDur = Math.max(0, bEnd - bStart);
      if (bDur <= 0) continue;

      const overlapSec = Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
      const minDur = Math.min(aDur, bDur);
      if (minDur <= 0 || overlapSec / minDur <= 0.5) continue;

      let dropIdx = j;
      let keepIdx = i;
      if (a.funcion === 'gancho' && b.funcion !== 'gancho') {
        dropIdx = i;
        keepIdx = j;
      } else if (b.funcion === 'gancho' && a.funcion !== 'gancho') {
        dropIdx = j;
        keepIdx = i;
      } else {
        const aScore = Number(a.puntuacion_interes) || 5;
        const bScore = Number(b.puntuacion_interes) || 5;
        if (bScore > aScore) {
          dropIdx = i;
          keepIdx = j;
        }
      }

      droppedIndices.add(dropIdx);
      const dropped = safeCuts[dropIdx];
      const kept = safeCuts[keepIdx];
      const motivo = `Solapa > 50 % con ${kept.id} (${kept.funcion}) en clip C${(dropped.clip_index ?? 0) + 1}`;
      removedCuts.push({ id: dropped.id, motivo });
      notes.push(
        `Se eliminó el corte duplicado ${dropped.id} (${dropped.funcion}, clip C${(dropped.clip_index ?? 0) + 1}) por solapar > 50 % con ${kept.id} (${kept.funcion}).`
      );

      if (dropIdx === i) {
        break;
      }
    }
  }

  return {
    cuts: safeCuts.filter((_, idx) => !droppedIndices.has(idx)),
    notes,
    removedCuts,
  };
}

export function normalizeDiscardedClips(rawList, clipCount = Infinity) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const normalized = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const clipIdx = Number(item.clip_index);
    if (!Number.isInteger(clipIdx) || clipIdx < 0 || clipIdx >= clipCount) continue;
    if (seen.has(clipIdx)) continue;
    seen.add(clipIdx);
    normalized.push({
      clip_index: clipIdx,
      motivo: String(item.motivo || 'Sin contenido aprovechable').trim(),
    });
  }
  return normalized;
}

export function computeUncoveredClips({
  ordenClips,
  clipLogsByIndex,
  sentencesByClip,
  clipDurations = [],
  cortes = [],
  clipsDescartados = [],
}) {
  const ordered =
    Array.isArray(ordenClips) && ordenClips.length > 0
      ? ordenClips
      : Array.from({ length: clipDurations.length }, (_, idx) => idx);

  const coveredClipIndices = new Set(
    (Array.isArray(cortes) ? cortes : [])
      .filter((c) => !isPhotoCut(c))
      .map((c) => Number(c?.clip_index))
  );
  const discardedClipIndices = new Set(
    (Array.isArray(clipsDescartados) ? clipsDescartados : []).map((d) => Number(d?.clip_index))
  );

  const uncovered = [];
  for (const clipIdx of ordered) {
    if (coveredClipIndices.has(clipIdx) || discardedClipIndices.has(clipIdx)) {
      continue;
    }

    const dur = Number(clipDurations[clipIdx]) || 0;
    if (dur > 0 && dur < 2.0) {
      continue;
    }

    const sentences = sentencesByClip instanceof Map ? sentencesByClip.get(clipIdx) || [] : [];
    const log = clipLogsByIndex instanceof Map ? clipLogsByIndex.get(clipIdx) || {} : {};
    const momentos = Array.isArray(log.momentos) ? log.momentos : [];
    const hasOkMoment = momentos.some((m) => String(m?.calidad || '').trim().toLowerCase() === 'ok');

    if (sentences.length >= 1 || hasOkMoment) {
      uncovered.push({
        clipIndex: clipIdx,
        clipLabel: `C${clipIdx + 1}`,
        resumen: String(log.resumen || log.lugar || 'Contenido sin resumir').trim(),
      });
    }
  }

  return uncovered;
}

export function fillUncoveredClipsDeterministically({
  uncoveredClips,
  ordenClips,
  clipLogsByIndex,
  sentencesByClip,
  clipDurations = [],
  featuredScoresById = new Map(),
  cortes = [],
}) {
  const missing = Array.isArray(uncoveredClips) ? uncoveredClips : [];
  if (missing.length === 0) {
    return { cuts: [...cortes], notes: [], addedCuts: [] };
  }

  const ordered =
    Array.isArray(ordenClips) && ordenClips.length > 0
      ? ordenClips
      : Array.from({ length: clipDurations.length }, (_, idx) => idx);
  const rankByClip = new Map(ordered.map((clipIdx, pos) => [clipIdx, pos]));

  const working = [...cortes];
  const notes = [];
  const addedCuts = [];
  const existingIds = new Set(working.map((c) => c.id));
  let suffixCounter = 1;

  const nextId = (clipIdx) => {
    let candidate = `cut-cov-c${clipIdx + 1}-${suffixCounter++}`;
    while (existingIds.has(candidate)) {
      candidate = `cut-cov-c${clipIdx + 1}-${suffixCounter++}`;
    }
    existingIds.add(candidate);
    return candidate;
  };

  for (const entry of missing) {
    const clipIdx = entry.clipIndex;
    const clipDur = Math.max(0, Number(clipDurations[clipIdx]) || 0);
    const sentences = sentencesByClip instanceof Map ? sentencesByClip.get(clipIdx) || [] : [];
    const log = clipLogsByIndex instanceof Map ? clipLogsByIndex.get(clipIdx) || {} : {};

    let newCut = null;

    // 1. Highest-scored featured sentence from Phase A
    const featured = Array.isArray(log.frases_destacadas) ? [...log.frases_destacadas] : [];
    featured.sort((a, b) => (Number(b?.puntuacion) || 0) - (Number(a?.puntuacion) || 0));

    let chosenSentenceIdx = -1;
    let chosenScore = 7;

    for (const f of featured) {
      const fId = String(f?.id_frase || '').trim();
      const idx = sentences.findIndex((s) => s.id === fId);
      if (idx >= 0) {
        chosenSentenceIdx = idx;
        chosenScore = Math.max(1, Math.min(10, Math.round(Number(f?.puntuacion) || 7)));
        break;
      }
    }

    // Fallback 1: first sentence in clip
    if (chosenSentenceIdx === -1 && sentences.length > 0) {
      chosenSentenceIdx = 0;
      const sc = featuredScoresById.get(sentences[0].id);
      if (Number.isFinite(sc)) chosenScore = sc;
    }

    if (chosenSentenceIdx >= 0) {
      const sentence = sentences[chosenSentenceIdx];
      const prevSentence = chosenSentenceIdx > 0 ? sentences[chosenSentenceIdx - 1] : null;
      const nextSentence =
        chosenSentenceIdx + 1 < sentences.length ? sentences[chosenSentenceIdx + 1] : null;
      const words = Array.isArray(sentence.words) ? sentence.words : [];
      const firstStart = words.length > 0 ? words[0].start : sentence.start;
      const lastEnd = words.length > 0 ? words[words.length - 1].end : sentence.end;
      const effectiveClipDur = Math.max(clipDur, lastEnd + PHRASE_POST_MARGIN_SEC);
      const minAllowedStart = prevSentence ? prevSentence.end : 0;
      const maxAllowedEnd = nextSentence
        ? Math.min(effectiveClipDur, nextSentence.start)
        : effectiveClipDur;

      const startSec = round3(
        Math.min(firstStart, Math.max(minAllowedStart, firstStart - PHRASE_PRE_MARGIN_SEC))
      );
      const endSec = round3(
        Math.max(lastEnd, Math.min(maxAllowedEnd, lastEnd + PHRASE_POST_MARGIN_SEC))
      );

      if (endSec - startSec >= 0.2) {
        newCut = {
          id: nextId(clipIdx),
          clip_index: clipIdx,
          start_sec: startSec,
          end_sec: endSec,
          funcion: 'desarrollo',
          motivo: 'Añadido para cubrir todos los clips',
          texto: String(sentence.text || '').trim(),
          words: words.map((w) => ({
            start: round3(w.start),
            end: round3(w.end),
            text: w.text,
          })),
          puntuacion_interes: chosenScore,
        };
      }
    }

    // Fallback 2: 2 s visual resource from highest-energy moment
    if (!newCut) {
      const momentos = Array.isArray(log.momentos) ? [...log.momentos] : [];
      const okMomentos = momentos.filter(
        (m) => String(m?.calidad || '').trim().toLowerCase() === 'ok'
      );
      const pool = okMomentos.length > 0 ? okMomentos : momentos;
      pool.sort((a, b) => (Number(b?.energia) || 0) - (Number(a?.energia) || 0));

      let startSec = 0;
      let endSec = clipDur > 0 ? Math.min(clipDur, 2.0) : 2.0;
      if (pool.length > 0) {
        const best = pool[0];
        const mStart = Math.max(0, Number(best.desde) || 0);
        const mEnd = Math.max(mStart + 0.5, Number(best.hasta) || mStart + 2.0);
        const targetDur = Math.min(2.0, mEnd - mStart);
        startSec = clipDur > 0 ? Math.min(Math.max(0, clipDur - 1.0), mStart) : mStart;
        endSec =
          clipDur > 0
            ? Math.min(clipDur, startSec + Math.max(1.0, Math.min(2.0, targetDur)))
            : startSec + Math.max(1.0, Math.min(2.0, targetDur));
      }

      if (endSec - startSec >= 0.5) {
        newCut = {
          id: nextId(clipIdx),
          clip_index: clipIdx,
          start_sec: round3(startSec),
          end_sec: round3(endSec),
          funcion: 'desarrollo',
          motivo: 'Añadido para cubrir todos los clips',
          texto: '',
          words: [],
          puntuacion_interes: 6,
        };
      }
    }

    if (!newCut) continue;

    // Insert at chronological position according to ordenClips
    const targetRank = rankByClip.has(clipIdx) ? rankByClip.get(clipIdx) : clipIdx;
    let insertIdx = working.length;
    const startSearchIdx = working.length > 0 && working[0].funcion === 'gancho' ? 1 : 0;

    for (let i = startSearchIdx; i < working.length; i += 1) {
      const c = working[i];
      if (c.funcion === 'cierre' || c.funcion === 'remate') {
        insertIdx = i;
        break;
      }
      const cRank = rankByClip.has(c.clip_index) ? rankByClip.get(c.clip_index) : c.clip_index;
      if (cRank > targetRank) {
        insertIdx = i;
        break;
      }
    }

    working.splice(insertIdx, 0, newCut);
    addedCuts.push(newCut);
    notes.push(
      `Se añadió el corte ${newCut.id} del clip C${clipIdx + 1} para cubrir todos los clips.`
    );
  }

  return { cuts: working, notes, addedCuts };
}

/**
 * Enforces duration target according to `durationMode` & `coverageMode`:
 * - `libre`: never trims unless total exceeds `suggestedMaxSec * 1.15`.
 * - `objetivo`: trims when total exceeds `targetDurationSec * 1.15`.
 * - Trimming pass 1: shortens long cuts (> 6 s) by dropping fewest-word silence sub-cuts
 *   (via `splitWordsBySilencePauses`) without reducing any cut below 2.5 s.
 * - Trimming pass 2: removes whole cuts in priority order: `'contexto'` (lowest score),
 *   `'desarrollo'` (lowest score), `'recurso'` (lowest score).
 * - With `coverageMode: "todo"`, NEVER removes the last remaining cut of any clip.
 * - ALWAYS preserves at least the highest-scored `'desarrollo'` cut of each clip that had one.
 */
export function enforceTargetDuration(cuts, optsOrTargetSec = {}) {
  const opts =
    typeof optsOrTargetSec === 'number'
      ? { targetDurationSec: optsOrTargetSec, durationMode: 'objetivo', coverageMode: 'principal' }
      : optsOrTargetSec || {};

  const durationMode = normalizeDurationMode(opts.durationMode, 'objetivo');
  const coverageMode = normalizeCoverageMode(opts.coverageMode, 'principal');
  const rawTarget = Number(opts.targetDurationSec);
  const target = Number.isFinite(rawTarget)
    ? Math.max(10, Math.min(300, rawTarget))
    : 45;
  const suggestedMaxSec = Math.round(
    Math.max(60, Math.min(300, Number(opts.suggestedMaxSec) || 120))
  );

  const maxSec = durationMode === 'libre' ? suggestedMaxSec * 1.15 : target * 1.15;
  const minSec = durationMode === 'libre' ? 0 : target * 0.85;

  const notes = [];
  const removedCuts = [];
  const working = Array.isArray(cuts) ? cuts.map((c) => ({ ...c })) : [];

  // Record which clips originally had at least one 'desarrollo' cut
  const clipsWithDesarrollo = new Set();
  for (const c of working) {
    if (c.funcion === 'desarrollo') {
      clipsWithDesarrollo.add(c.clip_index);
    }
  }

  // Pass 1: Shorten long cuts (> 6 s) by removing silence sub-cuts with fewest words (never < 2.5 s)
  if (calcCutsTotalSec(working) > maxSec) {
    for (let i = 0; i < working.length && calcCutsTotalSec(working) > maxSec; i += 1) {
      const cut = working[i];
      const cutDur = Math.max(0, (Number(cut.end_sec) || 0) - (Number(cut.start_sec) || 0));
      if (cutDur <= SHORTEN_LONG_CUT_THRESHOLD_SEC) continue;
      if (!Array.isArray(cut.words) || cut.words.length < 2) continue;

      const subCuts = splitWordsBySilencePauses({
        words: cut.words,
        cutStartSec: cut.start_sec,
        cutEndSec: cut.end_sec,
        minBoundSec: cut.start_sec,
        maxBoundSec: cut.end_sec,
      });
      if (subCuts.length <= 1) continue;

      const kept = subCuts.map((sc, idx) => ({ ...sc, origIdx: idx }));
      let shortened = false;

      while (calcCutsTotalSec(working) > maxSec && kept.length > 1) {
        const currentCutDur = kept.reduce(
          (sum, sc) => sum + Math.max(0, sc.end_sec - sc.start_sec),
          0
        );

        let dropIdx = -1;
        let minWordCount = Infinity;
        for (let k = 0; k < kept.length; k += 1) {
          const pieceDur = Math.max(0, kept[k].end_sec - kept[k].start_sec);
          if (currentCutDur - pieceDur < SHORTEN_MIN_CUT_DURATION_SEC - 1e-6) continue;
          const wc = Array.isArray(kept[k].words) ? kept[k].words.length : 0;
          if (wc < minWordCount) {
            minWordCount = wc;
            dropIdx = k;
          }
        }

        if (dropIdx === -1) break;
        const droppedPiece = kept.splice(dropIdx, 1)[0];
        const savedSec = Math.max(0, droppedPiece.end_sec - droppedPiece.start_sec);
        shortened = true;

        // Reflect saved duration on working[i] temporarily for the loop condition
        const newEnd = round3(Math.max(cut.start_sec + SHORTEN_MIN_CUT_DURATION_SEC, (working[i].end_sec || cut.end_sec) - savedSec));
        working[i] = { ...working[i], end_sec: newEnd };
      }

      if (shortened) {
        const replacementCuts = kept.map((sc, idx) => {
          const scWords = (sc.words || []).map((w) => ({
            start: round3(w.start),
            end: round3(w.end),
            text: w.text,
          }));
          return {
            ...cut,
            id: idx === 0 ? cut.id : `${cut.id}-p${idx + 1}`,
            start_sec: round3(sc.start_sec),
            end_sec: round3(sc.end_sec),
            words: scWords,
            texto: scWords.map((w) => w.text).join(' ').trim(),
          };
        });
        const newTotalForCut = calcCutsTotalSec(replacementCuts);
        working.splice(i, 1, ...replacementCuts);
        i += replacementCuts.length - 1;
        notes.push(
          `Se acortó el corte largo ${cut.id} (${cutDur.toFixed(1)} s → ${newTotalForCut.toFixed(1)} s) eliminando sub-cortes con menos palabras.`
        );
      }
    }
  }

  // Pass 2: Remove whole cuts in order: contexto -> desarrollo -> recurso (lowest score first)
  const removalPriority = ['contexto', 'desarrollo', 'recurso'];

  const canRemoveCut = (cutIdx) => {
    const candidate = working[cutIdx];
    if (!candidate) return false;

    if (coverageMode === 'todo' && !isPhotoCut(candidate)) {
      let clipCount = 0;
      for (const c of working) {
        if (!isPhotoCut(c) && c.clip_index === candidate.clip_index) clipCount += 1;
      }
      if (clipCount <= 1) return false;
    }

    if (
      !isPhotoCut(candidate) &&
      candidate.funcion === 'desarrollo' &&
      clipsWithDesarrollo.has(candidate.clip_index)
    ) {
      let desarrolloForClip = 0;
      for (const c of working) {
        if (!isPhotoCut(c) && c.clip_index === candidate.clip_index && c.funcion === 'desarrollo') {
          desarrolloForClip += 1;
        }
      }
      if (desarrolloForClip <= 1) return false;
    }

    return true;
  };

  while (calcCutsTotalSec(working) > maxSec && working.length > 1) {
    let victimIdx = -1;

    for (const funcName of removalPriority) {
      let lowestScore = Infinity;
      for (let i = 0; i < working.length; i += 1) {
        if (working[i].funcion !== funcName) continue;
        if (!canRemoveCut(i)) continue;
        const score = Number(working[i].puntuacion_interes) || 5;
        if (score < lowestScore) {
          lowestScore = score;
          victimIdx = i;
        }
      }
      if (victimIdx !== -1) break;
    }

    if (victimIdx === -1) break;

    const [removed] = working.splice(victimIdx, 1);
    const motivo = `Recorte de duración (${removed.funcion}, puntuación ${removed.puntuacion_interes ?? 5}/10)`;
    removedCuts.push({ id: removed.id, motivo });
    notes.push(`Se eliminó el corte ${removed.id} (${removed.funcion}): ${motivo}.`);
  }

  const finalTotal = round3(calcCutsTotalSec(working));
  if (durationMode === 'objetivo' && finalTotal < minSec) {
    notes.push(
      `La duración resultante (${finalTotal.toFixed(1)} s) queda por debajo del objetivo (${target} s ±15 %) con el material sólido disponible.`
    );
  }

  return {
    cuts: working,
    duracionTotalSec: finalTotal,
    notes,
    removedCuts,
  };
}

export const PHASE_B_MAX_DISCARD_RATIO = 0.3;

function parseOptionalFiniteNumber(value) {
  if (value === undefined || value === null || value === '') return NaN;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

/**
 * Tolerant deterministic converter from Gemini Phase B segments (`frases` / `recurso`) into `PlanCut[]`.
 * Evaluates every segment, routes empty-ID `funcion: "recurso"` segments through the visual resource path
 * when clip + timestamps are valid, discards invalid entries without aborting the entire script, and
 * returns human-readable Spanish `validationNotes` plus discard metrics for guided Phase B retry.
 */
export function convertPlanSegmentsToCuts({
  segmentos,
  sentencesByClip,
  clipDurations,
  featuredScoresById = new Map(),
  silenceTrimEnabled = true,
  targetDurationSec = 45,
  durationMode = 'objetivo',
  coverageMode = 'principal',
  suggestedMaxSec = 120,
  photoInventory = [],
}) {
  const safeSegmentos = Array.isArray(segmentos) ? segmentos : [];
  const totalSegments = safeSegmentos.length;

  const photoByIndex = new Map();
  for (const entry of Array.isArray(photoInventory) ? photoInventory : []) {
    const idx = Number(entry?.foto_index);
    if (Number.isInteger(idx) && idx >= 0) {
      photoByIndex.set(idx, entry);
    }
  }
  const usedPhotoCuts = new Set();

  // Index every sentence by ID and its position within its clip
  const sentenceLookup = new Map();
  for (const [clipIdx, list] of sentencesByClip.entries()) {
    for (let pos = 0; pos < list.length; pos += 1) {
      sentenceLookup.set(list[pos].id, {
        clipIndex: clipIdx,
        pos,
        sentence: list[pos],
      });
    }
  }

  const rawCuts = [];
  const invalidSegments = [];
  const invalidIdsSet = new Set();
  const validationNotes = [];
  let cutCounter = 1;

  const recordDiscard = ({ index, reason, note, invalidId, tipo, funcion }) => {
    invalidSegments.push({
      index,
      reason,
      invalidId: invalidId ?? null,
      tipo: tipo ?? null,
      funcion: funcion ?? null,
    });
    if (invalidId !== undefined && invalidId !== null) {
      invalidIdsSet.add(String(invalidId));
    }
    if (note) {
      validationNotes.push(note);
    }
  };

  for (let segIdx = 0; segIdx < safeSegmentos.length; segIdx += 1) {
    const seg = safeSegmentos[segIdx];
    const tipo = seg?.tipo;
    const funcion = VALID_FUNCTIONS.has(seg?.funcion) ? seg.funcion : 'desarrollo';
    const motivo = String(seg?.motivo || 'Momento seleccionado').trim();

    if (tipo === 'foto') {
      const rawFotoIdx = seg?.foto_index ?? seg?.imageIndex;
      const fotoIndex =
        rawFotoIdx !== undefined && rawFotoIdx !== null && rawFotoIdx !== ''
          ? Number(rawFotoIdx)
          : NaN;
      const photoEntry =
        Number.isInteger(fotoIndex) && fotoIndex >= 0 ? photoByIndex.get(fotoIndex) : null;

      if (!photoEntry) {
        recordDiscard({
          index: segIdx,
          reason: 'foto_invalida',
          invalidId: Number.isInteger(fotoIndex) ? `F${fotoIndex}` : '',
          note: `Se descartó 1 plano de foto con índice fuera de rango (${String(rawFotoIdx ?? 'vacío')}).`,
          tipo,
          funcion,
        });
        continue;
      }

      if (photoEntry.uso_sugerido === 'descartar') {
        recordDiscard({
          index: segIdx,
          reason: 'foto_invalida',
          invalidId: `F${fotoIndex}`,
          note: `Se descartó 1 plano de la foto F${fotoIndex} porque fue marcada como descartada en el inventario.`,
          tipo,
          funcion,
        });
        continue;
      }

      if (usedPhotoCuts.has(fotoIndex)) {
        recordDiscard({
          index: segIdx,
          reason: 'foto_invalida',
          invalidId: `F${fotoIndex}`,
          note: `Se descartó 1 plano repetido de la foto F${fotoIndex} (máximo 1 uso como plano propio).`,
          tipo,
          funcion,
        });
        continue;
      }

      const rawDur = parseOptionalFiniteNumber(seg?.duracion_sec ?? seg?.hasta ?? seg?.end_sec);
      const clampedDur = round3(
        Math.max(
          PHOTO_CUT_MIN_SEC,
          Math.min(PHOTO_CUT_MAX_SEC, Number.isFinite(rawDur) ? rawDur : 2.0)
        )
      );

      usedPhotoCuts.add(fotoIndex);
      rawCuts.push({
        id: `cut-${String(cutCounter++).padStart(3, '0')}`,
        clip_index: 0,
        imageIndex: fotoIndex,
        start_sec: 0,
        end_sec: clampedDur,
        funcion: funcion === 'cierre' ? 'cierre' : 'recurso',
        motivo,
        texto: '',
        words: [],
        puntuacion_interes: 7,
      });
      continue;
    }

    const startId = String(seg?.desde_frase || '').trim();
    const rawEndId = String(seg?.hasta_frase || '').trim();
    const routeAsRecurso = tipo === 'recurso' || (funcion === 'recurso' && !startId);

    if (routeAsRecurso) {
      const rawClip = seg?.clip_index;
      const clipIndex =
        rawClip !== undefined && rawClip !== null && rawClip !== '' ? Number(rawClip) : NaN;
      const validClip =
        Number.isInteger(clipIndex) && clipIndex >= 0 && clipIndex < clipDurations.length;

      if (!validClip) {
        recordDiscard({
          index: segIdx,
          reason: 'recurso_clip_invalido',
          note: 'Se descartó 1 corte de recurso sin clip válido.',
          tipo,
          funcion,
        });
        continue;
      }

      const clipDur = Math.max(0, Number(clipDurations[clipIndex]) || 0);
      const rawStart = parseOptionalFiniteNumber(seg?.desde ?? seg?.start_sec);
      const rawEnd = parseOptionalFiniteNumber(seg?.hasta ?? seg?.end_sec);

      if (
        clipDur < 0.5 ||
        !Number.isFinite(rawStart) ||
        !Number.isFinite(rawEnd) ||
        rawStart < 0 ||
        rawEnd <= rawStart ||
        rawStart >= clipDur
      ) {
        recordDiscard({
          index: segIdx,
          reason: 'recurso_tiempos_invalidos',
          note: 'Se descartó 1 corte de recurso sin clip o tiempos válidos.',
          tipo,
          funcion,
        });
        continue;
      }

      let startSec = Math.max(0, Math.min(clipDur - 0.5, rawStart));
      let endSec = Math.min(clipDur, rawEnd);

      // Enforce 1..4 s window inside [0, clipDur]
      if (endSec - startSec > RECURSO_MAX_SEC) {
        endSec = startSec + RECURSO_MAX_SEC;
      }
      if (endSec - startSec < RECURSO_MIN_SEC) {
        endSec = Math.min(clipDur, startSec + RECURSO_MIN_SEC);
        if (endSec - startSec < RECURSO_MIN_SEC) {
          startSec = Math.max(0, endSec - RECURSO_MIN_SEC);
        }
      }
      endSec = Math.min(clipDur, endSec);
      if (endSec - startSec < 0.5) {
        recordDiscard({
          index: segIdx,
          reason: 'recurso_duracion_insuficiente',
          note: 'Se descartó 1 corte de recurso sin tiempos válidos suficientes.',
          tipo,
          funcion,
        });
        continue;
      }

      rawCuts.push({
        id: `cut-${String(cutCounter++).padStart(3, '0')}`,
        clip_index: clipIndex,
        start_sec: round3(startSec),
        end_sec: round3(endSec),
        funcion: funcion === 'gancho' || funcion === 'cierre' ? funcion : 'recurso',
        motivo,
        texto: '',
        words: [],
        puntuacion_interes: funcion === 'gancho' ? 8 : 6,
      });
      continue;
    }

    if (tipo === 'frases' || !tipo) {
      if (!startId) {
        recordDiscard({
          index: segIdx,
          reason: 'frase_vacia',
          invalidId: '',
          note: 'Se descartó 1 corte con referencia de frase inválida (ID vacío).',
          tipo,
          funcion,
        });
        continue;
      }

      const endId = rawEndId || startId;
      const startEntry = sentenceLookup.get(startId);
      const endEntry = sentenceLookup.get(endId);

      if (!startEntry) {
        recordDiscard({
          index: segIdx,
          reason: 'frase_inexistente',
          invalidId: startId,
          note: `Se descartó 1 corte con referencia de frase inválida ("${startId}").`,
          tipo,
          funcion,
        });
        continue;
      }
      if (!endEntry) {
        recordDiscard({
          index: segIdx,
          reason: 'frase_inexistente',
          invalidId: endId,
          note: `Se descartó 1 corte con referencia de frase inválida ("${endId}").`,
          tipo,
          funcion,
        });
        continue;
      }
      if (startEntry.clipIndex !== endEntry.clipIndex) {
        recordDiscard({
          index: segIdx,
          reason: 'rango_clips_distintos',
          invalidId: `${startId}→${endId}`,
          note: `Se descartó 1 corte con rango de frases inválido entre clips distintos ("${startId}" → "${endId}").`,
          tipo,
          funcion,
        });
        continue;
      }
      if (endEntry.pos < startEntry.pos) {
        recordDiscard({
          index: segIdx,
          reason: 'rango_invertido',
          invalidId: `${startId}→${endId}`,
          note: `Se descartó 1 corte con rango de frases invertido ("${startId}" → "${endId}").`,
          tipo,
          funcion,
        });
        continue;
      }

      const clipIndex = startEntry.clipIndex;
      const clipSentences = sentencesByClip.get(clipIndex) || [];
      const clipDur = Math.max(
        Number(clipDurations[clipIndex]) || 0,
        endEntry.sentence.end + PHRASE_POST_MARGIN_SEC
      );

      const includedSentences = clipSentences.slice(startEntry.pos, endEntry.pos + 1);
      const includedWords = includedSentences.flatMap((s) => s.words || []);
      if (includedWords.length === 0) {
        recordDiscard({
          index: segIdx,
          reason: 'frase_sin_palabras',
          invalidId: startId,
          note: `Se descartó 1 corte con referencia de frase sin palabras ("${startId}").`,
          tipo,
          funcion,
        });
        continue;
      }

      const prevSentence = startEntry.pos > 0 ? clipSentences[startEntry.pos - 1] : null;
      const nextSentence =
        endEntry.pos + 1 < clipSentences.length ? clipSentences[endEntry.pos + 1] : null;

      // Never invade words of neighboring sentences
      const minAllowedStart = prevSentence ? prevSentence.end : 0;
      const maxAllowedEnd = nextSentence ? Math.min(clipDur, nextSentence.start) : clipDur;

      const firstWordStart = includedWords[0].start;
      const lastWordEnd = includedWords[includedWords.length - 1].end;

      const startSec = round3(
        Math.min(firstWordStart, Math.max(minAllowedStart, firstWordStart - PHRASE_PRE_MARGIN_SEC))
      );
      const endSec = round3(
        Math.max(lastWordEnd, Math.min(maxAllowedEnd, lastWordEnd + PHRASE_POST_MARGIN_SEC))
      );

      if (endSec - startSec < 0.2) {
        recordDiscard({
          index: segIdx,
          reason: 'frase_duracion_insuficiente',
          invalidId: startId,
          note: `Se descartó 1 corte demasiado corto ("${startId}").`,
          tipo,
          funcion,
        });
        continue;
      }

      // Best score among included featured sentences
      let bestScore =
        funcion === 'gancho' || funcion === 'climax' || funcion === 'remate' ? 9 : 7;
      for (const s of includedSentences) {
        const sc = featuredScoresById.get(s.id);
        if (Number.isFinite(sc) && sc > bestScore) {
          bestScore = sc;
        }
      }

      const pieces = silenceTrimEnabled
        ? splitWordsBySilencePauses({
            words: includedWords,
            cutStartSec: startSec,
            cutEndSec: endSec,
            minBoundSec: minAllowedStart,
            maxBoundSec: maxAllowedEnd,
          })
        : [{ start_sec: startSec, end_sec: endSec, words: includedWords }];

      for (const piece of pieces) {
        const pieceWords = piece.words.map((w) => ({
          start: round3(w.start),
          end: round3(w.end),
          text: w.text,
        }));
        rawCuts.push({
          id: `cut-${String(cutCounter++).padStart(3, '0')}`,
          clip_index: clipIndex,
          start_sec: piece.start_sec,
          end_sec: piece.end_sec,
          funcion,
          motivo,
          texto: pieceWords.map((w) => w.text).join(' ').trim(),
          words: pieceWords,
          puntuacion_interes: Math.max(1, Math.min(10, Math.round(bestScore))),
        });
      }
      continue;
    }

    recordDiscard({
      index: segIdx,
      reason: 'tipo_desconocido',
      note: `Se descartó 1 corte con tipo de segmento inválido ("${String(tipo)}").`,
      tipo,
      funcion,
    });
  }

  const discardedCount = invalidSegments.length;
  const discardRatio = totalSegments > 0 ? discardedCount / totalSegments : 1;
  const invalidIds = Array.from(invalidIdsSet);

  if (rawCuts.length === 0) {
    return {
      cortes: [],
      duracionTotalSec: 0,
      guionResultante: '',
      durationNotes: [],
      validationNotes,
      removedCuts: [],
      invalidSegments,
      invalidIds,
      totalSegments,
      discardedCount,
      discardRatio,
    };
  }

  const deduped = deduplicateOverlappingCuts(rawCuts);
  if (deduped.notes.length > 0) {
    validationNotes.push(...deduped.notes);
  }

  const enforced = enforceTargetDuration(deduped.cuts, {
    targetDurationSec,
    durationMode,
    coverageMode,
    suggestedMaxSec,
  });
  const guionResultante = enforced.cuts
    .map((c) => {
      if (c.texto) return c.texto;
      if (isPhotoCut(c)) return `[Foto F${c.imageIndex} · ${(c.end_sec - c.start_sec).toFixed(1)}s]`;
      return `[Recurso visual · ${(c.end_sec - c.start_sec).toFixed(1)}s]`;
    })
    .join('\n');

  return {
    cortes: enforced.cuts,
    duracionTotalSec: enforced.duracionTotalSec,
    guionResultante,
    durationNotes: enforced.notes,
    validationNotes,
    removedCuts: [...deduped.removedCuts, ...enforced.removedCuts],
    invalidSegments,
    invalidIds,
    totalSegments,
    discardedCount,
    discardRatio,
  };
}

/**
 * Executes Phase B script generation with tolerant validation and 1 guided retry
 * whenever > 30% of segments are discarded, the resulting script is empty,
 * or `coverageMode === "todo"` leaves useful non-discarded clips uncovered.
 * If clips remain uncovered after retry in `coverageMode === "todo"`, inserts
 * 1 deterministic cut per missing clip at its chronological position.
 */
export async function runPhaseBWithValidationRetry({
  runPhaseB,
  sentencesByClip,
  clipDurations,
  featuredScoresById = new Map(),
  silenceTrimEnabled = true,
  targetDurationSec = 45,
  durationMode = 'objetivo',
  coverageMode = 'principal',
  suggestedMaxSec = 120,
  ordenClips = null,
  clipLogsByIndex = null,
  baseFeedback = null,
  photoInventory = [],
}) {
  const normalizedDurationMode = normalizeDurationMode(durationMode, 'objetivo');
  const normalizedCoverageMode = normalizeCoverageMode(coverageMode, 'principal');

  const executeAndValidate = async (feedback) => {
    const phaseBResult = await runPhaseB(feedback);
    const clipsDescartados = normalizeDiscardedClips(
      phaseBResult?.clips_descartados,
      clipDurations.length
    );
    const converted = convertPlanSegmentsToCuts({
      segmentos: phaseBResult?.segmentos,
      sentencesByClip,
      clipDurations,
      featuredScoresById,
      silenceTrimEnabled,
      targetDurationSec,
      durationMode: normalizedDurationMode,
      coverageMode: normalizedCoverageMode,
      suggestedMaxSec,
      photoInventory,
    });
    const uncoveredClips =
      normalizedCoverageMode === 'todo'
        ? computeUncoveredClips({
            ordenClips,
            clipLogsByIndex,
            sentencesByClip,
            clipDurations,
            cortes: converted.cortes,
            clipsDescartados,
          })
        : [];
    return { phaseBResult, converted, clipsDescartados, uncoveredClips };
  };

  const finalizeWithCoverageFallback = (attempt, validationRetried) => {
    let { converted } = attempt;
    const { phaseBResult, clipsDescartados, uncoveredClips } = attempt;

    if (normalizedCoverageMode === 'todo' && uncoveredClips.length > 0) {
      const filled = fillUncoveredClipsDeterministically({
        uncoveredClips,
        ordenClips,
        clipLogsByIndex,
        sentencesByClip,
        clipDurations,
        featuredScoresById,
        cortes: converted.cortes,
      });
      const enforced = enforceTargetDuration(filled.cuts, {
        targetDurationSec,
        durationMode: normalizedDurationMode,
        coverageMode: normalizedCoverageMode,
        suggestedMaxSec,
      });
      const guionResultante = enforced.cuts
        .map((c) => {
          if (c.texto) return c.texto;
          if (isPhotoCut(c)) return `[Foto F${c.imageIndex} · ${(c.end_sec - c.start_sec).toFixed(1)}s]`;
          return `[Recurso visual · ${(c.end_sec - c.start_sec).toFixed(1)}s]`;
        })
        .join('\n');
      converted = {
        ...converted,
        cortes: enforced.cuts,
        duracionTotalSec: enforced.duracionTotalSec,
        guionResultante,
        validationNotes: [...(converted.validationNotes || []), ...filled.notes],
        durationNotes: [...(converted.durationNotes || []), ...enforced.notes],
        removedCuts: [...(converted.removedCuts || []), ...enforced.removedCuts],
      };
    }

    return {
      phaseBResult,
      converted,
      clipsDescartados,
      validationRetried,
    };
  };

  const first = await executeAndValidate(baseFeedback);
  const needsInvalidRetry =
    first.converted.cortes.length === 0 ||
    first.converted.discardRatio > PHASE_B_MAX_DISCARD_RATIO;
  const needsCoverageRetry =
    normalizedCoverageMode === 'todo' && first.uncoveredClips.length > 0;

  if (!needsInvalidRetry && !needsCoverageRetry) {
    return finalizeWithCoverageFallback(first, false);
  }

  const problemas = [...(Array.isArray(baseFeedback?.problemas) ? baseFeedback.problemas : [])];
  const cambios = [...(Array.isArray(baseFeedback?.cambios) ? baseFeedback.cambios : [])];

  if (needsInvalidRetry) {
    const invalidIdsText =
      first.converted.invalidIds.length > 0
        ? first.converted.invalidIds
            .map((id) => (id === '' ? '"" (vacío)' : `"${id}"`))
            .join(', ')
        : '(sin IDs válidos o recursos sin clip/tiempos)';
    problemas.push(
      `Se descartaron ${first.converted.discardedCount} de ${first.converted.totalSegments} cortes por referencias inválidas. IDs inválidos detectados: ${invalidIdsText}.`
    );
    cambios.push(
      'Usa solo los IDs C{clip}-F{nnn} proporcionados en la lista de frases, o funcion "recurso" (tipo "recurso") con clip_index, desde y hasta válidos (1-4 s).'
    );
  }

  if (needsCoverageRetry) {
    const missingSummary = first.uncoveredClips
      .map((u) => `${u.clipLabel} (${u.resumen})`)
      .join(', ');
    problemas.push(`Faltan estos clips: ${missingSummary}`);
    cambios.push(
      'Incluye al menos 1 segmento (frases o recurso) para cada clip faltante en su orden cronológico, o justifica su omisión en clips_descartados solo si no tiene frases ni momentos con calidad "ok".'
    );
  }

  const second = await executeAndValidate({ problemas, cambios });

  if (second.converted.cortes.length === 0 && second.uncoveredClips.length === 0) {
    const invalidCount =
      second.converted.discardedCount > 0
        ? second.converted.discardedCount
        : first.converted.discardedCount;
    throw new Error(
      `[Análisis IA] Gemini no devolvió un guion válido tras 2 intentos (${invalidCount} cortes inválidos).`
    );
  }

  const finalized = finalizeWithCoverageFallback(second, true);
  if (finalized.converted.cortes.length === 0) {
    const invalidCount =
      second.converted.discardedCount > 0
        ? second.converted.discardedCount
        : first.converted.discardedCount;
    throw new Error(
      `[Análisis IA] Gemini no devolvió un guion válido tras 2 intentos (${invalidCount} cortes inválidos).`
    );
  }

  return finalized;
}

/**
 * Maps Phase B overlay proposals referencing `anchor_frase` (`C{clip}-F{nnn}`)
 * onto concrete spoken `PlanCut` IDs with `offsetSec` inside the matched cut.
 */
function extractPhotoOverlayIndex(ov) {
  const hasImageIndex =
    ov?.imageIndex !== undefined && ov?.imageIndex !== null && ov?.imageIndex !== '';
  const hasFotoIndex =
    ov?.foto_index !== undefined && ov?.foto_index !== null && ov?.foto_index !== '';
  if (!hasImageIndex && !hasFotoIndex) {
    return { isPhotoOverlay: false, photoIndex: NaN };
  }
  const raw = hasImageIndex ? ov.imageIndex : ov.foto_index;
  return { isPhotoOverlay: true, photoIndex: Number(raw) };
}

function buildMappedOverlayEntry({ raw, id, anchorCutId, offsetSec, photoByIndex }) {
  const { isPhotoOverlay, photoIndex } = extractPhotoOverlayIndex(raw);
  if (isPhotoOverlay) {
    const photoEntry =
      Number.isInteger(photoIndex) && photoIndex >= 0 ? photoByIndex.get(photoIndex) : null;
    const rawDur = parseOptionalFiniteNumber(raw.duracion_sec);
    const fallbackRangeDur =
      Number.isFinite(Number(raw.start_sec)) &&
      Number.isFinite(Number(raw.end_sec)) &&
      Number(raw.end_sec) > Number(raw.start_sec)
        ? Number(raw.end_sec) - Number(raw.start_sec)
        : NaN;
    const effectiveDur = Number.isFinite(rawDur)
      ? rawDur
      : Number.isFinite(fallbackRangeDur)
      ? fallbackRangeDur
      : 2.5;
    const clampedDur = round3(
      Math.max(PHOTO_OVERLAY_MIN_SEC, Math.min(PHOTO_OVERLAY_MAX_SEC, effectiveDur))
    );
    const rawEncuadre = parseOptionalFiniteNumber(raw.encuadreX);
    const resolvedEncuadre = Number.isFinite(rawEncuadre)
      ? rawEncuadre
      : Number.isFinite(Number(photoEntry?.encuadreX))
      ? Number(photoEntry.encuadreX)
      : undefined;

    return {
      id,
      anchorCutId,
      clip_index: 0,
      imageIndex: photoIndex,
      start_sec: 0,
      end_sec: clampedDur,
      ...(Number.isFinite(rawDur) ? { duracion_sec: rawDur } : {}),
      offsetSec,
      motivo: String(raw.motivo || 'Foto recurso').trim(),
      ...(resolvedEncuadre !== undefined ? { encuadreX: resolvedEncuadre } : {}),
    };
  }

  return {
    id,
    anchorCutId,
    clip_index: Number(raw.clip_index),
    start_sec: Number(raw.start_sec),
    end_sec: Number(raw.end_sec),
    offsetSec,
    motivo: String(raw.motivo || 'Plano recurso').trim(),
    encuadreX: Number.isFinite(Number(raw.encuadreX)) ? Number(raw.encuadreX) : 0.5,
  };
}

/**
 * Maps Phase B overlay proposals referencing `anchor_frase` (`C{clip}-F{nnn}`)
 * onto concrete spoken `PlanCut` IDs with `offsetSec` inside the matched cut.
 */
export function mapPhaseBOverlaysToCuts({
  rawOverlays,
  cortes,
  sentencesByClip,
  photoInventory = [],
}) {
  const safeRaw = Array.isArray(rawOverlays) ? rawOverlays : [];
  const safeCuts = Array.isArray(cortes) ? cortes : [];
  const notes = [];

  if (safeRaw.length === 0) {
    return { mappedOverlays: [], notes };
  }

  const photoByIndex = new Map();
  for (const entry of Array.isArray(photoInventory) ? photoInventory : []) {
    const idx = Number(entry?.foto_index);
    if (Number.isInteger(idx) && idx >= 0) {
      photoByIndex.set(idx, entry);
    }
  }

  const sentenceById = new Map();
  if (sentencesByClip instanceof Map) {
    for (const [clipIdx, list] of sentencesByClip.entries()) {
      for (const s of list || []) {
        if (s?.id) {
          sentenceById.set(String(s.id).trim(), {
            clipIndex: clipIdx,
            sentence: s,
          });
        }
      }
    }
  }

  const cutById = new Map(safeCuts.map((c) => [c.id, c]));
  const mappedOverlays = [];

  for (let i = 0; i < safeRaw.length; i += 1) {
    const raw = safeRaw[i];
    if (!raw || typeof raw !== 'object') continue;

    // Direct anchorCutId already resolved
    if (typeof raw.anchorCutId === 'string' && cutById.has(raw.anchorCutId)) {
      mappedOverlays.push(
        buildMappedOverlayEntry({
          raw,
          id: raw.id || `ov-${String(mappedOverlays.length + 1).padStart(3, '0')}`,
          anchorCutId: raw.anchorCutId,
          offsetSec: round3(Math.max(0, Number(raw.offsetSec ?? raw.offset_sec) || 0)),
          photoByIndex,
        })
      );
      continue;
    }

    const phraseId = String(raw.anchor_frase || '').trim();
    const sentenceEntry = phraseId ? sentenceById.get(phraseId) : null;
    if (!sentenceEntry) {
      notes.push(
        `Se descartó 1 overlay porque la frase ancla (${phraseId || 'vacía'}) no existe en la transcripción.`
      );
      continue;
    }

    const reqOffset = Math.max(0, Number(raw.offset_sec ?? raw.offsetSec) || 0);
    const targetClipSec = sentenceEntry.sentence.start + reqOffset;

    const spokenCandidates = safeCuts.filter(
      (c) =>
        !isPhotoCut(c) &&
        c.funcion !== 'recurso' &&
        c.clip_index === sentenceEntry.clipIndex &&
        c.end_sec > sentenceEntry.sentence.start - 0.3 &&
        c.start_sec < sentenceEntry.sentence.end + 0.3
    );

    if (spokenCandidates.length === 0) {
      // Relocate overlay to nearest preserved spoken cut of the same clip_index where it fits
      const { isPhotoOverlay } = extractPhotoOverlayIndex(raw);
      const rawPhotoDur = parseOptionalFiniteNumber(raw.duracion_sec);
      const ovDur = isPhotoOverlay
        ? round3(
            Math.max(
              PHOTO_OVERLAY_MIN_SEC,
              Math.min(
                PHOTO_OVERLAY_MAX_SEC,
                Number.isFinite(rawPhotoDur)
                  ? rawPhotoDur
                  : Number.isFinite(Number(raw.end_sec) - Number(raw.start_sec)) &&
                    Number(raw.end_sec) > Number(raw.start_sec)
                  ? Number(raw.end_sec) - Number(raw.start_sec)
                  : 2.5
              )
            )
          )
        : round3((Number(raw.end_sec) || 0) - (Number(raw.start_sec) || 0));

      const sameClipSpokenCuts = safeCuts.filter(
        (c) => !isPhotoCut(c) && c.funcion !== 'recurso' && c.clip_index === sentenceEntry.clipIndex
      );

      const fittingCuts = sameClipSpokenCuts
        .map((c) => {
          const cutDur = Math.max(0, (Number(c.end_sec) || 0) - (Number(c.start_sec) || 0));
          const minOff = c.funcion === 'gancho' ? OVERLAY_GANCHO_SAFE_START_SEC : 0;
          const fitsBounds = ovDur > 0 && cutDur - minOff >= ovDur - 1e-6;
          const fitsCoverage = ovDur <= cutDur * OVERLAY_MAX_ANCHOR_COVERAGE_RATIO + 1e-6;
          const midSec = ((Number(c.start_sec) || 0) + (Number(c.end_sec) || 0)) / 2;
          return {
            cut: c,
            cutDur,
            minOff,
            fitsBounds,
            fitsCoverage,
            distance: Math.abs(midSec - targetClipSec),
          };
        })
        .filter((entry) => entry.fitsBounds);

      // Prefer cuts that also satisfy the 70% max coverage rule, then nearest in source time
      fittingCuts.sort((a, b) => {
        if (a.fitsCoverage !== b.fitsCoverage) return a.fitsCoverage ? -1 : 1;
        return a.distance - b.distance;
      });

      if (fittingCuts.length === 0) {
        notes.push(
          `Se descartó 1 overlay porque la frase ancla (${phraseId}) no quedó incluida en ningún corte hablado y el clip C${sentenceEntry.clipIndex + 1} no conserva ningún corte donde quepa.`
        );
        continue;
      }

      const relocated = fittingCuts[0];
      const maxOff = Math.max(relocated.minOff, relocated.cutDur - ovDur);
      const rawLocalOffset = Math.max(0, targetClipSec - (Number(relocated.cut.start_sec) || 0));
      const clampedOffset = round3(Math.max(relocated.minOff, Math.min(maxOff, rawLocalOffset)));

      mappedOverlays.push(
        buildMappedOverlayEntry({
          raw,
          id: raw.id || `ov-${String(mappedOverlays.length + 1).padStart(3, '0')}`,
          anchorCutId: relocated.cut.id,
          offsetSec: clampedOffset,
          photoByIndex,
        })
      );
      notes.push(
        `Se reubicó 1 overlay de la frase ${phraseId} al corte ${relocated.cut.id} (clip C${sentenceEntry.clipIndex + 1}).`
      );
      continue;
    }

    // Prefer the sub-cut whose range contains targetClipSec, or nearest overlap
    let matchedCut = spokenCandidates.find(
      (c) => targetClipSec >= c.start_sec - 0.05 && targetClipSec <= c.end_sec + 0.05
    );
    if (!matchedCut) {
      matchedCut = spokenCandidates[0];
    }

    const localOffset = round3(Math.max(0, targetClipSec - matchedCut.start_sec));
    mappedOverlays.push(
      buildMappedOverlayEntry({
        raw,
        id: raw.id || `ov-${String(mappedOverlays.length + 1).padStart(3, '0')}`,
        anchorCutId: matchedCut.id,
        offsetSec: localOffset,
        photoByIndex,
      })
    );
  }

  return { mappedOverlays, notes };
}

/**
 * Validates B-roll overlays (video or project photo) against all editorial/technical constraints:
 * 1. Duration strictly 1.5..5.0 s for video (1.5..4.0 s clamped for photos), inside source limits and anchor cut limits.
 * 2. Never during the first 1.5 s of a "gancho" cut (speaker face must be visible).
 * 3. Total overlay coverage on an anchor cut <= 70 % of that cut's duration.
 * 4. No overlaps between overlays on the same anchor cut.
 * 5. Density cap by setting: baja (max 1 per 20 s), media (1 per 10 s), alta (1 per 6 s).
 * 6. Photo overlays: valid photo in inventory (not discarded), max 1 overlay per photo, encuadreX fallback from inventory.
 */
export function validateAndFilterOverlays({
  overlays,
  cortes,
  clipDurations = [],
  brollDensity = 'media',
  voiceoverBrollEnabled = true,
  photoInventory = [],
}) {
  if (!voiceoverBrollEnabled) {
    return { overlays: [], notas: [] };
  }

  const rawList = Array.isArray(overlays) ? overlays : [];
  const safeCuts = Array.isArray(cortes) ? cortes : [];
  if (rawList.length === 0 || safeCuts.length === 0) {
    return { overlays: [], notas: [] };
  }

  const photoByIndex = new Map();
  for (const entry of Array.isArray(photoInventory) ? photoInventory : []) {
    const idx = Number(entry?.foto_index);
    if (Number.isInteger(idx) && idx >= 0) {
      photoByIndex.set(idx, entry);
    }
  }
  const usedPhotoOverlays = new Set();

  const densityKey = normalizeBrollDensity(brollDensity, 'media');
  const densityWindowSec = OVERLAY_DENSITY_WINDOWS_SEC[densityKey] || 10;

  const cutInfoById = new Map();
  let timelineCursor = 0;
  for (let i = 0; i < safeCuts.length; i += 1) {
    const cut = safeCuts[i];
    const startSec = Number(cut.start_sec) || 0;
    const endSec = Number(cut.end_sec) || 0;
    const dur = Math.max(0, endSec - startSec);
    cutInfoById.set(cut.id, {
      index: i,
      cut,
      durationSec: dur,
      timelineStartSec: timelineCursor,
    });
    timelineCursor += dur;
  }

  // Evaluate in timeline order when anchor cuts exist
  const indexed = rawList.map((ov, idx) => {
    const info = cutInfoById.get(ov?.anchorCutId);
    const offsetSec = Number(ov?.offsetSec ?? ov?.offset_sec);
    return {
      ov,
      originalIndex: idx,
      cutIndex: info ? info.index : Number.MAX_SAFE_INTEGER,
      offsetSort: Number.isFinite(offsetSec) ? offsetSec : 0,
    };
  });
  indexed.sort((a, b) => a.cutIndex - b.cutIndex || a.offsetSort - b.offsetSort || a.originalIndex - b.originalIndex);

  const accepted = [];
  const notas = [];
  const intervalsByCutId = new Map();
  const coverageUsedByCutId = new Map();
  const acceptedTimelineStarts = [];

  for (const { ov } of indexed) {
    if (!ov || typeof ov !== 'object') continue;

    const cutInfo = cutInfoById.get(ov.anchorCutId);
    if (!cutInfo) {
      notas.push(`Se descartó 1 overlay por referenciar un corte ancla inexistente (${String(ov.anchorCutId || 'vacío')}).`);
      continue;
    }

    const anchorCut = cutInfo.cut;
    if (anchorCut.funcion === 'recurso' || isPhotoCut(anchorCut)) {
      notas.push(`Se descartó 1 overlay porque el corte ancla (${anchorCut.id}) es un plano recurso sin voz.`);
      continue;
    }

    const { isPhotoOverlay, photoIndex } = extractPhotoOverlayIndex(ov);
    const offsetSec = Number(ov.offsetSec ?? ov.offset_sec);

    let clipIndex = 0;
    let startSec = 0;
    let endSec = 0;
    let ovDur = 0;
    let photoEntry = null;

    if (isPhotoOverlay) {
      photoEntry =
        Number.isInteger(photoIndex) && photoIndex >= 0 ? photoByIndex.get(photoIndex) : null;
      if (!photoEntry) {
        notas.push(
          `Se descartó 1 overlay de foto en ${anchorCut.id} por índice de foto fuera de rango (${String(
            ov.imageIndex ?? ov.foto_index
          )}).`
        );
        continue;
      }
      if (photoEntry.uso_sugerido === 'descartar') {
        notas.push(
          `Se descartó 1 overlay de la foto F${photoIndex} en ${anchorCut.id} porque la foto está marcada como descartada.`
        );
        continue;
      }
      if (usedPhotoOverlays.has(photoIndex)) {
        notas.push(
          `Se descartó 1 overlay repetido de la foto F${photoIndex} en ${anchorCut.id} (máximo 1 overlay por foto).`
        );
        continue;
      }

      const rawDur = parseOptionalFiniteNumber(ov.duracion_sec);
      const rawRangeDur =
        Number.isFinite(Number(ov.start_sec)) &&
        Number.isFinite(Number(ov.end_sec)) &&
        Number(ov.end_sec) > Number(ov.start_sec)
          ? Number(ov.end_sec) - Number(ov.start_sec)
          : NaN;
      const baseDur = Number.isFinite(rawDur) ? rawDur : rawRangeDur;

      if (!Number.isFinite(baseDur) || !Number.isFinite(offsetSec)) {
        notas.push(`Se descartó 1 overlay de foto en ${anchorCut.id} por tiempos no numéricos.`);
        continue;
      }

      ovDur = round3(
        Math.max(PHOTO_OVERLAY_MIN_SEC, Math.min(PHOTO_OVERLAY_MAX_SEC, baseDur))
      );
      startSec = 0;
      endSec = ovDur;
      clipIndex = 0;
    } else {
      clipIndex = Number(ov.clip_index);
      if (!Number.isInteger(clipIndex) || clipIndex < 0 || (clipDurations.length > 0 && clipIndex >= clipDurations.length)) {
        notas.push(`Se descartó 1 overlay en ${anchorCut.id} por clip recurso inválido (${String(ov.clip_index)}).`);
        continue;
      }

      startSec = Number(ov.start_sec);
      endSec = Number(ov.end_sec);

      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || !Number.isFinite(offsetSec)) {
        notas.push(`Se descartó 1 overlay en ${anchorCut.id} por tiempos no numéricos.`);
        continue;
      }

      const clipDur = clipDurations.length > 0 ? Math.max(0, Number(clipDurations[clipIndex]) || 0) : Infinity;
      if (startSec < -1e-6 || endSec <= startSec || (Number.isFinite(clipDur) && clipDur > 0 && endSec > clipDur + 1e-6)) {
        notas.push(
          `Se descartó 1 overlay en ${anchorCut.id} porque su tramo (${startSec.toFixed(1)}–${endSec.toFixed(1)} s) sale del clip ${clipIndex + 1}.`
        );
        continue;
      }

      ovDur = round3(endSec - startSec);
      if (ovDur < OVERLAY_MIN_SEC - 1e-6 || ovDur > OVERLAY_MAX_SEC + 1e-6) {
        notas.push(
          `Se descartó 1 overlay en ${anchorCut.id} por duración fuera de rango (${ovDur.toFixed(1)} s; permitido ${OVERLAY_MIN_SEC}–${OVERLAY_MAX_SEC} s).`
        );
        continue;
      }
    }

    const anchorDur = cutInfo.durationSec;
    if (offsetSec < -1e-6 || offsetSec + ovDur > anchorDur + 1e-6) {
      notas.push(
        `Se descartó 1 overlay en ${anchorCut.id} porque excede los límites del corte ancla (${offsetSec.toFixed(1)}+${ovDur.toFixed(1)} s > ${anchorDur.toFixed(1)} s).`
      );
      continue;
    }

    if (anchorCut.funcion === 'gancho' && offsetSec < OVERLAY_GANCHO_SAFE_START_SEC - 1e-6) {
      notas.push(
        `Se descartó 1 overlay en el gancho (${anchorCut.id}) por empezar antes de 1.5 s (${offsetSec.toFixed(1)} s).`
      );
      continue;
    }

    const priorCoverage = coverageUsedByCutId.get(anchorCut.id) || 0;
    const maxCoverage = anchorDur * OVERLAY_MAX_ANCHOR_COVERAGE_RATIO;
    if (priorCoverage + ovDur > maxCoverage + 1e-6) {
      notas.push(
        `Se descartó 1 overlay en ${anchorCut.id} porque superaría el 70 % de cobertura del corte ancla.`
      );
      continue;
    }

    const existingIntervals = intervalsByCutId.get(anchorCut.id) || [];
    const safeOffset = round3(Math.max(0, offsetSec));
    const ovEndInCut = round3(safeOffset + ovDur);
    const hasOverlap = existingIntervals.some(
      ([exStart, exEnd]) => safeOffset < exEnd - 1e-6 && exStart < ovEndInCut - 1e-6
    );
    if (hasOverlap) {
      notas.push(
        `Se descartó 1 overlay en ${anchorCut.id} por solaparse con otro recurso en el mismo tramo.`
      );
      continue;
    }

    const timelineStart = round3(cutInfo.timelineStartSec + safeOffset);
    const violatesDensity = acceptedTimelineStarts.some(
      (prevStart) => Math.abs(timelineStart - prevStart) < densityWindowSec - 1e-6
    );
    if (violatesDensity) {
      notas.push(
        `Se descartó 1 overlay en ${anchorCut.id} por superar la densidad "${densityKey}" (máx. 1 cada ${densityWindowSec} s).`
      );
      continue;
    }

    const rawEncuadre = parseOptionalFiniteNumber(ov.encuadreX);
    const fallbackEncuadre =
      isPhotoOverlay && Number.isFinite(Number(photoEntry?.encuadreX))
        ? Number(photoEntry.encuadreX)
        : 0.5;
    const encuadreX = Number.isFinite(rawEncuadre)
      ? round3(Math.max(0, Math.min(1, rawEncuadre)))
      : round3(Math.max(0, Math.min(1, fallbackEncuadre)));
    const cleanId =
      typeof ov.id === 'string' && ov.id.trim()
        ? ov.id.trim()
        : `ov-${String(accepted.length + 1).padStart(3, '0')}`;

    accepted.push({
      id: cleanId,
      anchorCutId: anchorCut.id,
      clip_index: clipIndex,
      ...(isPhotoOverlay ? { imageIndex: photoIndex } : {}),
      start_sec: round3(Math.max(0, startSec)),
      end_sec: round3(endSec),
      offsetSec: safeOffset,
      motivo: String(ov.motivo || (isPhotoOverlay ? 'Foto recurso' : 'Plano recurso')).trim(),
      encuadreX,
    });

    if (isPhotoOverlay) {
      usedPhotoOverlays.add(photoIndex);
    }
    existingIntervals.push([safeOffset, ovEndInCut]);
    intervalsByCutId.set(anchorCut.id, existingIntervals);
    coverageUsedByCutId.set(anchorCut.id, priorCoverage + ovDur);
    acceptedTimelineStarts.push(timelineStart);
  }

  return { overlays: accepted, notas };
}

// ---------- Phase C: Script Coherence Review ----------

export async function runPhaseCScriptReview({
  apiKey,
  model,
  cortes,
  guionResultante,
  ordenClips = null,
  clipLogsByIndex = null,
}) {
  const timelineSummary = cortes
    .map((c, idx) => {
      const dur = (c.end_sec - c.start_sec).toFixed(1);
      if (isPhotoCut(c)) {
        return `${idx + 1}. [${c.funcion.toUpperCase()} · ${dur}s · Foto F${c.imageIndex}] [Foto: ${c.motivo}]`;
      }
      const body = c.texto ? `"${c.texto}"` : `[Plano visual sin voz: ${c.motivo}]`;
      return `${idx + 1}. [${c.funcion.toUpperCase()} · ${dur}s · Clip ${c.clip_index + 1}] ${body}`;
    })
    .join('\n');

  const usedClipSet = new Set(
    (Array.isArray(cortes) ? cortes : []).filter((c) => !isPhotoCut(c)).map((c) => c.clip_index)
  );
  const clipIndices =
    Array.isArray(ordenClips) && ordenClips.length > 0
      ? ordenClips
      : clipLogsByIndex instanceof Map
      ? Array.from(clipLogsByIndex.keys())
      : [];

  const clipsCoverageBlock =
    clipIndices.length > 0 && clipLogsByIndex instanceof Map
      ? `\nClips grabados del día (usados vs sin usar):\n${clipIndices
          .map((clipIdx) => {
            const log = clipLogsByIndex.get(clipIdx) || {};
            const status = usedClipSet.has(clipIdx) ? 'USADO' : 'SIN USAR';
            return `- C${clipIdx + 1} [${status}] · Lugar: ${log.lugar || 'desconocido'} · Resumen: ${log.resumen || 'Sin resumen'}`;
          })
          .join('\n')}\n`
      : '';

  const prompt = `Revisa este guion de montaje final para un vídeo vertical de TikTok/Reels:

Cortes en orden de montaje:
${timelineSummary}
${clipsCoverageBlock}
Guion resultante completo:
${guionResultante}

Responde con honestidad editorial a estas cuatro preguntas:
1. ¿Se entiende como historia completa para alguien que no estuvo allí?
2. ¿El gancho de los primeros segundos engancha de verdad?
3. ¿Hay saltos sin sentido o frases que dependen de algo que se cortó?
4. ¿Falta algún lugar o momento importante del día?

Devuelve JSON con:
- coherente: true si funciona bien tal cual; false si hay fallos narrativos claros.
- problemas: lista breve de problemas encontrados (vacía si todo está bien).
- cambios: lista breve de mejoras concretas si coherente es false.`;

  return callGeminiGenerateContent({
    apiKey,
    model,
    systemInstruction:
      'Eres director de montaje exigente. Detectas saltos narrativos, frases huérfanas, lugares omitidos y ganchos flojos. Sé conciso y constructivo.',
    parts: [{ text: prompt }],
    responseSchema: PHASE_C_SCHEMA,
    mediaResolution: 'MEDIA_RESOLUTION_LOW',
  });
}

// ---------- Full Orchestrator (shared by worker/cloud-worker.mjs and worker/pc-worker.mjs) ----------

export async function analyzeCloudJob({
  manifest,
  sourcePaths,
  workDir,
  apiKey,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = resolveFfprobeBin(ffmpegBin),
  pythonBin = process.env.AUTOCUT_PYTHON_BIN || 'python3',
  transcribeScriptPath,
  whisperModel = 'small',
  whisperDevice = normalizeWhisperDevice(process.env.WHISPER_DEVICE, 'cpu'),
  whisperComputeType = '',
  getCachedTranscript,
  saveCachedTranscript,
  onProgress,
  onWhisperFallbackCpu,
  onWhisperDevice,
  whisperEnv,
  preparedImages = [],
  imageNotes = [],
}) {
  if (!apiKey) {
    throw new Error(
      '[Análisis IA] Falta la clave GEMINI_API_KEY (configúrala en worker/.env.local o en GitHub Secrets).'
    );
  }

  const options = manifest.options || {};
  const model = sanitizeModelName(options.model || process.env.GEMINI_MODEL || 'gemini-3.8-flash');
  const stylePreset = options.stylePreset || 'funny_jumpcut';
  const customInstruction = String(options.customInstruction || '').trim();
  const durationMode = normalizeDurationMode(options.durationMode, 'objetivo');
  const coverageMode = normalizeCoverageMode(options.coverageMode, 'principal');
  const transcriptionVocabulary = normalizeTranscriptionVocabulary(options.transcriptionVocabulary);
  const targetDurationSec = Math.max(15, Math.min(300, Number(options.targetDurationSec) || 45));
  const silenceTrimEnabled = options.silenceTrimEnabled !== false;
  const voiceoverBrollEnabled = options.voiceoverBrollEnabled !== false;
  const brollDensity = normalizeBrollDensity(options.brollDensity, 'media');
  const clipCount = sourcePaths.length;

  const report = async (stage, progress) => {
    if (onProgress) {
      await onProgress({ stage, progress: Math.max(0, Math.min(100, Math.round(progress))) });
    }
  };

  // 1. Probe metadata (duration + creation date) for chronological ordering
  const clipInfos = [];
  const clipDurations = [];
  const clipHasAudio = [];

  for (let i = 0; i < clipCount; i += 1) {
    const info = await probeClipMediaInfo(ffprobeBin, sourcePaths[i]);
    const hasAudio = await fileHasAudioStream(ffmpegBin, sourcePaths[i]);
    clipInfos.push({
      originalIndex: i,
      durationSec: info.durationSec,
      creationTimeIso: info.creationTimeIso,
      creationTimeMs: info.creationTimeMs,
    });
    clipDurations.push(info.durationSec);
    clipHasAudio.push(hasAudio);
  }

  const ordenClips = sortClipsChronologically(clipInfos);

  // 2. Transcription stage (20..55) with Drive cache lookup/save
  await report('transcripcion', 22);
  const sentencesByClip = new Map();
  const transcriptCacheOptions = {
    vocab: transcriptionVocabulary,
    whisperModel,
  };

  for (let i = 0; i < clipCount; i += 1) {
    const srcMeta = manifest.sourceFiles?.[i] || {};
    let transcript = null;

    if (getCachedTranscript && srcMeta.driveFileId) {
      transcript = await getCachedTranscript(
        srcMeta.driveFileId,
        srcMeta.modifiedTime || '',
        transcriptCacheOptions
      );
    }

    if (!transcript) {
      if (!clipHasAudio[i]) {
        transcript = { duration: clipDurations[i], language: 'es', segments: [] };
      } else {
        const wavPath = path.join(workDir, `audio_${String(i).padStart(3, '0')}.wav`);
        const jsonPath = path.join(workDir, `transcript_${String(i).padStart(3, '0')}.json`);
        await extractAudioWavForWhisper(ffmpegBin, sourcePaths[i], wavPath);
        transcript = await runWhisperTranscription({
          pythonBin,
          scriptPath: transcribeScriptPath,
          wavPath,
          outJsonPath: jsonPath,
          whisperModel,
          whisperDevice,
          whisperComputeType,
          lang: 'es',
          vocab: transcriptionVocabulary,
          onWhisperFallbackCpu,
          onWhisperDevice,
          env: whisperEnv,
        });
        await fsp.rm(wavPath, { force: true }).catch(() => {});
      }

      if (saveCachedTranscript && srcMeta.driveFileId) {
        await saveCachedTranscript(
          srcMeta.driveFileId,
          srcMeta.modifiedTime || '',
          transcript,
          transcriptCacheOptions
        );
      }
    }

    if ((!clipDurations[i] || clipDurations[i] <= 0) && Number(transcript?.duration) > 0) {
      clipDurations[i] = round3(transcript.duration);
    }

    const sentences = splitTranscriptIntoSentences(transcript, i);
    sentencesByClip.set(i, sentences);

    const pct = 22 + Math.round(((i + 1) / clipCount) * 33);
    await report('transcripcion', pct);
  }

  const suggestedMaxSec = computeSuggestedMaxSec(sentencesByClip);

  // 3. Vision stage — Phase A per clip (55..80)
  await report('vision', 56);
  const clipLogsByIndex = new Map();
  const featuredScoresById = new Map();

  for (let i = 0; i < clipCount; i += 1) {
    const proxyPath = path.join(workDir, `proxy_${String(i).padStart(3, '0')}.mp4`);
    let uploadedFile = null;

    try {
      await createGeminiProxyVideo(ffmpegBin, sourcePaths[i], proxyPath, clipHasAudio[i]);
      uploadedFile = await uploadProxyToGeminiFilesApi(
        apiKey,
        proxyPath,
        `autocut_clip_${String(i + 1).padStart(2, '0')}`
      );
      const clipLog = await runPhaseAClipLog({
        apiKey,
        model,
        clipIndex: i,
        durationSec: clipDurations[i] || 10,
        fileUri: uploadedFile.uri,
        sentences: sentencesByClip.get(i) || [],
        voiceoverBrollEnabled,
      });
      clipLogsByIndex.set(i, clipLog);

      if (Array.isArray(clipLog?.frases_destacadas)) {
        for (const f of clipLog.frases_destacadas) {
          const id = String(f?.id_frase || '').trim();
          const score = Number(f?.puntuacion);
          if (id && Number.isFinite(score)) {
            featuredScoresById.set(id, Math.max(1, Math.min(10, Math.round(score))));
          }
        }
      }
    } finally {
      if (uploadedFile?.name) {
        await deleteGeminiUploadedFile(apiKey, uploadedFile.name);
      }
      await fsp.rm(proxyPath, { force: true }).catch(() => {});
    }

    const pct = 56 + Math.round(((i + 1) / clipCount) * 24);
    await report('vision', pct);
  }

  // 3b. Phase A for project photos (single Gemini call, only when valid prepared photos exist)
  let photoInventory = [];
  const validPreparedImages = (Array.isArray(preparedImages) ? preparedImages : []).filter(
    (img) => img && img.ok && img.aiPath
  );
  if (validPreparedImages.length > 0) {
    photoInventory = await runPhaseAPhotoInventory({
      apiKey,
      model,
      preparedImages: validPreparedImages,
      workDir: path.join(workDir, 'images'),
      pythonBin,
      env: whisperEnv,
    });
  }

  // 4. Script stage — Phase B global script (80..92), with tolerant validation, coverage check & 1 guided retry
  await report('guion', 82);
  const invokePhaseB = (feedback = null) =>
    runPhaseBGlobalScript({
      apiKey,
      model,
      stylePreset,
      customInstruction,
      targetDurationSec,
      durationMode,
      coverageMode,
      suggestedMaxSec,
      orderedClipIndices: ordenClips,
      clipLogsByIndex,
      sentencesByClip,
      clipDurations,
      revisionFeedback: feedback,
      voiceoverBrollEnabled,
      brollDensity,
      photoInventory,
    });

  let phaseBAttempt = await runPhaseBWithValidationRetry({
    runPhaseB: invokePhaseB,
    sentencesByClip,
    clipDurations,
    featuredScoresById,
    silenceTrimEnabled,
    targetDurationSec,
    durationMode,
    coverageMode,
    suggestedMaxSec,
    ordenClips,
    clipLogsByIndex,
    photoInventory,
  });
  let phaseBResult = phaseBAttempt.phaseBResult;
  let converted = phaseBAttempt.converted;
  let clipsDescartados = phaseBAttempt.clipsDescartados || [];

  // 5. Review stage — Phase C (92..100), max 1 Phase B coherence retry if coherente === false (passes through same coverage & trimming rules)
  await report('revision', 92);
  let review = await runPhaseCScriptReview({
    apiKey,
    model,
    cortes: converted.cortes,
    guionResultante: converted.guionResultante,
    ordenClips,
    clipLogsByIndex,
  });

  if (review && review.coherente === false) {
    await report('revision', 95);
    phaseBAttempt = await runPhaseBWithValidationRetry({
      runPhaseB: invokePhaseB,
      sentencesByClip,
      clipDurations,
      featuredScoresById,
      silenceTrimEnabled,
      targetDurationSec,
      durationMode,
      coverageMode,
      suggestedMaxSec,
      ordenClips,
      clipLogsByIndex,
      baseFeedback: review,
      photoInventory,
    });
    phaseBResult = phaseBAttempt.phaseBResult;
    converted = phaseBAttempt.converted;
    clipsDescartados = phaseBAttempt.clipsDescartados || [];

    review = await runPhaseCScriptReview({
      apiKey,
      model,
      cortes: converted.cortes,
      guionResultante: converted.guionResultante,
      ordenClips,
      clipLogsByIndex,
    });
  }

  let validatedOverlays = [];
  let overlayNotes = [];
  if (voiceoverBrollEnabled) {
    const mapped = mapPhaseBOverlaysToCuts({
      rawOverlays: phaseBResult?.overlays,
      cortes: converted.cortes,
      sentencesByClip,
      photoInventory,
    });
    const validated = validateAndFilterOverlays({
      overlays: mapped.mappedOverlays,
      cortes: converted.cortes,
      clipDurations,
      brollDensity,
      voiceoverBrollEnabled,
      photoInventory,
    });
    validatedOverlays = validated.overlays;
    overlayNotes = [...mapped.notes, ...validated.notas];
  }

  const notas = [
    ...(Array.isArray(imageNotes) ? imageNotes : []),
    ...(Array.isArray(converted.validationNotes) ? converted.validationNotes : []),
    ...converted.durationNotes,
    ...overlayNotes,
    ...(Array.isArray(review?.problemas) ? review.problemas.filter(Boolean) : []),
    ...(Array.isArray(review?.cambios) ? review.cambios.filter(Boolean) : []),
  ]
    .map((n) => String(n).trim())
    .filter(Boolean);

  await report('revision', 100);

  return {
    titulo: String(phaseBResult.titulo || 'Historia editada con IA').trim(),
    etiqueta: sanitizeTag(phaseBResult.etiqueta),
    gancho: String(phaseBResult.gancho || converted.cortes[0]?.texto || '').trim(),
    historia: String(phaseBResult.historia || '').trim(),
    ordenClips,
    duracionTotalSec: converted.duracionTotalSec,
    guionResultante: converted.guionResultante || String(phaseBResult.guion_resultante || '').trim(),
    revision: {
      coherente: review?.coherente !== false,
      notas,
    },
    cortes: converted.cortes,
    ...(clipsDescartados.length > 0 ? { clipsDescartados } : {}),
    ...(voiceoverBrollEnabled ? { overlays: validatedOverlays } : {}),
    ...(photoInventory.length > 0 ? { fotos: photoInventory } : {}),
  };
}

export const analyzeJob = analyzeCloudJob;

/**
 * Shared analyze job lifecycle orchestration used by both `cloud-worker.mjs` and `pc-worker.mjs`:
 * validates inputs, resolves/downloads sources, runs Whisper + Gemini Phases A/B/C, updates progress,
 * and writes either `status: "analyzed"` with `plan` or `status: "error"` with `errorMessage`.
 */
export async function orchestrateAnalyzeJob({
  manifest,
  target = 'cloud',
  workDir,
  imagesWorkDir,
  apiKey,
  missingApiKeyMessage,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = resolveFfprobeBin(ffmpegBin),
  pythonBin = process.env.AUTOCUT_PYTHON_BIN || 'python3',
  transcribeScriptPath,
  whisperModel = 'small',
  whisperDevice = 'cpu',
  progressThrottleMs = 10_000,
  prepareSourcePaths,
  prepareImagePaths,
  prepareImagesFn = prepareProjectImages,
  getCachedTranscript,
  saveCachedTranscript,
  patchManifest,
  onLog,
  onWhisperFallbackCpu,
  onWhisperDevice,
  whisperEnv,
}) {
  const jobId = String(manifest.jobId || 'unknown').slice(0, 48);
  const tJobStart = Date.now();
  let lastProgressWriteMs = 0;
  let lastStage = '';

  const workingManifest = {
    ...manifest,
    kind: 'analyze',
    target,
    status: 'processing',
    stage: 'descarga',
    progress: 5,
  };
  delete workingManifest.errorMessage;

  const writeProgress = async (stage, progress, force = false) => {
    const now = Date.now();
    const stageChanged = Boolean(stage && stage !== lastStage);
    workingManifest.stage = stage || workingManifest.stage;
    workingManifest.progress = Math.max(0, Math.min(100, Math.round(progress)));
    if (!force && !stageChanged && now - lastProgressWriteMs < progressThrottleMs) {
      return;
    }
    lastStage = workingManifest.stage;
    lastProgressWriteMs = now;
    await patchManifest(workingManifest);
  };

  onLog?.('INFO', 'analyze_started', {
    jobId,
    kind: 'analyze',
    clips: manifest.sourceFiles?.length ?? 0,
    whisperModel,
    whisperDevice,
  });

  try {
    await writeProgress('descarga', 5, true);

    if (!apiKey) {
      throw new Error(
        missingApiKeyMessage ||
          '[Análisis IA] Falta la clave GEMINI_API_KEY (configúrala en worker/.env.local o en GitHub Secrets).'
      );
    }

    if (!Array.isArray(manifest.sourceFiles) || manifest.sourceFiles.length === 0) {
      throw new Error('[Drive] El manifiesto de análisis no contiene archivos fuente.');
    }

    const sourcePaths = await prepareSourcePaths({
      manifest,
      workDir,
      writeProgress,
    });

    let preparedImages = [];
    const imageNotes = [];
    if (
      Array.isArray(manifest.imageFiles) &&
      manifest.imageFiles.length > 0 &&
      typeof prepareImagePaths === 'function'
    ) {
      const rawImageEntries = await prepareImagePaths({
        manifest,
        workDir,
        writeProgress,
      });
      const validRawEntries = [];
      for (let i = 0; i < (Array.isArray(rawImageEntries) ? rawImageEntries.length : 0); i += 1) {
        const entry = rawImageEntries[i];
        const imgName = String(entry?.name || manifest.imageFiles[i]?.name || `foto_${i}`);
        if (!entry || !entry.path) {
          imageNotes.push(
            `Se omitió la foto ${imgName}: ${entry?.error || 'no disponible'}`
          );
          continue;
        }
        validRawEntries.push({
          index: Number.isInteger(entry.index) ? entry.index : i,
          name: imgName,
          driveFileId: entry.driveFileId || manifest.imageFiles[i]?.driveFileId,
          modifiedTime: entry.modifiedTime || manifest.imageFiles[i]?.modifiedTime,
          path: entry.path,
        });
      }

      if (validRawEntries.length > 0) {
        try {
          const results = await prepareImagesFn({
            imagePaths: validRawEntries,
            workDir: imagesWorkDir || path.join(workDir, 'images'),
            pythonBin,
            env: whisperEnv,
          });
          for (const res of Array.isArray(results) ? results : []) {
            if (!res) continue;
            if (!res.ok) {
              const imgName = String(
                res.name ||
                  validRawEntries.find((e) => e.index === res.index)?.name ||
                  `foto_${res.index}`
              );
              imageNotes.push(
                `Se omitió la foto ${imgName}: ${res.error || 'error al convertir la imagen'}`
              );
              continue;
            }
            const sourceEntry = validRawEntries.find((e) => e.index === res.index);
            preparedImages.push({
              ...res,
              name: sourceEntry?.name || res.name || `foto_${res.index}`,
              sourcePath: sourceEntry?.path || null,
              driveFileId: sourceEntry?.driveFileId,
              modifiedTime: sourceEntry?.modifiedTime,
            });
          }
        } catch (imgErr) {
          const reason = imgErr instanceof Error ? imgErr.message : String(imgErr);
          for (const entry of validRawEntries) {
            imageNotes.push(`Se omitió la foto ${entry.name}: ${reason}`);
          }
          onLog?.('WARN', 'analyze_images_prepare_failed', {
            jobId,
            images: validRawEntries.length,
          });
        }
      }
    }

    const plan = await analyzeCloudJob({
      manifest,
      sourcePaths,
      workDir,
      apiKey,
      ffmpegBin,
      ffprobeBin,
      pythonBin,
      transcribeScriptPath,
      whisperModel,
      whisperDevice,
      getCachedTranscript,
      saveCachedTranscript,
      onWhisperFallbackCpu,
      onWhisperDevice,
      whisperEnv,
      preparedImages,
      imageNotes,
      onProgress: async ({ stage, progress }) => {
        await writeProgress(stage, progress, false);
        onLog?.('INFO', 'analyze_progress', { jobId, stage, progress });
      },
    });

    workingManifest.status = 'analyzed';
    workingManifest.stage = 'revision';
    workingManifest.progress = 100;
    workingManifest.plan = plan;
    workingManifest.finishedAt = new Date().toISOString();
    delete workingManifest.errorMessage;

    await patchManifest(workingManifest);
    onLog?.('INFO', 'analyze_completed', {
      jobId,
      kind: 'analyze',
      cuts: plan.cortes.length,
      coherent: Boolean(plan.revision?.coherente),
      sec: Number(((Date.now() - tJobStart) / 1000).toFixed(1)),
      progress: 100,
    });
    return plan;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const message = rawMsg.startsWith('[') ? rawMsg : `[Análisis IA] ${rawMsg}`;
    onLog?.('ERROR', 'analyze_failed', {
      jobId,
      kind: 'analyze',
      stage: workingManifest.stage,
      sec: Number(((Date.now() - tJobStart) / 1000).toFixed(1)),
    });
    try {
      await patchManifest({
        ...workingManifest,
        status: 'error',
        errorMessage: message.slice(0, 480),
        finishedAt: new Date().toISOString(),
      });
    } catch {
      onLog?.('ERROR', 'analyze_error_patch_failed', { jobId });
    }
    throw err;
  }
}
