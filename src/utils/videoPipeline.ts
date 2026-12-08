import type {
  AnalyzeCoverageMode,
  AnalyzeDurationMode,
  AnalyzeDurationPresetChoice,
  AnalyzeJobManifest,
  AnalyzeJobSourceFile,
  AnalyzeJobStage,
  AnalyzeJobStatus,
  AnalyticsRecord,
  BrollDensity,
  CloudEditPlan,
  DiscardedClipInfo,
  DriveFileMeta,
  EditStylePreset,
  ExportQuality,
  FramingMode,
  GeminiEditPlan,
  PlanOverlay,
  ProjectFolderScan,
  ProjectImageFile,
  QueueItem,
  RenderJobManifest,
  RenderJobOverlay,
  RenderJobSourceFile,
  RenderJobStatus,
  SubtitleBlock,
  SubtitleStyleProfile,
  TikTokEditOptions,
  VideoCut,
  WhisperModelId,
} from '../types';
import {
  DEFAULT_SUBTITLE_STYLE,
  normalizeSubtitleStyleProfile,
} from './subtitleStyles.ts';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);
export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);
export const MAX_PROJECT_IMAGES = 20;
const EDITED_MARKER = '_EDITADO';

export const MOBILE_RAM_WARNING_BYTES = 200 * 1024 * 1024; // 200 MB
export const PC_RENDER_RECOMMENDED_BYTES = 100 * 1024 * 1024; // 100 MB
export const AUTOCUT_JOBS_FOLDER_NAME = '_AutoCut_Jobs';
export const AUTOCUT_OUTPUT_FOLDER_NAME = '_AutoCut_Output';
export const MOBILE_MULTICLIP_SAFE_CLIP_LIMIT = 3;
export const HEAVY_VIDEO_DURATION_SEC = 360; // 6 minutes
export const ULTRA_HD_MIN_LONG_EDGE = 3840; // 4K UHD

export function exceedsMobileRamThreshold(totalBytes: number): boolean {
  return totalBytes > MOBILE_RAM_WARNING_BYTES;
}

export function isMobileViewportOrUserAgent(
  userAgent?: string,
  viewportWidth?: number
): boolean {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) {
    return true;
  }
  const width =
    viewportWidth ?? (typeof window !== 'undefined' ? window.innerWidth : Number.POSITIVE_INFINITY);
  return Number.isFinite(width) && width <= 768;
}

export interface MultiClipMobileProtectionResult {
  shouldWarn: boolean;
  clipCount: number;
  totalBytes: number;
  reason: string | null;
}

/**
 * Protects mobile browsers (especially iOS Safari/PWA) from OOM crashes when launching
 * Multi-Clip jobs with > 3 clips or > 200 MB total while 1080p HD is still selected.
 */
export function evaluateMultiClipMobileRamProtection(input: {
  clipCount: number;
  totalBytes: number;
  exportQuality: ExportQuality;
  isMobile: boolean;
}): MultiClipMobileProtectionResult {
  const clipCount = Math.max(0, Math.floor(Number(input.clipCount) || 0));
  const totalBytes = Math.max(0, Number(input.totalBytes) || 0);
  const exceedsClips = clipCount > MOBILE_MULTICLIP_SAFE_CLIP_LIMIT;
  const exceedsSize = exceedsMobileRamThreshold(totalBytes);

  if (!input.isMobile || input.exportQuality !== 'high_1080p' || (!exceedsClips && !exceedsSize)) {
    return {
      shouldWarn: false,
      clipCount,
      totalBytes,
      reason: null,
    };
  }

  const triggers: string[] = [];
  if (exceedsClips) {
    triggers.push(`${clipCount} clips (> ${MOBILE_MULTICLIP_SAFE_CLIP_LIMIT})`);
  }
  if (exceedsSize) {
    triggers.push(`${formatBytes(totalBytes)} (> 200 MB)`);
  }

  return {
    shouldWarn: true,
    clipCount,
    totalBytes,
    reason: `Este Multi-Clip suma ${triggers.join(' y ')} en 1080p HD. En iPhone/móvil esto puede agotar la RAM y reiniciar la app; te recomendamos cambiar a 720p móvil antes de empezar.`,
  };
}

export interface HeavyVideoAssessment {
  isHeavy: boolean;
  reasons: string[];
  message: string | null;
}

/**
 * Evaluates whether a raw video file is likely to stress mobile browser RAM
 * (e.g. > 200 MB, 4K resolution, or > 6 minutes long) and returns a friendly warning.
 */
export function evaluateHeavyVideoWarning(input: {
  sizeBytes?: number;
  durationSec?: number;
  width?: number;
  height?: number;
  renderTarget?: 'mobile' | 'pc' | 'cloud';
}): HeavyVideoAssessment {
  if (input.renderTarget === 'cloud') {
    return { isHeavy: false, reasons: [], message: null };
  }

  const sizeBytes = Math.max(0, Number(input.sizeBytes) || 0);
  const durationSec = Math.max(0, Number(input.durationSec) || 0);
  const width = Math.max(0, Number(input.width) || 0);
  const height = Math.max(0, Number(input.height) || 0);
  const longEdge = Math.max(width, height);

  const reasons: string[] = [];
  if (sizeBytes > MOBILE_RAM_WARNING_BYTES) {
    reasons.push(`pesa ${formatBytes(sizeBytes)} (> 200 MB)`);
  }
  if (longEdge >= ULTRA_HD_MIN_LONG_EDGE) {
    reasons.push(`resolución 4K (${width}×${height})`);
  }
  if (durationSec > HEAVY_VIDEO_DURATION_SEC) {
    reasons.push(`dura ${formatDurationHuman(durationSec)} (> 6 min)`);
  }

  if (reasons.length === 0) {
    return { isHeavy: false, reasons: [], message: null };
  }

  return {
    isHeavy: true,
    reasons,
    message: `Vídeo bruto pesado detectado (${reasons.join(', ')}). En móvil te recomendamos usar "720p móvil" y cerrar otras pestañas para no saturar la RAM del navegador.`,
  };
}

export interface StylePresetMeta {
  id: EditStylePreset;
  label: string;
  description: string;
  targetDurationHint: string;
  promptDirectives: string;
}

export const EDIT_STYLE_PRESETS: StylePresetMeta[] = [
  {
    id: 'funny_jumpcut',
    label: 'Gracioso / Jump-cut',
    description: 'Cortes secos rápidos, prioriza comentarios graciosos, fails y remates.',
    targetDurationHint: '30–60 s',
    promptDirectives: `Estilo seleccionado: GRACIOSO / JUMP-CUT.
- Ritmo muy rápido mediante cortes secos (jump cuts), eliminando TODOS los silencios, pausas muertas, tiempos de espera y partes aburridas.
- Mantén una narrativa clara: inicio rápido con gancho -> desarrollo con el momento cómico, improviso o problema/fail cotidiano -> remate final gracioso o reacción.
- Prioriza frases espontáneas, quejas cómicas, risas, gestos expresivos y acciones clave visuales.
- Duración adaptativa: si el bruto dura menos de 2-3 minutos, apunta a unos 30 segundos; si es más largo (3 a 10 minutos), apunta a 45-60 segundos.`,
  },
  {
    id: 'agile_vlog',
    label: 'Vlog ágil',
    description: 'Narrativa fluida y natural, conserva contexto y transiciones limpias.',
    targetDurationHint: '35–60 s',
    promptDirectives: `Estilo seleccionado: VLOG ÁGIL.
- Mantén una narrativa fluida, cercana y natural, conservando suficiente contexto para que la historia se entienda sin saltos bruscos excesivos ni forzar el humor.
- Elimina silencios largos, repeticiones, tiempos muertos y momentos sin valor, pero deja respirar brevemente las transiciones entre escenas o ideas clave.
- Prioriza explicaciones claras, planos de contexto visual interesantes, progreso real de la actividad y un cierre natural.
- Duración objetivo: entre 35 y 60 segundos según la riqueza del bruto.`,
  },
  {
    id: 'express_summary',
    label: 'Resumen exprés',
    description: 'Ultra directo al grano (20–30 s), solo puntos clave y acciones principales.',
    targetDurationHint: '20–30 s',
    promptDirectives: `Estilo seleccionado: RESUMEN EXPRÉS.
- Ultra directo al grano: recorta agresivamente cualquier rodeo, saludo largo, pausa o comentario secundario.
- Apunta estrictamente a una duración final compacta de 20 a 30 segundos (duracion_objetivo_seg entre 20 y 30).
- Conserva únicamente el gancho inicial, las acciones principales paso a paso o ideas esenciales y el resultado final.`,
  },
];

export const DEFAULT_TIKTOK_OPTIONS: TikTokEditOptions = {
  subtitlesEnabled: false,
  silenceTrimEnabled: true,
  audioNormalizeEnabled: true,
  framingMode: 'center_crop',
};

export function normalizeFramingMode(value?: unknown): FramingMode {
  return value === 'blur_pad' ? 'blur_pad' : 'center_crop';
}

export function normalizeTikTokOptions(raw?: Partial<TikTokEditOptions> | null): TikTokEditOptions {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_TIKTOK_OPTIONS };
  }
  return {
    subtitlesEnabled: Boolean(raw.subtitlesEnabled),
    silenceTrimEnabled: raw.silenceTrimEnabled !== false,
    audioNormalizeEnabled: raw.audioNormalizeEnabled !== false,
    framingMode: normalizeFramingMode(raw.framingMode),
  };
}

export function normalizeStylePreset(value?: unknown): EditStylePreset {
  if (value === 'agile_vlog' || value === 'express_summary' || value === 'funny_jumpcut') {
    return value;
  }
  return 'funny_jumpcut';
}

export function buildGeminiSystemPrompt(
  mode: 'single' | 'multi',
  stylePreset: EditStylePreset = 'funny_jumpcut',
  customInstruction?: string,
  tiktokOptions?: Partial<TikTokEditOptions>
): string {
  const preset =
    EDIT_STYLE_PRESETS.find((p) => p.id === normalizeStylePreset(stylePreset)) ??
    EDIT_STYLE_PRESETS[0];
  const opts = normalizeTikTokOptions(tiktokOptions);

  const cleanInstruction = typeof customInstruction === 'string' ? customInstruction.trim() : '';

  const intro =
    mode === 'multi'
      ? `Eres un editor de vídeo experto en contenido vertical (Reels/TikTok/Shorts). Recibirás MÚLTIPLES vídeos brutos etiquetados como "Clip 0", "Clip 1", "Clip 2", etc.
Tu objetivo es mezclar y ordenar los mejores momentos de todos los clips proporcionados para construir UNA SOLA historia coherente y dinámica.`
      : `Eres un editor de vídeo experto en contenido vertical (Reels/TikTok/Shorts). Tu objetivo es transformar un vídeo bruto en una pieza vertical ágil y atractiva.`;

  const silenceDirective = opts.silenceTrimEnabled
    ? 'Elimina estrictamente silencios, respiraciones largas y pausas muertas mayores a 0.4 segundos ajustando start_sec y end_sec al milímetro.'
    : 'Respeta pausas naturales breves si aportan ritmo o dramatismo.';

  const technicalRules =
    mode === 'multi'
      ? `Reglas técnicas obligatorias:
1. Puedes alternar libremente entre los distintos clips en el orden narrativo más efectivo.
2. En cada elemento de "cortes" indica obligatoriamente "clip_index" (entero 0, 1, 2... correspondiente al Clip de origen), "start_sec", "end_sec", "motivo" y "puntuacion_interes" (entero de 1 a 10 según su gancho/retención en TikTok).
3. ${silenceDirective} Los timestamps start_sec y end_sec deben ser precisos al decimal para no cortar palabras a medias.
4. Genera una etiqueta corta de 1 palabra en mayúsculas sin tildes que identifique el contenido (ej: COCINA, VLOG, RECETA, FAIL, COCHE, VIAJE).
5. Respeta estrictamente el esquema JSON solicitado.`
      : `Reglas técnicas obligatorias:
1. Usa siempre "clip_index": 0 en cada corte.
2. En cada elemento de "cortes" indica obligatoriamente "start_sec", "end_sec", "motivo" y "puntuacion_interes" (entero de 1 a 10 según su gancho/retención en TikTok).
3. ${silenceDirective} Los timestamps start_sec y end_sec deben ser precisos al decimal para no cortar palabras a medias.
4. Genera una etiqueta corta de 1 palabra en mayúsculas sin tildes que identifique el contenido (ej: COCINA, VLOG, RECETA, FAIL, COCHE, VIAJE).
5. Respeta estrictamente el esquema JSON solicitado.`;

  const subtitlesBlock = opts.subtitlesEnabled
    ? `\n\nSUBTÍTULOS AUTOMÁTICOS ACTIVADOS:
- Devuelve además el campo "subtitulos": un array de bloques cortos (2 a 5 palabras por bloque, estilo TikTok dinámico) cubriendo lo que se dice dentro de los cortes seleccionados.
- Cada bloque debe incluir "clip_index", "start_sec", "end_sec" (marcas exactas sobre el vídeo bruto) y "text" (texto limpio, sin emojis rotos).`
    : '';

  const customBlock = cleanInstruction
    ? `\n\nINSTRUCCIÓN PRIORITARIA DEL USUARIO (cúmplela con máxima prioridad manteniendo el esquema JSON):\n"${cleanInstruction}"`
    : '';

  return `${intro}\n\n${preset.promptDirectives}\n\n${technicalRules}${subtitlesBlock}${customBlock}`;
}

export interface ExportQualityProfile {
  id: ExportQuality;
  label: string;
  shortLabel: string;
  description: string;
  width: number;
  height: number;
  fps: number;
  preset: 'ultrafast' | 'veryfast';
  crf: string;
  maxrate: string;
  bufsize: string;
  h264Profile: 'main' | 'high';
  audioBitrate: '128k' | '192k';
}

export const EXPORT_QUALITY_PROFILES: Record<ExportQuality, ExportQualityProfile> = {
  mobile_fast: {
    id: 'mobile_fast',
    label: 'Rápido móvil — 720p',
    shortLabel: '720p móvil',
    description: '720×1280 · 30 fps · ultrafast · CRF 26 · max 3M · AAC 128k (menos RAM en móvil)',
    width: 720,
    height: 1280,
    fps: 30,
    preset: 'ultrafast',
    crf: '26',
    maxrate: '3M',
    bufsize: '6M',
    h264Profile: 'main',
    audioBitrate: '128k',
  },
  high_1080p: {
    id: 'high_1080p',
    label: 'Máxima calidad — 1080p',
    shortLabel: '1080p HD',
    description: '1080×1920 · 30 fps · veryfast · CRF 21 · max 6M TikTok · AAC 192k',
    width: 1080,
    height: 1920,
    fps: 30,
    preset: 'veryfast',
    crf: '21',
    maxrate: '6M',
    bufsize: '12M',
    h264Profile: 'high',
    audioBitrate: '192k',
  },
};

export function normalizeExportQuality(value?: unknown): ExportQuality {
  return value === 'mobile_fast' ? 'mobile_fast' : 'high_1080p';
}

export function detectDefaultExportQuality(userAgent?: string, screenWidth?: number): ExportQuality {
  const ua =
    typeof userAgent === 'string'
      ? userAgent
      : typeof navigator !== 'undefined'
      ? navigator.userAgent
      : '';
  const width =
    typeof screenWidth === 'number'
      ? screenWidth
      : typeof window !== 'undefined'
      ? window.innerWidth
      : 1280;

  if (/iPhone|iPad|iPod|Android|Mobile|CriOS|FxiOS/i.test(ua) || width < 768) {
    return 'mobile_fast';
  }
  return 'high_1080p';
}

/**
 * Extracts a Google Drive folder ID from either a raw ID or a full Drive folder URL.
 */
export function extractDriveFolderId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';

  const folderPathMatch = trimmed.match(/\/folders\/([a-zA-Z0-9_-]{8,})/);
  if (folderPathMatch?.[1]) {
    return folderPathMatch[1];
  }

  const queryIdMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]{8,})/);
  if (queryIdMatch?.[1]) {
    return queryIdMatch[1];
  }

  return trimmed.replace(/^\/+|\/+$/g, '');
}

export function getExtension(filename: string): string {
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return filename.slice(dotIdx).toLowerCase();
}

export function getBaseName(filename: string): string {
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx <= 0) return filename;
  return filename.slice(0, dotIdx);
}

export function isSupportedVideoFile(name: string, mimeType?: string): boolean {
  const ext = getExtension(name);
  if (VIDEO_EXTENSIONS.has(ext)) return true;
  if (mimeType) {
    const normalized = mimeType.toLowerCase();
    return (
      normalized.startsWith('video/') ||
      normalized === 'video/mp4' ||
      normalized === 'video/quicktime' ||
      normalized === 'video/webm'
    );
  }
  return false;
}

export function isSupportedImageFile(name: string, mimeType?: string): boolean {
  const ext = getExtension(name);
  if (IMAGE_EXTENSIONS.has(ext)) return true;
  if (mimeType) {
    return mimeType.toLowerCase().startsWith('image/');
  }
  return false;
}

export function formatDriveThumbnailUrl(thumbnailLink?: string, size = 200): string | undefined {
  if (!thumbnailLink || typeof thumbnailLink !== 'string') return undefined;
  const trimmed = thumbnailLink.trim();
  if (!trimmed) return undefined;
  if (/=s\d+(?:-[a-z0-9]+)*$/i.test(trimmed)) {
    return trimmed.replace(/=s\d+(?:-[a-z0-9]+)*$/i, `=s${size}`);
  }
  return `${trimmed}=s${size}`;
}

/**
 * Sanitizes Gemini's `etiqueta` to 1 uppercase word without accents or special characters.
 */
export function sanitizeEtiqueta(raw: string): string {
  const withoutDiacritics = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();

  const firstToken = withoutDiacritics.split(/[^A-Z0-9]+/).find(Boolean);
  return firstToken || 'VIDEO';
}

export function sanitizeProjectSlug(raw: string): string {
  const cleaned = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'Proyecto';
}

export function buildEditedFilename(originalName: string, etiqueta: string): string {
  const baseName = getBaseName(originalName).trim();
  const safeTag = sanitizeEtiqueta(etiqueta);
  return `${baseName}${EDITED_MARKER}_${safeTag}.mp4`;
}

/**
 * Multi-clip combined output filename:
 * `{nombreProyectoOPrimerClip}_COMBINADO_EDITADO_{etiqueta}.mp4`
 */
export function buildCombinedEditedFilename(
  projectNameOrFirstClip: string,
  etiqueta: string
): string {
  const rawBase = getBaseName(projectNameOrFirstClip).trim();
  const safeBase = sanitizeProjectSlug(rawBase);
  const safeTag = sanitizeEtiqueta(etiqueta);
  return `${safeBase}_COMBINADO${EDITED_MARKER}_${safeTag}.mp4`;
}

export interface FolderScanResult {
  pending: DriveFileMeta[];
  alreadyEditedSources: DriveFileMeta[];
  editedOutputs: DriveFileMeta[];
}

/**
 * Filters raw videos from a Drive folder, preventing infinite processing loops by checking
 * whether any file in the same folder already starts with `{nombreBase}_EDITADO`.
 */
export function detectPendingVideos(files: DriveFileMeta[]): FolderScanResult {
  const videoFiles = files.filter((file) => isSupportedVideoFile(file.name, file.mimeType));
  const editedOutputs: DriveFileMeta[] = [];
  const rawCandidates: DriveFileMeta[] = [];

  for (const file of videoFiles) {
    if (file.name.toUpperCase().includes(EDITED_MARKER)) {
      editedOutputs.push(file);
    } else {
      rawCandidates.push(file);
    }
  }

  const allUpperNames = files.map((f) => f.name.toUpperCase());
  const pending: DriveFileMeta[] = [];
  const alreadyEditedSources: DriveFileMeta[] = [];

  for (const raw of rawCandidates) {
    const expectedPrefix = `${getBaseName(raw.name).toUpperCase()}${EDITED_MARKER}`;
    const hasEditedVersion = allUpperNames.some((name) => name.startsWith(expectedPrefix));
    if (hasEditedVersion) {
      alreadyEditedSources.push(raw);
    } else {
      pending.push(raw);
    }
  }

  return { pending, alreadyEditedSources, editedOutputs };
}

export interface ProjectFolderInput {
  folderId: string;
  folderName: string;
  files: DriveFileMeta[];
}

function compareDriveFilesByName(a: DriveFileMeta, b: DriveFileMeta): number {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Scans Drive project subfolders (ignoring `_`-prefixed folders and folders without videos),
 * collects sorted videos and up to `MAX_PROJECT_IMAGES` sorted photos, and marks
 * `alreadyEdited` when a `{slug}_COMBINADO_EDITADO*` file exists in root or `_AutoCut_Output`.
 */
export function detectPendingProjects(
  folders: ProjectFolderInput[],
  rootFiles: DriveFileMeta[],
  outputFiles: DriveFileMeta[]
): ProjectFolderScan[] {
  const allUpperNames = [...rootFiles, ...outputFiles].map((f) => f.name.toUpperCase());
  const results: ProjectFolderScan[] = [];

  for (const folder of folders) {
    if (!folder?.folderName || folder.folderName.startsWith('_')) continue;

    const folderFiles = Array.isArray(folder.files) ? folder.files : [];
    const videos = folderFiles
      .filter((file) => isSupportedVideoFile(file.name, file.mimeType))
      .sort(compareDriveFilesByName);

    if (videos.length === 0) continue;

    const images = folderFiles
      .filter((file) => isSupportedImageFile(file.name, file.mimeType))
      .sort(compareDriveFilesByName)
      .slice(0, MAX_PROJECT_IMAGES);

    const expectedPrefix = `${sanitizeProjectSlug(folder.folderName)}_COMBINADO${EDITED_MARKER}`.toUpperCase();
    const alreadyEdited = allUpperNames.some((name) => name.startsWith(expectedPrefix));

    results.push({
      folderId: folder.folderId,
      folderName: folder.folderName,
      videos,
      images,
      alreadyEdited,
    });
  }

  return results;
}

/**
 * Validates and cleans cuts returned by Gemini.
 * For single-clip edits, sorts chronologically and resolves tiny overlaps.
 * For multi-clip edits, preserves Gemini's narrative cut order across clip_index.
 */
export function normalizeCuts(
  cuts: Array<{
    clip_index?: number;
    start_sec: number;
    end_sec: number;
    motivo: string;
    puntuacion_interes?: number;
    enabled?: boolean;
    id?: string;
  }>,
  options?: {
    maxDurationSec?: number;
    clipCount?: number;
    clipDurationsSec?: number[];
    preserveOrder?: boolean;
  }
): VideoCut[] {
  const clipCount = Math.max(1, options?.clipCount ?? 1);
  const preserveOrder = Boolean(options?.preserveOrder || clipCount > 1);

  const cleaned = cuts
    .map((cut, index) => {
      const rawClipIdx = Number.isFinite(Number(cut.clip_index))
        ? Math.floor(Number(cut.clip_index))
        : 0;
      const clipIndex = Math.max(0, Math.min(clipCount - 1, rawClipIdx));
      const clipMaxDuration =
        options?.clipDurationsSec?.[clipIndex] || options?.maxDurationSec || 0;

      const start = Math.max(0, Number(cut.start_sec) || 0);
      let end = Math.max(0, Number(cut.end_sec) || 0);
      if (clipMaxDuration > 0) {
        end = Math.min(end, clipMaxDuration);
      }

      const rawScore = Number(cut.puntuacion_interes);
      const score =
        Number.isFinite(rawScore) && rawScore > 0
          ? Math.max(1, Math.min(10, Math.round(rawScore)))
          : undefined;

      return {
        id: cut.id ?? `cut-${index + 1}`,
        clip_index: clipIndex,
        start_sec: Number(start.toFixed(2)),
        end_sec: Number(end.toFixed(2)),
        motivo: String(cut.motivo || 'Momento destacado').trim(),
        ...(score !== undefined ? { puntuacion_interes: score } : {}),
        enabled: cut.enabled !== false,
      };
    })
    .filter((cut) => cut.end_sec - cut.start_sec >= 0.15);

  if (preserveOrder) {
    return cleaned;
  }

  cleaned.sort((a, b) => a.start_sec - b.start_sec);

  // Clamp tiny overlaps cleanly for single-clip chronological cuts
  const nonOverlapping: VideoCut[] = [];
  for (const cut of cleaned) {
    const prev = nonOverlapping[nonOverlapping.length - 1];
    if (prev && prev.clip_index === cut.clip_index && cut.start_sec < prev.end_sec) {
      const adjustedStart = Number(prev.end_sec.toFixed(2));
      if (cut.end_sec - adjustedStart >= 0.15) {
        nonOverlapping.push({ ...cut, start_sec: adjustedStart });
      }
    } else {
      nonOverlapping.push(cut);
    }
  }

  return nonOverlapping;
}

export function normalizeSubtitles(
  rawSubtitles: unknown,
  options?: {
    maxDurationSec?: number;
    clipCount?: number;
    clipDurationsSec?: number[];
  }
): SubtitleBlock[] {
  if (!Array.isArray(rawSubtitles)) return [];
  const clipCount = Math.max(1, options?.clipCount ?? 1);

  return rawSubtitles
    .map((entry, idx) => {
      const item = entry as Record<string, unknown>;
      const rawClipIdx = Number.isFinite(Number(item?.clip_index))
        ? Math.floor(Number(item.clip_index))
        : 0;
      const clipIndex = Math.max(0, Math.min(clipCount - 1, rawClipIdx));
      const clipMaxDuration =
        options?.clipDurationsSec?.[clipIndex] || options?.maxDurationSec || 0;

      const start = Math.max(0, Number(item?.start_sec) || 0);
      let end = Math.max(0, Number(item?.end_sec) || 0);
      if (clipMaxDuration > 0) {
        end = Math.min(end, clipMaxDuration);
      }
      const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim();

      return {
        id: typeof item?.id === 'string' && item.id ? item.id : `sub-${idx + 1}`,
        clip_index: clipIndex,
        start_sec: Number(start.toFixed(2)),
        end_sec: Number(end.toFixed(2)),
        text,
      };
    })
    .filter((sub) => sub.text.length > 0 && sub.end_sec - sub.start_sec >= 0.1);
}

/**
 * Filters user-edited EDL cuts keeping only enabled valid segments.
 * Preserves explicit user ordering when `preserveOrder` is true.
 */
export function filterEditedCuts(cuts: VideoCut[], preserveOrder = true): VideoCut[] {
  const valid = cuts.filter(
    (cut) =>
      cut.enabled &&
      Number.isFinite(cut.start_sec) &&
      Number.isFinite(cut.end_sec) &&
      cut.end_sec - cut.start_sec >= 0.15
  );
  if (preserveOrder) {
    return valid;
  }
  return [...valid].sort((a, b) => a.start_sec - b.start_sec);
}

/**
 * Projects raw-clip subtitle timestamps onto the final concatenated timeline
 * according to the user's active & ordered EDL cuts.
 */
export function remapSubtitlesToFinalTimeline(
  subtitles: SubtitleBlock[],
  activeCuts: VideoCut[]
): SubtitleBlock[] {
  if (!subtitles.length || !activeCuts.length) return [];

  const mapped: SubtitleBlock[] = [];
  let cursorSec = 0;

  for (const cut of activeCuts) {
    const cutStart = Math.max(0, cut.start_sec);
    const cutEnd = Math.max(cutStart, cut.end_sec);
    const cutDuration = cutEnd - cutStart;
    if (cutDuration < 0.15) continue;

    // Photo cuts carry no spoken audio and must not display subtitles while still advancing the timeline cursor.
    if (Number.isInteger(cut.imageIndex) && (cut.imageIndex as number) >= 0) {
      cursorSec += cutDuration;
      continue;
    }

    const matching = subtitles
      .filter(
        (sub) =>
          (sub.clip_index ?? 0) === (cut.clip_index ?? 0) &&
          sub.end_sec > cutStart &&
          sub.start_sec < cutEnd
      )
      .sort((a, b) => a.start_sec - b.start_sec);

    for (const sub of matching) {
      const clippedStart = Math.max(sub.start_sec, cutStart);
      const clippedEnd = Math.min(sub.end_sec, cutEnd);
      if (clippedEnd - clippedStart < 0.1) continue;

      mapped.push({
        id: `${sub.id}-${mapped.length + 1}`,
        clip_index: cut.clip_index ?? 0,
        start_sec: Number((cursorSec + (clippedStart - cutStart)).toFixed(2)),
        end_sec: Number((cursorSec + (clippedEnd - cutStart)).toFixed(2)),
        text: sub.text,
      });
    }

    cursorSec += cutDuration;
  }

  return mapped;
}

function formatSrtTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalMs = Math.round(clamped * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(
    secs
  ).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function formatAssTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalCs = Math.round(clamped * 100);
  const hours = Math.floor(totalCs / 360_000);
  const minutes = Math.floor((totalCs % 360_000) / 6000);
  const secs = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(
    cs
  ).padStart(2, '0')}`;
}

export function buildSrtSubtitles(timelineSubtitles: SubtitleBlock[]): string {
  return timelineSubtitles
    .map(
      (sub, idx) =>
        `${idx + 1}\n${formatSrtTime(sub.start_sec)} --> ${formatSrtTime(sub.end_sec)}\n${sub.text}`
    )
    .join('\n\n');
}

export function buildAssSubtitles(
  timelineSubtitles: SubtitleBlock[],
  width = 1080,
  height = 1920
): string {
  const fontSize = Math.round(width * 0.058);
  const marginV = Math.round(height * 0.18);
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TikTok,DejaVu Sans,${fontSize},&H00FFFFFF,&H0000F0FF,&H0005060A,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,2,48,48,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const lines = timelineSubtitles.map((sub) => {
    const safeText = sub.text.replace(/[{}]/g, '').replace(/\r?\n/g, '\\N');
    return `Dialogue: 0,${formatAssTime(sub.start_sec)},${formatAssTime(sub.end_sec)},TikTok,,0,0,0,,${safeText}`;
  });

  return `${header}\n${lines.join('\n')}\n`;
}

export function parseGeminiEditPlan(
  raw: unknown,
  maxDurationSecOrOptions?:
    | number
    | {
        maxDurationSec?: number;
        clipCount?: number;
        clipDurationsSec?: number[];
        preserveOrder?: boolean;
        subtitlesEnabled?: boolean;
      }
): GeminiEditPlan {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('La respuesta de Gemini no tiene un formato JSON válido.');
  }

  const options =
    typeof maxDurationSecOrOptions === 'number'
      ? { maxDurationSec: maxDurationSecOrOptions }
      : maxDurationSecOrOptions;

  const obj = parsed as Record<string, unknown>;
  const rawCuts = Array.isArray(obj.cortes) ? obj.cortes : [];
  const cuts = normalizeCuts(
    rawCuts as Array<{
      clip_index?: number;
      start_sec: number;
      end_sec: number;
      motivo: string;
      puntuacion_interes?: number;
    }>,
    options
  );

  if (cuts.length === 0) {
    throw new Error('Gemini no devolvió ningún corte válido para renderizar.');
  }

  const totalSelected = calculateSelectedDuration(cuts);
  const targetDuration = Number(obj.duracion_objetivo_seg);
  const includeSubtitles = options?.subtitlesEnabled === true;
  const subtitulos = includeSubtitles
    ? normalizeSubtitles(obj.subtitulos, options)
    : undefined;

  return {
    etiqueta: sanitizeEtiqueta(String(obj.etiqueta || 'VIDEO')),
    titulo_interno: String(obj.titulo_interno || 'Resumen dinámico editado').trim(),
    duracion_objetivo_seg:
      Number.isFinite(targetDuration) && targetDuration > 0
        ? Math.round(targetDuration)
        : Math.round(totalSelected),
    cortes: cuts,
    ...(subtitulos && subtitulos.length > 0 ? { subtitulos } : {}),
  };
}

export function calculateSelectedDuration(cuts: VideoCut[]): number {
  const total = cuts.reduce((sum, cut) => {
    if (!cut.enabled) return sum;
    return sum + Math.max(0, cut.end_sec - cut.start_sec);
  }, 0);
  return Number(total.toFixed(2));
}

export interface FfmpegPipelineOptions {
  framingMode?: FramingMode;
  silenceTrimEnabled?: boolean;
  audioNormalizeEnabled?: boolean;
  subtitleFileName?: string;
  preserveOrder?: boolean;
}

export interface FfmpegFilterBuild {
  filterComplex: string;
  args: string[];
  activeCount: number;
}

function buildVideoSegmentFilter(
  inputLabel: string,
  idx: number,
  start: string,
  end: string,
  profile: ExportQualityProfile,
  framingMode?: FramingMode
): string[] {
  const w = profile.width;
  const h = profile.height;
  const fps = profile.fps;

  if (framingMode === 'center_crop') {
    return [
      `[${inputLabel}]trim=start=${start}:end=${end},setpts=PTS-STARTPTS,` +
        `scale=${w}:${h}:force_original_aspect_ratio=increase,` +
        `crop=${w}:${h},fps=${fps},format=yuv420p,setsar=1[v${idx}]`,
    ];
  }

  if (framingMode === 'blur_pad') {
    return [
      `[${inputLabel}]trim=start=${start}:end=${end},setpts=PTS-STARTPTS,split=2[bgsrc${idx}][fgsrc${idx}]`,
      `[bgsrc${idx}]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=24:4[bg${idx}]`,
      `[fgsrc${idx}]scale=${w}:${h}:force_original_aspect_ratio=decrease[fg${idx}]`,
      `[bg${idx}][fg${idx}]overlay=(W-w)/2:(H-h)/2,fps=${fps},format=yuv420p,setsar=1[v${idx}]`,
    ];
  }

  // Legacy default (decrease + black pad) when framingMode is omitted
  return [
    `[${inputLabel}]trim=start=${start}:end=${end},setpts=PTS-STARTPTS,` +
      `scale=${w}:${h}:force_original_aspect_ratio=decrease,` +
      `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,` +
      `fps=${fps},format=yuv420p,setsar=1[v${idx}]`,
  ];
}

function buildAudioSegmentFilter(
  inputLabel: string,
  idx: number,
  start: string,
  end: string,
  silenceTrimEnabled: boolean
): string {
  const silenceFilter = silenceTrimEnabled
    ? ',silenceremove=start_periods=1:start_duration=0.15:start_threshold=-42dB'
    : '';
  return (
    `[${inputLabel}]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS` +
    `${silenceFilter},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${idx}]`
  );
}

/**
 * Single-clip FFmpeg filter_complex with quality-aware vertical scaling, optional framing mode,
 * optional silence trimming, optional -14 LUFS loudness normalization, and optional burned subtitles.
 */
export function buildFfmpegFilterComplex(
  cuts: VideoCut[],
  inputFileName = 'input.mp4',
  outputFileName = 'output.mp4',
  hasAudio = true,
  exportQuality: ExportQuality = 'high_1080p',
  pipelineOptions?: FfmpegPipelineOptions
): FfmpegFilterBuild {
  const activeCuts = filterEditedCuts(cuts, Boolean(pipelineOptions?.preserveOrder));

  if (activeCuts.length === 0) {
    throw new Error('Activa al menos un corte antes de renderizar el vídeo.');
  }

  const profile = EXPORT_QUALITY_PROFILES[normalizeExportQuality(exportQuality)];
  const filterParts: string[] = [];
  const concatInputs: string[] = [];
  const silenceTrimEnabled = Boolean(pipelineOptions?.silenceTrimEnabled);
  const audioNormalizeEnabled = Boolean(pipelineOptions?.audioNormalizeEnabled);
  const subtitleFileName = pipelineOptions?.subtitleFileName?.trim() || '';

  activeCuts.forEach((cut, idx) => {
    const start = cut.start_sec.toFixed(3);
    const end = cut.end_sec.toFixed(3);
    filterParts.push(
      ...buildVideoSegmentFilter('0:v', idx, start, end, profile, pipelineOptions?.framingMode)
    );
    if (hasAudio) {
      filterParts.push(buildAudioSegmentFilter('0:a', idx, start, end, silenceTrimEnabled));
      concatInputs.push(`[v${idx}][a${idx}]`);
    } else {
      concatInputs.push(`[v${idx}]`);
    }
  });

  if (hasAudio) {
    filterParts.push(`${concatInputs.join('')}concat=n=${activeCuts.length}:v=1:a=1[outv][outa]`);
  } else {
    filterParts.push(`${concatInputs.join('')}concat=n=${activeCuts.length}:v=1:a=0[outv]`);
  }

  let finalVideoLabel = '[outv]';
  if (subtitleFileName) {
    const escapedSub = subtitleFileName.replace(/([\\':])/g, '\\$1');
    filterParts.push(`[outv]subtitles=${escapedSub}[outv_sub]`);
    finalVideoLabel = '[outv_sub]';
  }

  let finalAudioLabel = '[outa]';
  if (hasAudio && audioNormalizeEnabled) {
    filterParts.push('[outa]loudnorm=I=-14:TP=-1.5:LRA=11[outa_norm]');
    finalAudioLabel = '[outa_norm]';
  }

  const filterComplex = filterParts.join(';');

  const args = [
    '-i',
    inputFileName,
    '-filter_complex',
    filterComplex,
    '-map',
    finalVideoLabel,
    ...(hasAudio ? ['-map', finalAudioLabel] : ['-an']),
    '-c:v',
    'libx264',
    '-profile:v',
    profile.h264Profile,
    '-level',
    '4.1',
    '-preset',
    profile.preset,
    '-crf',
    profile.crf,
    '-maxrate',
    profile.maxrate,
    '-bufsize',
    profile.bufsize,
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(profile.fps),
    ...(hasAudio ? ['-c:a', 'aac', '-b:a', profile.audioBitrate, '-ar', '48000'] : []),
    '-movflags',
    '+faststart',
    outputFileName,
  ];

  return {
    filterComplex,
    args,
    activeCount: activeCuts.length,
  };
}

/**
 * Multi-clip FFmpeg filter_complex referencing each input by `clip_index` and normalizing
 * all clips according to `exportQuality`, framing mode, silence trim, -14 LUFS loudness,
 * and optional burned subtitles.
 */
export function buildMultiClipFfmpegFilterComplex(
  cuts: VideoCut[],
  inputFileNames: string[],
  outputFileName = 'output.mp4',
  includeAudio = true,
  exportQuality: ExportQuality = 'high_1080p',
  pipelineOptions?: FfmpegPipelineOptions
): FfmpegFilterBuild {
  if (inputFileNames.length === 0) {
    throw new Error('Se necesita al menos un archivo de entrada para renderizar.');
  }

  // Preserve Gemini's or the user's cross-clip narrative cut order
  const activeCuts = filterEditedCuts(cuts, true);

  if (activeCuts.length === 0) {
    throw new Error('Activa al menos un corte antes de renderizar el vídeo combinado.');
  }

  const profile = EXPORT_QUALITY_PROFILES[normalizeExportQuality(exportQuality)];
  const inputArgs: string[] = [];
  for (const name of inputFileNames) {
    inputArgs.push('-i', name);
  }

  const filterParts: string[] = [];
  const concatInputs: string[] = [];
  const silenceTrimEnabled = Boolean(pipelineOptions?.silenceTrimEnabled);
  const audioNormalizeEnabled = Boolean(pipelineOptions?.audioNormalizeEnabled);
  const subtitleFileName = pipelineOptions?.subtitleFileName?.trim() || '';

  activeCuts.forEach((cut, idx) => {
    const clipIdx = Math.max(0, Math.min(inputFileNames.length - 1, cut.clip_index ?? 0));
    const start = cut.start_sec.toFixed(3);
    const end = cut.end_sec.toFixed(3);

    filterParts.push(
      ...buildVideoSegmentFilter(
        `${clipIdx}:v`,
        idx,
        start,
        end,
        profile,
        pipelineOptions?.framingMode
      )
    );

    if (includeAudio) {
      filterParts.push(
        buildAudioSegmentFilter(`${clipIdx}:a`, idx, start, end, silenceTrimEnabled)
      );
      concatInputs.push(`[v${idx}][a${idx}]`);
    } else {
      concatInputs.push(`[v${idx}]`);
    }
  });

  if (includeAudio) {
    filterParts.push(`${concatInputs.join('')}concat=n=${activeCuts.length}:v=1:a=1[outv][outa]`);
  } else {
    filterParts.push(`${concatInputs.join('')}concat=n=${activeCuts.length}:v=1:a=0[outv]`);
  }

  let finalVideoLabel = '[outv]';
  if (subtitleFileName) {
    const escapedSub = subtitleFileName.replace(/([\\':])/g, '\\$1');
    filterParts.push(`[outv]subtitles=${escapedSub}[outv_sub]`);
    finalVideoLabel = '[outv_sub]';
  }

  let finalAudioLabel = '[outa]';
  if (includeAudio && audioNormalizeEnabled) {
    filterParts.push('[outa]loudnorm=I=-14:TP=-1.5:LRA=11[outa_norm]');
    finalAudioLabel = '[outa_norm]';
  }

  const filterComplex = filterParts.join(';');

  const args = [
    ...inputArgs,
    '-filter_complex',
    filterComplex,
    '-map',
    finalVideoLabel,
    ...(includeAudio ? ['-map', finalAudioLabel] : ['-an']),
    '-c:v',
    'libx264',
    '-profile:v',
    profile.h264Profile,
    '-level',
    '4.1',
    '-preset',
    profile.preset,
    '-crf',
    profile.crf,
    '-maxrate',
    profile.maxrate,
    '-bufsize',
    profile.bufsize,
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(profile.fps),
    ...(includeAudio ? ['-c:a', 'aac', '-b:a', profile.audioBitrate, '-ar', '48000'] : []),
    '-movflags',
    '+faststart',
    outputFileName,
  ];

  return {
    filterComplex,
    args,
    activeCount: activeCuts.length,
  };
}

export interface SequentialMultiClipCutJob {
  orderIndex: number;
  cut: VideoCut;
  segmentFileName: string;
}

export interface SequentialMultiClipBatch {
  clipIndex: number;
  cuts: SequentialMultiClipCutJob[];
}

export interface SequentialMultiClipPlan {
  totalSegments: number;
  clipBatches: SequentialMultiClipBatch[];
  orderedSegmentFileNames: string[];
}

/**
 * Groups active Multi-Clip cuts by source `clip_index` so FFmpeg.wasm can process
 * strictly ONE raw video in RAM/MEMFS at a time, while preserving the exact final
 * cross-clip narrative sequence via `orderIndex` for zero-reencode `concat -c copy`.
 */
export function planSequentialMultiClipJobs(
  cuts: VideoCut[],
  clipCount: number,
  jobId = 'job'
): SequentialMultiClipPlan {
  if (clipCount <= 0) {
    throw new Error('Se necesita al menos un clip de entrada para renderizar.');
  }

  const activeCuts = filterEditedCuts(cuts, true);
  if (activeCuts.length === 0) {
    throw new Error('Activa al menos un corte antes de renderizar el vídeo combinado.');
  }

  const orderedSegmentFileNames: string[] = [];
  const batchMap = new Map<number, SequentialMultiClipCutJob[]>();

  activeCuts.forEach((cut, orderIndex) => {
    const safeClipIdx = Math.max(0, Math.min(clipCount - 1, cut.clip_index ?? 0));
    const padded = String(orderIndex).padStart(3, '0');
    const segmentFileName = `seg_${jobId}_${padded}.mp4`;
    orderedSegmentFileNames.push(segmentFileName);

    const list = batchMap.get(safeClipIdx) ?? [];
    list.push({
      orderIndex,
      cut: { ...cut, clip_index: safeClipIdx },
      segmentFileName,
    });
    batchMap.set(safeClipIdx, list);
  });

  const clipBatches: SequentialMultiClipBatch[] = Array.from(batchMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([clipIndex, batchCuts]) => ({
      clipIndex,
      cuts: batchCuts,
    }));

  return {
    totalSegments: activeCuts.length,
    clipBatches,
    orderedSegmentFileNames,
  };
}

export type SegmentAudioMode = 'source' | 'silent' | 'none';

/**
 * Builds FFmpeg arguments to trim, frame (9:16), normalize audio (-14 LUFS), optionally
 * burn cut-local ASS subtitles, and encode ONE cut from a single loaded clip into a
 * uniform-parameter intermediate MP4 segment (`-video_track_timescale 90000`, uniform fps,
 * yuv420p, stereo 48kHz AAC) ready for zero-reencode `concat -c copy`.
 */
export function buildSingleSegmentFfmpegArgs(
  cut: VideoCut,
  inputFileName: string,
  outputFileName: string,
  audioMode: SegmentAudioMode = 'source',
  exportQuality: ExportQuality = 'high_1080p',
  pipelineOptions?: FfmpegPipelineOptions
): FfmpegFilterBuild {
  const startSec = Math.max(0, Number(cut.start_sec) || 0);
  const endSec = Math.max(startSec + 0.15, Number(cut.end_sec) || startSec + 0.15);
  const start = startSec.toFixed(3);
  const end = endSec.toFixed(3);
  const duration = (endSec - startSec).toFixed(3);

  const profile = EXPORT_QUALITY_PROFILES[normalizeExportQuality(exportQuality)];
  const silenceTrimEnabled = Boolean(pipelineOptions?.silenceTrimEnabled);
  const audioNormalizeEnabled = Boolean(pipelineOptions?.audioNormalizeEnabled);
  const subtitleFileName = pipelineOptions?.subtitleFileName?.trim() || '';

  const filterParts: string[] = [
    ...buildVideoSegmentFilter('0:v', 0, start, end, profile, pipelineOptions?.framingMode),
  ];

  let finalVideoLabel = '[v0]';
  if (subtitleFileName) {
    const escapedSub = subtitleFileName.replace(/([\\':])/g, '\\$1');
    filterParts.push(`[v0]subtitles=${escapedSub}[v0_sub]`);
    finalVideoLabel = '[v0_sub]';
  }

  let finalAudioLabel: string | null = null;
  const extraInputArgs: string[] = [];

  if (audioMode === 'source') {
    filterParts.push(buildAudioSegmentFilter('0:a', 0, start, end, silenceTrimEnabled));
    finalAudioLabel = '[a0]';
    if (audioNormalizeEnabled) {
      filterParts.push('[a0]loudnorm=I=-14:TP=-1.5:LRA=11[a0_norm]');
      finalAudioLabel = '[a0_norm]';
    }
  } else if (audioMode === 'silent') {
    extraInputArgs.push(
      '-f',
      'lavfi',
      '-t',
      duration,
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000'
    );
    filterParts.push(
      `[1:a]atrim=duration=${duration},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a0_sil]`
    );
    finalAudioLabel = '[a0_sil]';
  }

  const filterComplex = filterParts.join(';');

  const args = [
    '-i',
    inputFileName,
    ...extraInputArgs,
    '-filter_complex',
    filterComplex,
    '-map',
    finalVideoLabel,
    ...(finalAudioLabel ? ['-map', finalAudioLabel] : ['-an']),
    '-c:v',
    'libx264',
    '-profile:v',
    profile.h264Profile,
    '-level',
    '4.1',
    '-preset',
    profile.preset,
    '-crf',
    profile.crf,
    '-maxrate',
    profile.maxrate,
    '-bufsize',
    profile.bufsize,
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(profile.fps),
    '-video_track_timescale',
    '90000',
    ...(finalAudioLabel
      ? ['-c:a', 'aac', '-b:a', profile.audioBitrate, '-ar', '48000', '-ac', '2', '-shortest']
      : []),
    '-movflags',
    '+faststart',
    outputFileName,
  ];

  return {
    filterComplex,
    args,
    activeCount: 1,
  };
}

/**
 * Generates the FFmpeg concat demuxer playlist file (`file 'seg_000.mp4'`).
 */
export function buildConcatListContent(segmentFileNames: string[]): string {
  return (
    segmentFileNames
      .map((name) => `file '${name.replace(/'/g, "'\\''")}'`)
      .join('\n') + '\n'
  );
}

/**
 * Builds the zero-reencode FFmpeg concat demuxer command (`-c copy`) that joins
 * uniformly encoded intermediate segments using near-zero RAM in ~1 second.
 */
export function buildConcatCopyFfmpegArgs(
  concatListFileName: string,
  outputFileName: string
): string[] {
  return [
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatListFileName,
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    outputFileName,
  ];
}

/**
 * Recommends offloading render to the PC worker for Multi-Clip projects or videos > 100 MB.
 */
export function shouldRecommendPcRender(input: {
  sizeBytes?: number;
  isMultiClip?: boolean;
}): boolean {
  return Boolean(input.isMultiClip || (Number(input.sizeBytes) || 0) > PC_RENDER_RECOMMENDED_BYTES);
}

export function formatPcJobStatusLabel(
  status: RenderJobStatus,
  progress = 0,
  target?: import('../types').RenderJobTarget,
  stage?: string
): string {
  const pct = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  const isCloud = target === 'cloud';
  switch (status) {
    case 'pending':
      return isCloud ? 'En cola nube' : 'En cola PC';
    case 'processing': {
      const normalizedStage = typeof stage === 'string' ? stage.trim().toLowerCase() : '';
      if (normalizedStage) {
        switch (normalizedStage) {
          case 'descarga':
          case 'download':
            return isCloud
              ? `Descargando clips en la nube (${pct}%)`
              : `Cargando clips en PC (${pct}%)`;
          case 'segment':
          case 'segment_done':
          case 'segments':
            return isCloud
              ? `Procesando cortes en la nube (${pct}%)`
              : `Procesando cortes en PC (${pct}%)`;
          case 'concat':
            return `Uniendo segmentos (${pct}%)`;
          case 'loudnorm_measure':
          case 'loudnorm':
            return `Normalizando audio (${pct}%)`;
          case 'final_assembly':
          case 'assembly':
            return `Montaje final (${pct}%)`;
          case 'subida':
          case 'upload':
            return `Subiendo MP4 final (${pct}%)`;
          default:
            return `${stage!.trim()} (${pct}%)`;
        }
      }
      return isCloud ? `Renderizando en la nube (${pct}%)` : `Renderizando en PC (${pct}%)`;
    }
    case 'completed':
      return 'Completado';
    case 'error':
      return 'Error';
    default:
      return isCloud ? 'En cola nube' : 'En cola PC';
  }
}

export const DEFAULT_WHISPER_MODEL: WhisperModelId = 'small';

export function normalizeWhisperModel(raw: unknown): WhisperModelId {
  return raw === 'medium' ? 'medium' : 'small';
}

export const DEFAULT_PROCESS_ENGINE: import('../types').ProcessEngineMode = 'auto';

export function normalizeProcessEngine(raw: unknown): import('../types').ProcessEngineMode {
  if (raw === 'pc' || raw === 'cloud' || raw === 'auto') {
    return raw;
  }
  return DEFAULT_PROCESS_ENGINE;
}

export function getDefaultTargetDurationForPreset(preset: EditStylePreset): number {
  switch (preset) {
    case 'express_summary':
      return 35;
    case 'agile_vlog':
      return 50;
    case 'funny_jumpcut':
    default:
      return 42;
  }
}

export function formatAnalyzeStageLabel(
  stage?: AnalyzeJobStage,
  status?: AnalyzeJobStatus,
  progress = 0,
  target?: import('../types').RenderJobTarget
): string {
  const pct = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  const isPc = target === 'pc';
  if (status === 'analyzed') return 'Historia lista para revisar';
  if (status === 'error') {
    return isPc ? 'Error en análisis en PC' : 'Error en análisis en la nube';
  }
  if (status === 'pending') {
    return isPc ? 'En cola PC (análisis)...' : 'En cola nube (análisis)...';
  }

  switch (stage) {
    case 'descarga':
      return isPc
        ? `Cargando clips en PC (${pct}%)...`
        : `Descargando clips en la nube (${pct}%)...`;
    case 'transcripcion':
      return `Transcribiendo audio (${pct}%)...`;
    case 'vision':
      return `Gemini viendo el vídeo (${pct}%)...`;
    case 'guion':
      return `Montando la historia (${pct}%)...`;
    case 'revision':
      return `Revisando coherencia del guion (${pct}%)...`;
    default:
      return isPc ? `Analizando en PC (${pct}%)...` : `Analizando en la nube (${pct}%)...`;
  }
}

export function generatePcRenderJobId(nowMs = Date.now()): string {
  const stamp = nowMs.toString(36);
  const rand = Math.random().toString(36).slice(2, 7);
  return `${stamp}_${rand}`;
}

export function normalizeBrollDensity(raw: unknown): BrollDensity {
  return raw === 'baja' || raw === 'alta' ? raw : 'media';
}

export function normalizeAnalyzeDurationMode(
  raw: unknown,
  fallback: AnalyzeDurationMode = 'objetivo'
): AnalyzeDurationMode {
  return raw === 'libre' || raw === 'objetivo' ? raw : fallback;
}

export function normalizeAnalyzeCoverageMode(
  raw: unknown,
  fallback: AnalyzeCoverageMode = 'principal'
): AnalyzeCoverageMode {
  return raw === 'todo' || raw === 'principal' ? raw : fallback;
}

export function normalizeTranscriptionVocabulary(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .split(',')
    .map((term) => term.trim())
    .filter(Boolean)
    .join(', ');
}

export function resolveAnalyzeDurationChoice(
  choice: AnalyzeDurationPresetChoice,
  stylePreset: EditStylePreset
): { durationMode: AnalyzeDurationMode; targetDurationSec: number } {
  if (choice === 'unlimited') {
    return { durationMode: 'libre', targetDurationSec: 180 };
  }
  if (choice === 'long_180') {
    return { durationMode: 'objetivo', targetDurationSec: 180 };
  }
  if (choice === 'medium_90') {
    return { durationMode: 'objetivo', targetDurationSec: 90 };
  }
  return {
    durationMode: 'objetivo',
    targetDurationSec: getDefaultTargetDurationForPreset(stylePreset),
  };
}

export function inferAnalyzeDurationChoice(
  durationMode?: AnalyzeDurationMode,
  targetDurationSec?: number,
  isMultiClip?: boolean
): AnalyzeDurationPresetChoice {
  if (durationMode === 'libre') return 'unlimited';
  if (durationMode === 'objetivo') {
    if (typeof targetDurationSec === 'number' && Number.isFinite(targetDurationSec)) {
      if (Math.abs(targetDurationSec - 180) <= 15) return 'long_180';
      if (Math.abs(targetDurationSec - 90) <= 15) return 'medium_90';
    }
    return 'preset';
  }
  return isMultiClip ? 'unlimited' : 'preset';
}

/**
 * Builds the canonical `analyze_<jobId>.json` manifest (`kind: "analyze"`) consumed by
 * `worker/pc-worker.mjs` (`target: "pc"`) or GitHub Actions `worker/cloud-worker.mjs` (`target: "cloud"`).
 */
export function buildAnalyzeJobManifest(input: {
  sourceFiles: AnalyzeJobSourceFile[];
  model: string;
  whisperModel?: WhisperModelId;
  stylePreset: EditStylePreset;
  customInstruction?: string;
  targetDurationSec?: number;
  durationMode?: AnalyzeDurationMode;
  coverageMode?: AnalyzeCoverageMode;
  transcriptionVocabulary?: string;
  tiktokOptions: TikTokEditOptions;
  voiceoverBrollEnabled?: boolean;
  brollDensity?: BrollDensity;
  brollSmoothPanEnabled?: boolean;
  brollAmbientAudioEnabled?: boolean;
  target?: import('../types').RenderJobTarget;
  queueItemId?: string;
  projectName?: string;
  projectFolderId?: string;
  projectFolderName?: string;
  imageFiles?: ProjectImageFile[];
  isMultiClip?: boolean;
  jobId?: string;
  createdAt?: string;
}): AnalyzeJobManifest {
  if (!Array.isArray(input.sourceFiles) || input.sourceFiles.length === 0) {
    throw new Error('Se necesita al menos un clip fuente para lanzar el análisis remoto.');
  }

  const isMultiClip = Boolean(input.isMultiClip || input.sourceFiles.length > 1);
  const normalizedOpts = normalizeTikTokOptions(input.tiktokOptions);
  const durationMode = normalizeAnalyzeDurationMode(
    input.durationMode,
    isMultiClip ? 'libre' : 'objetivo'
  );
  const coverageMode = normalizeAnalyzeCoverageMode(
    input.coverageMode,
    isMultiClip ? 'todo' : 'principal'
  );
  const targetDurationSec = Math.max(
    15,
    Math.min(
      300,
      Math.round(Number(input.targetDurationSec) || getDefaultTargetDurationForPreset(input.stylePreset))
    )
  );
  const cleanedVocabulary = normalizeTranscriptionVocabulary(input.transcriptionVocabulary);
  const createdAt = input.createdAt || new Date().toISOString();
  const target: import('../types').RenderJobTarget = input.target === 'pc' ? 'pc' : 'cloud';
  const normalizedImageFiles =
    Array.isArray(input.imageFiles) && input.imageFiles.length > 0
      ? input.imageFiles.map((img) => ({
          name: img.name,
          driveFileId: img.driveFileId,
          ...(img.relativePath ? { relativePath: img.relativePath } : {}),
          mimeType: img.mimeType,
          ...(img.modifiedTime ? { modifiedTime: img.modifiedTime } : {}),
          ...(img.thumbnailLink ? { thumbnailLink: img.thumbnailLink } : {}),
        }))
      : undefined;

  return {
    jobId: input.jobId || generatePcRenderJobId(),
    kind: 'analyze',
    target,
    createdAt,
    updatedAt: createdAt,
    status: 'pending',
    progress: 0,
    stage: 'descarga',
    sourceFiles: input.sourceFiles.map((s) => ({
      name: s.name,
      driveFileId: s.driveFileId,
      ...(s.relativePath ? { relativePath: s.relativePath } : {}),
      ...(s.modifiedTime ? { modifiedTime: s.modifiedTime } : {}),
      ...(s.uploadedTempSource ? { uploadedTempSource: true } : {}),
    })),
    options: {
      model: sanitizeGeminiModelName(input.model, DEFAULT_GEMINI_MODEL),
      whisperModel: normalizeWhisperModel(input.whisperModel),
      stylePreset: normalizeStylePreset(input.stylePreset),
      ...(input.customInstruction?.trim()
        ? { customInstruction: input.customInstruction.trim() }
        : {}),
      targetDurationSec,
      durationMode,
      coverageMode,
      ...(cleanedVocabulary ? { transcriptionVocabulary: cleanedVocabulary } : {}),
      silenceTrimEnabled: normalizedOpts.silenceTrimEnabled,
      subtitlesEnabled: normalizedOpts.subtitlesEnabled,
      voiceoverBrollEnabled: input.voiceoverBrollEnabled !== false,
      brollDensity: normalizeBrollDensity(input.brollDensity),
      brollSmoothPanEnabled: input.brollSmoothPanEnabled !== false,
      brollAmbientAudioEnabled: Boolean(input.brollAmbientAudioEnabled),
    },
    ...(input.queueItemId ? { queueItemId: input.queueItemId } : {}),
    ...(input.projectName ? { projectName: input.projectName } : {}),
    ...(input.projectFolderId ? { projectFolderId: input.projectFolderId } : {}),
    ...(input.projectFolderName ? { projectFolderName: input.projectFolderName } : {}),
    ...(normalizedImageFiles ? { imageFiles: normalizedImageFiles } : {}),
    isMultiClip,
  };
}

/**
 * Converts a completed `CloudEditPlan` returned by GitHub Actions into the Studio's `GeminiEditPlan`,
 * preserving word-level timestamps, cut functions, spoken text, hook, story summary, full script,
 * B-roll overlays, discarded clips, and review notes.
 */
export function cloudEditPlanToGeminiEditPlan(
  plan: CloudEditPlan,
  options?: { targetDurationSec?: number }
): GeminiEditPlan {
  const cortes: VideoCut[] = (Array.isArray(plan.cortes) ? plan.cortes : []).map((cut, idx) => {
    const rawImageIndex = Number(cut.imageIndex);
    const hasImageIndex =
      cut.imageIndex !== undefined &&
      cut.imageIndex !== null &&
      Number.isInteger(rawImageIndex) &&
      rawImageIndex >= 0;
    return {
      id: cut.id || `cloud-cut-${idx + 1}`,
      clip_index: Math.max(0, Number(cut.clip_index) || 0),
      ...(hasImageIndex ? { imageIndex: rawImageIndex } : {}),
      start_sec: Number(Math.max(0, Number(cut.start_sec) || 0).toFixed(3)),
      end_sec: Number(Math.max((Number(cut.start_sec) || 0) + 0.15, Number(cut.end_sec) || 0.15).toFixed(3)),
      motivo: String(cut.motivo || 'Corte seleccionado por IA').trim(),
      puntuacion_interes: Math.max(1, Math.min(10, Math.round(Number(cut.puntuacion_interes) || 8))),
      enabled: true,
      funcion: cut.funcion,
      texto: String(cut.texto || '').trim(),
      words: Array.isArray(cut.words)
        ? cut.words.map((w) => ({
            start: Number(Number(w.start).toFixed(3)),
            end: Number(Number(w.end).toFixed(3)),
            text: String(w.text || '').trim(),
          }))
        : [],
    };
  });

  const overlays: PlanOverlay[] = Array.isArray(plan.overlays)
    ? plan.overlays
        .filter((ov) => ov && ov.anchorCutId)
        .map((ov, idx) => {
          const rawImageIndex = Number(ov.imageIndex);
          const hasImageIndex =
            ov.imageIndex !== undefined &&
            ov.imageIndex !== null &&
            Number.isInteger(rawImageIndex) &&
            rawImageIndex >= 0;
          return {
            id: ov.id || `ov-${idx + 1}`,
            anchorCutId: String(ov.anchorCutId),
            clip_index: Math.max(0, Number(ov.clip_index) || 0),
            ...(hasImageIndex ? { imageIndex: rawImageIndex } : {}),
            start_sec: Number(Math.max(0, Number(ov.start_sec) || 0).toFixed(3)),
            end_sec: Number(
              Math.max((Number(ov.start_sec) || 0) + 0.15, Number(ov.end_sec) || 0.15).toFixed(3)
            ),
            offsetSec: Number(Math.max(0, Number(ov.offsetSec) || 0).toFixed(3)),
            motivo: String(ov.motivo || 'Plano recurso sobre voz').trim(),
            encuadreX: Number(
              Math.max(0, Math.min(1, Number.isFinite(Number(ov.encuadreX)) ? Number(ov.encuadreX) : 0.5)).toFixed(3)
            ),
            enabled: ov.enabled !== false,
          };
        })
    : [];

  const fotos = Array.isArray(plan.fotos)
    ? plan.fotos
        .filter((f) => f && Number.isInteger(Number(f.foto_index)) && Number(f.foto_index) >= 0)
        .map((f) => ({
          foto_index: Number(f.foto_index),
          descripcion: String(f.descripcion || '').trim(),
          lugar: String(f.lugar || '').trim(),
          calidad: (
            f.calidad === 'movida' || f.calidad === 'oscura' || f.calidad === 'desenfocada'
              ? f.calidad
              : 'ok'
          ) as 'ok' | 'movida' | 'oscura' | 'desenfocada',
          encuadreX: Number(
            Math.max(0, Math.min(1, Number.isFinite(Number(f.encuadreX)) ? Number(f.encuadreX) : 0.5)).toFixed(3)
          ),
          uso_sugerido: (
            f.uso_sugerido === 'overlay' ||
            f.uso_sugerido === 'plano' ||
            f.uso_sugerido === 'ambos' ||
            f.uso_sugerido === 'descartar'
              ? f.uso_sugerido
              : 'ambos'
          ) as 'overlay' | 'plano' | 'ambos' | 'descartar',
        }))
    : [];

  const rawDiscarded = Array.isArray(plan.clipsDescartados)
    ? plan.clipsDescartados
    : Array.isArray(plan.clips_descartados)
    ? plan.clips_descartados
    : [];
  const clipsDescartados: DiscardedClipInfo[] = rawDiscarded
    .filter((d) => d && Number.isInteger(Number(d.clip_index)) && Number(d.clip_index) >= 0)
    .map((d) => ({
      clip_index: Number(d.clip_index),
      motivo: String(d.motivo || 'Sin contenido aprovechable').trim(),
    }));

  const targetSec = Math.round(
    Number(options?.targetDurationSec) || Number(plan.duracionTotalSec) || calculateSelectedDuration(cortes)
  );

  return {
    etiqueta: sanitizeEtiqueta(plan.etiqueta),
    titulo_interno: String(plan.titulo || 'Historia editada en la nube').trim(),
    duracion_objetivo_seg: Math.max(5, targetSec),
    cortes,
    ...(overlays.length > 0 ? { overlays } : {}),
    ...(fotos.length > 0 ? { fotos } : {}),
    ...(clipsDescartados.length > 0 ? { clipsDescartados } : {}),
    gancho: String(plan.gancho || '').trim(),
    historia: String(plan.historia || '').trim(),
    ordenClips: Array.isArray(plan.ordenClips) ? plan.ordenClips : [],
    guionResultante: String(plan.guionResultante || '').trim(),
    revision: plan.revision
      ? {
          coherente: Boolean(plan.revision.coherente),
          notas: Array.isArray(plan.revision.notas) ? plan.revision.notas : [],
        }
      : { coherente: true, notas: [] },
    analysisMode: 'cloud',
  };
}

export const LOCAL_PHOTO_RENDER_ERROR = 'Proyecto con fotos: renderiza en el PC o en la nube';

/**
 * Returns true if any cut or overlay in the edit plan references a project photo via `imageIndex`.
 */
export function planHasPhotoAssets(
  plan?: Pick<GeminiEditPlan, 'cortes' | 'overlays'> | null
): boolean {
  if (!plan) return false;
  const hasCutPhoto =
    Array.isArray(plan.cortes) &&
    plan.cortes.some((cut) => Number.isInteger(cut.imageIndex) && (cut.imageIndex as number) >= 0);
  if (hasCutPhoto) return true;
  return (
    Array.isArray(plan.overlays) &&
    plan.overlays.some((ov) => Number.isInteger(ov.imageIndex) && (ov.imageIndex as number) >= 0)
  );
}

/**
 * Builds the canonical `job_<jobId>.json` manifest consumed by `worker/cloud-worker.mjs`
 * (when `target: "cloud"`) or `worker/pc-worker.mjs` (when `target: "pc"` / omitted)
 * via Google Drive (`_AutoCut_Jobs` -> `_AutoCut_Output`).
 */
export function buildRenderJobManifest(input: {
  item: Pick<
    QueueItem,
    | 'id'
    | 'originalName'
    | 'driveFileId'
    | 'outputFileName'
    | 'isMultiClip'
    | 'projectName'
    | 'projectFolderId'
    | 'projectFolderName'
    | 'imageFiles'
    | 'sourceClips'
    | 'analysis'
  >;
  exportQuality: ExportQuality;
  tiktokOptions: TikTokEditOptions;
  subtitleStyle?: SubtitleStyleProfile;
  voiceoverBrollEnabled?: boolean;
  brollDensity?: BrollDensity;
  brollSmoothPanEnabled?: boolean;
  brollAmbientAudioEnabled?: boolean;
  target?: import('../types').RenderJobTarget;
  sourceFilesOverride?: RenderJobSourceFile[];
  imageFiles?: ProjectImageFile[];
  projectFolderId?: string;
  projectFolderName?: string;
  jobId?: string;
  createdAt?: string;
}): RenderJobManifest {
  const { item, exportQuality, tiktokOptions } = input;
  const plan = item.analysis;
  if (!plan) {
    throw new Error('Este vídeo todavía no tiene un plan de cortes analizado por Gemini.');
  }

  const activeCuts = filterEditedCuts(plan.cortes, true);
  if (activeCuts.length === 0) {
    throw new Error('Activa al menos un corte antes de enviar el trabajo de renderizado.');
  }

  const normalizedOpts = normalizeTikTokOptions(tiktokOptions);
  const voiceoverBrollEnabled = input.voiceoverBrollEnabled !== false;
  const brollDensity = normalizeBrollDensity(input.brollDensity);
  const brollSmoothPanEnabled = input.brollSmoothPanEnabled !== false;
  const brollAmbientAudioEnabled = Boolean(input.brollAmbientAudioEnabled);

  const isMulti = Boolean(item.isMultiClip && item.sourceClips && item.sourceClips.length > 0);
  const resolvedProjectFolderId = input.projectFolderId ?? item.projectFolderId;
  const resolvedProjectFolderName = input.projectFolderName ?? item.projectFolderName;
  const rawImageFiles = input.imageFiles ?? item.imageFiles;
  const normalizedImageFiles =
    Array.isArray(rawImageFiles) && rawImageFiles.length > 0
      ? rawImageFiles.map((img) => ({
          name: img.name,
          driveFileId: img.driveFileId,
          ...(img.relativePath ? { relativePath: img.relativePath } : {}),
          mimeType: img.mimeType,
          ...(img.modifiedTime ? { modifiedTime: img.modifiedTime } : {}),
          ...(img.thumbnailLink ? { thumbnailLink: img.thumbnailLink } : {}),
        }))
      : undefined;

  const sourceFiles: RenderJobSourceFile[] =
    input.sourceFilesOverride && input.sourceFilesOverride.length > 0
      ? input.sourceFilesOverride.map((src) => ({
          name: src.name,
          ...(src.driveFileId ? { driveFileId: src.driveFileId } : {}),
          ...(src.relativePath ? { relativePath: src.relativePath } : {}),
          ...(src.modifiedTime ? { modifiedTime: src.modifiedTime } : {}),
          ...(src.uploadedTempSource ? { uploadedTempSource: true } : {}),
        }))
      : isMulti
      ? item.sourceClips!.map((clip) => ({
          name: clip.originalName,
          ...(clip.driveFileId ? { driveFileId: clip.driveFileId } : {}),
          ...(clip.relativePath ? { relativePath: clip.relativePath } : {}),
        }))
      : [
          {
            name: item.originalName,
            ...(item.driveFileId ? { driveFileId: item.driveFileId } : {}),
          },
        ];

  const rawOutputName =
    item.outputFileName?.trim() ||
    (isMulti
      ? buildCombinedEditedFilename(item.projectName || item.originalName, plan.etiqueta)
      : buildEditedFilename(item.originalName, plan.etiqueta));
  const outputFileName = rawOutputName.toLowerCase().endsWith('.mp4')
    ? rawOutputName
    : `${rawOutputName}.mp4`;

  const photoInventoryByIndex = new Map(
    (Array.isArray(plan.fotos) ? plan.fotos : []).map((f) => [f.foto_index, f])
  );

  const cuts = activeCuts.map((cut) => {
    const isPhotoCut = Number.isInteger(cut.imageIndex) && (cut.imageIndex as number) >= 0;
    if (isPhotoCut) {
      const imageIndex = cut.imageIndex as number;
      const duration = Number(Math.max(0.15, cut.end_sec - cut.start_sec).toFixed(3));
      const photoMeta = photoInventoryByIndex.get(imageIndex);
      const rawEncuadre = photoMeta ? Number(photoMeta.encuadreX) : NaN;
      const encuadreX = Number.isFinite(rawEncuadre)
        ? Number(Math.max(0, Math.min(1, rawEncuadre)).toFixed(3))
        : undefined;
      return {
        clipIndex: 0,
        imageIndex,
        ...(encuadreX !== undefined ? { encuadreX } : {}),
        start: 0,
        end: duration,
      };
    }

    const validWords = Array.isArray(cut.words)
      ? cut.words
          .map((w) => ({
            start: Number(Number(w?.start).toFixed(3)),
            end: Number(Number(w?.end).toFixed(3)),
            text: String(w?.text || '').trim(),
          }))
          .filter(
            (w) =>
              Boolean(w.text) &&
              Number.isFinite(w.start) &&
              Number.isFinite(w.end) &&
              w.end >= w.start
          )
      : [];

    return {
      clipIndex: Math.max(0, Math.min(sourceFiles.length - 1, cut.clip_index ?? 0)),
      start: Number(Math.max(0, cut.start_sec).toFixed(3)),
      end: Number(Math.max(cut.start_sec + 0.15, cut.end_sec).toFixed(3)),
      ...(validWords.length > 0 ? { words: validWords } : {}),
    };
  });

  const activeCutIndexById = new Map<string, number>();
  activeCuts.forEach((c, idx) => {
    activeCutIndexById.set(c.id, idx);
  });

  const activeOverlays: RenderJobOverlay[] =
    voiceoverBrollEnabled && Array.isArray(plan.overlays)
      ? plan.overlays
          .filter((ov) => ov && ov.enabled !== false && activeCutIndexById.has(ov.anchorCutId))
          .map((ov) => {
            const cutIdx = activeCutIndexById.get(ov.anchorCutId)!;
            const anchorCut = activeCuts[cutIdx];
            const anchorDur = Math.max(0.15, anchorCut.end_sec - anchorCut.start_sec);
            const isPhotoOverlay =
              Number.isInteger(ov.imageIndex) && (ov.imageIndex as number) >= 0;
            const start = isPhotoOverlay ? 0 : Number(Math.max(0, ov.start_sec).toFixed(3));
            const end = isPhotoOverlay
              ? Number(Math.max(0.15, ov.end_sec - ov.start_sec).toFixed(3))
              : Number(Math.max(start + 0.15, ov.end_sec).toFixed(3));
            const offsetSec = Number(
              Math.max(0, Math.min(anchorDur - 0.15, ov.offsetSec)).toFixed(3)
            );
            const photoMeta = isPhotoOverlay
              ? photoInventoryByIndex.get(ov.imageIndex as number)
              : undefined;
            const fallbackEncuadre =
              photoMeta && Number.isFinite(Number(photoMeta.encuadreX))
                ? Number(photoMeta.encuadreX)
                : 0.5;
            const encuadreX = Number(
              Math.max(
                0,
                Math.min(
                  1,
                  Number.isFinite(Number(ov.encuadreX)) ? Number(ov.encuadreX) : fallbackEncuadre
                )
              ).toFixed(3)
            );
            return {
              id: ov.id,
              anchorCutId: ov.anchorCutId,
              cutIndex: cutIdx,
              clipIndex: isPhotoOverlay
                ? 0
                : Math.max(0, Math.min(sourceFiles.length - 1, ov.clip_index ?? 0)),
              ...(isPhotoOverlay ? { imageIndex: ov.imageIndex as number } : {}),
              start,
              end,
              offsetSec,
              encuadreX,
            };
          })
          .filter(
            (ov) =>
              ov.offsetSec + (ov.end - ov.start) <=
              activeCuts[ov.cutIndex].end_sec - activeCuts[ov.cutIndex].start_sec + 0.05
          )
      : [];

  let subtitlesData: RenderJobManifest['options']['subtitlesData'];
  if (normalizedOpts.subtitlesEnabled && plan.subtitulos && plan.subtitulos.length > 0) {
    const remapped = remapSubtitlesToFinalTimeline(plan.subtitulos, activeCuts);
    if (remapped.length > 0) {
      subtitlesData = remapped.map((block) => ({
        start: Number(block.start_sec.toFixed(2)),
        end: Number(block.end_sec.toFixed(2)),
        text: block.text,
      }));
    }
  }

  return {
    jobId: input.jobId || generatePcRenderJobId(),
    kind: 'render',
    target: input.target || 'pc',
    createdAt: input.createdAt || new Date().toISOString(),
    status: 'pending',
    progress: 0,
    outputFileName,
    sourceFiles,
    cuts,
    ...(activeOverlays.length > 0 ? { overlays: activeOverlays } : {}),
    options: {
      quality: normalizeExportQuality(exportQuality) === 'mobile_fast' ? '720p' : '1080p',
      framing: normalizedOpts.framingMode === 'blur_pad' ? 'blur_bg' : 'center_crop',
      removeSilences: normalizedOpts.silenceTrimEnabled,
      normalizeAudio: normalizedOpts.audioNormalizeEnabled,
      subtitlesEnabled: normalizedOpts.subtitlesEnabled,
      subtitleStyle: normalizeSubtitleStyleProfile(input.subtitleStyle, DEFAULT_SUBTITLE_STYLE),
      voiceoverBrollEnabled,
      brollDensity,
      brollSmoothPanEnabled,
      brollAmbientAudioEnabled,
      ...(subtitlesData ? { subtitlesData } : {}),
    },
    queueItemId: item.id,
    title: plan.titulo_interno,
    etiqueta: plan.etiqueta,
    isMultiClip: isMulti,
    ...(resolvedProjectFolderId ? { projectFolderId: resolvedProjectFolderId } : {}),
    ...(resolvedProjectFolderName ? { projectFolderName: resolvedProjectFolderName } : {}),
    ...(normalizedImageFiles ? { imageFiles: normalizedImageFiles } : {}),
  };
}

export interface DailyAnalyticsPoint {
  dateKey: string;
  label: string;
  count: number;
  savedSec: number;
}

export interface TagBreakdownItem {
  etiqueta: string;
  count: number;
  sharePct: number;
}

export interface QueueAnalyticsSummary {
  totalProcessed: number;
  totalSavedSec: number;
  totalRawSec: number;
  totalFinalSec: number;
  avgReductionPct: number;
  dailySeries: DailyAnalyticsPoint[];
  tagBreakdown: TagBreakdownItem[];
}

export function toLocalDateKey(timestampMs: number): string {
  const d = new Date(timestampMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function computeQueueAnalytics(
  records: AnalyticsRecord[],
  days = 7,
  referenceDateMs = Date.now()
): QueueAnalyticsSummary {
  const dayBuckets = new Map<string, { label: string; count: number; savedSec: number }>();

  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const dt = new Date(referenceDateMs - offset * 86_400_000);
    const key = toLocalDateKey(dt.getTime());
    const label = dt.toLocaleDateString('es-ES', { day: '2-digit', month: 'short' });
    dayBuckets.set(key, { label, count: 0, savedSec: 0 });
  }

  let totalRawSec = 0;
  let totalFinalSec = 0;
  let totalSavedSec = 0;
  const tagCounts = new Map<string, number>();

  for (const rec of records) {
    const raw = Math.max(0, Number(rec.rawDurationSec) || 0);
    const edited = Math.max(0, Number(rec.editedDurationSec) || 0);
    const saved = Math.max(0, raw - edited);

    totalRawSec += raw;
    totalFinalSec += edited;
    totalSavedSec += saved;

    const tag = sanitizeEtiqueta(rec.etiqueta);
    tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);

    const bucket = dayBuckets.get(rec.dateKey);
    if (bucket) {
      bucket.count += 1;
      bucket.savedSec = Number((bucket.savedSec + saved).toFixed(1));
    }
  }

  const totalProcessed = records.length;
  const avgReductionPct =
    totalRawSec > 0 ? Math.round(((totalRawSec - totalFinalSec) / totalRawSec) * 100) : 0;

  const dailySeries: DailyAnalyticsPoint[] = Array.from(dayBuckets.entries()).map(
    ([dateKey, info]) => ({
      dateKey,
      label: info.label,
      count: info.count,
      savedSec: info.savedSec,
    })
  );

  const tagBreakdown: TagBreakdownItem[] = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([etiqueta, count]) => ({
      etiqueta,
      count,
      sharePct: totalProcessed > 0 ? Math.round((count / totalProcessed) * 100) : 0,
    }));

  return {
    totalProcessed,
    totalSavedSec: Number(totalSavedSec.toFixed(1)),
    totalRawSec: Number(totalRawSec.toFixed(1)),
    totalFinalSec: Number(totalFinalSec.toFixed(1)),
    avgReductionPct,
    dailySeries,
    tagBreakdown,
  };
}

export function formatSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0';
  const totalTenths = Math.round(seconds * 10);
  const mins = Math.floor(totalTenths / 600);
  const wholeSecs = Math.floor((totalTenths % 600) / 10);
  const tenths = totalTenths % 10;
  return `${mins}:${String(wholeSecs).padStart(2, '0')}.${tenths}`;
}

export function formatDurationHuman(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0 s';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours} h ${mins} min`;
  if (mins > 0) return `${mins} min ${secs} s`;
  return `${secs} s`;
}

export function formatBytes(bytes?: number | string): string {
  const num = typeof bytes === 'string' ? Number(bytes) : bytes ?? 0;
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let value = num;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 100 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

export interface RecommendedGeminiModel {
  id: string;
  title: string;
  desc: string;
}

export const RECOMMENDED_GEMINI_MODELS: RecommendedGeminiModel[] = [
  {
    id: 'gemini-3.8-flash',
    title: 'gemini-3.8-flash',
    desc: 'Por defecto · Rápido, actualizado e ideal para clips cortos y vlogs diarios.',
  },
  {
    id: 'gemini-4-hydrogen',
    title: 'gemini-4-hydrogen',
    desc: 'Alternativa Flash de nueva generación para análisis multimodal ágil.',
  },
  {
    id: 'gemini-3.1-flash-lite',
    title: 'gemini-3.1-flash-lite',
    desc: 'Opción ultraligera y rápida para brutos cortos o máxima cuota.',
  },
];

const RETIRED_GEMINI_MODEL_PATTERN = /^gemini-(1\.|2\.)/i;
const VALID_GEMINI_MODEL_PATTERN = /^[a-zA-Z0-9._-]{3,80}$/;

/**
 * Sanitizes a user- or env-provided Gemini model name.
 * Strips optional "models/" prefix, validates safe characters, and automatically
 * migrates retired Gemini 1.x / 2.x names to the active fallback model.
 */
export function sanitizeGeminiModelName(
  value?: unknown,
  fallback: string = DEFAULT_GEMINI_MODEL
): string {
  const safeFallback =
    typeof fallback === 'string' &&
    VALID_GEMINI_MODEL_PATTERN.test(fallback.trim().replace(/^models\//i, '')) &&
    !RETIRED_GEMINI_MODEL_PATTERN.test(fallback.trim().replace(/^models\//i, ''))
      ? fallback.trim().replace(/^models\//i, '')
      : DEFAULT_GEMINI_MODEL;

  if (typeof value !== 'string') return safeFallback;
  const cleaned = value.trim().replace(/^models\//i, '');
  if (!cleaned || !VALID_GEMINI_MODEL_PATTERN.test(cleaned)) {
    return safeFallback;
  }
  if (RETIRED_GEMINI_MODEL_PATTERN.test(cleaned)) {
    return safeFallback;
  }
  return cleaned;
}

export interface ParsedApiError {
  userMessage: string;
  technicalDetail?: string;
  actionHint?: 'settings';
}

function tryExtractNestedErrorMessage(text: string): {
  code?: number;
  status?: string;
  message?: string;
  wasJson: boolean;
} {
  const trimmed = text.trim();
  const jsonStart = trimmed.indexOf('{');
  const jsonEnd = trimmed.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd <= jsonStart) {
    return { wasJson: false };
  }

  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
    const nested =
      parsed && typeof parsed.error === 'object' && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : parsed;

    const code = typeof nested.code === 'number' ? nested.code : undefined;
    const status = typeof nested.status === 'string' ? nested.status : undefined;
    const message = typeof nested.message === 'string' ? nested.message : undefined;
    return { code, status, message, wasJson: true };
  } catch {
    return { wasJson: trimmed.startsWith('{') };
  }
}

/**
 * Converts raw Gemini / HTTP / SDK error strings or objects into clear, human-friendly
 * Spanish messages while keeping technical JSON/stack details separated for collapsible logs.
 */
export function parseHumanReadableApiError(rawError: unknown): ParsedApiError {
  let rawText = '';
  if (rawError instanceof Error) {
    rawText = rawError.message || String(rawError);
  } else if (typeof rawError === 'string') {
    rawText = rawError;
  } else if (rawError && typeof rawError === 'object') {
    const record = rawError as Record<string, unknown>;
    if (typeof record.message === 'string') {
      rawText = record.message;
    } else {
      try {
        rawText = JSON.stringify(rawError);
      } catch {
        rawText = String(rawError);
      }
    }
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      userMessage: 'Ha ocurrido un error inesperado al procesar la solicitud. Inténtalo de nuevo.',
    };
  }

  const extracted = tryExtractNestedErrorMessage(trimmed);
  const diagnostic = `${extracted.status ?? ''} ${extracted.message ?? ''} ${trimmed}`.toLowerCase();
  const httpCode = extracted.code;

  // 1. Model retired / not found (404 / NOT_FOUND)
  if (
    httpCode === 404 ||
    extracted.status === 'NOT_FOUND' ||
    diagnostic.includes('no longer available') ||
    diagnostic.includes('is not found for api version') ||
    (diagnostic.includes('models/') && diagnostic.includes('not found'))
  ) {
    return {
      userMessage:
        'El modelo de IA configurado no está disponible. Revisa o cambia el modelo en Ajustes.',
      technicalDetail: extracted.message || trimmed,
      actionHint: 'settings',
    };
  }

  // 2. Invalid API key / permissions (401 / 403)
  if (
    httpCode === 401 ||
    httpCode === 403 ||
    extracted.status === 'PERMISSION_DENIED' ||
    extracted.status === 'UNAUTHENTICATED' ||
    diagnostic.includes('api_key_invalid') ||
    diagnostic.includes('api key not valid') ||
    diagnostic.includes('gemini_api_key no está configurada')
  ) {
    return {
      userMessage:
        'La clave de la API de Gemini no es válida o no tiene permisos. Revísala en Settings > Secrets.',
      technicalDetail: extracted.message || trimmed,
    };
  }

  // 3. Quota / rate limit exceeded (429)
  if (
    httpCode === 429 ||
    extracted.status === 'RESOURCE_EXHAUSTED' ||
    diagnostic.includes('quota') ||
    diagnostic.includes('rate limit') ||
    diagnostic.includes('too many requests')
  ) {
    return {
      userMessage:
        'Se ha superado la cuota o límite temporal de Gemini. Espera unos segundos o prueba otro modelo en Ajustes.',
      technicalDetail: extracted.message || trimmed,
      actionHint: 'settings',
    };
  }

  // 4. Payload too large (413)
  if (
    httpCode === 413 ||
    diagnostic.includes('payload too large') ||
    diagnostic.includes('file too large') ||
    diagnostic.includes('limit_file_size')
  ) {
    return {
      userMessage:
        'El vídeo supera el tamaño máximo permitido para el análisis. Prueba con un clip más corto o ligero.',
      technicalDetail: extracted.message || trimmed,
    };
  }

  // 5. Upstream service unavailable / overloaded (500 / 503)
  if (
    httpCode === 500 ||
    httpCode === 503 ||
    extracted.status === 'UNAVAILABLE' ||
    extracted.status === 'INTERNAL' ||
    diagnostic.includes('overloaded') ||
    diagnostic.includes('service unavailable')
  ) {
    return {
      userMessage:
        'El servicio de Gemini está temporalmente saturado. Inténtalo de nuevo en unos segundos.',
      technicalDetail: extracted.message || trimmed,
    };
  }

  // 6. Network / timeout / Safari "Load failed" connectivity errors
  if (
    diagnostic.includes('aborterror') ||
    diagnostic.includes('timed out') ||
    diagnostic.includes('tiempo de espera') ||
    diagnostic.includes('timeout')
  ) {
    return {
      userMessage:
        'Tiempo de espera agotado al contactar con el servidor. Comprueba tu conexión e inténtalo de nuevo.',
      technicalDetail: trimmed,
    };
  }

  if (
    diagnostic.includes('load failed') ||
    diagnostic.includes('failed to fetch') ||
    diagnostic.includes('networkerror') ||
    diagnostic.includes('econnrefused') ||
    diagnostic.includes('network request failed')
  ) {
    return {
      userMessage:
        'Conexión interrumpida con el servidor (Safari/red). Comprueba tu conexión a internet e inténtalo de nuevo.',
      technicalDetail: trimmed,
    };
  }

  // 7. Generic JSON API error: never expose raw JSON object directly as headline
  if (extracted.wasJson) {
    return {
      userMessage:
        'La API de Gemini devolvió un error al procesar el vídeo. Revisa la configuración del modelo en Ajustes o inténtalo de nuevo.',
      technicalDetail: extracted.message || trimmed,
      actionHint: 'settings',
    };
  }

  // 8. Already clean human-readable message
  return {
    userMessage: trimmed,
  };
}

// ---------------------------------------------------------------------------
// Lightweight Client-Side Frame Sampling & < 2 MB Payload Budget Helpers
// ---------------------------------------------------------------------------

export const AI_FRAME_MIN_COUNT = 12;
export const AI_FRAME_MAX_COUNT = 16;
export const AI_FRAME_TARGET_WIDTH = 480;
export const AI_FRAME_JPEG_QUALITY = 0.55;
export const AI_MAX_JSON_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MB hard ceiling

export type ErrorPhase = 'Drive' | 'Extracción frames' | 'Análisis IA' | 'FFmpeg';

const EXISTING_PHASE_PREFIX = /^\[(Drive|Extracción frames|Análisis IA|FFmpeg)\]\s*/i;

/**
 * Prefixes an error message with the exact pipeline phase ([Drive], [Extracción frames],
 * [Análisis IA], [FFmpeg]) without duplicating an existing phase tag.
 */
export function formatPhaseError(phase: ErrorPhase, detail: string): string {
  const clean = (detail || '').trim();
  if (!clean) {
    return `[${phase}] Error inesperado.`;
  }
  if (EXISTING_PHASE_PREFIX.test(clean)) {
    return clean;
  }
  return `[${phase}] ${clean}`;
}

export interface ExtractedVideoFrame {
  timestampSec: number;
  dataBase64: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
}

/**
 * Computes evenly distributed seek timestamps across a video timeline.
 * Always produces between 12 and 16 timestamps (capped strictly at AI_FRAME_MAX_COUNT = 16),
 * or fewer only when duration is 0 / unknown.
 */
export function computeFrameTimestamps(
  durationSec: number,
  targetFrames?: number
): number[] {
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  if (safeDuration <= 0.1) {
    return [0];
  }

  const autoCount =
    safeDuration < 20 ? AI_FRAME_MIN_COUNT : safeDuration < 90 ? 14 : AI_FRAME_MAX_COUNT;
  const count = Math.max(
    1,
    Math.min(AI_FRAME_MAX_COUNT, Math.round(targetFrames ?? autoCount))
  );

  if (count === 1) {
    return [Number((safeDuration * 0.5).toFixed(2))];
  }

  // Slight inset from start & end so iOS Safari does not seek past EOF into a black frame
  const startOffset = Math.min(0.15, safeDuration * 0.02);
  const endLimit = Math.max(startOffset, safeDuration - Math.min(0.25, safeDuration * 0.03));
  const span = Math.max(0, endLimit - startOffset);

  const timestamps: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const ratio = i / (count - 1);
    const t = Number((startOffset + span * ratio).toFixed(2));
    timestamps.push(t);
  }
  return timestamps;
}

/**
 * Computes resized canvas dimensions capped to targetWidth (480px by default),
 * preserving aspect ratio and ensuring even dimensions.
 */
export function computeScaledDimensions(
  srcWidth: number,
  srcHeight: number,
  targetWidth: number = AI_FRAME_TARGET_WIDTH
): { width: number; height: number } {
  const safeSrcW = Number.isFinite(srcWidth) && srcWidth > 0 ? srcWidth : targetWidth;
  const safeSrcH = Number.isFinite(srcHeight) && srcHeight > 0 ? srcHeight : Math.round(targetWidth * (16 / 9));
  const maxW = Math.max(64, Math.round(targetWidth));

  const scale = safeSrcW > maxW ? maxW / safeSrcW : 1;
  const width = Math.max(2, Math.round((safeSrcW * scale) / 2) * 2);
  const height = Math.max(2, Math.round((safeSrcH * scale) / 2) * 2);
  return { width, height };
}

function downsampleEvenly<T>(items: T[], targetCount: number): T[] {
  if (items.length <= targetCount) return items;
  if (targetCount <= 1) return items.slice(0, 1);

  const result: T[] = [];
  for (let i = 0; i < targetCount; i += 1) {
    const idx = Math.round((i * (items.length - 1)) / (targetCount - 1));
    result.push(items[idx]);
  }
  return result;
}

export interface BudgetedAiPayload<T extends { frames: ExtractedVideoFrame[] }> {
  payload: T;
  serializedJson: string;
  byteLength: number;
  trimmedFrames: number;
}

/**
 * Enforces strict frame count (<= 16) and JSON payload byte ceiling (< 2 MB)
 * so the browser NEVER sends heavy buffers or triggers HTTP 413 on Cloud Run / proxies.
 */
export function enforceAiPayloadBudget<T extends { frames: ExtractedVideoFrame[] }>(
  inputPayload: T,
  maxBytes: number = AI_MAX_JSON_PAYLOAD_BYTES,
  maxFrames: number = AI_FRAME_MAX_COUNT
): BudgetedAiPayload<T> {
  const originalCount = inputPayload.frames.length;
  if (originalCount === 0) {
    throw new Error(
      formatPhaseError('Extracción frames', 'No se pudo extraer ningún fotograma del vídeo.')
    );
  }

  const encoder = new TextEncoder();
  let currentFrames = downsampleEvenly(inputPayload.frames, Math.max(1, Math.min(AI_FRAME_MAX_COUNT, maxFrames)));
  let payload: T = { ...inputPayload, frames: currentFrames };
  let serializedJson = JSON.stringify(payload);
  let byteLength = encoder.encode(serializedJson).length;

  while (byteLength > maxBytes && currentFrames.length > 1) {
    const nextCount = Math.max(1, currentFrames.length - 1);
    currentFrames = downsampleEvenly(currentFrames, nextCount);
    payload = { ...inputPayload, frames: currentFrames };
    serializedJson = JSON.stringify(payload);
    byteLength = encoder.encode(serializedJson).length;
  }

  if (byteLength > maxBytes) {
    throw new Error(
      formatPhaseError(
        'Extracción frames',
        `El paquete de fotogramas (${formatBytes(byteLength)}) supera el límite seguro de ${formatBytes(maxBytes)}.`
      )
    );
  }

  return {
    payload,
    serializedJson,
    byteLength,
    trimmedFrames: Math.max(0, originalCount - currentFrames.length),
  };
}

export interface PerClipEditPlanResult {
  clipIndex: number;
  fileName: string;
  durationSec: number;
  plan: GeminiEditPlan;
}

/**
 * Merges individual per-clip Gemini edit plans into one coherent Multi-Clip plan,
 * guaranteeing each clip was analyzed separately under the 2 MB payload limit.
 */
export function mergeMultiClipEditPlans(
  perClipResults: PerClipEditPlanResult[],
  options?: { projectName?: string; maxCombinedDurationSec?: number }
): GeminiEditPlan {
  const valid = perClipResults.filter((entry) => entry.plan && entry.plan.cortes.length > 0);
  if (valid.length === 0) {
    throw new Error(
      formatPhaseError('Análisis IA', 'Ninguno de los clips devolvió cortes válidos para combinar.')
    );
  }

  const maxCombinedDuration = options?.maxCombinedDurationSec ?? 60;
  const tagFrequency = new Map<string, number>();

  const taggedCuts: VideoCut[] = [];
  const taggedSubtitles: SubtitleBlock[] = [];

  for (const entry of valid) {
    const tag = sanitizeEtiqueta(entry.plan.etiqueta);
    tagFrequency.set(tag, (tagFrequency.get(tag) ?? 0) + 1);

    entry.plan.cortes.forEach((cut, idx) => {
      taggedCuts.push({
        ...cut,
        id: `mc-clip${entry.clipIndex}-cut${idx + 1}`,
        clip_index: entry.clipIndex,
        enabled: true,
      });
    });

    if (entry.plan.subtitulos?.length) {
      entry.plan.subtitulos.forEach((sub, idx) => {
        taggedSubtitles.push({
          ...sub,
          id: `mc-clip${entry.clipIndex}-sub${idx + 1}`,
          clip_index: entry.clipIndex,
        });
      });
    }
  }

  // Keep highest-interest cuts per clip first, preserving natural clip flow when within budget
  let selectedCuts = [...taggedCuts];
  if (calculateSelectedDuration(selectedCuts) > maxCombinedDuration && selectedCuts.length > valid.length) {
    // Score each cut so we keep at least the top cut from every clip, then fill remaining seconds
    const mustKeepIds = new Set<string>();
    for (const entry of valid) {
      const fromClip = selectedCuts
        .filter((c) => c.clip_index === entry.clipIndex)
        .sort((a, b) => (b.puntuacion_interes ?? 7) - (a.puntuacion_interes ?? 7));
      if (fromClip[0]) mustKeepIds.add(fromClip[0].id);
    }

    const prioritized = [...selectedCuts].sort((a, b) => {
      const aMust = mustKeepIds.has(a.id) ? 1 : 0;
      const bMust = mustKeepIds.has(b.id) ? 1 : 0;
      if (aMust !== bMust) return bMust - aMust;
      return (b.puntuacion_interes ?? 7) - (a.puntuacion_interes ?? 7);
    });

    const keptIds = new Set<string>();
    let accSec = 0;
    for (const cut of prioritized) {
      const dur = Math.max(0, cut.end_sec - cut.start_sec);
      if (mustKeepIds.has(cut.id) || accSec + dur <= maxCombinedDuration) {
        keptIds.add(cut.id);
        accSec += dur;
      }
    }

    selectedCuts = selectedCuts.filter((cut) => keptIds.has(cut.id));
  }

  const bestTag =
    Array.from(tagFrequency.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || 'COMBINADO';

  const combinedTitle = options?.projectName?.trim()
    ? `${options.projectName.trim()} — ${valid.map((v) => v.plan.titulo_interno).slice(0, 2).join(' · ')}`
    : valid
        .map((v) => v.plan.titulo_interno)
        .filter(Boolean)
        .slice(0, 2)
        .join(' + ') || `Resumen combinado (${valid.length} clips)`;

  const finalDuration = Math.max(1, Math.round(calculateSelectedDuration(selectedCuts)));

  return {
    etiqueta: sanitizeEtiqueta(bestTag),
    titulo_interno: combinedTitle.slice(0, 140),
    duracion_objetivo_seg: finalDuration,
    cortes: selectedCuts,
    ...(taggedSubtitles.length > 0 ? { subtitulos: taggedSubtitles } : {}),
  };
}

