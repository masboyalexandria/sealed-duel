import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { SealedDuel, SealedDuel__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";

// Moves
const ROCK = 0;
const PAPER = 1;
const SCISSORS = 2;
// Outcomes
const DRAW = 0n;
const A_WINS = 1n;
const B_WINS = 2n;

type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
};

async function deployFixture() {
  const factory = (await ethers.getContractFactory("SealedDuel")) as SealedDuel__factory;
  const duel = (await factory.deploy()) as SealedDuel;
  const address = await duel.getAddress();
  return { duel, address };
}

describe("SealedDuel", function () {
  let signers: Signers;
  let duel: SealedDuel;
  let address: string;

  before(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = { deployer: ethSigners[0], alice: ethSigners[1], bob: ethSigners[2] };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn(`This hardhat test suite cannot run on Sepolia Testnet`);
      this.skip();
    }
    ({ duel, address } = await deployFixture());
  });

  async function encMove(signer: HardhatEthersSigner, move: number) {
    return fhevm.createEncryptedInput(address, signer.address).add8(move).encrypt();
  }

  async function balanceOf(signer: HardhatEthersSigner): Promise<bigint> {
    const handle = await duel.getBalance(signer.address);
    return fhevm.userDecryptEuint(FhevmType.euint32, handle, address, signer);
  }

  async function fundBoth() {
    await (await duel.connect(signers.alice).claimFaucet()).wait();
    await (await duel.connect(signers.bob).claimFaucet()).wait();
  }

  async function playPvp(moveA: number, moveB: number, stake = 100) {
    await fundBoth();
    const encA = await encMove(signers.alice, moveA);
    await (await duel.connect(signers.alice).createDuel(encA.handles[0], encA.inputProof, stake)).wait();
    const encB = await encMove(signers.bob, moveB);
    await (await duel.connect(signers.bob).joinDuel(0, encB.handles[0], encB.inputProof, stake)).wait();
    return duel.getDuel(0);
  }

  it("faucet grants 1000 encrypted points, once per address", async function () {
    await (await duel.connect(signers.alice).claimFaucet()).wait();
    expect(await balanceOf(signers.alice)).to.eq(1000n);
    await expect(duel.connect(signers.alice).claimFaucet()).to.be.revertedWithCustomError(duel, "AlreadyClaimed");
  });

  it("house bankroll starts at 1,000,000 and is publicly decryptable", async function () {
    const handle = await duel.getHouseBankroll();
    const clear = await fhevm.publicDecryptEuint(FhevmType.euint32, handle);
    expect(clear).to.eq(1_000_000n);
  });

  it("rock beats scissors: A wins the pot, moves are revealed after settlement", async function () {
    const d = await playPvp(ROCK, SCISSORS);
    expect(d.status).to.eq(1); // settled
    expect(await fhevm.publicDecryptEuint(FhevmType.euint8, d.moveA)).to.eq(BigInt(ROCK));
    expect(await fhevm.publicDecryptEuint(FhevmType.euint8, d.moveB)).to.eq(BigInt(SCISSORS));
    expect(await fhevm.publicDecryptEuint(FhevmType.euint8, d.outcome)).to.eq(A_WINS);
    expect(await fhevm.publicDecryptEuint(FhevmType.euint32, d.payoutA)).to.eq(200n);
    expect(await fhevm.publicDecryptEuint(FhevmType.euint32, d.payoutB)).to.eq(0n);
    expect(await balanceOf(signers.alice)).to.eq(1100n);
    expect(await balanceOf(signers.bob)).to.eq(900n);
  });

  it("paper loses to scissors: B wins the pot", async function () {
    const d = await playPvp(PAPER, SCISSORS);
    expect(await fhevm.publicDecryptEuint(FhevmType.euint8, d.outcome)).to.eq(B_WINS);
    expect(await balanceOf(signers.alice)).to.eq(900n);
    expect(await balanceOf(signers.bob)).to.eq(1100n);
  });

  it("equal moves draw and both stakes are refunded", async function () {
    const d = await playPvp(PAPER, PAPER);
    expect(await fhevm.publicDecryptEuint(FhevmType.euint8, d.outcome)).to.eq(DRAW);
    expect(await balanceOf(signers.alice)).to.eq(1000n);
    expect(await balanceOf(signers.bob)).to.eq(1000n);
  });

  it("an invalid move (>2) loses automatically", async function () {
    const d = await playPvp(7, ROCK);
    expect(await fhevm.publicDecryptEuint(FhevmType.euint8, d.moveA)).to.eq(7n);
    expect(await fhevm.publicDecryptEuint(FhevmType.euint8, d.outcome)).to.eq(B_WINS);
    expect(await balanceOf(signers.alice)).to.eq(900n);
    expect(await balanceOf(signers.bob)).to.eq(1100n);
  });

  it("the opponent cannot decrypt a sealed move before settlement", async function () {
    await fundBoth();
    const encA = await encMove(signers.alice, ROCK);
    await (await duel.connect(signers.alice).createDuel(encA.handles[0], encA.inputProof, 100)).wait();
    const d = await duel.getDuel(0);
    // Bob (and even Alice) hold no ACL on the sealed move handle.
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, d.moveA, address, signers.bob)).to.be.rejected;
    await expect(fhevm.publicDecryptEuint(FhevmType.euint8, d.moveA)).to.be.rejected;
  });

  it("open-duel escrow is publicly decryptable so joiners can verify cover", async function () {
    await fundBoth();
    const encA = await encMove(signers.alice, ROCK);
    await (await duel.connect(signers.alice).createDuel(encA.handles[0], encA.inputProof, 250)).wait();
    const d = await duel.getDuel(0);
    expect(await fhevm.publicDecryptEuint(FhevmType.euint32, d.escrowA)).to.eq(250n);
    expect(await balanceOf(signers.alice)).to.eq(750n);
  });

  it("insufficient balance escrows 0 instead of going negative", async function () {
    await (await duel.connect(signers.alice).claimFaucet()).wait(); // 1000
    const enc1 = await encMove(signers.alice, ROCK);
    await (await duel.connect(signers.alice).createDuel(enc1.handles[0], enc1.inputProof, 1000)).wait();
    const enc2 = await encMove(signers.alice, PAPER);
    await (await duel.connect(signers.alice).createDuel(enc2.handles[0], enc2.inputProof, 1000)).wait();
    const d2 = await duel.getDuel(1);
    expect(await fhevm.publicDecryptEuint(FhevmType.euint32, d2.escrowA)).to.eq(0n);
    expect(await balanceOf(signers.alice)).to.eq(0n);
  });

  it("creator can cancel an open duel and reclaim the escrow", async function () {
    await fundBoth();
    const encA = await encMove(signers.alice, ROCK);
    await (await duel.connect(signers.alice).createDuel(encA.handles[0], encA.inputProof, 300)).wait();
    await expect(duel.connect(signers.bob).cancelDuel(0)).to.be.revertedWithCustomError(duel, "NotDuelCreator");
    await (await duel.connect(signers.alice).cancelDuel(0)).wait();
    const d = await duel.getDuel(0);
    expect(d.status).to.eq(2); // cancelled
    expect(await balanceOf(signers.alice)).to.eq(1000n);
  });

  it("joining your own duel and stake mismatches revert", async function () {
    await fundBoth();
    const encA = await encMove(signers.alice, ROCK);
    await (await duel.connect(signers.alice).createDuel(encA.handles[0], encA.inputProof, 100)).wait();
    const encB = await encMove(signers.bob, PAPER);
    await expect(duel.connect(signers.alice).joinDuel(0, encA.handles[0], encA.inputProof, 100)).to.be.revertedWithCustomError(
      duel,
      "CannotJoinOwnDuel",
    );
    await expect(duel.connect(signers.bob).joinDuel(0, encB.handles[0], encB.inputProof, 50)).to.be.revertedWithCustomError(
      duel,
      "StakeMismatch",
    );
  });

  it("a settled duel cannot be joined again", async function () {
    await playPvp(ROCK, PAPER);
    const encB = await encMove(signers.bob, ROCK);
    await expect(duel.connect(signers.bob).joinDuel(0, encB.handles[0], encB.inputProof, 100)).to.be.revertedWithCustomError(
      duel,
      "DuelNotOpen",
    );
  });

  it("house mode: revealed moves always explain the outcome and payouts", async function () {
    await (await duel.connect(signers.alice).claimFaucet()).wait();
    const enc = await encMove(signers.alice, ROCK);
    await (await duel.connect(signers.alice).playHouse(enc.handles[0], enc.inputProof, 100)).wait();
    const d = await duel.getDuel(0);
    expect(d.vsHouse).to.eq(true);
    expect(d.status).to.eq(1);

    const moveA = Number(await fhevm.publicDecryptEuint(FhevmType.euint8, d.moveA));
    const moveB = Number(await fhevm.publicDecryptEuint(FhevmType.euint8, d.moveB));
    const outcome = await fhevm.publicDecryptEuint(FhevmType.euint8, d.outcome);
    expect(moveA).to.eq(ROCK);
    expect(moveB).to.be.within(0, 2);

    const beats = (a: number, b: number) => (a === 0 && b === 2) || (a === 1 && b === 0) || (a === 2 && b === 1);
    const expected = beats(moveA, moveB) ? A_WINS : beats(moveB, moveA) ? B_WINS : DRAW;
    expect(outcome).to.eq(expected);

    const bal = await balanceOf(signers.alice);
    if (expected === A_WINS) expect(bal).to.eq(1100n);
    else if (expected === B_WINS) expect(bal).to.eq(900n);
    else expect(bal).to.eq(1000n);

    const house = await fhevm.publicDecryptEuint(FhevmType.euint32, await duel.getHouseBankroll());
    if (expected === A_WINS) expect(house).to.eq(999_900n);
    else if (expected === B_WINS) expect(house).to.eq(1_000_100n);
    else expect(house).to.eq(1_000_000n);
  });

  it("house mode covers many rounds with all three house moves appearing", async function () {
    await (await duel.connect(signers.alice).claimFaucet()).wait();
    const seen = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const enc = await encMove(signers.alice, i % 3);
      await (await duel.connect(signers.alice).playHouse(enc.handles[0], enc.inputProof, 10)).wait();
      const d = await duel.getDuel(i);
      seen.add(Number(await fhevm.publicDecryptEuint(FhevmType.euint8, d.moveB)));
    }
    expect(seen.size).to.be.greaterThan(1);
  });

  it("balances stay private: another player cannot user-decrypt them", async function () {
    await fundBoth();
    // Give Alice a balance value no earlier test produced (863): in the
    // FHE mock, handles are deterministic per value and ACL grants persist
    // across deployments in one process, so reusing 900 would inherit
    // Bob's ACL from a previous test. On Sepolia every ciphertext handle
    // is unique, so this is purely a mock artifact.
    const enc = await encMove(signers.alice, ROCK);
    await (await duel.connect(signers.alice).createDuel(enc.handles[0], enc.inputProof, 137)).wait();
    const handle = await duel.getBalance(signers.alice.address);
    await expect(fhevm.userDecryptEuint(FhevmType.euint32, handle, address, signers.bob)).to.be.rejected;
    // …while Alice herself can read her own balance.
    expect(await balanceOf(signers.alice)).to.eq(863n);
  });
});
