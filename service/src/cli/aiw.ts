#!/usr/bin/env node
import "../core/quiet.js";
const { main } = await import("./main.js");
const code = await main(process.argv.slice(2)).catch((e: any) => { console.error(`aiw: ${e?.message ?? e}`); return 1; });
process.exitCode = code;
// Every command has finished its work when main() returns. A connection left open by a client (e.g. the Atlassian
// sign-in's keep-alive) must not keep a finished command running for ever – it looked like `aiw conventions detect`
// never ended. The timer is unref'd: a process with nothing left open still ends at once, on its own.
setTimeout(() => process.exit(code), 200).unref();
