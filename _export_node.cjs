const WebSocket = require('ws');
const fs = require('fs');

const channel = process.argv[2] || 'figma';
const nodeId  = process.argv[3] || '15:6239';
const scale   = parseFloat(process.argv[4] || '2');
const outFile = process.argv[5] || (process.env.HOME || process.env.USERPROFILE) + '/Downloads/_node_export.png';
const url     = process.argv[6] || 'ws://localhost:3055';

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0; const v = c === 'x' ? r : (r & 0x3 | 0x8); return v.toString(16);
  });
}

console.log('Connecting', url, '| channel', channel, '| node', nodeId, '| scale', scale);
const ws = new WebSocket(url);
let joined = false;

ws.on('open', () => ws.send(JSON.stringify({ type: 'join', channel, id: uuid() })));

ws.on('message', (raw) => {
  let data; try { data = JSON.parse(raw.toString()); } catch { return; }

  if (!joined && data.type === 'system' && typeof data.message === 'string' && data.message.indexOf('Joined channel') !== -1) {
    joined = true;
    const id = uuid();
    ws.send(JSON.stringify({ type: 'message', channel, id, message: { id, command: 'export_node_as_image', params: { nodeId, scale } } }));
    console.log('>>> SENT export_node_as_image');
    return;
  }

  const m = data.message;
  if ((data.type === 'broadcast' || data.type === 'message') && m && typeof m === 'object') {
    if (m.result && m.result.imageData) {
      const buf = Buffer.from(m.result.imageData, 'base64');
      fs.writeFileSync(outFile, buf);
      console.log('SAVED', outFile, '| bytes:', buf.length, '| mime:', m.result.mimeType);
      ws.close(); process.exit(0);
    }
    if (m.error || (m.result && m.result.error)) {
      console.log('PLUGIN ERROR:', JSON.stringify(m.error || m.result.error));
      ws.close(); process.exit(3);
    }
  }
});

ws.on('error', e => { console.log('WS ERROR:', e.message); process.exit(2); });
setTimeout(() => { console.log('TIMEOUT'); process.exit(1); }, 30000);
