import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const DIR = dirname(fileURLToPath(import.meta.url));
const PORT = 5173;

// leitura/simulação: um provedor. transmissão: um. confirmação: os outros dois.
const READ = 'https://sui-rpc.publicnode.com';
const BROADCAST = 'https://sui-rpc.publicnode.com';
const CONFIRM = ['https://rpc-mainnet.suiscan.xyz', 'https://sui-mainnet-endpoint.blockvision.org'];

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const host = (u) => new URL(u).host;

async function rpc(url, method, params) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return r.json();
}

const read = async (req) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
};

http.createServer(async (req, res) => {
  const json = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));

  // proxy de leitura/simulação
  if (req.method === 'POST' && req.url === '/rpc') {
    try {
      const up = await fetch(READ, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: await read(req),
      });
      res.writeHead(up.status, { 'Content-Type': 'application/json' }).end(await up.text());
    } catch (e) { json(502, { error: { message: String(e) } }); }
    return;
  }

  // transmitir e confirmar em provedores independentes
  if (req.method === 'POST' && req.url === '/broadcast') {
    try {
      const { txBytes, signature } = JSON.parse((await read(req)).toString());
      const out = await rpc(BROADCAST, 'sui_executeTransactionBlock',
        [txBytes, [signature], { showEffects: true, showBalanceChanges: true }, 'WaitForLocalExecution']);
      if (out.error) return json(200, { error: out.error });

      const digest = out.result?.digest;
      const st = out.result?.effects?.status;
      console.log(`[broadcast] ${digest} -> ${st?.status}`);

      const confirmations = [];
      for (const url of CONFIRM) {
        let status = 'sem resposta';
        for (let i = 0; i < 8 && status === 'sem resposta'; i++) {
          try {
            const q = await rpc(url, 'sui_getTransactionBlock', [digest, { showEffects: true }]);
            if (q.result?.effects?.status?.status) status = q.result.effects.status.status;
            else await new Promise((r) => setTimeout(r, 1500));
          } catch { await new Promise((r) => setTimeout(r, 1500)); }
        }
        confirmations.push({ host: host(url), status });
        console.log(`[confirm] ${host(url)} -> ${status}`);
      }
      return json(200, { digest, status: st?.status, err: st?.error, via: host(BROADCAST), confirmations });
    } catch (e) { return json(500, { error: { message: String(e) } }); }
  }

  let path = req.url.split('?')[0];
  if (path === '/' || path === '') path = '/index.html';
  const ext = path.slice(path.lastIndexOf('.'));
  if (!TYPES[ext]) { res.writeHead(404).end('não encontrado'); return; }
  try {
    const buf = await readFile(join(DIR, path));
    res.writeHead(200, { 'Content-Type': TYPES[ext] }).end(buf);
  } catch { res.writeHead(404).end('não encontrado'); }
}).listen(PORT, '127.0.0.1', async () => {
  const b = await readFile(join(DIR, 'bundle.js')).catch(() => null);
  console.log(`\n  http://localhost:${PORT}`);
  if (b) console.log(`  SHA-256 do bundle: ${createHash('sha256').update(b).digest('hex')}`);
  console.log(`  leitura ${host(READ)} | transmissão ${host(BROADCAST)} | confirmação ${CONFIRM.map(host).join(', ')}\n`);
});
