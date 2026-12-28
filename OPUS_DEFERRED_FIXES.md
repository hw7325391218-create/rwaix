# RWAIX: fixes for the 14 deferred findings

Date: 2026-12-28. Branch `opus/deferred-2026-12-28`, created from `main` at `48a5bf980f68f9619a2e41f0a9396a00d186d1b9`. In this report, "the original" means that commit. The `O-xx` numbers come from `OPUS_FINDINGS.md`.

All changes are uncommitted edits in the working tree. Nothing was committed, pushed or deployed, and no server was accessed.

**Contents**

1. [Summary](#1-summary)
2. [The 14 findings](#2-the-14-findings)
3. [New finding](#3-new-finding)
4. [Behaviour changes and risks](#4-behaviour-changes-and-risks)
5. [Dependencies and audit](#5-dependencies-and-audit)
6. [Safeguards](#6-safeguards)
7. [Verification](#7-verification)

## 1. Summary

- **11 findings are fixed and 3 are partially fixed** (O-03, O-45, O-54). None was simply deferred again.
- **All required checks pass**, with 157 TypeScript tests (123 before), 40 contract tests (27) and 89 shared policy vectors (82). The W3C suites still give 118 + 87 + 102, and `pnpm audit` went from 18 advisories to none.
- **The W3C endpoints behave as before.** The new code gives the same answers to 222 recorded requests.
- **The container changes have not run yet**, because there is no Docker here. CI will be the first to build and start them. Its `compose` job used to check only the rendered configuration, so this is new for CI as well.
- **There is one new finding, O-55.** On the W3C endpoints, the holder of a credential can hide that it has expired or was revoked. The original has the same problem. The new trusted endpoint does not.

### Decisions for you

I changed nothing on the live server. These steps need your go-ahead:

| Decision | For | Recommendation |
| --- | --- | --- |
| When to deploy | all | After the first green CI run, because the container changes are untested until then. |
| Limits on the live server | O-45 | Set `RWAIX_VC_WORKER_TIMEOUT_MS=10000`, and add the limits from `deploy/nginx/vc-api-limits.conf`. A run of the W3C suites fits into both. |
| Check dates and status on the W3C endpoints | O-55 | Set `RWAIX_VC_CHECK_STATUS=1`. All three suites pass with it. |
| Outbound traffic of the live server | O-04 | Allow only port 443 and the destinations the server needs. |
| A token for issuing on the live server | O-03 | None as long as it holds only the public test keys. W3C's list of implementations names its endpoints, so a token would make test runs of others fail. An issuer with real keys needs one. |
| Stricter rules as defaults | O-24, O-27, O-50 | Keep them opt-in until your clients use them. |
| Limit for pauses | O-49 | Before anybody relies on the issuance contracts, move `PAUSER` to a `PauseGuard`. First check its numbers. |
| Automatic updates | O-54 | Turn on Dependabot for `npm`, `github-actions`, `docker` and `docker-compose`. After that, images can be pinned to digests. |

## 2. The 14 findings

**Fixed** means that the defect is closed in the repository. **Opt-in** means that somebody has to turn the stricter behaviour on or use the new function, because existing clients or vectors depend on the old one. **Partially fixed** means that a part of the finding itself is still there, and the last column says which one. Paths without a prefix are relative to `packages/`.

| ID | Severity | Status | What changed (files) | Tests added | What remains |
| --- | --- | --- | --- | --- | --- |
| **O-03** open issuer | High | **Partially fixed** | New endpoint `/vc-api/trusted/credentials/verify`: the named issuer must have made every proof that can be checked, and an optional trust list decides which issuers count. Issuing can require a token. With keys of its own, the server refuses to start on a network address without a token.<br>`vc-api/src/{credentials,http,keys,settings}.ts`, `server/src/main.ts` | 4 in `vc-api/test/hardening.test.ts`, 1 in `server/test/http.test.ts` | The three W3C endpoints still sign for everyone and do not check the issuer, because the suites test exactly that. **Your decision:** a token on the live server. **Not built:** a service that decides which caller may use which issuer. |
| **O-04** unintended servers | High | **Fixed** | The connection goes to the addresses that were checked, so a second DNS answer has no effect. More internal IPv6 ranges, ports of other protocols and passwords in URLs are refused. Fetching can be limited to some origins or turned off.<br>`vc-api/src/{resources,validate,settings}.ts` | 4 in `hardening.test.ts` | Nothing in the code. **Server, needs your go-ahead:** a rule for outbound traffic as a second barrier. |
| **O-24** session scope | Medium | **Fixed, opt-in** | New `ScopedAccount`. Its session key can call one function of one contract and cannot send value. `SimpleAccount` stays as it was.<br>`contracts/src/EntryPoint4337.sol` | 2 in `contracts/test/Account4337.t.sol` | The scope does not limit arguments. **Your decision:** `Deploy.s.sol` still deploys `SimpleAccount`. |
| **O-25** container as root | Medium | **Fixed**, first run in CI | The server runs as `node` (uid 1000). Compose adds a read-only file system, drops all capabilities and forbids new privileges.<br>`deploy/{Dockerfile,docker-compose.yml}`, `.github/workflows/ci.yml` | `deploy/check-stack.sh`, which CI runs against the started stack | Nothing in the code. A data directory that an older image filled as root needs one `chown` (`docs/operations.md`). |
| **O-26** unpinned suites | Medium | **Fixed** | Each suite is installed with `npm ci --ignore-scripts` from the lockfile of its pinned commit. The two key files that the ECDSA suite downloads now come from a pinned commit too.<br>`vc-api/src/run-suites.ts` | The suites themselves: 118 + 87 + 102, with the same 59, 44 and 51 cases | Nothing |
| **O-27** evidence from the caller | Medium | **Fixed, opt-in** | New option `checkedEvidence` of `ReferenceService`. The service then signs receipts only for credentials that their issuer signed, graphs that their controllers submitted, statuses it has recorded, and the current time.<br>`sdk/src/{evidence,service}.ts`, `identity/src/vc.ts` | 4 in `sdk/test/evidence.test.ts` | **Your decision:** whether this becomes the default. `README.md` lists what the option does not check. |
| **O-45** limits | Low | **Partially fixed** | Optional limit per client, optional thread with a time limit for JSON-LD work, optional limit for the journal, and an example for nginx.<br>`vc-api/src/{limits,isolate,worker,http}.ts`, `vc-api/src/worker-entry.mjs`, `persistence/src/index.ts`, `server/src/main.ts`, `deploy/nginx/vc-api-limits.conf` | 2 in `hardening.test.ts`, 1 in `persistence/test/store.test.ts`, 1 in `http.test.ts`, 1 in `server/test/deploy-files.test.ts`. CI runs the example with a real nginx. | Everything is off until somebody turns it on. **Server, needs your go-ahead:** the nginx limits and the settings. |
| **O-46** missing artifacts | Low | **Fixed**, first run in CI | A build stage compiles the two issuance contracts with Foundry 1.8.5. Only their artifacts go into the image.<br>`deploy/Dockerfile`, `contracts/foundry.toml` | `deploy/check-stack.sh` compares the creation code with a full build | Nothing. Mainnet still needs `RWAIX_MAINNET_OPT_IN=1`, which compose does not set. |
| **O-47** status, media type | Low | **Fixed** | `credentialStatus` is checked against the issuer's Bitstring Status List 1.0. The trusted endpoint always does that, the W3C endpoints if you set `RWAIX_VC_CHECK_STATUS=1`. `RWAIX_VC_CHECK_MEDIA_TYPE=1` compares the `mediaType`.<br>`vc-api/src/{status,statements,credentials,validate}.ts` | 4 in `hardening.test.ts` | Lists by a separate issuer and purposes other than `revocation` and `suspension` are refused. |
| **O-48** unknown payments, quotes | Low | **Fixed** | A new function with its own role `OUTCOME_RESOLVER` ends an unknown outcome. Payments that share a quote stay within its maximum, and a failed one gives its amount back. The contract, the ledger, the agent budgets and the service work alike.<br>`contracts/src/FeeModule.sol`, `economics/src/ledger.ts`, `agent/src/index.ts`, `sdk/src/service.ts` | 2 in `contracts/test/Reference.t.sol`, 2 in `economics/test/section22.test.ts`, 1 in `agent/test/budget.test.ts`, 1 in `sdk/test/roles.test.ts` | Nobody has the role until you grant it. It must not go to the executor. |
| **O-49** endless pauses | Low | **Fixed, opt-in** | New contract `PauseGuard`, which holds the `PAUSER` role. A pause ends after 7 days in total, and the contract then stays open for at least three times as long as it was paused. `Roles.sol` is unchanged, because both issuance contracts inherit it.<br>`contracts/src/PauseGuard.sol` | 6 in `contracts/test/PauseGuard.t.sol`, one of them a fuzz test | **Your decision:** the numbers, and whether the role moves to a guard. No script does that. |
| **O-50** protocol questions | Low | **Fixed**, 4 of 7 opt-in | See the next table. | 6 TypeScript tests, 3 contract tests, 7 policy vectors | See the next table. |
| **O-53** 18 advisories | Low | **Fixed** | jsonld 9 through `@digitalbazaar/vc` 7.3.0 and both suites 1.3.0. No code change was needed.<br>`vc-api/package.json`, `pnpm-lock.yaml` | All existing tests and suites | Nothing |
| **O-54** image tags, Node version | Low | **Partially fixed** | `engines` asks for Node 22.12 or later, and a new CI job runs the tests on 22.12.0. All Foundry images are pinned to the release that CI tests.<br>`package.json`, `.github/workflows/ci.yml`, `deploy/{Dockerfile,Dockerfile.foundry,docker-compose.yml}` | 2 in `deploy-files.test.ts` | Node, Postgres and Caddy keep the tag of their major version. A digest without a bot that updates it would keep security fixes out. **Your decision:** Dependabot, which opens pull requests on its own. |

### The seven parts of O-50

| Question in `OPUS_FINDINGS.md` | What changed (files) | Active | Tests added |
| --- | --- | --- | --- |
| Trade streams are not bound to a signer | A stream or object ID that starts with `p256:<key>` belongs to that signer. Other IDs still go to whoever uses them first.<br>`sdk/src/{ids,trade,service}.ts` | For IDs of this form | 1 in `sdk/test/trade.test.ts`, 1 in `sdk/test/roles.test.ts` |
| `evidenceFresh` ignores nodes without a timestamp | New parameter `everyNode: true`, in TypeScript and Python. An engine that does not know it refuses the policy.<br>`policy-engine/src/engine.ts`, `verifiers/python/rwaix_verifier.py` | Opt-in | 7 shared vectors |
| The reward ledger checks no roles | New functions `proposeReward`, `approveReward` and `rejectReward`. The last two need the role `REWARD_APPROVER`. `claimReward` can check who claims.<br>`economics/src/ledger.ts` | Opt-in | 1 in `economics/test/section22.test.ts` |
| A failed operation can be sent again | New function `handleOpOnce`, which uses the operation up. The signer chooses it, together with the gas limit.<br>`contracts/src/EntryPoint4337.sol` | Opt-in | 2 in `contracts/test/Account4337.t.sol` |
| Object IDs go to whoever registers first | New function `registerNamed`. It derives the ID from the caller's address, so nobody else can take it.<br>`contracts/src/ObjectRegistry.sol` | Opt-in | 1 in `contracts/test/Reference.t.sol` |
| `ajv` runs with `allErrors: true` | The first error decides. All errors are collected only for input of at most 1,000 values.<br>`protocol/src/schema.ts` | Always | 1 in `protocol/test/protocol.test.ts` |
| RPC URLs on command lines | The scripts pass Foundry only the name of an endpoint. The commands in the documents changed too.<br>`contracts/script/{deploy-issuance,fork-dry-run}.sh`, `contracts/foundry.toml` | Always | 2 in `network/test/network.test.ts` |

The `ajv` question was more serious than its rating. The time grew with the square of the number of errors: a request with 20,000 empty graph nodes took 752 ms and produced an error message of 5.4 MB. Now it takes less than 1 ms.

## 3. New finding

**O-55 · Holders can hide an expiry date or a revocation on the W3C endpoints** · Medium · open by default, a setting closes it · `packages/vc-api/src/credentials.ts`

`/vc-api/credentials/verify` and `/vc-api/presentations/verify` look for the expiry date and the status in the JSON. A proof does not cover the JSON, but the statements that JSON-LD derives from it. The holder of a credential can write `https://www.w3.org/2018/credentials#validUntil` instead of `validUntil`. The statements stay the same, so the proof is still valid, but the date is no longer found. A credential that has expired or was revoked then verifies. The same works for `credentialStatus`. I reproduced both on the original.

The trusted endpoint reads the signed statements and refuses such a credential. `RWAIX_VC_CHECK_STATUS=1` does the same on the W3C endpoints. I left the default alone, because these endpoints were not to be changed. Test: "a holder cannot hide an expiry date or a revocation by renaming signed properties".

## 4. Behaviour changes and risks

### Before you merge

- **The first Docker run is in CI.** I tested the parts with stand-ins and the server in a macOS sandbox with a read-only file system, but not the images. If the `compose` job fails, its log contains the output of all containers. The job now builds images and can take several minutes. Its time limit is 20 minutes.
- **Node 22.12 is the minimum.** pnpm refuses to install with an older Node. The image has 22.24. A machine that runs the server without Docker may need an update first.
- **Injected keys need a decision.** With `RWAIX_VC_EDDSA_SEED_HEX` or `RWAIX_VC_ECDSA_KEY_HEX`, the server no longer starts on a network address unless `RWAIX_VC_ISSUE_TOKEN` or `RWAIX_VC_OPEN_ISSUER=1` is set. W3C's list shows the public test DIDs for the live server, so this should not affect it.
- **The API container cannot write to its own files.** It runs as uid 1000 on a read-only file system. Compose keeps its data in Postgres and needs no migration. A data directory that an older image filled as root needs one `chown`, see `docs/operations.md`.

### VC-API

- The answers of the three W3C endpoints are the same, except for related resources: a redirect now gives "relatedResource returned 302" instead of "request failed", still with status 400. A name that cannot be resolved is refused at once.
- Related resources behind more internal IPv6 ranges are refused: NAT64 addresses of internal networks, 6to4 and site-local addresses. The server ignores proxy settings for these requests.
- All new variables are off by default. A value that cannot be read stops the server at startup.

### Service and libraries

- An object or stream ID that starts with `p256:<key>` can only be used by that signer.
- Payments that share a quote can no longer exceed its `maxDebit`, and a failed payment gives its amount back. Before, a quote could be used again and again.
- Invalid requests with more than 1,000 values report only the first error. The code can then be `SCHEMA_INVALID` where it used to be `UNKNOWN_FIELD`.
- There is a new role, `OUTCOME_RESOLVER`. Older snapshots still load.
- With `checkedEvidence`, receipts that were signed before the option was on cannot be used for payments.

### Contracts

- `RwaixToken`, `RwaixDcnft`, `Roles` and both deployment scripts are unchanged.
- `FeeModule` and `ObjectRegistry` have new storage and functions, so they need a new deployment. They are local test contracts.
- `ObjectRegistry.register` refuses IDs with the prefix that `registerNamed` uses.

### Deployment and tools

- The deploy page now works in the container. Before, it answered `BYTECODE_UNAVAILABLE`. It still offers only the local test network, because compose does not set `RWAIX_MAINNET_OPT_IN`.
- Compose uses Foundry 1.8.5. The tag `stable` still pointed to an image from December 2025.
- `pnpm vc-interop` also fetches a pinned commit of `w3c/vc-di-ecdsa`.
- `pnpm test` uses `--test-timeout` instead of `--test-force-exit`. On Node 22.12 to 22.15, the old option lost the results of some tests at random, so a failure could go unnoticed. A test file that hangs now fails after five minutes.
- CI has one more job, `oldest-node`, which runs the tests on Node 22.12.0.
- The journal is unlimited as before. `RWAIX_JOURNAL_KEEP` deletes older entries at the next start, so make a backup before you set it.

## 5. Dependencies and audit

| Package | From | To |
| --- | --- | --- |
| `@digitalbazaar/vc` | 7.2.0 | 7.3.0 |
| `@digitalbazaar/ecdsa-rdfc-2019-cryptosuite` | 1.2.0 | 1.3.0 |
| `@digitalbazaar/eddsa-rdfc-2022-cryptosuite` | 1.2.0 | 1.3.0 |
| `jsonld` (transitive) | 8.3.3 and 9.0.0 | 9.0.0 only |

`@rwaix/vc-api` now also lists the workspace package `@rwaix/status-list` and `tsx`, which the repository already used. There is no new external package. The lockfile shrinks from 165 to 147 packages. These are gone:

`@digitalbazaar/http-client`, `@fastify/busboy`, `abort-controller`, `canonicalize`, `data-uri-to-buffer`, `ed25519-signature-2018-context`, `event-target-shim`, `fetch-blob`, `formdata-polyfill`, `ky`, `ky-universal`, `node-domexception`, `node-fetch`, `rdf-canonize` 3.4.0 and 4.0.1, `undici`, `web-streams-polyfill`

| `pnpm audit` | High | Moderate | Low | Total |
| --- | ---: | ---: | ---: | ---: |
| Before | 6 | 9 | 3 | 18 |
| After | 0 | 0 | 0 | 0 |

## 6. Safeguards

**Mainnet.** `RWAIX_NETWORK=local` as default, `paperTestOnly`, chain ID `31337`, `RWAIX_MAINNET_OPT_IN=1` and the typed `MAINNET` confirmation are unchanged. `packages/network/src`, the deploy page and both Solidity deployment scripts have no changes at all. In `deploy-issuance.sh`, only the way the RPC URL reaches Foundry changed. A new test runs the script against stand-ins for Foundry and confirms that it reaches mainnet only with the opt-in, a terminal and both typed words.

**W3C endpoints.** For all 222 recorded requests, status code, shape, content and error text are the same as before, and the three suites give the same totals. Credentials that the original issued with `eddsa-rdfc-2022` or `ecdsa-rdfc-2019` verify with the new code, and the other way round. The only known difference is the error text for a redirected related resource (section 4).

**Issuance contracts.** The creation code of `RwaixToken` and `RwaixDcnft` is identical to the original, byte for byte.

**Schemas and vectors.** `packages/schemas/v1` is unchanged. The 82 existing policy vectors are unchanged, and 7 were added.

**Secrets and scope.** No key or secret was added. The tests use dummy seeds such as `11` repeated 32 times. No trading functionality was added.

## 7. Verification

Environment: macOS on Apple silicon, Node 22.23.4, pnpm 10.33.3, Python 3.9.6, Foundry 1.8.5 with solc 0.8.26. All results are from the final working tree.

### 7.1 Required commands

| Command | Result | Original |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | Passes | Passes |
| `pnpm typecheck` | No errors | No errors |
| `pnpm test` | **157 of 157 pass** | 123 tests, see the note below |
| `pnpm test:python` | **89 policy vectors pass** | 82 |
| `pnpm conformance` | **24 of 24 vectors**, 0 failed | 24 of 24 |
| `pnpm vc-interop` | **118 + 87 + 102 pass**, 0 failing, 0 pending (59, 44 and 51 distinct cases) | The same |
| `forge test --root contracts` | **40 of 40 pass** | 27 of 27 |
| `pnpm audit` | **No known vulnerabilities found** | 18 advisories |

**Note.** The original's `pnpm test` is not quite stable: my first run gave 122 of 123. A helper in the VC-API tests dropped leading zero bytes, which makes about 0.8 % of the runs fail. The helper is fixed and has a test of its own.

### 7.2 Further checks

| Check | Result |
| --- | --- |
| 222 recorded requests of the W3C suites, sent to the original and to the new code | The same status, shape, content and error text each time. All 71 EdDSA signatures are identical, byte for byte. Each version verifies what the other one issued. |
| The three W3C suites with status check, media type check, worker thread and a limit of 300 requests per minute turned on | 118 + 87 + 102 pass. With a limit of 50 they fail, so the settings were active. |
| DNS server that first gives a public and then an internal address | Original: 2 questions, 1 connection to the internal server. Now: 1 question, no such connection. |
| Related resources from servers that stall, trickle, break the protocol or cannot be reached | Every request ends with an error, at the latest at the deadline. No connection stays open, and the server keeps running. |
| All tests on Node 22.12.0, the oldest version allowed | 157 of 157 pass |
| Thread for JSON-LD work on nine Node versions from 22.12.0 to 26.15.1 | Works on all of them. 25 forced restarts leave no threads or memory behind. |
| Schema validation, old and new, on 54,000 random documents | No difference in the result |
| Creation code of both issuance contracts | Identical to the original, also from the partial build in the Dockerfile |
| Slither 0.11.6 | 15 results, 11 before. The four new ones are Low or Informational and explained in `docs/security-review.md`. |
| Deliberate mistakes, one at a time: 27 in the contracts, 37 in the TypeScript code, 12 in the deployment scripts | The tests notice all of them |
| Both deployment scripts with real Foundry on local chains | They work, and the RPC URL appears in no process list |
| `deploy/broadcast.sh` with Foundry 1.8.5 on two local chains | Works |
| Server in a macOS sandbox that can only write to its temporary directory | Health, deploy page, scenario, conformance and VC-API work. SIGTERM ends it with exit code 0. |
| `check-stack.sh` and the nginx step of CI against stand-ins | The normal state passes. 12 broken variants are all reported. |
| `pnpm acceptance` with Chrome | 48 of 50 pass, 0 fail. Not evaluated: A21, which needs a second team, and A50, which needs market data |
| `pnpm demo` | Passes |
| Typecheck, tests, Python, conformance and demo in a fresh copy without Foundry, like the `typescript` job in CI | All pass |
| `bash -n` on all shell scripts, parsing of YAML and JSON, `git diff --check` | Clean |
| Search for keys, secrets and personal data in all added lines | None. The tests use dummy values such as `11` repeated 32 times. |

### 7.3 Not verified

- **Docker:** the images were not built, and the stack was not started. The new steps of the `compose` job have never run.
- **nginx:** the example was tested only against a stand-in with the same limits.
- **GitHub Actions and Linux:** the workflows were parsed, not run. All tests ran on macOS.
- **The live server:** I sent it no requests. What this report says about it comes from W3C's public list of implementations.
