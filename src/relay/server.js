#!/usr/bin/env bun

const port = Number(process.env.FIGMA_RELAY_PORT || 3055);
const channels = new Map();
const memberships = new WeakMap();

function send(ws, value) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
}

function leave(ws) {
  const channel = memberships.get(ws);
  if (!channel) return;
  const clients = channels.get(channel);
  clients?.delete(ws);
  if (clients?.size === 0) channels.delete(channel);
  memberships.delete(ws);
}

function join(ws, channel, requestId) {
  leave(ws);
  if (!channels.has(channel)) channels.set(channel, new Set());
  channels.get(channel).add(ws);
  memberships.set(ws, channel);
  send(ws, { type: "system", message: `Joined channel: ${channel}`, channel });
  send(ws, {
    type: "system",
    message: { id: requestId, result: `Connected to channel: ${channel}` },
    channel,
  });
}

function broadcast(ws, value) {
  const channel = memberships.get(ws);
  if (!channel || channel !== value.channel) {
    send(ws, { type: "error", message: "Join the channel first." });
    return;
  }
  for (const peer of channels.get(channel) || []) {
    if (peer !== ws) send(peer, value);
  }
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(request, server) {
    if (server.upgrade(request)) return;
    return new Response("Figma internal relay\n", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
  websocket: {
    open(ws) {
      send(ws, { type: "system", message: "Join a channel." });
    },
    message(ws, raw) {
      try {
        const data = JSON.parse(String(raw));
        if (data.type === "join") {
          if (typeof data.channel !== "string" || !data.channel) {
            send(ws, { type: "error", message: "Channel is required." });
            return;
          }
          join(ws, data.channel, data.id);
          return;
        }
        if (data.type === "message") {
          broadcast(ws, {
            type: "broadcast",
            message: data.message,
            sender: "peer",
            channel: data.channel,
          });
          return;
        }
        if (data.type === "progress_update") broadcast(ws, data);
      } catch (error) {
        send(ws, { type: "error", message: "Invalid relay message." });
        console.error(error);
      }
    },
    close(ws) {
      leave(ws);
    },
  },
});

console.log(`Figma internal relay listening on ws://127.0.0.1:${server.port}`);
