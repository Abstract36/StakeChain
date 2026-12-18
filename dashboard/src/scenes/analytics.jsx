import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Grid,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Paper,
  Typography,
  CircularProgress,
} from "@mui/material";
import { ethers } from "ethers";
import useWallet, { TARGET_CHAIN_ID } from "../hooks/useWallet";
import { withRpcRetry, pickProvider } from "../hooks/rpc";

const API_URL = process.env.REACT_APP_YIELDS_API || "http://localhost:4000";
const STACH_ADDRESS = process.env.REACT_APP_STACH_ADDRESS || "";
// first block to scan for the user's STACH events (contract deploy height)
const DEPLOY_BLOCK = Number(process.env.REACT_APP_STACH_DEPLOY_BLOCK || 53190000);
// eth_getLogs this far back now needs a paid archive token on both free RPCs
// this page uses (measured 2026-12-18: publicnode refuses anything past
// ~12-15M blocks behind head with "Archive requests require a personal
// token"). Deploy height is ~19M blocks back already, so scanning the full
// range is a permanent failure, not a flaky one — no retry fixes that.
// 5M blocks (~4 months on Base) stays comfortably inside the free window.
const HISTORY_WINDOW_BLOCKS = 5_000_000;

const STACH_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function rewards(address) view returns (uint256)",
  "function flexibleStakingUsers(address) view returns (uint256 tokenAmount, uint256 totalWeight, uint256 subYieldRewards)",
  "function lockedStakingUsers(address) view returns (uint256 tokenAmount, uint256 totalWeight, uint256 subYieldRewards)",
  "event Staked(address indexed user, bool indexed locked, uint256 amount, uint256 weight)",
  "event Unstaked(address indexed user, bool indexed locked, uint256 amount)",
  "event RewardsWithdrawn(address indexed user, uint256 amount)",
];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];
const VAULT_ABI = [
  "function maxWithdraw(address) view returns (uint256)",
  "event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)",
  "event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)",
];

// publicnode caps eth_getLogs at 50k blocks — scan in chunks
const queryChunked = async (contract, filter, fromBlock, latest) => {
  const CHUNK = 45000;
  const spans = [];
  for (let from = fromBlock; from <= latest; from += CHUNK) {
    spans.push([from, Math.min(from + CHUNK - 1, latest)]);
  }
  const batches = await Promise.all(
    spans.map(([a, b]) => contract.queryFilter(filter, a, b))
  );
  return batches.flat();
};

const fmt = (bn) =>
  bn
    ? Number(ethers.utils.formatEther(bn)).toLocaleString(undefined, {
        maximumFractionDigits: 4,
      })
    : "0";
const fmtUsd = (n) =>
  n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : `$${(n / 1e6).toFixed(1)}M`;

// ethers reports a timed-out eth_call as CALL_EXCEPTION / "missing revert
// data", which reads like a contract bug. These getters have no require()
// that could legitimately revert on a valid address, so that shape is always
// the RPC, not the contract — say that instead of the confusing raw message.
const describeRpcError = (e) => {
  const inner = e?.error || {};
  if (e?.code === "TIMEOUT" || inner.code === "TIMEOUT" || inner.reason === "timeout") {
    return "The Base RPC is slow to respond right now — this isn't about your stake. Try again in a moment.";
  }
  if (["CALL_EXCEPTION", "NETWORK_ERROR", "SERVER_ERROR"].includes(e?.code)) {
    return "Couldn't reach a working Base RPC endpoint right now. Try again in a moment.";
  }
  return String(e?.message || e);
};

const Analytics = () => {
  const { account, chainId, connect } = useWallet();
  const onTarget = chainId === TARGET_CHAIN_ID;
  const [stach, setStach] = useState(null);
  const [history, setHistory] = useState(null);
  const [earnPos, setEarnPos] = useState(null);
  const [market, setMarket] = useState(null);
  // set when the yields API answers 410 (project retired) instead of data,
  // so the page can say that instead of just rendering nothing
  const [apiRetired, setApiRetired] = useState(null);
  // set only once every RPC endpoint has failed, so the page can say that
  // instead of spinning forever on a load that silently gave up
  const [personalError, setPersonalError] = useState(null);

  // ----- personal: STACH positions (instant) + on-chain history (async) ---
  // Each call below retries on its own (withRpcRetry), rather than the whole
  // function retrying as one block: a single flaky call used to force
  // redoing every other call too, including ones that had already
  // succeeded, which multiplied one timeout into a much longer stall.
  const loadPersonal = useCallback(async () => {
    if (!account || !onTarget || !STACH_ADDRESS) return;
    const read = (fn) =>
      withRpcRetry((p) => fn(new ethers.Contract(STACH_ADDRESS, STACH_ABI, p)));

    // phase 1: four view calls — the cards render immediately
    const [balance, pending, flex, locked] = await Promise.all([
      read((c) => c.balanceOf(account)),
      read((c) => c.rewards(account)),
      read((c) => c.flexibleStakingUsers(account)),
      read((c) => c.lockedStakingUsers(account)),
    ]);
    setStach({
      balance,
      pending,
      flexStaked: flex.tokenAmount,
      lockedStaked: locked.tokenAmount,
      totalClaimed: null, // filled by phase 2
    });

    // phase 2: event history via the log RPC (chunked: 50k-block cap), bounded
    // to a recent window that stays inside free-tier RPC limits (see
    // HISTORY_WINDOW_BLOCKS above). Each event type's scan, and the
    // latest-block lookup, retries independently.
    const latest = await withRpcRetry((p) => p.getBlockNumber());
    const fromBlock = Math.max(DEPLOY_BLOCK, latest - HISTORY_WINDOW_BLOCKS);
    const scan = (filterOf) =>
      withRpcRetry((p) => {
        const c = new ethers.Contract(STACH_ADDRESS, STACH_ABI, p);
        return queryChunked(c, filterOf(c), fromBlock, latest);
      });
    const [stakes, unstakes, claims] = await Promise.all([
      scan((c) => c.filters.Staked(account)),
      scan((c) => c.filters.Unstaked(account)),
      scan((c) => c.filters.RewardsWithdrawn(account)),
    ]);
    const events = [...stakes, ...unstakes, ...claims]
      .sort((a, b) => b.blockNumber - a.blockNumber)
      .slice(0, 20);
    const uniqueBlocks = [...new Set(events.map((e) => e.blockNumber))];
    const ts = Object.fromEntries(
      (
        await Promise.all(
          uniqueBlocks.map((b) => withRpcRetry((p) => p.getBlock(b)))
        )
      ).map((b) => [b.number, b.timestamp])
    );
    const rows = events.map((e) => ({
      key: e.transactionHash + e.logIndex,
      date: new Date(ts[e.blockNumber] * 1000).toLocaleString(),
      kind:
        e.event === "Staked"
          ? `Stake (${e.args.locked ? "locked" : "flexible"})`
          : e.event === "Unstaked"
          ? `Unstake (${e.args.locked ? "locked" : "flexible"})`
          : "Rewards claimed",
      amount: fmt(e.args.amount),
    }));
    const totalClaimed = claims.reduce(
      (s, e) => s.add(e.args.amount),
      ethers.BigNumber.from(0)
    );
    setStach((prev) => ({ ...prev, totalClaimed }));
    setHistory(rows);
  }, [account, onTarget]);

  useEffect(() => {
    setPersonalError(null);
    loadPersonal().catch((e) => setPersonalError(describeRpcError(e)));
  }, [loadPersonal]);

  // ----- personal: lending deposits (Morpho vaults + Aave reserves) -----
  useEffect(() => {
    if (!account || !onTarget) return;
    (async () => {
      try {
        const vaultsRes = await (await fetch(`${API_URL}/vaults`)).json();
        if (vaultsRes?.error === "gone") {
          setApiRetired(vaultsRes);
          setEarnPos([]);
          return;
        }
        const { vaults } = vaultsRes;
        const p = await pickProvider();
        // Aave positions are plain aToken balances; ERC-4626 vaults report
        // maxWithdraw. allSettled so one unreadable market cannot blank the
        // whole section.
        const settled = await Promise.allSettled(
          vaults.map(async (v) => {
            if (v.protocol === "aave") {
              return new ethers.Contract(v.address, ERC20_ABI, p).balanceOf(account);
            }
            if (v.protocol === "moonwell") {
              // Compound-style: mToken balance times the exchange rate
              const mt = new ethers.Contract(
                v.address,
                [
                  "function balanceOf(address) view returns (uint256)",
                  "function exchangeRateStored() view returns (uint256)",
                ],
                p
              );
              const [bal, rate] = await Promise.all([
                mt.balanceOf(account),
                mt.exchangeRateStored(),
              ]);
              return bal.mul(rate).div(ethers.BigNumber.from(10).pow(18));
            }
            return new ethers.Contract(v.address, VAULT_ABI, p).maxWithdraw(account);
          })
        );
        const bals = settled.map((r) =>
          r.status === "fulfilled" ? r.value : ethers.BigNumber.from(0)
        );
        // phase 1: balances alone — the positions render in well under a
        // second instead of waiting on the event scans below
        const positions = vaults
          .map((v, i) => ({ v, bal: bals[i] }))
          .filter(({ bal }) => !bal.isZero())
          .map(({ v, bal }) => ({
            ...v,
            deposited: Number(ethers.utils.formatUnits(bal, v.asset.decimals)),
            earned: undefined, // undefined = still loading, null = unavailable
            _bal: bal,
          }));
        setEarnPos(positions);
        if (!positions.length) return;

        // phase 2: earned = current value minus net deposits, from vault
        // events. One shared head block, every position scanned in
        // parallel; Aave aTokens emit Mint/Burn instead, and an empty
        // ERC-4626 scan would read as "all of it is profit", so they stay
        // blank rather than wrong.
        const latest = await p.getBlockNumber();
        const withPnl = await Promise.all(
          positions.map(async (pos) => {
            if (pos.protocol !== "morpho") return { ...pos, earned: null };
            try {
              const vc = new ethers.Contract(pos.address, VAULT_ABI, p);
              const [deps, wds] = await Promise.all([
                queryChunked(vc, vc.filters.Deposit(null, account), DEPLOY_BLOCK, latest),
                queryChunked(vc, vc.filters.Withdraw(null, null, account), DEPLOY_BLOCK, latest),
              ]);
              const sum = (evs) =>
                evs.reduce((s, e) => s.add(e.args.assets), ethers.BigNumber.from(0));
              const net = sum(deps).sub(sum(wds));
              return {
                ...pos,
                earned: Number(ethers.utils.formatUnits(pos._bal.sub(net), pos.asset.decimals)),
              };
            } catch {
              return { ...pos, earned: null };
            }
          })
        );
        setEarnPos(withPnl);
      } catch {
        setEarnPos([]);
      }
    })();
  }, [account, onTarget]);

  // ----- market summary (secondary) -----
  useEffect(() => {
    fetch(`${API_URL}/yields`)
      .then((r) => r.json())
      .then((d) => {
        if (d?.error === "gone") {
          setApiRetired(d);
          setMarket([]);
        } else {
          setMarket(d.pools || []);
        }
      })
      .catch(() => setMarket([]));
  }, []);

  const marketStats = useMemo(() => {
    if (!market || !market.length) return null;
    const tvl = market.reduce((s, p) => s + p.tvlUsd, 0);
    const top = market.reduce((m, p) => (p.apy > m.apy ? p : m), market[0]);
    return { tvl, top, count: market.length };
  }, [market]);

  return (
    <Box m="20px">
      <Typography variant="h3" fontWeight="bold" mb={1}>
        Portfolio
      </Typography>
      <Typography variant="body1" color="text.secondary" mb={3}>
        Your positions, history and earnings — read directly from the chain.
      </Typography>

      {!account ? (
        <Button
          variant="contained"
          onClick={() => connect({ ensureChain: true }).catch(() => {})}
          disabled={!window.ethereum}
          sx={{ mb: 3 }}
        >
          {window.ethereum ? "Connect wallet to see your stats" : "No wallet detected"}
        </Button>
      ) : !onTarget ? (
        <Typography color="warning.main" mb={3}>
          Switch the wallet to the app's network to load your positions.
        </Typography>
      ) : !stach ? (
        personalError ? (
          <Typography color="error" mb={3}>
            Couldn't read your positions from the chain: {personalError}
          </Typography>
        ) : (
          <Box display="flex" justifyContent="center" p={4}>
            <CircularProgress />
          </Box>
        )
      ) : (
        <>
          <Grid container spacing={2} mb={3}>
            {[
              ["STACH in wallet", `${fmt(stach.balance)}`],
              ["Staked (flexible)", `${fmt(stach.flexStaked)}`],
              ["Staked (locked)", `${fmt(stach.lockedStaked)}`],
              ["Pending rewards", `${fmt(stach.pending)}`],
              ["Rewards claimed (recent)", `${fmt(stach.totalClaimed)}`],
            ].map(([label, value]) => (
              <Grid item xs={6} md={2.4} key={label}>
                <Card sx={{ height: "100%" }}>
                  <CardContent>
                    <Typography variant="body2" color="text.secondary">
                      {label}
                    </Typography>
                    <Typography variant="h5" fontWeight="bold">
                      {value}
                    </Typography>
                  </CardContent>
                </Card>
              </Grid>
            ))}
          </Grid>

          {earnPos && earnPos.length > 0 && (
            <>
              <Typography variant="h5" mb={1}>
                Lending positions
              </Typography>
              <Grid container spacing={2} mb={3}>
                {earnPos.map((v) => (
                  <Grid item xs={12} sm={6} md={4} key={v.address}>
                    <Card>
                      <CardContent>
                        <Typography variant="body2" color="text.secondary">
                          {v.name || v.symbol} <Chip size="small" label={`${v.apy}% APY`} sx={{ ml: 1 }} />
                        </Typography>
                        <Typography variant="h5" fontWeight="bold">
                          {v.deposited.toLocaleString(undefined, { maximumFractionDigits: 4 })}{" "}
                          {v.asset.symbol}
                        </Typography>
                        {v.earned != null && (
                          <Typography
                            variant="body2"
                            color={v.earned >= 0 ? "success.main" : "text.secondary"}
                          >
                            {v.earned >= 0 ? "+" : ""}
                            {v.earned.toLocaleString(undefined, { maximumFractionDigits: 6 })}{" "}
                            {v.asset.symbol} earned
                          </Typography>
                        )}
                      </CardContent>
                    </Card>
                  </Grid>
                ))}
              </Grid>
            </>
          )}

          <Typography variant="h5" mb={0.5}>
            History
          </Typography>
          <Typography variant="body2" color="text.secondary" mb={1}>
            Last ~4 months — older activity needs an archive RPC this page
            doesn't have.
          </Typography>
          {history === null && personalError ? (
            // loadPersonal() can fail after the cards already rendered —
            // phase 1 (balances) succeeded, phase 2 (event scan) didn't —
            // so say so instead of leaving "Reading your history…" up forever
            <Typography color="error" mb={3}>
              Couldn't read your history from the chain: {personalError}
            </Typography>
          ) : history === null ? (
            // the scan walks the chain in chunks, so say so instead of
            // showing an empty result that looks like an answer
            <Box display="flex" alignItems="center" gap={1} mb={3}>
              <CircularProgress size={16} />
              <Typography color="text.secondary">Reading your history from the chain…</Typography>
            </Box>
          ) : !history.length ? (
            <Typography color="text.secondary" mb={3}>
              No STACH activity yet — stake something and it will show up here.
            </Typography>
          ) : (
            <TableContainer component={Paper} sx={{ mb: 3, maxWidth: 720 }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>When</TableCell>
                    <TableCell>Action</TableCell>
                    <TableCell align="right">Amount (STACH)</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {history.map((r) => (
                    <TableRow key={r.key}>
                      <TableCell>{r.date}</TableCell>
                      <TableCell>{r.kind}</TableCell>
                      <TableCell align="right">{r.amount}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </>
      )}

      {apiRetired && (
        <Typography color="text.secondary" mb={2}>
          Market data and lending positions are unavailable — the StakeChain
          API was retired on {apiRetired.retiredAt}.{" "}
          <a href={apiRetired.postmortem} target="_blank" rel="noreferrer">
            See the postmortem
          </a>
          . Your STACH stake and rewards above still read live from the chain.
        </Typography>
      )}

      {marketStats && (
        <>
          <Typography variant="h5" mb={1}>
            Market snapshot
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {marketStats.count} Base pools tracked · combined TVL{" "}
            {fmtUsd(marketStats.tvl)} · top APY {marketStats.top.apy}% (
            {marketStats.top.project})
          </Typography>
        </>
      )}
    </Box>
  );
};

export default Analytics;
