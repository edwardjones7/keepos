// The owner's brokerage accounts through SnapTrade Personal. The only file that talks to SnapTrade, and it
// only ever reads. brokerage connections are read-only on SnapTrade's side too (type "read"), which is
// the real guarantee, because Rook runs with full shell access and could read this key.
// Personal keys identify the user, so calls carry no userId or userSecret, and the SDK does the signing.
// Results stay in memory: nothing raw is written to disk or logged.

const SECURITY_KINDS = new Set(["stock", "etf", "mutualfund", "adr", "cef", "preferred_stock"]);
/** Positions may drift from the account total by rounding and delayed prices, but not by this much. */
const RECONCILE_TOLERANCE = 0.01;

export const snaptradeConfigured = () => Boolean(process.env.SNAPTRADE_CLIENT_ID && process.env.SNAPTRADE_CONSUMER_KEY);

let client;
async function api() {
  if (!client) {
    const { Snaptrade, SnaptradeAuth } = await import("snaptrade-typescript-sdk");
    client = new Snaptrade({ auth: SnaptradeAuth.personalApiKey({ clientId: process.env.SNAPTRADE_CLIENT_ID, consumerKey: process.env.SNAPTRADE_CONSUMER_KEY }) });
  }
  return client;
}

/** SDK errors carry the signed request, so only the status ever leaves this file. */
function reason(err) {
  const status = err?.status ?? err?.response?.status;
  if (status === 401 || status === 403) return `SnapTrade refused the key (${status}). Check SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY.`;
  if (status === 429) return "SnapTrade rate limit reached (429). Try again in a few minutes.";
  return status ? `SnapTrade returned ${status}.` : "SnapTrade didn't respond.";
}

const num = (s) => {
  if (s === null || s === undefined || s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

const mask = (acct) => {
  const s = String(acct ?? "").trim();
  return s ? `…${s.slice(-4)}` : "";
};

function kindOf(instrument) {
  // brokerage's core money market is the account's cash, even though it arrives as a fund.
  if (instrument?.kind === "cash" || /money market/i.test(instrument?.description ?? "")) return "cash";
  if (instrument?.kind === "option") return "option";
  return SECURITY_KINDS.has(instrument?.kind) ? "security" : "other";
}

/**
 * One account's rows in the snapshot shape the rest of the portfolio code uses. Exported for tests.
 * `cost_basis` is per share, so the position's cost is units times it. An option's price is per share
 * and a contract covers 100. The balance's `cash` is not added: at brokerage it's the money market row
 * again, so adding it would count that money twice.
 */
export function toPositions(account, rows) {
  return rows.map((r) => {
    const kind = kindOf(r.instrument);
    const units = num(r.units), price = num(r.price), basis = num(r.cost_basis);
    const scale = kind === "option" ? 100 : 1;
    return {
      account: mask(account.number),
      accountName: account.name ?? "",
      symbol: r.instrument?.symbol ?? r.instrument?.raw_symbol ?? "?",
      description: r.instrument?.description ?? "",
      quantity: units,
      price,
      value: (units ?? 0) * (price ?? 0) * scale,
      cost: kind === "cash" || units == null || basis == null ? null : units * basis * scale,
      kind,
      currency: r.currency ?? "USD",
    };
  });
}

/** Says so when the rows don't add up to the account's own total, the sign of a missing holding. Exported for tests. */
export function reconcile(account, positions) {
  const total = num(account.balance?.total?.amount);
  if (!total) return undefined;
  const sum = positions.reduce((s, p) => s + p.value, 0);
  if (Math.abs(sum / total - 1) <= RECONCILE_TOLERANCE) return undefined;
  return `${account.name || "An account"}: positions add up to ${(sum / total * 100).toFixed(1)}% of the total SnapTrade reports, so something may be missing.`;
}

/** Every open account's holdings. One account failing is reported, and never hides the others. */
export async function fetchHoldings() {
  const c = await api();
  let accounts, connections;
  try {
    [accounts, connections] = await Promise.all([c.accountInformation.listUserAccounts({}), c.connections.listBrokerageAuthorizations({})]);
  } catch (err) {
    throw new Error(reason(err));
  }
  const open = accounts.data.filter((a) => a.status !== "closed");
  const settled = await Promise.allSettled(open.map((a) => c.accountInformation.getAllAccountPositions({ accountId: a.id })));

  const positions = [], failures = [], warnings = [], asOf = [];
  settled.forEach((r, i) => {
    const account = open[i];
    if (r.status === "rejected") {
      failures.push({ account: account.name || mask(account.number), reason: reason(r.reason) });
      return;
    }
    const rows = toPositions(account, r.value.data.results ?? []);
    positions.push(...rows);
    const off = reconcile(account, rows);
    if (off) warnings.push(off);
    const synced = account.sync_status?.holdings?.last_successful_sync;
    if (synced) asOf.push(synced);
  });
  for (const conn of connections.data) {
    if (conn.disabled) warnings.push(`The ${conn.brokerage?.name ?? "brokerage"} connection needs reconnecting in the SnapTrade dashboard, so holdings may be out of date.`);
  }
  const foreign = [...new Set(positions.map((p) => p.currency).filter((x) => x !== "USD"))];
  if (foreign.length) warnings.push(`Some holdings are in ${foreign.join(", ")}. They're added as reported, not converted to USD.`);

  return {
    source: "snaptrade",
    importedAt: new Date().toISOString(),
    syncedAt: asOf.sort()[0], // the oldest account, so this never oversells how fresh the data is
    total: positions.reduce((s, p) => s + p.value, 0),
    positions,
    failures,
    warnings,
  };
}

/**
 * SnapTrade's estimated value of the open accounts by day, oldest first. It's experimental and can have
 * gaps, so it's for the trend, not a record. Days before an account was funded come back as 0.
 */
export async function fetchValueHistory() {
  const c = await api();
  let accounts;
  try {
    accounts = await c.accountInformation.listUserAccounts({});
  } catch (err) {
    throw new Error(reason(err));
  }
  const open = accounts.data.filter((a) => a.status !== "closed");
  const settled = await Promise.allSettled(open.map((a) => c.accountInformation.getAccountBalanceHistory({ accountId: a.id })));
  // A day summed from only some accounts would look like a crash, so it's all of them or nothing.
  if (settled.some((r) => r.status === "rejected")) return [];
  const byDay = new Map();
  for (const r of settled) {
    for (const h of r.value.data.history ?? []) {
      const day = String(h.date).slice(0, 10), value = num(h.total_value);
      if (value) byDay.set(day, (byDay.get(day) ?? 0) + value);
    }
  }
  return [...byDay].map(([date, value]) => ({ date, value })).sort((x, y) => x.date.localeCompare(y.date));
}

/** Recent transactions, newest first. Empty accounts are simply empty. */
export async function fetchActivity(days) {
  const c = await api();
  let accounts;
  try {
    accounts = await c.accountInformation.listUserAccounts({});
  } catch (err) {
    throw new Error(reason(err));
  }
  const startDate = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const open = accounts.data.filter((a) => a.status !== "closed");
  const settled = await Promise.allSettled(open.map((a) => c.accountInformation.getAccountActivities({ accountId: a.id, startDate })));
  const items = settled.flatMap((r) => (r.status === "fulfilled" ? r.value.data.data ?? [] : [])).map((t) => ({
    date: String(t.trade_date ?? t.settlement_date ?? "").slice(0, 10),
    type: t.type ?? "",
    symbol: t.symbol?.symbol ?? t.option_symbol?.ticker ?? "",
    units: num(t.units),
    price: num(t.price),
    amount: num(t.amount),
    currency: t.currency?.code ?? "USD",
  }));
  return {
    items: items.sort((x, y) => y.date.localeCompare(x.date)),
    failed: settled.filter((r) => r.status === "rejected").length,
  };
}
