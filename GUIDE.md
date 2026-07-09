# Guide: talking to Figma from your scripts

The bridge lets any script read/render Figma **without the MCP server** — you just
send JSON over a WebSocket. This guide shows the ready-made CLIs and how to wire the
bridge into your own code.

```
your script  ──ws──►  relay (:3055)  ──ws──►  Figma plugin  ──►  Figma
             ◄─ JSON ─┘                ◄─ JSON ─┘
```

- **Channel** is always `figma`.
- **Endpoint**: local `ws://localhost:3055`, or a tunnel `wss://<host>` (the current tunnel
  host is in `tunnel-url.txt`, written by `figma-mcp-up.ps1`).

## 0. Make sure the stack is up (Windows host)

```powershell
powershell -ExecutionPolicy Bypass -File figma-mcp-up.ps1
```
Starts relay + tunnel + background Figma (only what's missing) and prints the URL.
Run the Figma plugin once after a fresh Figma launch (Plugins → Development → Cursor MCP Plugin).

> The plugin's render is suspended when Figma is fully in the background, so an export
> may time out. Bring Figma to the front for a second and it reconnects/renders.

## 1. Ready-made CLIs (no code to write)

**Render nodes to PNG files** (`figma-save.mjs`):
```bash
node figma-save.mjs 15-6239 351-5563                     # local, -> ./15-6239.png etc.
node figma-save.mjs --out=shots --scale=2 351-5563       # options
node figma-save.mjs --server=<host>.trycloudflare.com 351-5563   # via tunnel
```

**Read data to JSON files** (`figma-cmd.mjs`):
```bash
node figma-cmd.mjs get_document_info                                  # -> stdout
node figma-cmd.mjs get_node_info --params='{"nodeId":"351:5563"}' --out=out/banner.json
node figma-cmd.mjs --batch=requests.json                             # many at once
```

Node ids may be `351:5563` or the URL form `351-5563` (from `?node-id=351-5563`).
Both CLIs take `--server=<host|ws-url>` (bare host → `wss://host`), `--channel=` (default `figma`).

## 2. Call it from your own script (Node 22+ / Bun, zero deps)

Global `WebSocket` + `crypto.randomUUID()` are built in. Drop this helper in:

```js
async function figmaCall(url, command, params = {}, channel = "figma", timeoutMs = 30000) {
  const ws = new WebSocket(url);
  const reqId = crypto.randomUUID();
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.send(JSON.stringify({ type: "join", channel, id: crypto.randomUUID() }));

  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error("timeout")); }, timeoutMs);
    let joined = false;
    ws.onmessage = (ev) => {
      const d = JSON.parse(ev.data);
      if (!joined && typeof d.message === "string" && d.message.includes("Joined channel")) {
        joined = true;
        ws.send(JSON.stringify({ type: "message", channel, id: reqId,
                                 message: { id: reqId, command, params } }));
        return;
      }
      const m = d.message;
      if (m && typeof m === "object" && m.id === reqId && (m.result !== undefined || m.error)) {
        clearTimeout(timer); ws.close();
        if (m.error) reject(new Error(typeof m.error === "string" ? m.error : JSON.stringify(m.error)));
        else resolve(m.result);
      }
    };
  });
}

// examples
const doc    = await figmaCall("ws://localhost:3055", "get_document_info");
const banner = await figmaCall("ws://localhost:3055", "get_node_info", { nodeId: "351:5563" });
const png    = await figmaCall("ws://localhost:3055", "export_node_as_image", { nodeId: "351:5563", scale: 2 });
// png.imageData is base64:  require("fs").writeFileSync("banner.png", Buffer.from(png.imageData, "base64"));
```

Through the tunnel, just swap the URL:
```js
const host = require("fs").readFileSync("tunnel-url.txt","utf8").trim().replace(/^https/,"wss");
const doc  = await figmaCall(host, "get_document_info");
```

## 3. The wire protocol (any language)

1. Open a WebSocket to `ws://localhost:3055` (or `wss://<tunnel-host>`).
2. Join:  `{"type":"join","channel":"figma","id":"<uuid>"}`
   → you get back a system message containing `"Joined channel: figma"`.
3. Send a command:
   `{"type":"message","channel":"figma","id":"<uuid>","message":{"id":"<uuid>","command":"get_node_info","params":{"nodeId":"351:5563"}}}`
4. The plugin's reply is broadcast back to you as:
   `{"type":"broadcast","message":{"id":"<same uuid>","result": ... }}`  (or `{...,"error":"..."}`)
   Match on `message.id`.

## 4. Commands

Read: `get_document_info`, `get_pages_info {includeTopLevelChildren?}`, `get_selection`, `get_node_info {nodeId}`, `get_nodes_info {nodeIds}`,
`read_my_design`, `get_styles`, `get_local_components`, `get_annotations`,
`scan_text_nodes {nodeId}`, `scan_nodes_by_types {nodeId,types}`, `get_reactions {nodeIds}`,
`scan_all_pages_by_types {types}`, `get_instance_overrides`.

Render: `export_node_as_image {nodeId, scale}` → `{ imageData: <base64 png>, mimeType }`.

Write (mutations): `create_rectangle`, `create_frame`, `create_text`, `set_fill_color`,
`set_stroke_color`, `move_node`, `resize_node`, `delete_node`, `clone_node`,
`set_text_content`, `set_corner_radius`, `set_layout_mode`, `set_padding`, `set_axis_align`,
`set_item_spacing`, `create_component_instance`, `set_selections`, and more —
see the `case "..."` list in `src/cursor_mcp_plugin/code.js`.

## 5. Gotchas

- **Channel is `figma`.** If a call times out, the plugin is probably disconnected
  (Figma fully backgrounded) — bring Figma to the front briefly, then retry.
- **Tunnel URL is ephemeral** — it changes each time the quick tunnel is (re)started.
  Always read the current one from `tunnel-url.txt`.
- The plugin renders **inside Figma**, so `export_node_as_image` is not subject to the
  REST `/v1/images` rate limit (429).
