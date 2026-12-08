/**
 * AutoCut Drive AI — Project Image Preparation Core (Node 20+, zero deps)
 *
 * Wraps `worker/prepare_images.py` using the same Python interpreter as Whisper transcription,
 * classifies each photo's orientation ('vertical' | 'horizontal' | 'cuadrada'), and reuses
 * already-converted JPEGs in `workDir` when the source file and `modifiedTime` match.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from './render-core.mjs';

const WORKER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PREPARE_SCRIPT = path.join(WORKER_DIR, 'prepare_images.py');
const CACHE_META_FILENAME = 'foto_cache.json';

/**
 * Classifies photo orientation from pixel dimensions.
 * Ratio within [0.9, 1.1] counts as 'cuadrada'.
 */
export function classifyImageOrientation(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return 'cuadrada';
  const ratio = w / h;
  if (ratio >= 0.9 && ratio <= 1.1) return 'cuadrada';
  return w > h ? 'horizontal' : 'vertical';
}

function normalizeImageEntry(entry, fallbackIndex) {
  if (typeof entry === 'string') {
    return {
      index: fallbackIndex,
      path: entry,
      name: path.basename(entry),
      modifiedTime: '',
      driveFileId: '',
      error: null,
    };
  }
  const idx = Number.isInteger(entry?.index) ? entry.index : fallbackIndex;
  const srcPath = typeof entry?.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
  return {
    index: idx,
    path: srcPath,
    name: String(entry?.name || (srcPath ? path.basename(srcPath) : `foto_${idx}`)),
    modifiedTime: String(entry?.modifiedTime || ''),
    driveFileId: String(entry?.driveFileId || ''),
    error: entry?.error ? String(entry.error) : null,
  };
}

async function computeSourceSignature(entry) {
  const identity = entry.driveFileId || entry.path || entry.name;
  if (entry.modifiedTime) {
    return `${identity}|${entry.modifiedTime}`;
  }
  if (!entry.path) return `${identity}|missing`;
  try {
    const st = await fsp.stat(entry.path);
    return `${identity}|${st.size}|${Math.round(st.mtimeMs)}`;
  } catch {
    return `${identity}|stat_error`;
  }
}

async function readCacheMeta(cachePath) {
  try {
    const raw = await fsp.readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeCacheMeta(cachePath, cacheObj) {
  try {
    await fsp.writeFile(cachePath, JSON.stringify(cacheObj, null, 2), 'utf8');
  } catch {
    // Non-fatal cache metadata write error
  }
}

function parsePrepareStdout(stdout) {
  const recordsByIndex = new Map();
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && Number.isInteger(parsed.index)) {
        recordsByIndex.set(parsed.index, parsed);
      }
    } catch {
      // Ignore non-JSON noise on stdout
    }
  }
  return recordsByIndex;
}

/**
 * Prepares project images into `workDir` via `worker/prepare_images.py`.
 *
 * @param {object} params
 * @param {Array<string | { index?: number, path: string | null, name?: string, modifiedTime?: string, driveFileId?: string, error?: string | null }>} params.imagePaths
 * @param {string} params.workDir
 * @param {string} [params.pythonBin]
 * @param {number} [params.aiMaxEdge=1024]
 * @param {number} [params.renderMaxEdge=2160]
 * @param {boolean} [params.aiOnly=false]
 * @param {string} [params.scriptPath]
 * @param {NodeJS.ProcessEnv} [params.env]
 */
export async function prepareProjectImages({
  imagePaths,
  workDir,
  pythonBin = process.env.AUTOCUT_PYTHON_BIN || 'python3',
  aiMaxEdge = 1024,
  renderMaxEdge = 2160,
  aiOnly = false,
  scriptPath = DEFAULT_PREPARE_SCRIPT,
  env,
}) {
  const safeInputs = Array.isArray(imagePaths) ? imagePaths : [];
  if (safeInputs.length === 0) {
    return [];
  }

  await fsp.mkdir(workDir, { recursive: true });
  const cachePath = path.join(workDir, CACHE_META_FILENAME);
  const cacheMeta = await readCacheMeta(cachePath);

  const normalized = safeInputs.map((entry, idx) => normalizeImageEntry(entry, idx));
  const resultsByIndex = new Map();
  const toConvert = [];

  for (const entry of normalized) {
    if (entry.error || !entry.path) {
      resultsByIndex.set(entry.index, {
        index: entry.index,
        name: entry.name,
        driveFileId: entry.driveFileId || undefined,
        modifiedTime: entry.modifiedTime || undefined,
        ok: false,
        renderPath: null,
        aiPath: null,
        width: 0,
        height: 0,
        orientation: 'cuadrada',
        error: entry.error || 'Archivo de foto no encontrado',
      });
      continue;
    }

    const sig = await computeSourceSignature(entry);
    const cacheKey = String(entry.index);
    const cached = cacheMeta[cacheKey];
    const expectedRenderPath = path.join(workDir, `foto_${entry.index}_render.jpg`);
    const expectedAiPath = path.join(workDir, `foto_${entry.index}_ai.jpg`);

    const canReuse =
      cached &&
      cached.signature === sig &&
      Number(cached.aiMaxEdge) === Number(aiMaxEdge) &&
      Number(cached.renderMaxEdge) === Number(renderMaxEdge) &&
      fs.existsSync(expectedRenderPath) &&
      fs.existsSync(expectedAiPath);

    if (canReuse) {
      const width = Number(cached.width) || 0;
      const height = Number(cached.height) || 0;
      resultsByIndex.set(entry.index, {
        index: entry.index,
        name: entry.name,
        driveFileId: entry.driveFileId || undefined,
        modifiedTime: entry.modifiedTime || undefined,
        ok: true,
        renderPath: expectedRenderPath,
        aiPath: expectedAiPath,
        width,
        height,
        orientation: classifyImageOrientation(width, height),
        error: null,
        reusedCache: true,
      });
      continue;
    }

    toConvert.push({ entry, sig });
  }

  if (toConvert.length > 0) {
    const cliArgs = [
      scriptPath,
      '--out-dir',
      workDir,
      '--render-max-edge',
      String(renderMaxEdge),
      '--ai-max-edge',
      String(aiMaxEdge),
      '--indices',
      toConvert.map((item) => String(item.entry.index)).join(','),
      ...(aiOnly ? ['--ai-only'] : []),
      ...toConvert.map((item) => item.entry.path),
    ];

    let stdout = '';
    let spawnError = null;
    try {
      const proc = await runProcess(pythonBin, cliArgs, {
        ...(env ? { env } : {}),
      });
      stdout = proc.stdout || '';
      if (proc.code !== 0 && !stdout.trim()) {
        spawnError = proc.stderr?.trim() || `prepare_images.py salio con codigo ${proc.code}`;
      }
    } catch (err) {
      spawnError = err instanceof Error ? err.message : String(err);
    }

    const parsedByIndex = parsePrepareStdout(stdout);
    let cacheDirty = false;

    for (const { entry, sig } of toConvert) {
      const rec = parsedByIndex.get(entry.index);
      if (rec && rec.ok && rec.aiPath) {
        const width = Number(rec.width) || 0;
        const height = Number(rec.height) || 0;
        const renderPath = rec.renderPath || path.join(workDir, `foto_${entry.index}_render.jpg`);
        resultsByIndex.set(entry.index, {
          index: entry.index,
          name: entry.name,
          driveFileId: entry.driveFileId || undefined,
          modifiedTime: entry.modifiedTime || undefined,
          ok: true,
          renderPath: fs.existsSync(renderPath) ? renderPath : null,
          aiPath: rec.aiPath,
          width,
          height,
          orientation: classifyImageOrientation(width, height),
          error: null,
        });
        cacheMeta[String(entry.index)] = {
          signature: sig,
          aiMaxEdge: Number(aiMaxEdge),
          renderMaxEdge: Number(renderMaxEdge),
          width,
          height,
        };
        cacheDirty = true;
      } else {
        resultsByIndex.set(entry.index, {
          index: entry.index,
          name: entry.name,
          driveFileId: entry.driveFileId || undefined,
          modifiedTime: entry.modifiedTime || undefined,
          ok: false,
          renderPath: null,
          aiPath: null,
          width: 0,
          height: 0,
          orientation: 'cuadrada',
          error: rec?.error || spawnError || 'No se pudo convertir la imagen',
        });
      }
    }

    if (cacheDirty) {
      await writeCacheMeta(cachePath, cacheMeta);
    }
  }

  return normalized.map((entry) => resultsByIndex.get(entry.index));
}
