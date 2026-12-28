# Operations runbook

This runbook is for the paper/test stack and for the opt-in chain follower. It is not a production operations certification and not a custody procedure. `RWAIX_TEST` and `DCNFT-TEST` stay local placeholders. The `$RWAIX` and `DCNFT` shells are a separate deploy. They do not mint. Issuance requires legal and compliance sign-off. The Slither notes in `docs/security-review.md` are not a professional audit.

## What one command starts

From the repository root:

```bash
docker compose -f deploy/docker-compose.yml up -d --build
```

That starts:

| Service | Role | Host bind |
| --- | --- | --- |
| `postgres` | Durable documents, journal, chain index | `127.0.0.1:5432` |
| `anvil-a` | Local chain id `31337` (lock side, registry, local 4337 account). Inside the container Anvil listens on `0.0.0.0` | `127.0.0.1:8545` |
| `anvil-b` | Local chain id `31338` (remote mint side). Same in-container bind | `127.0.0.1:8546` |
| `deploy` | `Deploy.s.sol` broadcast to both chains, then exits | none |
| `api` | HTTP API, paper UI, indexer poll of chain A | `127.0.0.1:8787` |

Inside the API container the process listens on `0.0.0.0` so Docker can publish it. The publish address on the host is `127.0.0.1`. A process started with `pnpm start` binds `127.0.0.1` directly and uses embedded PGlite under `data/pglite` unless `DATABASE_URL` is set.

The server in the API container runs as the user `node` (uid 1000), without capabilities and on a read-only file system. It stores everything in Postgres. `/tmp` is up to 256 MB of memory. After a start, check the running stack:

```bash
deploy/check-stack.sh
```

The script checks the rights of the process, the database, the deploy page, the VC-API and a clean stop. It adds one scenario run to the journal and restarts the API once. CI runs it on every push.

Without compose and without `DATABASE_URL`, the image keeps its database in `/app/data`. A new named volume works there. A host directory, or a volume that an older image filled as root, first has to belong to uid 1000:

```bash
docker run --rm --user root --entrypoint chown -v VOLUME:/app/data IMAGE -R node:node /app/data
```

Ubuntu install, still paper/test only:

```bash
deploy/install-ubuntu.sh
deploy/install-ubuntu.sh --https-port 8443
```

`--https-port` starts Caddy with an internal certificate on `127.0.0.1` and reverse-proxies the paper UI. It does not request a public certificate and does not bind `0.0.0.0`.

`postgres`, `anvil-a`, `anvil-b`, and `api` use `restart: unless-stopped`. The `deploy` service stays `restart: "no"` because it is a one-shot broadcast. Anvil has no volume, so a restarted Anvil container is an empty chain and compose does not run `Deploy.s.sol` again.

A boot example is `deploy/rwaix.service`. Edit `WorkingDirectory` and `DID_AUTHORITY`. Put `POSTGRES_PASSWORD` in the compose `.env` file or in an `EnvironmentFile`, then:

```bash
sudo cp deploy/rwaix.service /etc/systemd/system/rwaix.service
sudo systemctl daemon-reload
sudo systemctl enable --now rwaix.service
```

The unit is `Type=oneshot` with `RemainAfterExit=yes`. It runs `docker compose up -d --build` at boot and `docker compose down` on stop.

## Image versions

The Foundry images are pinned to the release that CI tests. The tag `stable` does not follow the releases: on 2026-12-28 it still pointed to an image from December 2025. The release is named in two workflows, two Dockerfiles and the compose file. Change all of them together. A test compares them.

The images for Node, Postgres and Caddy follow their major version, so a rebuild can bring security fixes. Docker does not look for a newer image by itself:

```bash
docker compose -f deploy/docker-compose.yml build --pull
docker compose -f deploy/docker-compose.yml pull postgres
docker compose -f deploy/docker-compose.yml up -d
```

They are not pinned to digests, because a digest keeps security fixes out until somebody changes it. To pin them, turn on Dependabot for `docker` and `docker-compose` at the same time. It opens pull requests on its own, so this repository does not turn it on.

## Database password and public DID

Compose reads these from the shell or from a `.env` file in the working directory. Unset values keep the local defaults.

| Variable | Default | Effect |
| --- | --- | --- |
| `POSTGRES_USER` | `rwaix` | Postgres role and the user in `DATABASE_URL` |
| `POSTGRES_PASSWORD` | `rwaix` | Postgres password and the password in `DATABASE_URL` |
| `POSTGRES_DB` | `rwaix` | Database name |
| `DID_AUTHORITY` | `127.0.0.1:8787` | Host, `host:port`, or `host:path` passed to `did:web` |
| `RWAIX_JOURNAL_KEEP` | keep all | Number of journal entries to keep. The server deletes older ones when it starts and after each scenario run. The saved documents stay. |
| `RWAIX_VC_...` | off | Restrictions for the VC-API, listed in `docs/interop/README.md` under "Restricting the service". The size limits under "HTTP limits" always apply. |

Compose uses the same password for Postgres initialization and `DATABASE_URL`. Choose a strong password using only ASCII letters, digits, `-`, `.`, `_`, and `~`. Avoid percent encoding in `POSTGRES_PASSWORD` because the URL parser decodes escapes while Postgres stores them literally.

```bash
export POSTGRES_PASSWORD='choose-a-url-safe-password'
export DID_AUTHORITY='example.com:app'
docker compose -f deploy/docker-compose.yml up -d --build
```

`DID_AUTHORITY=127.0.0.1:8787` publishes `did:web:127.0.0.1%3A8787`. A numeric second segment is a port, so its colon is percent-encoded. A non-numeric segment is a path: `example.com:app` publishes `did:web:example.com:app`, which resolvers fetch as `https://example.com/app/did.json`. `example.com:3000:app` publishes `did:web:example.com%3A3000:app`. `GET /health` includes `issuerDid`. The document is `GET /did.json`, `GET /.well-known/did.json`, and `GET /identity/did.json`.

Changing `POSTGRES_PASSWORD` after the `pgdata` volume already exists does not rotate the role password inside that volume. Set the password before the first start, or change it with `ALTER ROLE` and then the compose variable together.

## Existing nginx under `/app/`

The compose ports stay on `127.0.0.1`. An existing nginx on the host can publish the paper UI under `/app/` without this repository binding `0.0.0.0`. The HTML and scripts request absolute paths, so these four locations are required:

| Browser path | Upstream |
| --- | --- |
| `/app/` | `http://127.0.0.1:8787/` |
| `/api/` | `http://127.0.0.1:8787/api/` |
| `/app.js` | `http://127.0.0.1:8787/app.js` |
| `/app.css` | `http://127.0.0.1:8787/app.css` |

```nginx
location /app/ {
    proxy_pass http://127.0.0.1:8787/;
    proxy_set_header Host $host;
}
location /api/ {
    proxy_pass http://127.0.0.1:8787/api/;
    proxy_set_header Host $host;
}
location = /app.js {
    proxy_pass http://127.0.0.1:8787/app.js;
    proxy_set_header Host $host;
}
location = /app.css {
    proxy_pass http://127.0.0.1:8787/app.css;
    proxy_set_header Host $host;
}
```

The VC-API is a separate path. This block is a proposal for a later host change. Compose, Caddy, and `install-ubuntu.sh` do not install it, and nothing here binds `0.0.0.0`. The route is unauthenticated so a W3C test harness can `POST` without a credential. It proxies to the paper server, which already mounts `/vc-api/` on `127.0.0.1`.

`deploy/nginx/vc-api-limits.conf` is the same location with a request rate, a connection limit and timeouts. One run of the three W3C suites fits into its burst. If you also set `RWAIX_VC_REQUESTS_PER_MINUTE`, set `RWAIX_VC_CLIENT_ADDRESS_HEADER=X-Real-IP` with it, or all callers behind nginx share one limit. CI checks the example with a real nginx.

The API container reaches out to Postgres, to Anvil, and for the VC-API to the HTTPS hosts of related resources and status lists. `RWAIX_VC_FETCH=0` turns the last part off and `RWAIX_VC_FETCH_ORIGINS` limits it. A rule in the host's firewall that enforces the same is a useful second barrier. This repository does not set one up.

| Browser path | Upstream |
| --- | --- |
| `/vc-api/` | `http://127.0.0.1:8787/vc-api/` |

```nginx
location /vc-api/ {
    proxy_pass http://127.0.0.1:8787/vc-api/;
    proxy_set_header Host $host;
}
```

`/app/` with a trailing slash on `proxy_pass` strips the prefix, so `https://example.com/app/` is the UI and `https://example.com/app/did.json` is the DID document. For that layout set `DID_AUTHORITY=example.com:app`. The home page still requests absolute `/app.css`, `/app.js`, and `/api/`. The link to the deploy page is relative (`deploy.html`), and its scripts `deploy.js` and `wallet-guard.js` are relative to that page, so `https://example.com/app/deploy.html` and both scripts are covered by `location /app/`. A host-level DID (`DID_AUTHORITY=example.com`, id `did:web:example.com`) needs `location /.well-known/did.json` proxied to `http://127.0.0.1:8787/.well-known/did.json`. The installer Caddy path is separate and still listens only on `127.0.0.1`.

## Health and metrics

```bash
deploy/healthcheck.sh http://127.0.0.1:8787
```

`GET /health` returns `paperTestOnly: true`, `issuerDid`, the storage backend, the journal count, and the last indexed chain head when `CHAIN_A_RPC` is set. `GET /metrics` is a text scrape (`rwaix_up`, `rwaix_journal_entries`, `rwaix_paper_test_only`). The UI is `GET /`. The default scenario is the synthetic NFT trade. Scenario runs are `POST /api/scenarios/{id}/run` for `nft`, `identity`, `content`, `data`, `supply`, `agent`, `compute`, `device`, and `cross`. `GET /api/conformance` builds the manifest for this process with Forge left `未评测`, because the API container does not run `forge test`. The NFT scenario does not connect to a company platform and does not mint a token.

## Indexer

`ChainIndexer` stores every seen block hash. An operation moves `COMMITTED` → `INCLUDED` → `FINAL` after `finalityDepth` confirmations counted from the inclusion block, or to `REORGED` when that hash leaves the canonical chain. The old hash row stays, with `canonical = false`.

A poll continues from the newest stored block that is still on the chain and compares parent hashes on the way. It reads at most the newest 128 blocks, so the first poll of an existing chain, or one after a long stop, leaves older blocks out of the store. An operation in such a block is checked against the node directly before it becomes `FINAL`. A node that reports a lower head than before is not treated as a reorg. If a poll stops part-way, the next one completes it.

The API polls chain A when `CHAIN_A_RPC` is set. Unit tests use an in-process fake chain, not Anvil.

## Backups

```bash
DATABASE_URL="postgres://${POSTGRES_USER:-rwaix}:${POSTGRES_PASSWORD:-rwaix}@127.0.0.1:5432/${POSTGRES_DB:-rwaix}" deploy/backup.sh
```

The script takes the password out of the URL and passes it to `pg_dump` in the environment, so other users of the host cannot read it in the process list. That covers `postgres://user:password@host/db`, not a `?password=` parameter.

Without `DATABASE_URL`, stop the API before archiving the PGlite directory. The script publishes the archive or dump only after the write succeeds. Restore a Postgres dump with `psql`. For PGlite, keep the API stopped, preserve the old directory separately and unpack the archive into the parent of `DATA_DIR` (default `data/`). A restore brings back the journal. Make a backup before you set `RWAIX_JOURNAL_KEEP` for the first time, because the next start deletes the older entries.

## Account recovery

The recovery flow is in `@rwaix/identity`. A guardian can propose recovery. Execution requires the current threshold of approvals and waits out the delay. The controller or a guardian can freeze a proposal. Removing a guardian drops that guardian's approval. Removing the last guardian leaves recovery unavailable. Execution rotates the controller version. That cancels the account's other pending requests, because a request only applies to the controller it was made for. An account keeps one policy: registering a second one is `STATE_CONFLICT`. `assetsMoved` and `credentialsRestored` stay false. Revoked credential ids stay revoked.

## Bridge and 4337

`forge test --root contracts` checks the lock/mint pair and the local entrypoint. One lock mints once: a second relay of the same source chain and lock id reverts, also with another recipient or amount. `Deploy.s.sol` grants `MINTER` on the chain `31338` test token to the remote contract, and only the deployer holds the bridge role that can relay. There is no long-running relayer or light client. The local entrypoint checks session expiry and a session scope.

- In `SimpleAccount`, which `Deploy.s.sol` deploys, the scope is only a label. It does not constrain the call target, value or data.
- In `ScopedAccount`, the scope is the hash of one contract and one function. The session key can call nothing else and cannot send value. The arguments are not limited, so a scope for `transfer` allows every recipient and amount.
- `handleOp` reverts as a whole when the call fails, so anyone can send the same operation again until it expires. `handleOpOnce` uses the operation up. The signer chooses that by signing another hash, which includes the gas limit.

Use disposable local accounts only.

## What to do when something is wrong

See `docs/recovery-runbook.md` for pause, reorg, unknown payment, and key compromise. Those behaviors are enforced in the reference service and the contracts. This stack does not page an on-call rotation.

## Chain follower

`RWAIX_NETWORK` is `local` (default, chain id `31337`), `sepolia` (`11155111`), or `mainnet` (`1`). `RWAIX_RPC_URL` (or `CHAIN_A_RPC`) is the endpoint. `RWAIX_TOKEN_ADDRESS` and `RWAIX_DCNFT_ADDRESS` are optional until you have deployed. The indexer polls only after `eth_chainId` matches the selected network. A mismatch is stored as `chain-id-mismatch` and is not indexed. Mainnet finality depth defaults to 64. Sepolia defaults to 12. Local stays 2. Override with `RWAIX_FINALITY_DEPTH`.

Mainnet refuses to start unless both of these are set:

```bash
export RWAIX_MAINNET_OPT_IN=1
export RWAIX_MAINNET_CONFIRMATION=MAINNET
```

`GET /api/network` returns the network name, chain id, redacted RPC host, and `signsOnBehalf: false`. It does not return a URL path or API key. `GET /api/network/verify` calls `issuanceEnabled` on both configured addresses and `totalSupply` on the token. The `DCNFT` shell has no supply getter. The UI shows a `MAINNET` banner when the server network is mainnet. The deploy page has its own local / sepolia / mainnet switch and starts on local.

## Mainnet deployment steps

The operator signs. This process does not. Do not set `PRIVATE_KEY`, `FOUNDRY_PRIVATE_KEY`, or `MNEMONIC`. The script rejects those variables and Foundry's `--interactive` private-key prompt.

```bash
export RWAIX_NETWORK=mainnet
export RWAIX_CHAIN_ID=1
export RWAIX_RPC_URL='https://your-mainnet-endpoint'
export RWAIX_ADMIN='0xYourHardwareWalletAddress'
export RWAIX_MAINNET_OPT_IN=1
contracts/script/deploy-issuance.sh --ledger --estimate-only
contracts/script/deploy-issuance.sh --ledger
```

`--trezor` replaces `--ledger`. `--browser` prints the UI path and does not broadcast. On the terminal, type `MAINNET` and then `DEPLOY`. Any other word exits before `forge script --broadcast`. Confirm both transactions on the device.

Then check the empty shells and start the follower:

```bash
export RWAIX_TOKEN_ADDRESS='0xDeployedRwaix'
export RWAIX_DCNFT_ADDRESS='0xDeployedDcnft'
export ETH_RPC_URL="$RWAIX_RPC_URL"
cast call "$RWAIX_TOKEN_ADDRESS" "totalSupply()(uint256)"
cast call "$RWAIX_TOKEN_ADDRESS" "issuanceEnabled()(bool)"
cast call "$RWAIX_DCNFT_ADDRESS" "issuanceEnabled()(bool)"
export RWAIX_MAINNET_CONFIRMATION=MAINNET
pnpm start
```

`cast` reads `ETH_RPC_URL`, so the URL does not appear on a command line, where every local user could read a key in it. For the same reason the two scripts pass Foundry only the name that the URL has in `contracts/foundry.toml`. Do not replace that name by `ETH_RPC_URL`: `forge script` does not read the variable and then only simulates, without an error. Forge keeps a copy of the URL under `contracts/cache/`, readable for your account only.

Expect supply `0` and issuance `false`. Do not call `enableIssuance` and do not grant `MINTER` or `REGISTRAR` without legal and compliance sign-off.

Sepolia uses the same script with `RWAIX_NETWORK=sepolia`, chain id `11155111`, and the word `DEPLOY` only. No funded Sepolia key is stored here, so a live Sepolia deployment is not executed by this repository. A local mainnet fork is `RWAIX_FORK_RPC_URL=... contracts/script/fork-dry-run.sh`. That fork binds `127.0.0.1` and is not a mainnet broadcast.

The browser page is `http://127.0.0.1:8787/deploy.html`. Select the network, connect an injected wallet, estimate gas, tick the no-mint acknowledgement, and let the wallet sign. Mainnet also requires the server opt-in flag and the typed word `MAINNET`. The page checks the wallet's account and network before the estimate, after it, and before each of the two requests. If either changes, it drops the estimate and the confirmation, and you estimate again. After a partial failure, a new estimate covers only the contract that is still missing. The page never asks for a private key.

## What this stack refuses

- `Deploy.s.sol` on any chain other than `31337` and `31338`, and minting `RWAIX_TEST` or `DCNFT-TEST` on chain id `1`.
- A raw private key, mnemonic, or Foundry `--interactive` key prompt in the issuance script.
- Broadcasting the issuance shells without a printed gas estimate and a typed confirmation.
- Binding the paper UI to a public interface in the installer.
- Treating a green conformance claim as certification. `mainnet-deployment` stays `未评测` because this process does not broadcast to Ethereum mainnet. Modules that this process did not evaluate stay `未评测`.
