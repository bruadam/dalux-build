import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DaluxClient } from 'dalux-build-api';

import * as recordIndex from '../src/tools/recordIndex';
import { dropRecordIndex, listRecordIndexes, recordIdFor, renderRecordLines } from '../src/rag/records';

type Rows = Record<string, unknown>[];

function page(rows: Rows) {
  return { items: rows.map((data) => ({ data })), metadata: { totalRemainingItems: 0 } };
}

function fakeClient(records: {
  testPlans?: Rows;
  testPlanItems?: Rows;
  testPlanRegistrations?: Rows;
  inspectionPlans?: Rows;
  inspectionPlanItems?: Rows;
  inspectionPlanRegistrations?: Rows;
  forms?: Rows;
  failing?: string[];
}) {
  const lister = (name: keyof typeof records) =>
    jest.fn(async () => {
      if (records.failing?.includes(name)) throw new Error('HTTP 403 Forbidden');
      return page((records[name] as Rows | undefined) ?? []);
    });
  const client = {
    testPlans: {
      listTestPlans: lister('testPlans'),
      listTestPlanItems: lister('testPlanItems'),
      listTestPlanRegistrations: lister('testPlanRegistrations'),
    },
    inspectionPlans: {
      listInspectionPlans: lister('inspectionPlans'),
      listInspectionPlanItems: lister('inspectionPlanItems'),
      listInspectionPlanRegistrations: lister('inspectionPlanRegistrations'),
    },
    forms: { getProjectForms: lister('forms') },
  };
  return { client: client as unknown as DaluxClient, raw: client };
}

describe('record index', () => {
  let cache: string;
  let originalCacheDir: string | undefined;
  let originalKey: string | undefined;

  beforeAll(() => {
    cache = mkdtempSync(path.join(tmpdir(), 'dalux-record-cache-'));
    originalCacheDir = process.env.DALUX_MCP_CACHE_DIR;
    process.env.DALUX_MCP_CACHE_DIR = cache;
    originalKey = process.env.MISTRAL_API_KEY;
    delete process.env.MISTRAL_API_KEY;
  });

  afterAll(() => {
    if (originalCacheDir === undefined) delete process.env.DALUX_MCP_CACHE_DIR;
    else process.env.DALUX_MCP_CACHE_DIR = originalCacheDir;
    if (originalKey !== undefined) process.env.MISTRAL_API_KEY = originalKey;
    rmSync(cache, { recursive: true, force: true });
  });

  const data = {
    testPlans: [{ testPlanId: 'tp1', name: 'Kontrolplan beton', workpackageId: 'wp1' }],
    testPlanItems: [
      { testPlanItemId: 'tpi1', testPlanId: 'tp1', number: '1.1', subject: 'Armering kontrolleret før støbning' },
      { testPlanItemId: 'tpi2', testPlanId: 'tp1', number: '1.2', subject: 'Dæklag målt' },
    ],
    inspectionPlans: [{ inspectionPlanId: 'ip1', name: 'Tilsynsplan facade' }],
    forms: [{ formId: 'fm1', number: 'F-7', status: 'closed', userDefinedFields: { Comment: 'Membrane overlap ok' } }],
  };

  it('indexes every kind once and searches across them', async () => {
    const { client } = fakeClient(data);

    const report = await recordIndex.buildRecordIndex(client, { projectId: 'p1' });

    expect(report.mode).toBe('lexical');
    expect(report.totalRecords).toBe(5);
    expect(report.kinds.testPlanItems).toEqual({ records: 2, indexed: 2, reused: 0, removed: 0 });

    const result = await recordIndex.searchRecordIndex(client, { projectId: 'p1', query: 'armering støbning' });
    expect(result.matches[0]).toMatchObject({ kind: 'testPlanItems', recordId: 'tpi1' });
    expect(result.matches[0].title).toContain('Armering');

    const nested = await recordIndex.searchRecordIndex(client, { projectId: 'p1', query: 'membrane overlap' });
    expect(nested.matches[0]).toMatchObject({ kind: 'forms', recordId: 'fm1' });
  });

  it('re-embeds only changed records and drops deleted ones', async () => {
    const projectId = 'p-sync';
    await recordIndex.buildRecordIndex(fakeClient(data).client, { projectId });

    const unchanged = await recordIndex.buildRecordIndex(fakeClient(data).client, { projectId });
    expect(unchanged.recordsIndexed).toBe(0);
    expect(unchanged.recordsReused).toBe(5);

    const changed = await recordIndex.buildRecordIndex(
      fakeClient({
        ...data,
        testPlanItems: [{ ...data.testPlanItems[0], subject: 'Armering kontrolleret og godkendt' }],
      }).client,
      { projectId },
    );
    expect(changed.recordsIndexed).toBe(1);
    expect(changed.recordsRemoved).toBe(1);
    expect(changed.totalRecords).toBe(4);
  });

  it('narrows a search to some kinds', async () => {
    const { client } = fakeClient(data);
    await recordIndex.buildRecordIndex(client, { projectId: 'p-kinds' });

    const plansOnly = await recordIndex.searchRecordIndex(client, {
      projectId: 'p-kinds',
      kinds: ['inspectionPlans'],
      query: 'plan',
    });

    expect(plansOnly.matches.every((match) => match.kind === 'inspectionPlans')).toBe(true);
    expect(plansOnly.recordsSearched).toBe(1);
  });

  it('keeps a kind it cannot read, with a warning, instead of treating it as deleted', async () => {
    const projectId = 'p-forbidden';
    await recordIndex.buildRecordIndex(fakeClient(data).client, { projectId });

    const report = await recordIndex.buildRecordIndex(fakeClient({ ...data, failing: ['forms'] }).client, { projectId });

    expect(report.warnings.join(' ')).toMatch(/forms: not synced — HTTP 403/);
    expect(report.recordsRemoved).toBe(0);
    expect(report.totalRecords).toBe(5);
  });

  it('syncs only the requested kinds', async () => {
    const { client, raw } = fakeClient(data);

    const report = await recordIndex.buildRecordIndex(client, { projectId: 'p-subset', kinds: ['forms'] });

    expect(report.totalRecords).toBe(1);
    expect(raw.testPlans.listTestPlans).not.toHaveBeenCalled();
    const search = await recordIndex.searchRecordIndex(client, {
      projectId: 'p-subset',
      kinds: ['testPlans'],
      query: 'beton',
    });
    expect(search.warnings.join(' ')).toMatch(/Not in the index yet: testPlans/);
  });

  it('lists and drops indexes without touching Dalux', async () => {
    const { client } = fakeClient(data);
    const built = await recordIndex.buildRecordIndex(client, { projectId: 'p-drop' });

    expect(listRecordIndexes().some((index) => index.indexId === built.indexId)).toBe(true);
    expect(dropRecordIndex(built.indexId)).toBe(true);
    await expect(recordIndex.searchRecordIndex(client, { indexId: built.indexId, query: 'x' })).rejects.toThrow(
      /build_record_index/,
    );
  });

  describe('rendering', () => {
    it('renders nested fields as paths and skips API links', () => {
      const lines = renderRecordLines('forms', {
        formId: 'fm1',
        number: 'F-7',
        links: [{ rel: 'self', href: 'https://x' }],
        userDefinedFields: { Zone: 'B2', Checks: ['ok', 'ok'] },
      });

      expect(lines[0]).toBe('Form: F-7');
      expect(lines).toContain('userDefinedFields.Zone: B2');
      expect(lines).toContain('userDefinedFields.Checks[1]: ok');
      expect(lines.join('\n')).not.toContain('https://x');
    });

    it('keys records by their id fields, or by content when they have none', () => {
      expect(recordIdFor('testPlanRegistrations', { testPlanItemZoneId: 'z1', formId: 'f1', status: 'x' })).toBe('z1/f1');
      expect(recordIdFor('forms', { name: 'no id' })).toMatch(/^content-/);
    });
  });
});
