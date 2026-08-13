import { getWallets } from '@wallet-standard/app';
import { SuiClient } from '@mysten/sui/client';
import { Transaction } from '@mysten/sui/transactions';
import { toBase64, fromBase64 } from '@mysten/sui/utils';
import { verifyTxBytes, verifyEffects, PINNED, quote, floorOf } from './verify.js';
import { vaultState, findReceipts } from './chain.js';

const CHAIN = 'sui:mainnet';
const client = new SuiClient({ url: location.origin + '/rpc' });
const $ = (id) => document.getElementById(id);

// --- saída: nunca innerHTML com dado externo ---
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
function say(msg, cls) {
  $('log').appendChild(el('div', cls, msg));
  $('log').scrollTop = $('log').scrollHeight;
}
function checklist(target, checks) {
  const box = $(target); box.replaceChildren();
  for (const c of checks) {
    const row = el('div', 'chk ' + (c.ok ? 'ok' : 'err'));
    row.appendChild(el('span', 'mark', c.ok ? '✓' : '✗'));
    row.appendChild(el('span', null, c.name));
    if (c.detail) row.appendChild(el('span', 'detail', ' — ' + c.detail));
    box.appendChild(row);
  }
}
const fmtVT = (n) => (Number(n) / 1e9).toLocaleString('pt-BR', { minimumFractionDigits: 9 });
const fmtDEEP = (n) => (Number(n) / 1e6).toLocaleString('pt-BR', { minimumFractionDigits: 6 });

let wallet = null, account = null, frozen = null, epoch = null, state = null, queue = [];

// ---------------- 1. carteira ----------------
function suiWallets() {
  return getWallets().get().filter((w) =>
    w.features['standard:connect'] &&
    (w.features['sui:signTransaction'] || w.features['sui:signTransactionBlock']));
}

async function connect() {
  const list = suiWallets();
  if (!list.length) { say('Nenhuma carteira Sui detectada neste navegador.', 'err'); return; }
  wallet = list[0];
  const out = await wallet.features['standard:connect'].connect();
  const accounts = out?.accounts?.length ? out.accounts : wallet.accounts;
  if (!accounts?.length) { say('A carteira não devolveu conta.', 'err'); return; }
  account = accounts[0];

  if (!account.chains?.includes(CHAIN)) {
    say(`Conta não está em ${CHAIN} (está em: ${account.chains?.join(', ') || 'desconhecida'}). Abortado.`, 'err');
    account = null; return;
  }
  $('walletRow').replaceChildren(el('span', 'ok', `✓ ${wallet.name} — ${CHAIN}`));
  $('acct').replaceChildren(el('code', null, account.address));
  say(`Conectado: ${account.address}`, 'ok');
  await scan();
}

// ---------------- 2. achar recibos ----------------
async function scan() {
  try {
    say('Lendo o estado do cofre…');
    state = await vaultState(client);
    say(`Cofre: ${fmtDEEP(state.finalAssets)} DEEP para ${fmtVT(state.vtSupply)} VT em circulação.`);

    say('Procurando recibos desta conta no farm…');
    queue = await findReceipts(client, account.address);
    if (!queue.length) {
      say('Nenhum recibo com saldo nesta conta. Se você tinha posição, ela já foi resgatada.', 'warn');
      return;
    }
    const total = queue.reduce((a, r) => a + quote(r.shares, state.finalAssets, state.vtSupply), 0n);
    say(`${queue.length} recibo(s) encontrado(s) — total ${fmtDEEP(total)} DEEP.`, 'ok');
    await prepare(queue[0]);
  } catch (e) { say('Erro na leitura: ' + e.message, 'err'); }
}

// ---------------- 3. congelar + verificar ----------------
async function prepare(rcpt) {
  try {
    const floor = floorOf(rcpt.shares, state.finalAssets, state.vtSupply);
    say(`\nRecibo ${rcpt.id.slice(0, 14)}… → ${fmtVT(rcpt.shares)} VT`, 'ok');
    say(`Cota calculada: ${fmtDEEP(quote(rcpt.shares, state.finalAssets, state.vtSupply))} DEEP`);
    say(`Piso da transação: ${fmtDEEP(floor)} DEEP (aborta se pagar menos).`);

    epoch = Number((await client.getLatestSuiSystemState()).epoch);

    const tx = new Transaction();
    tx.setSender(account.address);
    tx.setGasBudget(Number(PINNED.MAX_GAS));
    tx.setExpiration({ Epoch: epoch + 1 });
    // 0) farm devolve o saldo em VT deste recibo
    const [vt] = tx.moveCall({
      target: `${PINNED.FARM_PKG}::unstake::unstake`, typeArguments: [PINNED.VT],
      arguments: [tx.object(PINNED.FARM), tx.object(rcpt.id), tx.pure.u64(rcpt.shares),
                  tx.object(PINNED.FARM_VER), tx.object(PINNED.CLOCK)],
    });
    // 1) cofre em wind-down troca o VT pela cota final em DEEP, sem passar pela Navi
    const [deep] = tx.moveCall({
      target: `${PINNED.KRIYA_PKG}::navi_wind_down::withdraw_v2`, typeArguments: [PINNED.DEEP, PINNED.VT],
      arguments: [tx.object(PINNED.VAULT), vt, tx.pure.u64(floor)],
    });
    // 2-3) vira moeda e vai para a própria conta
    const coin = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [PINNED.DEEP], arguments: [deep] });
    tx.transferObjects([coin], tx.pure.address(account.address));

    // CONGELADO: a partir daqui nada reconstrói a transação
    const bytes = await tx.build({ client });
    frozen = { bytes, b64: toBase64(bytes), rcpt, floor };
    say(`Bytes congelados (${bytes.length} bytes). Nada será reconstruído.`, 'ok');

    const v = verifyTxBytes(bytes, {
      signer: account.address, epoch,
      shares: rcpt.shares, finalAssets: state.finalAssets, vtSupply: state.vtSupply,
    });
    checklist('vchecks', v.checks);
    $('vCard').classList.remove('hide');
    if (!v.ok) { say('Verificação estrutural FALHOU. Não assine.', 'err'); return; }
    say('Verificação estrutural passou.', 'ok');

    say('Simulando exatamente estes bytes…');
    const fx = await client.dryRunTransactionBlock({ transactionBlock: bytes });
    const ve = verifyEffects(fx, { signer: account.address, floor });
    checklist('echecks', ve.checks);
    $('eCard').classList.remove('hide');
    if (!ve.ok) { say('Perfil de efeitos inesperado. Não assine.', 'err'); return; }

    const got = (fx.balanceChanges ?? []).find((b) => b.coinType === PINNED.DEEP);
    if (got) say(`A simulação devolve ${fmtDEEP(got.amount)} DEEP para esta conta.`, 'ok');
    say('Simulação e efeitos conferem. Pronto para assinar.', 'ok');
    $('sign').disabled = false;
    $('txCard').classList.remove('hide');
  } catch (e) { say('Erro no preparo: ' + e.message, 'err'); }
}

// ---------------- 4. assinar, comparar, transmitir ----------------
async function signAndSend() {
  $('sign').disabled = true;
  try {
    const f = wallet.features['sui:signTransaction'] ? 'sui:signTransaction' : 'sui:signTransactionBlock';
    const method = f === 'sui:signTransaction' ? 'signTransaction' : 'signTransactionBlock';
    say('Pedindo APENAS a assinatura à carteira (sem executar)…');
    const signed = await wallet.features[f][method](
      f === 'sui:signTransaction'
        ? { transaction: Transaction.from(frozen.bytes), account, chain: CHAIN }
        : { transactionBlock: Transaction.from(frozen.bytes), account, chain: CHAIN });

    const back = signed.bytes ?? signed.transactionBlockBytes;
    if (back !== frozen.b64) {
      say('ABORTADO: os bytes devolvidos pela carteira diferem dos verificados.', 'err');
      const a = fromBase64(back);
      say(`  verificados: ${frozen.bytes.length} bytes | devolvidos: ${a.length} bytes`, 'err');
      return;
    }
    say('Bytes devolvidos são idênticos aos verificados.', 'ok');

    say('Transmitindo…');
    const res = await fetch('/broadcast', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ txBytes: frozen.b64, signature: signed.signature }),
    }).then((r) => r.json());

    if (res.error) { say('Falha na transmissão: ' + JSON.stringify(res.error).slice(0, 200), 'err'); return; }

    checklist('bchecks', [
      { name: `execução (${res.via})`, ok: res.status === 'success', detail: res.status + (res.err ? ' — ' + res.err : '') },
      ...res.confirmations.map((c) => ({ name: `confirmação independente — ${c.host}`, ok: c.status === 'success', detail: c.status })),
    ]);
    $('bCard').classList.remove('hide');
    $('digest').replaceChildren(el('code', null, res.digest ?? '(sem digest)'));
    say(res.status === 'success' ? 'Executada com sucesso: ' + res.digest : 'Transação incluída mas FALHOU: ' + res.err,
        res.status === 'success' ? 'ok' : 'err');

    // sobrou recibo? recomeça o ciclo com o próximo
    if (res.status === 'success') {
      queue = queue.filter((r) => r.id !== frozen.rcpt.id);
      if (queue.length) {
        say(`\nAinda há ${queue.length} recibo(s) nesta conta. Preparando o próximo…`, 'warn');
        state = await vaultState(client);
        await prepare(queue[0]);
      } else {
        say('\nTodos os recibos desta conta foram resgatados.', 'ok');
      }
    }
  } catch (e) {
    say('Erro ao assinar/transmitir: ' + e.message, 'err');
    $('sign').disabled = false;
  }
}

$('btnConnect').onclick = () => connect().catch((e) => say('Erro: ' + e.message, 'err'));
$('sign').onclick = signAndSend;

function announce() {
  const w = suiWallets();
  $('log').replaceChildren();
  say(w.length ? `Carteiras detectadas: ${w.map((x) => x.name).join(', ')}`
               : 'Nenhuma carteira detectada ainda — aguarde ou recarregue.');
}
announce();
getWallets().on('register', () => { if (!account) announce(); });
