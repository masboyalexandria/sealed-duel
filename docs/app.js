/* Sealed Duel frontend — Zama Protocol (FHEVM) on Sepolia.
 *
 * Read path (no wallet needed): duels, escrow proofs, reveals and the house
 * bankroll are read through a public Sepolia RPC + the Zama relayer's
 * public-decrypt endpoint, so anyone can spectate and verify.
 * Play path: moves are encrypted in the browser with the relayer SDK,
 * transactions are signed by the player's wallet, and balances are
 * user-decrypted with an EIP-712 signature only the owner can produce.
 */
"use strict";

const CONTRACT = "0xE211068418Fc18F686715eCeD457be950d23e507";
const RPC_URLS = [
  "https://ethereum-sepolia-rpc.publicnode.com",
  "https://sepolia.drpc.org",
  "https://rpc.sepolia.org",
  "https://1rpc.io/sepolia",
];
const RPC_URL = RPC_URLS[0];
const EXPLORER = "https://sepolia.etherscan.io";
const MOVES = [
  { name: "Rock", icon: "✊" },
  { name: "Paper", icon: "✋" },
  { name: "Scissors", icon: "✌️" },
];
const ABI = [
  {"anonymous":false,"inputs":[{"indexed":true,"internalType":"uint256","name":"duelId","type":"uint256"},{"indexed":true,"internalType":"address","name":"playerA","type":"address"}],"name":"DuelCancelled","type":"event"},
  {"anonymous":false,"inputs":[{"indexed":true,"internalType":"uint256","name":"duelId","type":"uint256"},{"indexed":true,"internalType":"address","name":"playerA","type":"address"},{"indexed":false,"internalType":"uint32","name":"stake","type":"uint32"}],"name":"DuelCreated","type":"event"},
  {"anonymous":false,"inputs":[{"indexed":true,"internalType":"uint256","name":"duelId","type":"uint256"},{"indexed":true,"internalType":"address","name":"playerA","type":"address"},{"indexed":true,"internalType":"address","name":"playerB","type":"address"},{"indexed":false,"internalType":"bool","name":"vsHouse","type":"bool"}],"name":"DuelSettled","type":"event"},
  {"anonymous":false,"inputs":[{"indexed":true,"internalType":"address","name":"player","type":"address"}],"name":"FaucetClaimed","type":"event"},
  {"inputs":[{"internalType":"uint256","name":"duelId","type":"uint256"}],"name":"cancelDuel","outputs":[],"stateMutability":"nonpayable","type":"function"},
  {"inputs":[],"name":"claimFaucet","outputs":[],"stateMutability":"nonpayable","type":"function"},
  {"inputs":[{"internalType":"externalEuint8","name":"encMove","type":"bytes32"},{"internalType":"bytes","name":"inputProof","type":"bytes"},{"internalType":"uint32","name":"stake","type":"uint32"}],"name":"createDuel","outputs":[{"internalType":"uint256","name":"duelId","type":"uint256"}],"stateMutability":"nonpayable","type":"function"},
  {"inputs":[{"internalType":"address","name":"player","type":"address"}],"name":"getBalance","outputs":[{"internalType":"euint32","name":"","type":"bytes32"}],"stateMutability":"view","type":"function"},
  {"inputs":[{"internalType":"uint256","name":"duelId","type":"uint256"}],"name":"getDuel","outputs":[{"internalType":"address","name":"playerA","type":"address"},{"internalType":"address","name":"playerB","type":"address"},{"internalType":"uint32","name":"stake","type":"uint32"},{"internalType":"uint8","name":"status","type":"uint8"},{"internalType":"bool","name":"vsHouse","type":"bool"},{"internalType":"euint8","name":"moveA","type":"bytes32"},{"internalType":"euint8","name":"moveB","type":"bytes32"},{"internalType":"euint8","name":"outcome","type":"bytes32"},{"internalType":"euint32","name":"escrowA","type":"bytes32"},{"internalType":"euint32","name":"escrowB","type":"bytes32"},{"internalType":"euint32","name":"payoutA","type":"bytes32"},{"internalType":"euint32","name":"payoutB","type":"bytes32"}],"stateMutability":"view","type":"function"},
  {"inputs":[],"name":"getHouseBankroll","outputs":[{"internalType":"euint32","name":"","type":"bytes32"}],"stateMutability":"view","type":"function"},
  {"inputs":[{"internalType":"address","name":"player","type":"address"}],"name":"hasClaimedFaucet","outputs":[{"internalType":"bool","name":"","type":"bool"}],"stateMutability":"view","type":"function"},
  {"inputs":[{"internalType":"uint256","name":"duelId","type":"uint256"},{"internalType":"externalEuint8","name":"encMove","type":"bytes32"},{"internalType":"bytes","name":"inputProof","type":"bytes"},{"internalType":"uint32","name":"stake","type":"uint32"}],"name":"joinDuel","outputs":[],"stateMutability":"nonpayable","type":"function"},
  {"inputs":[],"name":"nextDuelId","outputs":[{"internalType":"uint256","name":"","type":"uint256"}],"stateMutability":"view","type":"function"},
  {"inputs":[{"internalType":"externalEuint8","name":"encMove","type":"bytes32"},{"internalType":"bytes","name":"inputProof","type":"bytes"},{"internalType":"uint32","name":"stake","type":"uint32"}],"name":"playHouse","outputs":[{"internalType":"uint256","name":"duelId","type":"uint256"}],"stateMutability":"nonpayable","type":"function"}
];

const $ = (id) => document.getElementById(id);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");
const beats = (a, b) => (a === 0 && b === 2) || (a === 1 && b === 0) || (a === 2 && b === 1);
const expectedOutcome = (a, b) => (beats(a, b) ? 1 : beats(b, a) ? 2 : 0);

let readProvider, readContract, fhevm, signer, signerAddress, writeContract;
let houseMove = 0, pvpMove = 0;
let toastTimer;
let rpcIdx = 0;
let duelRetries = 0;

function makeReadContract() {
  readProvider = new ethers.JsonRpcProvider(RPC_URLS[rpcIdx % RPC_URLS.length]);
  readContract = new ethers.Contract(CONTRACT, ABI, readProvider);
}

function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), ms)),
  ]);
}

// Read through the public RPCs with rotation: one slow or busy endpoint
// must never leave the page stuck on "Loading…".
async function readCall(fn, label) {
  let lastErr;
  for (let attempt = 0; attempt < RPC_URLS.length; attempt++) {
    try {
      return await withTimeout(fn(readContract), 10000, label);
    } catch (e) {
      lastErr = e;
      rpcIdx++;
      makeReadContract();
    }
  }
  throw lastErr;
}

function toast(msg, isError = false, sticky = false) {
  const t = $("toast");
  t.innerHTML = msg;
  t.className = "toast" + (isError ? " error" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => (t.hidden = true), 7000);
}
function busy(msg) { toast(`<span class="spinner"></span>${msg}`, false, true); }
function done(msg) { toast(msg); }
function fail(e) {
  console.error(e);
  const m = (e && (e.shortMessage || e.message)) || String(e);
  toast(`Something went wrong: ${m.slice(0, 220)}`, true);
}

async function initFhevm() {
  if (fhevm) return fhevm;
  try {
    await withTimeout(window.relayerSDK.initSDK(), 45000, "FHE SDK init");
    fhevm = await withTimeout(
      window.relayerSDK.createInstance({
        ...window.relayerSDK.SepoliaConfig,
        network: RPC_URLS[rpcIdx % RPC_URLS.length],
      }),
      45000,
      "FHE instance",
    );
  } catch (e) {
    fhevm = null; // allow the next call to retry instead of hanging forever
    throw e;
  }
  return fhevm;
}

async function publicDecrypt(handles) {
  const inst = await initFhevm();
  const res = await inst.publicDecrypt(handles);
  const out = {};
  for (const h of handles) out[h] = BigInt(res.clearValues[h]);
  return out;
}

async function encryptMove(move) {
  const inst = await initFhevm();
  const input = inst.createEncryptedInput(CONTRACT, signerAddress);
  input.add8(move);
  return input.encrypt();
}

async function userDecryptBalance() {
  const inst = await initFhevm();
  const handle = await readContract.getBalance(signerAddress);
  if (/^0x0+$/.test(handle)) return 0n;
  const keypair = inst.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip712 = inst.createEIP712(keypair.publicKey, [CONTRACT], start, 1);
  const signature = await signer.signTypedData(
    eip712.domain,
    { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification },
    eip712.message,
  );
  const res = await inst.userDecrypt(
    [{ handle, contractAddress: CONTRACT }],
    keypair.privateKey,
    keypair.publicKey,
    signature.replace("0x", ""),
    [CONTRACT],
    signerAddress,
    start,
    1,
  );
  return BigInt(res[handle]);
}

function duelIdFromReceipt(receipt, eventName) {
  for (const log of receipt.logs) {
    try {
      const parsed = readContract.interface.parseLog(log);
      if (parsed && parsed.name === eventName) return Number(parsed.args.duelId);
    } catch { /* other contracts' logs */ }
  }
  throw new Error(`Event ${eventName} not found`);
}

async function refreshHouse() {
  $("houseValue").textContent = "loading…";
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const handle = await readCall((c) => c.getHouseBankroll(), "bankroll read");
      const clear = (await withTimeout(publicDecrypt([handle]), 60000, "bankroll decrypt"))[handle];
      $("houseValue").textContent = `${clear.toLocaleString()} pts`;
      return clear;
    } catch (e) {
      console.warn(e);
      if (attempt < 5) await new Promise((r) => setTimeout(r, 8000));
    }
  }
  $("houseValue").textContent = "unavailable — tap Refresh";
}

async function refreshWallet() {
  if (!signerAddress) return;
  const claimed = await readContract.hasClaimedFaucet(signerAddress);
  $("faucetBtn").disabled = claimed;
  $("faucetBtn").textContent = claimed ? "Faucet claimed ✓" : "Claim 1,000 free points";
  $("decryptBalanceBtn").disabled = false;
  $("playHouseBtn").disabled = false;
  $("createDuelBtn").disabled = false;
  $("walletHint").textContent = `Connected: ${short(signerAddress)} · Sepolia. Your balance stays encrypted until you decrypt it.`;
}

async function connect() {
  if (!window.ethereum) {
    toast("No wallet found. Install MetaMask (or another injected wallet), then connect. You can still spectate and verify duels below.", true);
    return;
  }
  try {
    busy("Connecting wallet…");
    const provider = new ethers.BrowserProvider(window.ethereum);
    const accounts = await provider.send("eth_requestAccounts", []);
    const network = await provider.getNetwork();
    if (network.chainId !== 11155111n) {
      try {
        await provider.send("wallet_switchEthereumChain", [{ chainId: "0xaa36a7" }]);
      } catch {
        toast("Please switch your wallet to the Sepolia testnet, then connect again.", true);
        return;
      }
    }
    signer = await provider.getSigner();
    signerAddress = accounts[0];
    writeContract = new ethers.Contract(CONTRACT, ABI, signer);
    $("connectBtn").textContent = short(signerAddress);
    $("netBadge").textContent = "Sepolia · connected";
    $("netBadge").classList.add("badge-ok");
    done(`Connected ${short(signerAddress)}`);
    await refreshWallet();
    await refreshDuels();
  } catch (e) { fail(e); }
}

async function claimFaucet() {
  try {
    busy("Claiming your 1,000 sealed points…");
    const tx = await writeContract.claimFaucet();
    await tx.wait();
    done(`Faucet claimed. <a href="${EXPLORER}/tx/${tx.hash}" target="_blank" rel="noopener">View transaction</a> — now decrypt your balance to see it.`);
    await refreshWallet();
  } catch (e) { fail(e); }
}

async function showBalance() {
  try {
    busy("Sign the decryption request in your wallet…");
    const bal = await userDecryptBalance();
    $("balanceValue").textContent = `${bal.toLocaleString()} pts`;
    done("Balance decrypted locally. Nobody else can read it — the signature proves it's yours.");
  } catch (e) { fail(e); }
}

function flipCard(el, move) {
  const back = el.querySelector(".flip-back");
  back.innerHTML = `${MOVES[move].icon}<small>${MOVES[move].name}</small>`;
  el.classList.remove("flipped");
  void el.offsetWidth; // restart animation
  setTimeout(() => el.classList.add("flipped"), 350);
}

async function revealHouseDuel(duelId, txHash) {
  const d = await readContract.getDuel(duelId);
  const clear = await publicDecrypt([d.moveA, d.moveB, d.outcome, d.payoutA, d.payoutB]);
  const moveA = Number(clear[d.moveA]), moveB = Number(clear[d.moveB]), outcome = Number(clear[d.outcome]);
  $("houseReveal").hidden = false;
  flipCard($("revealYou"), moveA);
  setTimeout(() => flipCard($("revealHouse"), moveB), 250);
  const result = $("houseResult");
  if (outcome === 1) { result.textContent = `You win ${clear[d.payoutA].toLocaleString()} pts 🎉`; result.className = "reveal-result win"; }
  else if (outcome === 2) { result.textContent = "The house takes this one."; result.className = "reveal-result lose"; }
  else { result.textContent = "Draw — your stake is refunded."; result.className = "reveal-result"; }
  const ok = expectedOutcome(moveA, moveB) === outcome;
  $("houseVerify").innerHTML =
    `${ok ? '<span class="verified">✓ Verified in your browser:</span>' : "⚠ Mismatch:"} ` +
    `${MOVES[moveA].name} vs ${MOVES[moveB].name} → ${outcome === 1 ? "you win" : outcome === 2 ? "house wins" : "draw"}, ` +
    `matching the on-chain outcome. <a href="${EXPLORER}/tx/${txHash}" target="_blank" rel="noopener">Settlement tx</a>`;
}

async function playHouse() {
  const stake = Number($("houseStake").value);
  if (!stake || stake < 1 || stake > 1000) { toast("Stake must be between 1 and 1,000 points.", true); return; }
  try {
    busy("Sealing your move (encrypting in your browser)…");
    const enc = await encryptMove(houseMove);
    busy("Sending the sealed move — the house draws its move on-chain…");
    const tx = await writeContract.playHouse(enc.handles[0], enc.inputProof, stake);
    const receipt = await tx.wait();
    const duelId = duelIdFromReceipt(receipt, "DuelSettled");
    busy("Settled. Revealing both moves…");
    await revealHouseDuel(duelId, tx.hash);
    done(`Duel #${duelId} settled. <a href="${EXPLORER}/tx/${tx.hash}" target="_blank" rel="noopener">View transaction</a>`);
    refreshHouse().catch(() => {});
    refreshDuels().catch(() => {});
    if (signerAddress) { try { $("balanceValue").textContent = `${(await userDecryptBalance()).toLocaleString()} pts`; } catch { /* keep old */ } }
  } catch (e) { fail(e); }
}

async function createDuel() {
  const stake = Number($("pvpStake").value);
  if (!stake || stake < 1 || stake > 1000) { toast("Stake must be between 1 and 1,000 points.", true); return; }
  try {
    busy("Sealing your move and escrowing the stake…");
    const enc = await encryptMove(pvpMove);
    const tx = await writeContract.createDuel(enc.handles[0], enc.inputProof, stake);
    const receipt = await tx.wait();
    const duelId = duelIdFromReceipt(receipt, "DuelCreated");
    done(`Duel #${duelId} is open with a sealed move. Share this page — anyone can accept it. <a href="${EXPLORER}/tx/${tx.hash}" target="_blank" rel="noopener">View transaction</a>`);
    await refreshDuels();
  } catch (e) { fail(e); }
}

async function joinDuel(duelId, stake, move, btn) {
  try {
    btn.disabled = true;
    busy(`Sealing your move for duel #${duelId}…`);
    const enc = await encryptMove(move);
    busy("Joining — settlement runs atomically in this transaction…");
    const tx = await writeContract.joinDuel(duelId, enc.handles[0], enc.inputProof, stake);
    await tx.wait();
    const d = await readContract.getDuel(duelId);
    const clear = await publicDecrypt([d.moveA, d.moveB, d.outcome]);
    const mA = Number(clear[d.moveA]), mB = Number(clear[d.moveB]), oc = Number(clear[d.outcome]);
    const youAreB = signerAddress && d.playerB.toLowerCase() === signerAddress.toLowerCase();
    const msg = oc === 0 ? "Draw — stakes refunded." : (oc === 2 && youAreB) || (oc === 1 && !youAreB) ? "You win! 🎉" : "You lose this one.";
    done(`Duel #${duelId}: ${MOVES[mA].name} vs ${MOVES[mB].name}. ${msg} <a href="${EXPLORER}/tx/${tx.hash}" target="_blank" rel="noopener">View transaction</a>`);
    await Promise.all([refreshDuels(), refreshHouse()]);
  } catch (e) { fail(e); btn.disabled = false; }
}

async function cancelDuel(duelId) {
  try {
    busy(`Cancelling duel #${duelId}…`);
    const tx = await writeContract.cancelDuel(duelId);
    await tx.wait();
    done("Duel cancelled and escrow refunded.");
    await refreshDuels();
  } catch (e) { fail(e); }
}

function duelRow(d, id, extraHtml, actionsHtml) {
  return `<div class="duel">
    <div class="duel-main">
      <strong>Duel #${id}</strong> · ${d.vsHouse ? "vs House" : "PvP"} · stake ${Number(d.stake)} pts<br/>
      <span class="addr">${short(d.playerA)} vs ${d.vsHouse ? "House" : short(d.playerB)}</span>
      ${extraHtml || ""}
    </div>
    <div>${actionsHtml || ""}</div>
  </div>`;
}

async function refreshDuels() {
  const openEl = $("openDuels"), settledEl = $("settledDuels");
  try {
    const next = Number(await readCall((c) => c.nextDuelId(), "duel count"));
    const ids = [];
    for (let i = next - 1; i >= Math.max(0, next - 30); i--) ids.push(i);
    // One failed duel read must not blank the whole list.
    const results = await Promise.allSettled(
      ids.map(async (i) => ({ id: i, d: await readCall((c) => c.getDuel(i), `duel ${i}`) })),
    );
    const duels = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
    if (!duels.length && ids.length) throw new Error("all duel reads failed");
    const open = duels.filter(({ d }) => Number(d.status) === 0 && d.playerA !== ethers.ZeroAddress);
    const settled = duels.filter(({ d }) => Number(d.status) === 1);
    duelRetries = 0;

    // Hero proof comes from plain reads — never blocked by FHE decryption.
    $("heroProofText").innerHTML =
      `${next} duel${next === 1 ? "" : "s"} played on-chain · ${settled.length} settled &amp; publicly verifiable · ` +
      `<a href="${EXPLORER}/address/${CONTRACT}" target="_blank" rel="noopener">contract ${short(CONTRACT)}</a>`;

    // Render lists immediately; escrow proofs and reveals fill in after.
    openEl.innerHTML = open.length ? "" : '<p class="muted">No open duels right now — open one above, or play the house.</p>';
    for (const { id, d } of open) {
      const mine = signerAddress && d.playerA.toLowerCase() === signerAddress.toLowerCase();
      const extra = `<div class="duel-verify" data-escrow="${id}">Escrow proof: decrypting… · creator's move is sealed 🔒</div>`;
      let actions = "";
      if (mine) actions = `<button class="btn" data-cancel="${id}">Cancel &amp; refund</button>`;
      else if (signerAddress) actions = `<div class="join-moves">${MOVES.map((m, i) => `<button class="move" data-join="${id}" data-stake="${Number(d.stake)}" data-move="${i}"><span class="move-icon">${m.icon}</span>${m.name}</button>`).join("")}</div>`;
      else actions = `<span class="duel-verify">Connect a wallet to accept</span>`;
      openEl.innerHTML += duelRow(d, id, extra, actions);
    }
    openEl.querySelectorAll("[data-join]").forEach((b) => b.addEventListener("click", () => joinDuel(Number(b.dataset.join), Number(b.dataset.stake), Number(b.dataset.move), b)));
    openEl.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", () => cancelDuel(Number(b.dataset.cancel))));

    settledEl.innerHTML = settled.length ? "" : '<p class="muted">No settled duels yet.</p>';
    const settledRows = new Map();
    for (const { id, d } of settled.slice(0, 8)) {
      settledEl.innerHTML += duelRow(d, id, '<div class="duel-verify">Revealing…</div>', `<a href="${EXPLORER}/address/${CONTRACT}" target="_blank" rel="noopener">Contract</a>`);
      settledRows.set(id, settledEl.children[settledEl.children.length - 1].querySelector(".duel-main"));
    }

    // Escrow proofs for open duels (publicly decryptable by design).
    if (open.length) {
      try {
        const handles = open.map(({ d }) => d.escrowA);
        const escrowClear = await withTimeout(publicDecrypt(handles), 60000, "escrow decrypt");
        for (const { id, d } of open) {
          const el = openEl.querySelector(`[data-escrow="${id}"]`);
          const esc = escrowClear[d.escrowA];
          if (el && esc !== undefined) {
            el.innerHTML = `Escrow proof: <span class="verified">${esc.toLocaleString()} pts locked ✓</span> · creator's move is sealed 🔒`;
          }
        }
      } catch (e) { console.warn(e); }
    }

    // Reveals for settled duels + in-browser verification.
    for (const { id, d } of settled.slice(0, 8)) {
      let extra = '<div class="duel-verify">Reveal unavailable right now.</div>';
      try {
        const clear = await withTimeout(publicDecrypt([d.moveA, d.moveB, d.outcome, d.payoutA, d.payoutB]), 60000, "reveal decrypt");
        const mA = Number(clear[d.moveA]), mB = Number(clear[d.moveB]), oc = Number(clear[d.outcome]);
        const ok = expectedOutcome(mA, mB) === oc;
        const winner = oc === 0 ? "Draw" : oc === 1 ? `${short(d.playerA)} wins` : `${d.vsHouse ? "House" : short(d.playerB)} wins`;
        extra = `<div class="duel-verify">${MOVES[mA].icon} ${MOVES[mA].name} vs ${MOVES[mB].icon} ${MOVES[mB].name} → <strong>${winner}</strong> · payouts ${clear[d.payoutA].toLocaleString()} / ${clear[d.payoutB].toLocaleString()} pts · ${ok ? '<span class="verified">✓ recomputed in your browser</span>' : "⚠ mismatch"}</div>`;
      } catch (e) { console.warn(e); }
      const row = settledRows.get(id);
      if (row) row.innerHTML += extra;
    }
  } catch (e) {
    console.warn(e);
    openEl.innerHTML = '<p class="muted">Could not load duels (RPC busy?). Retrying…</p>';
    settledEl.innerHTML = '<p class="muted">Loading…</p>';
    $("heroProofText").innerHTML =
      `Live on Sepolia · <a href="${EXPLORER}/address/${CONTRACT}" target="_blank" rel="noopener">contract ${short(CONTRACT)}</a>`;
    if (duelRetries < 4) {
      duelRetries++;
      setTimeout(() => refreshDuels().catch(() => {}), 6000);
    } else {
      openEl.innerHTML = '<p class="muted">Could not load duels (RPC busy?). Try Refresh.</p>';
    }
  }
}

function wireMovePicker(containerId, setter) {
  const el = $(containerId);
  el.querySelectorAll(".move").forEach((b) => {
    b.addEventListener("click", () => {
      el.querySelectorAll(".move").forEach((x) => x.classList.remove("selected"));
      b.classList.add("selected");
      setter(Number(b.dataset.move));
    });
  });
  el.querySelector(".move").classList.add("selected");
}

async function main() {
  makeReadContract();
  $("contractAddr").textContent = CONTRACT;
  $("contractLink").href = `${EXPLORER}/address/${CONTRACT}`;

  wireMovePicker("houseMoves", (m) => (houseMove = m));
  wireMovePicker("pvpMoves", (m) => (pvpMove = m));
  document.querySelectorAll(".chip").forEach((c) => c.addEventListener("click", () => ($("houseStake").value = c.dataset.stake)));
  $("connectBtn").addEventListener("click", connect);
  $("faucetBtn").addEventListener("click", claimFaucet);
  $("decryptBalanceBtn").addEventListener("click", showBalance);
  $("playHouseBtn").addEventListener("click", playHouse);
  $("createDuelBtn").addEventListener("click", createDuel);
  $("refreshBtn").addEventListener("click", refreshDuels);

  refreshHouse().catch(() => {});
  refreshDuels().catch(() => {});
  if (window.ethereum) {
    const accounts = await window.ethereum.request({ method: "eth_accounts" }).catch(() => []);
    if (accounts && accounts.length) connect();
  }
}

main().catch(fail);
