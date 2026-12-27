# W3C VC interop

`pnpm vc-interop` (workflow `.github/workflows/vc-interop.yml`) starts the local VC-API and runs three W3C test suites, pinned to fixed commits in `packages/vc-api/src/run-suites.ts`. The report is uploaded as the `vc-interop-report` artifact (`reports/vc-interop/summary.json`).

| Suite | Pinned commit | Passing report entries | Passing cases | Failing |
| --- | --- | ---: | ---: | ---: |
| [w3c/vc-data-model-2.0-test-suite](https://github.com/w3c/vc-data-model-2.0-test-suite) | `62836458636bd1b8309214626ec8fc85de43f8bd` | 118 | 59 | 0 |
| [w3c/vc-di-eddsa-test-suite](https://github.com/w3c/vc-di-eddsa-test-suite) | `1e86cc4ca16d77eb76cd15e3905a624bc16c0879` | 87 | 44 | 0 |
| [w3c/vc-di-ecdsa-test-suite](https://github.com/w3c/vc-di-ecdsa-test-suite) | `94dca21d8c1c7ad3dc31f21144d4d957567726b5` | 102 | 51 | 0 |

The reporter includes most tests in both the suite tree and the matrix rows. The top-level counts in each suite summary preserve the historical report totals. Use `cases.passing` for the matrix count. The runner requires a fresh report with at least the listed case count and no failed or pending tests. It refuses a suite checkout with files that differ from the pinned commit.

The original report totals come from the 2026-10-13 run on `main` (commit `d28df10`). The case counts come from the pinned suites' matrix rows. These self-run results do not establish W3C certification. See the [implementation manifest](rwaix.json) and [upstream proposal](https://github.com/w3c/vc-test-suite-implementations/pull/128).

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
| Characters in a `proofValue` or in the URL of a verification method | 1,000 |

A context inside a term definition adds to the size in the fifth row. A request also has one budget for telling similar blank nodes apart, shared by all of its credentials and proofs. Six blank nodes that all link to one another exceed it, and so do six equal groups of six equal entries without an `id`. Two hundred equal entries do not. The largest request of the W3C suites has 44 values.

Issuance checks up to 16 HTTPS related resources within a shared 15-second fetch deadline. Each decoded stream is limited to 1,000,000 bytes. Redirects are disabled. The issuer caches the digests of at most 64 resources for five minutes. A resource on a loopback, private, link-local, or multicast address is refused. That check does not stop DNS rebinding, so restrict outbound destinations at the network boundary before exposing this unauthenticated service.

## Test keys: no identity trust

The issuer DIDs in `rwaix.json` (`did:key:z6MkiBxm…` for `eddsa-rdfc-2022`, `did:key:zDnaedXh…` for `ecdsa-rdfc-2019`) come from fixed seeds in `packages/vc-api/src/keys.ts`. **They are public test keys.** Anyone can derive the private keys and sign as these DIDs. A valid signature from them, including from the public endpoint at `https://www.rwaix.io/vc-api/`, only shows that the cryptosuite works. It says nothing about who issued a credential.

To use your own keys, set these environment variables before starting the server:

- `RWAIX_VC_EDDSA_SEED_HEX`: 32-byte Ed25519 seed, 64 hex characters
- `RWAIX_VC_ECDSA_KEY_HEX`: 32-byte P-256 private key, 64 hex characters

Injected keys change the issuer DIDs, so update `rwaix.json` to match. Keep the values in a secret store, not in the repository.
