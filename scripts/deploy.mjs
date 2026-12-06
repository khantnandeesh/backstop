// Deploys BackstopVault, allows the feeds, seeds collateral and funds the buyer agent.
import { ethers } from "ethers";
import fs from "node:fs";
import { provider, vaultArtifact, FEEDS, toUnits, toValue, balanceOf, gasFor } from "../src/config.mjs";

const base = new ethers.Wallet(process.env.UNDERWRITER_KEY, provider);
const underwriter = new ethers.NonceManager(base);
const COLLATERAL = Number(process.env.SEED_COLLATERAL || 40);
const BUYER_FUNDS = Number(process.env.SEED_BUYER || 20);
console.log("deployer", base.address, "balance", await balanceOf(base.address));

const { abi, bytecode } = vaultArtifact();
const factory = new ethers.ContractFactory(abi, bytecode, underwriter);
const deployGas = await provider.estimateGas({ ...(await factory.getDeployTransaction(base.address)), from: base.address });
const vault = await factory.deploy(base.address, { gasLimit: (deployGas * 115n) / 100n });
await vault.deploymentTransaction().wait();
const address = await vault.getAddress();
console.log("vault", address, "tx", vault.deploymentTransaction().hash);

for (const [sym, f] of Object.entries(FEEDS)) {
  await (await vault.setFeed(f.feed, true, await gasFor(vault.setFeed, [f.feed, true]))).wait();
  console.log("feed allowed", sym, f.feed);
}
await (await vault.deposit(await gasFor(vault.deposit, [], { value: toValue(toUnits(COLLATERAL)) }))).wait();
console.log("collateral deposited", COLLATERAL);
if (process.env.BUYER_KEY && BUYER_FUNDS > 0) {
  const buyer = new ethers.Wallet(process.env.BUYER_KEY).address;
  const t = { to: buyer, value: toValue(toUnits(BUYER_FUNDS)) };
  const g = await provider.estimateGas({ ...t, from: base.address });
  await (await underwriter.sendTransaction({ ...t, gasLimit: (g * 12n) / 10n })).wait();
  console.log("buyer funded", buyer, BUYER_FUNDS);
}
const ENV_FILE = process.env.DOTENV_CONFIG_PATH || ".env";
if (fs.existsSync(ENV_FILE)) {
  const env = fs.readFileSync(ENV_FILE, "utf8");
  fs.writeFileSync(ENV_FILE, /^VAULT_ADDRESS=.*$/m.test(env) ? env.replace(/^VAULT_ADDRESS=.*$/m, "VAULT_ADDRESS=" + address) : env + "\nVAULT_ADDRESS=" + address + "\n");
}
console.log("done. VAULT_ADDRESS=" + address);
