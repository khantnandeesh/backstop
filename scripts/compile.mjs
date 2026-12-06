import solc from "solc";
import fs from "node:fs";
const src = fs.readFileSync(new URL("../contracts/BackstopVault.sol", import.meta.url), "utf8");
const input = {
  language: "Solidity",
  sources: { "BackstopVault.sol": { content: src } },
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "paris", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
};
const out = JSON.parse(solc.compile(JSON.stringify(input)));
const errs = (out.errors || []).filter((e) => e.severity === "error");
if (errs.length) { console.error(errs.map((e) => e.formattedMessage).join("\n")); process.exit(1); }
fs.mkdirSync(new URL("../build/", import.meta.url), { recursive: true });
for (const [name, c] of Object.entries(out.contracts["BackstopVault.sol"])) {
  fs.writeFileSync(new URL(`../build/${name}.json`, import.meta.url), JSON.stringify({ abi: c.abi, bytecode: "0x" + c.evm.bytecode.object }, null, 1));
  console.log("compiled", name, c.evm.bytecode.object.length / 2, "bytes");
}
