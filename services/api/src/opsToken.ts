/**
 * Mints an ops agent token (MER-90) for the draft-only admin routes. Run by an operator who
 * holds JWT_SECRET; the agent gets only the token, never the secret or any wallet key.
 *
 *   JWT_SECRET=... node dist/src/opsToken.js market-ops [days=7]
 *
 * The subject must also be listed in the API's OPS_AGENTS for the token to be accepted.
 */
import { signJwt } from "../../shared/src/auth.js";

export const OPS_AGENT_NAMES = ["lifecycle-watch", "incident", "settlement-triage", "market-ops", "reconciliation"];
export const MAX_OPS_TOKEN_DAYS = 30;

export function mintOpsToken(agent: string, secret: string, nowS: number, days = 7): string {
  if (!OPS_AGENT_NAMES.includes(agent)) throw new Error(`unknown agent ${agent}; one of ${OPS_AGENT_NAMES.join(", ")}`);
  if (!(days > 0 && days <= MAX_OPS_TOKEN_DAYS)) throw new Error(`days must be 1..${MAX_OPS_TOKEN_DAYS}`);
  return signJwt({ sub: `agent:${agent}`, iat: nowS, exp: nowS + Math.round(days * 86_400), ops: true }, secret);
}

if (process.argv[1]?.endsWith("opsToken.js")) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is required");
  console.log(mintOpsToken(process.argv[2] ?? "", secret, Math.floor(Date.now() / 1000), Number(process.argv[3] ?? 7)));
}
