// MER-01 / SEC-07: every environment variable the code reads is listed in .env.example, no value
// there looks like a private key, and no config file names a mainnet RPC URL.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");
const files = execFileSync("git", ["ls-files"], { cwd: root }).toString().split("\n").filter(Boolean);

/** Variables only test runners and CI read; they are not configuration. */
const RUNNER_ONLY = /^(CI|TEST_[A-Z_]+|REQUIRE_[A-Z_]+|UPDATE_GOLDEN|EVAL_[A-Z_]+|LITESVM_[A-Z_]+)$/;
const isTest = (f: string) => /(^|\/)(test|tests|__tests__|e2e)\//.test(f) || /\.test\.tsx?$/.test(f) || /vitest\.config|playwright\.config/.test(f);
const READS = [
  /process\.env\.([A-Z][A-Z0-9_]+)/g,
  /process\.env\[\s*"([A-Z][A-Z0-9_]+)"\s*\]/g,
  /\b(?:env|need)\(\s*"([A-Z][A-Z0-9_]+)"/g,
  /std::env::var\(\s*"([A-Z][A-Z0-9_]+)"/g,
];

const example = readFileSync(join(root, ".env.example"), "utf8");
const listed = new Map(example.split("\n").filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const));

describe(".env.example (MER-01, SEC-07)", () => {
  it("lists every variable the services, scripts, app and program read", () => {
    const missing = new Map<string, string>();
    for (const f of files) {
      if (!/\.(ts|tsx|mjs|js|rs)$/.test(f) || isTest(f)) continue;
      const src = readFileSync(join(root, f), "utf8");
      for (const re of READS) {
        for (const m of src.matchAll(re)) {
          const v = m[1]!;
          if (!listed.has(v) && !RUNNER_ONLY.test(v) && !missing.has(v)) missing.set(v, f);
        }
      }
    }
    expect(Object.fromEntries(missing)).toEqual({});
  });

  it("holds no private-key-looking value and no mainnet URL", () => {
    for (const [k, v] of listed) {
      expect(v, k).not.toMatch(/^\[\s*\d+(\s*,\s*\d+){31,}\s*\]$/); // a keypair JSON array
      expect(v, k).not.toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,}$/); // a base58 secret key
      expect(v, k).not.toMatch(/main-?net/i);
    }
    // Same check over the committed config files.
    for (const f of files.filter((x) => /(^|\/)(compose\.ya?ml|Anchor\.toml|\.env\.example|deployments\/[^/]+\.json)$/.test(x))) {
      expect(readFileSync(join(root, f), "utf8"), f).not.toMatch(/https?:\/\/[^\s"']*main-?net/i);
    }
  });
});
