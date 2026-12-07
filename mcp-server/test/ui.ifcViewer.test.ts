import { McpServer } from '@modelcontextprotocol/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { DaluxClient } from 'dalux-build-api';
import { CLASH_REVIEW_URI, COORDINATION_URI, registerIfcViewer, RESOURCE_URI, topicPage } from '../src/ui/ifcViewer';

function fakeClient(overrides: Partial<Record<string, unknown>>): DaluxClient {
  return overrides as unknown as DaluxClient;
}

/** Connects an in-process MCP client to `server` over a linked in-memory transport pair. */
async function connectedClient(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

describe('registerIfcViewer', () => {
  async function setup(client: DaluxClient = fakeClient({})): Promise<Client> {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerIfcViewer(server, client);
    return connectedClient(server);
  }

  it('registers view_model_3d (with ui.resourceUri metadata), app-only viewer tools, and the ui:// resource', async () => {
    const client = await setup();

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'view_model_3d');
    expect((tool?._meta as Record<string, unknown> | undefined)?.ui).toMatchObject({ resourceUri: RESOURCE_URI });
    expect((tool?._meta as Record<string, unknown> | undefined)?.['ui/resourceUri']).toBe(RESOURCE_URI);
    for (const name of ['ifc_viewer_geometry', 'ifc_viewer_element', 'ifc_viewer_selection']) {
      const appTool = tools.find((t) => t.name === name);
      expect((appTool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(['app']);
    }

    const { resources } = await client.listResources();
    expect(resources.find((r) => r.uri === RESOURCE_URI)?.mimeType).toBe('text/html;profile=mcp-app');
  });

  it('serves MCP Apps HTML that inlines the bundled viewer and needs no CSP domains', async () => {
    const client = await setup();

    const [content] = (await client.readResource({ uri: RESOURCE_URI })).contents;
    expect(content.mimeType).toBe('text/html;profile=mcp-app');
    const text = (content as { text: string }).text;
    expect(text).toContain('id="root"');
    expect(text.length).toBeGreaterThan(1000); // the inlined esbuild bundle
    expect((content._meta as { ui?: { csp?: unknown } } | undefined)?.ui?.csp).toBeUndefined();
  });

  it('serves Inspection, Coordination and Clash Review as three MCP Apps, each opened by its own tool', async () => {
    const client = await setup();

    const { resources } = await client.listResources();
    for (const uri of [RESOURCE_URI, COORDINATION_URI, CLASH_REVIEW_URI]) {
      expect(resources.find((r) => r.uri === uri)?.mimeType).toBe('text/html;profile=mcp-app');
    }
    const kindOf = async (uri: string) => {
      const [content] = (await client.readResource({ uri })).contents;
      return /window\.__DALUX_APP__="(\w+)"/.exec((content as { text: string }).text)?.[1];
    };
    expect(await kindOf(RESOURCE_URI)).toBe('inspect');
    expect(await kindOf(COORDINATION_URI)).toBe('coordinate');
    expect(await kindOf(CLASH_REVIEW_URI)).toBe('clashes');

    const { tools } = await client.listTools();
    const uiOf = (name: string) => (tools.find((t) => t.name === name)?._meta as { ui?: { resourceUri?: string; visibility?: string[] } } | undefined)?.ui;
    expect(uiOf('view_model_3d')?.resourceUri).toBe(RESOURCE_URI);
    expect(uiOf('view_coordination')?.resourceUri).toBe(COORDINATION_URI);
    expect(uiOf('view_clashes')?.resourceUri).toBe(CLASH_REVIEW_URI);
    expect(uiOf('ifc_viewer_clash_topics')?.visibility).toEqual(['app']);
    expect(uiOf('ifc_viewer_clash_bcf')?.visibility).toEqual(['app']);
  });

  it('says so when view_clashes is given a clash job this server does not have', async () => {
    const client = await setup();

    const result = await client.callTool({ name: 'view_clashes', arguments: { jobId: 'nope' } });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Unknown clash jobId');
  });

  it('pages clash topics by size so each app result stays under the host limit', () => {
    const topics = Array.from({ length: 400 }, (_, i) => ({ id: String(i), text: 'x'.repeat(900) }));
    const first = topicPage(topics, 0);
    const second = topicPage(topics, first.length);
    expect(first.length).toBeGreaterThan(10);
    expect(first.length).toBeLessThan(400);
    expect(JSON.stringify(first).length).toBeLessThanOrEqual(90_000);
    expect(second[0].id).toBe(String(first.length));
    expect(topicPage([{ huge: 'y'.repeat(200_000) }], 0)).toHaveLength(1);
  });

  it('rejects a file that is not an .ifc', async () => {
    const getFile = jest.fn().mockResolvedValue({ data: { fileName: 'spec.pdf' } });
    const client = await setup(fakeClient({ files: { getFile } }));

    const result = await client.callTool({ name: 'view_model_3d', arguments: { projectId: 'p1', fileAreaId: 'fa1', fileId: 'f1' } });

    expect(getFile).toHaveBeenCalledWith('p1', 'fa1', 'f1');
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ available: false, message: expect.stringContaining('not an .ifc file') });
  });

  it('reports not-found when the client returns a plain string message', async () => {
    const client = await setup(fakeClient({ files: { getFile: jest.fn().mockResolvedValue('File not found') } }));

    const result = await client.callTool({ name: 'view_model_3d', arguments: { projectId: 'p1', fileAreaId: 'fa1', fileId: 'missing' } });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ available: false, message: 'File not found: missing' });
  });
});
