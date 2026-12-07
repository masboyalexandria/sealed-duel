import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Deploy SealedDuel and write deployments/<network>.json with the address,
 * deploy transaction hash and block number (public facts only).
 *
 * Sepolia:  SEPOLIA_PRIVATE_KEY=0x... npx hardhat run scripts/deploy.ts --network sepolia
 */
async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  console.log(`Network: ${network.name} (chainId ${network.chainId})`);
  console.log(`Deployer: ${deployer.address}`);

  const factory = await ethers.getContractFactory("SealedDuel");
  const duel = await factory.deploy();
  const tx = duel.deploymentTransaction();
  const receipt = await tx?.wait();
  const address = await duel.getAddress();

  console.log(`SealedDuel deployed at: ${address}`);
  console.log(`Deploy tx: ${receipt?.hash}`);
  console.log(`Block: ${receipt?.blockNumber}`);
  console.log(`Gas used: ${receipt?.gasUsed?.toString()}`);

  const out = {
    network: network.name,
    chainId: Number(network.chainId),
    contract: "SealedDuel",
    address,
    deployTx: receipt?.hash,
    blockNumber: receipt?.blockNumber,
    gasUsed: receipt?.gasUsed?.toString(),
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
  };
  const dir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${network.name}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(`Wrote ${file}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
