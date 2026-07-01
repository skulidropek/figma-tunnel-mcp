const WebSocket = require('ws');
const channel = process.argv[2] || 'figma';
const url = process.argv[3] || 'ws://localhost:3055';
console.log('Connecting to', url);
const ws = new WebSocket(url);

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

let joined = false;

ws.on('open', () => {
  console.log('WS open → joining channel', channel);
  ws.send(JSON.stringify({ type: 'join', channel, id: uuid() }));
});

ws.on('message', (raw) => {
  let data;
  try { data = JSON.parse(raw.toString()); } catch { return; }
  console.log('RECV type=' + data.type + ' :', JSON.stringify(data.message).slice(0, 160));

  if (!joined && data.type === 'system' && typeof data.message === 'string' && data.message.indexOf('Joined channel') !== -1) {
    joined = true;
    const cmdId = uuid();
    ws.send(JSON.stringify({ type: 'message', channel, id: cmdId, message: { id: cmdId, command: 'get_document_info', params: {} } }));
    console.log('>>> SENT command get_document_info');
  }

  // ответ плагина прилетает как broadcast с message.result
  const m = data.message;
  if ((data.type === 'broadcast' || data.type === 'message') && m && typeof m === 'object' && m.result !== undefined) {
    console.log('\n===== FIGMA RESPONDED =====');
    console.log(JSON.stringify(m.result, null, 2).slice(0, 900));
    ws.close();
    process.exit(0);
  }
});

ws.on('error', e => { console.log('WS ERROR:', e.message); process.exit(2); });
setTimeout(() => { console.log('TIMEOUT — нет ответа от плагина'); process.exit(1); }, 15000);
