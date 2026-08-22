import http from "node:http";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const port = Number(process.env.PORT || 8765);
const host = process.env.HOST || "127.0.0.1";
const relayUrl = process.env.FIGMA_RELAY_URL || "ws://127.0.0.1:3055";
const channel = process.env.FIGMA_CHANNEL || "figma";
const shareFile = resolve(process.env.FIGMA_SHARE_FILE || ".run/share-id.txt");
const accessFile = resolve(process.env.FIGMA_ACCESS_FILE || ".run/access-mode.txt");
const tunnelUrlFile = resolve(process.env.FIGMA_TUNNEL_URL_FILE || "tunnel-url.txt");
const shareUrlFile = resolve(process.env.FIGMA_SHARE_URL_FILE || "share-url.txt");
const tunnelControlScript = resolve(process.env.FIGMA_TUNNEL_CONTROL_SCRIPT || "FigmaTunnelControl.ps1");
const stackLauncherScript = resolve(process.env.FIGMA_STACK_LAUNCHER_SCRIPT || "figma-cli-up.ps1");
const execFileAsync = promisify(execFile);

function readTextFile(path, fallback = "") {
  try { return readFileSync(path, "utf8").trim(); } catch { return fallback; }
}

function writeTextFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${value}\n`, "utf8");
  renameSync(temp, path);
}

let accessMode = readTextFile(accessFile, process.env.FIGMA_ACCESS_MODE) === "read" ? "read" : "write";

let shareId = process.env.FIGMA_SHARE_ID?.trim();
if (!shareId) {
  shareId = readTextFile(shareFile);
}
if (!shareId || !/^[A-Za-z0-9_-]{16,128}$/.test(shareId)) {
  throw new Error(`A valid capability id is required in FIGMA_SHARE_ID or ${shareFile}`);
}

const COMMANDS = {
  get_document_info: { mode: "read", summary: "Read the document and page tree.", example: {} },
  get_pages_info: { mode: "read", summary: "List pages and optional top-level children.", example: { includeTopLevelChildren: true } },
  get_selection: { mode: "read", summary: "Read the current Figma selection.", example: {} },
  get_node_info: { mode: "read", summary: "Read one node by id.", example: { nodeId: "1:2" } },
  get_nodes_info: { mode: "read", summary: "Read several nodes by id.", example: { nodeIds: ["1:2", "1:3"] } },
  read_my_design: { mode: "read", summary: "Read a detailed dump of the current selection.", example: {} },
  get_styles: { mode: "read", summary: "List local styles.", example: {} },
  get_local_components: { mode: "read", summary: "List local components.", example: {} },
  export_node_as_image: { mode: "read", summary: "Render a node as PNG, JPG, SVG, or PDF.", example: { nodeId: "1:2", format: "PNG", scale: 1 } },
  scan_text_nodes: { mode: "read", summary: "Scan text nodes below a node.", example: { nodeId: "1:2", useChunking: true, chunkSize: 100 } },
  get_annotations: { mode: "read", summary: "Read annotations.", example: { nodeId: "1:2", includeCategories: true } },
  scan_nodes_by_types: { mode: "read", summary: "Find descendant nodes by Figma type.", example: { nodeId: "1:2", types: ["TEXT", "FRAME"] } },
  scan_all_pages_by_types: { mode: "read", summary: "Find node types across all pages.", example: { types: ["COMPONENT", "INSTANCE"] } },
  get_instance_overrides: { mode: "read", summary: "Read instance overrides.", example: { nodeId: "1:2" } },
  get_reactions: { mode: "read", summary: "Read prototype reactions.", example: { nodeIds: ["1:2"] } },

  create_rectangle: { mode: "write", summary: "Create a rectangle.", example: { x: 0, y: 0, width: 200, height: 120, name: "Rectangle", parentId: "1:2" } },
  create_frame: { mode: "write", summary: "Create a frame.", example: { x: 0, y: 0, width: 400, height: 300, name: "Frame", parentId: "1:2" } },
  create_text: { mode: "write", summary: "Create a text node.", example: { x: 0, y: 0, text: "Hello", fontSize: 16, parentId: "1:2" } },
  set_fill_color: { mode: "write", summary: "Set a solid fill using RGBA values from 0 to 1.", example: { nodeId: "1:2", r: 0.1, g: 0.2, b: 0.9, a: 1 } },
  set_stroke_color: { mode: "write", summary: "Set stroke color and weight.", example: { nodeId: "1:2", r: 0, g: 0, b: 0, a: 1, weight: 1 } },
  move_node: { mode: "write", summary: "Move a node.", example: { nodeId: "1:2", x: 100, y: 200 } },
  resize_node: { mode: "write", summary: "Resize a node.", example: { nodeId: "1:2", width: 320, height: 240 } },
  delete_node: { mode: "write", summary: "Delete one node.", example: { nodeId: "1:2" } },
  delete_multiple_nodes: { mode: "write", summary: "Delete several nodes.", example: { nodeIds: ["1:2", "1:3"] } },
  create_component_instance: { mode: "write", summary: "Create an instance from a component key.", example: { componentKey: "key", x: 0, y: 0 } },
  set_instance_overrides: { mode: "write", summary: "Copy overrides from one instance to targets.", example: { targetNodeIds: ["1:2"], sourceInstanceId: "1:3" } },
  set_corner_radius: { mode: "write", summary: "Set node corner radius.", example: { nodeId: "1:2", radius: 12 } },
  clone_node: { mode: "write", summary: "Clone a node.", example: { nodeId: "1:2", x: 400, y: 0 } },
  set_text_content: { mode: "write", summary: "Replace text in one text node.", example: { nodeId: "1:2", text: "Updated" } },
  set_multiple_text_contents: { mode: "write", summary: "Replace text in several nodes.", example: { nodeId: "1:2", text: [{ nodeId: "1:3", text: "Updated" }] } },
  set_annotation: { mode: "write", summary: "Create or update an annotation.", example: { nodeId: "1:2", labelMarkdown: "Note" } },
  set_multiple_annotations: { mode: "write", summary: "Create or update several annotations.", example: { annotations: [{ nodeId: "1:2", labelMarkdown: "Note" }] } },
  set_layout_mode: { mode: "write", summary: "Set auto-layout direction and wrapping.", example: { nodeId: "1:2", layoutMode: "VERTICAL", layoutWrap: "NO_WRAP" } },
  set_padding: { mode: "write", summary: "Set auto-layout padding.", example: { nodeId: "1:2", paddingTop: 16, paddingRight: 16, paddingBottom: 16, paddingLeft: 16 } },
  set_axis_align: { mode: "write", summary: "Set auto-layout axis alignment.", example: { nodeId: "1:2", primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN" } },
  set_layout_sizing: { mode: "write", summary: "Set horizontal and vertical layout sizing.", example: { nodeId: "1:2", layoutSizingHorizontal: "FIXED", layoutSizingVertical: "HUG" } },
  set_item_spacing: { mode: "write", summary: "Set auto-layout spacing.", example: { nodeId: "1:2", itemSpacing: 12 } },
  set_default_connector: { mode: "write", summary: "Set a default FigJam connector.", example: { connectorId: "1:2" } },
  create_connections: { mode: "write", summary: "Create FigJam connections.", example: { connections: [{ startNodeId: "1:2", endNodeId: "1:3", text: "Flow" }] } },
  set_focus: { mode: "write", summary: "Focus the viewport on a node.", example: { nodeId: "1:2" } },
  set_selections: { mode: "write", summary: "Select nodes and scroll them into view.", example: { nodeIds: ["1:2"] } },
};

const idempotencyCache = new Map();

class GatewayError extends Error {
  constructor(code, message, httpStatus = 500, extra = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.extra = extra;
  }
}

function commonHeaders(extra = {}) {
  return {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  };
}

function sendJson(res, status, value, headers = {}) {
  res.writeHead(status, commonHeaders({ "Content-Type": "application/json; charset=utf-8", ...headers }));
  res.end(JSON.stringify(value, null, 2));
}

function sendText(res, status, value, contentType = "text/plain; charset=utf-8", headers = {}) {
  res.writeHead(status, commonHeaders({ "Content-Type": contentType, ...headers }));
  res.end(value);
}

function requestOrigin(req) {
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const hostHeader = req.headers.host || `${host}:${port}`;
  const local = /^(127\.0\.0\.1|localhost|\[::1\])(?::|$)/i.test(hostHeader);
  const protocol = forwarded || (local ? "http" : "https");
  return `${protocol}://${hostHeader}`;
}

function isLoopbackControlRequest(req) {
  const remote = String(req.socket.remoteAddress || "").toLowerCase();
  const requestHost = String(req.headers.host || "").toLowerCase();
  const loopbackAddress = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const loopbackHost = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(requestHost);
  const cameThroughProxy = Boolean(
    req.headers["cf-connecting-ip"] ||
    req.headers["cf-ray"] ||
    req.headers["x-forwarded-for"] ||
    req.headers["x-forwarded-host"]
  );
  return loopbackAddress && loopbackHost && !cameThroughProxy;
}

function controlHeaders(req, extra = {}) {
  return commonHeaders({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Figma-Control",
    "Access-Control-Expose-Headers": "Link",
    ...extra,
  });
}

function assertLocalControl(req, { requireHeader = true } = {}) {
  // cloudflared connects to this server through loopback too. Host and proxy
  // checks are therefore required in addition to the socket address.
  if (!isLoopbackControlRequest(req)) {
    throw new GatewayError("not_found", "Route not found.", 404);
  }
  if (requireHeader && req.headers["x-figma-control"] !== "figma-plugin") {
    throw new GatewayError("control_header_required", "Local control requests require X-Figma-Control: figma-plugin.", 403);
  }
}

function publicShareUrls() {
  const publicBase = readTextFile(tunnelUrlFile);
  if (!/^https:\/\/[^/]+$/i.test(publicBase)) {
    return { public_base: null, share_url: null, llms_url: null, openapi_url: null };
  }
  const shareUrl = `${publicBase}/s/${shareId}`;
  return {
    public_base: publicBase,
    share_url: shareUrl,
    llms_url: `${shareUrl}/llms.txt`,
    openapi_url: `${publicBase}/openapi.json`,
  };
}

function persistShareUrls() {
  const urls = publicShareUrls();
  if (urls.share_url) writeTextFile(shareUrlFile, urls.share_url);
  return urls;
}

function generateShareId() {
  return crypto.randomBytes(24).toString("base64url");
}

async function runTunnelControl(action) {
  if (process.platform !== "win32") {
    throw new GatewayError("unsupported_platform", "Tunnel control is currently available on Windows only.", 501);
  }
  const windowsDir = process.env.WINDIR || "C:\\Windows";
  const powershell = resolve(windowsDir, "System32/WindowsPowerShell/v1.0/powershell.exe");
  try {
    const { stdout } = await execFileAsync(
      powershell,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", tunnelControlScript, "-Action", action],
      { cwd: dirname(tunnelControlScript), timeout: 45_000, windowsHide: true, maxBuffer: 1_000_000 }
    );
    return JSON.parse(String(stdout).trim());
  } catch (error) {
    const detail = String(error?.stderr || error?.stdout || error?.message || "Tunnel control failed.").trim();
    throw new GatewayError("tunnel_control_failed", detail, 500);
  }
}

async function repairLocalStack() {
  if (process.platform !== "win32") {
    throw new GatewayError("unsupported_platform", "Stack repair is currently available on Windows only.", 501);
  }
  const windowsDir = process.env.WINDIR || "C:\\Windows";
  const powershell = resolve(windowsDir, "System32/WindowsPowerShell/v1.0/powershell.exe");
  try {
    const { stdout, stderr } = await execFileAsync(
      powershell,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", stackLauncherScript, "-SkipWatchdog"],
      { cwd: dirname(stackLauncherScript), timeout: 60_000, windowsHide: true, maxBuffer: 1_000_000 }
    );
    return String(stdout || stderr || "Stack repair completed.").trim();
  } catch (error) {
    const detail = String(error?.stderr || error?.stdout || error?.message || "Stack repair failed.").trim();
    throw new GatewayError("stack_repair_failed", detail, 500);
  }
}

async function getControlState() {
  const [figma, tunnel] = await Promise.all([getStatus(), runTunnelControl("state")]);
  const urls = tunnel.running
    ? persistShareUrls()
    : { public_base: null, share_url: null, llms_url: null, openapi_url: null };
  return {
    ok: true,
    gateway: { state: "ready", ready: true, local_url: `http://${host}:${port}` },
    figma,
    tunnel: { ...tunnel, ...urls },
    access: {
      mode: accessMode,
      read_allowed: true,
      write_allowed: accessMode === "write",
    },
  };
}

async function readJson(req, maxBytes = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new GatewayError("body_too_large", "Request body exceeds 2 MB.", 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new GatewayError("invalid_json", "Request body must be valid JSON.", 400); }
}

function normalizeParams(command, params) {
  const value = params && typeof params === "object" && !Array.isArray(params) ? { ...params } : {};
  if (command === "set_fill_color" && !value.color && value.r !== undefined) {
    value.color = { r: value.r, g: value.g, b: value.b, a: value.a ?? 1 };
    delete value.r; delete value.g; delete value.b; delete value.a;
  }
  if (command === "set_stroke_color" && !value.color && value.r !== undefined) {
    value.color = { r: value.r, g: value.g, b: value.b, a: value.a ?? 1 };
    value.strokeWeight = value.weight ?? value.strokeWeight ?? 1;
    delete value.r; delete value.g; delete value.b; delete value.a; delete value.weight;
  }
  return value;
}

function callFigma(command, params = {}, { timeoutMs = 30_000, statusProbe = false } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const requestId = crypto.randomUUID();
    let joined = false;
    let settled = false;
    let socket;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.close(); } catch {}
      if (error) rejectPromise(error);
      else resolvePromise({ requestId, result });
    };

    const timer = setTimeout(() => {
      const code = joined ? (statusProbe ? "plugin_offline" : "command_timeout") : "relay_offline";
      const message = joined
        ? `Figma did not answer ${command} within ${timeoutMs} ms.`
        : `Cannot join the local Figma relay at ${relayUrl}.`;
      finish(new GatewayError(code, message, code === "command_timeout" ? 504 : 503, { retry_after_ms: 3000 }));
    }, timeoutMs);

    try { socket = new WebSocket(relayUrl); }
    catch (error) {
      finish(new GatewayError("relay_offline", error.message, 503, { retry_after_ms: 3000 }));
      return;
    }

    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ type: "join", channel, id: crypto.randomUUID() }));
    });

    socket.addEventListener("error", () => {
      finish(new GatewayError("relay_offline", `Cannot connect to ${relayUrl}.`, 503, { retry_after_ms: 3000 }));
    });

    socket.addEventListener("message", (event) => {
      let data;
      try { data = JSON.parse(String(event.data)); } catch { return; }

      if (!joined && data.type === "system" && typeof data.message === "string" && data.message.includes("Joined channel")) {
        joined = true;
        socket.send(JSON.stringify({
          type: "message",
          channel,
          id: requestId,
          message: { id: requestId, command, params: normalizeParams(command, params) },
        }));
        return;
      }

      const message = data.message;
      if (!message || typeof message !== "object" || message.id !== requestId) return;
      if (message.error) {
        finish(new GatewayError("figma_error", typeof message.error === "string" ? message.error : JSON.stringify(message.error), 422));
        return;
      }
      if (message.result === undefined || message.result === `Connected to channel: ${channel}`) return;
      finish(null, message.result);
    });
  });
}

async function getStatus() {
  const checkedAt = new Date().toISOString();
  try {
    const { requestId, result } = await callFigma("get_document_info", {}, { timeoutMs: 5000, statusProbe: true });
    return {
      state: "ready",
      ready: true,
      checked_at: checkedAt,
      retry_after_ms: 0,
      request_id: requestId,
      document: {
        id: result?.id ?? result?.document?.id ?? null,
        name: result?.name ?? result?.document?.name ?? null,
        page_count: Array.isArray(result?.children) ? result.children.length : null,
      },
    };
  } catch (error) {
    return {
      state: error.code || "gateway_error",
      ready: false,
      checked_at: checkedAt,
      retry_after_ms: error.extra?.retry_after_ms ?? 0,
      detail: error.message,
    };
  }
}

const HTTP_ROUTES = [
  { method: "GET", path: "/s/{share_id}", summary: "Resolve the share and discover its exact API URLs." },
  { method: "GET", path: "/s/{share_id}/llms.txt", summary: "Read this complete, share-scoped agent specification." },
  { method: "GET", path: "/v1/shares/{share_id}/status", summary: "Check whether Figma and the plugin are ready." },
  { method: "GET", path: "/v1/shares/{share_id}/capabilities", summary: "List supported Figma commands, modes, and example params." },
  { method: "POST", path: "/v1/shares/{share_id}/command", summary: "Execute one Figma command." },
  { method: "POST", path: "/v1/shares/{share_id}/batch", summary: "Execute 1-20 Figma commands sequentially." },
  { method: "GET", path: "/v1/shares/{share_id}/document", summary: "Shortcut for get_document_info." },
  { method: "GET", path: "/v1/shares/{share_id}/selection", summary: "Shortcut for get_selection." },
  { method: "GET", path: "/v1/shares/{share_id}/nodes/{node_id}", summary: "Shortcut for get_node_info; URL-encode node_id." },
  { method: "GET", path: "/v1/shares/{share_id}/llms.txt", summary: "Alias of the share-scoped agent specification." },
  { method: "GET", path: "/llms.txt", summary: "Read the global specification with a {share_id} placeholder." },
  { method: "GET", path: "/openapi.json", summary: "Read the machine-readable OpenAPI 3.1 contract." },
  { method: "GET", path: "/", summary: "Read the gateway landing text." },
];

function routeUrl(base, path, scopedShareId) {
  const rendered = scopedShareId ? path.replaceAll("{share_id}", scopedShareId) : path;
  return `${base}${rendered}`;
}

function llmsText(base, scopedShareId = null) {
  const id = scopedShareId || "{share_id}";
  const shareUrl = `${base}/s/${id}`;
  const specUrl = scopedShareId ? `${shareUrl}/llms.txt` : `${base}/llms.txt`;
  const apiRoot = `${base}/v1/shares/${id}`;
  const routeLines = HTTP_ROUTES
    .map(({ method, path, summary }) => `- \`${method} ${routeUrl(base, path, scopedShareId)}\` — ${summary}`)
    .join("\n");
  const commandLines = Object.entries(COMMANDS)
    .map(([name, meta]) => `- \`${name}\` (${meta.mode}) — ${meta.summary} Example \`params\`: \`${JSON.stringify(meta.example)}\``)
    .join("\n");

  return `# Figma CLI HTTP Gateway — llms.txt

> Live HTTP/CLI specification for this Figma gateway. No MCP setup is needed. Do not connect to the internal WebSocket.

- Specification: \`${specUrl}\`
- Share: \`${shareUrl}\`
- Access mode: \`${accessMode}\`
- OpenAPI: \`${base}/openapi.json\`

## Main routes — start here

- Discover: \`GET ${shareUrl}\`
- Check readiness: \`GET ${apiRoot}/status\`
- Discover commands: \`GET ${apiRoot}/capabilities\`
- Execute one command: \`POST ${apiRoot}/command\`
- Execute a batch: \`POST ${apiRoot}/batch\`

## Minimal agent workflow

1. Fetch the exact URL supplied by the user. If it ends in \`/llms.txt\`, this document is already the discovery response.
2. Call \`GET ${apiRoot}/status\`. Continue only when \`state\` is \`ready\`.
3. Call \`GET ${apiRoot}/capabilities\` before choosing a command.
4. Read before changing with \`get_document_info\`, \`get_selection\`, \`get_node_info\`, or another read command.
5. Send JSON to \`POST ${apiRoot}/command\`.
6. For every write, send a stable UUID in \`Idempotency-Key\`. Reuse the same key only when retrying the identical body.
7. Read the affected node after a write; use \`export_node_as_image\` when visual verification matters.

## Quick CLI examples

\`\`\`bash
curl -fsSL '${apiRoot}/status'
curl -fsSL '${apiRoot}/capabilities'
curl -fsSL -X POST '${apiRoot}/command' \\
  -H 'Content-Type: application/json' \\
  -d '{"command":"get_document_info","params":{}}'
\`\`\`

Write request:

\`\`\`bash
curl -fsSL -X POST '${apiRoot}/command' \\
  -H 'Content-Type: application/json' \\
  -H 'Idempotency-Key: 00000000-0000-4000-8000-000000000000' \\
  -d '{"command":"set_text_content","params":{"nodeId":"1:2","text":"Updated"}}'
\`\`\`

Batch request:

\`\`\`bash
curl -fsSL -X POST '${apiRoot}/batch' \\
  -H 'Content-Type: application/json' \\
  -d '{"commands":[{"command":"get_document_info","params":{}},{"command":"get_selection","params":{}}]}'
\`\`\`

## Complete HTTP route index

${routeLines}

All responses use \`Cache-Control: no-store\`. The share id is a bearer capability: do not guess it or expose it to other parties. A wrong share id returns \`404\`.

## Request contracts

### POST command

Headers:

- \`Content-Type: application/json\` is required for JSON.
- \`Idempotency-Key: <stable UUID>\` is required when the selected command has mode \`write\`.

Body:

\`\`\`json
{
  "command": "get_node_info",
  "params": { "nodeId": "1:2" },
  "timeout_ms": 30000
}
\`\`\`

\`timeout_ms\` is optional and clamped to 1000-120000 milliseconds.

### POST batch

\`commands\` must contain 1-20 command objects. Commands run sequentially. If any command is a write, the whole request requires \`Idempotency-Key\`.

\`\`\`json
{
  "commands": [
    { "command": "get_document_info", "params": {} },
    { "command": "get_selection", "params": {} }
  ]
}
\`\`\`

## Response and error model

- Successful command: \`200\` with \`{ "ok": true, "command": "...", "mode": "read|write", "request_id": "...", "result": ... }\`.
- \`400\`: invalid JSON, command, batch, or idempotency key.
- \`403\`: the share is read-only but a write was requested.
- \`404\`: share or route not found.
- \`409\`: an idempotency key was reused with a different body.
- \`413\`: request body exceeds 2 MB.
- \`422\`: Figma rejected the command.
- \`428\`: a write request omitted \`Idempotency-Key\`.
- \`503\`: relay or Figma plugin is offline; use \`retry_after_ms\`.
- \`504\`: command timed out.

Error bodies use \`{ "ok": false, "error": "machine_code", "detail": "human-readable message" }\` and may include \`retry_after_ms\`.

## Figma command index

The live JSON form is always available from \`GET ${apiRoot}/capabilities\`.

${commandLines}

## Machine-readable contract

- OpenAPI 3.1: \`${base}/openapi.json\`
- This text specification: \`${specUrl}\`
`;
}

function shareManifest(base, status) {
  const shareUrl = `${base}/s/${shareId}`;
  const apiRoot = `${base}/v1/shares/${shareId}`;
  return {
    version: "1.0",
    kind: "figma-cli-http-share",
    share_url: shareUrl,
    access: { mode: accessMode, capability_url: true },
    status,
    api: {
      status_url: `${apiRoot}/status`,
      capabilities_url: `${apiRoot}/capabilities`,
      document_url: `${apiRoot}/document`,
      selection_url: `${apiRoot}/selection`,
      command_url: `${apiRoot}/command`,
      batch_url: `${apiRoot}/batch`,
      openapi_url: `${base}/openapi.json`,
      instructions_url: `${shareUrl}/llms.txt`,
      instructions_alias_url: `${apiRoot}/llms.txt`,
    },
    agent: {
      first_action: `GET ${apiRoot}/status`,
      command_body: { command: "get_document_info", params: {} },
      write_header: "Idempotency-Key: <stable UUID>",
    },
  };
}

function shareMarkdown(base, status) {
  const shareUrl = `${base}/s/${shareId}`;
  const root = `${base}/v1/shares/${shareId}`;
  return `# Figma CLI share

This is an HTTP/CLI interface to the currently open Figma file. No MCP setup is needed.

- state: \`${status.state}\`
- access: \`${accessMode}\`
- status_url: \`${root}/status\`
- capabilities_url: \`${root}/capabilities\`
- command_url: \`${root}/command\`
- batch_url: \`${root}/batch\`
- instructions: \`${shareUrl}/llms.txt\`

Start:

\`\`\`bash
curl -fsSL '${root}/status'
curl -fsSL '${root}/capabilities'
curl -fsSL -X POST '${root}/command' \\
  -H 'Content-Type: application/json' \\
  -d '{"command":"get_document_info","params":{}}'
\`\`\`

Write example (use a new UUID once, then reuse it only for an identical retry):

\`\`\`bash
curl -fsSL -X POST '${root}/command' \\
  -H 'Content-Type: application/json' \\
  -H 'Idempotency-Key: 00000000-0000-4000-8000-000000000000' \\
  -d '{"command":"set_text_content","params":{"nodeId":"1:2","text":"Updated"}}'
\`\`\`
`;
}

function openApi(base) {
  return {
    openapi: "3.1.0",
    info: { title: "Figma CLI HTTP Gateway", version: "1.0.0", description: "HTTP-only access to a locally connected Figma plugin." },
    servers: [{ url: base }],
    paths: {
      "/s/{share_id}": { get: { summary: "Resolve a capability share", parameters: [{ name: "share_id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Markdown, JSON, or HTML share document" } } } },
      "/s/{share_id}/llms.txt": { get: { summary: "Read the complete share-scoped agent specification", parameters: [{ name: "share_id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Markdown llms.txt specification" } } } },
      "/v1/shares/{share_id}/llms.txt": { get: { summary: "Alias of the share-scoped agent specification", responses: { "200": { description: "Markdown llms.txt specification" } } } },
      "/v1/shares/{share_id}/status": { get: { summary: "Check Figma readiness", responses: { "200": { description: "Readiness state" } } } },
      "/v1/shares/{share_id}/capabilities": { get: { summary: "List command names, modes, and examples", responses: { "200": { description: "Available commands" } } } },
      "/v1/shares/{share_id}/document": { get: { summary: "Read document info", responses: { "200": { description: "Figma document info" } } } },
      "/v1/shares/{share_id}/selection": { get: { summary: "Read current selection", responses: { "200": { description: "Figma selection" } } } },
      "/v1/shares/{share_id}/nodes/{node_id}": { get: { summary: "Read one node", responses: { "200": { description: "Figma node info" } } } },
      "/v1/shares/{share_id}/command": { post: { summary: "Execute one Figma command", parameters: [{ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["command"], properties: { command: { type: "string" }, params: { type: "object" }, timeout_ms: { type: "integer" } } } } } }, responses: { "200": { description: "Command result" }, "428": { description: "Write requires Idempotency-Key" } } } },
      "/v1/shares/{share_id}/batch": { post: { summary: "Execute a sequential command batch", responses: { "200": { description: "Batch results" } } } },
    },
  };
}

function assertShare(pathId) {
  if (pathId !== shareId) throw new GatewayError("not_found", "Share not found.", 404);
}

function commandMeta(command) {
  const meta = COMMANDS[command];
  if (!meta) throw new GatewayError("unknown_command", `Unknown command: ${command}`, 400);
  if (meta.mode === "write" && accessMode !== "write") throw new GatewayError("read_only", "This share does not permit writes.", 403);
  return meta;
}

async function executeCommand(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new GatewayError("invalid_command", "Command must be a JSON object.", 400);
  const command = String(item.command || "");
  const meta = commandMeta(command);
  const timeoutMs = Math.max(1000, Math.min(120000, Number(item.timeout_ms || 30000)));
  const { requestId, result } = await callFigma(command, item.params || {}, { timeoutMs });
  return { ok: true, command, mode: meta.mode, request_id: requestId, result };
}

function fingerprint(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function executeWithIdempotency(req, body, commands, action) {
  const requiresKey = commands.some((name) => commandMeta(name).mode === "write");
  if (!requiresKey) return action();

  const key = String(req.headers["idempotency-key"] || "").trim();
  if (!key) throw new GatewayError("idempotency_key_required", "Write requests require the Idempotency-Key header.", 428);
  if (key.length > 200) throw new GatewayError("invalid_idempotency_key", "Idempotency-Key is too long.", 400);

  const hash = fingerprint(body);
  const cached = idempotencyCache.get(key);
  if (cached) {
    if (cached.hash !== hash) throw new GatewayError("idempotency_conflict", "This Idempotency-Key was already used with a different request body.", 409);
    return { ...cached.response, idempotent_replay: true };
  }

  const response = await action();
  idempotencyCache.set(key, { hash, response, storedAt: Date.now() });
  if (idempotencyCache.size > 1000) {
    const oldest = [...idempotencyCache.entries()].sort((a, b) => a[1].storedAt - b[1].storedAt).slice(0, 100);
    for (const [oldKey] of oldest) idempotencyCache.delete(oldKey);
  }
  return response;
}

async function route(req, res) {
  const base = requestOrigin(req);
  const url = new URL(req.url, base);
  const scopedInstructionsUrl = `${base}/s/${shareId}/llms.txt`;
  const discoveryLink = `<${scopedInstructionsUrl}>; rel="describedby"; type="text/markdown", <${base}/openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"`;

  if (url.pathname.startsWith("/local/control/")) {
    assertLocalControl(req, { requireHeader: req.method !== "OPTIONS" });
    if (req.method === "OPTIONS") {
      res.writeHead(204, controlHeaders(req));
      return res.end();
    }

    if (req.method === "GET" && url.pathname === "/local/control/state") {
      return sendJson(res, 200, await getControlState(), controlHeaders(req));
    }

    if (req.method === "POST" && url.pathname === "/local/control/tunnel") {
      const body = await readJson(req);
      const action = String(body.action || "");
      if (!new Set(["start", "restart", "stop"]).has(action)) {
        throw new GatewayError("invalid_tunnel_action", "action must be start, restart, or stop.", 400);
      }
      await runTunnelControl(action);
      return sendJson(res, 200, await getControlState(), controlHeaders(req));
    }

    if (req.method === "POST" && url.pathname === "/local/control/access") {
      const body = await readJson(req);
      const mode = String(body.mode || "");
      if (mode !== "read" && mode !== "write") {
        throw new GatewayError("invalid_access_mode", "mode must be read or write.", 400);
      }
      accessMode = mode;
      writeTextFile(accessFile, accessMode);
      return sendJson(res, 200, await getControlState(), controlHeaders(req));
    }

    if (req.method === "POST" && url.pathname === "/local/control/share/rotate") {
      shareId = generateShareId();
      writeTextFile(shareFile, shareId);
      idempotencyCache.clear();
      persistShareUrls();
      return sendJson(res, 200, await getControlState(), controlHeaders(req));
    }

    if (req.method === "POST" && url.pathname === "/local/control/stack/repair") {
      const detail = await repairLocalStack();
      const state = await getControlState();
      return sendJson(res, 200, { ...state, repair_detail: detail }, controlHeaders(req));
    }

    throw new GatewayError("not_found", "Route not found.", 404);
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, commonHeaders({ Allow: "GET, POST, OPTIONS" }));
    return res.end();
  }

  if (req.method === "GET" && url.pathname === "/llms.txt") return sendText(res, 200, llmsText(base), "text/markdown; charset=utf-8");
  if (req.method === "GET" && url.pathname === "/openapi.json") return sendJson(res, 200, openApi(base));

  const scopedLlmsMatch = url.pathname.match(/^\/s\/([^/]+)\/llms\.txt\/?$/)
    || url.pathname.match(/^\/v1\/shares\/([^/]+)\/llms\.txt\/?$/);
  if (req.method === "GET" && scopedLlmsMatch) {
    assertShare(scopedLlmsMatch[1]);
    return sendText(res, 200, llmsText(base, shareId), "text/markdown; charset=utf-8", { Link: discoveryLink });
  }

  const shareMatch = url.pathname.match(/^\/s\/([^/]+)(?:\.md)?\/?$/);
  if (req.method === "GET" && shareMatch) {
    assertShare(shareMatch[1].replace(/\.md$/, ""));
    const status = await getStatus();
    const accept = String(req.headers.accept || "");
    if (accept.includes("application/json")) return sendJson(res, 200, shareManifest(base, status), { Link: discoveryLink });
    if (accept.includes("text/html")) {
      return sendText(res, 200, `<!doctype html><html><head><meta charset="utf-8"><title>Figma CLI share</title><link rel="describedby" href="${scopedInstructionsUrl}" type="text/markdown"><link rel="service-desc" href="/openapi.json" type="application/vnd.oai.openapi+json"></head><body><h1>Figma CLI HTTP share</h1><p>No MCP setup is required.</p><p>State: <strong>${status.state}</strong></p><p><a href="${scopedInstructionsUrl}">Agent instructions</a></p><pre>${shareMarkdown(base, status).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</pre></body></html>`, "text/html; charset=utf-8", { Link: discoveryLink });
    }
    return sendText(res, 200, shareMarkdown(base, status), "text/markdown; charset=utf-8", { Link: discoveryLink });
  }

  const apiMatch = url.pathname.match(/^\/v1\/shares\/([^/]+)\/(status|capabilities|document|selection|command|batch)\/?$/);
  if (apiMatch) {
    assertShare(apiMatch[1]);
    const action = apiMatch[2];

    if (req.method === "GET" && action === "status") return sendJson(res, 200, await getStatus(), { Link: discoveryLink });
    if (req.method === "GET" && action === "capabilities") {
      return sendJson(res, 200, {
        access_mode: accessMode,
        command_url: `${base}/v1/shares/${shareId}/command`,
        commands: Object.entries(COMMANDS).map(([name, value]) => ({ name, ...value })),
      }, { Link: discoveryLink });
    }
    if (req.method === "GET" && action === "document") return sendJson(res, 200, await executeCommand({ command: "get_document_info", params: {} }), { Link: discoveryLink });
    if (req.method === "GET" && action === "selection") return sendJson(res, 200, await executeCommand({ command: "get_selection", params: {} }), { Link: discoveryLink });

    if (req.method === "POST" && action === "command") {
      const body = await readJson(req);
      const command = String(body.command || "");
      const response = await executeWithIdempotency(req, body, [command], () => executeCommand(body));
      return sendJson(res, 200, response, { Link: discoveryLink });
    }

    if (req.method === "POST" && action === "batch") {
      const body = await readJson(req);
      if (!Array.isArray(body.commands) || body.commands.length < 1 || body.commands.length > 20) {
        throw new GatewayError("invalid_batch", "commands must contain between 1 and 20 items.", 400);
      }
      const names = body.commands.map((item) => String(item?.command || ""));
      const response = await executeWithIdempotency(req, body, names, async () => {
        const results = [];
        for (const item of body.commands) results.push(await executeCommand(item));
        return { ok: true, count: results.length, results };
      });
      return sendJson(res, 200, response, { Link: discoveryLink });
    }
  }

  const nodeMatch = url.pathname.match(/^\/v1\/shares\/([^/]+)\/nodes\/(.+)$/);
  if (req.method === "GET" && nodeMatch) {
    assertShare(nodeMatch[1]);
    return sendJson(res, 200, await executeCommand({ command: "get_node_info", params: { nodeId: decodeURIComponent(nodeMatch[2]) } }), { Link: discoveryLink });
  }

  if (req.method === "GET" && url.pathname === "/") {
    return sendText(res, 200, "Figma CLI HTTP Gateway\n\nGive an agent a /s/<share_id> URL. See /llms.txt.\n");
  }

  throw new GatewayError("not_found", "Route not found.", 404);
}

const server = http.createServer((req, res) => {
  route(req, res).catch((error) => {
    const gatewayError = error instanceof GatewayError
      ? error
      : new GatewayError("internal_error", error?.message || "Unexpected gateway error.", 500);
    const headers = req.url?.startsWith("/local/control/") && isLoopbackControlRequest(req)
      ? controlHeaders(req)
      : {};
    sendJson(res, gatewayError.httpStatus, {
      ok: false,
      error: gatewayError.code,
      detail: gatewayError.message,
      ...gatewayError.extra,
    }, headers);
  });
});

server.listen(port, host, () => {
  console.log(`Figma CLI HTTP Gateway listening on http://${host}:${port}`);
  console.log(`Share path: /s/${shareId}`);
  console.log(`Internal relay: ${relayUrl} channel=${channel}`);
  console.log(`Access mode: ${accessMode}`);
});
