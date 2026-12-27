# RWAIX independent re-review

Review date: 2026-12-28. Reviewed commit: `5f3033a2bbea8045202aed704ece147f35233b6b`, which includes PR #5.

All changes are uncommitted edits in the working tree. In this report, "the original" means that commit. `F-xx` numbers belong to the previous review by GPT-6.3 Astra, `O-xx` numbers to this one.

**Contents**

1. [Executive summary](#1-executive-summary)
2. [Audit of PR #5](#2-audit-of-pr-5)
3. [The 24 deferred findings](#3-the-24-deferred-findings)
4. [Findings](#4-findings)
5. [Behaviour changes](#5-behaviour-changes)
6. [Upgrades](#6-upgrades)
7. [Verification](#7-verification)

## 1. Executive summary

- **All required checks pass**, with 123 TypeScript tests (63 before), 82 shared policy vectors in Python (5 before), 24/24 conformance vectors, and all three W3C suites at 118 + 87 + 102.
- **PR #5 is sound.** I found no regression in it. 25 of its 29 fixes are complete. Four left a gap, and all four gaps are closed here.
- **The most serious new finding is O-01.** An unauthenticated VC-API request of less than 1 KB could block the server for minutes or longer. Such requests are now refused in milliseconds.
- **F-01 and F-19 are fixed.** The deploy page rechecks the wallet before every step. The Python verifier now implements every policy rule and agrees with TypeScript.
- **Of the 24 deferred findings, 15 are fixed, 5 are partly fixed, and 4 stay deferred** with a design.
- **Two High findings remain open:** the public issuer signs for anyone (O-03), and outbound requests need a limit at the network boundary (O-04). Closing O-03 changes what the W3C suites test, and O-04 needs a control outside this code.

| Severity | Total | Fixed | Deferred |
| --- | ---: | ---: | ---: |
| Critical | 0 | 0 | 0 |
| High | 4 | 2 | 2 |
| Medium | 23 | 19 | 4 |
| Low | 23 | 17 | 6 |
| Info | 4 | 2 | 2 |
| **Total** | **54** | **40** | **14** |

A finding counts as deferred when its main part is still open, even if some of it is fixed (O-04).

**Recommended next steps**

1. Read [section 5](#5-behaviour-changes), then merge.
2. Deploy the VC-API change soon. The public endpoint named in `docs/interop/README.md` is exposed to O-01 for as long as it runs the original code. I sent no requests to it.
3. Upgrade to jsonld 9. It clears all 18 open advisories, and it passed every test and W3C suite in a trial copy (section 6.5).
4. Isolate the VC-API and restrict its outbound traffic before it handles a real key (O-03, O-04, O-45).
5. Run the container as a normal user and ship the contract artifacts in the image (O-25, O-46). Both need a machine with Docker.

### Safeguards kept

`RWAIX_NETWORK=local` as default, `paperTestOnly`, chain ID `31337`, `RWAIX_MAINNET_OPT_IN=1`, and the typed `MAINNET` confirmation are unchanged, and a new test covers the page's mainnet gate. The two issuance contracts, `RwaixToken.sol` and `RwaixDcnft.sol`, are unchanged. No secret was added. Nothing was committed, pushed or deployed.

## 2. Audit of PR #5

I read the whole diff, reran its tests, and tried to break each fix.

### Fixes with a gap

| Fix | What it covers | What was missing | Now |
| --- | --- | --- | --- |
| F-09 child grants | Negative caps and reused grant IDs | A grant without an expiry never expired. Freezing a grant did not stop the grants delegated from it. | O-18 |
| F-10 ledger entries | Negative budgets, rewards, mints and bridge locks | Quotes, bonds and obligations still accepted negative amounts. Payment states could move backwards. | O-19 |
| F-12 range proof | The proof is bound to the signed request | The proof's bounds were not checked. A wrapped bound such as `r - 5` (`r` is the size of the field) verified. | O-20 |
| F-34 workflow privileges | Read-only token, filtered environment | Actions used movable tags, and the checkout left its token on disk. | O-44 |

### Complete fixes

| Fix | Note |
| --- | --- |
| F-04 guardian threshold | Correct. Old requests were a separate problem (F-27, now O-14). |
| F-05 request size | Correct for bytes. A byte limit does not bound the time JSON-LD needs, which is O-01. |
| F-06 related resources, F-07 status lists, F-08 inherited names | Correct. |
| F-11 repeated replies | Correct for replies. Service snapshots still shared live objects (O-21). |
| F-13 document and journal, F-14 JWS format, F-15 server state, F-16 error details, F-17 TLS proxy, F-18 interop reports | Correct. |
| F-29 to F-33, F-35 to F-40 | Correct. |
| F-51, F-52 | Correct. |

### Different judgement

- **F-48** was rated Low and named CPU use as a remaining risk without measuring it. The measurements make that part High (O-01).
- **F-41** was deferred to leave the deployment checks untouched. A small fix does not affect any safeguard (O-35).
- **F-44** was left to a release owner. The label is one constant now. I used `1.1.0`, as in the schema index and the release notes (O-38).

## 3. The 24 deferred findings

| Finding | Result | See |
| --- | --- | --- |
| F-01 wallet network | **Fixed** | O-02 |
| F-02 open issuer | Deferred, design given | O-03 |
| F-03 resource destinations | Partly fixed: internal addresses are refused. Network-level control deferred. | O-04 |
| F-19 Python policy rules | **Fixed** | O-06 |
| F-20 duplicate fee failure | **Fixed** | O-07 |
| F-21 session scope | Deferred, design given | O-24 |
| F-22 trade opening and delivery | **Fixed** | O-11 |
| F-23 late inclusion notices | **Fixed** | O-12 |
| F-24 chain scans | **Fixed** | O-13 |
| F-25 proof chains, status, digests | Partly fixed: proof chains and digests done, `credentialStatus` deferred | O-05, O-33, O-47 |
| F-26 interop pinning | Partly fixed: modified checkouts refused, upstream installs deferred | O-23, O-26 |
| F-27 recovery requests | **Fixed** | O-14 |
| F-28 container privileges | Deferred, needs Docker | O-25 |
| F-41 `totalSupply` probe | **Fixed** | O-35 |
| F-42 bridge deployment | **Fixed** | O-36 |
| F-43 secrets in arguments | **Fixed** | O-37 |
| F-44 schema release label | **Fixed** | O-38 |
| F-45 manifest provenance | **Fixed** | O-39 |
| F-46 scenario summaries | **Fixed** | O-40 |
| F-47 malformed payloads | **Fixed** | O-29, O-31 |
| F-48 verification work | Partly fixed: CPU, memory and repeated work bounded. Rate limits and isolation deferred. | O-01, O-52, O-45 |
| F-49 missing artifacts in the image | Deferred, needs Docker | O-46 |
| F-50 malformed Unicode | **Fixed** | O-28 |
| F-53 runtime and dependencies | Partly fixed: actions pinned, same-major updates applied. Majors and image pins documented. | O-44, O-53, O-54 |

## 4. Findings

Line numbers refer to the working tree. Unless noted otherwise, I reproduced each defect on the original first, and the named tests fail there.

### 4.1 High

#### O-01 · Small VC-API requests could block the server

**High · Fixed · new** · `packages/vc-api/src/credentials.ts:23-70,96-100` · `packages/vc-api/src/validate.ts:18-79` · `packages/vc-api/src/loader.ts:31-36`

The three VC-API endpoints need no login, and JSON-LD processing runs on the server's only thread. PR #5 limits the size of a request, but the processing time depends on its structure. While one of these requests runs, nobody else gets an answer.

| Request | Size | Original | Now |
| --- | ---: | ---: | ---: |
| 9 blank nodes that all link to one another | 1.3 KB | more than 45 s | 25 ms |
| 2 nodes that both link to the same 9 labelled nodes | 0.8 KB | 24 s | 29 ms |
| The same with 10 labelled nodes | 0.8 KB | more than 45 s | 40 ms |
| Forged credential with 8 linked nodes, sent to `verify` | 1.5 KB | 5 to 8 s | 23 ms |
| 60 nested chains that use a term with its own context | 58 KB | 9.5 s | 1 ms |
| 8,000 entries with a type that a published context defines, and 4,000 own terms | 310 KB | 23 to 29 s | 1 ms |
| 20,000 values in a list | 109 KB | 4 to 11 s | 1 ms |
| `proofValue` of 100,000 characters | 100 KB | 4 to 5 s | under 1 ms |

The times are rough, because several measurements ran at once. "Now" means a refusal with HTTP 400. Memory was affected too: jsonld caches contexts, and 100 requests with large contexts left 1.6 GB in the heap.

**Causes.** RDF canonicalization needs factorial time for some graphs. The ECDSA suite had no limit on that. The EdDSA suite has one, but it starts again for every graph and does not count every kind of work. In addition, jsonld copies all known terms whenever it applies a context inside a term definition, and the published VC contexts contain such definitions.

**Fix.**

- `assertProcessable` bounds the structure before any JSON-LD work: values, nesting, proofs, contexts, and context size multiplied by document size. The limits are listed in `docs/interop/README.md`.
- One budget per request limits the work spent on telling similar blank nodes apart. All of its credentials and proofs share it.
- A document covered by several proofs is canonicalized once per request. Both suites contain the same canonicalization code, and a test compares their output.
- Overlong `proofValue` and `did:key` strings are refused before the slow base58 decoding.

**Result.** The slowest request I found that passes the limits takes about 0.7 s for one credential and 0.9 s for a presentation, which is processed once on its own and once per credential. The search covered 210 constructed shapes scaled up to the limits and 11,458 random documents. 130 requests at the limit leave at most 59 MB in memory. The largest request of the W3C suites has 44 values, and the limit is 5,000.

**Remaining risk.** These limits rest on measurement, not on a proof, and an attacker can still send many requests that are each allowed. A worker with a hard time limit is the complete answer (O-45).

**Tests** in `packages/vc-api/test/vc-api.test.ts`: "graphs that are expensive to canonicalize…", "all proofs in a request share one canonicalization budget", "documents beyond the processing limits…", "contexts inside term definitions…", "overlong proof values…", "both suites canonicalize alike…", "credentials with repeated structure…".

#### O-02 · The deploy page did not notice a wallet change

**High · Fixed · F-01** · `packages/server/web/wallet-guard.js:13-45` · `packages/server/web/deploy.js:106-135,162-274`

The page read the wallet's account and network once. If the wallet then moved to another account or network, the page still sent both creation transactions. A deployment prepared for one network could therefore be signed on another.

**Fix.** The page listens for `accountsChanged`, `chainChanged` and `disconnect`, and drops the estimate and the confirmation when one arrives. It also asks the wallet for its account and network before the estimate, after it, and before each of the two requests. That covers wallets that send no events. Each transaction names its chain ID. If only the first contract was sent, a retry sends only the missing one.

The mainnet gate is untouched: server opt-in, typed `MAINNET`, and the acknowledgement are all still required.

**Tests:** 8 in `packages/server/test/deploy-page.test.ts`. Seven fail on the original page, and the eighth covers the unchanged mainnet gate. I also ran the page in headless Chrome with a mock wallet, directly and under `/app/`.

#### O-03 · The public issuer signs for anyone, and a valid proof does not show who issued

**High · Deferred · F-02** · `packages/vc-api/src/http.ts:70-110` · `packages/vc-api/src/keys.ts:32-98` · `packages/vc-api/src/credentials.ts:159-216`

Anyone can have any credential signed. Verification checks the signature, but not that the signing key belongs to the named issuer.

**Why deferred.** The W3C suites call these endpoints without credentials and expect the current answers. Requiring a login or binding the issuer changes exactly what the suites test. The keys are public test keys, and the documents say so.

**Design**

1. Keep this issuer as a separate deployment that only ever holds the public test keys.
2. Build a second issuer service for real keys. It authenticates callers (mutual TLS or tokens) and maps each caller to the issuer DIDs and credential types it may use.
3. Add a verifier profile on its own path, for example `/vc-api/trusted/credentials/verify`. It requires that the controller of the verification method equals `issuer`, and checks the issuer against a trust list.
4. Refuse to start when injected keys are combined with a public bind address and no authentication.

#### O-04 · Related resources can still reach unintended servers

**High · Deferred at network level, in-process check added · F-03** · `packages/vc-api/src/validate.ts:146-203`

The issuer fetches `relatedResource` URLs chosen by the caller.

**Done here.** Before the fetch, the host is resolved, and loopback, private, link-local, carrier-NAT, unique-local and multicast addresses are refused. Redirects were already off. Test: "relatedResource does not reach internal addresses". The range `198.18.0.0/15` stays allowed, because local DNS proxies answer with it.

**Still open.** `fetch` resolves the name again, so a DNS server under the attacker's control can answer differently the second time.

**Design**

1. Put the service behind an egress proxy or network policy that allows only port 443 to approved hosts.
2. Check the address of the actual connection. This needs an `undici` agent with its own `connect` function, which is a new direct dependency.
3. Add an optional list of allowed origins and a switch that turns fetching off.

### 4.2 Medium, fixed

#### O-05 · One valid proof was enough for a whole proof set

**Medium · Fixed · F-25 (part)** · `packages/vc-api/src/credentials.ts:72-82,122-137`

`jsonld-signatures` reports success when any one proof verifies, so a credential with one good and one forged proof was accepted. A chained proof (`previousProof`) was not checked over the proofs it names. The W3C fixtures for chains had passed only through their first proof.

Now every proof that uses a known suite and purpose must verify, and a chained proof is checked together with the proofs it names. Proofs with an unknown suite are still ignored, as before. Tests: "every checkable proof in a set has to verify", "a chained proof is checked together with the proofs it names".

#### O-06 · The Python verifier allowed what TypeScript denies

**Medium · Fixed · F-19** · `verifiers/python/rwaix_verifier.py:23,71,131,218,260,316` · `scripts/policy-cases.ts:188-196` · `verifiers/vectors/policy-rules.json`

The Python verifier ignored the two graph rules and the age of evidence, and it lacked `fieldEquals` and `requiredPresent`. On 77 new cases it agreed with TypeScript in 37, answered `ALLOW` in 30 where TypeScript does not, and differed in another way in 10.

It now implements all rules with the same results, reason codes and errors. The 77 cases are committed as shared vectors, so `pnpm test:python` checks 82 (5 before) and `packages/policy-engine/test/vectors.test.ts` checks the TypeScript engine against the same file. A comparison of 280,000 random inputs found no difference. `kernel.json` is byte-identical. `CONTRIBUTING.md` explains how to change both engines together.

#### O-07 · Failing an attempt twice released another attempt's coverage

**Medium · Fixed · F-20** · `contracts/src/FeeModule.sol:129-138`

A second `confirmFailed` for the same attempt subtracted its amount again. It is now refused. Test: `test_repeatedFailureKeepsCoverageOfOtherAttempts`.

#### O-08 · One bridge lock could be minted more than once

**Medium · Fixed · new** · `contracts/src/TestBridge.sol:48,61-75`

Replay protection covered source chain, lock, recipient and amount together. The same lock with another recipient or amount counted as new. It is now keyed by source chain and lock ID alone. Test: `test_oneLockMintsOnceWhateverTheRecipientOrAmount`.

#### O-09 · A controller could end a suspension it did not impose

**Medium · Fixed · new** · `contracts/src/ObjectRegistry.sol:26,66-78` · `packages/sdk/src/service.ts:96,159-199`

After an administrator suspended an object, its controller could simply set it back to active. The contract and the service now remember who suspended it. Tests: `test_controllerCannotEndAnAdministrativeSuspension`, "a controller cannot end a suspension that a registrar imposed".

#### O-10 · Anyone could use up a provider's reward claim

**Medium · Fixed · new** · `contracts/src/RewardModule.sol:18,54-61`

`claim` had no caller check, so a stranger could mark a reward as claimed. Only its provider or a reward approver can do that now. Covered in `contracts/test/Reference.t.sol`.

#### O-11 · Trades could open half-way and accept deliveries from strangers

**Medium · Fixed · F-22** · `packages/sdk/src/trade.ts:106,134-251,366-412` · `packages/economics/src/ledger.ts:101-114`

- A trade that failed to open left obligations behind, which blocked the corrected retry. All obligations now open together or not at all.
- Any signer could report a delivery, also for obligations outside the trade. A delivery now needs a provider, an obligation of the trade and a positive quantity.
- An event that arrived early and turned out invalid made the event before it fail. It no longer does, and at most 256 positions are held per stream.
- Any signer could open a dispute. It now has to be a party.
- A trade counted as fulfilled when one obligation was complete. Now everything delivered has to be accepted.
- The service changed a `REORGED` event after computing its digest, so an identical retry was refused.

Tests: `packages/sdk/test/trade.test.ts`.

#### O-12 · Late chain notices could reopen a settled payment

**Medium · Fixed · F-23** · `packages/sdk/src/service.ts:414-453`

A `REORGED` notice set any intent back to `PREPARED`, including executed ones and ones with an unknown outcome. That allowed a second payment. Settled and unknown intents now keep their state. The caller still gets the same error code. Test: "late chain notices leave unknown and settled payments as they are".

#### O-13 · The indexer reread the whole chain and finalized replaced blocks

**Medium · Fixed · F-24** · `packages/indexer/src/index.ts:47,85-164`

Every poll read all blocks from height 1. An operation whose block was replaced before the first poll became `FINAL`.

A poll now continues from the newest stored block that is still on the chain, compares parent hashes, and reads at most 128 blocks. An operation becomes final only when its block is the canonical one. In a random model test the original broke an expected property 48 times in 120 histories. The new code had no violation in 600. Tests: four new ones in `packages/indexer/test/indexer.test.ts`.

#### O-14 · Old recovery requests survived a change of controller

**Medium · Fixed · F-27** · `packages/identity/src/recovery.ts:37-140`

A second pending request could replace the controller that a first one had just installed. Requests now belong to one controller version, and executing one cancels the others. Registering a policy again is refused, and returned objects are copies, so callers cannot change guardians or thresholds through them. Tests: "a second recovery request does not outlive…", "callers cannot change recovery state…".

#### O-15 · Requests signed for another chain were accepted

**Medium · Fixed · new** · `packages/sdk/src/service.ts:92,681`

The service used the chain ID from the request itself when it checked the signature. It now requires its own, `31337` by default, set with the `chainId` option. Test: "a request signed for another chain is refused".

#### O-16 · Duplicate or expired status entries could pass a policy

**Medium · Fixed · new** · `packages/policy-engine/src/engine.ts:230-248,319-320`

The status rule used the first entry for a subject, so `ACTIVE` followed by `REVOKED` gave `ALLOW`. It also ignored an entry's `validUntil`, and an invalid evaluation time could satisfy comparisons. Now any forbidden entry denies, an expired entry gives `INDETERMINATE`, and invalid times are errors. Both engines agree. Tests: "a subject passes the status rule only when…", "times that are not UTC timestamps…".

#### O-17 · Receipt replay ignored most of the receipt

**Medium · Fixed · new** · `packages/verifier/src/verify.ts:36-59,72-93`

Replay compared five fields. A receipt with changed version, validity or evidence claims passed. The whole receipt is now rebuilt and compared. Test: `packages/verifier/test/verify.test.ts`.

#### O-18 · Agent grants could last forever and outlive a freeze

**Medium · Fixed · gap in F-09** · `packages/agent/src/index.ts:42-118,201-205`

A grant without an expiry never expired. Freezing a grant did not stop grants delegated from it. Both are fixed. Test: "grants need a real expiry and freezing one stops everything delegated from it".

#### O-19 · Payment states could move backwards

**Medium · Fixed · gap in F-10** · `packages/economics/src/ledger.ts:165-198,214-266`

Confirming a payment twice took attributed funds back to pending. A confirmed payment could be marked as failed, which released its coverage. Quotes, bonds and obligations accepted negative amounts. All three are refused now. Tests: the last two in `packages/economics/test/section22.test.ts`.

#### O-20 · A range proof with impossible bounds verified

**Medium · Fixed · gap in F-12** · `packages/zk/src/index.ts:67-81`

The circuit limits the private value to 32 bits, but not the bounds. A proof with a wrapped minimum such as `r - 5` was reported as valid. Bounds must now be 32-bit numbers in order. Malformed proof points give `false` instead of an exception. Test: "bounds outside 32 bits and malformed proofs are rejected".

#### O-21 · Losing one database connection ended the server

**Medium · Fixed · new** · `packages/persistence/src/index.ts:24-32,53-69` · `packages/sdk/src/service.ts:530-575`

Without a listener for pool errors, one lost idle Postgres connection ended the process. There was also no connection timeout. Both are fixed, with a 10-second limit, and a failed migration closes the database again. Separately, snapshots of the service shared objects with the running service. They are copies now. Tests: "a lost idle Postgres connection does not end the process", "a snapshot does not change when the service does".

#### O-22 · Status checks used the first entry and ignored incomplete lists

**Medium · Fixed · new** · `packages/sdk/src/service.ts:280-337`

`checkStatus` had the same first-entry problem as O-16. When a request had a status list but no proof, index or purpose, the list was silently skipped. The worst entry now decides, and an incomplete list is an error. Test: "a status answer uses the worst entry and refuses an incomplete status list".

#### O-23 · The interop runner trusted any existing checkout

**Medium · Fixed · F-26 (part)** · `packages/vc-api/src/run-suites.ts:92-118`

The runner only compared the commit ID, so edited test files went unnoticed. Its default directory has a fixed name in `/tmp`, where another user could have placed code. It now refuses that directory when someone else owns it, and any checkout with changed files. I checked this by hand. There is no automated test.

### 4.3 Medium, deferred

#### O-24 · The session scope of the test account is only a label

**Medium · Deferred · F-21** · `contracts/src/EntryPoint4337.sol:26-32,57-72`

A session key signs a scope hash, but nothing compares it with the call. The key can make any call within its lifetime.

**Why deferred.** Enforcing it changes the meaning of a signed field. The existing tests and `Deploy.s.sol` use free labels as scope.

**Design.** Define the scope as `keccak256(abi.encode(target, selector))`. In `validateUserOp`, decode the `execute` call, require value 0 and compare the hash. Reject any other call from a session key.

#### O-25 · The API container runs as root

**Medium · Deferred · F-28** · `deploy/Dockerfile:1-21`

**Why deferred.** The change affects volume ownership, the Corepack cache and the PGlite directory, and I have no Docker here to test it.

**Design.** Add `RUN mkdir -p data && chown node:node data` and `USER node`. In Compose, add `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, and a read-only root file system with a `tmpfs` for `/tmp`. Test an existing volume, because its files belong to root.

#### O-26 · The interop suites install unpinned code

**Medium · Deferred · F-26 (rest)** · `packages/vc-api/src/run-suites.ts:116-118`

The runner calls `npm install` in each suite. Each suite also has a `pretest` script that installs `vc-test-suite-implementations` from its `main` branch. A change upstream can alter the results or run new code.

**Why deferred.** Pinning this means maintaining our own lockfiles for three upstream repositories.

**Design.** Commit a lockfile per suite and install with `npm ci --ignore-scripts`. Replace the implementations package with a fixed local manifest that contains only RWAIX. Update the pins in their own pull request.

#### O-27 · Receipts attest to evidence supplied by the caller

**Medium · Deferred · new** · `packages/sdk/src/service.ts:211-260`

`evaluatePolicy` signs a receipt for the graph, policy and status snapshot in the request. `submitEvidence` accepts a credential without a proof, and it compares issuer and key only for `p256:` issuers. A receipt therefore shows that a decision follows from its inputs, not that the inputs are true.

**Why deferred.** A stricter rule breaks existing vectors and clients. It needs a protocol decision.

**Design.** Resolve DID issuers and require that their key signed the credential. Let graph nodes refer to stored, verified evidence. Introduce this as a new predicate or mode, so that existing receipts stay valid.

### 4.4 Low, fixed

**O-28 · Canonical JSON accepted ambiguous values** · F-50 and new · `packages/protocol/src/canonical.ts:4-47`, `packages/protocol/src/jws.ts:29-65`
Lone surrogates turned into replacement characters, so different strings had the same digest. Array holes, dates and maps gave invalid or empty output. All are refused now, as is nesting beyond 100 levels. The JWS verifier ignored the critical header `crit` and now refuses it. 114,299 generated valid values give the same bytes as before.

**O-29 · Malformed credentials caused raw exceptions** · F-47 (part) and new · `packages/identity/src/vc.ts:42-66`, `packages/identity/src/did.ts:5-48,74-82`, `packages/disclosure/src/index.ts:58-100`
Malformed input now gives protocol errors. Only keys listed for assertions count. `verifyCredential` takes an optional time for checking validity. Without it, an expired credential still verifies, as before. Base58 encoding added a zero byte to values with leading zeros. SD-JWT claims named `constructor` or `__proto__` work, while reserved names and repeated digests are refused.

**O-30 · A status list without dates never expired** · new · `packages/status-list/src/index.ts:60-72,111-139`
Missing or malformed validity dates are now errors.

**O-31 · Malformed agent grants caused raw exceptions** · F-47 (part) · `packages/sdk/src/service.ts:508-523,715-731`
They now return `SCHEMA_INVALID`.

**O-32 · Invalid UTF-8 was replaced and then signed** · new · `packages/vc-api/src/http.ts:41-46,117-120`, `packages/vc-api/src/validate.ts:263-268`, `packages/server/src/main.ts:206-211`
The request now fails with 400. Dates that are not strings are refused. A failure while answering no longer leaves an unhandled rejection, and the paper server returns 400 instead of 500 for these errors.

**O-33 · Valid resource digests were refused** · F-25 (part) · `packages/vc-api/src/validate.ts:168-227`
The issuer refused the digest example of the VC data model itself. It now accepts SHA-256, SHA-384 and SHA-512 in both forms and lists of digests, all of which must match.

**O-34 · Canonicalization differed from RDFC-1.0** · new · `packages/vc-api/package.json`, `packages/vc-api/src/credentials.ts`
The old ECDSA suite did not escape tabs and control characters. The old EdDSA suite refused valid credentials with repeated structure. The same-major updates fix the first, and the request budget of O-01 fixes the second. One test checks both suites against a canonical form written by hand. See the behaviour note in section 5.

**O-35 · Deployment verification failed on a healthy DCNFT** · F-41 · `packages/network/src/index.ts:116-157`
The DCNFT shell has no `totalSupply`. Only the token is asked for it now. A failed `getCode` gives a result instead of an exception.

**O-36 · The deployed test bridge could not mint** · F-42 · `contracts/script/Deploy.s.sol:25,39-43`
On chain `31338` the script now grants `MINTER` to the bridge contract. I tested lock and relay between two local Anvil chains. The original reverted. Test: `test_localDeploymentCanRelay`.

**O-37 · Scripts could reveal secrets** · F-43 · `contracts/script/deploy-issuance.sh:12-28,47`, `deploy/backup.sh:13-21`
`--private-key=0x…` slipped past the check and was printed. It is refused without printing the value. The backup passes the database password in the environment instead of the command line. A `?password=` parameter in the URL is not covered.

**O-38 · Different places named different schema releases** · F-44 · `packages/protocol/src/constants.ts:4`, `scripts/freeze-schemas.ts:11`, `packages/schemas/v1/freeze.json`
All use `1.1.0` from one constant now. All 43 schema digests are unchanged.

**O-39 · The conformance manifest claimed more than it knew** · F-45 · `packages/conformance/src/execute.ts:308-357`
Module status now follows from the vectors that ran, and `codeDigest` covers the source code.

**O-40 · Scenario summaries were written by hand** · F-46 · `packages/scenarios/src/index.ts:154-209`, `packages/scenarios/src/cross.ts:203-207`
They are now computed from recorded events.

**O-41 · The container was killed instead of stopping** · new · `deploy/Dockerfile:20-21`, `packages/server/src/main.ts:255-268`, `packages/vc-api/src/main.ts:5-12`
SIGTERM now closes the server and the database. Started through a symlink, both servers used to exit at once without an error. They start now.

**O-42 · A slow answer could replace a newer one on the page** · new · `packages/server/web/app.js:252-264`
Only the latest request updates the page. No automated test.

**O-43 · Test tokens accepted the zero address** · new · `contracts/src/RwaixTestToken.sol:24,33-44,62-68`, `contracts/src/Dcnft.sol:40-74`
Minting and transferring to it is refused, and `approve` emits `Approval`. Test: `test_testTokensRefuseTheZeroAddress`.

**O-44 · Workflows trusted movable tags** · F-53 (part), gap in F-34 · `.github/workflows/ci.yml`, `acceptance.yml`, `vc-interop.yml`
All six actions are pinned to commits, checkouts no longer store the token, and every job has a time limit. See section 6.3.

### 4.5 Low, deferred

**O-45 · No rate limit, isolation or retention** · F-48 (rest) · `packages/vc-api/src/http.ts:70-110`
Deferred because it belongs to the deployment and needs its own tests.
Design: (1) At the proxy, `limit_req_zone $binary_remote_addr zone=vcapi:10m rate=5r/s;` with `limit_req zone=vcapi burst=200 nodelay;` and `limit_req_status 429;`. One full suite run sends 222 requests. (2) Run JSON-LD work in a worker thread that is ended after a fixed time. Keep validation and fetching outside. (3) Delete journal entries by age or count.

**O-46 · The image lacks the deploy page's contract artifacts** · F-49 · `packages/server/src/main.ts:135-144`, `deploy/Dockerfile:10-14`
In the container, the deploy page answers `BYTECODE_UNAVAILABLE`. Deferred because it needs Docker.
Design: a Foundry build stage with a pinned compiler, from which only the artifacts of `RwaixToken` and `RwaixDcnft` are copied.

**O-47 · Credentials with a status always fail verification** · F-25 (rest) · `packages/vc-api/src/credentials.ts:173-216`, `packages/vc-api/src/validate.ts:205-227`
This is the safe answer, but it limits use. The `mediaType` of a related resource is not compared either.
Design: a status checker that uses the guarded fetch and its cache, together with new vectors.

**O-48 · An unknown payment outcome freezes its obligation for good** · new · `contracts/src/FeeModule.sol:108-138`, `packages/economics/src/ledger.ts:237-253`
The contract has no way to resolve `Unknown`, and a quote can be used several times, up to the obligation's approved amount.
Design: a resolution function with its own role and a counter of open unknowns. Link attempts to quotes, require `consumed + settled ≤ maxDebit`, and give the amount back on failure.

**O-49 · A pause can be renewed without end** · new · `contracts/src/Roles.sol:63-71`
Each pause is bounded, but another can follow at once. The whitepaper asks for a maximum duration. Unchanged because the two issuance contracts inherit this file.
Design: a total limit per period and a waiting time between pauses.

**O-50 · Smaller protocol questions** · new
Each of these needs a decision about intended behaviour:

- Trade streams are not bound to a signer, so one party can take another's stream name (`packages/sdk/src/trade.ts:428-435`).
- `evidenceFresh` ignores nodes without a timestamp if another node has one (`packages/policy-engine/src/engine.ts:249-261`).
- The reward ledger checks no roles and goes straight to `APPROVED` (`packages/economics/src/ledger.ts:291-313`).
- When the inner call fails, the whole operation reverts, so it can be sent again until `validUntil` (`contracts/src/EntryPoint4337.sol:26-32`).
- Object IDs go to whoever registers first (`contracts/src/ObjectRegistry.sol:44-49`).
- `ajv` runs with `allErrors: true`, which does more work than needed on hostile input (`packages/protocol/src/schema.ts:16`).
- RPC URLs that contain keys appear on `cast` and `forge` command lines.

### 4.6 Info

**O-51 · Documents did not match the code** · Fixed · new
Updated: `README.md`, `README.zh-CN.md`, `INSTALL.md`, `CONTRIBUTING.md` and `docs/{operations,recovery-runbook,security-review,signing-domain,interop/README}.md`.

**O-52 · Repeated work per request** · Fixed · F-48 (part) · `packages/vc-api/src/keys.ts:54-98`, `packages/vc-api/src/credentials.ts:36-70`
Issuer keys were derived again for every request, about half of the time of a small one. Documents with several proofs were canonicalized once per proof.

**O-53 · 18 open advisories in one transitive package** · Deferred · F-53 · section 6.6

**O-54 · Floating image tags and a loose Node version** · Deferred · F-53 · `deploy/Dockerfile:1`, `package.json`
See section 6.4. `engines` says `>=22`, but the code uses `URL.parse` (Node 22.1), and `puppeteer-core` needs 22.12. I recommend `>=22.12`. I did not change it, because pnpm would then refuse to install on older hosts that I cannot check.

## 5. Behaviour changes

Status codes, response shapes and error texts of the three VC-API endpoints are unchanged for the W3C suites. I replayed 222 recorded exchanges against the original and the new code and found no difference. Both versions also give the same answer when they verify the 78 credentials that the other one issued.

**VC-API**

- **ECDSA signatures change for some texts.** Credentials whose values contain tabs or control characters, or whose IRIs need escaping, now get the signature that the standard requires. Credentials of that kind signed by the original no longer verify. The W3C suites contain none.
- Requests beyond the new limits get 400. The limits are in `docs/interop/README.md`.
- Both suites accept the same graphs. EdDSA accepts repeated structure that it used to refuse. ECDSA refuses very symmetric graphs, such as 6 blank nodes that all link to one another or 6 equal groups of 6 equal entries. The original signed graphs of that size, but its time grew factorially with them.
- Every checkable proof in a set must verify.
- Related resources on internal addresses are refused.

**Service and libraries**

- Requests signed for a chain other than `31337` are refused, unless `chainId` is set.
- Receipt replay compares the whole receipt.
- An expired status entry gives `INDETERMINATE`, and an incomplete status list is an error.
- Delivery, dispute and acceptance follow stricter rules (O-11). Registering a recovery policy twice fails.
- A controller cannot end a suspension imposed by an administrator. Older snapshots still load, but do not contain that information.
- The first run of the indexer stores at most the newest 128 blocks.
- Python: `evaluate` raises `PolicyError` for invalid input, and `verify_jws_es256` is stricter.
- The scenario report has a `commitment` field, and the cross scenario lists six fee entries.
- The manifest's `codeDigest` covers source code. The schema label is `1.1.0` everywhere.

**Tools and contracts**

- The interop runner refuses modified checkouts.
- `Deploy.s.sol` grants `MINTER` to the bridge on chain `31338`.
- The local test contracts refuse the calls described in O-07 to O-10 and O-43.

## 6. Upgrades

### 6.1 Applied

All are same-major. For the credential and crypto packages, `pg` and `snarkjs`, I read the difference between the published versions. For `pglite`, `puppeteer-core`, `tsx` and the type packages I relied on the tests. No updated package runs an install script. `pnpm install --frozen-lockfile` passes.

| Package | From | To |
| --- | --- | --- |
| `@digitalbazaar/ecdsa-rdfc-2019-cryptosuite` | 1.0.1 | 1.2.0 |
| `@digitalbazaar/eddsa-rdfc-2022-cryptosuite` | 1.1.0 | 1.2.0 |
| `@digitalbazaar/vc` | 7.1.0 | 7.2.0 |
| `@digitalbazaar/did-method-key` | 5.2.0 | 5.3.0 |
| `@digitalbazaar/ecdsa-multikey` | 1.7.0 | 1.8.0 |
| `@digitalbazaar/ed25519-multikey` | 1.3.0 | 1.3.1 |
| `@noble/curves` | 1.9.1 | 1.9.7 |
| `pg` | 8.16.3 | 8.23.1 |
| `@types/pg` | 8.15.5 | 8.23.1 |
| `@electric-sql/pglite` | 0.3.14 | 0.3.16 |
| `snarkjs` | 0.7.5 | 0.7.6 |
| `puppeteer-core` | 25.13.0 | 25.19.0 |
| `tsx` | ^4.20.3 | ^4.23.16 |
| `@types/node` | ^22.15.0 | ^22.20.8 |

Six transitive packages are no longer installed: `b4a`, `blake2b-wasm`, `ed2curve`, `js-sha3`, `nanoassert`, and `x25519-key-agreement-key-2019`.

### 6.2 Held back

| Package | Reason |
| --- | --- |
| `@digitalbazaar/vc` 7.3.0, both cryptosuites 1.3.0 | They require jsonld 9, a major version. See 6.5. |
| `ajv` 8.21.0 | Published on 2026-12-26, two days before this review, and requires another equally new package. Take it in a week or two. |
| `@noble/curves` 1.9.8 with `@noble/hashes` 1.8.2 | Published on 2026-12-22. I compared the source: no code that this project uses has changed. |
| `pnpm` 10.34.10 | Changing `packageManager` makes every machine download it. Better as a change of its own, together with the Dockerfile. |

### 6.3 GitHub Actions

Each action is pinned to a commit that I compared with its upstream tag. The major versions are unchanged. The commit of `pnpm/action-setup` v4.4.0 also carries the tag v5.0.0.

| Action | Pinned commit | Version | Newer majors |
| --- | --- | --- | --- |
| `actions/checkout` | `11d5960a326750d5838078e36cf38b85af677262` | v4.4.0 | v5.1.0, v6.1.0, v7.0.1 |
| `pnpm/action-setup` | `fc06bc1257f339d1d5d8b3a19a8cae5388b55320` | v4.4.0 | v6.1.1 |
| `actions/setup-node` | `49933ea5288caeca8642d1e84afbd3f7d6820020` | v4.4.0 | v5.0.0, v6.5.0, v7.2.0 |
| `actions/upload-artifact` | `ea165f8d65b6e75b540449e92b4886f43607fa02` | v4.6.2 | v5.0.0, v6.0.0, v7.0.2 |
| `foundry-rs/foundry-toolchain` | `dba66c27052e63476d886f22216e119ba7e615bf` | v1.9.2 | none |
| `browser-actions/setup-chrome` | `c785b87e244131f27c9f19c1a33e2ead956ab7ce` | v1.7.3 | v2.2.0 |

Four of the pinned actions still declare Node 20: `checkout`, `setup-node`, `upload-artifact` and `setup-chrome`. GitHub removed Node 20 from its runners in September 2026 and runs such actions on Node 24 ([notice](https://github.blog/changelog/2026-09-23-node-20-is-no-longer-available-in-github-actions/), [announcement](https://github.blog/changelog/2025-09-19-deprecation-of-node-20-on-github-actions-runners/)). They should keep working, but moving to the majors that declare Node 24 is a sensible next step. For `upload-artifact` that means v6 or later, because v5 still declares Node 20.

A pinned action no longer updates itself. I recommend Dependabot for `github-actions`, `npm` and `docker`. I did not add it, because it opens pull requests on its own.

### 6.4 Node 22 and other images

`node:22-bookworm-slim` already resolves to **22.24.0**, the newest Node 22, so the Dockerfile keeps its tag. Tags checked against the registry on 2026-12-28:

| Image | Resolves to |
| --- | --- |
| `node:22-bookworm-slim` | 22.24.0, `sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e` |
| `node:22-trixie-slim` | 22.24.0, `sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298` |
| `postgres:16-alpine` | 16.16 |
| `caddy:2` | 2.11.9 |

I left the tags floating. Pinning a digest without a bot that updates it would stop security fixes from arriving. Pin them together with Dependabot.

### 6.5 Major versions, not applied

I tried each of these in a separate copy of the repository, unless noted.

Two versions of jsonld are installed today, as in the original. `jsonld-signatures` 11.6.0 brings its own 9.0.0 for helper functions, while canonicalization uses 8.3.3. The upgrade in the first row leaves only 9.0.0.

| Upgrade | Result of the trial | Impact and migration |
| --- | --- | --- |
| **jsonld 8.3.3 → 9.0.0**, through `@digitalbazaar/vc` 7.3.0 and both suites 1.3.0 | Audit goes from 18 advisories to 0. All 21 VC-API tests pass, 222 exchanges and 22 unusual credentials are identical, and the W3C suites reach 118, 87 and 102. | **Recommended first.** Change three versions in `packages/vc-api/package.json`. No code change. The budget of O-01 works the same way. |
| `undici` 5 → 6.29.2 as a pnpm override | Audit goes to 0, and tests and exchanges are identical. | A one-line alternative to jsonld 9. It forces a version that `@digitalbazaar/http-client` 3 was not written for. |
| TypeScript 5.9 → 7.1.2 | `pnpm typecheck` reports no errors. | Development only. Low risk. |
| `@types/node` 22 → 26.6.12 | No type errors. | Should follow the Node version in use. Keep 22 while the image runs Node 22. |
| `@noble/curves` 1.9 → 2.5.2 and `@noble/hashes` 1.8 → 2.5.1 | 14 type errors in 7 files. | **Take care:** version 2 hashes the message by default. `sign(hash)` compiles but signs a hash of the hash. Every call needs `{ prehash: false }`, and import paths and return types change. Compare signatures with the committed vectors. |
| `pglite` 0.3 → 0.6.4 | 24 of 24 tests pass, but an existing data directory does not open. | Its Postgres moves from 17.5 to 19.0. Existing data needs a dump and restore. |
| `snarkjs` 0.7 → 0.8.1 | 6 of 6 tests pass. Old and new versions verify each other's proofs. | Low risk. Keep the committed circuit files. |
| `puppeteer-core` 25 → 26.3.0 | The browser check A49 passes. | Needs Node 22.12 or later. |
| pnpm 10 → 11.29.1 or 12.31.0 | Not tried. | Affects the lockfile, the Dockerfile and all workflows. |

### 6.6 Audit

`pnpm audit` reports 18 advisories before and after: 6 high, 9 moderate, 3 low. All come through one path: `jsonld@8.3.3 > @digitalbazaar/http-client@3.4.1 > undici@5.29.0`, two of them in its dependency `@fastify/busboy`. From reading the code, this HTTP client is never called, because every JSON-LD call uses the local document loader. No fix exists within jsonld 8.

## 7. Verification

Environment: macOS on Apple silicon, Node 22.23.4, pnpm 10.33.3, Python 3.9.6. All results are from the final working tree.

### 7.1 Required commands

| Command | Result | Original |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | Passes | Passes |
| `pnpm typecheck` | No errors | No errors |
| `pnpm test` | **123 of 123 pass** | 63 of 63 |
| `pnpm test:python` | **82 policy vectors pass**, plus the canonical, SD-JWT and status checks | 5 |
| `pnpm conformance` | **24 of 24 vectors**, 19 modules pass, 0 fail, 9 not evaluated | 24 of 24 |
| `pnpm vc-interop` | **118 + 87 + 102 pass**, 0 failing, 0 pending (59, 44 and 51 distinct cases) | 118 + 87 + 102 |
| `pnpm -r outdated` | Only the versions in 6.2 and 6.5 remain | |
| `pnpm audit` | 18 advisories, see 6.6 | 18 |

### 7.2 Further checks

| Check | Result |
| --- | --- |
| `pnpm demo` | Passes |
| `pnpm acceptance` with Chrome | 45 of 50 pass, 0 fail. Not evaluated: A21, A42, A43, A44, A50 |
| `pnpm acceptance` in a copy with Foundry 1.7.1 | 48 of 50 pass, 0 fail. Not evaluated: A21, which needs a second team, and A50, which needs market data |
| `pnpm conformance` in that copy | 24 of 24, 22 modules pass |
| `forge test` in that copy, solc 0.8.26 | **27 of 27** (22 before). The contract tests added here fail on the original contracts |
| Slither 0.11.6 on old and new contracts | The same 11 results: 4 Low, 7 Informational |
| Two local Anvil chains, deployed with `Deploy.s.sol` | Lock and relay work. The original's relay reverts |
| `deploy-issuance.sh` against local Anvil | Refuses a missing terminal, raw keys, mainnet without opt-in, and a wrong chain ID |
| Old and new VC-API on 222 recorded W3C exchanges | No difference in status, shape, content or error text |
| Old and new VC-API on 22 unusual credentials | No difference |
| The 60 new tests on the original code | 59 fail or do not finish, two of them only because they import new code. The other one covers the unchanged mainnet gate |
| `pnpm install --frozen-lockfile`, `pnpm typecheck` and `pnpm test` in a fresh copy | All pass, 123 of 123 tests |
| `bash -n` on 7 shell scripts, parsing of YAML and JSON | Passes |
| `git diff --check` | Clean |

Foundry, solc and Slither were installed in a scratch directory outside the repository.

### 7.3 Not verified

- **Docker:** the image and the Compose setup were not built or started. The only change is the start command in the Dockerfile.
- **GitHub Actions:** the workflows were parsed, not run. CI uses Foundry 1.8.5, while I had 1.7.1.
- **Postgres:** the connection handling was tested against a stand-in server, not a real Postgres.
- **Wallets:** the deploy page was tested with a mock wallet, not with a real one.
- **nginx:** the example configuration was read, not run.
- **Python on Debian:** the Dockerfile installs Debian's `python3-cryptography`, which is older than the `>=42` in `requirements.txt`. The verifier passes all 82 vectors with version 38.0.4, which I believe is the one Debian 12 ships.
