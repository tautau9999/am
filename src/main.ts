import {
  AMMORA_FEE_POLICY_VERSION, AmmoraV4LaunchCurveClient, PreparedExactInputSwap,
  ammoraLaunchFactoryV4Abi, ammoraLaunchPoolV4Abi, buildCreateAmmoraV4Launch,
  getAmmoraV4ConfigAtBlock, getAmmoraV4NextConfigId, giwaSepoliaAutoRoute,
  giwaSepoliaAutoRouteDeployment as deployment, parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4MigratedReceipt, resolveAmmoraFinalizedHead, verifyAmmoraV4CoreAtBlock,
} from "@ammora-protocol/sdk";
import {
  createPublicClient, createWalletClient, custom, defineChain, encodeFunctionData, erc20Abi,
  formatEther, formatUnits, getAddress, http, parseAbi, parseEther, parseUnits, zeroAddress,
  type Address, type Hex,
} from "viem";

const PREFERRED_BPS = 150;
const rpc = import.meta.env.VITE_RPC_URL || deployment.chain.rpcUrls[0];
const chain = defineChain({ id: deployment.chain.id, name: deployment.chain.name,
  nativeCurrency: deployment.chain.nativeCurrency, rpcUrls: { default: { http: [rpc] } } });
const client = createPublicClient({ chain, transport: http(rpc) });
// The catalog types optional fields across protocol versions, so narrow once and check at runtime.
const c = deployment.contracts.launch as unknown as Record<"factory" | "configRegistry" | "graduationAdapter" | "feePolicy", Address>;
if (!c.factory || !c.configRegistry || !c.graduationAdapter || !c.feePolicy) throw new Error("SDK catalog is incomplete");
const core = { configRegistry: c.configRegistry, launchFactory: c.factory,
  graduationAdapter: c.graduationAdapter, feePolicy: c.feePolicy };
const weth = deployment.contracts.tokens.wrappedNative as Address;
const eth = (window as any).ethereum;

const el = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
const val = (id: string) => el(id).value.trim();
const log = (s: string) => { el("log").textContent = s + "\n" + el("log").textContent; };
const show = (o: unknown) => JSON.stringify(o, (_, v) => typeof v === "bigint" ? v.toString() : v, 2);

let account: Address | undefined;
let pending: (() => Promise<void>) | undefined;
let busy = false;

function clearPlan() { pending = undefined; el("plan").hidden = true; el("ok").checked = false; el<HTMLButtonElement>("confirm").disabled = true; }
function preview(title: string, rows: Record<string, unknown>, run: () => Promise<void>) {
  clearPlan();
  el("title").textContent = title;
  el("rows").textContent = Object.entries(rows).map(([k, v]) => `${k}: ${typeof v === "object" ? show(v) : v}`).join("\n");
  pending = run; el("plan").hidden = false;
}
async function wallet() {
  if (!account) throw new Error("Connect a wallet first");
  if (await eth.request({ method: "eth_chainId" }) !== "0x" + chain.id.toString(16)) throw new Error("Switch your wallet to GIWA Sepolia");
  const [now] = await eth.request({ method: "eth_accounts" });
  if (!now || getAddress(now) !== account) throw new Error("Wallet account changed. Preview again");
  return createWalletClient({ account, chain, transport: custom(eth) });
}
let minBlock = 0n; // receipt block of a launch made or picked here, so it can be read at once
async function snapshot() {
  const head = await resolveAmmoraFinalizedHead([client], giwaSepoliaAutoRoute.finality);
  const block = head > minBlock ? head : minBlock;
  await verifyAmmoraV4CoreAtBlock(client, core, block);
  return block;
}
async function gasEstimate(tx: { to: Address; data?: Hex; value?: bigint }) {
  const [gas, price] = await Promise.all([client.estimateGas({ account: account!, ...tx }), client.getGasPrice()]);
  return `about ${formatEther(gas * price)} ETH (execution only; any L1 data fee is extra)`;
}
async function send(tx: { to: Address; data?: Hex; value?: bigint }) {
  const w = await wallet();
  await client.call({ account: account!, ...tx }); // simulate against current state
  const hash = await w.sendTransaction(tx);
  log(`Submitted ${hash}. Do not resend while unconfirmed.`);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Transaction reverted: " + hash);
  log("Confirmed " + hash);
  return receipt;
}

async function connect() {
  if (!eth) throw new Error("No browser wallet found");
  const [a] = await eth.request({ method: "eth_requestAccounts" });
  const id = "0x" + chain.id.toString(16);
  try { await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: id }] }); }
  catch (e: any) {
    if (e.code !== 4902) throw e;
    await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: id, chainName: chain.name,
      nativeCurrency: chain.nativeCurrency, rpcUrls: [deployment.chain.rpcUrls[0]] }] });
  }
  account = getAddress(a); el("who").textContent = account;
}

async function loadConfigs() {
  const block = await snapshot();
  const next = await getAmmoraV4NextConfigId(client, c.configRegistry, block);
  const found: { id: bigint; bps: number; recipient: Address; mine: boolean }[] = [];
  for (let id = next - 1n; id > 0n && id >= next - 100n; id--) {
    el("feeNote").textContent = `Reading Config #${id}…`;
    try {
      const e = await getAmmoraV4ConfigAtBlock(client, c.configRegistry, id, block);
      if (e.enabled) found.push({ id, bps: Number(e.config.cliffFeeBps), recipient: e.identity.feeClaimer,
        mine: !!account && e.identity.feeClaimer.toLowerCase() === account.toLowerCase() });
    } catch { log(`Skipped Config #${id}: read failed`); }
  }
  // Closest to 1.5%; on a tie, your own Config, then the oldest.
  found.sort((x, y) => Math.abs(x.bps - PREFERRED_BPS) - Math.abs(y.bps - PREFERRED_BPS)
    || Number(y.mine) - Number(x.mine) || Number(x.id - y.id));
  const select = el<HTMLSelectElement>("config");
  select.length = 1;
  for (const f of found) select.add(new Option(`${f.bps / 100}% | #${f.id} | ${f.mine ? "yours" : "partner " + f.recipient}`, String(f.id)));
  const best = found[0];
  select.value = best ? String(best.id) : "";
  el("feeNote").textContent = !best ? "No enabled Config found."
    : `Fees available: ${[...new Set(found.map((f) => f.bps))].sort((x, y) => x - y).map((b) => b / 100 + "%").join(", ")}. `
      + `Selected #${best.id} at ${best.bps / 100}%. ` + (best.mine ? "Partner fees go to your wallet."
      : `Partner fees go to ${best.recipient}, not to you.`);
}

function useCurve(curve: Address, block: bigint) {
  el("curve").value = curve;
  if (block > minBlock) minBlock = block;
  localStorage.setItem("curve", curve);
  clearPlan();
  el("curve").scrollIntoView({ behavior: "smooth", block: "center" });
}

async function listCurves() {
  const select = el<HTMLSelectElement>("curves");
  select.length = 1;
  let to = await client.getBlockNumber(), count = 0;
  for (let page = 0; page < 10 && count < 10 && to > 0n; page++) {
    const from = to > 9999n ? to - 9999n : 0n;
    const logs = await client.getLogs({ address: c.factory, fromBlock: from, toBlock: to });
    for (const hash of [...new Set(logs.map((l) => l.transactionHash))].reverse()) {
      if (count >= 10) break;
      const receipt = await client.getTransactionReceipt({ hash });
      try {
        const made = parseAmmoraV4LaunchCreatedReceipt(receipt, c.factory);
        const symbol = await client.readContract({ address: made.token, abi: erc20Abi, functionName: "symbol" });
        select.add(new Option(`${symbol} | ${made.curve}`, `${made.curve}:${receipt.blockNumber}`));
        count++;
      } catch { /* not a launch */ }
    }
    to = from > 0n ? from - 1n : 0n;
  }
  log(count ? `Found ${count} recent curves` : "No launches found in the scanned blocks");
}

async function previewCreate() {
  await wallet();
  const [id, name, symbol, uri] = [val("config"), val("name"), val("symbol"), val("uri")];
  if (!id || !name || !symbol || !uri) throw new Error("Choose a Config and fill in name, symbol and URI");
  const block = await snapshot();
  const e = await getAmmoraV4ConfigAtBlock(client, c.configRegistry, BigInt(id), block);
  if (!e.enabled) throw new Error("Config is disabled");
  const built = buildCreateAmmoraV4Launch({ name, symbol, metadataURI: uri, creatorMetadataURI: uri,
    tokenDecimals: e.config.tokenDecimals }, BigInt(id), e.config.poolCreationFee);
  const tx = { to: c.factory, ...built };
  preview("Create token", {
    "Token": `${name} (${symbol})`, "Creator (you)": account, "Factory": c.factory,
    "Creation fee": formatEther(built.value ?? 0n) + " ETH", "Network gas": await gasEstimate(tx),
    "Curve trading fee at launch": Number(e.config.cliffFeeBps) / 100 + "%",
    "Creator share of non-protocol fees": Number(e.config.creatorShareOfNonProtocolBps) / 100 + "%",
    "Partner fee recipient": e.identity.feeClaimer, "Config hash": e.configHash,
    "Full policy (check fee schedule)": e.config,
    "Transactions": "1. createLaunch",
  }, async () => {
    const receipt = await send(tx);
    const created = parseAmmoraV4LaunchCreatedReceipt(receipt, c.factory);
    const { blockNumber } = receipt;
    useCurve(created.curve, blockNumber);
    log(`Token ${created.token}\nCurve ${created.curve}\nFilled into the trade form.`);
  });
}

async function curveAt(block: bigint) {
  const curve = getAddress(val("curve"));
  const sdk = new AmmoraV4LaunchCurveClient(client, curve, core);
  const state = await sdk.getStateAtBlock(block);
  const token = await client.readContract({ address: c.factory, abi: ammoraLaunchFactoryV4Abi, functionName: "tokenForCurve", args: [curve], blockNumber: block });
  if (token === zeroAddress || token.toLowerCase() !== state.baseToken.toLowerCase()
    || state.feePolicy.toLowerCase() !== c.feePolicy.toLowerCase() || state.feePolicyVersion !== AMMORA_FEE_POLICY_VERSION)
    throw new Error("Curve is not from the pinned factory and fee policy");
  return { curve, sdk, state };
}

async function previewWrap() {
  await wallet();
  const value = parseEther(val("wrapAmt"));
  if (value <= 0n) throw new Error("Enter a positive amount");
  const tx = { to: weth, value, data: encodeFunctionData({ abi: parseAbi(["function deposit() payable"]), functionName: "deposit" }) };
  preview("Wrap ETH", { "Wrap": val("wrapAmt") + " ETH to WETH", "WETH contract": weth, "Network gas": await gasEstimate(tx) },
    async () => { await send(tx); });
}

async function previewTrade() {
  await wallet();
  const side = val("side"), slippage = Number(val("slip")), amountText = val("amount");
  if (!Number.isInteger(slippage) || slippage < 0 || slippage > 1000) throw new Error("Slippage must be 0 to 1000 bps");
  const { curve, state } = await curveAt(await snapshot());
  const tokenIn = side === "sell" ? state.baseToken : state.quoteToken;
  const tokenOut = side === "sell" ? state.quoteToken : state.baseToken;
  const meta = (address: Address) => Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
    client.readContract({ address, abi: erc20Abi, functionName: "symbol" })]);
  const [[inDec, inSym], [outDec, outSym]] = await Promise.all([meta(tokenIn), meta(tokenOut)]);
  const amountIn = parseUnits(amountText, inDec);
  if (amountIn <= 0n) throw new Error("Enter a positive amount");
  if (await client.readContract({ address: tokenIn, abi: erc20Abi, functionName: "balanceOf", args: [account!] }) < amountIn)
    throw new Error(`Not enough ${inSym}`);
  let fee = 0n, left = 0n;
  const payer = account!;
  const prepared = await PreparedExactInputSwap.create({ client, chainId: chain.id, payer, quoteTtlMs: 30_000, createPlan: async () => {
    const block = await snapshot();
    const { sdk, state: now } = await curveAt(block);
    if (now.status !== 1) throw new Error("Curve is not active. See Graduation");
    const inspect = (sdk as any).inspectExactInputAtBlock;
    if (!inspect) throw new Error("This SDK cannot run the dust check; trading is disabled. Run npm run check:sdk");
    const { quote, fill, wouldLeaveTerminalDust } = await sdk.inspectExactInputAtBlock(amountIn, side === "sell", block);
    if (fill.kind === "terminal-dust" || wouldLeaveTerminalDust) throw new Error("This order hits terminal dust. Try a smaller amount or ask the operator");
    if (side === "sell" && fill.kind !== "full") throw new Error("Sell cannot fill in full. Enter less");
    fee = quote.fee; left = quote.amountLeft;
    const min = quote.amountOut * BigInt(10_000 - slippage) / 10_000n || 1n;
    const deadline = (await client.getBlock()).timestamp + 1200n;
    return {
      transaction: { to: curve, data: encodeFunctionData({ abi: ammoraLaunchPoolV4Abi, functionName: "swapExactInput",
        args: [amountIn, min, side === "sell", fill.allowPartialFill, payer, deadline] }) },
      approvalRequirements: [{ token: tokenIn, spender: curve, amount: quote.amountIn }],
      quoteBlockNumber: block,
      quote: { model: "dbc" as const, pool: curve, tokenIn, inputAsset: "erc20" as const, tokenOut, amountIn,
        fillableAmountIn: quote.amountIn, remainderAmountIn: quote.amountLeft, expectedAmountOut: quote.amountOut,
        minimumAmountOut: min, feeAmount: quote.fee, feeToken: null, priceImpactBps: null, recipient: payer, details: {} },
    };
  } });
  const q = prepared.quote;
  preview(side === "buy" ? "Buy" : "Sell", {
    "You pay (max)": `${amountText} ${inSym}`, "Expected": `${formatUnits(q.expectedAmountOut, outDec)} ${outSym}`,
    "Minimum received": `${formatUnits(q.minimumAmountOut, outDec)} ${outSym}`,
    "Trading fee (raw units, included in quote)": fee, "Unused input (raw)": left,
    "Network gas": "Your wallet shows it for each signature",
    "Transactions": `1. exact approval of ${inSym} to the curve (if allowance is short)\n2. swapExactInput on ${curve}`,
    "Quote": "Snapshot at block " + q.quoteBlockNumber + ". Expires in 30 seconds",
  }, async () => {
    const result = await prepared.execute(await wallet(), { onStatus: (s) => log(show(s)) });
    log(`Swap ${result.hash}; received (raw) ${result.amountReceived ?? "unverified, check the explorer"}`);
  });
}

async function status() {
  const block = await snapshot();
  const { state } = await curveAt(block);
  const label = ["Uninitialized", "Active on the curve", "Ready to migrate", "Graduated"][state.status] ?? "Unknown";
  el("grad").textContent = `${label} (block ${block})\n` + (state.status === 3 ? `Pool: ${state.canonicalPool}\n` : "") + show(state);
}

async function previewMigrate() {
  await wallet();
  const block = await snapshot();
  const { curve, sdk, state } = await curveAt(block);
  if (state.status !== 2) throw new Error("Migration needs status Ready to migrate");
  const plan = await sdk.planMigrateAtBlock(block);
  preview("Migrate to pool", { "Curve": curve, "Network gas": await gasEstimate(plan.transaction as any), "Transactions": "1. migrate" },
    async () => { log("Pool " + parseAmmoraV4MigratedReceipt(await send(plan.transaction as any), curve).canonicalPool); });
}

function on(id: string, action: () => Promise<void>) {
  el(id).addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    try { await action(); } catch (e: any) { log("Error: " + (e.shortMessage ?? e.message)); }
    busy = false;
  });
}
on("connect", connect); on("load", loadConfigs); on("list", listCurves); on("create", previewCreate);
on("wrap", previewWrap); on("trade", previewTrade); on("status", status); on("migrate", previewMigrate);
on("confirm", async () => { const run = pending; if (!run || !el("ok").checked) return; clearPlan(); await run(); });
el("ok").addEventListener("change", () => { el<HTMLButtonElement>("confirm").disabled = !el("ok").checked; });
el("curves").addEventListener("change", () => {
  const [curve, block] = val("curves").split(":");
  if (curve) useCurve(curve as Address, BigInt(block));
});
el("curve").value = localStorage.getItem("curve") ?? "";
el("cancel").addEventListener("click", clearPlan);
document.querySelectorAll("input:not(#ok),select").forEach((i) => i.addEventListener("input", clearPlan));
eth?.on?.("accountsChanged", () => { account = undefined; el("who").textContent = "Reconnect"; clearPlan(); });
eth?.on?.("chainChanged", clearPlan);
