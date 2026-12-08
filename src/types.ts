export type GeminiModelId = string;

export interface AppErrorBanner {
  message: string;
  technicalDetail?: string;
  actionHint?: 'settings';
}

export type WatchIntervalSec = 30 | 60 | 300;

export type ActiveView = 'queue' | 'gallery' | 'studio' | 'settings';

export type EditStylePreset = 'funny_jumpcut' | 'agile_vlog' | 'express_summary';

export type ExportQuality = 'mobile_fast' | 'high_1080p';

export type FramingMode = 'center_crop' | 'blur_pad';

export type WhisperModelId = 'small' | 'medium';

export type ProcessEngineMode = 'auto' | 'pc' | 'cloud';

export type BrollDensity = 'baja' | 'media' | 'alta';

export type AnalyzeDurationMode = 'objetivo' | 'libre';

export type AnalyzeCoverageMode = 'principal' | 'todo';

export type AnalyzeDurationPresetChoice = 'preset' | 'medium_90' | 'long_180' | 'unlimited';

export interface DiscardedClipInfo {
  clip_index: number;
  motivo: string;
}

export type SubtitleBackgroundBox = 'none' | 'box';

export type SubtitleHighlightMode = 'none' | 'longest_word' | 'karaoke';

export interface SubtitleStyleProfile {
  id: string;
  nombre: string;
  fontName: string;
  fontFile?: string;
  fontSizePct: number;
  bold: boolean;
  uppercase: boolean;
  primaryColor: string;
  highlightColor: string;
  outlineColor: string;
  outlineWidth: number;
  shadow: number;
  backgroundBox: SubtitleBackgroundBox;
  boxColor: string;
  boxOpacity: number;
  positionPct: number;
  maxWordsPerBlock: number;
  maxCharsPerBlock: number;
  highlightMode: SubtitleHighlightMode;
  popAnimation: boolean;
}

export interface PcWorkerStatus {
  lastSeen: string;
  version?: string;
  encoder?: string;
  whisperDevice?: string;
  whisperModel?: string;
  busy?: boolean;
}

export type PlanCutFunction =
  | 'gancho'
  | 'contexto'
  | 'desarrollo'
  | 'climax'
  | 'remate'
  | 'cierre'
  | 'recurso';

export type AnalyzeJobStage = 'descarga' | 'transcripcion' | 'vision' | 'guion' | 'revision';

export type AnalyzeJobStatus = 'pending' | 'processing' | 'analyzed' | 'error';

export interface TikTokEditOptions {
  subtitlesEnabled: boolean;
  silenceTrimEnabled: boolean;
  audioNormalizeEnabled: boolean;
  framingMode: FramingMode;
}

export type QueueStage =
  | 'pending'
  | 'downloading'
  | 'analyzing'
  | 'review'
  | 'rendering'
  | 'uploading'
  | 'completed'
  | 'error';

export interface AppSettings {
  folderId: string;
  model: GeminiModelId;
  whisperModel: WhisperModelId;
  processEngine: ProcessEngineMode;
  watchIntervalSec: WatchIntervalSec;
  autoWatchEnabled: boolean;
  autoUploadEnabled: boolean;
  exportQuality: ExportQuality;
  voiceoverBrollEnabled: boolean;
  brollDensity: BrollDensity;
  brollSmoothPanEnabled: boolean;
  brollAmbientAudioEnabled: boolean;
  defaultSubtitleStyleId: string;
  transcriptionVocabulary: string;
}

export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType?: string;
  size?: string;
  modifiedTime?: string;
  webViewLink?: string;
  thumbnailLink?: string;
  parentFolderName?: string;
}

export interface ProjectImageFile {
  name: string;
  driveFileId: string;
  relativePath?: string;
  mimeType: string;
  modifiedTime?: string;
  thumbnailLink?: string;
}

export interface ProjectFolderScan {
  folderId: string;
  folderName: string;
  videos: DriveFileMeta[];
  images: DriveFileMeta[];
  alreadyEdited: boolean;
}

export interface WordTimestamp {
  start: number;
  end: number;
  text: string;
}

export interface VideoCut {
  id: string;
  clip_index: number;
  imageIndex?: number;
  start_sec: number;
  end_sec: number;
  motivo: string;
  puntuacion_interes?: number;
  enabled: boolean;
  words?: WordTimestamp[];
  funcion?: PlanCutFunction;
  texto?: string;
}

export interface SubtitleBlock {
  id: string;
  clip_index: number;
  start_sec: number;
  end_sec: number;
  text: string;
}

export interface CloudPlanRevision {
  coherente: boolean;
  notas: string[];
}

export interface PhotoInventoryEntry {
  foto_index: number;
  descripcion: string;
  lugar: string;
  calidad: 'ok' | 'movida' | 'oscura' | 'desenfocada';
  encuadreX: number;
  uso_sugerido: 'overlay' | 'plano' | 'ambos' | 'descartar';
}

export interface PlanCut {
  id: string;
  clip_index: number;
  imageIndex?: number;
  start_sec: number;
  end_sec: number;
  funcion: PlanCutFunction;
  motivo: string;
  texto: string;
  words: WordTimestamp[];
  puntuacion_interes: number;
}

export interface PlanOverlay {
  id: string;
  anchorCutId: string;
  clip_index: number;
  imageIndex?: number;
  start_sec: number;
  end_sec: number;
  offsetSec: number;
  motivo: string;
  encuadreX: number;
  enabled?: boolean;
}

export interface CloudEditPlan {
  titulo: string;
  etiqueta: string;
  gancho: string;
  historia: string;
  ordenClips: number[];
  duracionTotalSec: number;
  guionResultante: string;
  revision: CloudPlanRevision;
  cortes: PlanCut[];
  overlays?: PlanOverlay[];
  fotos?: PhotoInventoryEntry[];
  clipsDescartados?: DiscardedClipInfo[];
  clips_descartados?: DiscardedClipInfo[];
}

export interface GeminiEditPlan {
  etiqueta: string;
  titulo_interno: string;
  duracion_objetivo_seg: number;
  cortes: VideoCut[];
  overlays?: PlanOverlay[];
  fotos?: PhotoInventoryEntry[];
  subtitulos?: SubtitleBlock[];
  /** Present when generated by Cloud Whisper + Multimodal Gemini analysis */
  gancho?: string;
  historia?: string;
  ordenClips?: number[];
  guionResultante?: string;
  revision?: CloudPlanRevision;
  clipsDescartados?: DiscardedClipInfo[];
  analysisMode?: 'cloud' | 'fast';
}

export interface SourceClipRef {
  id: string;
  source: 'drive' | 'local' | 'demo';
  driveFileId?: string;
  relativePath?: string;
  modifiedTime?: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec?: number;
  rawBlob?: Blob;
  rawUrl?: string;
}

export interface QueueItem {
  id: string;
  source: 'drive' | 'local' | 'demo';
  driveFileId?: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  modifiedTime?: string;
  durationSec?: number;
  stage: QueueStage;
  stageDetail?: string;
  progress: number;
  errorMessage?: string;
  rawBlob?: Blob;
  rawUrl?: string;
  editedBlob?: Blob;
  editedUrl?: string;
  editedSizeBytes?: number;
  cachedInIndexedDb?: boolean;
  outputFileName?: string;
  uploadedDriveId?: string;
  uploadedWebViewLink?: string;
  geminiFileCleaned?: boolean;
  analysis?: GeminiEditPlan;
  stylePreset?: EditStylePreset;
  customInstruction?: string;
  exportQuality?: ExportQuality;
  tiktokOptions?: TikTokEditOptions;
  isMultiClip?: boolean;
  projectName?: string;
  projectFolderId?: string;
  projectFolderName?: string;
  sourceClips?: SourceClipRef[];
  imageFiles?: ProjectImageFile[];
  pcJobId?: string;
  pcJobFileId?: string;
  pcJobTarget?: RenderJobTarget;
  pcJobStatus?: RenderJobStatus;
  pcJobStage?: string;
  pcJobProgress?: number;
  pcJobError?: string;
  pcJobCreatedAt?: string;
  pcOutputDriveId?: string;
  pcOutputWebViewLink?: string;
  analyzeJobId?: string;
  analyzeJobFileId?: string;
  analyzeJobTarget?: RenderJobTarget;
  analyzeJobStatus?: AnalyzeJobStatus;
  analyzeJobStage?: AnalyzeJobStage;
  analyzeJobProgress?: number;
  analyzeJobError?: string;
  analyzeJobCreatedAt?: string;
  analyzeDurationMode?: AnalyzeDurationMode;
  analyzeCoverageMode?: AnalyzeCoverageMode;
  analyzeTargetDurationSec?: number;
  cloudWorkflowRunUrl?: string | null;
  completedAt?: number;
  lastUpdated: number;
}

export interface PendingDriveUpload {
  itemId: string;
  fileName: string;
  folderId: string;
  sizeBytes: number;
}

export interface AnalyticsRecord {
  id: string;
  dateKey: string; // YYYY-MM-DD
  processedAt: number;
  etiqueta: string;
  rawDurationSec: number;
  editedDurationSec: number;
  isMultiClip?: boolean;
  clipCount?: number;
}

export type RenderJobStatus = 'pending' | 'processing' | 'completed' | 'error';

export type RenderJobTarget = 'pc' | 'cloud';

export interface RenderJobSourceFile {
  name: string;
  driveFileId?: string;
  relativePath?: string;
  modifiedTime?: string;
  /** True ONLY for local clips uploaded by the PWA into `_AutoCut_Jobs/_sources/` (safe to auto-delete on completion). */
  uploadedTempSource?: boolean;
}

export interface RenderJobCut {
  clipIndex: number;
  imageIndex?: number;
  encuadreX?: number;
  start: number;
  end: number;
  words?: WordTimestamp[];
}

export interface RenderJobSubtitleBlock {
  start: number;
  end: number;
  text: string;
}

export interface RenderJobOverlay {
  id: string;
  anchorCutId?: string;
  cutIndex: number;
  clipIndex: number;
  imageIndex?: number;
  start: number;
  end: number;
  offsetSec: number;
  encuadreX: number;
}

export interface RenderJobOptions {
  quality: '720p' | '1080p';
  framing: 'center_crop' | 'blur_bg';
  removeSilences: boolean;
  normalizeAudio: boolean;
  subtitlesEnabled: boolean;
  subtitlesData?: RenderJobSubtitleBlock[];
  subtitleStyle?: SubtitleStyleProfile;
  voiceoverBrollEnabled?: boolean;
  brollDensity?: BrollDensity;
  brollSmoothPanEnabled?: boolean;
  brollAmbientAudioEnabled?: boolean;
}

export interface RenderJobManifest {
  jobId: string;
  kind?: 'render';
  target?: RenderJobTarget;
  createdAt: string;
  updatedAt?: string;
  finishedAt?: string;
  claimedBy?: RenderJobTarget;
  claimedAt?: string;
  status: RenderJobStatus;
  stage?: string;
  progress: number;
  outputFileName: string;
  outputDriveId?: string;
  outputWebViewLink?: string;
  errorMessage?: string;
  sourceFiles: RenderJobSourceFile[];
  cuts: RenderJobCut[];
  overlays?: RenderJobOverlay[];
  options: RenderJobOptions;
  queueItemId?: string;
  title?: string;
  etiqueta?: string;
  isMultiClip?: boolean;
  projectFolderId?: string;
  projectFolderName?: string;
  imageFiles?: ProjectImageFile[];
  encoderUsed?: string;
}

export interface AnalyzeJobSourceFile {
  name: string;
  driveFileId: string;
  relativePath?: string;
  modifiedTime?: string;
  uploadedTempSource?: boolean;
}

export interface AnalyzeJobOptions {
  model: GeminiModelId;
  whisperModel?: WhisperModelId;
  stylePreset: EditStylePreset;
  customInstruction?: string;
  targetDurationSec: number;
  durationMode?: AnalyzeDurationMode;
  coverageMode?: AnalyzeCoverageMode;
  transcriptionVocabulary?: string;
  silenceTrimEnabled: boolean;
  subtitlesEnabled: boolean;
  voiceoverBrollEnabled?: boolean;
  brollDensity?: BrollDensity;
  brollSmoothPanEnabled?: boolean;
  brollAmbientAudioEnabled?: boolean;
}

export interface AnalyzeJobManifest {
  jobId: string;
  kind: 'analyze';
  target?: RenderJobTarget;
  createdAt: string;
  updatedAt?: string;
  finishedAt?: string;
  claimedBy?: RenderJobTarget;
  claimedAt?: string;
  status: AnalyzeJobStatus;
  progress: number;
  stage?: AnalyzeJobStage;
  errorMessage?: string;
  sourceFiles: AnalyzeJobSourceFile[];
  options: AnalyzeJobOptions;
  plan?: CloudEditPlan;
  queueItemId?: string;
  projectName?: string;
  projectFolderId?: string;
  projectFolderName?: string;
  imageFiles?: ProjectImageFile[];
  isMultiClip?: boolean;
}

export interface CloudWorkflowRunStatus {
  status: string | null;
  conclusion: string | null;
  htmlUrl: string | null;
}

export interface PcJobSyncEntry {
  manifest: RenderJobManifest;
  jobFileId: string;
  jobFileName: string;
  modifiedTime?: string;
  outputFile?: DriveFileMeta;
  workflowRunUrl?: string | null;
}

export interface AnalyzeJobSyncEntry {
  manifest: AnalyzeJobManifest;
  jobFileId: string;
  jobFileName: string;
  modifiedTime?: string;
  workflowRunUrl?: string | null;
}
