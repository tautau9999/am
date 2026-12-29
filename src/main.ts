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
const core = { configRegistry: c.configRegistry, launchFactory: c.factory,
  graduationAdapter: c.graduationAdapter, feePolicy: c.feePolicy };
const weth = deployment.contracts.tokens.wrappedNative as Address;

let eth: any = (window as any).ethereum;
const providers: any[] = [];
window.addEventListener("eip6963:announceProvider", (event: any) => {
  if (event.detail?.provider && !providers.includes(event.detail.provider)) {
    providers.push(event.detail.provider);
    if (!eth) eth = event.detail.provider;
  }
});
window.dispatchEvent(new Event("eip6963:requestProvider"));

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
  pending = run;
  el("plan").hidden = false;
  el("plan").scrollIntoView({ behavior: "smooth", block: "center" });
}
async function wallet() {
  if (!account || !eth) throw new Error("Hãy bấm Connect Wallet trước");
  if (await eth.request({ method: "eth_chainId" }) !== "0x" + chain.id.toString(16)) throw new Error("Hãy chuyển mạng ví sang GIWA Sepolia");
  const [now] = await eth.request({ method: "eth_accounts" });
  if (!now || getAddress(now) !== account) throw new Error("Tài khoản ví đã đổi, hãy bấm lại");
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
  return `~${formatEther(gas * price)} ETH`;
}
async function send(tx: { to: Address; data?: Hex; value?: bigint }) {
  const w = await wallet();
  await client.call({ account: account!, ...tx });
  const hash = await w.sendTransaction(tx);
  log(`Đã gửi tx: ${hash}`);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Giao dịch thất bại: " + hash);
  log("Thành công: " + hash);
  return receipt;
}

async function connect() {
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((r) => setTimeout(r, 250));
  eth = providers[0] || (window as any).ethereum;
  if (!eth) throw new Error("Không tìm thấy ví! Hãy mở link web này bên trong trình duyệt của app ví (MetaMask/OKX/Rabby/Trust) hoặc bật Brave Wallet.");
  const [a] = await eth.request({ method: "eth_requestAccounts" });
  const id = "0x" + chain.id.toString(16);
  try { await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: id }] }); }
  catch (e: any) {
    if (e.code !== 4902) throw e;
    await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: id, chainName: chain.name,
      nativeCurrency: chain.nativeCurrency, rpcUrls: [deployment.chain.rpcUrls[0]] }] });
  }
  account = getAddress(a);
  el("who").textContent = "Đã kết nối: " + account;
  log("Đã kết nối ví: " + account);
  await loadConfigs();
}

async function loadConfigs() {
  log("Đang tải danh sách cấu hình phí...");
  const block = await snapshot();
  const next = await getAmmoraV4NextConfigId(client, c.configRegistry, block);
  const found: { id: bigint; bps: number; recipient: Address; mine: boolean }[] = [];
  for (let id = next - 1n; id > 0n && id >= next - 50n; id--) {
    try {
      const e = await getAmmoraV4ConfigAtBlock(client, c.configRegistry, id, block);
      if (e.enabled) found.push({ id, bps: Number(e.config.cliffFeeBps), recipient: e.identity.feeClaimer,
        mine: !!account && e.identity.feeClaimer.toLowerCase() === account.toLowerCase() });
    } catch { /* skip */ }
  }
  found.sort((x, y) => Math.abs(x.bps - PREFERRED_BPS) - Math.abs(y.bps - PREFERRED_BPS)
    || Number(y.mine) - Number(x.mine) || Number(x.id - y.id));
  const select = el<HTMLSelectElement>("config");
  select.length = 1;
  for (const f of found) select.add(new Option(`${f.bps / 100}% | #${f.id} | ${f.mine ? "của bạn" : "partner"}`, String(f.id)));
  const best = found[0];
  select.value = best ? String(best.id) : "";
  el("feeNote").textContent = best ? `Đã chọn gói #${best.id} (phí ${best.bps / 100}%)` : "Không tìm thấy gói phí";
  log(best ? `Tải xong ${found.length} gói phí.` : "Không có gói phí nào.");
}

function useCurve(curve: Address, block: bigint) {
  el("curve").value = curve;
  if (block > minBlock) minBlock = block;
  localStorage.setItem("curve", curve);
  clearPlan();
}

async function listCurves() {
  log("Đang tìm các token gần đây...");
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
        select.add(new Option(`${symbol} | ${made.curve.slice(0, 10)}...`, `${made.curve}:${receipt.blockNumber}`));
        count++;
      } catch { /* skip */ }
    }
    to = from > 0n ? from - 1n : 0n;
  }
  log(count ? `Tìm thấy ${count} token.` : "Chưa tìm thấy token nào.");
}

async function previewCreate() {
  await wallet();
  const [id, name, symbol, uri] = [val("config"), val("name"), val("symbol"), val("uri")];
  if (!id || !name || !symbol || !uri) throw new Error("Hãy chọn Config và nhập đủ Tên, Ký hiệu, URI");
  const block = await snapshot();
  const e = await getAmmoraV4ConfigAtBlock(client, c.configRegistry, BigInt(id), block);
  const built = buildCreateAmmoraV4Launch({ name, symbol, metadataURI: uri, creatorMetadataURI: uri,
    tokenDecimals: e.config.tokenDecimals }, BigInt(id), e.config.poolCreationFee);
  const tx = { to: c.factory, ...built };
  preview("Tạo Token", {
    "Token": `${name} (${symbol})`,
    "Phí tạo": formatEther(built.value ?? 0n) + " ETH",
    "Gas dự kiến": await gasEstimate(tx),
  }, async () => {
    const receipt = await send(tx);
    const created = parseAmmoraV4LaunchCreatedReceipt(receipt, c.factory);
    useCurve(created.curve, receipt.blockNumber);
    log(`Tạo thành công! Curve: ${created.curve}`);
  });
}

async function curveAt(block: bigint) {
  const curve = getAddress(val("curve"));
  const sdk = new AmmoraV4LaunchCurveClient(client, curve, core);
  const state = await sdk.getStateAtBlock(block);
  return { curve, sdk, state };
}

async function previewWrap() {
  await wallet();
  const value = parseEther(val("wrapAmt"));
  if (value <= 0n) throw new Error("Nhập số ETH > 0");
  const tx = { to: weth, value, data: encodeFunctionData({ abi: parseAbi(["function deposit() payable"]), functionName: "deposit" }) };
  preview("Đổi ETH sang WETH", { "Số lượng": val("wrapAmt") + " ETH", "Gas dự kiến": await gasEstimate(tx) },
    async () => { await send(tx); });
}

async function previewTrade() {
  await wallet();
  const side = val("side"), slippage = Number(val("slip")), amountText = val("amount");
  const { curve, state } = await curveAt(await snapshot());
  const tokenIn = side === "sell" ? state.baseToken : state.quoteToken;
  const tokenOut = side === "sell" ? state.quoteToken : state.baseToken;
  const meta = (address: Address) => Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
    client.readContract({ address, abi: erc20Abi, functionName: "symbol" })]);
  const [[inDec, inSym], [outDec, outSym]] = await Promise.all([meta(tokenIn), meta(tokenOut)]);
  const amountIn = parseUnits(amountText, inDec);
