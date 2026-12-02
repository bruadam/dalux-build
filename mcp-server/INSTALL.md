# Installing dalux-build-mcp locally

This guide sets up the Dalux Build MCP server on your own computer, so Claude Code,
Claude Desktop, Cursor or VS Code can use it. The server runs over **stdio**: the AI
app starts it as a child process. No port is opened and no server needs to stay running.

There are two ways to follow it:

- **[Part A — for humans](#part-a--for-humans-step-by-step)**: do the steps yourself.
- **[Part B — for agents](#part-b--for-agents-copy-paste-prompt)**: paste a prompt into
  Claude Code (or another coding agent) and let it do the install. You type the API key
  in yourself.

For HTTP, Docker or OAuth deployments, see [README.md](README.md#running).

---

## What you need

| | |
| --- | --- |
| **Node.js 22 or newer** | `node -v`. Install it from <https://nodejs.org> (LTS) |
| **git** | `git --version` |
| **Access to the repo** | `https://github.com/bruadam/dalux-build` |
| **Dalux Build API base URL** | Usually `https://<company>.dalux.com/api`. Ask your Dalux admin |
| **Dalux Build API key** | Your company's `X-API-KEY`, from your Dalux admin. Treat it like a password |

---

## Part A — for humans (step by step)

### 1. Clone and build

The MCP server depends on the `javascript/` client in the same repo. **Build the client
first**, or the server will fail with `Cannot find module 'dalux-build-api'`.

```sh
git clone https://github.com/bruadam/dalux-build.git
cd dalux-build
npm install
npm run build --workspace=javascript
npm run build --workspace=mcp-server
```

Check that the build produced this file:

```sh
# macOS / Linux
ls mcp-server/dist/cli.js
# Windows (PowerShell)
Test-Path mcp-server\dist\cli.js     # should print True
```

Get its **absolute path**. You need it in step 2:

```sh
# macOS / Linux
echo "$(pwd)/mcp-server/dist/cli.js"
# Windows (PowerShell)
(Resolve-Path mcp-server\dist\cli.js).Path
```

### 2. Register the server in your AI app

Pick your app below. In each example, replace:

- `<ABS_PATH_TO_CLI>` with the path from step 1. In JSON on Windows, use forward slashes
  (`C:/Users/you/dalux-build/mcp-server/dist/cli.js`) or double backslashes.
- `<BASE_URL>` and `<API_KEY>` with your Dalux values.

Put the credentials in the app's `env` block, as shown. Don't rely on a `.env` file: the
app starts the server from its own working directory, not from the repo.

#### Claude Code

```sh
claude mcp add dalux-build --scope user \
  --env DALUX_BASE_URL=<BASE_URL> \
  --env DALUX_API_KEY=<API_KEY> \
  -- node <ABS_PATH_TO_CLI>
```

PowerShell uses a backtick (`` ` ``) instead of `\` to continue a line. You can also
write the whole command on one line. `--scope user` makes the server available in every
project. Use `--scope local` to limit it to the current folder.

#### Claude Desktop

Open **Settings → Developer → Edit Config**. That opens `claude_desktop_config.json`:

- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`

Add this inside `mcpServers`, and keep any servers that are already there:

```json
{
  "mcpServers": {
    "dalux-build": {
      "command": "node",
      "args": ["<ABS_PATH_TO_CLI>"],
      "env": {
        "DALUX_BASE_URL": "<BASE_URL>",
        "DALUX_API_KEY": "<API_KEY>"
      }
    }
  }
}
```

Quit Claude Desktop completely (including the tray icon on Windows) and start it again.

#### Cursor

Edit `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project). Use the
same `mcpServers` block as Claude Desktop.

#### VS Code (Copilot agent mode)

Edit `.vscode/mcp.json`, or run **MCP: Add Server** from the command palette. VS Code
names the top-level key `servers`, not `mcpServers`:

```json
{
  "servers": {
    "dalux-build": {
      "type": "stdio",
      "command": "node",
      "args": ["<ABS_PATH_TO_CLI>"],
      "env": { "DALUX_BASE_URL": "<BASE_URL>", "DALUX_API_KEY": "<API_KEY>" }
    }
  }
}
```

### 3. Optional settings

Add any of these to the same `env` block. The full list is in
[README.md → Configuration](README.md#configuration).

| Variable | When to set it |
| --- | --- |
| `DALUX_MCP_TOOLSETS` | To show more or fewer tools, e.g. `default,ifc` for IFC/BIM tools and the 3D viewer, or `all`. The default is `core,files,tasks,forms,quality,scheduling,search` |
| `DALUX_MCP_CACHE_DIR` | If your temp folder is small or gets wiped. Downloads and indexes are cached here |
| `MISTRAL_API_KEY` + `DALUX_MCP_ALLOW_EXTERNAL_MODEL_IO=true` | For semantic search and model-checked consistency reports. **This sends document text to Mistral**, so check that this is allowed for your project data first. Without both variables, search uses local BM25 |

### 4. Check that it works

1. **The server starts.** Run it with your values. It should print
   `dalux-mcp running on stdio` and then wait. Press Ctrl+C to stop it.

   ```sh
   # macOS / Linux
   DALUX_BASE_URL=<BASE_URL> DALUX_API_KEY=<API_KEY> node <ABS_PATH_TO_CLI>
   # Windows (PowerShell)
   $env:DALUX_BASE_URL="<BASE_URL>"; $env:DALUX_API_KEY="<API_KEY>"; node <ABS_PATH_TO_CLI>
   ```

2. **The app sees it.** In Claude Code, run `claude mcp list`. `dalux-build` should show
   `✓ Connected`. In Claude Desktop, check the tools/connectors menu.

3. **Dalux answers.** Ask the assistant: *"List my Dalux projects."* It should call
   `list_projects` and return real project names.

### 5. Update later

```sh
cd dalux-build
git pull
npm install
npm run build --workspace=javascript
npm run build --workspace=mcp-server
```

Then restart your AI app, or start a new Claude Code session. The path stays the same, so
you don't need to change the config.

### Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `Cannot find module 'dalux-build-api'` or `.../javascript/dist/index.js` | You skipped `npm run build --workspace=javascript`. Run it, then build `mcp-server` again |
| `baseUrl is required (or set DALUX_BASE_URL env var)` | The `env` block is missing or misspelled in the app config |
| Server shows as *failed* / *not connected* | The path in `args` is wrong or still a placeholder. Run `node <path>` yourself to check it. On Windows, check the escaping of `\` in JSON |
| `401` / `403` from Dalux | Wrong API key, or the base URL points to another company or environment |
| `node` not found (Claude Desktop on macOS) | GUI apps don't load your shell `PATH`. Set `"command"` to the full path from `which node` |
| Tools work, but you can't see IFC/3D tools | They aren't in the default toolset. Set `DALUX_MCP_TOOLSETS=default,ifc` |

---

## Part B — for agents (copy-paste prompt)

Paste the block below into Claude Code (or another coding agent with shell access). The
agent does the install and checks it. **You enter the API key yourself**, so it never
appears in the chat.

````text
Install the dalux-build MCP server locally on this computer and register it with my AI app.
Follow mcp-server/INSTALL.md in https://github.com/bruadam/dalux-build. Rules:

1. Prerequisites: check `node -v` (need >= 22) and `git --version`. If one is missing or
   too old, stop and tell me what to install. Don't install system software yourself.

2. Source: if the current directory (or ~/dalux-build) already contains this repo, use it
   and run `git pull`. Otherwise clone https://github.com/bruadam/dalux-build.git into
   ~/dalux-build. Don't clone a second copy.

3. Build, in this order, from the repo root, and stop on the first error:
     npm install
     npm run build --workspace=javascript
     npm run build --workspace=mcp-server
   Then confirm that mcp-server/dist/cli.js exists, and resolve its absolute path.

4. Ask me which app to register it in (Claude Code, Claude Desktop, Cursor, VS Code),
   unless you are Claude Code and I haven't said otherwise. If so, use Claude Code with
   --scope user.

5. Credentials: I need DALUX_BASE_URL and DALUX_API_KEY.
   - Never ask me to paste the API key into this chat, and never print, log or commit it.
   - Ask me for the base URL only (it is not secret). Then write the config with the
     literal placeholder PASTE_API_KEY_HERE for the key. Tell me the exact file to open
     (for Claude Code: run `claude mcp remove dalux-build` and re-add, or show me the
     one-line `! claude mcp add ...` command with the placeholder for me to fill in
     and run myself).
   - Put credentials in the app config's env block, not in a .env file.

6. Registration: merge into an existing config file. Don't overwrite other servers.
   Back up any JSON config before editing it (copy to <file>.bak). Use the "mcpServers"
   key for Claude Desktop/Cursor and "servers" + "type": "stdio" for VS Code.
   Command: node, args: [<absolute path to mcp-server/dist/cli.js>].
   Use forward slashes in JSON paths on Windows.

7. Verify, without the API key:
   - Run `node <cli path>` for about 3 seconds with DALUX_BASE_URL set and a dummy key.
     It should print "dalux-mcp running on stdio" on stderr. Then stop it.
   - For Claude Code, run `claude mcp list` after I have filled in the key, and report the
     dalux-build status.
   - Tell me to restart the app (Claude Desktop: fully quit, including the tray icon),
     then ask "List my Dalux projects" as an end-to-end check.

8. Report back: the repo path, the cli.js path, which config file you changed (and its
   backup), and anything I still have to do. Keep it short.

Don't change the repo's source code, versions or changesets. This is an install, not a
code change.
````

### Notes for agents already inside a session with the server

Once the server is connected, call `get_skill` (no arguments) first. It returns the
server's own usage guide: topics, paging, IDs and toolsets. In this repo, Claude Code
also loads the `dalux-build-mcp` skill from `.claude/skills/dalux-build-mcp/SKILL.md`.
