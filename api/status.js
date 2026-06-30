const net = require('net');
const dgram = require('dgram');

const DEFAULT_HOST = 'HorizonMC-1.aternos.me';
const DEFAULT_PORT = 56489;
const TIMEOUT_MS = 9000;
const BEDROCK_MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');

function writeVarInt(value) {
  const out = [];
  value = Number(value) >>> 0;
  do {
    let temp = value & 0x7f;
    value >>>= 7;
    if (value !== 0) temp |= 0x80;
    out.push(temp);
  } while (value !== 0);
  return Buffer.from(out);
}
function readVarInt(buffer, offset = 0) {
  let numRead = 0;
  let result = 0;
  let read;
  do {
    if (offset + numRead >= buffer.length) return null;
    read = buffer[offset + numRead];
    const value = read & 0x7f;
    result |= value << (7 * numRead);
    numRead++;
    if (numRead > 5) throw new Error('VarInt is too big');
  } while ((read & 0x80) !== 0);
  return { value: result, size: numRead };
}
function writeString(value) {
  const body = Buffer.from(String(value), 'utf8');
  return Buffer.concat([writeVarInt(body.length), body]);
}
function makePacket(parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([writeVarInt(body.length), body]);
}
function makeHandshake(host, port) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(Number(port));
  return makePacket([
    writeVarInt(0x00),
    writeVarInt(763),
    writeString(host),
    portBuf,
    writeVarInt(1)
  ]);
}
function parseJavaStatusResponse(buffer) {
  const packetLength = readVarInt(buffer, 0);
  if (!packetLength) throw new Error('Incomplete packet length');
  let offset = packetLength.size;
  const packetId = readVarInt(buffer, offset);
  if (!packetId) throw new Error('Incomplete packet id');
  offset += packetId.size;
  if (packetId.value !== 0) throw new Error('Unexpected packet id');
  const jsonLength = readVarInt(buffer, offset);
  if (!jsonLength) throw new Error('Incomplete json length');
  offset += jsonLength.size;
  const end = offset + jsonLength.value;
  if (buffer.length < end) throw new Error('Incomplete json body');
  return JSON.parse(buffer.slice(offset, end).toString('utf8'));
}
function pingJava(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port: Number(port) });
    const chunks = [];
    let done = false;
    function finish(err, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      err ? reject(err) : resolve(result);
    }
    const timer = setTimeout(() => finish(new Error('Java ping timed out')), TIMEOUT_MS);
    socket.on('connect', () => {
      socket.write(makeHandshake(host, port));
      socket.write(makePacket([writeVarInt(0x00)]));
    });
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      try {
        const raw = parseJavaStatusResponse(buffer);
        const players = raw.players || {};
        const version = raw.version || {};
        finish(null, {
          online: true,
          edition: 'Java',
          players: { online: Number(players.online || 0), max: Number(players.max || 0) },
          version: version.name || '',
          latency: null
        });
      } catch (err) {
        if (!/Incomplete/.test(err.message)) finish(err);
      }
    });
    socket.on('error', (err) => finish(err));
  });
}
function pingBedrock(host, port) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let done = false;
    const time = BigInt(Date.now());
    const packet = Buffer.alloc(1 + 8 + BEDROCK_MAGIC.length);
    packet[0] = 0x01;
    packet.writeBigInt64BE(time, 1);
    BEDROCK_MAGIC.copy(packet, 9);
    function finish(err, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch (_) {}
      err ? reject(err) : resolve(result);
    }
    const timer = setTimeout(() => finish(new Error('Bedrock ping timed out')), TIMEOUT_MS);
    socket.on('message', (msg) => {
      try {
        const text = msg.toString('utf8');
        const start = text.indexOf('MCPE;');
        if (start === -1) throw new Error('Bad Bedrock pong');
        const parts = text.slice(start).split(';');
        const version = parts[3] || '';
        const online = Number(parts[4] || 0);
        const max = Number(parts[5] || 0);
        finish(null, {
          online: true,
          edition: 'Bedrock',
          players: { online, max },
          version,
          latency: null
        });
      } catch (err) { finish(err); }
    });
    socket.on('error', (err) => finish(err));
    socket.send(packet, Number(port), host, (err) => { if (err) finish(err); });
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Access-Control-Allow-Origin', '*');
  const host = String((req.query && req.query.host) || DEFAULT_HOST).replace(/[^a-zA-Z0-9.-]/g, '') || DEFAULT_HOST;
  const port = Number((req.query && req.query.port) || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    res.status(400).json({ online: false, error: 'Invalid port' });
    return;
  }
  const errors = [];
  try {
    const result = await pingJava(host, port);
    res.status(200).json(result);
    return;
  } catch (err) { errors.push('Java: ' + (err && err.message ? err.message : 'failed')); }
  try {
    const result = await pingBedrock(host, port);
    res.status(200).json(result);
    return;
  } catch (err) { errors.push('Bedrock: ' + (err && err.message ? err.message : 'failed')); }
  res.status(200).json({
    online: false,
    edition: 'Unknown',
    players: { online: 0, max: 0 },
    error: errors.join(' | ') || 'Server did not respond'
  });
};
