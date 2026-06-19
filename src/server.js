import 'dotenv/config';

import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';

const port = Number(process.env.PORT || 3030);
const workspaceRoot = path.resolve(
  process.env.WORKSPACE_ROOT || process.cwd(),
);
const bearerToken = process.env.MCP_BEARER_TOKEN;
const commandTimeoutMs = Number(process.env.COMMAND_TIMEOUT_MS || 30_000);
const allowedCommands = new Set([
  'git',
  'npm',
  'node',
  'npx',
  'rg',
  'ls',
  'pwd',
]);

if (!bearerToken || bearerToken === 'change-this-long-random-token') {
  console.error('Set MCP_BEARER_TOKEN in .env before starting the server.');
  process.exit(1);
}

function text(content) {
  return {
    content: [{ type: 'text', text: String(content) }],
  };
}

function resolveInsideWorkspace(relativePath = '.') {
  const target = path.resolve(workspaceRoot, relativePath);
  const rootWithSeparator = workspaceRoot.endsWith(path.sep)
    ? workspaceRoot
    : `${workspaceRoot}${path.sep}`;

  if (target !== workspaceRoot && !target.startsWith(rootWithSeparator)) {
    throw new Error(`Path escapes workspace: ${relativePath}`);
  }

  return target;
}

async function ensureWorkspace() {
  await fs.access(workspaceRoot, fsConstants.R_OK | fsConstants.W_OK);
}

async function runCommand(command, args = [], options = {}) {
  if (!allowedCommands.has(command)) {
    throw new Error(
      `Command "${command}" is not allowed. Allowed: ${[...allowedCommands].join(', ')}`,
    );
  }

  const cwd = resolveInsideWorkspace(options.cwd || '.');
  const timeoutMs = Math.min(
    Math.max(Number(options.timeoutMs || commandTimeoutMs), 1_000),
    120_000,
  );

  return await new Promise((resolve) => {
    const child = spawn(command, args.map(String), {
      cwd,
      env: process.env,
      shell: false,
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      stderr += `\nCommand timed out after ${timeoutMs}ms.`;
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function formatCommandResult(result) {
  const sections = [
    `exit code: ${result.code}`,
    result.stdout.trim() ? `stdout:\n${result.stdout.trimEnd()}` : '',
    result.stderr.trim() ? `stderr:\n${result.stderr.trimEnd()}` : '',
  ].filter(Boolean);

  return sections.join('\n\n');
}

function createServer() {
  const server = new McpServer({
    name: 'itshvn-private-devspace',
    version: '1.0.0',
  });

  server.registerTool(
    'project_info',
    {
      title: 'Project Info',
      description: 'Show the configured workspace root and server limits.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      text(
        JSON.stringify(
          {
            workspaceRoot,
            allowedCommands: [...allowedCommands],
            platform: `${os.type()} ${os.release()}`,
          },
          null,
          2,
        ),
      ),
  );

  server.registerTool(
    'list_files',
    {
      title: 'List Files',
      description: 'List files in the workspace using ripgrep.',
      inputSchema: {
        pattern: z
          .string()
          .default('')
          .describe('Optional rg glob or text filter. Leave empty for all files.'),
        limit: z.number().int().min(1).max(500).default(100),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ pattern, limit }) => {
      const args = ['--files', '-g', '!node_modules/**'];
      const result = await runCommand('rg', args);
      const files = result.stdout
        .split('\n')
        .filter(Boolean)
        .filter((file) => !pattern || file.includes(pattern))
        .slice(0, limit);
      return text(files.join('\n') || '(no files)');
    },
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read File',
      description: 'Read a UTF-8 text file inside the workspace.',
      inputSchema: {
        path: z.string().describe('Relative path inside the workspace.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path: filePath }) => {
      const absolutePath = resolveInsideWorkspace(filePath);
      return text(await fs.readFile(absolutePath, 'utf8'));
    },
  );

  server.registerTool(
    'write_file',
    {
      title: 'Write File',
      description: 'Create or replace a UTF-8 text file inside the workspace.',
      inputSchema: {
        path: z.string().describe('Relative path inside the workspace.'),
        content: z.string().describe('Full file contents to write.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ path: filePath, content }) => {
      const absolutePath = resolveInsideWorkspace(filePath);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, content, 'utf8');
      return text(`Wrote ${filePath}`);
    },
  );

  server.registerTool(
    'git_status',
    {
      title: 'Git Status',
      description: 'Show the current Git branch and working tree status.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => text(formatCommandResult(await runCommand('git', ['status', '--short', '--branch']))),
  );

  server.registerTool(
    'git_diff',
    {
      title: 'Git Diff',
      description: 'Show unstaged or staged Git diff.',
      inputSchema: {
        staged: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ staged }) => {
      const args = ['diff'];
      if (staged) args.push('--staged');
      return text(formatCommandResult(await runCommand('git', args)));
    },
  );

  server.registerTool(
    'git_add',
    {
      title: 'Git Add',
      description: 'Stage one or more paths for commit.',
      inputSchema: {
        paths: z.array(z.string()).min(1).describe('Relative paths to stage.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ paths }) => {
      for (const filePath of paths) resolveInsideWorkspace(filePath);
      return text(formatCommandResult(await runCommand('git', ['add', '--', ...paths])));
    },
  );

  server.registerTool(
    'git_commit',
    {
      title: 'Git Commit',
      description: 'Create a Git commit from staged changes.',
      inputSchema: {
        message: z.string().min(1).describe('Commit message.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ message }) =>
      text(formatCommandResult(await runCommand('git', ['commit', '-m', message]))),
  );

  server.registerTool(
    'git_push',
    {
      title: 'Git Push',
      description: 'Push the current branch to its upstream remote.',
      inputSchema: {},
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async () => text(formatCommandResult(await runCommand('git', ['push']))),
  );

  server.registerTool(
    'run_command',
    {
      title: 'Run Command',
      description:
        'Run a limited non-shell command in the workspace. No pipes, redirects, or shell expansion.',
      inputSchema: {
        command: z.enum([...allowedCommands]),
        args: z.array(z.string()).default([]),
        cwd: z.string().default('.'),
        timeoutMs: z.number().int().min(1000).max(120000).default(commandTimeoutMs),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ command, args, cwd, timeoutMs }) =>
      text(formatCommandResult(await runCommand(command, args, { cwd, timeoutMs }))),
  );

  return server;
}

function requireBearerToken(req, res, next) {
  const header = req.get('authorization') || '';
  const expected = `Bearer ${bearerToken}`;

  if (header !== expected) {
    res.status(401).json({ error: 'Missing or invalid bearer token.' });
    return;
  }

  next();
}

await ensureWorkspace();

const app = createMcpExpressApp();

app.get('/health', (_req, res) => {
  res.json({ ok: true, workspaceRoot });
});

app.post('/mcp', requireBearerToken, async (req, res) => {
  const server = createServer();

  try {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);

    res.on('close', () => {
      transport.close();
      server.close();
    });
  } catch (error) {
    console.error('Error handling MCP request:', error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
});

app.get('/mcp', requireBearerToken, (_req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null,
  });
});

app.delete('/mcp', requireBearerToken, (_req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null,
  });
});

app.listen(port, (error) => {
  if (error) {
    console.error('Failed to start MCP server:', error);
    process.exit(1);
  }

  console.log(`Private MCP server listening on http://localhost:${port}/mcp`);
  console.log(`Workspace root: ${workspaceRoot}`);
});
