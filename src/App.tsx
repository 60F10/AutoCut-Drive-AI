import { useCallback, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ClipboardCopy,
  RefreshCw,
  Settings,
  X,
  Zap,
} from 'lucide-react';
import type {
  ActiveView,
  AnalyzeCoverageMode,
  AnalyzeDurationPresetChoice,
  AppErrorBanner,
  DriveFileMeta,
} from './types';
import {
  parseHumanReadableApiError,
  resolveAnalyzeDurationChoice,
} from './utils/videoPipeline';
import {
  buildDiagnosticReport,
  copyTextWithFallback,
  logInfo,
  type DiagnosticContextSnapshot,
} from './services/debugLogger';
import { useAppSettings } from './hooks/useAppSettings';
import { useGoogleDriveAuth } from './hooks/useGoogleDriveAuth';
import { useVideoQueue } from './hooks/useVideoQueue';
import { useStudioEditor } from './hooks/useStudioEditor';
import { usePcRenderJobs } from './hooks/usePcRenderJobs';
import { useSubtitleStyles } from './hooks/useSubtitleStyles';
import { useActiveProject } from './hooks/useActiveProject';
import { FLOW_STEPS, stepIndex, type FlowStep } from './utils/activeTask';
import { Sidebar } from './components/Sidebar';
import { MobileBottomNav } from './components/MobileBottomNav';
import { FlowView } from './components/FlowView';
import { QueueView } from './components/QueueView';
import { GalleryView } from './components/GalleryView';
import { SettingsView } from './components/SettingsView';
import { DriveConfirmModal } from './components/DriveConfirmModal';
import { MultiClipComposerModal } from './components/MultiClipComposerModal';
import { DiagnosticCopyModal } from './components/DiagnosticCopyModal';
import { OfflineIndicator } from './components/PWAInstallButton';

const VIEW_TITLES: Record<ActiveView, (step: FlowStep) => string> = {
  flow: (step) => {
    const idx = stepIndex(step);
    const meta = FLOW_STEPS[idx] ?? FLOW_STEPS[0];
    return `Paso ${idx + 1} de ${FLOW_STEPS.length} · ${meta.label}`;
  },
  history: () => 'Historial',
  settings: () => 'Ajustes',
};

export default function App() {
  const [activeView, setActiveView] = useState<ActiveView>('flow');
  const [bannerError, setBannerError] = useState<AppErrorBanner | null>(null);
  const [bannerCopied, setBannerCopied] = useState(false);
  const [manualCopyReport, setManualCopyReport] = useState<string | null>(null);
  const [queueAnalyzeDurationChoice, setQueueAnalyzeDurationChoice] =
    useState<AnalyzeDurationPresetChoice>('preset');
  const [queueAnalyzeCoverageMode, setQueueAnalyzeCoverageMode] =
    useState<AnalyzeCoverageMode>('principal');

  const reportError = useCallback((error: string | AppErrorBanner | null) => {
    if (!error) {
      setBannerError(null);
      return;
    }

    const extractPhasePrefix = (text: string): { prefix: string; body: string } => {
      const m = text
        .trim()
        .match(/^(\[(?:Drive|Extracción frames|Análisis IA|FFmpeg|GitHub)\])\s*(.*)$/i);
      return m ? { prefix: m[1], body: m[2] } : { prefix: '', body: text };
    };

    if (typeof error === 'string') {
      const { prefix, body } = extractPhasePrefix(error);
      const parsed = parseHumanReadableApiError(body);
      if (parsed.technicalDetail) {
        console.error('[AutoCut Drive AI] Error técnico:', parsed.technicalDetail);
      }
      setBannerError({
        message: prefix ? `${prefix} ${parsed.userMessage}` : parsed.userMessage,
        technicalDetail: parsed.technicalDetail,
        actionHint: parsed.actionHint,
      });
      return;
    }

    const { prefix, body } = extractPhasePrefix(error.message);
    const parsed = parseHumanReadableApiError(body);
    const technicalDetail = error.technicalDetail || parsed.technicalDetail;
    const actionHint = error.actionHint || parsed.actionHint;
    if (technicalDetail) {
      console.error('[AutoCut Drive AI] Error técnico:', technicalDetail);
    }
    setBannerError({
      message: prefix ? `${prefix} ${parsed.userMessage}` : parsed.userMessage,
      technicalDetail,
      actionHint,
    });
  }, []);

  // Ref bridges let useVideoQueue and usePcRenderJobs focus an item in Flow without circular hook deps
  const selectStudioRef = useRef<(itemId: string) => void>(() => {});
  const setActiveItemRef = useRef<(itemId: string | null) => void>(() => {});
  const handleSelectStudioFromQueue = useCallback((itemId: string) => {
    selectStudioRef.current(itemId);
    setActiveItemRef.current(itemId);
  }, []);

  const {
    settings,
    persistSettings,
    resetSettings,
    stylePreset,
    handleChangeStylePreset,
    customInstruction,
    setCustomInstruction,
    tiktokOptions,
    handleChangeTikTokOptions,
    handleChangeExportQuality,
    cacheStats,
    refreshCacheStats,
  } = useAppSettings();

  const {
    user,
    accessToken,
    needsReconnect,
    isLoggingIn,
    geminiConfigured,
    cloudRenderConfigured,
    isDriveConnected,
    handleGoogleLogin,
    handleReconnect,
    handleGoogleLogout,
    refreshDriveTokenSilently,
    clearAuthSession,
  } = useGoogleDriveAuth({ onError: reportError });

  const knownOutputFilesRef = useRef<DriveFileMeta[] | null>(null);

  const queue = useVideoQueue({
    settings,
    persistSettings,
    stylePreset,
    customInstruction,
    tiktokOptions,
    accessToken,
    cloudRenderConfigured,
    knownOutputFilesRef,
    refreshDriveTokenSilently,
    clearAuthSession,
    refreshCacheStats,
    onError: reportError,
    onNavigateView: setActiveView,
    onSelectStudioItem: handleSelectStudioFromQueue,
  });

  const studio = useStudioEditor({
    itemsRef: queue.itemsRef,
    setItems: queue.setItems,
    updateQueueItem: queue.updateQueueItem,
    exportQuality: settings.exportQuality,
    tiktokOptions,
    accessToken,
    clearAuthSession,
    cacheEditedVideo: queue.cacheEditedVideo,
    appendAnalyticsRecord: queue.appendAnalyticsRecord,
    maybePromptDriveUpload: queue.maybePromptDriveUpload,
    onError: reportError,
  });

  selectStudioRef.current = studio.setSelectedStudioId;

  const setSelectedStudioId = studio.setSelectedStudioId;
  const openItemInStudio = useCallback(
    (itemId: string) => {
      setSelectedStudioId(itemId);
      setActiveItemRef.current(itemId);
      setActiveView('flow');
    },
    [setSelectedStudioId]
  );

  const setMultiClipModalOpen = queue.setMultiClipModalOpen;
  const closeMultiClipModal = useCallback(() => {
    setMultiClipModalOpen(false);
  }, [setMultiClipModalOpen]);

  const setSelectedForCombine = queue.setSelectedForCombine;
  const clearCombineSelection = useCallback(() => {
    setSelectedForCombine([]);
  }, [setSelectedForCombine]);

  const handleChangeDefaultSubtitleStyleId = useCallback(
    (nextStyleId: string) => {
      persistSettings({
        ...settings,
        defaultSubtitleStyleId: nextStyleId,
      });
    },
    [settings, persistSettings]
  );

  const subtitleStyles = useSubtitleStyles({
    folderId: settings.folderId,
    accessToken,
    isDriveConnected,
    defaultSubtitleStyleId: settings.defaultSubtitleStyleId,
    onChangeDefaultStyleId: handleChangeDefaultSubtitleStyleId,
    clearAuthSession,
    onError: reportError,
  });

  const pcRender = usePcRenderJobs({
    folderId: settings.folderId,
    accessToken,
    isDriveConnected,
    cloudRenderConfigured,
    processEngine: settings.processEngine,
    geminiModel: settings.model,
    whisperModel: settings.whisperModel,
    stylePreset,
    customInstruction,
    exportQuality: settings.exportQuality,
    tiktokOptions,
    defaultSubtitleStyle: subtitleStyles.defaultProfile,
    voiceoverBrollEnabled: settings.voiceoverBrollEnabled,
    brollDensity: settings.brollDensity,
    brollSmoothPanEnabled: settings.brollSmoothPanEnabled,
    brollAmbientAudioEnabled: settings.brollAmbientAudioEnabled,
    transcriptionVocabulary: settings.transcriptionVocabulary,
    itemsRef: queue.itemsRef,
    setItems: queue.setItems,
    updateQueueItem: queue.updateQueueItem,
    onOpenStudio: openItemInStudio,
    onCloseMultiClipModal: closeMultiClipModal,
    onClearCombineSelection: clearCombineSelection,
    refreshDriveTokenSilently,
    onReconnectDrive: handleReconnect,
    clearAuthSession,
    onError: reportError,
  });

  const handleReconnectDrive = useCallback(async () => {
    const token = await handleReconnect();
    if (token) {
      void pcRender.syncPcJobs(true, token);
    }
  }, [handleReconnect, pcRender]);

  knownOutputFilesRef.current =
    pcRender.lastPcSyncTime !== null ? pcRender.pcOutputs : null;

  const activeProject = useActiveProject({
    items: queue.items,
    analyzeJobs: pcRender.analyzeJobs,
    pcJobs: pcRender.pcJobs,
    sendingAnalyzeId: pcRender.sendingAnalyzeId,
    sendingToPcId: pcRender.sendingToPcId,
    cloudUploadProgress: pcRender.cloudUploadProgress,
    studioRenderProgress: studio.studioRenderProgress,
    isStudioRendering: studio.isStudioRendering,
    studioSelectedId: studio.selectedStudioId,
  });

  setActiveItemRef.current = activeProject.setActiveItemId;

  const handleCloudAnalyzeItem = useCallback(
    (itemId: string) => {
      const resolved = resolveAnalyzeDurationChoice(
        queueAnalyzeDurationChoice,
        stylePreset
      );
      void pcRender.sendItemToCloudAnalyze(itemId, {
        durationMode: resolved.durationMode,
        coverageMode: queueAnalyzeCoverageMode,
        targetDurationSec: resolved.targetDurationSec,
      });
    },
    [queueAnalyzeDurationChoice, stylePreset, queueAnalyzeCoverageMode, pcRender]
  );

  const handleCopyDiagnosticReport = useCallback(async (): Promise<boolean> => {
    const items = queue.itemsRef.current;
    let pending = 0;
    let active = 0;
    let completed = 0;
    let error = 0;
    for (const item of items) {
      if (item.stage === 'pending') pending += 1;
      else if (item.stage === 'error') error += 1;
      else if (item.stage === 'completed') completed += 1;
      else active += 1;
    }

    const context: DiagnosticContextSnapshot = {
      settings: {
        model: settings.model,
        exportQuality: settings.exportQuality,
        processEngine: settings.processEngine,
        autoWatchEnabled: settings.autoWatchEnabled,
        watchIntervalSec: settings.watchIntervalSec,
        autoUploadEnabled: settings.autoUploadEnabled,
        hasFolderId: Boolean(settings.folderId),
        voiceoverBrollEnabled: settings.voiceoverBrollEnabled,
        brollDensity: settings.brollDensity,
        brollSmoothPanEnabled: settings.brollSmoothPanEnabled,
        brollAmbientAudioEnabled: settings.brollAmbientAudioEnabled,
      },
      tiktokOptions,
      stylePreset,
      queueSummary: {
        total: items.length,
        pending,
        active,
        completed,
        error,
      },
      activeError: bannerError?.message ?? null,
    };

    const report = buildDiagnosticReport(context);
    const result = await copyTextWithFallback(report);
    logInfo('UI', 'Informe de diagnóstico generado', { metodo: result.method });

    if (result.ok) {
      return true;
    }

    setManualCopyReport(report);
    return false;
  }, [queue.itemsRef, settings, tiktokOptions, stylePreset, bannerError?.message]);

  const handleBannerCopyDiagnostic = useCallback(async () => {
    const ok = await handleCopyDiagnosticReport();
    if (ok) {
      setBannerCopied(true);
      window.setTimeout(() => setBannerCopied(false), 2000);
    }
  }, [handleCopyDiagnosticReport]);

  return (
    <div className="min-h-dvh-app cyber-canvas-bg text-[#EEF5FF] flex">
      <Sidebar
        activeView={activeView}
        onSelectView={setActiveView}
        activeTask={activeProject.activeTask}
        settings={settings}
        onToggleAutoWatch={queue.handleToggleAutoWatch}
        nextScanCountdownSec={queue.nextScanCountdownSec}
        user={user}
        isLoggingIn={isLoggingIn}
        onGoogleLogin={() => void handleGoogleLogin()}
        onGoogleLogout={handleGoogleLogout}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        {/* Clean non-interactive mobile header with generous iOS standalone safe-area clearance; sticky on desktop (and non-flow mobile views) so FlowStepper owns top sticky slot on mobile */}
        <header
          className={`${
            activeView === 'flow' ? 'md:sticky md:top-0' : 'sticky top-0'
          } z-30 border-b border-[#00f0ff]/25 bg-[#05060a]/92 backdrop-blur-xl pt-safe-header px-safe`}
        >
          <div className="flex min-h-[3.5rem] sm:min-h-[4rem] items-center justify-between gap-3 px-4 sm:px-8 py-2">
            <div className="flex items-center gap-2.5 text-sm min-w-0">
              <span className="font-mono text-[11px] font-semibold tracking-wider text-[#00f0ff] uppercase whitespace-nowrap">
                AutoCut AI
              </span>
              <span className="text-[#00f0ff]/40 font-mono" aria-hidden="true">
                /
              </span>
              <h1 className="font-display text-base font-semibold text-[#EEF5FF] truncate">
                {VIEW_TITLES[activeView](activeProject.viewedStep)}
              </h1>
            </div>

            {activeView !== 'flow' && (
              <div className="hidden md:flex items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={queue.handleScanFolder}
                  disabled={queue.isScanning}
                  className="inline-flex h-9 items-center gap-2 cyber-btn-primary px-4 text-xs disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${queue.isScanning ? 'animate-spin' : ''}`} />
                  {queue.isScanning ? 'Escaneando...' : 'Escanear carpeta'}
                </button>
              </div>
            )}
          </div>
        </header>

        {needsReconnect && (
          <div
            role="status"
            data-testid="drive-reconnect-banner"
            className="sticky top-0 md:top-[4rem] z-20 border-b border-[#fcee0a]/45 bg-[#12100a]/95 backdrop-blur-md px-safe"
          >
            <div className="mx-auto flex max-w-[1280px] flex-wrap sm:flex-nowrap items-center justify-between gap-3 px-4 sm:px-8 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[#fcee0a]" aria-hidden="true" />
                <p className="text-xs sm:text-sm font-medium text-[#fef08a] truncate">
                  {user?.email
                    ? `Sesión de Google caducada · ${user.email}`
                    : 'Sesión de Google caducada'}
                </p>
              </div>
              <button
                type="button"
                data-testid="drive-reconnect-banner-btn"
                onClick={() => void handleReconnectDrive()}
                disabled={isLoggingIn}
                className="inline-flex min-h-[44px] w-full sm:w-auto items-center justify-center gap-2 rounded-md border border-[#fcee0a]/75 bg-[#fcee0a] px-5 text-xs sm:text-sm font-semibold text-[#05060a] hover:bg-[#fde047] active:scale-[0.99] disabled:opacity-60 transition-all whitespace-nowrap shrink-0"
              >
                <RefreshCw
                  className={`h-4 w-4 ${isLoggingIn ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                {isLoggingIn ? 'Reconectando...' : 'Reconectar'}
              </button>
            </div>
          </div>
        )}

        {/* Main Content */}
        <main className="flex-1 px-4 py-5 sm:px-8 sm:py-7 pb-mobile-nav md:pb-8 max-w-[1280px] w-full mx-auto space-y-5">
          {bannerError && (
            <div
              role="alert"
              data-testid="app-error-banner"
              className="flex items-start justify-between gap-3 rounded-md border border-[#ff2a85]/50 bg-[#ff2a85]/12 px-4 py-3 text-xs text-[#ffb3d1] shadow-[0_0_20px_rgba(255,42,133,0.14)]"
            >
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <AlertCircle className="h-4 w-4 shrink-0 text-[#ff2a85] mt-0.5" />
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="leading-relaxed font-medium text-[#ffd4e5]">
                    {bannerError.message}
                  </p>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      data-testid="banner-copy-diagnostic-btn"
                      onClick={handleBannerCopyDiagnostic}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[#00f0ff]/45 bg-[#05060a]/85 px-3 font-mono text-[11px] font-semibold text-[#00f0ff] hover:bg-[#00f0ff]/15 transition-colors"
                    >
                      {bannerCopied ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
                          ¡Copiado!
                        </>
                      ) : (
                        <>
                          <ClipboardCopy className="h-3.5 w-3.5" />
                          Copiar error / diagnóstico
                        </>
                      )}
                    </button>

                    {bannerError.actionHint === 'settings' && activeView !== 'settings' && (
                      <button
                        type="button"
                        data-testid="error-open-settings-btn"
                        onClick={() => setActiveView('settings')}
                        className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[#ff2a85]/55 bg-[#ff2a85]/20 px-3 font-mono text-[11px] font-semibold text-white hover:bg-[#ff2a85]/30 transition-colors"
                      >
                        <Settings className="h-3.5 w-3.5" />
                        Abrir Ajustes
                      </button>
                    )}

                    {bannerError.technicalDetail && (
                      <details
                        data-testid="error-technical-details"
                        className="w-full text-[11px] text-[#ffb3d1]/85"
                      >
                        <summary className="cursor-pointer select-none font-mono text-[11px] text-[#ff85b8] hover:text-white">
                          Ver detalle técnico
                        </summary>
                        <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded border border-[#ff2a85]/30 bg-[#05060a]/90 p-2.5 font-mono text-[10px] text-[#e2b4c8]">
                          {bannerError.technicalDetail}
                        </pre>
                      </details>
                    )}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setBannerError(null)}
                aria-label="Cerrar aviso"
                className="flex h-7 w-7 items-center justify-center rounded-md text-[#ffb3d1] hover:bg-[#ff2a85]/20 hover:text-white shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {!cloudRenderConfigured && queue.heavyVideoWarning && (
            <div
              role="note"
              data-testid="heavy-video-warning-banner"
              className="flex items-start justify-between gap-3 rounded-md border border-[#fcee0a]/45 bg-[#fcee0a]/[0.08] px-4 py-3 text-xs text-[#fef08a]"
            >
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[#fcee0a] mt-0.5" />
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="leading-relaxed">{queue.heavyVideoWarning}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    {settings.exportQuality !== 'mobile_fast' ? (
                      <button
                        type="button"
                        data-testid="heavy-switch-mobile-720p-btn"
                        onClick={() => handleChangeExportQuality('mobile_fast')}
                        className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[#00f0ff]/60 bg-[#00f0ff]/15 px-3 font-mono text-[11px] font-semibold text-[#00f0ff] hover:bg-[#00f0ff]/25 transition-colors"
                      >
                        <Zap className="h-3.5 w-3.5" />
                        Cambiar a 720p móvil
                      </button>
                    ) : (
                      <span
                        data-testid="heavy-mobile-720p-active"
                        className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-[#00f0ff]"
                      >
                        <Check className="h-3.5 w-3.5" />
                        Modo 720p móvil activado
                      </span>
                    )}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => queue.setHeavyVideoWarning(null)}
                aria-label="Cerrar advertencia de memoria"
                className="flex h-7 w-7 items-center justify-center rounded-md text-[#fef08a] hover:bg-[#fcee0a]/20 hover:text-white shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {activeView === 'flow' && (
            <FlowView
              activeProject={activeProject}
              items={queue.items}
              analyzeJobs={pcRender.analyzeJobs}
              pcJobs={pcRender.pcJobs}
              pcOutputs={pcRender.pcOutputs}
              pcOutputPreviewUrls={pcRender.pcOutputPreviewUrls}
              downloadingOutputId={pcRender.downloadingOutputId}
              sendingAnalyzeId={pcRender.sendingAnalyzeId}
              sendingToPcId={pcRender.sendingToPcId}
              sendingTarget={pcRender.sendingTarget}
              cloudUploadProgress={pcRender.cloudUploadProgress}
              lastSentPcJob={pcRender.lastSentPcJob}
              failedDispatchJobFileIds={pcRender.failedDispatchJobFileIds}
              retryingDispatchJobFileId={pcRender.retryingDispatchJobFileId}
              fallingBackJobFileId={pcRender.fallingBackJobFileId}
              studioRenderProgress={studio.studioRenderProgress}
              isStudioRendering={studio.isStudioRendering}
              studioSelectedId={studio.selectedStudioId}
              onSelectStudioItem={studio.setSelectedStudioId}
              isScanning={queue.isScanning}
              isProcessingAny={queue.isProcessingAny}
              isDriveConnected={isDriveConnected}
              folderId={settings.folderId}
              cloudRenderConfigured={cloudRenderConfigured}
              isPcOnline={pcRender.isPcOnline}
              resolvedTarget={pcRender.resolvedTarget}
              selectedIds={queue.selectedForCombine}
              onToggleSelectItem={queue.handleToggleSelectForCombine}
              onClearSelection={() => queue.setSelectedForCombine([])}
              onOpenMultiClipComposer={() => queue.setMultiClipModalOpen(true)}
              onScanFolder={queue.handleScanFolder}
              onAddLocalFiles={queue.handleAddLocalFiles}
              stylePreset={stylePreset}
              onChangeStylePreset={handleChangeStylePreset}
              customInstruction={customInstruction}
              onChangeCustomInstruction={setCustomInstruction}
              analyzeDurationChoice={queueAnalyzeDurationChoice}
              onChangeAnalyzeDurationChoice={setQueueAnalyzeDurationChoice}
              analyzeCoverageMode={queueAnalyzeCoverageMode}
              onChangeAnalyzeCoverageMode={setQueueAnalyzeCoverageMode}
              tiktokOptions={tiktokOptions}
              onChangeTikTokOptions={handleChangeTikTokOptions}
              exportQuality={settings.exportQuality}
              onChangeExportQuality={handleChangeExportQuality}
              subtitleProfiles={subtitleStyles.profiles}
              defaultSubtitleStyleId={settings.defaultSubtitleStyleId}
              onCloudAnalyzeItem={handleCloudAnalyzeItem}
              onToggleCut={studio.handleToggleCut}
              onToggleOverlay={studio.handleToggleOverlay}
              onDeleteOverlay={studio.handleDeleteOverlay}
              onSelectAllCuts={studio.handleSelectAllCuts}
              onReorderCut={studio.handleReorderCut}
              onUpdateCutTiming={studio.handleUpdateCutTiming}
              onRerenderItem={studio.handleRerenderItem}
              onRenderRemote={(itemId, subtitleStyle) =>
                void pcRender.sendItemToRender(itemId, subtitleStyle)
              }
              onSendToCloud={(itemId, subtitleStyle) =>
                void pcRender.sendItemToCloud(itemId, subtitleStyle)
              }
              onSendToPc={(itemId, subtitleStyle) =>
                void pcRender.sendItemToPc(itemId, subtitleStyle)
              }
              onRedoStory={(itemId, instruction, storyOptions) =>
                void pcRender.redoCloudStory(itemId, instruction, storyOptions)
              }
              onRetryCloudDispatch={(jobFileId) => void pcRender.retryCloudDispatch(jobFileId)}
              onFallbackPcJobToCloud={(jobFileId, kind) =>
                void pcRender.fallbackPcJobToCloud(jobFileId, kind)
              }
              onRequestDriveUpload={queue.handleRequestDriveUpload}
              onDownloadPcOutput={(file, triggerSave) =>
                void pcRender.downloadPcOutputVideo(file, triggerSave)
              }
              onDownloadFromDrive={queue.handleDownloadFromDrive}
              restoringDriveId={queue.restoringDriveId}
              onGoToSettings={() => setActiveView('settings')}
              onBackToQueue={() => activeProject.setViewedStep('carpeta')}
              onGoToGallery={() => setActiveView('history')}
              isDriveAuthExpired={needsReconnect || pcRender.isAuthExpiredPaused}
              onReconnectDrive={() => void handleReconnectDrive()}
            />
          )}

          {activeView === 'history' && (
            <div className="space-y-8" data-testid="history-view">
              <QueueView
                items={queue.items}
                analyticsRecords={queue.analyticsRecords}
                selectedIds={queue.selectedForCombine}
                onToggleSelectItem={queue.handleToggleSelectForCombine}
                onClearSelection={() => queue.setSelectedForCombine([])}
                onOpenMultiClipComposer={() => queue.setMultiClipModalOpen(true)}
                onRemoveItem={queue.handleRemoveQueueItem}
                onClearPending={queue.handleClearPending}
                stylePreset={stylePreset}
                onChangeStylePreset={handleChangeStylePreset}
                customInstruction={customInstruction}
                onChangeCustomInstruction={setCustomInstruction}
                analyzeDurationChoice={queueAnalyzeDurationChoice}
                onChangeAnalyzeDurationChoice={setQueueAnalyzeDurationChoice}
                analyzeCoverageMode={queueAnalyzeCoverageMode}
                onChangeAnalyzeCoverageMode={setQueueAnalyzeCoverageMode}
                tiktokOptions={tiktokOptions}
                onChangeTikTokOptions={handleChangeTikTokOptions}
                exportQuality={settings.exportQuality}
                onChangeExportQuality={handleChangeExportQuality}
                alreadyEditedCount={queue.alreadyEditedCount}
                lastScanTime={queue.lastScanTime}
                isScanning={queue.isScanning}
                isProcessingAny={queue.isProcessingAny}
                isDriveConnected={isDriveConnected}
                folderId={settings.folderId}
                onScanFolder={queue.handleScanFolder}
                onProcessItem={queue.processSingleItem}
                onCloudAnalyzeItem={handleCloudAnalyzeItem}
                onProcessAllPending={queue.handleProcessAllPending}
                onOpenStudio={openItemInStudio}
                onAddLocalFiles={queue.handleAddLocalFiles}
                onLoadDemo={queue.handleLoadDemo}
                onGoToSettings={() => setActiveView('settings')}
                pcJobs={pcRender.pcJobs}
                pcOutputs={pcRender.pcOutputs}
                cloudRenderConfigured={cloudRenderConfigured}
                isPcOnline={pcRender.isPcOnline}
                resolvedTarget={pcRender.resolvedTarget}
                sendingAnalyzeId={pcRender.sendingAnalyzeId}
                cloudUploadProgress={pcRender.cloudUploadProgress}
                isSyncingPcJobs={pcRender.isSyncingPcJobs}
                lastPcSyncTime={pcRender.lastPcSyncTime}
                downloadingOutputId={pcRender.downloadingOutputId}
                pcOutputPreviewUrls={pcRender.pcOutputPreviewUrls}
                failedDispatchJobFileIds={pcRender.failedDispatchJobFileIds}
                retryingDispatchJobFileId={pcRender.retryingDispatchJobFileId}
                fallingBackJobFileId={pcRender.fallingBackJobFileId}
                onSyncPcJobs={() => void pcRender.syncPcJobs(false)}
                onDownloadPcOutput={(file, triggerSave) =>
                  void pcRender.downloadPcOutputVideo(file, triggerSave)
                }
                onRetryCloudDispatch={(jobFileId) => void pcRender.retryCloudDispatch(jobFileId)}
                onFallbackPcJobToCloud={(jobFileId, kind) =>
                  void pcRender.fallbackPcJobToCloud(jobFileId, kind)
                }
                isDriveAuthExpired={needsReconnect || pcRender.isAuthExpiredPaused}
                isReconnectingDrive={isLoggingIn}
                onReconnectDrive={() => void pcRender.reconnectDriveAndResumeSync()}
              />

              <GalleryView
                items={queue.items}
                isDriveConnected={isDriveConnected}
                folderId={settings.folderId}
                restoringDriveId={queue.restoringDriveId}
                onOpenStudio={openItemInStudio}
                onRequestDriveUpload={queue.handleRequestDriveUpload}
                onDownloadFromDrive={queue.handleDownloadFromDrive}
                onLoadDemo={queue.handleLoadDemo}
                onGoToQueue={() => setActiveView('flow')}
                onGoToSettings={() => setActiveView('settings')}
                pcJobs={pcRender.pcJobs}
                pcOutputs={pcRender.pcOutputs}
                cloudRenderConfigured={cloudRenderConfigured}
                isPcOnline={pcRender.isPcOnline}
                isSyncingPcJobs={pcRender.isSyncingPcJobs}
                lastPcSyncTime={pcRender.lastPcSyncTime}
                downloadingOutputId={pcRender.downloadingOutputId}
                pcOutputPreviewUrls={pcRender.pcOutputPreviewUrls}
                failedDispatchJobFileIds={pcRender.failedDispatchJobFileIds}
                retryingDispatchJobFileId={pcRender.retryingDispatchJobFileId}
                fallingBackJobFileId={pcRender.fallingBackJobFileId}
                onSyncPcJobs={() => void pcRender.syncPcJobs(false)}
                onDownloadPcOutput={(file, triggerSave) =>
                  void pcRender.downloadPcOutputVideo(file, triggerSave)
                }
                onRetryCloudDispatch={(jobFileId) => void pcRender.retryCloudDispatch(jobFileId)}
                onFallbackPcJobToCloud={(jobFileId, kind) =>
                  void pcRender.fallbackPcJobToCloud(jobFileId, kind)
                }
              />
            </div>
          )}

          {activeView === 'settings' && (
            <SettingsView
              settings={settings}
              onSaveSettings={persistSettings}
              onResetSettings={resetSettings}
              user={user}
              isDriveConnected={isDriveConnected}
              isLoggingIn={isLoggingIn}
              onGoogleLogin={() => void handleGoogleLogin()}
              onReconnectDrive={() => void handleReconnectDrive()}
              onGoogleLogout={handleGoogleLogout}
              geminiConfigured={geminiConfigured}
              cloudRenderConfigured={cloudRenderConfigured}
              pcWorkerStatus={pcRender.pcWorkerStatus}
              isPcOnline={pcRender.isPcOnline}
              resolvedTarget={pcRender.resolvedTarget}
              isSyncingPcJobs={pcRender.isSyncingPcJobs}
              onSyncPcJobs={() => void pcRender.syncPcJobs(false)}
              cacheStats={cacheStats}
              isClearingCache={queue.isClearingCache}
              onClearVideoCache={queue.handleClearVideoCache}
              onCopyDiagnosticReport={handleCopyDiagnosticReport}
              subtitleProfiles={subtitleStyles.profiles}
              driveFonts={subtitleStyles.driveFonts}
              isSyncingSubtitleStyles={subtitleStyles.isSyncingStyles}
              isSavingSubtitleStyle={subtitleStyles.isSavingStyle}
              subtitleStylesSyncSource={subtitleStyles.lastSyncSource}
              onChangeDefaultSubtitleStyleId={handleChangeDefaultSubtitleStyleId}
              onSyncSubtitleStyles={() => void subtitleStyles.syncSubtitleStyles(false)}
              onCreateSubtitleProfile={subtitleStyles.createProfile}
              onDuplicateSubtitleProfile={subtitleStyles.duplicateProfile}
              onSaveSubtitleProfile={subtitleStyles.saveProfile}
              onDeleteSubtitleProfile={subtitleStyles.deleteProfile}
            />
          )}
        </main>
      </div>

      {/* Fixed iOS/Mobile Bottom Tab Bar (< md) */}
      <MobileBottomNav
        activeView={activeView}
        onSelectView={setActiveView}
        activeTask={activeProject.activeTask}
      />

      <MultiClipComposerModal
        open={queue.multiClipModalOpen}
        selectedItems={queue.selectedCombineItems}
        stylePreset={stylePreset}
        onChangeStylePreset={handleChangeStylePreset}
        customInstruction={customInstruction}
        onChangeCustomInstruction={setCustomInstruction}
        tiktokOptions={tiktokOptions}
        onChangeTikTokOptions={handleChangeTikTokOptions}
        exportQuality={settings.exportQuality}
        onChangeExportQuality={handleChangeExportQuality}
        onClose={() => queue.setMultiClipModalOpen(false)}
        onStartCombine={queue.handleStartMultiClipCombine}
        onStartCloudAnalyze={(orderedIds, projectName, preset, instruction, storyOptions) =>
          void pcRender.sendMultiClipToCloudAnalyze(
            orderedIds,
            projectName,
            preset,
            instruction,
            storyOptions
          )
        }
        cloudRenderConfigured={cloudRenderConfigured}
        resolvedTarget={pcRender.resolvedTarget}
        canUseCloud={Boolean(isDriveConnected && settings.folderId)}
        isProcessing={queue.isProcessingAny || Boolean(pcRender.sendingAnalyzeId)}
      />

      <DriveConfirmModal
        pendingUpload={queue.pendingDriveUpload}
        onConfirm={queue.handleConfirmDriveUpload}
        onCancel={() => queue.setPendingDriveUpload(null)}
        isUploading={queue.isUploadingToDrive}
      />

      <DiagnosticCopyModal
        open={Boolean(manualCopyReport)}
        reportText={manualCopyReport ?? ''}
        onClose={() => setManualCopyReport(null)}
      />

      <OfflineIndicator />
    </div>
  );
}
