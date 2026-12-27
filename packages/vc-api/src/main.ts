import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startVcApi } from "./http.js";

const script = process.argv[1];
// Compare real paths, so that a path with a symlink in it, such as a "current" release, starts the server too.
if (script && existsSync(script) && realpathSync(script) === fileURLToPath(import.meta.url)) {
  const started = await startVcApi({ port: Number(process.env.VC_API_PORT ?? 9891) });
  console.log(`RWAIX VC-API http://${started.host}:${started.port}`);
  console.log(`eddsa-rdfc-2022 ${started.eddsaDid}`);
  console.log(`ecdsa-rdfc-2019 ${started.ecdsaDid}`);
}
