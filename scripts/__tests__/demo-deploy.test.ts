// MER-112 demo deploy script (scripts/demo/deploy.sh). A stand-in `ssh` on PATH records the
// script each command sends to the server; for `secrets` it runs that script locally against a
// temporary folder, so the .env merge is exercised for real.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");
const script = join(root, "scripts/demo/deploy.sh");

type Run = { code: number; out: string; err: string; sent: string; dir: string };

async function run(args: string[], o: { input?: string; sshExit?: number; execute?: boolean; dir?: string } = {}): Promise<Run> {
  const bin = mkdtempSync(join(tmpdir(), "demo-ssh-"));
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "demo-srv-"));
  const sent = join(bin, "sent");
  // The stand-in keeps the remote script; with EXECUTE=1 it also runs it with bash.
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\ncat > "${sent}"\n[ "$EXECUTE" = 1 ] && exec bash "${sent}"\nexit \${SSH_EXIT:-0}\n`);
  chmodSync(join(bin, "ssh"), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, DEMO_DIR: dir, SSH_EXIT: String(o.sshExit ?? 0), EXECUTE: o.execute ? "1" : "0", HOME: process.env.HOME ?? "/tmp" };
  return new Promise((resolve) => {
    const child = execFile("bash", [script, ...args], { env }, (e, stdout, stderr) => {
      resolve({ code: e ? (e as { code: number }).code : 0, out: stdout, err: stderr, sent: existsSync(sent) ? readFileSync(sent, "utf8") : "", dir });
    });
    child.stdin!.end(o.input ?? "");
  });
}

describe("demo deploy script (MER-112)", () => {
  it("prints usage for a missing or unknown command and sends nothing", async () => {
    for (const args of [[], ["deploy"], ["frobnicate", "root@203.0.113.7"]]) {
      const r = await run(args);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/deploy\s+HOST \[REF\]/);
      expect(r.sent).toBe("");
    }
  });

  it("refuses a malformed host or ref before connecting", async () => {
    expect((await run(["deploy", "root@x; rm -rf /"])).sent).toBe("");
    const r = await run(["deploy", "root@203.0.113.7", "main; curl evil"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/REF must be/);
    expect(r.sent).toBe("");
  });

  it("deploys the requested ref detached, with the deploy key, and waits for status.sh", async () => {
    const r = await run(["deploy", "root@203.0.113.7", "claude/some-branch"]);
    expect(r.code).toBe(0);
    expect(r.sent).toContain('GIT_SSH_COMMAND="ssh -i ~/.ssh/meridian_deploy');
    expect(r.sent).toContain('rev-parse --verify -q "origin/claude/some-branch^{commit}"');
    expect(r.sent).toContain('git checkout -q --detach "$sha"');
    expect(r.sent).toContain("docker compose up -d --build --remove-orphans");
    expect(r.sent).toMatch(/if sh status\.sh .*echo "\$sha" >> .*\.deploys; exit 0; fi/);
    expect(r.sent).toMatch(/No secrets yet/);
    expect((await run(["deploy", "root@203.0.113.7"])).sent).toContain('"origin/main^{commit}"');
  });

  it("exits non-zero when the server side fails", async () => {
    expect((await run(["deploy", "root@203.0.113.7"], { sshExit: 1 })).code).toBe(1);
    expect((await run(["status", "root@203.0.113.7"], { sshExit: 3 })).code).toBe(3);
  });

  it("never touches devnet keys, and setup only creates a read-only deploy key", async () => {
    const src = readFileSync(script, "utf8");
    expect(src).not.toMatch(/\.devnet\/|KEYPAIR|keys\//);
    const r = await run(["setup", "root@203.0.113.7"]);
    expect(r.sent).toMatch(/ssh-keygen -q -t ed25519 -N '' -C meridian-demo-deploy -f ~\/\.ssh\/meridian_deploy/);
    expect(r.sent).toMatch(/leave write access off/);
    expect(r.sent).toMatch(/ufw allow 22\/tcp .*ufw allow 80\/tcp .*ufw allow 443/);
  });

  it("secrets: writes the .env with mode 600, keeps generated values on re-run, and never echoes a secret", async () => {
    const input = "https://devnet.helius-rpc.com/?api-key=HELIUSSECRET\nHERMESSECRET\n";
    const first = await run(["secrets", "root@203.0.113.7"], { input, execute: true });
    expect(first.code).toBe(0);
    const envPath = join(first.dir, "deployments/demo/.env");
    const env = readFileSync(envPath, "utf8");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(env).toContain("HELIUS_DEVNET_URL=https://devnet.helius-rpc.com/?api-key=HELIUSSECRET\n");
    expect(env).toContain("HERMES_API_KEY=HERMESSECRET\n");
    expect(env).toMatch(/^JWT_SECRET=[0-9a-f]{64}$/m);
    expect(env).toMatch(/^PG_PASSWORD=[0-9a-f]{32}$/m);
    expect(env).toMatch(/^DEMO_HOST=meridian-[0-9-]+\.sslip\.io$/m);
    expect(first.out + first.err).not.toMatch(/HELIUSSECRET|HERMESSECRET/);

    // A second run in the same folder replaces the two secrets and keeps the generated ones.
    const second = await run(["secrets", "root@203.0.113.7"], { input: "https://devnet.helius-rpc.com/?api-key=NEW\nNEWHERMES\n", execute: true, dir: first.dir });
    expect(second.code).toBe(0);
    const env2 = readFileSync(envPath, "utf8");
    expect(env2).toContain("api-key=NEW\n");
    expect(env2).toContain("HERMES_API_KEY=NEWHERMES\n");
    expect(env2).not.toContain("HELIUSSECRET");
    for (const k of ["JWT_SECRET", "PG_PASSWORD", "DEMO_HOST"]) {
      const line = (t: string) => t.split("\n").find((l) => l.startsWith(`${k}=`));
      expect(line(env2), k).toBe(line(env));
      expect(env2.split("\n").filter((l) => l.startsWith(`${k}=`))).toHaveLength(1);
    }
  });

  it("secrets: refuses a mainnet or non-https RPC URL and sends nothing", async () => {
    for (const url of ["http://devnet.helius-rpc.com/?api-key=x", "https://mainnet.helius-rpc.com/?api-key=x"]) {
      const r = await run(["secrets", "root@203.0.113.7"], { input: `${url}\nkey\n` });
      expect(r.code).toBe(1);
      expect(r.sent).toBe("");
    }
  });

  it("rollback picks the last successful deploy that is not the running one", async () => {
    const src = readFileSync(script, "utf8");
    expect(src).toMatch(/grep -vx "\\\$cur" \$DIR\/\.deploys \| tail -1/);
    const r = await run(["rollback", "root@203.0.113.7"]);
    expect(r.code).toBe(1); // the stand-in answers nothing: no earlier deploy on record
    expect(r.err).toMatch(/no earlier successful deploy/);
  });
});
