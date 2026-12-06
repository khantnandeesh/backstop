// Moves spare testnet HBAR from the buyer wallet: vault collateral and gas money for the underwriter.
import { ethers } from "ethers";
import { provider, vaultArtifact, toUnits, toValue, gasFor, balanceOf } from "../src/config.mjs";
const [toVault = 0, toUnderwriter = 0] = process.argv.slice(2).map(Number);
const buyer = new ethers.NonceManager(new ethers.Wallet(process.env.BUYER_KEY, provider));
const vault = new ethers.Contract(process.env.VAULT_ADDRESS, vaultArtifact().abi, buyer);
if (toVault > 0) { await (await vault.deposit(await gasFor(vault.deposit, [], { value: toValue(toUnits(toVault)) }))).wait(); console.log("vault +", toVault); }
if (toUnderwriter > 0) {
  const to = new ethers.Wallet(process.env.UNDERWRITER_KEY).address;
  await (await buyer.sendTransaction({ to, value: toValue(toUnits(toUnderwriter)), gasLimit: 60000 })).wait(); console.log("underwriter +", toUnderwriter);
}
console.log("vault", await balanceOf(process.env.VAULT_ADDRESS));
