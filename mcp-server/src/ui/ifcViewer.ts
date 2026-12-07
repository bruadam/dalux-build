import type { McpServer } from '@modelcontextprotocol/server';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import type { DaluxClient } from 'dalux-build-api';
import { buildCatalogue } from '../ifc/catalogue';
import { exportClashBcf, getClashJob, readClashRun } from '../ifc/clashJobs';
import { buildToolContext } from '../ifc/runtime';
import { assertReadable, readableFileInfo, readableIfcPath, resolveModel, type IfcRef } from '../ifc/session';
import {
  APP_RESULT_MAX_CHARS,
  describeSelection,
  elementDetails,
  getSelection,
  resolveSelectionSpec,
  saveSelection,
  SELECTION_PAGE_SIZE,
  viewerGeometry,
  warmViewerGeometry,
  within,
  type SelectionSpec,
} from '../ifc/viewerData';
import { IFC_VIEWER_BUNDLE_JS } from './ifcViewerBundle.generated';

/**
 * Interactive 3D viewer for IFC models, delivered as an MCP App (SEP-1865 /
 * `ui://` resource). The model calls `view_model_3d`; the host renders this
 * resource's HTML in a sandboxed iframe; the app (browser/ifcViewerApp.ts)
 * then pulls everything it needs through host-proxied calls to the app-only
 * `ifc_viewer_*` tools below — tessellated geometry, element properties,
 * named selections. Nothing is fetched over the network from inside the
 * iframe, so it works over stdio and HTTP alike and needs no CSP domains.
 * Every result the app reads stays under APP_RESULT_MAX_CHARS (see
 * ../ifc/viewerData.ts): geometry comes in chunks, selections in pages.
 */

/** IFC Inspection app: one model, properties, filters, section (opened by view_model_3d). */
export const RESOURCE_URI = 'ui://dalux-build/ifc-viewer';
/** IFC Coordination app: several models federated, coloured and toggled per model (view_coordination). */
export const COORDINATION_URI = 'ui://dalux-build/ifc-coordination';
/** Clash Review app: BCF topics panel next to the 3D rendering of each clash (view_clashes). */
export const CLASH_REVIEW_URI = 'ui://dalux-build/ifc-clash-review';

/**
 * Tools only the viewer apps call; hosts keep them out of the model's tool
 * list. Any app from this server may call an app-only tool (ext-apps
 * McpUiToolMeta.visibility), so the three apps share them.
 */
const APP_ONLY_META = { ui: { resourceUri: RESOURCE_URI, visibility: ['app'] } };

type AppKind = 'inspect' | 'coordinate' | 'clashes';

/**
 * The three apps share one bundle (browser/ifcViewerApp.ts); each resource
 * tells it which app to be, so each task gets its own UI.
 */
export function appHtml(kind: AppKind, title: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="color-scheme" content="light dark" />
<title>${title}</title>
</head>
<body>
<div id="root"></div>
<script>window.__DALUX_APP__=${JSON.stringify(kind)};</script>
<script>${IFC_VIEWER_BUNDLE_JS}</script>
</body>
</html>`;
}

const APPS: { name: string; uri: string; kind: AppKind; title: string; description: string }[] = [
  {
    name: 'ifc-viewer',
    uri: RESOURCE_URI,
    kind: 'inspect',
    title: 'IFC Inspection',
    description: 'Inspect one IFC model in 3D: orbit, click for properties, filter/isolate, x-ray, section.',
  },
  {
    name: 'ifc-coordination',
    uri: COORDINATION_URI,
    kind: 'coordinate',
    title: 'IFC Coordination',
    description: 'Several IFC models federated in one 3D view, coloured by model, with per-model visibility and a cross-model filter.',
  },
  {
    name: 'ifc-clash-review',
    uri: CLASH_REVIEW_URI,
    kind: 'clashes',
    title: 'Clash Review',
    description: 'Clash review: BCF topics with penetration depth and volume in a side panel, filtered by model, severity and IFC type, each rendered in 3D.',
  },
];

const ifcRef = {
  projectId: z.string(),
  fileAreaId: z.string(),
  fileId: z.string(),
};
/** `ifcRef` without descriptions, for schemas only the app or the host reads. */
const bareRef = { projectId: z.string(), fileAreaId: z.string(), fileId: z.string() };

const elementFilter = z.object({
  type: z.string().optional(),
  property: z
    .object({
      path: z.string(),
      op: z.enum(['=', '!=', '>', '<', '>=', '<=', 'contains', 'exists', 'matches']),
      value: z.union([z.string(), z.number(), z.boolean()]).optional(),
    })
    .optional(),
});

export const viewModel3dInput = z.object({
  ...ifcRef,
  selectionId: z
    .string()
    .optional()
    .describe('selectionId from ifc_query_elements. Preferred over filter/globalIds.'),
  filter: elementFilter
    .optional()
    .describe('Same type/property filter as ifc_query_elements.'),
  globalIds: z.array(z.string()).max(200).optional().describe('Elements by GlobalId.'),
  mode: z
    .enum(['isolate', 'xray', 'highlight'])
    .optional().describe('isolate hides the rest, xray (default) ghosts it, highlight colours it.'),
});
export type ViewModel3dInput = z.infer<typeof viewModel3dInput>;

const viewerModel = z.object({ ...bareRef, fileName: z.string() });

/** One output shape for the three views; `mode` tells the app which UI to build. */
const viewModel3dOutput = z.object({
  available: z.boolean(),
  /** inspect = one model, properties; coordinate = federated models; clashes = clash review. */
  mode: z.enum(['inspect', 'coordinate', 'clashes']).optional(),
  fileName: z.string().optional(),
  model: z.object(bareRef).optional(),
  models: z.array(viewerModel).optional(),
  jobId: z.string().optional(),
  clashCount: z.number().optional(),
  selection: z
    .object({
      selectionId: z.string(),
      label: z.string(),
      count: z.number(),
      mode: z.enum(['isolate', 'xray', 'highlight']),
      spec: z.object({ filter: elementFilter.optional(), globalIds: z.array(z.string()).optional() }).optional(),
    })
    .optional(),
  message: z.string().optional(),
});

/**
 * Models in one federated view. Geometry streams in the compact format of ../ifc/meshPack.ts and models
 * mesh one at a time on the server, so this is bounded by the browser's memory, not the transport.
 */
export const MAX_FEDERATED_MODELS = 20;
/** How long a geometry call waits for a model still being downloaded or meshed before answering "pending". */
const GEOMETRY_WAIT_MS = 15_000;

export const viewCoordinationInput = z.object({
  projectId: z.string(),
  models: z
    .array(z.object({ fileAreaId: z.string(), fileId: z.string() }))
    .min(1)
    .max(MAX_FEDERATED_MODELS)
    .describe('IFC files to federate (shared world coordinates assumed).'),
});

export const viewClashesInput = z.object({
  jobId: z.string().describe('From ifc_clash_start, once ifc_clash_result reports done.'),
});

/** Topics per ifc_viewer_clash_topics page are cut by JSON size, not count. */
const TOPIC_PAGE_CHARS = APP_RESULT_MAX_CHARS - 10_000;

/** The next page of `topics` from `offset` whose JSON stays under TOPIC_PAGE_CHARS. */
export function topicPage<T>(topics: readonly T[], offset: number): T[] {
  const page: T[] = [];
  let chars = 2;
  for (let i = offset; i < topics.length; i++) {
    const size = JSON.stringify(topics[i]).length + 1;
    if (page.length && chars + size > TOPIC_PAGE_CHARS) break;
    page.push(topics[i]);
    chars += size;
  }
  return page;
}

/** A finished clash job whose every model this caller may still read in Dalux. */
async function readableClashJob(client: DaluxClient, jobId: string) {
  const job = getClashJob(jobId);
  if (!job) throw new Error(`Unknown clash jobId "${jobId}". Clash jobs live in the server process; start a new run with ifc_clash_start.`);
  for (const ref of job.models) {
    if (ref.projectId) await assertReadable(client, ref);
  }
  return job;
}

async function openModel(client: DaluxClient, ref: IfcRef) {
  const resolved = await resolveModel(client, ref);
  const ctx = await buildToolContext(resolved.registry, new AbortController().signal);
  return { ...resolved, ctx };
}

function pickRef(args: IfcRef): IfcRef {
  return { projectId: args.projectId, fileAreaId: args.fileAreaId, fileId: args.fileId };
}

/** Registers `view_model_3d`, its `ui://` resource, and the app-only `ifc_viewer_*` tools on `server`. */
export function registerIfcViewer(server: McpServer, client: DaluxClient): void {
  for (const appDef of APPS) {
    const html = appHtml(appDef.kind, appDef.title);
    registerAppResource(
      server,
      appDef.name,
      appDef.uri,
      { mimeType: RESOURCE_MIME_TYPE, description: appDef.description, _meta: { ui: { prefersBorder: true } } },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: { ui: { prefersBorder: true } } }],
      }),
    );
  }

  registerAppTool(
    server,
    'view_model_3d',
    {
      title: 'View 3D Model',
      description: 'Show an IFC model in an interactive 3D viewer in the chat, optionally highlighting a selectionId from ifc_query_elements.',
      inputSchema: viewModel3dInput,
      outputSchema: viewModel3dOutput,
      _meta: { ui: { resourceUri: RESOURCE_URI } },
    },
    async (args) => {
      const ref = pickRef(args);
      const fail = (message: string) => ({
        content: [{ type: 'text' as const, text: message }],
        structuredContent: { available: false, message },
        isError: true,
      });

      const fileInfo = await client.files.getFile(ref.projectId, ref.fileAreaId, ref.fileId);
      if (typeof fileInfo === 'string' || !fileInfo) return fail(`File not found: ${ref.fileId}`);
      const data = ((fileInfo as { data?: Record<string, unknown> }).data ?? fileInfo) as Record<string, unknown>;
      const fileName = (data.fileName as string | undefined) ?? ref.fileId;
      if (!fileName.toLowerCase().endsWith('.ifc')) return fail(`${fileName} is not an .ifc file.`);

      // Start meshing now so the app's first geometry call finds it warm.
      warmViewerGeometry(readableIfcPath(client, ref));
      const { model, ctx } = await openModel(client, ref);

      let selection: { selectionId: string; label: string; count: number; mode: 'isolate' | 'xray' | 'highlight'; spec?: SelectionSpec } | undefined;
      const mode = args.mode ?? 'xray';
      if (args.selectionId) {
        const saved = getSelection(args.selectionId, ref.fileId);
        if (!saved) return fail(`Unknown or expired selectionId for this file: ${args.selectionId}. Re-run ifc_query_elements.`);
        selection = { selectionId: args.selectionId, label: saved.label, count: saved.expressIds.length, mode, ...(saved.spec ? { spec: saved.spec } : {}) };
      } else if (args.filter || args.globalIds?.length) {
        const spec = { filter: args.filter, globalIds: args.globalIds };
        const expressIds = await resolveSelectionSpec(ctx, model, spec);
        const label = describeSelection(spec);
        selection = { selectionId: saveSelection({ fileId: ref.fileId, label, expressIds, spec }), label, count: expressIds.length, mode, spec };
      }

      const text = selection
        ? `Showing ${fileName} in the 3D viewer: ${selection.label} — ${selection.count} element(s), ${selection.mode}.`
        : `Showing ${fileName} in the 3D viewer.`;
      return {
        content: [{ type: 'text' as const, text }],
        structuredContent: {
          available: true,
          mode: 'inspect' as const,
          fileName,
          model: ref,
          models: [{ ...ref, fileName }],
          ...(selection ? { selection } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    'ifc_viewer_geometry',
    {
      description: '3D viewer app only.',
      inputSchema: z.object({ ...bareRef, chunk: z.number().int().min(0) }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      // The file only (no parsed model), so a federated view never churns the resident models.
      const filePath = await readableIfcPath(client, pickRef(args));
      // A big model can take minutes to mesh: answer "pending" rather than outlast the host's tool timeout; the app asks again.
      const geometry = await within(viewerGeometry(filePath), GEOMETRY_WAIT_MS);
      if (!geometry) {
        return {
          content: [{ type: 'text' as const, text: 'Still preparing the model geometry; ask again shortly.' }],
          structuredContent: { pending: true, chunk: args.chunk, chunkCount: 0 },
        };
      }
      const data = geometry.chunks[args.chunk];
      if (data === undefined) throw new Error(`chunk ${args.chunk} out of range (0..${geometry.chunks.length - 1})`);
      return {
        content: [{ type: 'text' as const, text: `Geometry chunk ${args.chunk + 1}/${geometry.chunks.length}.` }],
        structuredContent: {
          chunk: args.chunk,
          chunkCount: geometry.chunks.length,
          types: geometry.types,
          meshCount: geometry.meshCount,
          triangleCount: geometry.triangleCount,
          offset: geometry.offset,
          bounds: geometry.bounds,
          data,
        },
      };
    },
  );

  registerAppTool(
    server,
    'ifc_viewer_element',
    {
      description: '3D viewer app only.',
      inputSchema: z.object({ ...bareRef, expressId: z.number().int().min(1) }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { model, ctx } = await openModel(client, pickRef(args));
      const details = await elementDetails(ctx, model, args.expressId);
      return {
        content: [{ type: 'text' as const, text: `${details.type} ${details.name} (${details.globalId})` }],
        structuredContent: { ...details },
      };
    },
  );

  registerAppTool(
    server,
    'ifc_viewer_properties',
    {
      description: '3D viewer app only. Property-set paths ("Pset.Property") carried by this model, for the live filter form.',
      inputSchema: z.object({ ...bareRef, type: z.string().optional() }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { model } = await openModel(client, pickRef(args));
      const cat = buildCatalogue(model);
      const types = args.type ? cat.types.filter((t) => t.type === args.type) : cat.types;
      const paths = [...new Set(types.flatMap((t) => t.psets.flatMap((p) => p.properties.map((pr) => `${p.name}.${pr.name}`))))].sort();
      return {
        content: [{ type: 'text' as const, text: `${paths.length} property path(s).` }],
        structuredContent: { paths },
      };
    },
  );

  registerAppTool(
    server,
    'ifc_viewer_filter',
    {
      description: '3D viewer app only. Resolves a live filter (type/property, same shape as ifc_query_elements) to a selection, paged the same way as ifc_viewer_selection.',
      inputSchema: z.object({ ...bareRef, filter: elementFilter.optional(), globalIds: z.array(z.string()).max(200).optional() }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { model, ctx } = await openModel(client, pickRef(args));
      const spec = { filter: args.filter, globalIds: args.globalIds };
      const expressIds = await resolveSelectionSpec(ctx, model, spec);
      const label = describeSelection(spec);
      const selectionId = saveSelection({ fileId: args.fileId, label, expressIds, spec });
      const total = expressIds.length;
      return {
        content: [{ type: 'text' as const, text: `${label}: ${total} element(s).` }],
        structuredContent: {
          selectionId,
          label,
          total,
          offset: 0,
          expressIds: expressIds.slice(0, SELECTION_PAGE_SIZE),
        },
      };
    },
  );

  registerAppTool(
    server,
    'ifc_viewer_selection',
    {
      description: '3D viewer app only.',
      inputSchema: z.object({ ...bareRef, selectionId: z.string(), offset: z.number().int().min(0).optional() }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      await assertReadable(client, pickRef(args));
      const saved = getSelection(args.selectionId, args.fileId);
      if (!saved) throw new Error(`Unknown or expired selectionId: ${args.selectionId}`);
      const offset = args.offset ?? 0;
      const total = saved.expressIds.length;
      return {
        content: [{ type: 'text' as const, text: `${saved.label}: ${total} element(s).` }],
        structuredContent: { label: saved.label, total, offset, expressIds: saved.expressIds.slice(offset, offset + SELECTION_PAGE_SIZE) },
      };
    },
  );

  // ---------- coordination: several models in one view ----------

  registerAppTool(
    server,
    'view_coordination',
    {
      title: 'Coordination View',
      description: 'Show several IFC models of a project federated in one 3D viewer, coloured by model, with per-model visibility.',
      inputSchema: viewCoordinationInput,
      _meta: { ui: { resourceUri: COORDINATION_URI } },
    },
    async (args) => {
      // Metadata only here: downloading and meshing every model runs in the background (one model at a
      // time), and the app shows each model as it becomes ready, so a large federation never times out.
      const models = await Promise.all(
        args.models.map(async (m) => {
          const ref = { projectId: args.projectId, fileAreaId: m.fileAreaId, fileId: m.fileId };
          const info = await readableFileInfo(client, ref);
          const fileName = typeof info.fileName === 'string' ? info.fileName : ref.fileId;
          if (!fileName.toLowerCase().endsWith('.ifc')) throw new Error(`${fileName} is not an .ifc file.`);
          return { ...ref, fileName };
        }),
      );
      for (const ref of models) warmViewerGeometry(readableIfcPath(client, ref));
      const text = `Showing ${models.length} model(s) in the coordination viewer: ${models.map((m) => m.fileName).join(', ')}.`;
      return {
        content: [{ type: 'text' as const, text }],
        structuredContent: { available: true, mode: 'coordinate' as const, models },
      };
    },
  );

  // ---------- clash review ----------

  registerAppTool(
    server,
    'view_clashes',
    {
      title: 'Clash Review',
      description:
        'Review a finished clash run in the 3D viewer: BCF topics in a side panel (penetration depth and volume), ' +
        'filterable by model, severity and IFC type, each rendered with its two elements.',
      inputSchema: viewClashesInput,
      _meta: { ui: { resourceUri: CLASH_REVIEW_URI } },
    },
    async (args) => {
      const job = await readableClashJob(client, args.jobId);
      if (job.status !== 'done') {
        const message =
          job.status === 'running'
            ? `Clash job ${job.id} is still running (${job.progress ?? 'meshing'}). Poll ifc_clash_result, then call view_clashes again.`
            : `Clash job ${job.id} failed: ${job.error}`;
        return { content: [{ type: 'text' as const, text: message }], structuredContent: { available: false, message }, isError: true };
      }
      if (job.models.some((m) => !m.projectId)) {
        const message = 'This clash job was started without model locations; re-run ifc_clash_start to review it in the viewer.';
        return { content: [{ type: 'text' as const, text: message }], structuredContent: { available: false, message }, isError: true };
      }
      for (const ref of job.models) warmViewerGeometry(readableIfcPath(client, ref));
      const run = await readClashRun(job);
      const kept = run.topics.length;
      const text =
        `Showing clash run ${job.id} in the clash review viewer: ${kept} topic(s)` +
        (job.clashCount && job.clashCount > kept ? ` (the deepest ${kept} of ${job.clashCount})` : '') +
        ` across ${job.models.map((m) => m.fileName).join(', ')}.`;
      return {
        content: [{ type: 'text' as const, text }],
        structuredContent: {
          available: true,
          mode: 'clashes' as const,
          models: job.models,
          jobId: job.id,
          clashCount: job.clashCount ?? kept,
        },
      };
    },
  );

  registerAppTool(
    server,
    'ifc_viewer_clash_topics',
    {
      description: '3D viewer app only. Clash review topics of a finished clash job, paged.',
      inputSchema: z.object({ jobId: z.string(), offset: z.number().int().min(0).optional() }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const job = await readableClashJob(client, args.jobId);
      const run = await readClashRun(job);
      const offset = args.offset ?? 0;
      const topics = topicPage(run.topics, offset);
      return {
        content: [{ type: 'text' as const, text: `Clash topics ${offset + 1}-${offset + topics.length} of ${run.topics.length}.` }],
        structuredContent: { total: run.topics.length, clashCount: job.clashCount ?? run.topics.length, offset, topics },
      };
    },
  );

  registerAppTool(
    server,
    'ifc_viewer_clash_bcf',
    {
      description: '3D viewer app only. Export clash topics (all, or the given clash ids) as a BCF 2.1 .bcfzip.',
      inputSchema: z.object({ jobId: z.string(), topicIds: z.array(z.string()).max(1000).optional() }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const job = await readableClashJob(client, args.jobId);
      const exported = await exportClashBcf(job, args.topicIds);
      return {
        content: [{ type: 'text' as const, text: `Wrote ${exported.topics} BCF topic(s) to ${exported.path}.` }],
        structuredContent: exported,
      };
    },
  );
}
