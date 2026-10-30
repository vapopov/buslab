import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHex, makeRequest, decodeResponse, SERVICE, RX, TX, UART_SERVICE, UART_RX, UART_TX, uartFrames, decodeUart, makeScanRequest, scanAddresses, ResponseAssembler, makeBinaryRequest, makeStageRequest, makeStagedWriteRequest, MAX_WRITE } from '../protocol.mjs';
import { Bridge } from '../transport.mjs';

test('hex input accepts separated, compact and prefixed bytes', () => {
  for (const input of ['A0 01 FF', 'A001FF', '0xA0, 0x01, 0xFF']) assert.deepEqual([...parseHex(input)], [160,1,255]);
  for (const input of ['A', 'GG', '0x', 'AA-01', 'AA '.repeat(MAX_WRITE+1)]) assert.throws(() => parseHex(input));
});
test('exact firmware frame with zero padding and combined read', () => {
  const request = makeRequest(257, '0x50', '10 A0', '18');
  assert.deepEqual([...request.frame], [1,80,2,18,16,160,...Array(14).fill(0)]);
  assert.equal(request.frame.length,20);
});
test('read-only/write-only and bounds', () => {
  assert.equal(makeRequest(1, '08', '', '1').data.length,0);
  assert.equal(makeRequest(1, '77', '00', '0').readLength,0);
  for (const args of [['07','AA','1'],['78','AA','1'],['50','','0'],['50','AA','2048'],['50','AA','1.5'],['50','AA','-1']]) assert.throws(() => makeRequest(1,...args));
});
test('decode strips headers and padding, checks frame and status', () => {
  const req = makeRequest(5,'50','10','2');
  const bytes = Uint8Array.from([5,0,160,60,...Array(16).fill(0)]);
  assert.deepEqual([...decodeResponse(bytes, req).data], [160,60]);
  bytes[1]=2; assert.equal(decodeResponse(bytes, req).data.length,0);
  bytes[1]=99; assert.throws(() => decodeResponse(bytes, req));
  assert.throws(() => decodeResponse(new Uint8Array(19),req));
  bytes[0]=7; assert.throws(() => decodeResponse(bytes,req));
});
function setup(writeHandler, uart = null, emit, mtu = 247) {
  const device = new EventTarget(); device.name='BLE-I2C';
  const tx = new EventTarget();
  tx.startNotifications = async () => tx;
  tx.notify = bytes => {
    // Exercise a DataView with a nonzero offset.
    const storage = new Uint8Array(bytes.length+4); storage.set(bytes,2);
    tx.value = new DataView(storage.buffer,2,bytes.length);
    tx.dispatchEvent(new Event('characteristicvaluechanged'));
  };
  const rx = {writeValueWithResponse: async frame => {
    if (frame[1]===1 && frame[2]===5) { tx.notify(Uint8Array.from([frame[0],0,mtu & 255,mtu >> 8,...Array(16).fill(0)])); return; }
    return writeHandler(frame,tx,device);
  }};
  const service = {getCharacteristic: async uuid => uuid===RX ? rx : uuid===TX ? tx : null};
  device.gatt = { connected:false, connect:async()=>{ device.gatt.connected=true; return {getPrimaryService:async uuid=>{if (uuid === UART_SERVICE) { if (uart) return uart; const e = new Error('Service absent'); e.name = 'NotFoundError'; throw e; } assert.equal(uuid,SERVICE);return service;}}; }, disconnect:()=>{device.gatt.connected=false;device.dispatchEvent(new Event('gattserverdisconnected'));} };
  const bluetooth = {requestDevice:async options=>{ assert.deepEqual(options.optionalServices,[SERVICE, UART_SERVICE]);return device; }};
  return {bridge:new Bridge(bluetooth, emit), device, tx};
}
test('subscribes and receives a notification before write acknowledgement',async()=>{
  const {bridge}=setup(async (frame,tx)=>tx.notify(Uint8Array.from([frame[0],0,0xA0,0x3C,...Array(16).fill(0)])));
  await bridge.connect();
  const result=await bridge.transact(makeRequest(1,'50','10','2'));
  assert.deepEqual([...result.data],[160,60]); assert.equal(bridge.pending,null); bridge.disconnect();
});
test('timeout does not retry writes and requires reconnect',async()=>{
  let writes=0;
  const {bridge}=setup(async()=>{writes++;}); await bridge.connect();
  const req=makeRequest(1,'50','10','2');
  await assert.rejects(bridge.transact(req,10),/No response/);
  assert.equal(writes,1); assert.equal(bridge.tainted,true);
  await assert.rejects(bridge.transact(req),/Reconnect/); bridge.disconnect();
});
test('disconnect rejects pending operation',async()=>{
  const {bridge}=setup(async (frame,tx,device)=>{device.gatt.disconnect();});
  await bridge.connect();
  await assert.rejects(bridge.transact(makeRequest(1,'50','10','2')),/disconnected/);
  assert.equal(bridge.connected,false); bridge.disconnect();
});
test('concurrent requests are rejected; stale response IDs are ignored',async()=>{
  const {bridge,tx}=setup(async()=>{}); await bridge.connect();
  const first=bridge.transact(makeRequest(1,'50','10','1'),500);
  await assert.rejects(bridge.transact(makeRequest(2,'50','10','1')),/Wait/);
  tx.notify(Uint8Array.from([99,0,200,...Array(17).fill(0)]));
  assert.notEqual(bridge.pending,null);
  tx.notify(Uint8Array.from([1,0,160,...Array(17).fill(0)]));
  assert.equal((await first).data[0],160); bridge.disconnect();
});

test('UART frames preserve arbitrary binary data across 19-byte boundaries', () => {
  const bytes = Uint8Array.from({length: 60}, (_, i) => i === 4 ? 0 : i);
  const frames = uartFrames(bytes);
  assert.deepEqual(frames.map(f => f[0]), [19, 19, 19, 3]);
  assert.deepEqual(frames.flatMap(f => [...f.slice(1, 1 + f[0])]), [...bytes]);
  assert.deepEqual([...frames[3].slice(4)], Array(16).fill(0));
  assert.deepEqual(uartFrames(new Uint8Array()), []);
  assert.equal(parseHex('AA '.repeat(30), 4096).length, 30);
});
test('UART notifications decode data and overflow, rejecting malformed frames', () => {
  const frame = new Uint8Array(20); frame.set([0, 3, 65, 0, 255]);
  assert.deepEqual([...decodeUart(frame).data], [65, 0, 255]);
  frame.set([1, 0]); assert.equal(decodeUart(frame).overflow, true);
  assert.throws(() => decodeUart(new Uint8Array(19)));
  frame[0] = 2; assert.throws(() => decodeUart(frame));
  frame.set([0, 19]); assert.throws(() => decodeUart(frame));
});
test('old firmware remains usable for I2C and reports UART unavailable', async () => {
  const {bridge} = setup(async () => {}); await bridge.connect();
  assert.equal(bridge.connected, true); assert.equal(bridge.uartRx, null);
  await assert.rejects(bridge.sendUart(Uint8Array.of(1)), /UART unavailable/);
  bridge.disconnect();
});
test('UART subscriptions, binary sends, independent RX and disconnect cleanup', async () => {
  const sent = [], events = [];
  const uartTx = new EventTarget(); let subscribed = false;
  uartTx.startNotifications = async () => { subscribed = true; };
  const uart = { getCharacteristic: async uuid => uuid === UART_RX ? {writeValueWithResponse: async frame => sent.push(frame)} : uuid === UART_TX ? uartTx : null };
  const {bridge} = setup(async () => {}, uart, (kind, value) => events.push([kind, value]));
  await bridge.connect(); assert.equal(subscribed, true);
  await bridge.sendUart(Uint8Array.from({length: 40}, (_, i) => i));
  assert.deepEqual(sent.map(f => f[0]), [19,19,2]);
  const storage = new Uint8Array(24); storage.set([0,2,65,0], 2);
  uartTx.value = new DataView(storage.buffer, 2, 20);
  uartTx.dispatchEvent(new Event('characteristicvaluechanged'));
  assert.deepEqual([...events.find(e => e[0] === 'uart-data')[1].data], [65,0]);
  bridge.disconnect();
  const count = events.length;
  uartTx.dispatchEvent(new Event('characteristicvaluechanged'));
  assert.equal(events.length, count); assert.equal(bridge.uartRx, null);
});
test('UART partial send failure stops subsequent chunks without retry', async () => {
  let writes = 0;
  const uartTx = new EventTarget(); uartTx.startNotifications = async () => {};
  const uart = {getCharacteristic: async uuid => uuid === UART_RX ? {writeValueWithResponse: async () => { if (++writes === 2) throw new Error('Link lost'); }} : uartTx};
  const {bridge} = setup(async () => {}, uart); await bridge.connect();
  await assert.rejects(bridge.sendUart(new Uint8Array(60)), /Link lost/);
  assert.equal(writes, 2); assert.equal(bridge.uartBusy, false); bridge.disconnect();
});

test('missing UART service explains firmware identity and stale service cache', async () => {
  const {bridge} = setup(async () => {}); await bridge.connect();
  assert.match(bridge.uartUnavailableReason, /BLE-I2C-UART-v2/);
  assert.match(bridge.uartUnavailableReason, /refresh its services/);
  bridge.disconnect();
});
test('UART characteristic discovery failure preserves I2C and reports actual setup error', async () => {
  const error = new Error('RX characteristic missing'); error.name = 'NotFoundError';
  const uart = { getCharacteristic: async () => {throw error;} };
  const {bridge} = setup(async () => {}, uart); await bridge.connect();
  assert.equal(bridge.connected, true); assert.equal(bridge.uartRx, null);
  assert.match(bridge.uartUnavailableReason, /service found, but setup failed/);
  assert.match(bridge.uartUnavailableReason, /RX characteristic missing/);
  bridge.disconnect();
});
test('UART notification subscription failure removes listener and preserves I2C', async () => {
  let received = 0;
  const tx = new EventTarget(); tx.startNotifications = async () => { throw new Error('Subscribe failed'); };
  const uart = {getCharacteristic: async uuid => uuid === UART_RX ? {} : tx};
  const {bridge} = setup(async () => {}, uart, kind => {if (kind === 'uart-data') received++;});
  await bridge.connect();
  assert.equal(bridge.connected, true); assert.equal(bridge.uartTx, null);
  assert.match(bridge.uartUnavailableReason, /Subscribe failed/);
  tx.value = new DataView(new ArrayBuffer(20)); tx.dispatchEvent(new Event('characteristicvaluechanged'));
  assert.equal(received,0); bridge.disconnect();
});
test('I2C firmware timeout and bus-busy replies do not taint transport or block UART', async () => {
  let status = 3, uartWrites = 0;
  const tx = new EventTarget(); tx.startNotifications = async () => {};
  const uart = {getCharacteristic: async uuid => uuid === UART_RX ? {writeValueWithResponse: async () => {uartWrites++;}} : tx};
  const {bridge} = setup(async (frame, notify) => notify.notify(Uint8Array.from([frame[0], status, ...Array(18).fill(0)])), uart);
  await bridge.connect();
  const timeout = await bridge.transact(makeRequest(1,'50','10','2'));
  assert.equal(timeout.status,3); assert.equal(bridge.tainted,false);
  await bridge.sendUart(Uint8Array.of(65)); assert.equal(uartWrites,1);
  status = 4; const busy = await bridge.transact(makeRequest(2,'50','10','2'));
  assert.equal(busy.status,4); assert.match(busy.message,/still busy/);
  status = 0; assert.equal((await bridge.transact(makeRequest(3,'50','10','2'))).status,0);
  bridge.disconnect();
});

test('scan request has dedicated command and decodes 112-bit address bitmap', () => {
  const request=makeScanRequest(258);
  assert.deepEqual([...request.frame],[2,0,255,0,...Array(16).fill(0)]);
  const frame=new Uint8Array(20); frame[0]=2; frame[2]=0x81; frame[3]=1; frame[11]=1; frame[15]=0x80;
  assert.deepEqual(scanAddresses(decodeResponse(frame,request)),[0x08,0x0F,0x10,0x50,0x77]);
  frame.fill(0,2); assert.deepEqual(scanAddresses(decodeResponse(frame,request)),[]);
  frame[1]=1; assert.throws(()=>scanAddresses(decodeResponse(frame,request)),/latest firmware/);
  for(const status of [2,3,4]) {frame[1]=status; assert.throws(()=>scanAddresses(decodeResponse(frame,request)));}
  assert.throws(()=>scanAddresses({status:0,data:new Uint8Array(13)}),/bitmap/);
});
test('scan uses existing transaction channel and leaves normal transactions usable', async () => {
  const {bridge}=setup(async (frame,tx)=>{
    const response=new Uint8Array(20); response[0]=frame[0];
    response[frame[1]===0 ? 11 : 2]=1; tx.notify(response);
  });
  await bridge.connect();
  assert.deepEqual(scanAddresses(await bridge.transact(makeScanRequest(1))),[0x50]);
  assert.equal((await bridge.transact(makeRequest(2,'50','10','1'))).data[0],1);
  bridge.disconnect();
});

function extendedPackets(id, data) {
  const frames = [];
  function frame(kind, value, payload = []) { const b = new Uint8Array(20); b.set([id,kind,value & 255,value >> 8]); b.set(payload,4); return b; }
  frames.push(frame(0x80,data.length));
  for(let offset=0;offset<data.length;offset+=16) frames.push(frame(0x81,offset,data.slice(offset,offset+16)));
  frames.push(frame(0x82,data.length)); return frames;
}
test('extended requests encode bounds without losing any of the 16 command bytes', () => {
  for(const size of [19,255,256,1024,2047]) {
    const command=Uint8Array.from({length:16},(_,i)=>i+1);
    const req=makeBinaryRequest(1,0x50,command,size);
    assert.equal(req.frame[1],0xD0); assert.equal(req.frame[2]&31,16);
    assert.equal(((req.frame[2]>>5)<<8)|req.frame[3],size);
    assert.deepEqual(req.frame.slice(4),command);
  }
  for(const bytes of [[-1],[256],[1.5],new Array(MAX_WRITE+1).fill(1)]) assert.throws(()=>makeBinaryRequest(1,0x20,bytes,0));
  assert.throws(()=>makeBinaryRequest(1,0x20,[],2048));
});
test('large response assembles binary bytes at packet boundaries and maximum length', () => {
  for(const length of [19,32,33,255,256,2047]) {
    const data=Uint8Array.from({length},(_,i)=>(i*29)&255);
    const assembler=new ResponseAssembler(makeBinaryRequest(7,0x20,[3],length));
    const frames=extendedPackets(7,data);
    for(const frame of frames.slice(0,-1)) assert.equal(assembler.push(frame),null);
    assert.deepEqual(assembler.push(frames.at(-1)).data,data);
  }
});
test('missing, duplicate, out-of-order and truncated fragments never succeed', () => {
  const data=new Uint8Array(40), frames=extendedPackets(1,data);
  const make=()=>new ResponseAssembler(makeBinaryRequest(1,0x20,[3],40));
  let a=make(); assert.throws(()=>a.push(frames[1]));
  a=make(); a.push(frames[0]); assert.throws(()=>a.push(frames[0]));
  a=make(); a.push(frames[0]); assert.throws(()=>a.push(frames[2]));
  a=make(); a.push(frames[0]); a.push(frames[1]); assert.throws(()=>a.push(frames[1]));
  a=make(); a.push(frames[0]); a.push(frames[1]); assert.throws(()=>a.push(frames.at(-1)));
  a=make(); const bad=frames[0].slice(); bad[2]=39; assert.throws(()=>a.push(bad));
});
test('fragmented BLE transaction waits for end marker and does not repeat I2C command', async () => {
  let writes=0;
  const data=Uint8Array.from({length:100},(_,i)=>i);
  const {bridge}=setup(async(frame,tx)=>{writes++;for(const packet of extendedPackets(frame[0],data))tx.notify(packet);});
  await bridge.connect();
  assert.deepEqual((await bridge.transact(makeBinaryRequest(1,0x20,[9],100))).data,data);
  assert.equal(writes,1); bridge.disconnect();
});
test('fragment loss times out, taints connection and never returns partial bytes', async () => {
  const {bridge}=setup(async(frame,tx)=>{const frames=extendedPackets(frame[0],new Uint8Array(40));tx.notify(frames[0]);tx.notify(frames[1]);});
  await bridge.connect();
  await assert.rejects(bridge.transact(makeBinaryRequest(1,0x20,[9],40),10),/No response/);
  assert.equal(bridge.tainted,true); bridge.disconnect();
});

test('64 payload bytes plus TPS register framing become one buffered I2C request', () => {
  const bytes=Uint8Array.from([9,64,...Array.from({length:64},(_,i)=>i)]);
  const request=makeBinaryRequest(3,0x20,bytes,65);
  assert.equal(request.upload,true);assert.equal(request.extended,true);
  assert.deepEqual([...request.frames[0].slice(0,9)],[3,1,0,0x20,66,0,65,0,0]);
  const data=request.frames.slice(1,-1).flatMap((f,index)=>{assert.equal(f[3]|f[4]<<8,index*239);return [...f.slice(5,5+Math.min(239,66-index*239))];});
  assert.deepEqual(data,[...bytes]);assert.deepEqual([...request.frame.slice(0,3)],[3,1,2]);
});
test('staging and commit commands separate file upload from physical I2C execution', () => {
  const stage=makeStageRequest(1,new Uint8Array(11392));
  assert.deepEqual([...stage.frames[0].slice(0,9)],[1,1,0,0,128,44,0,0,1]);
  assert.equal(stage.data.length,11392);assert.equal(stage.extended,false);
  assert.deepEqual([...makeStagedWriteRequest(2,0x30).frame.slice(0,4)],[2,1,3,0x30]);
  assert.throws(()=>makeStageRequest(1,new Uint8Array(MAX_WRITE+1)));
});
test('buffered transfer sends all BLE frames but awaits only the committed I2C result', async()=>{
  const writes=[];
  const {bridge}=setup(async(frame,tx)=>{writes.push(frame.slice());if(frame[1]===1&&frame[2]===2)tx.notify(Uint8Array.from([frame[0],0,...Array(18).fill(0)]));});
  await bridge.connect();const request=makeBinaryRequest(1,0x20,new Uint8Array(66),0);
  assert.equal((await bridge.transact(request)).status,0);assert.equal(writes.length,request.frames.length);bridge.disconnect();
});
test('upload rejected by old firmware stops immediately before remaining fragments',async()=>{
  let writes=0;const {bridge}=setup(async(frame,tx)=>{writes++;tx.notify(Uint8Array.from([frame[0],1,...Array(18).fill(0)]));});
  await bridge.connect();const result=await bridge.transact(makeStageRequest(1,new Uint8Array(66)));
  assert.equal(writes,1);assert.match(result.message,/updated firmware/);bridge.disconnect();
});
test('cancelled buffering sends abort instead of commit and does not taint connection',async()=>{
  const writes=[];let bridge;
  ({bridge}=setup(async(frame,tx)=>{writes.push(frame[2]);if(frame[2]===1)bridge.cancelPendingUpload();if(frame[2]===4)tx.notify(Uint8Array.from([frame[0],0,...Array(18).fill(0)]));}));
  await bridge.connect();await assert.rejects(bridge.transact(makeStageRequest(1,new Uint8Array(66))),/Upload stopped/);
  assert.deepEqual(writes,[0,1,4]);assert.equal(bridge.tainted,false);bridge.disconnect();
});

test('aborting a buffered write/read discards expected read fragments without tainting',async()=>{
  let bridge;const ops=[];
  ({bridge}=setup(async(frame,tx)=>{ops.push(frame[2]);if(frame[2]===1)bridge.cancelPendingUpload();if(frame[2]===4)tx.notify(Uint8Array.from([frame[0],0,...Array(18).fill(0)]));}));
  await bridge.connect();await assert.rejects(bridge.transact(makeBinaryRequest(1,0x20,new Uint8Array(66),65)),/Upload stopped/);
  assert.deepEqual(ops,[0,1,4]);assert.equal(bridge.tainted,false);bridge.disconnect();
});

test('all upload data writes use 244 bytes and reconstruct 14 KiB exactly', async () => {
  const data = Uint8Array.from({length:14336},(_,i)=>i & 255);
  const received=[]; let count=0;
  const {bridge}=setup(async(frame,tx)=>{
    if(frame[2]===1) {
      count++; assert.equal(frame.length,244);
      assert.equal(frame[3]|frame[4]<<8,received.length);
      received.push(...frame.slice(5,5+Math.min(239,data.length-received.length)));
    }
    if(frame[2]===2) tx.notify(Uint8Array.from([42,0,...Array(18).fill(0)]));
  });
  await bridge.connect(); await bridge.transact(makeStageRequest(42,data));
  assert.equal(count,60); assert.deepEqual(received,[...data]); bridge.disconnect();
});
test('failed 244-byte write never retries using smaller packets', async () => {
  const sizes=[];
  const {bridge}=setup(async frame=>{
    sizes.push(frame.length);
    if(frame.length===244) throw new DOMException('Too large','NetworkError');
  });
  await bridge.connect();
  await assert.rejects(bridge.transact(makeStageRequest(1,new Uint8Array(500))),/244-byte acknowledged upload failed/);
  assert.deepEqual(sizes,[20,244]); assert.equal(bridge.tainted,true); bridge.disconnect();
});

test('connection errors identify the failing notification step', async () => {
  const {bridge,tx} = setup(() => {});
  tx.startNotifications = async () => {throw new DOMException('GATT operation failed for unknown reason.','NetworkError');};
  await assert.rejects(bridge.connect(), /enabling I²C notifications: GATT operation failed/);
  assert.equal(bridge.connected,false);
});

test('reports small MTU and keeps 244-byte application writes for long-write transport', async () => {
  const events=[]; const sizes=[];
  const {bridge}=setup(async(frame,tx)=>{
    sizes.push(frame.length);
    if(frame[2]===2) tx.notify(Uint8Array.from([frame[0],0,...Array(18).fill(0)]));
  },null,(kind,value)=>{if(kind==='upload-link') events.push(value);},185);
  await bridge.connect(); await bridge.transact(makeStageRequest(9,new Uint8Array(500)));
  assert.deepEqual(events,[{mtu:185,packetSize:244,longWrite:true}]);
  assert.deepEqual(sizes,[20,244,244,244,20]); bridge.disconnect();
});
