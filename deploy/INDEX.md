# Optional bridge index

The site works without D1. An unbound Worker returns 503 on API reads and skips
Cron. The browser then uses the existing RPC and archive readers. A connected
EVM address is sent to the same origin to look up its public log history.

## Provisioning and migrations

Both environments are already bound in [wrangler.jsonc](../wrangler.jsonc)
(`dusk-bridge-testnet` and `dusk-bridge-mainnet`). To set up a fresh database
in a new environment, run `deploy/node_modules/.bin/wrangler d1 create <name>`,
add its `BRIDGE_DB` binding in `wrangler.jsonc`, and apply migrations:

```sh
deploy/node_modules/.bin/wrangler d1 migrations apply dusk-bridge-testnet --env testnet --remote
deploy/node_modules/.bin/wrangler d1 migrations apply dusk-bridge-mainnet --env mainnet --remote
```

## Optional historical backfill

Launching with an empty migrated database works out of the box from service
deploy height: the first 10-minute Cron tick initializes each stream from
`head - 3,999`, records `scan_bounds.start_time`, and indexes continuously on
free PublicNode with no API keys.

If you also want pre-launch history, choose an already finalized end block for
**each chain** (either within 9,500 blocks of the tip before enabling Cron, or
`startBlock - 1` to stitch history behind a live running indexer). Use separate
ranges for ETH and BSC. The CLI accepts `--stream all` for a common range.
For example, with `ETHERSCAN_API_KEY`, `BSC_RPC_URL`, and the block heights
set in the shell, mainnet imports can be prepared with

```sh
node scripts/backfill-bridge-index.mjs --network mainnet --stream eth-migrations --source etherscan-v2 --from-block 0 --to-block "$ETH_END" --out eth.sql
for stream in bsc-migrations bsc-payouts; do
  node scripts/backfill-bridge-index.mjs --network mainnet --stream "$stream" --source rpc --from-block "$BSC_START" --to-block "$BSC_END" --out "$stream.sql"
done
deploy/node_modules/.bin/wrangler d1 execute dusk-bridge-mainnet --env mainnet --remote --file=eth.sql
```

Repeat the execute command for each BSC file. [Etherscan V2](https://docs.etherscan.io/supported-chains.md)
requires paid access for BSC. For a free BSC import use an available archive
RPC supporting historical logs. The default public endpoints are intended for
recent logs. Use `--rpc` for a single chain or `BSC_RPC_URL` and
`ETHEREUM_RPC_URL` for separate chains. Set overrides as Worker secrets if
needed for Cron. Never use Vite variables for credentials.

Import contiguous ranges in order. The SQL can be replayed. It populates
`scan_bounds.start_time` (`readSince`), leaves existing gaps intact and never
moves a live checkpoint backwards. To repair a gap, rebuild that stream from
canonical history with scheduling paused. The scheduled scan replaces tentative
rows and resets the stream on a finalized hash change (and on testnet, also on
an Anvil rewind below the anchor); on mainnet a lagging RPC head skips the tick
without deleting imported history. Monitor `/api/bridge/status` after deployment
and reimport history after a reset. Unknown or duplicate API query parameters
return HTTP 400 and are never cached or sent to D1.

## Coverage and cost

Times are Unix milliseconds. Wei amounts and gas costs are decimal strings.
`scannedTo` includes the tentative tip. `complete` requires a continuous scan
from block zero to the last observed head. A recent start can still support
route status. Check freshness separately. History and events order by block,
log index and chain ID descending. Pass every field in `nextCursor` back as
query parameters. Block heights across chains do not imply chronological order.
Payouts link to the EVM explorer until the tracker finds their Dusk transfer.

Each deployment runs 144 times per day. Together the five streams normally
write 1,440 checkpoint and scan-bound rows daily (twice that for two windows).
Budget about nine writes per inserted or deleted log including the primary key
index, six secondary indexes and counter trigger. Replacing a tentative row costs
both. Allow extra capacity for gaps, resets and imports. Split large backfills
across days and monitor actual D1 rows read/written, storage, Cron CPU and
request counts. Free limits are shared across the account. Cache misses for
history can read up to two pages of 201 events plus metadata. Edge cache hits
still invoke the Worker. Neither latency nor staying within quotas is guaranteed.

See [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/),
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/).
