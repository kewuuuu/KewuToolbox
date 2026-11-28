const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const PAIRING_PERMISSIONS = ['snapshot:write', 'rules:read'];

function readPairing(directory, rotate = false) {
  const file = path.join(directory, 'plugin-pairing.json');
  let current;
  try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* First pairing. */ }
  if (!rotate && /^[a-f0-9]{64}$/i.test(current?.token || '')) {
    return {token:current.token, permissions:PAIRING_PERMISSIONS, preferredPort:current.preferredPort};
  }
  const result = {token:crypto.randomBytes(32).toString('hex'), permissions:PAIRING_PERMISSIONS, preferredPort:current?.preferredPort};
  fs.mkdirSync(directory, {recursive:true});
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(result), {mode:0o600});
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, {force:true}); }
  return result;
}

function savePreferredPort(directory, port) {
  const pairing = readPairing(directory);
  fs.writeFileSync(path.join(directory, 'plugin-pairing.json'), JSON.stringify({...pairing, preferredPort:port}), {mode:0o600});
}

function allowedOrigin(origin) {
  if (!origin) return true; // Local non-browser clients still require a token.
  try {
    const url = new URL(origin);
    return ['chrome-extension:', 'moz-extension:', 'safari-web-extension:'].includes(url.protocol) && Boolean(url.hostname);
  } catch { return false; }
}

function authorizeBridgeRequest(req, pairing, port) {
  const origin = req.headers.origin || '';
  if (!allowedOrigin(origin)) return {ok:false, status:403, error:'origin_forbidden'};
  if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(String(req.headers.host || '').toLowerCase())) {
    return {ok:false, status:403, error:'host_forbidden'};
  }
  if (req.method === 'OPTIONS') return {ok:true, origin};
  const supplied = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1] || '';
  const actual = pairing.token || '';
  if (supplied.length !== actual.length || !supplied ||
    !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(actual))) {
    return {ok:false, status:401, error:'pairing_required'};
  }
  return {ok:true, origin, permissions:pairing.permissions};
}

module.exports = {readPairing, savePreferredPort, authorizeBridgeRequest, allowedOrigin};
