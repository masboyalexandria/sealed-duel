/**
 * Live Sepolia end-to-end test of SealedDuel with the real Zama Protocol.
 *
 * Plays, with two agent operational wallets:
 *   1. faucet claims,
 *   2. a full PvP round (Rock vs Scissors, stake 100),
 *   3. public decryption of the revealed moves/outcome/payouts,
 *   4. user decryption of each player's private balance,
 *   5. one house-mode round settled by on-chain encrypted randomness.
 *
 * Every step prints its transaction hash; the run fails loudly if the
 * revealed moves do not explain the outcome or the balances are wrong.
 *
 * Usage:
 *   SEPOLIA_PRIVATE_KEY=0x... SEPOLIA_PRIVATE_KEY_B=0x... \
 *     npx hardhat run scripts/sepolia-live-test.ts --network sepolia
 */
import { ethers } from "hardhat";
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";
import * as fs from "fs";
import * as path from "path";

const MOVES = ["Rock", "Paper", "Scissors"];
const OUTCOMES = ["Draw", "A wins", "B wins"];

function beats(a: number, b: number): boolean {
  return (a === 0 && b === 2) || (a === 1 && b === 0) || (a === 2 && b === 1);
}

// This VM reaches the internet through a proxy that intermittently closes
// reused TLS sockets (UND_ERR_SOCKET on ~half of Node fetch calls). Wrap
// fetch with bounded retries so relayer polling survives it. Browser users
// of the frontend are unaffected. Request bodies here are JSON strings, so
// replaying a failed attempt is safe.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      return await originalFetch(input, init);
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastErr;
};

async function main() {
  const deployment = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "deployments", "sepolia.json"), "utf8"),
  );
  const address: string = deployment.address;
  console.log(`SealedDuel: ${address}`);

  const provider = ethers.provider;
  const keyA = process.env.SEPOLIA_PRIVATE_KEY;
  const keyB = process.env.SEPOLIA_PRIVATE_KEY_B;
  if (!keyA || !keyB) throw new Error("Set SEPOLIA_PRIVATE_KEY and SEPOLIA_PRIVATE_KEY_B");
  const alice = new ethers.Wallet(keyA, provider);
  const bob = new ethers.Wallet(keyB, provider);
  console.log(`Alice: ${alice.address}`);
  console.log(`Bob:   ${bob.address}`);

  const artifact = await import("../artifacts/contracts/SealedDuel.sol/SealedDuel.json");
  const duelA = new ethers.Contract(address, artifact.abi, alice);
  const duelB = new ethers.Contract(address, artifact.abi, bob);

  const rpcUrl = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
  const fhevm = await createInstance({ ...SepoliaConfig, network: rpcUrl });

  async function encMove(user: ethers.Wallet, move: number) {
    const input = fhevm.createEncryptedInput(address, user.address);
    input.add8(move);
    return input.encrypt();
  }

  // The relayer connection can drop mid-poll; retry transient failures.
  async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        return await fn();
      } catch (e) {
        lastErr = e;
        console.log(`${label} attempt ${attempt} failed (${String((e as Error)?.message ?? e).slice(0, 120)}), retrying…`);
        await new Promise((r) => setTimeout(r, 3000 * attempt));
      }
    }
    throw lastErr;
  }

  async function publicDec(handles: string[]): Promise<Record<string, bigint>> {
    const res = await withRetry("publicDecrypt", () => fhevm.publicDecrypt(handles));
    const out: Record<string, bigint> = {};
    for (const h of handles) out[h] = BigInt(res.clearValues[h] as bigint);
    return out;
  }

  async function myBalance(user: ethers.Wallet, duel: ethers.Contract): Promise<bigint> {
    const handle: string = await duel.getBalance(user.address);
    const keypair = fhevm.generateKeypair();
    const start = Math.floor(Date.now() / 1000);
    const eip712 = fhevm.createEIP712(keypair.publicKey, [address], start, 1);
    const signature = await user.signTypedData(
      eip712.domain,
      { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification },
      eip712.message,
    );
    const res = await withRetry("userDecrypt", () =>
      fhevm.userDecrypt(
        [{ handle, contractAddress: address }],
        keypair.privateKey,
        keypair.publicKey,
        signature.replace("0x", ""),
        [address],
        user.address,
        start,
        1,
      ),
    );
    return BigInt(res[handle] as bigint);
  }

  const report: Record<string, unknown> = { contract: address, alice: alice.address, bob: bob.address, txs: {} };
  const txs = report.txs as Record<string, string>;
  async function send(label: string, txPromise: Promise<ethers.ContractTransactionResponse>) {
    const tx = await txPromise;
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${label} failed`);
    txs[label] = tx.hash;
    console.log(`${label}: ${tx.hash} (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
    return receipt;
  }

  // Public RPC reads can lag one block behind a just-mined transaction, so
  // duel ids are taken from the transaction's own event logs, never from a
  // follow-up nextDuelId() read.
  function duelIdFromReceipt(receipt: ethers.ContractTransactionReceipt, eventName: string): number {
    for (const log of receipt.logs) {
      try {
        const parsed = duelA.interface.parseLog(log);
        if (parsed && parsed.name === eventName) return Number(parsed.args.duelId);
      } catch {
        /* not our event */
      }
    }
    throw new Error(`Event ${eventName} not found in receipt`);
  }

  // 1. Faucets (skip if already claimed in an earlier run)
  if (!(await duelA.hasClaimedFaucet(alice.address))) await send("faucetAlice", duelA.claimFaucet());
  if (!(await duelB.hasClaimedFaucet(bob.address))) await send("faucetBob", duelB.claimFaucet());
  const balA0 = await myBalance(alice, duelA);
  const balB0 = await myBalance(bob, duelB);
  console.log(`Starting balances — Alice: ${balA0}, Bob: ${balB0}`);
  if (balA0 < 150n || balB0 < 100n) throw new Error("Balances too low to run the live test (need >=150 / >=100)");

  // 2. House bankroll is publicly decryptable (provable solvency)
  const houseHandle: string = await duelA.getHouseBankroll();
  const house0 = (await publicDec([houseHandle]))[houseHandle];
  console.log(`House bankroll (public decrypt): ${house0}`);

  // 3. PvP round: Alice Rock vs Bob Scissors, stake 100 → Alice must win
  const stake = 100;
  const encA = await encMove(alice, 0);
  const createReceipt = await send("createDuel", duelA.createDuel(encA.handles[0], encA.inputProof, stake));
  const duelId = duelIdFromReceipt(createReceipt, "DuelCreated");
  console.log(`Duel id: ${duelId}`);

  // Before Bob joins, the sealed move must NOT be publicly decryptable.
  let sealed = false;
  try {
    const open = await duelA.getDuel(duelId);
    await fhevm.publicDecrypt([open.moveA]); // single attempt: must reject
  } catch {
    sealed = true;
  }
  console.log(`Sealed move rejected public decryption before settlement: ${sealed}`);
  if (!sealed) throw new Error("Move was decryptable before settlement!");

  // Escrow proof is public: joiners can verify Alice covered the stake.
  const open = await duelA.getDuel(duelId);
  const escrowA = (await publicDec([open.escrowA]))[open.escrowA];
  console.log(`Escrow proof (public decrypt): ${escrowA}`);
  if (escrowA !== BigInt(stake)) throw new Error("Escrow proof mismatch");

  const encB = await encMove(bob, 2);
  await send("joinDuel", duelB.joinDuel(duelId, encB.handles[0], encB.inputProof, stake));

  const settled = await duelA.getDuel(duelId);
  const revealed = await publicDec([settled.moveA, settled.moveB, settled.outcome, settled.payoutA, settled.payoutB]);
  const moveA = Number(revealed[settled.moveA]);
  const moveB = Number(revealed[settled.moveB]);
  const outcome = Number(revealed[settled.outcome]);
  console.log(
    `Reveal — Alice: ${MOVES[moveA]}, Bob: ${MOVES[moveB]}, outcome: ${OUTCOMES[outcome]}, ` +
      `payoutA: ${revealed[settled.payoutA]}, payoutB: ${revealed[settled.payoutB]}`,
  );
  const expected = beats(moveA, moveB) ? 1 : beats(moveB, moveA) ? 2 : 0;
  if (outcome !== expected) throw new Error("Outcome does not match revealed moves");
  if (moveA !== 0 || moveB !== 2 || outcome !== 1) throw new Error("Expected Rock vs Scissors, A wins");

  const balA1 = await myBalance(alice, duelA);
  const balB1 = await myBalance(bob, duelB);
  console.log(`Balances after PvP — Alice: ${balA1}, Bob: ${balB1}`);
  if (balA1 !== balA0 + 100n || balB1 !== balB0 - 100n) throw new Error("PvP balances wrong");
  report.pvp = { duelId, moveA, moveB, outcome, balA1: balA1.toString(), balB1: balB1.toString() };

  // 4. House round: Alice plays Paper, stake 50. Outcome must match reveal.
  const encH = await encMove(alice, 1);
  const houseReceipt = await send("playHouse", duelA.playHouse(encH.handles[0], encH.inputProof, 50));
  const houseDuelId = duelIdFromReceipt(houseReceipt, "DuelSettled");
  const hd = await duelA.getDuel(houseDuelId);
  const hr = await publicDec([hd.moveA, hd.moveB, hd.outcome, hd.payoutA, hd.payoutB]);
  const hMoveA = Number(hr[hd.moveA]);
  const hMoveB = Number(hr[hd.moveB]);
  const hOutcome = Number(hr[hd.outcome]);
  console.log(
    `House reveal — Alice: ${MOVES[hMoveA]}, House: ${MOVES[hMoveB]}, outcome: ${OUTCOMES[hOutcome]}, ` +
      `payoutA: ${hr[hd.payoutA]}, payoutB: ${hr[hd.payoutB]}`,
  );
  const hExpected = beats(hMoveA, hMoveB) ? 1 : beats(hMoveB, hMoveA) ? 2 : 0;
  if (hOutcome !== hExpected) throw new Error("House outcome does not match revealed moves");
  const balA2 = await myBalance(alice, duelA);
  const houseHandle1: string = await duelA.getHouseBankroll();
  const house1 = (await publicDec([houseHandle1]))[houseHandle1];
  console.log(`Alice balance after house round: ${balA2}; house bankroll: ${house1}`);
  const expectedBal = hOutcome === 1 ? balA1 + 50n : hOutcome === 2 ? balA1 - 50n : balA1;
  if (balA2 !== expectedBal) throw new Error(`House-round balance wrong: ${balA2} != ${expectedBal}`);
  const expectedHouse = hOutcome === 1 ? house0 - 50n : hOutcome === 2 ? house0 + 50n : house0;
  if (house1 !== expectedHouse) throw new Error(`House bankroll wrong: ${house1} != ${expectedHouse}`);
  report.house = {
    duelId: houseDuelId,
    moveA: hMoveA,
    moveB: hMoveB,
    outcome: hOutcome,
    balA2: balA2.toString(),
    houseBankroll: house1.toString(),
  };

  report.verifiedAt = new Date().toISOString();
  const outFile = path.join(__dirname, "..", "deployments", "sepolia-live-test.json");
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nALL LIVE CHECKS PASSED. Wrote ${outFile}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
