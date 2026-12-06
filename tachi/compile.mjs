// Compiles contracts/BackstopTachi.sol for Tachi (Cancun rules; Prague is not supported there).
// `EVM_VERSION=shanghai node compile.mjs` builds the same source for the local ganache test.
import solc from "solc";
import fs from "node:fs";

const evmVersion = process.env.EVM_VERSION || "cancun";
const outDir = new URL(evmVersion === "cancun" ? "./build/" : `./build/${evmVersion}/`, import.meta.url);
const src = fs.readFileSync(new URL("./contracts/BackstopTachi.sol", import.meta.url), "utf8");
const input = {
  language: "Solidity",
  sources: { "BackstopTachi.sol": { content: src } },
  settings: { optimizer: { enabled: true, runs: 1 }, viaIR: process.env.NO_IR ? false : true, evmVersion, metadata: { bytecodeHash: "none", appendCBOR: false }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
};
const out = JSON.parse(solc.compile(JSON.stringify(input)));
const errs = (out.errors || []).filter((e) => e.severity === "error");
if (errs.length) { console.error(errs.map((e) => e.formattedMessage).join("\n")); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });
for (const [name, c] of Object.entries(out.contracts["BackstopTachi.sol"])) {
  if (!c.evm.bytecode.object) continue; // interfaces
  fs.writeFileSync(new URL(`${name}.json`, outDir), JSON.stringify({ abi: c.abi, bytecode: "0x" + c.evm.bytecode.object }, null, 1));
  console.log("compiled", name, c.evm.bytecode.object.length / 2, "bytes", `(${evmVersion})`);
}
