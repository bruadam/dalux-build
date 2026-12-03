import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DaluxClient } from 'dalux-build-api';

import {
  jobCliArgs,
  jobIndexDir,
  readJobStatus,
  runIndexJob,
  setJobLauncher,
  type IndexJob,
} from '../src/rag/backgroundJobs';
import * as fileAreaIndex from '../src/tools/fileAreaIndex';
import { paragraph, writeDocx } from './fixtures/office';

function fakeClient(files: { fileId: string; fileName: string; source?: string }[]) {
  const listFiles = jest.fn(async () => ({
    items: files.map((file) => ({
      fileId: file.fileId,
      fileName: file.fileName,
      folderId: 'root',
      fileType: 'document',
      contentHash: 'v1',
      downloadLink: `link:${file.fileId}`,
      fileSize: 1024,
      deleted: false,
    })),
    metadata: { totalRemainingItems: 0 },
  }));
  const client = {
    files: {
      listFiles,
      downloadFileFromLink: jest.fn(async (link: string, name: string, dir: string) => {
        const source = files.find((file) => file.fileId === link.replace('link:', ''))?.source;
        if (!source) throw new Error(`No fixture for ${link}`);
        const target = path.join(dir, name);
        copyFileSync(source, target);
        return target;
      }),
      getFile: jest.fn(),
    },
    folders: {
      listFolders: jest.fn(async () => ({ items: [], metadata: { totalRemainingItems: 0 } })),
    },
  };
  return { client: client as unknown as DaluxClient, listFiles };
}

describe('background index jobs', () => {
  let fixtures: string;
  let cache: string;
  let originalCacheDir: string | undefined;
  let originalKey: string | undefined;
  let doc: string;

  beforeAll(() => {
    fixtures = mkdtempSync(path.join(tmpdir(), 'dalux-bg-fixtures-'));
    cache = mkdtempSync(path.join(tmpdir(), 'dalux-bg-cache-'));
    originalCacheDir = process.env.DALUX_MCP_CACHE_DIR;
    process.env.DALUX_MCP_CACHE_DIR = cache;
    originalKey = process.env.MISTRAL_API_KEY;
    delete process.env.MISTRAL_API_KEY;
    doc = writeDocx(fixtures, 'spec.docx', paragraph('Escape route doors shall be EI60.'));
  });

  afterAll(() => {
    setJobLauncher(null);
    if (originalCacheDir === undefined) delete process.env.DALUX_MCP_CACHE_DIR;
    else process.env.DALUX_MCP_CACHE_DIR = originalCacheDir;
    if (originalKey !== undefined) process.env.MISTRAL_API_KEY = originalKey;
    rmSync(fixtures, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  });

  afterEach(() => setJobLauncher(null));

  it('runs a file-area job to completion and records its status', async () => {
    const job: IndexJob = { kind: 'files', projectId: 'p1', fileAreaId: 'fa-run' };
    const { client } = fakeClient([
      { fileId: 'f1', fileName: 'a.docx', source: doc },
      { fileId: 'f2', fileName: 'b.docx', source: doc },
    ]);
    const lines: string[] = [];

    const status = await runIndexJob(client, job, (line) => lines.push(line));

    expect(status.state).toBe('done');
    expect(status.passes).toBe(1);
    expect(status.itemsInIndex).toBe(2);
    expect(status.pending).toBe(0);
    expect(lines[0]).toMatch(/^pass 1: \+2 indexed, 2 in index, 0 pending/);
    expect(readJobStatus(job)).toMatchObject({ state: 'done', itemsInIndex: 2 });
  });

  it('starts a background build and then reports its progress instead of building in the call', async () => {
    const args = { projectId: 'p1', fileAreaId: 'fa-bg' };
    const { client, listFiles } = fakeClient([{ fileId: 'f1', fileName: 'a.docx', source: doc }]);
    // The test process stands in for the worker: it is alive, so the job reads as running.
    const launcher = jest.fn((_job: IndexJob, _logFile: string) => process.pid);
    setJobLauncher(launcher);

    const started = await fileAreaIndex.buildFileAreaIndexTool(client, { ...args, background: true });
    const polled = await fileAreaIndex.buildFileAreaIndexTool(client, args);

    expect(launcher).toHaveBeenCalledTimes(1);
    expect(launcher.mock.calls[0][0]).toMatchObject({ kind: 'files', projectId: 'p1', fileAreaId: 'fa-bg' });
    expect(started).toMatchObject({ background: { state: 'running', pid: process.pid } });
    expect(polled).toMatchObject({ background: { state: 'running' } });
    expect((polled as { nextStep: string }).nextStep).toMatch(/running in the background/);
    expect(listFiles).not.toHaveBeenCalled();
  });

  it('treats a job whose process died as interrupted and builds in the foreground again', async () => {
    const job: IndexJob = { kind: 'files', projectId: 'p1', fileAreaId: 'fa-dead' };
    writeFileSync(
      path.join(jobIndexDir(job), '.build.status.json'),
      JSON.stringify({ state: 'running', kind: 'files', projectId: 'p1', fileAreaId: 'fa-dead', pid: 2 ** 22 + 12345 }),
    );
    const { client } = fakeClient([{ fileId: 'f1', fileName: 'a.docx', source: doc }]);

    expect(readJobStatus(job)?.state).toBe('interrupted');
    const report = await fileAreaIndex.buildFileAreaIndexTool(client, { projectId: 'p1', fileAreaId: 'fa-dead' });

    expect(report).toMatchObject({ complete: true, filesInIndex: 1 });
  });

  it('refuses a background build where no worker can be started, naming the terminal command', async () => {
    const { client } = fakeClient([]);

    await expect(
      fileAreaIndex.buildFileAreaIndexTool(client, { projectId: 'p1', fileAreaId: 'fa-none', background: true }),
    ).rejects.toThrow('dalux-mcp index files --project p1 --file-area fa-none');
    expect(existsSync(path.join(jobIndexDir({ kind: 'files', projectId: 'p1', fileAreaId: 'fa-none' }), '.build.status.json'))).toBe(false);
  });

  it('turns a job into worker CLI arguments', () => {
    expect(jobCliArgs({ kind: 'files', projectId: 'p', fileAreaId: 'fa', maxFileSizeMb: 100, refresh: true })).toEqual([
      'index', 'files', '--project', 'p', '--file-area', 'fa', '--max-file-size-mb', '100', '--refresh',
    ]);
    expect(jobCliArgs({ kind: 'tasks', projectId: 'p' })).toEqual(['index', 'tasks', '--project', 'p']);
  });
});
