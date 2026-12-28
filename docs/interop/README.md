# W3C VC interop

`pnpm vc-interop` (workflow `.github/workflows/vc-interop.yml`) starts the local VC-API and runs three W3C test suites, pinned to fixed commits in `packages/vc-api/src/run-suites.ts`. The report is uploaded as the `vc-interop-report` artifact (`reports/vc-interop/summary.json`).

| Suite | Pinned commit | Passing report entries | Passing cases | Failing |
| --- | --- | ---: | ---: | ---: |
| [w3c/vc-data-model-2.0-test-suite](https://github.com/w3c/vc-data-model-2.0-test-suite) | `62836458636bd1b8309214626ec8fc85de43f8bd` | 118 | 59 | 0 |
| [w3c/vc-di-eddsa-test-suite](https://github.com/w3c/vc-di-eddsa-test-suite) | `1e86cc4ca16d77eb76cd15e3905a624bc16c0879` | 87 | 44 | 0 |
| [w3c/vc-di-ecdsa-test-suite](https://github.com/w3c/vc-di-ecdsa-test-suite) | `94dca21d8c1c7ad3dc31f21144d4d957567726b5` | 102 | 51 | 0 |

The reporter includes most tests in both the suite tree and the matrix rows. The top-level counts in each suite summary preserve the historical report totals. Use `cases.passing` for the matrix count. The runner requires a fresh report with at least the listed case count and no failed or pending tests. It refuses a suite checkout with files that differ from the pinned commit.

The runner installs each suite with `npm ci --ignore-scripts` from the lockfile that the suite has at its pinned commit. That fixes every npm package by hash and the two packages from GitHub by commit. It skips the `pretest` scripts, which would install `vc-test-suite-implementations` from its `main` branch. It also skips the ECDSA suite's `postinstall` script, which would clone the newest `w3c/vc-di-ecdsa`, and fetches a pinned commit of that repository instead, because the suite reads two key files from it. To update, change a commit in `run-suites.ts` in a pull request of its own, and compare the case counts.

The original report totals come from the 2026-10-13 run on `main` (commit `d28df10`). The case counts come from the pinned suites' matrix rows. These self-run results do not establish W3C certification. See the [implementation manifest](rwaix.json) and [W3C's list of implementations](https://github.com/w3c/vc-test-suite-implementations/blob/main/implementations/RWAIX.json), which names the public endpoints.

## HTTP limits

The paper server and standalone VC-API accept request bodies up to 2 MiB. Larger requests receive HTTP 413.

JSON-LD processing can take far longer than reading a body of that size, so a smaller document is refused with HTTP 400 when it exceeds one of these limits:

| Limit | Value |
| --- | --- |
| JSON values, counted again for each chained proof | 5,000 |
| Nesting levels | 100 |
| Proofs | 64 |
| `@context` entries, and values inside them | 128 and 1,000 |
| Values inside contexts × values outside them | 250,000 |
| Characters inside contexts × all values | 100,000,000 |
| Characters in all statements of a request | 20,000,000 |
| Characters in the name of a property | 10,000 |
| Characters in an IRI that a context defines | 2,000 |
| Characters in a `proofValue` or in the URL of a verification method | 1,000 |

A context inside a term definition adds to the size in the fifth row.

The rows with characters limit memory and time. A proof covers a list of statements, and each statement repeats the `id` of its node and the full IRI of its property. A context can also build an IRI from parts and make it longer on every nesting level. Without these limits, a request of 1.9 MB took 4 GB of memory, and one of 50 kB did not finish within a minute.

A request also has one budget for telling similar blank nodes apart, shared by all of its credentials and proofs. Six blank nodes that all link to one another exceed it, and so do six equal groups of six equal entries without an `id`. Two hundred equal entries do not.

The largest request of the W3C suites has 44 values and 1,857 characters.

A property with the name `__proto__` is refused with HTTP 400 as well. Every document is read with contexts of its own, so a context in one request has no effect on later requests.

Issuance checks up to 16 HTTPS related resources within a shared 15-second fetch deadline. Each decoded stream is limited to 1,000,000 bytes. Redirects are disabled. The issuer caches the digests of at most 64 resources for five minutes.

A resource on a loopback, private, link-local, or multicast address is refused, also behind a NAT64 prefix. The server resolves a name once and connects to the addresses it checked, so a DNS server cannot redirect it in between. It ignores proxy settings. A public host can still be an unwanted destination, so limit the origins with the settings below, and limit outbound traffic at the network boundary as well.

## Restricting the service

The W3C test suites need open endpoints, so nothing below is active unless you set it. The paper server and the standalone VC-API read these variables. A value that cannot be read stops the server at startup. `deploy/docker-compose.yml` passes them on from the shell or the `.env` file.

W3C's list of implementations names the public endpoints at `https://www.rwaix.io/vc-api/`. A token or a tight limit on that server makes test runs of others fail.

| Variable | Effect |
| --- | --- |
| `RWAIX_VC_ISSUE_TOKEN` | Both `issue` endpoints require `Authorization: Bearer <token>` and answer 401 without it. At least 32 characters. |
| `RWAIX_VC_OPEN_ISSUER=1` | Allows injected keys on a public address without a token. See "Test keys". |
| `RWAIX_VC_TRUSTED_ISSUERS` | DIDs that `/vc-api/trusted/credentials/verify` accepts, separated by commas or spaces |
| `RWAIX_VC_FETCH=0` | No outbound requests. Credentials with related resources cannot be issued, and a status cannot be checked. |
| `RWAIX_VC_FETCH_ORIGINS` | The only origins to fetch from, for example `https://www.w3.org,https://status.example` |
| `RWAIX_VC_CHECK_STATUS=1` | `/credentials/verify` and `/presentations/verify` check the status and the signed dates, as described below |
| `RWAIX_VC_CHECK_MEDIA_TYPE=1` | Issuance compares the `mediaType` of a related resource with the `Content-Type` of the response. Many servers send JSON-LD as `application/json`, so this can refuse resources with a correct digest. |
| `RWAIX_VC_REQUESTS_PER_MINUTE` | Requests per client and minute. An idle client can use all of them at once. More get 429 with `Retry-After`. One run of the three W3C suites sends 222 requests. |
| `RWAIX_VC_CLIENT_ADDRESS_HEADER` | The header with the client's address, for example `X-Real-IP`. Without it, all clients behind a reverse proxy share one limit. The proxy has to overwrite this header, because callers can send it too. |
| `RWAIX_VC_WORKER_TIMEOUT_MS` | Runs JSON-LD work in a separate thread, so that a slow document does not hold up other requests, and ends the thread after this time. The request then gets 503. Up to 64 requests wait for the thread. If it cannot start, the server log says why. |

`deploy/nginx/vc-api-limits.conf` is an example of limits at the reverse proxy. Nothing installs it. CI checks that it lets one run of the suites through and stops a flood.

## Who issued a credential

`/credentials/verify` checks the proof, not the issuer. Anyone can create a key, name somebody else as `issuer`, sign, and get `{"verified": true}`. The W3C suites depend on that answer, so there is a separate endpoint:

```bash
curl -s http://127.0.0.1:8787/vc-api/trusted/credentials/verify \
  -H 'content-type: application/json' -d '{"verifiableCredential": { ... }}'
# {"verified":true,"issuer":"did:key:z6Mk...","issuerTrusted":true}
```

It accepts a credential only if all of this holds:

- At least one proof verifies, and the `issuer` of the credential made every proof that the server can check. As on the W3C endpoints, proofs with another cryptosuite or purpose are ignored. Only `did:key` issuers can be resolved.
- The issuer is in `RWAIX_VC_TRUSTED_ISSUERS`. Without that list, every issuer that signed for itself is accepted, except the public test keys, and `issuerTrusted` is `false`. The answer then says who signed, and you decide whether to trust them.
- The credential is valid now: `validFrom` is not in the future, and neither `validUntil` nor the `expires` date of a proof has passed. This reads the signed statements, not the JSON. A proof covers the statements, so a holder can rename `validUntil` to its full IRI and the proof stays valid.
- A `credentialStatus`, if there is one, is good.
- The credential uses only contexts that the server knows by URL, or exactly the `@context` that you expect. See below.

Other failures return 400 with a reason. `challenge` and `domain` are refused, because they belong to presentations.

If the credential contains another one, the dates and status entries of both count. The proof of the inner credential is not checked. The outer issuer vouches for its content, so verify it separately if its own issuer matters.

### Names in the JSON

A proof does not cover the names in the JSON. A holder can add a context of their own that shows a signed `nickname` as `role`, or that shows a `role` nobody signed, and the proof still verifies. The standard describes the problem under [Validating Contexts](https://www.w3.org/TR/vc-data-integrity/#validating-contexts).

The trusted endpoint therefore refuses contexts that are written out in the credential. If an issuer defines terms of its own, send the `@context` that you expect from this issuer. The one in the credential must then be equal to it:

```json
{
  "verifiableCredential": { ... },
  "options": { "knownContext": ["https://www.w3.org/ns/credentials/v2", { "role": "https://issuer.example/role" }] }
}
```

Take the expected value from the issuer's documentation, not from the credential. A `@context` further inside the credential can only name contexts by URL. An `id` that starts with `_:` is refused, because such labels are not signed.

A value that you read under a name is then one that the issuer signed. Some things are still up to the holder, because they are not statements:

- the order and the repetition of values in an array
- whether a claim appears under its short name or its full IRI
- additional names with `null` or an empty array as their value

So a missing or empty value does not prove that the issuer left a claim out.

**The W3C endpoints check none of this.** There, a credential whose holder renamed `validUntil` or `credentialStatus` verifies even after it expired or was revoked. `RWAIX_VC_CHECK_STATUS=1` closes this gap for dates and status, but not for other names.

## Credential status

By default, `/credentials/verify` refuses every credential with a visible `credentialStatus`. The trusted endpoint checks it, and `RWAIX_VC_CHECK_STATUS=1` turns the check on for the W3C endpoints. It follows [Bitstring Status List 1.0](https://www.w3.org/TR/vc-bitstring-status-list/):

- Entries of type `BitstringStatusListEntry` with the purpose `revocation` or `suspension` and a size of one bit are supported. Anything else is refused, because an unknown status is not a good one.
- The list is fetched with the same protections as a related resource, and it is never cached. The server reads one list after the other. All lists of a request share a 15-second deadline, and a request can have 16 entries.
- The list must be a current `BitstringStatusListCredential` with the VC 2.0 context, signed by its own issuer. That issuer must also be the issuer of the credential. The standard allows a separate list issuer, which is not supported here.
- The `id` of the list must be the URL in `statusListCredential`. Otherwise the host could answer with a different list of the same issuer.

## Test keys: no identity trust

The issuer DIDs in `rwaix.json` (`did:key:z6MkiBxm…` for `eddsa-rdfc-2022`, `did:key:zDnaedXh…` for `ecdsa-rdfc-2019`) come from fixed seeds in `packages/vc-api/src/keys.ts`. **They are public test keys.** Anyone can derive the private keys and sign as these DIDs. A valid signature from them, including from the public endpoint at `https://www.rwaix.io/vc-api/`, only shows that the cryptosuite works. It says nothing about who issued a credential.

The trusted endpoint refuses both DIDs unless the trust list names them.

To use your own keys, set these environment variables before starting the server:

- `RWAIX_VC_EDDSA_SEED_HEX`: 32-byte Ed25519 seed, 64 hex characters
- `RWAIX_VC_ECDSA_KEY_HEX`: 32-byte P-256 private key, 64 hex characters

Injected keys change the issuer DIDs, so update `rwaix.json` to match. Keep the values in a secret store, not in the repository. The compose file does not pass these two variables on.

An issuer with keys of its own vouches for what it signs. The server therefore refuses to start with injected keys on any address other than loopback unless `RWAIX_VC_ISSUE_TOKEN` is set. The container listens on `0.0.0.0`, so this applies there. `RWAIX_VC_OPEN_ISSUER=1` turns the refusal off, for example for a public endpoint that only serves the W3C suites. On loopback the server starts with a warning, because it cannot see whether a proxy publishes it.

One token is enough for a single trusted caller. A service that signs for several parties also has to decide which caller may use which issuer and credential type. That service does not exist here.
