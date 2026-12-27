/**
 * A read-only check of Delta Exchange India's TESTNET order history (ADR-177, GAPS #210 a). NOT a unit test; never
 * run under NODE_ENV=test.
 *
 *   pnpm --filter @hapiecoin/venues check:delta-history
 *
 * It asks for the trader's own TESTNET key at a prompt that does not echo, sends about fifteen signed GET requests to
 * the testnet and writes a report to the system's temp folder. What it asks and what the report holds:
 * `delta-history-check.ts`.
 *
 * Use the prompt. `DELTA_TESTNET_API_KEY` and `DELTA_TESTNET_API_SECRET` are read from the environment only for a
 * shell with no terminal; a value typed on a command line to set them can stay in the shell's history.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkWithoutRedirects } from "../src/delta/read-only.js";
import { runCheck } from "./delta-history-check.js";

if (process.env["NODE_ENV"] === "test") {
  throw new Error("check-delta-order-history.ts calls the testnet and must not run in the test environment");
}

/** Read a line from the terminal without showing it. */
function askHidden(label: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error("no terminal to ask at: set DELTA_TESTNET_API_KEY and DELTA_TESTNET_API_SECRET in the environment"));
      return;
    }
    process.stdout.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const done = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stdout.write("\n");
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          done();
          resolve(value.trim());
          return;
        }
        if (ch === "\u0003") {
          done();
          reject(new Error("stopped"));
          return;
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<number> {
  const apiKey = (process.env["DELTA_TESTNET_API_KEY"] ?? "").trim() || (await askHidden("Delta Exchange India TESTNET api key (not shown): "));
  const apiSecret = (process.env["DELTA_TESTNET_API_SECRET"] ?? "").trim() || (await askHidden("Delta Exchange India TESTNET api secret (not shown): "));
  return runCheck({ apiKey, apiSecret, inner: networkWithoutRedirects, report: join(tmpdir(), "hapiecoin-delta-history-check.json") });
}

// the exit code is set and the process left to end by itself: on Windows, process.exit() straight after a network
// call can trip an assertion inside Node while its sockets are still closing
main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  },
);
