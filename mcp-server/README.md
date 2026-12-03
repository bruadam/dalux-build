# dalux-build-mcp

An [MCP](https://modelcontextprotocol.io) server exposing read-only [Dalux Build](https://www.dalux.com/) API access — files, folders, tasks, projects, forms, users, companies, test/inspection plans, work packages, version sets — plus file download, in-document search (PDF/Word/Excel), cross-document search over a file area, and IFC/BIM analysis, comparison and local editing, as tools for an LLM (Claude Code, Claude Desktop, Cursor, or your own agent).

Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and the [`dalux-build-api`](../javascript) client.

## Why read-only

Every structured-data tool wraps `list*`/`get*` Dalux Build API methods only — nothing that creates, updates, or deletes project data. `download_file`, `search_file_content`, `render_pdf_page` and the `*_file_area_index` tools write to (and delete from) a local cache directory, but that's a local, disposable side effect, not a mutation of anything in Dalux.

The one deliberate exception is `report_feedback`, which files a bug/enhancement report as a GitHub issue on this server's own repo — not Dalux. It's confirmation-gated (a call without `confirmed: true` only returns a preview, never posts) and refuses to post anything that looks like it carries Dalux project data or personal data — see [Feedback reporting](#feedback-reporting) below.

The `ifc_edit_*` tools do edit *model content* — property sets, properties, and the Name/Description/ObjectType/Tag attributes — but not in Dalux. An edit session parses a **private in-process copy** of the downloaded file (never the resident model the read tools share), queues changes in memory, and `ifc_edit_save` writes a **new local `.ifc`** returned as a download link. The client's `FileUploadApi` is deliberately not reachable from the tool layer: putting a revision back into a project stays a manual step the user takes in Dalux. See [IFC editing](#ifc-editing-ifc_edit_) below.

## Install

From the repo root (this is an npm workspace package). Build the `javascript/` client first, because the server imports its `dist/`:

```sh
npm install
npm run build --workspace=javascript
npm run build --workspace=mcp-server
```

For a step-by-step local setup (Claude Code, Claude Desktop, Cursor, VS Code), including a copy-paste prompt that lets a coding agent do the install, see [INSTALL.md](INSTALL.md).

## Configuration

Reads the same environment variables as the rest of the Dalux Build clients:

| Variable | Required | Description |
| --- | --- | --- |
| `DALUX_BASE_URL` | yes | Your Dalux Build API base URL |
| `DALUX_API_KEY` | yes | Your company's X-API-KEY |
| `MISTRAL_API_KEY` | no | Mistral key for semantic (embedding-based) ranking in document and task search and for model-based fact extraction and judging in `check_document_consistency`. Used only together with `DALUX_MCP_ALLOW_EXTERNAL_MODEL_IO=true`; otherwise ranking is BM25 |
| `DALUX_MCP_ALLOW_EXTERNAL_MODEL_IO` | no | Set to `true` to allow sending document and task text to Mistral: embeddings for `search_file_content`, `search_tasks`, the file-area, task and docs indexes, and `check_document_consistency`. Off by default: search ranks with BM25 and the consistency check runs deterministic patterns only; when `MISTRAL_API_KEY` is set without it, results carry a warning naming this variable |
| `DALUX_MCP_ANALYSIS_MODEL` | no | Mistral chat model used by `check_document_consistency` (default `mistral-large-latest`, the same default as the Python client) |
| `DALUX_MCP_CACHE_DIR` | no | Where downloads, consistency reports and other disposable files are cached (default `$TMPDIR/dalux-mcp`). Set it when the temp directory is small or wiped between restarts. Also used by the docs index if `DALUX_MCP_DOCS_DIR` is unset, and by the local vector store (as `<dir>/store`) if `DALUX_MCP_STORE_DIR` is unset |
| `DALUX_MCP_STORE_DIR` | no | Where the persistent local vector store keeps the file-area, task and record indexes (default `~/.dalux-mcp/store`) — see [Local vector store](#local-vector-store) |
| `DALUX_MCP_DOCS_DIR` | no | Where the (persistent) docs-repo index is stored (default `~/.dalux-mcp/docs-index`) — separate from `DALUX_MCP_CACHE_DIR` because, unlike the other two indexes, this one is meant to survive restarts |
| `DOCS_GITHUB_TOKEN` (or `GITHUB_TOKEN`) | only for a private docs repo | Token `npm run docs:build` sends to the GitHub API — required to read a private repo, optional (but raises the rate limit) for a public one. Needs read access to the repo's contents; no other scope |
| `DOCS_GITHUB_USE_GH_CLI` | no | Set to `1` to have `npm run docs:build` fetch the docs repo via the local `gh` CLI's own login instead of a token — a dev-machine-only alternative to `DOCS_GITHUB_TOKEN`; ignored once a token is set |
| `DOCS_GITHUB_OWNER`, `DOCS_GITHUB_REPO`, `DOCS_GITHUB_REF`, `DOCS_GITHUB_PATH` | no | Which repo/branch/folder `docs:build`/`search_docs` index — this deployment's one pinned docs corpus. `ref` defaults to `main`, `path` to `docs` if unset — see [Docs-repo search](#docs-repo-search-laws-guidelines-standards-procedures) below |
| `DALUX_MCP_TOOLSETS` | no | Comma-separated toolsets to expose (same as `--toolsets`); see [Toolsets](#toolsets). Default `core,files,tasks,forms,quality,scheduling,search` |
| `DALUX_MCP_TOKEN` | HTTP transport only | Shared-secret bearer token clients must send as `Authorization: Bearer <token>` |
| `PORT` | HTTP transport only | Port to listen on (default `8080`) |
| `HOST` | HTTP transport only | Address to bind (default `127.0.0.1`; use `0.0.0.0` for Docker/remote — see below) |
| `PUBLIC_URL` | HTTP transport only, optional | Externally-reachable `https://` base URL of this deployment. Set it to enable OAuth for Claude.ai/ChatGPT custom connectors — see below |
| `DALUX_MCP_LOG_DISCOVERY` | HTTP transport only, optional | Set to `1` to log each client's `initialize` (client name/version, negotiated protocol version) and `tools/list` (tool count, `nextCursor`, payload size) to stderr. For diagnosing a host that shows fewer tools than the server registers — it distinguishes "served a short list" from "shortened a full list client-side". Logs no credentials |
| `DALUX_MCP_MAX_INLINE_BYTES` | no | Server-wide default for how many bytes of an image `download_file`/`download_task_attachment` will stream back inline (default 10 MB, hard ceiling 500 MB) — see [Document search](#document-search) |
| `DALUX_MCP_MAX_INLINE_CHARS` | no | Server-wide default for how many characters of extracted text those same tools will stream back inline for PDF/Word/Excel/Markdown/HTML (default 40,000, hard ceiling 2,000,000) |
| `DALUX_MCP_FEEDBACK_REPO` | no | `owner/repo` that `report_feedback` files issues against (default `bruadam/dalux-build`) — set this on a fork |
| `DALUX_MCP_FEEDBACK_GITHUB_TOKEN` (or `GITHUB_TOKEN`) | only to enable `report_feedback` | Token with Issues: write (or `public_repo`) access that `report_feedback` uses to create the issue. Without this (or the gh CLI flag below), `report_feedback` still previews reports but refuses to post them |
| `DALUX_MCP_FEEDBACK_USE_GH_CLI` | no | Set to `1` to have `report_feedback` post via the local `gh` CLI's own login instead of a token — a dev-machine-only alternative; ignored once a token is set |

A `.env` file in the working directory is picked up automatically (via the underlying `dalux-build-api` client).

## Running

**stdio** (default — for Claude Code, Claude Desktop, Cursor, or as a subprocess spawned by another agent):

```sh
node dist/cli.js
node dist/cli.js --toolsets default,ifc   # see Toolsets
# or during development:
npm run dev
```

Example Claude Desktop config entry — **replace `args` with the real absolute path to your checkout's `mcp-server/dist/cli.js`** (e.g. `/Users/you/dalux-build/mcp-server/dist/cli.js`); the literal path below is a placeholder and will fail to connect if pasted as-is:

```json
{
  "mcpServers": {
    "dalux-build": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server/dist/cli.js"],
      "env": {
        "DALUX_BASE_URL": "https://<company>.dalux.com/api",
        "DALUX_API_KEY": "..."
      }
    }
  }
}
```

The `env` block is only needed if the host process doesn't run with this repo's root as its working directory (Claude Code does, so `.env` there is picked up automatically and `env` can usually be omitted — see above). If tools fail to connect, first check the registered command's path actually exists on disk (`claude mcp list`, or the equivalent in your MCP host) rather than a copy-pasted placeholder.

**streamable-HTTP** (for remote/cloud use):

```sh
node dist/cli.js --transport http --port 8080
```

Unlike stdio mode, HTTP mode does **not** read `DALUX_BASE_URL`/`DALUX_API_KEY` from the server's own environment. Instead every request must carry them as headers:

| Header | Description |
| --- | --- |
| `X-Dalux-Base-Url` | Your Dalux Build API base URL. Must be `https://` and resolve to `*.dalux.com`. |
| `X-Dalux-Api-Key` | Your company's X-API-KEY. |

That means the VM/container running this server never stores your Dalux credentials — they live only in the connecting client's own MCP config. Example remote-server entry (Claude Desktop, Claude Code, or any MCP host that supports custom headers on an HTTP server):

```json
{
  "mcpServers": {
    "dalux-build": {
      "type": "http",
      "url": "https://<your-vm-host>:8080/mcp",
      "headers": {
        "X-Dalux-Base-Url": "https://<company>.dalux.com/api",
        "X-Dalux-Api-Key": "..."
      }
    }
  }
}
```

The server builds (and caches) a Dalux API client per distinct credential pair it sees, so multiple clients/companies can share one deployment without cross-talk.

By default the server also only accepts requests whose Host/Origin claim `localhost` (protects a locally-run dev server from browser-based DNS-rebinding). Pass `--host 0.0.0.0` (or set `HOST=0.0.0.0`) for a real remote deployment — this switches off the localhost-only check, which is what the Docker image below does.

Optionally set `--token`/`DALUX_MCP_TOKEN` for an extra shared-secret gate (`Authorization: Bearer <token>`) in front of the credential headers above — useful if you want to keep the port from responding to arbitrary internet traffic even before it gets to checking Dalux credentials. It's not required for correctness: an attacker without valid Dalux credentials can't do anything useful through this server regardless.

### OAuth (Claude.ai / ChatGPT custom connectors, Linear Agent)

Claude.ai's "custom connector", ChatGPT's "Developer Mode" custom-app flow, and Linear's [custom MCP server](https://linear.app/docs/connect-mcp-servers) connection are all OAuth-only — they have no way to configure the `X-Dalux-*` headers above, only an authorization URL. Dalux Build itself has no OAuth of its own (just the static API key), so when `PUBLIC_URL`/`--public-url` is set, this server mounts a minimal OAuth 2.1 authorization server whose "login" step is a one-time browser form where you paste your existing Dalux Base URL and API key, in exchange for a per-user bearer token:

```sh
PUBLIC_URL=https://dalux-mcp.example.com node dist/cli.js --transport http --host 0.0.0.0
```

`PUBLIC_URL` must be `https://` — it's used to construct the OAuth issuer, authorization, token, and registration endpoint URLs, and can't be safely inferred from request headers behind a reverse proxy. Point the connector at `https://dalux-mcp.example.com/mcp` in Claude.ai (Customize > Connectors > Add custom connector), ChatGPT (Settings/Workspace settings > Apps > Create), or Linear (workspace Settings > Features > Agents/MCP, or an agent's personalization settings > Connect servers > + Custom URL, choosing "OAuth" > "Automatic"); the client self-registers (RFC 7591), redirects you to `/authorize` to paste your Dalux credentials, and from then on sends the issued token as `Authorization: Bearer <token>` — no different from the static-header flow under the hood, just filled in by the client instead of hand-edited into its MCP config. `/register` and `/token` send CORS headers and answer `OPTIONS` preflight requests, since Linear's "Automatic" flow runs registration and token exchange as `fetch` calls from the `linear.app` tab itself rather than from a backend — without CORS the browser blocks those requests before the flow ever reaches `/authorize`, and the "Connect" button silently does nothing.

This is fully additive: deployments that never set `PUBLIC_URL` behave exactly as before (static-header-only), and even with it set, clients that still send `X-Dalux-Base-Url`/`X-Dalux-Api-Key` headers directly keep working unchanged. Issued access tokens are opaque, server-side-only (never a JWT encoding the API key), and — like the per-credential client cache above — held in memory only: they don't survive a restart, and there's no revoke endpoint yet, so revoking one today means restarting the server.

## Tools

**Usage guide**: `get_skill` — this server's own bundled documentation, callable with no arguments; see below

**Files & folders**: `list_file_areas`, `get_file_area`, `list_folders`, `search_folders_by_name`, `get_folder`, `get_folder_by_path`, `get_folder_tree`, `list_files_in_folder`, `list_files`, `search_files_by_name`, `get_file`, `download_file`, `search_file_content`, `render_pdf_page`

**Cross-document search**: `build_file_area_index`, `search_file_area`, `list_file_area_indexes`, `drop_file_area_index`

**Cross-document consistency**: `check_document_consistency`, `list_inconsistencies`, `export_inconsistency_report`, `list_consistency_reports`, `drop_consistency_report`

**Tasks**: `list_project_tasks`, `search_tasks`, `get_task`, `list_task_changes`, `list_task_attachments`

**Cross-task search**: `build_task_index`, `search_task_index`, `list_task_indexes`, `drop_task_index`

**Test plan / inspection plan / form search**: `build_record_index`, `search_record_index`

**Docs-repo search** (laws, guidelines, standards, procedures — see below): `search_docs`, `list_docs_indexes` (index built server-side via `npm run docs:build`, not a tool)

**Projects**: `list_projects`, `get_project`, `find_project_by_name`, `search_projects_by_name`

**Forms**: `list_forms`, `get_form`

**Directory**: `list_project_users`, `get_user`, `list_project_companies`

**Quality**: `list_test_plans`, `list_test_plan_registrations`, `list_inspection_plans`

**Scheduling**: `list_work_packages`, `list_version_sets`

**IFC / BIM analysis**: `ifc_model_info`, `ifc_discover_properties`, `ifc_property_values`, `ifc_query_elements`, `ifc_schedule`, `ifc_diff`, `ifc_clash_rules_list`, `ifc_clash_rules_save`, `ifc_clash_rules_delete`, `ifc_clash_start`, `ifc_clash_result`, `ifc_volumes_start`, `ifc_volumes_result`

**IFC editing** (local only — see [IFC editing](#ifc-editing-ifc_edit_) below): `ifc_edit_start`, `ifc_edit_apply`, `ifc_edit_review`, `ifc_edit_save`

**3D viewer**: `view_model_3d` (renders an interactive MCP App in supporting hosts — see below)

**Feedback**: `report_feedback` (files a bug/enhancement report on this server's own GitHub repo — see [Feedback reporting](#feedback-reporting) below)

List tools follow Dalux pagination to completion, then return one page: `limit` (default 50, max 200) and `offset` select it, and the result reports `totalCount`, `returnedCount`, `truncated` and, when more remain, `nextOffset` (pass it as the next `offset`). `list_files`, `list_files_in_folder`, `search_files_by_name` and `list_project_tasks` return lean items by default (files: `fileId`, `fileName`, `folderId`, `lastModified`, `version`, `fileSize`; tasks: `taskId`, `number`, `subject`, `type`, `usage`, `workflow`, `created`). Pass `fields` to add more, or `["*"]` for every field; `get_file`/`get_task` return the full item. `get_folder_tree` returns `{ id, name, children }` nodes to `maxDepth` levels (default 3). A folder cut off at the limit reports `childCount`; call again with its id as `folderId` to go deeper.

`search_projects_by_name`, `search_files_by_name` and `search_folders_by_name` complement the exact-match `find_project_by_name` / exact-`folderId` lookups: they match a substring anywhere in the name, case-insensitively, and can return several matches rather than assuming there is exactly one — useful when only part of the name (or its casing) is known.

### Toolsets

Tools are grouped into toolsets (`src/toolsets.ts`), so a host lists only what a deployment needs. Every tool in `tools/list` costs model context in every conversation: about 5,000 tokens for the default set, about 9,500 for all toolsets.

| toolset | tools | default |
| --- | --- | --- |
| `core` | projects, users, companies, `get_skill`, `report_feedback` | always on |
| `files` | file areas, folders, files, `download_file`, `search_file_content`, `render_pdf_page` | yes |
| `tasks` | task list/search/detail, changes, attachments, `view_tasks_timeline` | yes |
| `forms`, `quality`, `scheduling` | forms; test and inspection plans; work packages, version sets | yes |
| `search` | file-area, task and record indexes (persistent local store) | yes |
| `consistency` | `check_document_consistency` and its report tools | no |
| `docs` | `search_docs`, `list_docs_indexes` | no |
| `ifc` | `ifc_*` tools and `view_model_3d` | no |
| `legacy` | `search_pdf_content` (old name of `search_file_content`) | no |

Select them with `--toolsets` / `DALUX_MCP_TOOLSETS`, or per connection with a `?toolsets=` query parameter on the HTTP endpoint URL (e.g. `https://host/mcp?toolsets=default,ifc`), which overrides the server setting. Values are comma-separated toolset names, `default` and `all`; an unknown name is an error. The `get_skill` overview lists the toolsets that are not enabled and how to enable them.

### Usage guide (`get_skill`)

The server bundles its own usage documentation and serves it over MCP, so any connecting client gets it — not just a Claude Code checkout of this repo with `.claude/skills/` on disk. `buildServer()` sets the server's `instructions` (delivered at `initialize`, before the model decides what to call first) to name `get_skill` explicitly as the recommended first call.

`get_skill(topic?)` (`src/tools/skills.ts`) returns markdown as one text block (no `structuredContent` copy). Tool descriptions stay short; the usage detail lives here. Called with no arguments it returns the `overview` topic, which lists the others and the toolsets:

| topic | covers |
| --- | --- |
| `overview` | topics, general principles (IDs, paging, lean items, errors), toolsets |
| `files` | projects, file areas, folders, files, `download_file` caps, users and companies |
| `documents` | `search_file_content`, `render_pdf_page` |
| `tasks` | `list_project_tasks` paging and `conditions` (Dalux OData accepts only `typeId eq`; the server translates the rest), `search_tasks`, history, attachments |
| `search` | file-area, task, record and reference-docs indexes |
| `consistency` | `check_document_consistency` workflow, findings, verdicts |
| `models_and_quality` | IFC analysis, clash, volumes, `ifc_diff`, the 3D viewer, forms, quality, scheduling |
| `ifc_editing` | the `ifc_edit_*` session, AI marking, operations, saving |

Each built-in topic is under 1,000 tokens. The same docs are also published as `dalux-build://skill/<topic>` resources (`text/markdown`), for hosts that surface MCP resources directly (Claude Code's resource tools, Claude Desktop's resource picker) rather than relying on the model to call a tool. Both paths read from the same content in `src/tools/skills.ts` — there is only one copy to keep in sync.

### Document search

`download_file` downloads a file into a local cache directory (`$TMPDIR/dalux-mcp/files/<fileId>/`) and gets its content to the chat three ways, not just a local path:

- **`downloadUrl`** — always present: a single-use, ~15-minute link (`downloadLinks.ts`) the user can click to fetch the file directly. On the HTTP transport with `PUBLIC_URL` set it is `https://<PUBLIC_URL>/download/<token>/<name>`, served by the main app and authenticated only by the random token in the URL (minted from inside an authenticated MCP call, so only someone logged in through the connector can get one). Otherwise (stdio) it is loopback-only (`http://127.0.0.1:<port>/...`) and only works from the same machine this server runs on.
- **`image`** — for an actual image (PNG/JPEG/GIF/WEBP/BMP — not `.tiff`/`.svg`/CAD formats, which aren't things a vision model can decode), the bytes come back as a real MCP `image` content block, the same mechanism `render_pdf_page` already uses. Capped by `maxInlineBytes` (default 10 MB, hard ceiling 500 MB/524288000 bytes, `DALUX_MCP_MAX_INLINE_BYTES` for the server-wide default) — past that, no `image` field, `downloadUrl` still works.
- **`text`** — for PDF/Word (`.docx`/`.docm`)/Excel (`.xlsx`/`.xlsm`)/Markdown/HTML, the same extraction pipeline `search_file_content` uses runs automatically and its text comes back inline, since raw document bytes aren't something a model can read the way it can an image. Capped by `maxInlineChars` (default 40,000 characters, hard ceiling 2,000,000, `DALUX_MCP_MAX_INLINE_CHARS` for the server-wide default). Truncated text comes with `truncated: true` and a `note` that says how to get more.

An MCP embedded-resource (`type: 'resource'`) content block would in principle be the spec-correct way to send arbitrary bytes back for any format, but at least one real MCP host this server runs under has no support for rendering it and hard-errors on any tool result that includes one — so this server never emits one; the local cache write plus `downloadUrl`/`image`/`text` above is what actually reaches the chat instead. The local cache write always happens regardless, since `search_file_content`/`render_pdf_page`/the index builders read from it. `download_task_attachment` behaves the same way.

`search_file_content` searches **one** document. It downloads (or reuses the cache), extracts the text, chunks it, and ranks the chunks against a natural-language query. Every match carries a location you can cite:

| Format | Extensions | Location reported | Notes |
| --- | --- | --- | --- |
| PDF | `.pdf` | `p. 12` | Includes drawings — their text layer holds the title block, room names, areas and annotations |
| Word | `.docx`, `.docm` | `§ 4 Payment › 4.2 Retention` | Paragraphs and table rows; headings tracked (including localised style names such as Danish `Overskrift1`); tracked deletions excluded |
| Excel | `.xlsx`, `.xlsm` | `Budget!rows 40–58` | Rows are rendered as `Description=Concrete C30/37 \| Qty=120`, and each chunk repeats the sheet name and header row so a passage is quantifiable on its own |
| Markdown | `.md`, `.markdown` | `§ 4 Payment › 4.2 Retention` | ATX headings (`#`..`######`) tracked the same way as Word; fenced code blocks kept as plain text, not treated as headings |
| HTML | `.html`, `.htm` | `§ 4 Payment › 4.2 Retention` | `h1`–`h6` tracked as headings; `<script>`/`<style>`/`<head>` content dropped; tags stripped, common entities decoded |

`search_pdf_content` still exists as a deprecated alias for the same handler, so prompts and clients that learned the old name keep working.

Anything else (`.dwg`, `.rvt`, `.ifc`, images, legacy `.doc`/`.xls`) reports which formats *are* readable instead of failing the call. A scanned or fully rasterised PDF has no text layer at all; rather than returning an empty result that reads like "no match", the tool reports `pagesWithoutText` and says so in `note`. There is no OCR.

### `render_pdf_page` (drawing rasterization)

`search_file_content` only sees a PDF's text layer — title blocks, room names, revision tables. It can't see the drawing itself: wall linework, dimension lines, hatching, symbols, anything that's geometry rather than text. `render_pdf_page(projectId, fileAreaId, fileId, page?, scale?)` downloads the file, rasterizes one page (default page 1, default scale 2 ≈ 144 dpi) with [pdfjs-dist](https://mozilla.github.io/pdf.js/) and [`@napi-rs/canvas`](https://github.com/Brooooooklyn/canvas), and returns it as an inline image the model can actually look at — reading it is then whatever a multimodal model is good at (symbols, callouts, rough spatial checks), not something this server computes. `scale` is clamped to `[0.5, 4]` and reduced further so the longest edge never exceeds 2048px, so an A0 sheet at scale 4 doesn't turn into a multi-hundred-megapixel image. It only rasterizes PDFs; pointed at anything else, it reports that and where the file was downloaded, same as `search_file_content`.

### Local vector store

The file-area, task and record indexes below share one persistent local store, `~/.dalux-mcp/store` by default (`DALUX_MCP_STORE_DIR` to move it; `<DALUX_MCP_CACHE_DIR>/store` when only that is set). There is **one index per file area**, **one task index per project** and **one record index per project**. Each index is built in full once: every document, task or record is extracted and embedded a single time. After that, calling the build tool again is a **sync**: the server lists what Dalux has now and processes only items that are new or changed since they were indexed (by file revision or content hash), and drops items Dalux no longer returns. Unchanged items are never downloaded or embedded again.

- **Filters narrow searches, not indexes.** A folder, extension, drawing, task-type, OData filter, task condition or record kind narrows what a search reads (and, for a file area, what one build call processes), but it never creates a second index. A document reached through a folder build is reused by a whole-area build and the other way round.
- **Kept until dropped.** Nothing in the store expires; `drop_file_area_index` / `drop_task_index` delete one index. Downloaded originals are not kept: a file-area build downloads into the disposable cache (`DALUX_MCP_CACHE_DIR`) and deletes each original once its text is extracted.
- **Shared between processes.** Claude Code and Claude Desktop each start their own stdio server against the same store. Manifests are replaced atomically, and a build holds a lock file on its index; a second build of the same index fails fast with "Another process is already updating…" instead of interleaving writes. A lock left by a process that died is taken over.
- **Embeddings** are Mistral vectors when `MISTRAL_API_KEY` and `DALUX_MCP_ALLOW_EXTERNAL_MODEL_IO=true` are both set, stored as raw `Float32` next to each item's chunks; otherwise the store holds text only and search ranks with BM25. Turning embeddings on later re-embeds the existing index on the next syncs (spread over several calls for a large file area) without re-downloading anything that has not changed.

### Cross-document search (file-area index)

`search_file_content` answers "what does *this document* say about X". For "which documents say anything about X", build the file area's index once, then search it:

```
build_file_area_index(projectId, fileAreaId, folderId? | folderPath?, extensions?)
    ->  { indexId, filesInScope, filesInIndex, filesIndexedThisPass, filesReused, totalChunks, complete, skipped, ... }
search_file_area(projectId + fileAreaId | indexId, query, folderId? | folderPath?, extensions?, includeDrawings?, topK?)
    ->  [{ fileName, location, text, score }, ...]
list_file_area_indexes()       ->  what is in the store, with size and freshness
drop_file_area_index(indexId)  ->  delete one (nothing in Dalux is touched)
```

Retrieval is deliberately all that these tools do — they return cited passages, and the calling agent does the reasoning, which is what makes this usable from any MCP host without a second model API key.

Details worth knowing before pointing it at a large file area:

- **One index per file area**: `indexId` depends only on (project, file area). Folder, extension and drawing arguments to `build_file_area_index` limit which files that call processes; the same arguments to `search_file_area` limit which documents it reads. A folder-narrowed build never drops documents outside the folder.
- **Incremental**: a file is re-downloaded only when its `contentHash`/revision changed; files that left the file area have their chunks dropped; a file moved or renamed keeps its chunks and only its folder/name are updated; files that fail to extract are recorded once and not retried until their revision changes. `refresh: true` re-processes everything, carried over as many calls as it takes.
- **Budgeted**: each call indexes at most `maxFiles` (250) files and stops after `timeBudgetSeconds` (120), so a large file area never blows the host's tool timeout. If the result says `complete: false`, call it again with the same arguments to continue where it left off.
- **Background first build**: a file area with thousands of documents takes hours to embed the first time. Doing that in repeated tool calls keeps a chat busy, and each pass blocks the server's other tools while it runs. Instead, call `build_file_area_index(projectId, fileAreaId, background: true)` once. This starts a separate process on your computer (`dalux-mcp index files …`) that indexes the whole file area to completion. Later calls to the build tool return that process's progress instead of building: `background.state` (`running` / `done` / `failed` / `interrupted`), `itemsInIndex`, `pending`, the last pass report and the log file. Search works throughout on whatever is already indexed. If the process is stopped, for example by a reboot, the next call reports `interrupted`. Calling with `background: true` again resumes from where it stopped. `build_task_index` and `build_record_index` accept `background: true` as well. Background builds are only available on a local stdio server, because the worker process reuses that server's Dalux credentials.
- **From a terminal**: the same worker can be run by hand. It needs `DALUX_API_KEY` and `DALUX_BASE_URL` in the environment, plus the Mistral variables for embeddings:

  ```bash
  dalux-mcp index files   --project <projectId> --file-area <fileAreaId> [--max-file-size-mb 100] [--refresh]
  dalux-mcp index tasks   --project <projectId>
  dalux-mcp index records --project <projectId>
  # from a checkout: node mcp-server/dist/cli.js index files --project … --file-area …
  ```

  It writes the same status file, so a chat that asks the build tool for this index sees the progress.
- **Ranking**: cosine similarity over embeddings when Mistral is enabled, BM25 otherwise. BM25 scores are absolute (`raw / (raw + 3)`), not normalised to the best hit, so the top result of a query nothing matches looks weak instead of scoring a misleading 1.0.
- **Cost**: with a key, indexing embeds every chunk once (`mistral-embed`); a 250-document folder is a few million tokens of embeddings. Without one, indexing makes no API calls at all.

This is the TypeScript counterpart of the corpus-wide RAG agent in the Python package (`python/dalux_build/ai/`), which uses Chroma and LangChain and hosts its own LLM loop. Chunk size and overlap match (1000/150) so passages read the same through either path.

### Cross-document consistency

`check_document_consistency` finds statements in different documents of a file area or folder that contradict each other: a door schedule (xlsx) says D-101 is EI60 while the specification (docx) says EI30, the tender letter's handover date differs from the time schedule (`uge 12 2027`), a BoQ quantity differs from the description, or two documents cite different editions of the same DS/EN standard or different revisions of a drawing. It reads `.pdf`, `.docx`/`.docm`, `.xlsx`/`.xlsm` and `.csv` (delimiter sniffed, so `;`-separated Danish exports with `1.234,5` numbers work). Nothing in Dalux is modified.

```
check_document_consistency(projectId, fileAreaId, folderPath?, fileIds?, extensions?, focus?, maxFiles?, timeBudgetSeconds?, useModel?)
    ->  { reportId, complete, filesInScope, filesAnalyzed, skipped, findingsCount, bySeverity, topFindings, warnings }
list_inconsistencies(reportId, severity?, type?, fileId?, offset?, limit?)  ->  { total, findings }
export_inconsistency_report(reportId, format: 'xlsx' | 'docx' | 'md' | 'annotated-pdf')
    ->  { reportId, format, fileName, filePath, downloadUrl, findingsCount, annotatedFiles?, unmatchedQuotes? }
list_consistency_reports() / drop_consistency_report(reportId)
```

- **Deterministic first**: facts (element/door/room IDs, fire classes, concrete and exposure classes, U-values, sound requirements, dimensions, BoQ rows, milestone dates incl. Danish formats and week numbers, amounts in kr./DKK, standard editions, drawing revisions) are extracted with patterns, normalised, and compared per subject and attribute across *different* files. Equal values written differently (`EI 60`/`EI60`, `1.200 mm`/`1,2 m`, `01-03-2027`/`1. marts 2027`) do not conflict.
- **With `MISTRAL_API_KEY` and `DALUX_MCP_ALLOW_EXTERNAL_MODEL_IO=true`** (and `useModel` not false), Mistral (`DALUX_MCP_ANALYSIS_MODEL`) also extracts facts the patterns miss, then judges every finding: false alarms are dropped, the rest become `verdict: "confirmed"` with an explanation and a precedence note based on the `danish-construction-contracts` skill. The opt-in variable is required because document text leaves the server; if it is missing, the check runs the patterns only and a warning names the variable. Model extraction respects `timeBudgetSeconds` inside a file too: a large file (e.g. a long bill of quantities) is read in batches, the progress is saved, and the next call continues it. Without the model, findings stay `verdict: "candidate"` for the calling agent to review with the `document-consistency-review` skill. When the model ran, `modelUsage` reports the Mistral calls and prompt/completion tokens of that call.
- **Resumable and incremental**: same arguments give the same `reportId`; while `complete` is false, call again. Facts are cached per file revision, so later calls only re-read changed files. Reports untouched for a week are deleted.
- **Export**: xlsx (one row per statement, grouped by finding), docx (summary and table) or md, written locally and returned as a download link — never uploaded to Dalux.
- **Annotated PDFs**: `annotated-pdf` returns a zip with an annotated copy of every PDF that has findings (`<name>.annotated.pdf`) plus the xlsx register. Each quote gets a highlight annotation (red/orange/yellow for high/medium/low) with a comment and popup in the document's language (Danish or English), naming the conflicting value and its location in the other document; `/NM` is the finding id. The PDFs are downloaded again from Dalux and annotated as an incremental update ([`@cantoo/pdf-lib`](https://github.com/cantoo-scribe/pdf-lib), MIT), so the original bytes are kept. Quotes that cannot be found on their page or its neighbours get a note at the top of the page and are counted in `unmatchedQuotes`; encrypted PDFs are skipped. Both are listed on the register's Annotations sheet.

### Task search

`list_project_tasks` filters on exact field values (`typeId`, `conditions`, or simple OData that the server translates — see `get_skill({ topic: "tasks" })`) — precise, but it can only match the literal field it's pointed at. Two tools answer "which tasks are about X" without that:

`search_tasks(projectId, query, typeId?, filter?, includeChanges?, topK?)` is the ad-hoc, no-setup option: it fetches the project's tasks (optionally narrowed with `typeId`/`filter` first), renders each one's subject, type, status, custom fields and (if `includeChanges: true`) change-history text, ranks them against `query` (embeddings if Mistral is enabled, BM25 otherwise — see `src/mistral.ts`), and returns the best-matching tasks (default `topK` 10) as `{ taskId, number, subject, type, status, score, snippet }`. Call `get_task` for the full task. Good for a one-off question; it re-fetches and re-renders every task on every call.

For repeated searches over the same project, use the project's task index instead — the task-side counterpart of `build_file_area_index`/`search_file_area`, combining each task with its change history and attachment text into one searchable document per task (see [Local vector store](#local-vector-store)):

```
build_task_index(projectId)   ->  { indexId, taskCount, tasksIndexed, tasksReused, tasksRemoved, totalChunks, ... }
search_task_index(projectId | indexId, query, typeId?, filter?, conditions?, topK?)
                              ->  [{ taskId, subject, location, text, score }, ...]
list_task_indexes()           ->  what is in the store, with size and freshness
drop_task_index(indexId)      ->  delete one (nothing in Dalux is touched)
```

The build always indexes every task of the project. `typeId`, `filter` and `conditions` on `search_task_index` work as in `list_project_tasks`: the server asks Dalux which tasks match (metadata only) and searches just those. Unlike the file-area index there is nothing to download except attachments, so a build always completes in one call (no `complete`/budget fields to poll). It's still incremental: each task's own fields plus its change history are hashed into a `revisionKey`, so re-running the build after a handful of edits only re-renders and re-embeds the tasks that actually changed — everything else is reused from disk. A `location` in a match like `entries 3-5` refers to the task's own rendered lines (its fields, then one line per change with a description), not a page.

### Test plan, inspection plan and form search (record index)

The same pattern covers the quality and form records, one index per project:

```
build_record_index(projectId, kinds?, refresh?)
    ->  { indexId, kinds: { <kind>: { records, indexed, reused, removed } }, recordsIndexed, totalRecords, warnings, ... }
search_record_index(projectId | indexId, query, kinds?, topK?, perRecordLimit?)
    ->  [{ kind, recordId, title, location, text, score }, ...]
```

`kinds` are `testPlans`, `testPlanItems`, `testPlanRegistrations`, `inspectionPlans`, `inspectionPlanItems`, `inspectionPlanRegistrations` and `forms` (default all). Records are rendered generically, one `path: value` line per field (API `links` dropped), because their shape varies by endpoint; a record is keyed by its id fields (`testPlanItemId`, `formId`, …) and re-embedded only when its JSON changes. A kind the project cannot read (a module not in use, a 403) is reported in `warnings` and its existing records are kept rather than treated as deleted.

### Docs-repo search (laws, guidelines, standards, procedures)

A project's file areas hold project-specific documents; a corpus of laws, guidelines, standards and procedures is usually *not* project-specific — the same fire code applies to every project a company runs. `search_docs` searches that kind of corpus, indexed straight from a GitHub repo — cited passages, no answer synthesis (like `build_file_area_index`/`search_file_area`), but with GitHub as the source instead of a Dalux file area, and pinned to **one** corpus per deployment rather than addressed per call — see [`bruadam/dalux-build-docs`](https://github.com/bruadam/dalux-build-docs) for the corpus this is built against (private; Danish building-code and standards content under `laws`/`guidelines`/`standards`/`procedures`-style folders):

```
search_docs(query, topK?, perDocLimit?, pathContains?) -> [{ path, location, text, score }, ...]
list_docs_indexes()                                     -> { indexes: [{ docCount, chunkCount, updatedAt, mode, ... }] }
```

**Building the index is deliberately not a tool call.** Indexing costs an Mistral embedding call per chunk and can take minutes for a large corpus — both bad things to let a model trigger mid-conversation. Instead it's a server-side step:

```sh
cd mcp-server
npm run docs:build            # index (or incrementally refresh) the pinned corpus
npm run docs:build -- --refresh   # force re-extraction/re-embedding of every document
```

Run this whenever the docs repo changes, or as a deploy/rebuild step before restarting the server — not per session. `search_docs` only ever reads what the last `docs:build` wrote; if it errors saying the corpus isn't indexed, that means `docs:build` hasn't run on this server, not something to retry. `list_docs_indexes` is read-only and safe to call any time to check what's currently indexed and how fresh it is.

`owner`/`repo`/`ref`/`path` are **not** arguments anywhere in this — they only come from the `DOCS_GITHUB_OWNER`/`DOCS_GITHUB_REPO`/`DOCS_GITHUB_REF`/`DOCS_GITHUB_PATH` env vars (`ref` falls back to `main`, `path` to `docs`), so a deployment always searches the one corpus it was configured with; nothing (model or script) can point `search_docs` at an arbitrary repo. Fetching goes through the GitHub REST API (Git Trees API for the file listing, Contents API per file) — no local clone, no git binary needed on the host. (The lower-level `build_docs_index`/`search_docs_index`/`list_docs_indexes`/`drop_docs_index` functions `docs:build` and `search_docs` wrap still exist in `src/tools/docsIndex.ts` and take an explicit scope — useful for tests — but only `search_docs`/`list_docs_indexes` are registered as MCP tools.)

Details worth knowing:

- **Persistent**: like the file-area, task and record indexes (see [Local vector store](#local-vector-store)), the docs index lives under `~/.dalux-mcp/docs-index` by default — survives a server restart, so `search_docs` doesn't have to wait on a fresh `docs:build` every session. Override the location with `DALUX_MCP_DOCS_DIR` (or `DALUX_MCP_CACHE_DIR`, shared with the other indexes).
- **Auth**: a private repo needs `DOCS_GITHUB_TOKEN` (or `GITHUB_TOKEN`) with read access to the repo's contents — required for private, optional (but raises the rate limit) for public. As a local-only alternative, set `DOCS_GITHUB_USE_GH_CLI=1` to shell out to the `gh` CLI instead, reusing whatever account it's already logged into (`gh auth login`) — no token ever touches this server's environment. Only works on a host with `gh` installed and authenticated (a dev machine, not a container); ignored once a token is set.
- **Incremental**: each entry's git blob SHA doubles as its revision key, so a document is only re-fetched when its content actually changed — no separate hashing needed, unlike the task index. Documents that left the repo have their chunks dropped; documents that fail to extract are recorded once and not retried until their SHA changes.
- **Formats**: anything `search_file_content`/`build_file_area_index` reads — `.md`, `.html`, `.pdf`, `.docx`, `.xlsx` and their variants (see the format table above). A repo can mix all of them freely; other extensions (images, `.DS_Store`, etc.) are skipped, not errored.
- **Budgeted**: `docs:build` loops calling the underlying build function (up to 2000 documents / 600s per pass) until the corpus is fully indexed, so one `npm run docs:build` normally finishes the whole corpus in one command even if it takes several passes internally.

### `view_model_3d` (3D IFC viewer)

`view_model_3d` renders an interactive 3D view of an `.ifc` file inline in the conversation, using [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) (`ui://` resources). Supporting hosts render the tool's `ui://dalux-build/ifc-viewer` resource in a sandboxed iframe. It works on stdio and HTTP alike.

The app is plain WebGL (three.js) and makes no network requests of its own, so it runs under the default MCP Apps CSP (`connect-src 'none'`) and needs no WebGPU. It pulls everything through host-proxied calls to app-only tools (`_meta.ui.visibility: ["app"]`, hidden from the model):

- `ifc_viewer_geometry` — the model tessellated once on the server with ifc-lite, packed into ~3 MB binary chunks (`src/ifc/meshPack.ts`), gzip + base64.
- `ifc_viewer_element` — class, name, GlobalId, material, property and quantity sets for the side panel.
- `ifc_viewer_selection` — the express ids behind a `selectionId`.

Chat-driven filtering: `ifc_query_elements` returns a `selectionId` for its full match set (stored in memory for an hour, bound to the file). Pass it — or a `filter` / up to 200 `globalIds` — to `view_model_3d` with `mode` `isolate`, `xray` (default) or `highlight`; the viewer shows a filter chip with a mode switch and **Show all**. Clicking an element opens its properties and reports it back to the model via `ui/update-model-context`; **Ask in chat** sends it as a message. Other controls: fit (`F`), x-ray (`X`), per-class visibility, a section slider, `Esc` to close the panel.


### `ifc_diff` (revision comparison)

`ifc_diff` compares two IFC files from the same project — or an open edit session against the file it came from — using [`@ifc-lite/diff`](https://ifclite.dev/docs/guide/model-diff/). It reports per-type count deltas, added/removed GlobalIds, and optionally (`propertyChanges: true`) exactly which properties changed on each element present in both.

Two flags decide whether the answer is useful:

- **`byContent`** (default off). Leave it off for genuine revisions of one model, where GlobalIds carry across. Turn it on when a revision may have been re-exported from scratch — a re-GUID otherwise reads as every element deleted and an equal number added. It costs a full content-fingerprint pass.
- **Scope is data only**: attributes, property sets, quantity sets, IFC type. There is no geometry fingerprint on this path (that lives behind ifc-lite's WASM mesh pass), so an element that only *moved* or *reshaped* reads as unchanged. The tool says so in its `note`; don't let a clean diff be reported as "nothing moved".

### IFC editing (`ifc_edit_*`)

`ifc_edit_start` → `ifc_edit_apply` → `ifc_edit_review` → `ifc_edit_save`. Built on [`@ifc-lite/mutations`](https://ifclite.dev/docs/guide/mutations/)'s overlay model: the original parse stays read-only and changes materialise on export.

**Nothing reaches Dalux.** The edited model exists only in this process until `ifc_edit_save` writes a new local file. Sessions are isolated per `editId` — deliberately *not* the resident models `src/ifc/session.ts` keeps, which are keyed by fileId and shared by every credential the process serves; queueing a mutation onto one of those would show unrelated callers an edit they never made. Authorization is re-checked against Dalux on every call, so a session cannot outlive the permission it was opened under. Sessions are dropped after 2h idle or on restart, and queued edits are **not** persisted.

#### Everything written is marked as AI-authored

This is not a setting (`src/ifc/aiMarking.ts`):

- a property set the server **creates** is named `AI_<name>`, so an unprefixed pset is always the authoring tool's;
- **every** change — including an edit to an existing unprefixed pset, and every deletion — is also recorded on the element in an `AI_Provenance` pset: one property per changed path carrying the old value, the new value and an ISO timestamp, plus `ModifiedBy`/`ModifiedAt`.

So a wall whose `FireRating` was changed keeps one unambiguous `Pset_WallCommon.FireRating`, and `AI_Provenance."Pset_WallCommon.FireRating"` reads `AI set "REI 120" (was "REI 60") 2026-09-18T10:22:00Z`.

`set_property` also takes `markValue`, which prefixes the *value* with `AI: `. It applies to strings only and is **refused, with the reason in the result, on numbers and booleans** — `0.18` becoming `"AI: 0.18"` turns a real into a label, and this server's own `ifc_schedule` would then silently drop it from every total. Marking data must not corrupt the data it marks, which is why value-prefixing is the opt-in and the pset/provenance marking is the mandatory part.

#### Operations

`ifc_edit_apply` takes a list applied in order. It is **not atomic**: a failure is reported per operation and earlier ones stay queued.

| kind | does |
| --- | --- |
| `set_property` | set or create `pset.property`; edited in place if the element already carries that pset, created as `AI_<pset>` if not |
| `delete_property` | remove one property (elements not carrying it are reported as *skipped*, not failed) |
| `delete_pset` | remove a whole property set; the names it held are captured into the provenance record first |
| `set_attribute` | `Name` / `Description` / `ObjectType` / `Tag` |
| `undo` | revert the last N **operations** |

Target elements with `select`: explicit `globalIds`, or a `type` narrowed by `where: { pset, property, op, value }`. Run `ifc_discover_properties` first — pset names are exporter-specific and a wrong one silently matches nothing. A selector matching more than `maxElements` (default 500) is refused *with its count*.

Undo counts in operations, not in mutations: one operation queues the change plus its provenance rows, so undoing "1 mutation" would strip the provenance off an edit that stayed. One limitation is surfaced rather than hidden — ifc-lite has no inverse for a pset deletion, and its `mutation_undo` discovers this mid-walk, after partially reverting. `undoOperations` therefore checks the span first and **refuses, having changed nothing**, naming the blocking operation and pointing at the alternatives (re-add the properties, or discard the session).

#### Saving

`ifc_edit_save` is confirmation-gated in the same shape as `report_feedback`: without `confirmed` it only returns the exact operation list that would be baked in. With `confirmed: true` it writes `<name>-AI-edited-<timestamp>.ifc` into the derived-artifact cache and returns a single-use download link. `discard: true` (also confirmed) throws the session away instead. IFC5 models are refused at save: ifc-lite's STEP exporter writes IFC2X3/IFC4/IFC4X3, and exporting an IFC5 model under a schema it wasn't authored in would be a lie about the file.

### Feedback reporting

`report_feedback` files a bug or enhancement report against this MCP server's own GitHub repo — the only tool in this server that mutates anything outside a local disposable cache (see [Why read-only](#why-read-only) above).

It's a two-step, confirmation-gated tool by design:

1. Called without `confirmed` (or `confirmed: false`), it posts nothing — it returns a preview of the exact `title`/`body`/`repo` that would be filed. The calling agent is expected to show this to the user verbatim.
2. Only once the user has explicitly approved that exact content does the agent call it again with `confirmed: true`, which actually creates the issue.

There is no server-side way to verify a human really approved a given call — this rests on the calling agent following the tool's description. What the server *does* enforce, on both the preview and the confirmed call: it scans the title and body for content that shouldn't leave the caller's own environment (email addresses, API keys/tokens, `Authorization`/API-key headers, Dalux project/file/task identifiers, a Dalux base URL, IP addresses) and refuses to post — even if `confirmed: true` — when it finds any, asking for the report to be rewritten in general terms instead. This is a best-effort safety net on top of, not a substitute for, the confirmation step and the tool's own instructions to describe only the MCP server's behavior, never Dalux project data.

Posting requires GitHub credentials, configured the same two ways as the [docs-repo integration](#docs-repo-search-laws-guidelines-standards-procedures): `DALUX_MCP_FEEDBACK_GITHUB_TOKEN` (or `GITHUB_TOKEN`) as a real token with Issues:write access, or `DALUX_MCP_FEEDBACK_USE_GH_CLI=1` to shell out to a locally logged-in `gh` CLI instead. Without either, the tool still previews reports but reports itself as unconfigured rather than posting once confirmed.

## Docker

Build from the repo root (the Dockerfile needs the sibling `javascript/` workspace package):

```sh
docker build -f mcp-server/Dockerfile -t dalux-build-mcp .
docker run --rm -p 8080:8080 dalux-build-mcp
```

No `-e DALUX_BASE_URL`/`-e DALUX_API_KEY` needed (or wanted) — the container never holds Dalux credentials, see the streamable-HTTP section above. The image always runs the HTTP transport (`HOST=0.0.0.0` by default so the port mapping works, `PORT=8080`). Connect an MCP client to `http://<host>:8080/mcp` sending `X-Dalux-Base-Url`/`X-Dalux-Api-Key` headers (and, if you set `DALUX_MCP_TOKEN` at `docker run` time, `Authorization: Bearer <DALUX_MCP_TOKEN>`).

For a VM deployment, put a reverse proxy (nginx/Caddy) with TLS in front of the container rather than exposing port 8080 directly — Dalux API keys will be flowing over this connection on every request. Set `-e PUBLIC_URL=https://<your-vm-host>` at `docker run` time (matching the reverse proxy's public HTTPS URL) to also enable the OAuth flow above for Claude.ai/ChatGPT connectors.

## Using it from the existing Python RAG agent

`python/dalux_build/ai/agent/graph.py` can load these tools via `langchain-mcp-adapters`, spawning this server as a stdio subprocess (see that file's `_build_dalux_api_tools()`). MCP's stdio transport is plain JSON-RPC over stdin/stdout, so the Python agent doesn't need to know the server is written in TypeScript.

## Development

```sh
npm run typecheck --workspace=mcp-server
npm test --workspace=mcp-server
npm run build --workspace=mcp-server
```

### Mistral embeddings

Set `MISTRAL_API_KEY` and `DALUX_MCP_ALLOW_EXTERNAL_MODEL_IO=true` to enable
semantic ranking using the official `@mistralai/mistralai` SDK and `mistral-embed`
(1024 dimensions). Without both, search uses BM25. Indexes made with a different embedding model are searched
lexically until rebuilt; the next build re-embeds their documents. MCP tools
return cited passages for the calling agent to reason over.
