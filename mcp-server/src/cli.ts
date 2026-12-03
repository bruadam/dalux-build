#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createClient } from 'dalux-build-api';
import { buildServer } from './server';
import { buildHttpApp } from './http';
import { parseToolsets, type Toolset } from './toolsets';
import {
  INDEX_JOB_KINDS,
  runIndexJob,
  setJobLauncher,
  spawnCliLauncher,
  type IndexJob,
  type IndexJobKind,
} from './rag/backgroundJobs';

interface CliOptions {
  transport: 'stdio' | 'http';
  port: number;
  host: string;
  token?: string;
  publicUrl?: string;
  toolsets: Toolset[];
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    transport: 'stdio',
    port: process.env.PORT ? Number(process.env.PORT) : 8080,
    host: process.env.HOST ?? '127.0.0.1',
    publicUrl: process.env.PUBLIC_URL,
    toolsets: parseToolsets(process.env.DALUX_MCP_TOOLSETS),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--transport') {
      const value = argv[++i];
      if (value !== 'stdio' && value !== 'http') {
        throw new Error(`--transport must be "stdio" or "http", got "${value}"`);
      }
      options.transport = value;
    } else if (arg === '--port') {
      options.port = Number(argv[++i]);
    } else if (arg === '--host') {
      options.host = argv[++i];
    } else if (arg === '--token') {
      options.token = argv[++i];
    } else if (arg === '--public-url') {
      options.publicUrl = argv[++i];
    } else if (arg === '--toolsets') {
      options.toolsets = parseToolsets(argv[++i]);
    }
  }
  return options;
}

const INDEX_USAGE =
  'Usage: dalux-mcp index <files|tasks|records> --project <projectId> [--file-area <fileAreaId>] ' +
  '[--max-file-size-mb <n>] [--refresh]';

function parseIndexArgs(argv: string[]): IndexJob {
  const kind = argv[0] as IndexJobKind;
  if (!INDEX_JOB_KINDS.includes(kind)) throw new Error(INDEX_USAGE);
  const job: IndexJob = { kind, projectId: '' };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--project') job.projectId = argv[++i];
    else if (arg === '--file-area') job.fileAreaId = argv[++i];
    else if (arg === '--max-file-size-mb') job.maxFileSizeMb = Number(argv[++i]);
    else if (arg === '--refresh') job.refresh = true;
    else throw new Error(`Unknown option "${arg}". ${INDEX_USAGE}`);
  }
  if (!job.projectId || (kind === 'files' && !job.fileAreaId)) throw new Error(INDEX_USAGE);
  return job;
}

/**
 * `dalux-mcp index ...`: build one index to completion in this process. The
 * build tools spawn exactly this as their background worker; a person can run
 * it from a terminal too. Progress goes to stdout and to the index's status
 * file, which the build tools report.
 */
async function runIndexCommand(argv: string[]): Promise<void> {
  const job = parseIndexArgs(argv);
  const log = (line: string) => console.log(`[${new Date().toISOString()}] ${line}`);
  log(`indexing ${job.kind} of project ${job.projectId}${job.fileAreaId ? ` / file area ${job.fileAreaId}` : ''}`);
  const status = await runIndexJob(createClient(), job, log);
  log(`${status.state}: ${status.itemsInIndex} item(s) in the index after ${status.passes} pass(es)`);
  process.exitCode = status.state === 'done' ? 0 : 1;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'index') {
    await runIndexCommand(argv.slice(1));
    return;
  }
  const options = parseArgs(argv);

  if (options.transport === 'stdio') {
    const client = createClient();
    // Dalux credentials are in this process's environment, so a detached
    // worker spawned from it can use them too.
    setJobLauncher(spawnCliLauncher);
    await serveStdio(() => buildServer(client, { toolsets: options.toolsets }));
    console.error('dalux-mcp running on stdio');
    return;
  }

  // HTTP transport takes Dalux credentials per-request (X-Dalux-Base-Url /
  // X-Dalux-Api-Key headers from the connecting client's own MCP config),
  // not from server-side env vars — see http.ts.
  const token = options.token ?? process.env.DALUX_MCP_TOKEN;
  const localhostOnly = LOOPBACK_HOSTS.has(options.host);
  const { start } = buildHttpApp({ token, localhostOnly, publicUrl: options.publicUrl, toolsets: options.toolsets });
  await start(options.port, options.host);
  console.error(`dalux-mcp running on http://${options.host}:${options.port}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
