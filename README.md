# itshvn Private DevSpace

This repo includes a small private MCP server that lets an MCP-capable client work with this local GitHub folder without installing `@waishnav/devspace`.

## Start

```bash
npm install
npm start
```

Local health check:

```bash
curl http://localhost:3030/health
```

MCP endpoint:

```text
http://localhost:3030/mcp
```

The MCP endpoint requires this header:

```text
Authorization: Bearer <your token from .env>
```

## Expose It To ChatGPT

To use this from a remote ChatGPT MCP connector, expose `localhost:3030` through a trusted HTTPS tunnel, then register:

```text
https://your-tunnel-domain/mcp
```

Only share the tunnel URL with clients you trust, and keep the bearer token private.

## Tools

- `project_info`
- `list_files`
- `read_file`
- `write_file`
- `git_status`
- `git_diff`
- `git_add`
- `git_commit`
- `git_push`
- `run_command`

`run_command` is intentionally limited to a small allowlist and does not run through a shell.

## Safety

The server is scoped to:

```text
/Users/riandyruntulalo/Documents/trying new things
```

It blocks file paths that try to escape this folder. Stop the server when you are not using it.
