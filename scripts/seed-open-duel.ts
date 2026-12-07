/**
 * Seed one open PvP duel on Sepolia so judges landing on the frontend
 * immediately see a sealed duel they can accept (stake 100, escrow proof
 * publicly decryptable). Run once after deployment.
 *
 *   SEPOLIA_PRIVATE_KEY=0x... npx hardhat run scripts/seed-open-duel.ts --network sepolia
 */
import { ethers } from "hardhat";
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";
import * as fs from "fs";
import * as path from "path";

// Proxy socket workaround (see sepolia-live-test.ts).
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
  const key = process.env.SEPOLIA_PRIVATE_KEY;
  if (!key) throw new Error("Set SEPOLIA_PRIVATE_KEY");
  const alice = new ethers.Wallet(key, ethers.provider);
  const artifact = await import("../artifacts/contracts/SealedDuel.sol/SealedDuel.json");
  const duel = new ethers.Contract(address, artifact.abi, alice);

  const rpcUrl = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
  const fhevm = await createInstance({ ...SepoliaConfig, network: rpcUrl });

  const input = fhevm.createEncryptedInput(address, alice.address);
  input.add8(1); // Paper, sealed
  const enc = await input.encrypt();
  const tx = await duel.createDuel(enc.handles[0], enc.inputProof, 100);
  const receipt = await tx.wait();
  let duelId = -1;
  for (const log of receipt.logs) {
    try {
      const parsed = duel.interface.parseLog(log);
      if (parsed && parsed.name === "DuelCreated") duelId = Number(parsed.args.duelId);
    } catch { /* ignore */ }
  }
  console.log(`Open duel #${duelId} seeded. Tx: ${tx.hash} (block ${receipt.blockNumber})`);

  const d = await duel.getDuel(duelId);
  const res = await fhevm.publicDecrypt([d.escrowA]);
  console.log(`Escrow proof (public decrypt): ${res.clearValues[d.escrowA]} pts`);

  const out = { duelId, tx: tx.hash, blockNumber: receipt.blockNumber, creator: alice.address, stake: 100, seededAt: new Date().toISOString() };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "sepolia-open-duel.json"), JSON.stringify(out, null, 2) + "\n");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
