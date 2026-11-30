/**
 * MER-90 / AGT-01: no ops agent environment may contain the market-creator, settler, admin or
 * upgrade key, or anything that could sign or mint a token (any keypair, private key, seed
 * phrase, the API's JWT secret). Run in CI on every agent deployment manifest
 * (services/agents/deploy/*.json) and the agents Dockerfile.
 *
 * A manifest names, per agent, its env vars (`value` for plain config, `secretRef` for a value the
 * platform injects), its DB role and whether its RPC key is read-only.
 */
import { AGENTS, ALLOWLIST, validateAllowlist } from "./policy.js";

export interface EnvVar {
  name: string;
  value?: string;
  secretRef?: string;
}

export interface AgentDeployment {
  agent: string;
  dbRole: string;
  rpcReadOnly: boolean;
  env: EnvVar[];
}

export interface Manifest {
  environment: string;
  agents: AgentDeployment[];
}

/** Env names that carry a signing key or a token-minting secret. */
const FORBIDDEN_NAME = [
  /KEYPAIR/i, /PRIVATE[_-]?KEY/i, /SECRET[_-]?KEY/i, /SEED/i, /MNEMONIC/i, /\bJWT_SECRET\b/i,
  /(MARKET_)?CREATOR/i, /SETTLER/i, /UPGRADE/i, /\bADMIN_(KEY|SIGNER_KEY|AUTHORITY_KEY)\b/i, /DEPLOYER/i, /PAYER/i,
];
/** Values that look like key material: keypair JSON (64 numbers), a base58 64-byte secret, a key file path. */
const FORBIDDEN_VALUE = [
  /^\s*\[\s*\d{1,3}(\s*,\s*\d{1,3}){63}\s*\]\s*$/,
  /^[1-9A-HJ-NP-Za-km-z]{86,90}$/,
  /(\.config\/solana|\.devnet\/keys|id\.json|keypair[^/]*\.json|-keypair\.json)/i,
  /BEGIN (EC |OPENSSH |)PRIVATE KEY/,
];
/** The variables an agent is allowed to have (anything else fails, so new secrets get reviewed). */
export const ALLOWED_ENV = new Set([
  "AGENT", "AGENT_PG_URL", "AUDIT_PG_URL", "REDIS_URL", "RPC_URL", "HERMES_URL", "HERMES_API_KEY", "API_URL", "TXB_URL", "OPS_AGENT_TOKEN",
  "CLOSE_REF_URL", "CLOSE_REF_KEY", "STATUS_WEBHOOK", "DISPUTE_WALLET", "POLL_S", "LOG_LEVEL", "NODE_ENV", "TZ",
]);

export function checkManifest(m: Manifest, file = "manifest"): string[] {
  const problems: string[] = [];
  try {
    validateAllowlist(ALLOWLIST);
  } catch (e) {
    problems.push(`${file}: ${(e as Error).message}`);
  }
  const seen = new Set<string>();
  for (const a of m.agents ?? []) {
    const at = `${file}: ${a.agent}`;
    if (!(AGENTS as readonly string[]).includes(a.agent)) problems.push(`${at}: unknown agent`);
    seen.add(a.agent);
    if (a.dbRole !== "ops_readonly") problems.push(`${at}: dbRole must be ops_readonly, got ${a.dbRole}`);
    if (a.rpcReadOnly !== true) problems.push(`${at}: RPC key must be read-only`);
    for (const v of a.env ?? []) {
      if (FORBIDDEN_NAME.some((r) => r.test(v.name))) problems.push(`${at}: env ${v.name} looks like a signing key or secret`);
      else if (!ALLOWED_ENV.has(v.name)) problems.push(`${at}: env ${v.name} is not on the agent env allowlist`);
      for (const s of [v.value, v.secretRef]) {
        if (typeof s === "string" && FORBIDDEN_VALUE.some((r) => r.test(s))) problems.push(`${at}: env ${v.name} holds key material`);
      }
      if (v.name === "AGENT_PG_URL" && typeof v.value === "string" && !/\/\/ops_readonly[:@]/.test(v.value)) problems.push(`${at}: AGENT_PG_URL must connect as ops_readonly`);
    }
  }
  for (const a of AGENTS) if (!seen.has(a)) problems.push(`${file}: no deployment for ${a}`);
  return problems;
}

/** The image must not copy or mount any key material. */
export function checkDockerfile(text: string, file = "Dockerfile"): string[] {
  return text.split("\n").flatMap((l, i) =>
    /^\s*(COPY|ADD|ENV|ARG|VOLUME)\b/i.test(l) && (FORBIDDEN_NAME.some((r) => r.test(l)) || FORBIDDEN_VALUE.some((r) => r.test(l)) || /\.json\b/.test(l) && /key/i.test(l))
      ? [`${file}:${i + 1}: ${l.trim()} brings key material into the image`]
      : [],
  );
}
