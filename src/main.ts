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
let minBlock = 0n;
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
  await client.call({ account: account!, ...tx });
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

