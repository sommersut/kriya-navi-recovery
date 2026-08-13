# Kriya Navi DEEP vault — self-service recovery

*[Português abaixo](#português)*

A local, auditable tool to withdraw **DEEP** from the Kriya "Navi lending" vault
(`0x748888da…`) on Sui mainnet, whose frontend is down.

The vault was unwithdrawable for ~9 months. **It isn't anymore.** On 2026-08-12 the Kriya team
wound the vault down, which opened a permissionless exit path. This tool builds, verifies,
and broadcasts that exit transaction. It never asks for a seed phrase or private key — you
sign in your own wallet.

---

## Am I affected?

If you deposited DEEP into the Kriya Navi vault and hold a `StakeReceipt` from farm
`0xa7f88642…`, yes. About **163 wallets** interacted with this farm.

```bash
npm install
node check.mjs 0xYOUR_ADDRESS
```

This only reads and simulates — it signs nothing. Output tells you how many receipts you hold
and exactly how much DEEP each is worth.

## How to withdraw

```bash
node server.mjs
```

Open <http://localhost:5173>, connect your Sui wallet, review the checks, sign.
If a wallet holds several receipts, the page walks through them one at a time.

The UI is in Portuguese; the flow is: **1** connect wallet → **2** structural verification of the
frozen bytes → **3** simulated effects → **4** sign and broadcast → **5** on-chain result.
Green `✓` means a check passed. **If anything shows a red `✗`, do not sign.**

---

## What went wrong, and what fixed it

**The break.** Kriya's package linkage pinned Navi's `version` module at `0x81c40844…`, whose
`pre_check_version` is an *equality* check for `Storage.version == 13`. Navi upgraded its Storage
to `16` on 2025-11-17. Every write path from the vault into Navi began aborting with
`MoveAbort … pre_check_version, 1400`. Reads still worked, so the funds were always visibly
there — just unreachable. Last successful user withdrawals were 2025-11-15/16.

`unstake` from the farm kept working, so users could pull their VT shares out — but VT had no
vault exit and no market. A liquid share with a dead claim.

**Why no user-side workaround existed.** The vault's Navi `AccountCap` is `Friend`-gated, and the
version wall sat in front of every path. The only real unlock was relinking the package, which
requires the `UpgradeCap` — held by the deployer. This was a contact problem, not an engineering one.

**The fix.** On 2026-08-12 the team ran the wind-down on this vault:

| Time (UTC) | Call |
|---|---|
| 06:15 | `navi_wind_down::begin_v2` |
| 06:17 | `collect_reward_v2_v2` / `collect_reward_v3_v2` |
| 07:30–08:06 | `close_position_v2` |
| 08:07 | `navi_wind_down::finalize_v2` |

That moved the entire position **out of Navi** and into the vault as a plain balance, and enabled
`navi_wind_down::withdraw_v2`:

```move
withdraw_v2(&mut Vault<T0,T1>, Balance<T1>, u64, &mut TxContext): Balance<T0>
```

No `Version` object, no Navi `Storage`, no oracle. It bypasses both the Navi version wall and
Kriya's own `assert_current_version` gate — which, notably, **still fails** on the old
`withdraw_navi::withdraw_` route, because the vault's `Version` object is still at major 2 / minor 1
and only the deployer's `VersionCap` can bump it. The wind-down route sidesteps that entirely.

## The redemption math

Your share is exact integer arithmetic against vault state:

```
DEEP = shares × FinalAssets ÷ VT_total_supply
```

Verified to the last unit against five completed redemptions — zero rounding drift. The tool
recomputes this from chain state and sets it (minus 1% tolerance) as the transaction's `min_out`,
so a transaction that would pay less than expected **aborts instead of underpaying you**.

## Key objects

| Role | Address |
|---|---|
| Vault | `0x748888da967497bca207c8cfd1a2237113fb2335a79ae54e011249d2ec38fdf5` |
| Kriya package (2026-08-12) | `0xdb53b6b850d9a7b4c3ae3a2709f2f1ebcb5c2eb5e06470af96577e6ce8745ca3` |
| Farm | `0xa7f88642651b30e2cb0c1b40966133c85271a95959700de2ba1000d029cef4b5` |
| Farm version object | `0xa68ba273d1fe660bec7fce39917d29db75d7abf468151887cc1954b4f7623167` |
| `StakeReceipt` type | `0xba0dd78b…::farm::StakeReceipt` |
| DEEP (6 dp) | `0xdeeb7a46…::deep::DEEP` |
| VT (9 dp) | `0xfe00a524…::kvl_navi_deep_ac_vt::KVL_NAVI_DEEP_AC_VT` |

Public JSON-RPC on official Sui fullnodes is retired; this tool defaults to
`https://sui-rpc.publicnode.com`. Override with `SUI_RPC=…`.

## How the safety works

The design assumes the RPC, the wallet, and this page could all be lying.

- **Build once, then freeze.** The transaction bytes are built a single time. Nothing rebuilds them
  afterward — verification, signing, and broadcast all operate on the same frozen bytes.
- **Structural verification.** The frozen bytes are decoded and checked field by field against
  hardcoded protocol addresses: exactly 4 commands, the right packages and functions, the receipt
  passed as an owned object, the gas cap, the expiration, and the recipient being your own address.
- **Independent effects check.** The same bytes are dry-run and the resulting balance changes are
  audited: exactly one DEEP inflow above the floor, no VT left behind, no other coin moving, and
  nothing going to a third party.
- **Sign-only, then compare.** The wallet is asked *only* to sign, never to execute. The bytes it
  returns are compared against the frozen ones; any difference aborts before broadcast.
- **Independent confirmation.** After broadcast the result is re-read from two unrelated RPC
  providers.

Nothing is whitelisted to specific wallets — receipts are discovered on-chain and their share
values read from the chain, so the tool works for any affected address.

## What this does *not* recover

The vault still holds accrued rewards (DEEP and CERT) under `WindDownRewardKey`. Those are released
by `claim_stored_reward_v2`, which requires the admin's `ManageCap` — it is an administrative
distribution, not user-claimable. `node check.mjs` prints the current retained amounts.

## Caveats

- The deployer holds the `UpgradeCap` (policy 0, still upgradeable) and has been actively
  republishing packages. **A future upgrade could change or close this route.** Re-run
  `node check.mjs` before signing; it reports whether the version wall has reappeared.
- Verify the addresses above against a block explorer yourself. Do not trust this README blindly.
- This is unofficial, unaffiliated with Kriya or Navi, and provided as-is with no warranty. You are
  responsible for what you sign.

## Layout

```
check.mjs        read-only diagnostic (vault state, your receipts, simulation)
server.mjs       local static server + RPC proxy + broadcast/confirm
index.html       the page
src/verify.js    pinned addresses, share math, structural + effects verification
src/chain.js     vault state and receipt discovery
src/app.js       wallet flow: freeze → verify → sign → compare → broadcast
```

Rebuild the browser bundle after editing `src/`:

```bash
npx esbuild src/app.js --bundle --outfile=bundle.js --format=iife --platform=browser
```

MIT licensed.

---

## Português

Ferramenta local e auditável para sacar **DEEP** do cofre "Navi lending" da Kriya
(`0x748888da…`) na mainnet da Sui, cujo frontend está fora do ar.

O cofre ficou ~9 meses sem saque. **Não está mais.** Em 2026-08-12 o time da Kriya executou o
wind-down, o que abriu uma rota de saída permissionless. Esta ferramenta monta, verifica e
transmite essa transação. Nunca pede seed nem chave privada — você assina na sua própria carteira.

**Sou afetado?** Se você depositou DEEP no cofre Navi da Kriya e tem um `StakeReceipt` do farm
`0xa7f88642…`, sim. Cerca de **163 carteiras** interagiram com esse farm.

```bash
npm install
node check.mjs 0xSEU_ENDERECO   # só lê e simula, não assina nada
node server.mjs                 # depois abra http://localhost:5173
```

**O que quebrou:** o pacote da Kriya estava linkado ao módulo `version` da Navi em `0x81c40844…`,
cujo `pre_check_version` exige `Storage.version == 13` por igualdade. A Navi subiu para `16` em
2025-11-17 e todo caminho de escrita passou a abortar com `MoveAbort … 1400`. As leituras
continuavam funcionando, então o dinheiro sempre esteve visível — só inalcançável.

**O que consertou:** o wind-down de 2026-08-12 tirou a posição de dentro da Navi e habilitou
`navi_wind_down::withdraw_v2`, que paga a cota final direto do saldo do cofre — sem objeto
`Version`, sem `Storage` da Navi, sem oracle. Contorna tanto o muro de versão da Navi quanto o
`assert_current_version` da própria Kriya (que, esse sim, **ainda falha** na rota antiga).

**A conta da cota:** `DEEP = cotas × FinalAssets ÷ supply_de_VT` — aritmética inteira exata,
conferida unidade a unidade contra cinco resgates já concluídos. A ferramenta recalcula isso do
estado da cadeia e usa o valor (menos 1% de tolerância) como `min_out`, de modo que uma transação
que pagaria menos **aborta em vez de te pagar a menos**.

**O que não volta:** os prêmios acumulados (DEEP e CERT) no cofre saem por
`claim_stored_reward_v2`, que exige o `ManageCap` do admin — é distribuição administrativa.

**Atenção:** o deployer detém o `UpgradeCap` e vem republicando pacotes. Uma atualização futura
pode fechar essa rota. Rode `node check.mjs` antes de assinar — ele avisa se o muro de versão
voltou. Se qualquer verificação aparecer em vermelho, **não assine**. Projeto não oficial, sem
vínculo com Kriya ou Navi, sem garantia.
