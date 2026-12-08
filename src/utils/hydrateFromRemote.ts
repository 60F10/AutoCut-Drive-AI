import type {
  AnalyzeJobSyncEntry,
  QueueItem,
  RenderJobTarget,
  SourceClipRef,
} from '../types';
import {
  buildCombinedEditedFilename,
  buildEditedFilename,
  cloudEditPlanToGeminiEditPlan,
} from './videoPipeline';

export interface HiddenDriveEntryRef {
  driveFileId: string;
  modifiedTime?: string;
}

/**
 * Pure builder that hydrates a local QueueItem in 'review' stage from a remote
 * analyzed Drive job (`analyze_*.json`). Returns null if the job is not 'analyzed'
 * or has no edit plan yet.
 */
export function buildQueueItemFromAnalyzeJob(
  entry: AnalyzeJobSyncEntry,
  nowMs = Date.now()
): QueueItem | null {
  const { manifest } = entry;
  if (manifest.status !== 'analyzed' || !manifest.plan) {
    return null;
  }

  const analyzeTarget: RenderJobTarget = manifest.target === 'pc' ? 'pc' : 'cloud';
  const sourceFiles = manifest.sourceFiles || [];
  const convertedPlan = cloudEditPlanToGeminiEditPlan(manifest.plan, {
    targetDurationSec: manifest.options?.targetDurationSec,
  });

  const isMulti = Boolean(manifest.isMultiClip || sourceFiles.length > 1);
  const baseName = manifest.projectName || sourceFiles[0]?.name || 'Video_Remoto';
  const outputFileName = isMulti
    ? buildCombinedEditedFilename(baseName, convertedPlan.etiqueta)
    : buildEditedFilename(baseName, convertedPlan.etiqueta);

  const hydratedId = manifest.queueItemId || `cloud-analyzed-${manifest.jobId}`;
  const hydratedClips: SourceClipRef[] = sourceFiles.map((sf, idx) => ({
    id: `${hydratedId}-clip-${idx}`,
    source: 'drive',
    driveFileId: sf.driveFileId,
    ...(sf.relativePath ? { relativePath: sf.relativePath } : {}),
    modifiedTime: sf.modifiedTime,
    originalName: sf.name,
    mimeType: 'video/mp4',
    sizeBytes: 0,
  }));

  return {
    id: hydratedId,
    source: 'drive',
    driveFileId: isMulti ? undefined : sourceFiles[0]?.driveFileId,
    isMultiClip: isMulti,
    projectName: manifest.projectName,
    projectFolderId: manifest.projectFolderId,
    projectFolderName: manifest.projectFolderName,
    ...(manifest.imageFiles && manifest.imageFiles.length > 0
      ? { imageFiles: manifest.imageFiles }
      : {}),
    originalName: isMulti
      ? manifest.projectFolderName
        ? manifest.projectFolderName
        : manifest.projectName
        ? `${manifest.projectName} (${sourceFiles.length} clips)`
        : `${sourceFiles[0]?.name || 'Multi-Clip'} + ${sourceFiles.length - 1} más`
      : sourceFiles[0]?.name || 'Vídeo analizado remotamente',
    mimeType: 'video/mp4',
    sizeBytes: 0,
    modifiedTime: sourceFiles[0]?.modifiedTime || manifest.createdAt,
    stage: 'review',
    stageDetail: 'Historia lista · Revisa los cortes y renderiza',
    progress: 100,
    outputFileName,
    geminiFileCleaned: true,
    analysis: convertedPlan,
    sourceClips: isMulti ? hydratedClips : undefined,
    stylePreset: manifest.options?.stylePreset,
    customInstruction: manifest.options?.customInstruction,
    analyzeJobId: manifest.jobId,
    analyzeJobFileId: entry.jobFileId,
    analyzeJobTarget: analyzeTarget,
    analyzeJobCreatedAt: manifest.createdAt,
    analyzeJobStatus: 'analyzed',
    analyzeJobStage: 'revision',
    analyzeJobProgress: 100,
    analyzeDurationMode: manifest.options?.durationMode,
    analyzeCoverageMode: manifest.options?.coverageMode,
    analyzeTargetDurationSec: manifest.options?.targetDurationSec,
    lastUpdated: nowMs,
  };
}

function isEntryHiddenWithModifiedTime(
  hiddenEntries: ReadonlyArray<HiddenDriveEntryRef>,
  driveFileId: string,
  modifiedTime?: string,
  fallbackModifiedTime?: string
): boolean {
  const match = hiddenEntries.find((entry) => entry.driveFileId === driveFileId);
  if (!match) return false;
  const hiddenMod = match.modifiedTime ?? '';
  if (hiddenMod === (modifiedTime ?? '')) return true;
  if (!modifiedTime && fallbackModifiedTime && hiddenMod === fallbackModifiedTime) {
    return true;
  }
  return false;
}

/**
 * Checks whether an analyzed remote job corresponds to an item that was explicitly
 * hidden via cleanup (stored in 'autocut_drive_ai_queue_hidden_v1' with the same modifiedTime).
 */
export function isAnalyzeJobHidden(
  entry: AnalyzeJobSyncEntry,
  hiddenEntries: ReadonlyArray<HiddenDriveEntryRef>
): boolean {
  if (hiddenEntries.length === 0) return false;

  const { manifest } = entry;
  const sourceFiles = manifest.sourceFiles || [];
  const primaryModTime = sourceFiles[0]?.modifiedTime;

  if (
    manifest.projectFolderId &&
    isEntryHiddenWithModifiedTime(
      hiddenEntries,
      manifest.projectFolderId,
      primaryModTime,
      manifest.createdAt
    )
  ) {
    return true;
  }

  const sourceFilesWithDriveId = sourceFiles.filter((sf) => Boolean(sf.driveFileId));
  if (sourceFilesWithDriveId.length === 0) {
    return false;
  }

  return sourceFilesWithDriveId.every((sf) =>
    isEntryHiddenWithModifiedTime(
      hiddenEntries,
      sf.driveFileId,
      sf.modifiedTime,
      manifest.createdAt
    )
  );
}

/**
 * Removes any hidden-list entries associated with a remote analyze job's Drive IDs
 * (project folder ID and source file Drive IDs).
 */
export function removeAnalyzeJobFromHiddenEntries<T extends HiddenDriveEntryRef>(
  entry: AnalyzeJobSyncEntry,
  hiddenEntries: ReadonlyArray<T>
): T[] {
  if (hiddenEntries.length === 0) return [];

  const idsToRemove = new Set<string>();
  const { manifest } = entry;
  if (manifest.projectFolderId) {
    idsToRemove.add(manifest.projectFolderId);
  }
  for (const sf of manifest.sourceFiles || []) {
    if (sf.driveFileId) {
      idsToRemove.add(sf.driveFileId);
    }
  }

  if (idsToRemove.size === 0) {
    return [...hiddenEntries];
  }

  return hiddenEntries.filter((item) => !idsToRemove.has(item.driveFileId));
}
