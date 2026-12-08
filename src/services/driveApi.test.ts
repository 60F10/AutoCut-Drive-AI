import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DriveAuthExpiredError,
  archiveJobFiles,
  ensureJobsArchiveFolder,
  requestPcCleanup,
} from './driveApi';

type FetchFn = typeof globalThis.fetch;

async function withMockFetch(mockImpl: FetchFn, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = mockImpl;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('ensureJobsArchiveFolder reuses existing _archivo and creates it when absent', async () => {
  // Case 1: both _AutoCut_Jobs and _archivo exist -> zero POST calls
  let postCount = 0;
  await withMockFetch(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'POST') postCount += 1;
      if (url.includes(encodeURIComponent("_AutoCut_Jobs")) || url.includes('_AutoCut_Jobs')) {
        return jsonResponse({ files: [{ id: 'jobs_folder_1', name: '_AutoCut_Jobs' }] });
      }
      if (url.includes('_archivo')) {
        return jsonResponse({ files: [{ id: 'archive_folder_1', name: '_archivo' }] });
      }
      return jsonResponse({ files: [] });
    }) as FetchFn,
    async () => {
      const id = await ensureJobsArchiveFolder('root_1', 'tok_1');
      assert.equal(id, 'archive_folder_1');
      assert.equal(postCount, 0);
    }
  );

  // Case 2: _AutoCut_Jobs exists, _archivo missing -> creates _archivo inside _AutoCut_Jobs
  const createdBodies: Array<{ name: string; parents: string[]; mimeType: string }> = [];
  await withMockFetch(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET' && url.includes('_AutoCut_Jobs')) {
        return jsonResponse({ files: [{ id: 'jobs_folder_2', name: '_AutoCut_Jobs' }] });
      }
      if (method === 'GET' && url.includes('_archivo')) {
        return jsonResponse({ files: [] });
      }
      if (method === 'POST' && url.endsWith('/files?fields=id,name')) {
        createdBodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({ id: 'archive_created_2', name: '_archivo' });
      }
      return jsonResponse({ error: { message: `Unexpected ${method} ${url}` } }, 500);
    }) as FetchFn,
    async () => {
      const id = await ensureJobsArchiveFolder('root_2', 'tok_2');
      assert.equal(id, 'archive_created_2');
      assert.deepEqual(createdBodies, [
        {
          name: '_archivo',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['jobs_folder_2'],
        },
      ]);
    }
  );
});

test('archiveJobFiles archives valid job/analyze JSONs in batches of 5 and rejects raw/output/non-matching files', async () => {
  // Empty input -> no Drive requests
  let emptyFetchCalls = 0;
  await withMockFetch(
    (async () => {
      emptyFetchCalls += 1;
      return jsonResponse({});
    }) as FetchFn,
    async () => {
      const res = await archiveJobFiles('root_1', [], 'tok');
      assert.deepEqual(res, { archivados: 0, fallidos: 0 });
      assert.equal(emptyFetchCalls, 0);
    }
  );

  const filesById: Record<string, { id: string; name: string; parents: string[]; failPatch?: number }> = {
    f1: { id: 'f1', name: 'job_001.json', parents: ['jobs_id'] },
    f2: { id: 'f2', name: 'analyze_002.json', parents: ['jobs_id'] },
    f3: { id: 'f3', name: 'JOB_UPPER.JSON', parents: ['jobs_id'] },
    f4: { id: 'f4', name: 'clip_bruto.mp4', parents: ['root_id'] }, // bruto -> reject
    f5: { id: 'f5', name: 'video_EDITADO.mp4', parents: ['output_id'] }, // output -> reject
    f6: { id: 'f6', name: 'job_en_output.json', parents: ['output_id'] }, // wrong parent -> reject
    f7: { id: 'f7', name: '_worker_status.json', parents: ['jobs_id'] }, // non-job json -> reject
    f8: { id: 'f8', name: 'job_patch_fail.json', parents: ['jobs_id'], failPatch: 500 }, // non-401 error -> fallido
    f9: { id: 'f9', name: 'analyze_009.json', parents: ['jobs_id'] },
  };

  let inFlightItemCalls = 0;
  let maxConcurrentItemCalls = 0;
  const patchedUrls: string[] = [];
  const metaUrls: string[] = [];

  await withMockFetch(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();

      if (method === 'GET' && url.includes('?q=')) {
        if (url.includes('_AutoCut_Jobs')) {
          return jsonResponse({ files: [{ id: 'jobs_id', name: '_AutoCut_Jobs' }] });
        }
        if (url.includes('_archivo')) {
          return jsonResponse({ files: [{ id: 'archivo_id', name: '_archivo' }] });
        }
      }

      const fileMatch = url.match(/\/drive\/v3\/files\/([^?]+)\?(.*)$/);
      assert.ok(fileMatch, `Unexpected URL: ${url}`);
      const [, id, qs] = fileMatch;

      inFlightItemCalls += 1;
      maxConcurrentItemCalls = Math.max(maxConcurrentItemCalls, inFlightItemCalls);
      await new Promise((r) => setTimeout(r, 5));
      try {
        if (method === 'GET') {
          metaUrls.push(url);
          assert.equal(qs, 'fields=id,name,parents');
          const entry = filesById[id];
          if (!entry) return jsonResponse({ error: { message: 'Not found' } }, 404);
          return jsonResponse({ id: entry.id, name: entry.name, parents: entry.parents });
        }

        if (method === 'PATCH') {
          patchedUrls.push(url);
          assert.equal(qs, 'addParents=archivo_id&removeParents=jobs_id&fields=id');
          const entry = filesById[id];
          if (entry?.failPatch) {
            return jsonResponse({ error: { message: 'Transient error' } }, entry.failPatch);
          }
          return jsonResponse({ id });
        }

        return jsonResponse({ error: { message: 'Unexpected method' } }, 405);
      } finally {
        inFlightItemCalls -= 1;
      }
    }) as FetchFn,
    async () => {
      const res = await archiveJobFiles(
        'root_id',
        ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9'],
        'tok_valid'
      );

      // Valid archived: f1, f2, f3, f9 (4). Failed: f4, f5, f6, f7, f8 (5).
      assert.deepEqual(res, { archivados: 4, fallidos: 5 });
      assert.ok(maxConcurrentItemCalls <= 5, `Batch concurrency exceeded 5: ${maxConcurrentItemCalls}`);
      assert.equal(metaUrls.length, 9);
      // PATCH must NEVER be called for f4, f5, f6, f7
      assert.equal(patchedUrls.length, 5);
      for (const forbidden of ['f4', 'f5', 'f6', 'f7']) {
        assert.equal(
          patchedUrls.some((u) => u.includes(`/files/${forbidden}?`)),
          false,
          `Must never PATCH rejected file ${forbidden}`
        );
      }
    }
  );
});

test('archiveJobFiles throws DriveAuthExpiredError on 401 and stops further batches', async () => {
  const seenIds: string[] = [];

  await withMockFetch(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET' && url.includes('?q=')) {
        if (url.includes('_AutoCut_Jobs')) {
          return jsonResponse({ files: [{ id: 'jobs_id', name: '_AutoCut_Jobs' }] });
        }
        if (url.includes('_archivo')) {
          return jsonResponse({ files: [{ id: 'archivo_id', name: '_archivo' }] });
        }
      }
      const match = url.match(/\/drive\/v3\/files\/([^?]+)\?/);
      if (match) {
        const id = match[1];
        seenIds.push(id);
        if (id === 'f3') {
          return jsonResponse({ error: { message: 'Invalid Credentials' } }, 401);
        }
        if (method === 'GET') {
          return jsonResponse({ id, name: `job_${id}.json`, parents: ['jobs_id'] });
        }
        return jsonResponse({ id });
      }
      return jsonResponse({}, 404);
    }) as FetchFn,
    async () => {
      await assert.rejects(
        () => archiveJobFiles('root_id', ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'], 'expired_tok'),
        DriveAuthExpiredError
      );
      assert.equal(seenIds.includes('f6'), false, 'Batch 2 must not run after 401 in batch 1');
      assert.equal(seenIds.includes('f7'), false, 'Batch 2 must not run after 401 in batch 1');
    }
  );
});

test('requestPcCleanup creates _commands, uploads cleanup_<ts>.json with expected schema, and blocks raw-deleting scopes', async () => {
  // Disallowed scopes or empty array must fail BEFORE any fetch
  let fetchCalled = false;
  await withMockFetch(
    (async () => {
      fetchCalled = true;
      return jsonResponse({});
    }) as FetchFn,
    async () => {
      await assert.rejects(() => requestPcCleanup('root_1', [], 'tok'), /ámbito de limpieza/i);
      await assert.rejects(
        () =>
          requestPcCleanup(
            'root_1',
            ['preview_brutos_editados' as unknown as 'temp_pc'],
            'tok'
          ),
        /no permitido/i
      );
      await assert.rejects(
        () =>
          requestPcCleanup(
            'root_1',
            ['jobs_terminados', 'brutos_editados' as unknown as 'temp_pc'],
            'tok'
          ),
        /no permitido/i
      );
      assert.equal(fetchCalled, false);
    }
  );

  // Valid upload creates _commands if absent and uploads cleanup_<timestamp>.json
  let uploadedMultipartBody = '';
  let createdCommandsFolder = false;

  await withMockFetch(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();

      if (method === 'GET' && url.includes('_AutoCut_Jobs')) {
        return jsonResponse({ files: [{ id: 'jobs_id', name: '_AutoCut_Jobs' }] });
      }
      if (method === 'GET' && url.includes('_commands')) {
        return jsonResponse({ files: [] });
      }
      if (method === 'POST' && url.endsWith('/drive/v3/files?fields=id,name')) {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.name, '_commands');
        assert.deepEqual(body.parents, ['jobs_id']);
        createdCommandsFolder = true;
        return jsonResponse({ id: 'commands_folder_id', name: '_commands' });
      }
      if (method === 'POST' && url.includes('/upload/drive/v3/files?uploadType=multipart')) {
        uploadedMultipartBody = String(init?.body);
        return jsonResponse({ id: 'cleanup_file_id_123', name: 'cleanup_123.json' });
      }
      return jsonResponse({ error: { message: `Unexpected ${method} ${url}` } }, 500);
    }) as FetchFn,
    async () => {
      const fileId = await requestPcCleanup(
        'root_1',
        ['jobs_terminados', 'temp_pc', 'jobs_terminados'],
        'tok_ok'
      );
      assert.equal(fileId, 'cleanup_file_id_123');
      assert.equal(createdCommandsFolder, true);

      // Extract metadata and JSON content parts from multipart body
      const parts = uploadedMultipartBody
        .split(/--autocut_cleanup_\d+(?:--)?\r?\n?/)
        .map((p) => p.trim())
        .filter(Boolean);
      assert.equal(parts.length, 2);

      const metaJson = JSON.parse(parts[0].split(/\r?\n\r?\n/)[1]);
      const payloadJson = JSON.parse(parts[1].split(/\r?\n\r?\n/)[1]);

      assert.match(metaJson.name, /^cleanup_\d+\.json$/);
      assert.deepEqual(metaJson.parents, ['commands_folder_id']);
      assert.equal(metaJson.mimeType, 'application/json');

      assert.equal(payloadJson.status, 'pending');
      assert.deepEqual(payloadJson.scopes, ['jobs_terminados', 'temp_pc']);
      assert.ok(Date.parse(payloadJson.createdAt) > 0);
    }
  );
});
