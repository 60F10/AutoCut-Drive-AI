import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  CloudDownload,
  CloudUpload,
  Download,
  ExternalLink,
  Film,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Scissors,
  Settings,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import type {
  AnalyzeCoverageMode,
  AnalyzeDurationMode,
  AnalyzeDurationPresetChoice,
  AnalyzeJobSyncEntry,
  DriveFileMeta,
  EditStylePreset,
  ExportQuality,
  PcJobSyncEntry,
  QueueItem,
  RenderJobTarget,
  SubtitleStyleProfile,
  TikTokEditOptions,
} from '../types';
import type { CloudUploadProgress } from '../hooks/usePcRenderJobs';
import {
  useActiveProject,
  type UseActiveProjectResult,
} from '../hooks/useActiveProject';
import {
  buildCombinedEditedFilename,
  buildEditedFilename,
  calculateSelectedDuration,
  formatBytes,
  formatDriveThumbnailUrl,
  formatSeconds,
} from '../utils/videoPipeline';
import { FlowStepper } from './FlowStepper';
import { TaskProgressCard } from './TaskProgressCard';
import { EditStyleControls } from './EditStyleControls';
import { StudioView } from './StudioView';

export interface FlowViewProps {
  items: QueueItem[];
  analyzeJobs: AnalyzeJobSyncEntry[];
  pcJobs: PcJobSyncEntry[];
  pcOutputs: DriveFileMeta[];
  pcOutputPreviewUrls: Record<string, string>;
  downloadingOutputId: string | null;
  sendingAnalyzeId: string | null;
  sendingToPcId: string | null;
  sendingTarget: RenderJobTarget | null;
  cloudUploadProgress: CloudUploadProgress | null;
  lastSentPcJob: {
    itemId: string;
    jobId: string;
    jobFileId: string;
    target: RenderJobTarget;
    outputFileName: string;
  } | null;
  failedDispatchJobFileIds: Record<string, string>;
  retryingDispatchJobFileId: string | null;
  fallingBackJobFileId: string | null;
  studioRenderProgress: { percent: number; message: string } | null;
  isStudioRendering: boolean;
  studioSelectedId: string | null;
  onSelectStudioItem?: (itemId: string) => void;
  isScanning: boolean;
  isProcessingAny: boolean;
  isDriveConnected: boolean;
  folderId: string;
  cloudRenderConfigured: boolean;
  isPcOnline: boolean;
  resolvedTarget: RenderJobTarget;
  selectedIds: string[];
  onToggleSelectItem: (itemId: string) => void;
  onClearSelection: () => void;
  onOpenMultiClipComposer: () => void;
  onScanFolder: () => void;
  onAddLocalFiles: (files: FileList) => void;
  stylePreset: EditStylePreset;
  onChangeStylePreset: (preset: EditStylePreset) => void;
  customInstruction: string;
  onChangeCustomInstruction: (value: string) => void;
  analyzeDurationChoice: AnalyzeDurationPresetChoice;
  onChangeAnalyzeDurationChoice: (choice: AnalyzeDurationPresetChoice) => void;
  analyzeCoverageMode: AnalyzeCoverageMode;
  onChangeAnalyzeCoverageMode: (mode: AnalyzeCoverageMode) => void;
  tiktokOptions: TikTokEditOptions;
  onChangeTikTokOptions: (patch: Partial<TikTokEditOptions>) => void;
  exportQuality: ExportQuality;
  onChangeExportQuality: (quality: ExportQuality) => void;
  subtitleProfiles: SubtitleStyleProfile[];
  defaultSubtitleStyleId: string;
  onCloudAnalyzeItem: (itemId: string) => void;
  onToggleCut: (itemId: string, cutId: string) => void;
  onToggleOverlay?: (itemId: string, overlayId: string) => void;
  onDeleteOverlay?: (itemId: string, overlayId: string) => void;
  onSelectAllCuts: (itemId: string, enabled: boolean) => void;
  onReorderCut: (itemId: string, cutId: string, direction: -1 | 1) => void;
  onUpdateCutTiming: (
    itemId: string,
    cutId: string,
    patch: { start_sec?: number; end_sec?: number }
  ) => void;
  onRerenderItem: (itemId: string, qualityOverride?: ExportQuality) => void;
  onRenderRemote: (itemId: string, subtitleStyle?: SubtitleStyleProfile) => void;
  onSendToCloud: (itemId: string, subtitleStyle?: SubtitleStyleProfile) => void;
  onSendToPc: (itemId: string, subtitleStyle?: SubtitleStyleProfile) => void;
  onRedoStory: (
    itemId: string,
    instruction: string,
    storyOptions?: {
      durationMode: AnalyzeDurationMode;
      coverageMode: AnalyzeCoverageMode;
      targetDurationSec: number;
    }
  ) => void;
  onRetryCloudDispatch: (jobFileId: string) => void;
  onFallbackPcJobToCloud: (jobFileId: string, kind: 'render' | 'analyze') => void;
  onRequestDriveUpload: (itemId: string) => void;
  onDownloadPcOutput: (outputFile: DriveFileMeta, triggerSave?: boolean) => void;
  onDownloadFromDrive?: (itemId: string) => void;
  restoringDriveId?: string | null;
  onGoToSettings: () => void;
  onBackToQueue?: () => void;
  onGoToGallery?: () => void;
  isDriveAuthExpired?: boolean;
  onReconnectDrive?: () => void;
  onRetryActiveTask?: () => void;
  activeProject?: UseActiveProjectResult;
}

interface PendingProjectGroup {
  key: string;
  projectName: string | null;
  items: QueueItem[];
}

function isSafeHttpsUrl(url?: string | null): url is string {
  return typeof url === 'string' && /^https:\/\//i.test(url.trim());
}

function parseIsoMs(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getItemDurationSec(item: QueueItem): number | null {
  if (typeof item.durationSec === 'number' && Number.isFinite(item.durationSec) && item.durationSec > 0) {
    return item.durationSec;
  }
  if (item.sourceClips && item.sourceClips.length > 0) {
    let total = 0;
    let hasAny = false;
    for (const clip of item.sourceClips) {
      if (typeof clip.durationSec === 'number' && Number.isFinite(clip.durationSec) && clip.durationSec > 0) {
        total += clip.durationSec;
        hasAny = true;
      }
    }
    if (hasAny) return total;
  }
  return null;
}

function getLatestRenderJobForItem(
  item: QueueItem | null,
  pcJobs: PcJobSyncEntry[]
): PcJobSyncEntry | undefined {
  if (!item) return undefined;
  let best: PcJobSyncEntry | undefined;
  let bestMs = -1;
  for (const entry of pcJobs) {
    const matches =
      entry.manifest.queueItemId === item.id ||
      (Boolean(item.pcJobFileId) && entry.jobFileId === item.pcJobFileId);
    if (!matches) continue;
    const ms =
      parseIsoMs(entry.modifiedTime) ||
      parseIsoMs(entry.manifest.updatedAt) ||
      parseIsoMs(entry.manifest.createdAt);
    if (!best || ms > bestMs) {
      best = entry;
      bestMs = ms;
    }
  }
  return best;
}

function getLatestAnalyzeJobForItem(
  item: QueueItem | null,
  analyzeJobs: AnalyzeJobSyncEntry[]
): AnalyzeJobSyncEntry | undefined {
  if (!item) return undefined;
  let best: AnalyzeJobSyncEntry | undefined;
  let bestMs = -1;
  for (const entry of analyzeJobs) {
    const matches =
      entry.manifest.queueItemId === item.id ||
      (Boolean(item.analyzeJobFileId) && entry.jobFileId === item.analyzeJobFileId);
    if (!matches) continue;
    const ms =
      parseIsoMs(entry.modifiedTime) ||
      parseIsoMs(entry.manifest.updatedAt) ||
      parseIsoMs(entry.manifest.createdAt);
    if (!best || ms > bestMs) {
      best = entry;
      bestMs = ms;
    }
  }
  return best;
}

function getOutputFileName(
  item: QueueItem,
  pcOutputFile: DriveFileMeta | null,
  renderJob?: PcJobSyncEntry
): string {
  if (item.outputFileName) return item.outputFileName;
  if (pcOutputFile?.name) return pcOutputFile.name;
  if (renderJob?.manifest.outputFileName) return renderJob.manifest.outputFileName;
  if (item.analysis) {
    return item.isMultiClip
      ? buildCombinedEditedFilename(item.projectName || item.originalName, item.analysis.etiqueta)
      : buildEditedFilename(item.originalName, item.analysis.etiqueta);
  }
  return item.originalName;
}

function FlowViewWithOwnProject(props: Omit<FlowViewProps, 'activeProject'>) {
  const activeProject = useActiveProject({
    items: props.items,
    analyzeJobs: props.analyzeJobs,
    pcJobs: props.pcJobs,
    sendingAnalyzeId: props.sendingAnalyzeId,
    sendingToPcId: props.sendingToPcId,
    cloudUploadProgress: props.cloudUploadProgress,
    studioRenderProgress: props.studioRenderProgress,
    isStudioRendering: props.isStudioRendering,
    studioSelectedId: props.studioSelectedId,
  });
  return <FlowViewContent {...props} activeProject={activeProject} />;
}

export function FlowView(props: FlowViewProps) {
  if (props.activeProject) {
    return <FlowViewContent {...props} activeProject={props.activeProject} />;
  }
  return <FlowViewWithOwnProject {...props} />;
}

function FlowViewContent({
  items,
  analyzeJobs,
  pcJobs,
  pcOutputs,
  pcOutputPreviewUrls,
  downloadingOutputId,
  sendingAnalyzeId,
  sendingToPcId,
  sendingTarget,
  cloudUploadProgress,
  lastSentPcJob,
  failedDispatchJobFileIds,
  retryingDispatchJobFileId,
  fallingBackJobFileId,
  studioRenderProgress,
  isStudioRendering,
  studioSelectedId,
  onSelectStudioItem,
  isScanning,
  isProcessingAny,
  isDriveConnected,
  folderId,
  cloudRenderConfigured,
  isPcOnline,
  resolvedTarget,
  selectedIds,
  onToggleSelectItem,
  onClearSelection,
  onOpenMultiClipComposer,
  onScanFolder,
  onAddLocalFiles,
  stylePreset,
  onChangeStylePreset,
  customInstruction,
  onChangeCustomInstruction,
  analyzeDurationChoice,
  onChangeAnalyzeDurationChoice,
  analyzeCoverageMode,
  onChangeAnalyzeCoverageMode,
  tiktokOptions,
  onChangeTikTokOptions,
  exportQuality,
  onChangeExportQuality,
  subtitleProfiles,
  defaultSubtitleStyleId,
  onCloudAnalyzeItem,
  onToggleCut,
  onToggleOverlay,
  onDeleteOverlay,
  onSelectAllCuts,
  onReorderCut,
  onUpdateCutTiming,
  onRerenderItem,
  onRenderRemote,
  onSendToCloud,
  onSendToPc,
  onRedoStory,
  onRetryCloudDispatch,
  onFallbackPcJobToCloud,
  onRequestDriveUpload,
  onDownloadPcOutput,
  onDownloadFromDrive,
  restoringDriveId = null,
  onGoToSettings,
  onBackToQueue,
  onGoToGallery,
  isDriveAuthExpired = false,
  onReconnectDrive,
  onRetryActiveTask,
  activeProject,
}: FlowViewProps & { activeProject: UseActiveProjectResult }) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const prevItemIdsRef = useRef<Set<string>>(new Set(items.map((item) => item.id)));

  const {
    activeItemId,
    activeItem,
    activeTask,
    viewedStep,
    setViewedStep,
    setActiveItemId,
    clearActiveItem,
    reachableSteps,
  } = activeProject;

  // Keep StudioView's external selectedStudioId aligned with the flow's active project
  useEffect(() => {
    if (activeItemId && onSelectStudioItem && studioSelectedId !== activeItemId) {
      onSelectStudioItem(activeItemId);
    }
  }, [activeItemId, studioSelectedId, onSelectStudioItem]);

  // Whenever a newly created Multi-Clip item is added (via MultiClipComposerModal), make it active
  useEffect(() => {
    const prevIds = prevItemIdsRef.current;
    const newlyCreatedMultiClip = items.find(
      (item) => !prevIds.has(item.id) && item.isMultiClip && !item.projectFolderId
    );
    prevItemIdsRef.current = new Set(items.map((item) => item.id));

    if (newlyCreatedMultiClip) {
      setActiveItemId(newlyCreatedMultiClip.id);
      setViewedStep('analizar');
      onSelectStudioItem?.(newlyCreatedMultiClip.id);
    }
  }, [items, setActiveItemId, setViewedStep, onSelectStudioItem]);

  const itemIdsWithJobs = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of analyzeJobs) {
      if (entry.manifest.queueItemId) ids.add(entry.manifest.queueItemId);
    }
    for (const entry of pcJobs) {
      if (entry.manifest.queueItemId) ids.add(entry.manifest.queueItemId);
    }
    return ids;
  }, [analyzeJobs, pcJobs]);

  // Only clean pending items with no prior analysis, render, or remote jobs
  const pendingItems = useMemo(() => {
    return items.filter((item) => {
      if (item.stage !== 'pending') return false;
      if (item.analysis) return false;
      if (item.editedUrl || item.editedBlob || item.pcOutputDriveId || item.uploadedDriveId) {
        return false;
      }
      if (
        item.analyzeJobStatus ||
        item.analyzeJobFileId ||
        item.analyzeJobId ||
        item.pcJobStatus ||
        item.pcJobFileId ||
        item.pcJobId
      ) {
        return false;
      }
      if (itemIdsWithJobs.has(item.id)) return false;
      return true;
    });
  }, [items, itemIdsWithJobs]);

  const pendingGroups = useMemo<PendingProjectGroup[]>(() => {
    const projectMap = new Map<string, QueueItem[]>();
    const ungrouped: QueueItem[] = [];

    for (const item of pendingItems) {
      const folderName = item.projectFolderName?.trim();
      if (folderName) {
        const list = projectMap.get(folderName) ?? [];
        list.push(item);
        projectMap.set(folderName, list);
      } else {
        ungrouped.push(item);
      }
    }

    const groups: PendingProjectGroup[] = [];
    for (const [projectName, groupItems] of projectMap.entries()) {
      groups.push({
        key: `project:${projectName}`,
        projectName,
        items: groupItems,
      });
    }

    if (ungrouped.length > 0) {
      groups.push({
        key: 'ungrouped',
        projectName: null,
        items: ungrouped,
      });
    }

    return groups;
  }, [pendingItems]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedTotalBytes = useMemo(
    () =>
      items
        .filter((item) => selectedSet.has(item.id))
        .reduce((sum, item) => sum + (item.sizeBytes || 0), 0),
    [items, selectedSet]
  );

  const activeAnalyzeJob = useMemo(
    () => getLatestAnalyzeJobForItem(activeItem, analyzeJobs),
    [activeItem, analyzeJobs]
  );

  const activeRenderJob = useMemo(
    () => getLatestRenderJobForItem(activeItem, pcJobs),
    [activeItem, pcJobs]
  );

  const resolvedPcOutputFile = useMemo<DriveFileMeta | null>(() => {
    if (!activeItem) return null;
    if (activeRenderJob?.outputFile) return activeRenderJob.outputFile;

    const outputDriveId = activeItem.pcOutputDriveId || activeRenderJob?.manifest.outputDriveId;
    if (!outputDriveId) return null;

    const matched = pcOutputs.find((file) => file.id === outputDriveId);
    if (matched) return matched;

    return {
      id: outputDriveId,
      name:
        activeItem.outputFileName ||
        activeRenderJob?.manifest.outputFileName ||
        `AutoCut_${activeItem.id}.mp4`,
      webViewLink:
        activeItem.pcOutputWebViewLink || activeRenderJob?.manifest.outputWebViewLink,
    };
  }, [activeItem, activeRenderJob, pcOutputs]);

  const handleSelectPendingItem = useCallback(
    (itemId: string) => {
      setActiveItemId(itemId);
      setViewedStep('analizar');
      onSelectStudioItem?.(itemId);
    },
    [setActiveItemId, setViewedStep, onSelectStudioItem]
  );

  const handleRetryErrorTask = useCallback(() => {
    if (onRetryActiveTask) {
      onRetryActiveTask();
      return;
    }
    if (!activeItem) return;

    if (activeTask.step === 'analizar') {
      const analyzeJobFileId = activeAnalyzeJob?.jobFileId || activeItem.analyzeJobFileId;
      const analyzeTarget = activeAnalyzeJob?.manifest.target ?? activeItem.analyzeJobTarget;
      if (analyzeJobFileId && analyzeTarget !== 'pc') {
        onRetryCloudDispatch(analyzeJobFileId);
      } else {
        onCloudAnalyzeItem(activeItem.id);
      }
      return;
    }

    if (activeTask.step === 'renderizar') {
      const renderJobFileId = activeRenderJob?.jobFileId || activeItem.pcJobFileId;
      const renderTarget = activeRenderJob?.manifest.target ?? activeItem.pcJobTarget;
      if (renderJobFileId && renderTarget === 'cloud') {
        onRetryCloudDispatch(renderJobFileId);
      } else {
        onRenderRemote(activeItem.id);
      }
    }
  }, [
    onRetryActiveTask,
    activeItem,
    activeTask.step,
    activeAnalyzeJob,
    activeRenderJob,
    onRetryCloudDispatch,
    onCloudAnalyzeItem,
    onRenderRemote,
  ]);

  const handleDownloadFinishedItem = useCallback(() => {
    if (!activeItem) return;
    const fileName = getOutputFileName(activeItem, resolvedPcOutputFile, activeRenderJob);

    if (activeItem.editedUrl) {
      const anchor = document.createElement('a');
      anchor.href = activeItem.editedUrl;
      anchor.download = fileName;
      anchor.click();
      return;
    }

    if (resolvedPcOutputFile) {
      onDownloadPcOutput(resolvedPcOutputFile, true);
      return;
    }

    if (activeItem.uploadedDriveId && onDownloadFromDrive) {
      onDownloadFromDrive(activeItem.id);
    }
  }, [activeItem, resolvedPcOutputFile, activeRenderJob, onDownloadPcOutput, onDownloadFromDrive]);

  const showTaskProgress =
    activeTask.status === 'running' ||
    activeTask.status === 'waiting' ||
    activeTask.status === 'error';

  const isAnalyzingActiveItem = Boolean(
    activeItem &&
      ((activeTask.step === 'analizar' &&
        (activeTask.status === 'running' || activeTask.status === 'waiting')) ||
        sendingAnalyzeId === activeItem.id)
  );

  const activeDurationSec = activeItem ? getItemDurationSec(activeItem) : null;
  const activeClipCount = activeItem ? activeItem.sourceClips?.length || 1 : 0;
  const activePhotos = activeItem?.imageFiles ?? [];

  const finishedPreviewUrl =
    activeItem?.editedUrl ||
    (resolvedPcOutputFile ? pcOutputPreviewUrls[resolvedPcOutputFile.id] : undefined) ||
    null;

  const rawFinishedDriveLink =
    activeItem?.uploadedWebViewLink ||
    activeItem?.pcOutputWebViewLink ||
    resolvedPcOutputFile?.webViewLink ||
    activeRenderJob?.manifest.outputWebViewLink;
  const finishedDriveLink = isSafeHttpsUrl(rawFinishedDriveLink) ? rawFinishedDriveLink : null;

  const finishedFileName = activeItem
    ? getOutputFileName(activeItem, resolvedPcOutputFile, activeRenderJob)
    : '';
  const finishedFinalSec = activeItem?.analysis
    ? calculateSelectedDuration(activeItem.analysis.cortes)
    : null;
  const isDownloadingFinishedOutput = Boolean(
    (resolvedPcOutputFile && downloadingOutputId === resolvedPcOutputFile.id) ||
      (activeItem && restoringDriveId === activeItem.id)
  );
  const canDownloadFinished = Boolean(
    activeItem?.editedUrl ||
      resolvedPcOutputFile ||
      (activeItem?.uploadedDriveId && onDownloadFromDrive)
  );
  const canUploadFinishedToDrive = Boolean(
    !finishedDriveLink && activeItem && (activeItem.editedUrl || activeItem.editedBlob)
  );

  return (
    <div
      data-testid="flow-view"
      className={`space-y-4 sm:space-y-5 ${
        viewedStep === 'carpeta' && selectedIds.length >= 2 ? 'pb-24' : ''
      }`}
    >
      {/* 1. Sticky FlowStepper respecting iOS safe-area */}
      <div
        data-testid="flow-stepper-sticky"
        className="sticky top-0 md:top-16 z-20 -mx-4 sm:-mx-8 -mt-5 sm:-mt-7 border-b border-[#00f0ff]/20 bg-[#05060a]/92 px-4 sm:px-8 pt-safe md:pt-0 px-safe backdrop-blur-xl"
      >
        <div className="py-1.5">
          <FlowStepper
            current={viewedStep}
            status={viewedStep === activeTask.step ? activeTask.status : 'idle'}
            reachable={reachableSteps}
            onSelect={setViewedStep}
          />
        </div>
      </div>

      {/* 2. Single global TaskProgressCard visible across ALL steps while active or errored */}
      {showTaskProgress && (
        <TaskProgressCard
          task={activeTask}
          onRetry={activeTask.status === 'error' ? handleRetryErrorTask : undefined}
          onReconnectDrive={onReconnectDrive}
          isDriveAuthExpired={isDriveAuthExpired}
        />
      )}

      {/* 3. Active step content — strictly conditional rendering (1 step mounted at a time) */}
      {viewedStep === 'carpeta' && (
        <section
          aria-label="Seleccionar carpeta o vídeo"
          data-testid="flow-step-carpeta"
          className="space-y-4 sm:space-y-5"
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*"
            multiple
            data-testid="flow-local-file-input"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                onAddLocalFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />

          {/* Primary source actions */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              data-testid="flow-scan-drive-btn"
              onClick={onScanFolder}
              disabled={isScanning}
              className="cyber-btn-primary inline-flex min-h-[48px] items-center justify-center gap-2 px-4 py-2.5 text-sm disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw
                className={`h-4 w-4 shrink-0 ${isScanning ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {isScanning ? 'Escaneando carpeta...' : 'Escanear carpeta de Drive'}
            </button>

            <button
              type="button"
              data-testid="flow-upload-local-btn"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-md border border-[#00f0ff]/35 bg-[#0c0f1a]/90 px-4 py-2.5 text-sm font-medium text-[#EEF5FF] transition-colors hover:border-[#00f0ff]/65 hover:bg-[#13192c] whitespace-nowrap"
            >
              <Upload className="h-4 w-4 shrink-0 text-[#00f0ff]" aria-hidden="true" />
              Subir desde el móvil
            </button>
          </div>

          {!isDriveConnected || !folderId ? (
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-[#00f0ff]/20 bg-[#0c0f1a]/80 px-4 py-3 text-xs text-[#94A8C4]">
              <span>
                Conecta tu cuenta de Google Drive y selecciona una carpeta en Ajustes para escanear brutos automáticamente.
              </span>
              <button
                type="button"
                onClick={onGoToSettings}
                className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-md border border-[#00f0ff]/35 bg-[#05060a] px-3 text-xs font-medium text-[#00f0ff] transition-colors hover:border-[#00f0ff]/70 whitespace-nowrap"
              >
                <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                Abrir Ajustes
              </button>
            </div>
          ) : null}

          {/* Clean pending items list grouped by projectFolderName */}
          {pendingItems.length === 0 ? (
            <div
              data-testid="flow-carpeta-empty"
              className="cyber-panel rounded-md px-6 py-12 text-center"
            >
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-md border border-[#00f0ff]/30 bg-[#05060a] text-[#00f0ff]">
                <FolderOpen className="h-5 w-5" aria-hidden="true" />
              </div>
              <h2 className="mt-4 font-display text-lg font-semibold text-[#EEF5FF]">
                Sin vídeos pendientes por analizar
              </h2>
              <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[#94A8C4]">
                Escanea tu carpeta de Google Drive para encontrar brutos nuevos o sube clips directamente desde tu móvil.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {pendingGroups.map((group) => {
                const showGroupHeader =
                  Boolean(group.projectName) ||
                  pendingGroups.some((g) => Boolean(g.projectName));

                return (
                  <div
                    key={group.key}
                    data-testid={
                      group.projectName
                        ? `flow-project-group-${group.projectName}`
                        : 'flow-ungrouped-items'
                    }
                    className="cyber-panel overflow-hidden rounded-md"
                  >
                    {showGroupHeader && (
                      <div className="flex items-center justify-between gap-2 border-b border-[#00f0ff]/18 bg-[#05060a]/65 px-4 py-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <Folder
                            className="h-4 w-4 shrink-0 text-[#00f0ff]"
                            aria-hidden="true"
                          />
                          <h2 className="truncate font-display text-sm font-semibold text-[#EEF5FF]">
                            {group.projectName ?? 'Vídeos sueltos'}
                          </h2>
                        </div>
                        <span className="shrink-0 font-mono text-xs tabular-nums text-[#8EA2BD]">
                          {group.items.length}{' '}
                          {group.items.length === 1 ? 'vídeo' : 'vídeos'}
                        </span>
                      </div>
                    )}

                    <ul className="divide-y divide-[#00f0ff]/15">
                      {group.items.map((item) => {
                        const canSelectForCombine = !item.isMultiClip;
                        const isSelected = selectedSet.has(item.id);
                        const clipCount = item.sourceClips?.length ?? 0;
                        const photoCount = item.imageFiles?.length ?? 0;
                        const itemDuration = getItemDurationSec(item);
                        const sourceLabel = item.projectFolderName
                          ? 'Carpeta Drive'
                          : item.source === 'drive'
                            ? 'Google Drive'
                            : item.source === 'local'
                              ? 'Móvil / Local'
                              : 'Ejemplo';

                        return (
                          <li
                            key={item.id}
                            data-testid={`flow-pending-item-${item.id}`}
                            className={`flex items-center transition-colors ${
                              isSelected
                                ? 'bg-[#ff2a85]/[0.08]'
                                : 'hover:bg-[#00f0ff]/[0.04]'
                            }`}
                          >
                            {canSelectForCombine ? (
                              <label className="flex min-h-[56px] min-w-[48px] shrink-0 cursor-pointer items-center justify-center pl-2">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => onToggleSelectItem(item.id)}
                                  aria-label={`Seleccionar ${item.originalName} para Multi-Clip`}
                                  className="h-4 w-4 rounded-sm border-[#00f0ff]/40 bg-[#05060a] accent-[#ff2a85]"
                                />
                              </label>
                            ) : (
                              <div
                                className="flex min-h-[56px] min-w-[48px] shrink-0 items-center justify-center pl-2 text-[#00f0ff]"
                                aria-hidden="true"
                              >
                                {item.projectFolderName ? (
                                  <Folder className="h-4 w-4" />
                                ) : (
                                  <Layers className="h-4 w-4 text-[#ff2a85]" />
                                )}
                              </div>
                            )}

                            <button
                              type="button"
                              onClick={() => handleSelectPendingItem(item.id)}
                              className="flex min-h-[56px] min-w-0 flex-1 items-center justify-between gap-3 py-3 pr-4 pl-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#00f0ff]"
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <p className="truncate font-display text-[15px] font-semibold text-[#EEF5FF]">
                                  {item.originalName}
                                </p>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#8EA2BD]">
                                  <span>{sourceLabel}</span>
                                  {clipCount > 0 && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="font-mono tabular-nums text-[#C8D7EC]">
                                        {clipCount} {clipCount === 1 ? 'clip' : 'clips'}
                                      </span>
                                    </>
                                  )}
                                  {photoCount > 0 && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="font-mono tabular-nums text-[#C8D7EC]">
                                        {photoCount} {photoCount === 1 ? 'foto' : 'fotos'}
                                      </span>
                                    </>
                                  )}
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono tabular-nums text-[#C8D7EC]">
                                    {formatBytes(item.sizeBytes)}
                                  </span>
                                  {itemDuration !== null && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="font-mono tabular-nums text-[#C8D7EC]">
                                        {formatSeconds(itemDuration)}
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>

                              <ChevronRight
                                className="h-4 w-4 shrink-0 text-[#8EA2BD]"
                                aria-hidden="true"
                              />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}

          {/* Floating Multi-Clip selection bar when >= 2 clips selected */}
          {selectedIds.length >= 2 && (
            <div
              data-testid="flow-multiclip-floating-bar"
              className="fixed bottom-[calc(4.9rem+env(safe-area-inset-bottom,0px))] md:bottom-5 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 rounded-md border border-[#ff2a85]/55 bg-[#0c0f1a]/95 px-4 py-2.5 shadow-[0_0_24px_rgba(255,42,133,0.3)] backdrop-blur-xl max-w-[calc(100vw-2rem)]"
            >
              <span className="hidden sm:inline font-mono text-xs tabular-nums text-[#fcee0a] whitespace-nowrap">
                {formatBytes(selectedTotalBytes)}
              </span>
              <button
                type="button"
                data-testid="flow-open-multiclip-btn"
                onClick={onOpenMultiClipComposer}
                disabled={isProcessingAny}
                className="cyber-btn-magenta inline-flex min-h-[44px] items-center gap-2 px-4 text-xs disabled:opacity-50 whitespace-nowrap"
              >
                <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Combinar en 1 vídeo ({selectedIds.length})
              </button>
              <button
                type="button"
                onClick={onClearSelection}
                aria-label="Limpiar selección Multi-Clip"
                className="flex h-11 w-11 items-center justify-center rounded-md text-[#8EA2BD] transition-colors hover:bg-white/[0.08] hover:text-white shrink-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}
        </section>
      )}

      {viewedStep === 'analizar' && (
        <section
          aria-label="Configurar y lanzar análisis"
          data-testid="flow-step-analizar"
          className="space-y-4 sm:space-y-5"
        >
          {!activeItem ? (
            <div className="cyber-panel rounded-md px-6 py-10 text-center space-y-4">
              <p className="text-sm text-[#94A8C4]">
                No hay ningún vídeo o proyecto seleccionado todavía.
              </p>
              <button
                type="button"
                onClick={() => setViewedStep('carpeta')}
                className="cyber-btn-primary inline-flex min-h-[44px] items-center gap-2 px-5 text-sm whitespace-nowrap"
              >
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
                Elegir en Carpeta
              </button>
            </div>
          ) : (
            <>
              {/* Active video / project summary */}
              <div
                data-testid="flow-analyze-summary"
                className="cyber-panel rounded-md p-4 sm:p-5 space-y-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <h2 className="font-display text-base sm:text-lg font-semibold text-[#EEF5FF] break-words">
                      {activeItem.projectName ||
                        activeItem.projectFolderName ||
                        activeItem.originalName}
                    </h2>
                    {(activeItem.projectName || activeItem.projectFolderName) &&
                      activeItem.originalName !==
                        (activeItem.projectName || activeItem.projectFolderName) && (
                        <p className="truncate text-xs text-[#8EA2BD]">
                          {activeItem.originalName}
                        </p>
                      )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setViewedStep('carpeta')}
                    className="inline-flex min-h-[44px] shrink-0 items-center rounded-md border border-[#00f0ff]/25 bg-[#05060a]/80 px-3 text-xs font-medium text-[#C8D7EC] transition-colors hover:border-[#00f0ff]/60 hover:text-white whitespace-nowrap"
                  >
                    Cambiar vídeo
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#8EA2BD]">
                  <span className="font-mono tabular-nums text-[#EEF5FF]">
                    {activeClipCount} {activeClipCount === 1 ? 'clip' : 'clips'}
                  </span>
                  {activePhotos.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-[#C8D7EC]">
                        {activePhotos.length}{' '}
                        {activePhotos.length === 1 ? 'foto' : 'fotos'}
                      </span>
                    </>
                  )}
                  {activeDurationSec !== null && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-[#00f0ff]">
                        {formatSeconds(activeDurationSec)}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums text-[#C8D7EC]">
                    {formatBytes(activeItem.sizeBytes)}
                  </span>
                </div>

                {activePhotos.length > 0 && (
                  <div
                    className="flex flex-wrap items-center gap-1.5 pt-1"
                    aria-label="Fotos incluidas en el proyecto"
                  >
                    {activePhotos.slice(0, 6).map((img) => {
                      const thumbUrl = formatDriveThumbnailUrl(img.thumbnailLink, 200);
                      return thumbUrl ? (
                        <img
                          key={img.driveFileId || img.name}
                          src={thumbUrl}
                          alt={img.name}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-11 w-11 shrink-0 rounded-sm border border-[#00f0ff]/25 bg-[#05060a] object-cover"
                        />
                      ) : (
                        <div
                          key={img.driveFileId || img.name}
                          title={img.name}
                          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-sm border border-[#00f0ff]/25 bg-[#05060a] text-[#6d86a8]"
                        >
                          <ImageIcon className="h-4 w-4" aria-hidden="true" />
                        </div>
                      );
                    })}
                    {activePhotos.length > 6 && (
                      <span className="flex h-11 min-w-[2.75rem] items-center justify-center rounded-sm border border-[#00f0ff]/25 bg-[#05060a] px-1.5 font-mono text-[11px] font-semibold tabular-nums text-[#8ef7ff]">
                        +{activePhotos.length - 6}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* Existing QueueView style, instruction, duration & coverage controls */}
              <EditStyleControls
                stylePreset={stylePreset}
                onChangeStylePreset={onChangeStylePreset}
                customInstruction={customInstruction}
                onChangeCustomInstruction={onChangeCustomInstruction}
                durationChoice={analyzeDurationChoice}
                onChangeDurationChoice={onChangeAnalyzeDurationChoice}
                coverageMode={analyzeCoverageMode}
                onChangeCoverageMode={onChangeAnalyzeCoverageMode}
                tiktokOptions={tiktokOptions}
                onChangeTikTokOptions={onChangeTikTokOptions}
                exportQuality={exportQuality}
                onChangeExportQuality={onChangeExportQuality}
                collapsible
                defaultExpanded
              />

              {/* Primary CTA: Analizar (disabled while analyzing; progress is shown in TaskProgressCard) */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-end gap-3">
                <button
                  type="button"
                  data-testid="flow-analyze-start-btn"
                  onClick={() => onCloudAnalyzeItem(activeItem.id)}
                  disabled={isAnalyzingActiveItem}
                  className="cyber-btn-primary inline-flex min-h-[48px] w-full sm:w-auto items-center justify-center gap-2 px-6 py-3 text-sm disabled:opacity-50 whitespace-nowrap"
                >
                  {isAnalyzingActiveItem ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Sparkles className="h-4 w-4" aria-hidden="true" />
                  )}
                  {isAnalyzingActiveItem ? 'Analizando...' : 'Analizar'}
                </button>
              </div>
            </>
          )}
        </section>
      )}

      {viewedStep === 'renderizar' && (
        <section
          aria-label="Revisar cortes y renderizar"
          data-testid="flow-step-renderizar"
        >
          <StudioView
            embedded
            items={items}
            selectedItemId={activeItemId}
            onSelectItem={(id) => {
              setActiveItemId(id);
              onSelectStudioItem?.(id);
            }}
            onToggleCut={onToggleCut}
            onToggleOverlay={onToggleOverlay}
            onDeleteOverlay={onDeleteOverlay}
            onSelectAllCuts={onSelectAllCuts}
            onReorderCut={onReorderCut}
            onUpdateCutTiming={onUpdateCutTiming}
            onRerenderItem={onRerenderItem}
            onRenderRemote={onRenderRemote}
            onSendToCloud={onSendToCloud}
            onSendToPc={onSendToPc}
            onRedoStory={onRedoStory}
            onRetryCloudDispatch={onRetryCloudDispatch}
            onFallbackPcJobToCloud={onFallbackPcJobToCloud}
            cloudRenderConfigured={cloudRenderConfigured}
            isPcOnline={isPcOnline}
            resolvedTarget={resolvedTarget}
            isSendingToPc={Boolean(sendingToPcId)}
            isSendingAnalyze={Boolean(sendingAnalyzeId)}
            sendingTarget={sendingTarget}
            cloudUploadProgress={cloudUploadProgress}
            lastSentPcJob={lastSentPcJob}
            pcJobs={pcJobs}
            failedDispatchJobFileIds={failedDispatchJobFileIds}
            retryingDispatchJobFileId={retryingDispatchJobFileId}
            fallingBackJobFileId={fallingBackJobFileId}
            onRequestDriveUpload={onRequestDriveUpload}
            exportQuality={exportQuality}
            onChangeExportQuality={onChangeExportQuality}
            tiktokOptions={tiktokOptions}
            onChangeTikTokOptions={onChangeTikTokOptions}
            subtitleProfiles={subtitleProfiles}
            defaultSubtitleStyleId={defaultSubtitleStyleId}
            isRendering={isStudioRendering}
            renderProgress={studioRenderProgress}
            canUploadToDrive={Boolean(isDriveConnected && folderId)}
            onBackToQueue={onBackToQueue ?? (() => setViewedStep('carpeta'))}
            onGoToGallery={onGoToGallery ?? (() => setViewedStep('acabado'))}
            onGoToSettings={onGoToSettings}
          />
        </section>
      )}

      {viewedStep === 'acabado' && (
        <section
          aria-label="Vídeo acabado"
          data-testid="flow-step-acabado"
          className="space-y-4 sm:space-y-5"
        >
          {!activeItem ? (
            <div className="cyber-panel rounded-md px-6 py-10 text-center space-y-4">
              <p className="text-sm text-[#94A8C4]">
                No hay ningún resultado activo para mostrar.
              </p>
              <button
                type="button"
                onClick={clearActiveItem}
                className="cyber-btn-primary inline-flex min-h-[44px] items-center gap-2 px-5 text-sm whitespace-nowrap"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Nuevo vídeo
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
              {/* Left / Top: Single video preview */}
              <div className="lg:col-span-5 cyber-panel overflow-hidden rounded-md">
                <div className="relative aspect-[9/16] max-h-[68vh] w-full bg-[#05060a] flex items-center justify-center">
                  {finishedPreviewUrl ? (
                    <video
                      src={finishedPreviewUrl}
                      controls
                      playsInline
                      preload="metadata"
                      data-testid="flow-finished-video"
                      className="h-full w-full object-contain bg-black"
                    />
                  ) : (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
                      <div className="flex h-12 w-12 items-center justify-center rounded-md border border-[#00f0ff]/35 bg-[#00f0ff]/10 text-[#00f0ff]">
                        <Film className="h-5 w-5" aria-hidden="true" />
                      </div>
                      <p className="font-display text-sm font-semibold text-[#EEF5FF]">
                        Vídeo listo en Google Drive
                      </p>
                      <p className="max-w-xs text-xs leading-relaxed text-[#94A8C4]">
                        Carga la vista previa para reproducirlo aquí o descárgalo directamente.
                      </p>
                      {resolvedPcOutputFile ? (
                        <button
                          type="button"
                          onClick={() => onDownloadPcOutput(resolvedPcOutputFile, false)}
                          disabled={isDownloadingFinishedOutput}
                          className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-[#00f0ff]/45 bg-[#00f0ff]/12 px-4 text-xs font-semibold text-[#00f0ff] transition-colors hover:bg-[#00f0ff]/22 disabled:opacity-50 whitespace-nowrap"
                        >
                          {isDownloadingFinishedOutput ? (
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          ) : (
                            <Play className="h-4 w-4" aria-hidden="true" />
                          )}
                          {isDownloadingFinishedOutput
                            ? 'Cargando vista previa...'
                            : 'Cargar vista previa'}
                        </button>
                      ) : activeItem.uploadedDriveId && onDownloadFromDrive ? (
                        <button
                          type="button"
                          onClick={() => onDownloadFromDrive(activeItem.id)}
                          disabled={isDownloadingFinishedOutput || !isDriveConnected}
                          className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-[#00f0ff]/45 bg-[#00f0ff]/12 px-4 text-xs font-semibold text-[#00f0ff] transition-colors hover:bg-[#00f0ff]/22 disabled:opacity-50 whitespace-nowrap"
                        >
                          {isDownloadingFinishedOutput ? (
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          ) : (
                            <CloudDownload className="h-4 w-4" aria-hidden="true" />
                          )}
                          {isDownloadingFinishedOutput
                            ? 'Descargando...'
                            : 'Cargar desde Drive'}
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>

              {/* Right / Bottom: Summary & Finish Actions */}
              <div className="lg:col-span-7 cyber-panel rounded-md p-4 sm:p-6 space-y-5">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-xs font-medium text-[#00f0ff]">
                    <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>Vídeo listo</span>
                  </div>
                  <h2 className="font-display text-lg sm:text-xl font-semibold text-[#EEF5FF] break-words">
                    {activeItem.analysis?.titulo_interno ||
                      activeItem.projectName ||
                      activeItem.originalName}
                  </h2>
                  <p
                    className="truncate font-mono text-xs text-[#8EA2BD]"
                    title={finishedFileName}
                  >
                    {finishedFileName}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#8EA2BD]">
                  {activeItem.analysis?.etiqueta && (
                    <span className="font-mono font-semibold text-[#fcee0a]">
                      {activeItem.analysis.etiqueta}
                    </span>
                  )}
                  {finishedFinalSec !== null && (
                    <>
                      {activeItem.analysis?.etiqueta && <span aria-hidden="true">·</span>}
                      <span className="font-mono tabular-nums text-[#EEF5FF]">
                        Duración final {formatSeconds(finishedFinalSec)}
                      </span>
                    </>
                  )}
                  {(activeItem.editedBlob?.size || activeItem.editedSizeBytes) ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-[#C8D7EC]">
                        {formatBytes(
                          activeItem.editedBlob?.size || activeItem.editedSizeBytes || 0
                        )}
                      </span>
                    </>
                  ) : null}
                </div>

                {/* Primary delivery actions: Descargar + Subir a Drive / Abrir en Drive */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-[#00f0ff]/18">
                  <button
                    type="button"
                    data-testid="flow-finished-download-btn"
                    onClick={handleDownloadFinishedItem}
                    disabled={!canDownloadFinished || isDownloadingFinishedOutput}
                    className="cyber-btn-primary inline-flex min-h-[48px] items-center justify-center gap-2 px-4 py-2.5 text-sm disabled:opacity-50 whitespace-nowrap"
                  >
                    {isDownloadingFinishedOutput ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Download className="h-4 w-4" aria-hidden="true" />
                    )}
                    {isDownloadingFinishedOutput ? 'Descargando...' : 'Descargar'}
                  </button>

                  {finishedDriveLink ? (
                    <a
                      href={finishedDriveLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="flow-finished-open-drive-link"
                      className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-md border border-[#00f0ff]/45 bg-[#00f0ff]/12 px-4 py-2.5 text-sm font-semibold text-[#00f0ff] transition-colors hover:bg-[#00f0ff]/22 whitespace-nowrap"
                    >
                      <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      Abrir en Drive
                    </a>
                  ) : (
                    <button
                      type="button"
                      data-testid="flow-finished-upload-drive-btn"
                      onClick={() => onRequestDriveUpload(activeItem.id)}
                      disabled={!canUploadFinishedToDrive}
                      className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-md border border-[#ff2a85]/45 bg-[#ff2a85]/12 px-4 py-2.5 text-sm font-semibold text-[#ffd1e3] transition-colors hover:bg-[#ff2a85]/22 disabled:opacity-45 whitespace-nowrap"
                    >
                      <CloudUpload className="h-4 w-4 text-[#ff2a85]" aria-hidden="true" />
                      Subir a Drive
                    </button>
                  )}
                </div>

                {/* Next flow navigation actions: Editar de nuevo + Nuevo vídeo */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-[#00f0ff]/15">
                  <button
                    type="button"
                    data-testid="flow-finished-edit-again-btn"
                    onClick={() => setViewedStep('renderizar')}
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-md border border-[#00f0ff]/30 bg-[#05060a]/85 px-4 py-2 text-xs font-semibold text-[#EEF5FF] transition-colors hover:border-[#00f0ff]/65 hover:text-[#00f0ff] whitespace-nowrap"
                  >
                    <Scissors className="h-4 w-4 text-[#00f0ff]" aria-hidden="true" />
                    Editar de nuevo
                  </button>

                  <button
                    type="button"
                    data-testid="flow-finished-new-video-btn"
                    onClick={clearActiveItem}
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-md border border-[#00f0ff]/20 bg-[#0c0f1a] px-4 py-2 text-xs font-semibold text-[#C8D7EC] transition-colors hover:border-[#00f0ff]/55 hover:text-white whitespace-nowrap"
                  >
                    <Plus className="h-4 w-4 text-[#fcee0a]" aria-hidden="true" />
                    Nuevo vídeo
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

export default FlowView;
