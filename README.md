# GIWA PUMP

Testnet launchpad for GIWA Sepolia (91342), using `@ammora-protocol/sdk@0.4.4` and its `giwaSepoliaAutoRouteDeployment` catalog.

**Status: not installed, compiled or run.** It was written from the Ammora docs, which describe SDK 0.4.3.

## Setup (Node 22 or 24)

```bash
npm install --save-exact @ammora-protocol/sdk@0.4.4 --ignore-scripts
npm run check:sdk   # must report all exports found
npm run build       # fix any type errors before using a wallet
cp .env.example .env
npm run dev
```

## Operator setup

This app does not register Configs and needs no Config environment variable. It reads enabled Configs (latest 100 IDs) from the registry in the SDK catalog. These are public, not approved by anyone: check the partner recipient, which gets the partner fees. To earn them yourself, register your own Config (https://docs.ammora.org/guides/launchpad, section 2) on the **auto-route** generation.

"1.5%" is treated as the Config's `cliffFeeBps = 150`: the total curve trading fee at launch. It is not your net take, which is what remains after the protocol share and the Creator share. Check the fee schedule too, since the fee can change over time.

## Testnet walkthrough

1. Get test ETH from https://faucet.giwa.io and connect your wallet.
2. Load fee presets, choose a Config, enter name, symbol and metadata URI.
3. Preview creation, review fees and recipient, tick the box, confirm.
4. The curve address is filled into the trade form. You can also use "Load recent curves".
5. Preview a small ETH to WETH wrap and confirm.
6. Quote a small buy, then confirm within 30 seconds (approval, then swap).
7. Choose Sell, enter a token amount, quote and confirm.
8. Refresh Graduation status. At "Ready to migrate", preview migration and confirm. At "Graduated", the pool address is shown.

## Limits

- Verifies the V4 core contracts, not the full runtime-bytecode pin set in Ammora's `quickstart:swap` example.
- A buy that reaches the graduation boundary is allowed and may fill only partly; the plan shows the unused input. There is no separate spending review for it, so test with a throwaway Config first.
- No trading on the graduated pool, fee claims, or recovery of pending transactions after a page reload. Check the explorer before retrying.
- Check that your Config's graduation reserves are sufficient: https://docs.ammora.org/ai/launchpad-graduation-safety.md

## Vercel

Import the repo with the Vite preset (build `npm run build`, output `dist`), Node 24. Run `npm install` locally first and commit `package-lock.json`. `VITE_RPC_URL` is optional and public in the browser bundle.
