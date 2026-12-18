import { ethers } from "ethers";

// mainnet.base.org times out on topic getLogs; base-rpc.publicnode.com
// answers getLogs in ~1s but rate-limits plain calls under load (measured
// 2026-12-18: "Rate limit (1200rqs/60s) reached" on the very first call from
// a single IP). Neither is reliable alone, so every chain read in the
// dashboard rotates through both, with backoff — the same fix api/stats.js
// already applies to this exact failure mode on the API side.
export const RPC_ENDPOINTS = (
  process.env.REACT_APP_BASE_RPC ||
  "https://base-rpc.publicnode.com,https://mainnet.base.org"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const rpcProvider = (i = 0) =>
  new ethers.providers.JsonRpcProvider({
    url: RPC_ENDPOINTS[i % RPC_ENDPOINTS.length],
    timeout: 15000,
  });

export async function withRpcRetry(
  fn,
  { attempts = RPC_ENDPOINTS.length * 2, baseDelayMs = 500 } = {}
) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn(rpcProvider(i));
    } catch (e) {
      last = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** i));
    }
  }
  throw last;
}

// For code that needs one provider object to pass around for several ad hoc
// calls against different contracts, rather than wrapping each call
// individually: probes with a cheap request and returns the first endpoint
// that answers.
export const pickProvider = () => withRpcRetry((p) => p.getBlockNumber().then(() => p));
