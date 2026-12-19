/** Make the vendor's browser SDK and decoder workers available to Next.js. */
import { cp, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(dirname(fileURLToPath(import.meta.resolve("bedrock-agentcore/browser/live-view"))), "nice-dcv-web-client-sdk");
const output = fileURLToPath(new URL("../public/nice-dcv-web-client-sdk", import.meta.url));
await mkdir(output, { recursive: true });
for (const directory of ["dcvjs-esm", "dcv-ui"]) {
  await cp(resolve(source, directory), resolve(output, directory), { recursive: true });
}

// Replay runs in an isolated static document. Keep the original vendor license with the assets.
const replay = dirname(fileURLToPath(import.meta.resolve("@rrweb/replay")));
const player = fileURLToPath(new URL("../public/recording-player/vendor", import.meta.url));
await mkdir(player, { recursive: true });
await cp(resolve(replay, "replay.umd.cjs"), resolve(player, "replay.js"));
await cp(resolve(replay, "style.css"), resolve(player, "replay.css"));
