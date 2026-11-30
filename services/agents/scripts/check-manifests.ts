/**
 * CI: `npm run check:manifests` fails when any agent deployment manifest or the agents image
 * would carry a signing key (MER-90, AGT-01).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDockerfile, checkManifest, Manifest } from "../src/manifest.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const problems: string[] = [];
const dir = join(root, "deploy");
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
if (files.length === 0) problems.push("no manifests in services/agents/deploy");
for (const f of files) problems.push(...checkManifest(JSON.parse(readFileSync(join(dir, f), "utf8")) as Manifest, `deploy/${f}`));
problems.push(...checkDockerfile(readFileSync(join(root, "Dockerfile"), "utf8")));
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`agent manifests OK (${files.length} file(s)): no creator, settler, admin or upgrade key in any agent environment`);
