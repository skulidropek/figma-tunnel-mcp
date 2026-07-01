const WebSocket = require('ws');
const fs = require('fs');
const channel = process.argv[2] || 'figma';
const nodeId  = process.argv[3] || '15:6239';
const scale   = parseFloat(process.argv[4] || '1');
const url     = 'ws://localhost:3055';

function uuid(){return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,c=>{const r=Math.random()*16|0;const v=c==='x'?r:(r&0x3|0x8);return v.toString(16);});}

const t0 = Date.now();
const ws = new WebSocket(url);
let joined = false;
ws.on('open', () => ws.send(JSON.stringify({ type:'join', channel, id: uuid() })));
ws.on('message', raw => {
  let d; try { d = JSON.parse(raw.toString()); } catch { return; }
  if (!joined && d.type==='system' && typeof d.message==='string' && d.message.indexOf('Joined channel')!==-1) {
    joined = true;
    const id = uuid();
    console.log(`[+${Date.now()-t0}ms] joined "${channel}" → sending export_node_as_image {nodeId:"${nodeId}", scale:${scale}}`);
    ws.send(JSON.stringify({ type:'message', channel, id, message:{ id, command:'export_node_as_image', params:{ nodeId, scale } } }));
    return;
  }
  const m = d.message;
  if ((d.type==='broadcast'||d.type==='message') && m && typeof m==='object' && m.result && m.result.imageData) {
    const b64 = m.result.imageData;
    const bytes = Buffer.from(b64, 'base64').length;
    console.log(`[+${Date.now()-t0}ms] RESPONSE ok:`);
    console.log('   nodeId  :', m.result.nodeId);
    console.log('   mimeType:', m.result.mimeType);
    console.log('   scale   :', m.result.scale);
    console.log('   base64  :', b64.length, 'chars →', bytes, 'bytes PNG');
    console.log('   preview :', b64.slice(0, 48) + '...');
    ws.close(); process.exit(0);
  }
});
ws.on('error', e => { console.log('WS ERROR', e.message); process.exit(2); });
setTimeout(()=>{ console.log(`[+${Date.now()-t0}ms] TIMEOUT — плагин не ответил`); process.exit(1); }, 30000);
