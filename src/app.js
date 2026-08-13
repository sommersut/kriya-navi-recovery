import { getWallets } from '@wallet-standard/app';
import { SuiClient } from '@mysten/sui/client';
import { Transaction } from '@mysten/sui/transactions';
import { toBase64, fromBase64 } from '@mysten/sui/utils';
import { verifyTxBytes, verifyEffects, PINNED, quote, floorOf } from './verify.js';
import { vaultState, findReceipts } from './chain.js';

const CHAIN = 'sui:mainnet';
const client = new SuiClient({ url: location.origin + '/rpc' });
const $ = (id) => document.getElementById(id);

// --- output: never innerHTML with external data ---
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
const fmtVT = (n) => (Number(n) / 1e9).toLocaleString('en-US', { minimumFractionDigits: 9 });
const fmtDEEP = (n) => (Number(n) / 1e6).toLocaleString('en-US', { minimumFractionDigits: 6 });

let wallet = null, account = null, frozen = null, epoch = null, state = null, queue = [];

// ---------------- 1. wallet ----------------
function suiWallets() {
  return getWallets().get().filter((w) =>
    w.features['standard:connect'] &&
    (w.features['sui:signTransaction'] || w.features['sui:signTransactionBlock']));
}

async function connect() {
  const list = suiWallets();
  if (!list.length) { say('No Sui wallet detected in this browser.', 'err'); return; }
  wallet = list[0];
  const out = await wallet.features['standard:connect'].connect();
  const accounts = out?.accounts?.length ? out.accounts : wallet.accounts;
  if (!accounts?.length) { say('The wallet did not return an account.', 'err'); return; }
  account = accounts[0];

  if (!account.chains?.includes(CHAIN)) {
    say(`Account is not on ${CHAIN} (it's on: ${account.chains?.join(', ') || 'unknown'}). Aborted.`, 'err');
    account = null; return;
  }
  $('walletRow').replaceChildren(el('span', 'ok', `✓ ${wallet.name} — ${CHAIN}`));
  $('acct').replaceChildren(el('code', null, account.address));
  say(`Connected: ${account.address}`, 'ok');
  await scan();
}

// ---------------- 2. find receipts ----------------
async function scan() {
  try {
    say('Reading vault state…');
    state = await vaultState(client);
    say(`Vault: ${fmtDEEP(state.finalAssets)} DEEP for ${fmtVT(state.vtSupply)} VT in circulation.`);

    say('Looking for this account\'s receipts in the farm…');
    queue = await findReceipts(client, account.address);
    if (!queue.length) {
      say('No receipt with a balance in this account. If you had a position, it\'s already been redeemed.', 'warn');
      return;
    }
    const total = queue.reduce((a, r) => a + quote(r.shares, state.finalAssets, state.vtSupply), 0n);
    say(`${queue.length} receipt(s) found — total ${fmtDEEP(total)} DEEP.`, 'ok');
    await prepare(queue[0]);
  } catch (e) { say('Read error: ' + e.message, 'err'); }
}

// ---------------- 3. freeze + verify ----------------
async function prepare(rcpt) {
  try {
    const floor = floorOf(rcpt.shares, state.finalAssets, state.vtSupply);
    say(`\nReceipt ${rcpt.id.slice(0, 14)}… → ${fmtVT(rcpt.shares)} VT`, 'ok');
    say(`Computed share: ${fmtDEEP(quote(rcpt.shares, state.finalAssets, state.vtSupply))} DEEP`);
    say(`Transaction floor: ${fmtDEEP(floor)} DEEP (aborts if it would pay less).`);

    epoch = Number((await client.getLatestSuiSystemState()).epoch);

    const tx = new Transaction();
    tx.setSender(account.address);
    tx.setGasBudget(Number(PINNED.MAX_GAS));
    tx.setExpiration({ Epoch: epoch + 1 });
    // 0) farm returns this receipt's VT balance
    const [vt] = tx.moveCall({
      target: `${PINNED.FARM_PKG}::unstake::unstake`, typeArguments: [PINNED.VT],
      arguments: [tx.object(PINNED.FARM), tx.object(rcpt.id), tx.pure.u64(rcpt.shares),
                  tx.object(PINNED.FARM_VER), tx.object(PINNED.CLOCK)],
    });
    // 1) the wound-down vault swaps VT for the final DEEP share, never touching Navi
    const [deep] = tx.moveCall({
      target: `${PINNED.KRIYA_PKG}::navi_wind_down::withdraw_v2`, typeArguments: [PINNED.DEEP, PINNED.VT],
      arguments: [tx.object(PINNED.VAULT), vt, tx.pure.u64(floor)],
    });
    // 2-3) turn it into a coin and send it to the account itself
    const coin = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [PINNED.DEEP], arguments: [deep] });
    tx.transferObjects([coin], tx.pure.address(account.address));

    // FROZEN: nothing rebuilds the transaction past this point
    const bytes = await tx.build({ client });
    frozen = { bytes, b64: toBase64(bytes), rcpt, floor };
    say(`Bytes frozen (${bytes.length} bytes). Nothing will be rebuilt.`, 'ok');

    const v = verifyTxBytes(bytes, {
      signer: account.address, epoch,
      shares: rcpt.shares, finalAssets: state.finalAssets, vtSupply: state.vtSupply,
    });
    checklist('vchecks', v.checks);
    $('vCard').classList.remove('hide');
    if (!v.ok) { say('Structural verification FAILED. Do not sign.', 'err'); return; }
    say('Structural verification passed.', 'ok');

    say('Simulating these exact bytes…');
    const fx = await client.dryRunTransactionBlock({ transactionBlock: bytes });
    const ve = verifyEffects(fx, { signer: account.address, floor });
    checklist('echecks', ve.checks);
    $('eCard').classList.remove('hide');
    if (!ve.ok) { say('Unexpected effects profile. Do not sign.', 'err'); return; }

    const got = (fx.balanceChanges ?? []).find((b) => b.coinType === PINNED.DEEP);
    if (got) say(`The simulation returns ${fmtDEEP(got.amount)} DEEP to this account.`, 'ok');
    say('Simulation and effects check out. Ready to sign.', 'ok');
    $('sign').disabled = false;
    $('txCard').classList.remove('hide');
  } catch (e) { say('Error while preparing: ' + e.message, 'err'); }
}

// ---------------- 4. sign, compare, broadcast ----------------
async function signAndSend() {
  $('sign').disabled = true;
  try {
    const f = wallet.features['sui:signTransaction'] ? 'sui:signTransaction' : 'sui:signTransactionBlock';
    const method = f === 'sui:signTransaction' ? 'signTransaction' : 'signTransactionBlock';
    say('Asking the wallet ONLY to sign (not execute)…');
    const signed = await wallet.features[f][method](
      f === 'sui:signTransaction'
        ? { transaction: Transaction.from(frozen.bytes), account, chain: CHAIN }
        : { transactionBlock: Transaction.from(frozen.bytes), account, chain: CHAIN });

    const back = signed.bytes ?? signed.transactionBlockBytes;
    if (back !== frozen.b64) {
      say('ABORTED: the bytes returned by the wallet differ from the verified ones.', 'err');
      const a = fromBase64(back);
      say(`  verified: ${frozen.bytes.length} bytes | returned: ${a.length} bytes`, 'err');
      return;
    }
    say('Returned bytes are identical to the verified ones.', 'ok');

    say('Broadcasting…');
    const res = await fetch('/broadcast', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ txBytes: frozen.b64, signature: signed.signature }),
    }).then((r) => r.json());

    if (res.error) { say('Broadcast failed: ' + JSON.stringify(res.error).slice(0, 200), 'err'); return; }

    checklist('bchecks', [
      { name: `execution (${res.via})`, ok: res.status === 'success', detail: res.status + (res.err ? ' — ' + res.err : '') },
      ...res.confirmations.map((c) => ({ name: `independent confirmation — ${c.host}`, ok: c.status === 'success', detail: c.status })),
    ]);
    $('bCard').classList.remove('hide');
    $('digest').replaceChildren(el('code', null, res.digest ?? '(no digest)'));
    say(res.status === 'success' ? 'Executed successfully: ' + res.digest : 'Transaction included but FAILED: ' + res.err,
        res.status === 'success' ? 'ok' : 'err');

    // more receipts on this account? loop to the next one
    if (res.status === 'success') {
      queue = queue.filter((r) => r.id !== frozen.rcpt.id);
      if (queue.length) {
        say(`\n${queue.length} receipt(s) still left on this account. Preparing the next one…`, 'warn');
        state = await vaultState(client);
        await prepare(queue[0]);
      } else {
        say('\nAll receipts on this account have been redeemed.', 'ok');
      }
    }
  } catch (e) {
    say('Error while signing/broadcasting: ' + e.message, 'err');
    $('sign').disabled = false;
  }
}

$('btnConnect').onclick = () => connect().catch((e) => say('Error: ' + e.message, 'err'));
$('sign').onclick = signAndSend;

function announce() {
  const w = suiWallets();
  $('log').replaceChildren();
  say(w.length ? `Wallets detected: ${w.map((x) => x.name).join(', ')}`
               : 'No wallet detected yet — wait or reload.');
}
announce();
getWallets().on('register', () => { if (!account) announce(); });
