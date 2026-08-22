#!/usr/bin/env node

import crypto from "node:crypto";

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const value = process.argv.find((item) => item.startsWith(prefix));
  return value ? value.slice(prefix.length) : fallback;
}
const server = arg("server", "ws://127.0.0.1:3055");
const channel = arg("channel", "figma");
const timeoutMs = Number(arg("timeout", "3500"));
const jsonOnly = process.argv.includes("--json");
const requestId = crypto.randomUUID();

let joined = false;
let finished = false;
let socket;

function finish(state, detail, extra = {}) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  try { socket?.close(); } catch {}

  const result = {
    state,
    ready: state === "ready",
    detail,
    checkedAt: new Date().toISOString(),
    relayUrl: server,
    channel,
    ...extra,
  };

  if (jsonOnly) console.log(JSON.stringify(result));
  else console.log(`${state}: ${detail}`);

  process.exitCode = state === "ready" ? 0 : state === "plugin_offline" ? 2 : 3;
}

const timer = setTimeout(() => {
  if (joined) {
    finish("plugin_offline", "Relay accepted the channel, but the Figma plugin did not answer get_document_info.");
  } else {
    finish("relay_offline", "Relay did not confirm the channel before timeout.");
  }
}, timeoutMs);

try {
  socket = new WebSocket(server);
} catch (error) {
  finish("relay_offline", error.message);
}

if (socket) {
  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ type: "join", channel, id: crypto.randomUUID() }));
  });

  socket.addEventListener("error", (error) => {
    finish("relay_offline", error.message || `Cannot connect to ${server}.`);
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
        message: { id: requestId, command: "get_document_info", params: {} },
      }));
      return;
    }

    const message = data.message;
    if (!message || typeof message !== "object" || message.id !== requestId) return;
    if (message.error) {
      finish("plugin_error", String(message.error));
      return;
    }
    if (message.result === undefined || message.result === `Connected to channel: ${channel}`) return;

    const document = message.result && typeof message.result === "object"
      ? {
          id: message.result.id ?? message.result.document?.id ?? null,
          name: message.result.name ?? message.result.document?.name ?? null,
        }
      : null;
    finish("ready", "Figma plugin answered get_document_info.", { document });
  });
}
