import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DaluxClient } from 'dalux-build-api';

import { assertReadable, READABLE_TTL_MS, readableFileInfo, resolveModel } from '../src/ifc/session';

/**
 * The download cache and the resident-model map are both keyed by fileId alone
 * and shared by every credential the process serves, so a cached model must
 * still be gated on what Dalux says this caller may read — otherwise one
 * tenant's model answers another tenant's request.
 */
const REF = { projectId: 'p1', fileAreaId: 'fa1', fileId: 'S376341429678505988' };

const previousCacheDir = process.env.DALUX_MCP_CACHE_DIR;
let cacheRoot: string;

beforeEach(() => {
  cacheRoot = mkdtempSync(path.join(tmpdir(), 'ifc-session-'));
  process.env.DALUX_MCP_CACHE_DIR = cacheRoot;
});

afterEach(() => {
  rmSync(cacheRoot, { recursive: true, force: true });
  if (previousCacheDir === undefined) delete process.env.DALUX_MCP_CACHE_DIR;
  else process.env.DALUX_MCP_CACHE_DIR = previousCacheDir;
});

/** Put an .ifc in the shared cache, as another caller's download would have. */
function seedCachedIfc(fileId: string): void {
  const dir = path.join(cacheRoot, 'files', fileId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'model.ifc'), 'ISO-10303-21;\nENDSEC;\n', 'utf-8');
}

function clientWith(getFile: jest.Mock): DaluxClient {
  return { files: { getFile } } as unknown as DaluxClient;
}

describe('resolveModel authorization', () => {
  it('refuses a cached file the caller may not read, before touching the cache', async () => {
    seedCachedIfc(REF.fileId);
    const getFile = jest.fn(async () => {
      throw new Error('Resource not found: /5.0/projects/p1/file_areas/fa1/files/S376341429678505988');
    });

    await expect(resolveModel(clientWith(getFile), REF)).rejects.toThrow('Resource not found');
    expect(getFile).toHaveBeenCalledTimes(1);
    expect(getFile).toHaveBeenCalledWith(REF.projectId, REF.fileAreaId, REF.fileId);
  });

  it('refuses when Dalux answers with a not-found message rather than throwing', async () => {
    seedCachedIfc(REF.fileId);
    const getFile = jest.fn(async () => 'File does not exist: Files/models/tower.ifc');

    await expect(resolveModel(clientWith(getFile), REF)).rejects.toThrow(/is not readable/);
  });

  it('refuses when the lookup resolves to nothing', async () => {
    seedCachedIfc(REF.fileId);
    const getFile = jest.fn(async () => null);

    await expect(resolveModel(clientWith(getFile), REF)).rejects.toThrow(/is not readable/);
  });
});

function client(getFile: jest.Mock): DaluxClient {
  return { files: { getFile } } as unknown as DaluxClient;
}

const ref = { projectId: 'p1', fileAreaId: 'fa1', fileId: 'f1' };

describe('assertReadable', () => {
  afterEach(() => jest.useRealTimers());

  it('asks Dalux once per ref for a burst of checks (the 3D apps fetch hundreds of chunks)', async () => {
    const getFile = jest.fn().mockResolvedValue({ data: { fileName: 'A.ifc' } });
    const c = client(getFile);

    await Promise.all(Array.from({ length: 50 }, () => assertReadable(c, ref)));
    await assertReadable(c, ref);

    expect(getFile).toHaveBeenCalledTimes(1);
    expect(await readableFileInfo(c, ref)).toEqual({ fileName: 'A.ifc' });
  });

  it('never shares a check between API keys (clients) or between refs', async () => {
    const getFile = jest.fn().mockResolvedValue({ data: {} });
    const keyA = client(getFile);
    const keyB = client(getFile);

    await assertReadable(keyA, ref);
    await assertReadable(keyB, ref); // another API key: asks again
    await assertReadable(keyA, { ...ref, fileAreaId: 'other' }); // another ref: asks again
    await assertReadable(keyA, ref); // remembered

    expect(getFile).toHaveBeenCalledTimes(3);
  });

  it('does not remember a refusal', async () => {
    const getFile = jest.fn().mockResolvedValueOnce('File not found').mockResolvedValueOnce({ data: {} });
    const c = client(getFile);

    await expect(assertReadable(c, ref)).rejects.toThrow(/not readable/);
    await expect(assertReadable(c, ref)).resolves.toBeUndefined();
    expect(getFile).toHaveBeenCalledTimes(2);
  });

  it('asks Dalux again once the remembered answer expires', async () => {
    jest.useFakeTimers({ now: 0 });
    const getFile = jest.fn().mockResolvedValue({ data: {} });
    const c = client(getFile);

    await assertReadable(c, ref);
    jest.setSystemTime(READABLE_TTL_MS + 1);
    await assertReadable(c, ref);

    expect(getFile).toHaveBeenCalledTimes(2);
  });
});
