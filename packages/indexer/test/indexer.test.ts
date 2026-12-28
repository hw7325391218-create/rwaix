import assert from "node:assert/strict";
import { test } from "node:test";
import { openPglite } from "@rwaix/persistence";
import { ChainIndexer, FakeChain, JsonRpcChain } from "../src/index.js";

test("indexer records block hashes and moves included ops through finality and reorg", async () => {
  const sql = await openPglite();
  const chain = new FakeChain();
  const indexer = new ChainIndexer(sql, chain, "31337", 2);
  chain.push("0xaaa");
  await indexer.submit("op-1");
  assert.equal(await indexer.state("op-1"), "COMMITTED");
  await indexer.include("op-1", 1);
  await indexer.poll();
  assert.equal(await indexer.state("op-1"), "INCLUDED");
  chain.push("0xbbb");
  await indexer.poll();
  assert.equal(await indexer.state("op-1"), "FINAL");
  chain.push("0xccc");
  chain.reorg(1, ["0xddd", "0xeee", "0xfff"]);
  await indexer.poll();
  assert.equal(await indexer.state("op-1"), "REORGED");
  const snapshot = await indexer.blockSnapshot(1);
  assert.equal(snapshot.length, 2);
  assert.equal(snapshot.find((item) => item.block_hash === "0xaaa")?.canonical, false);
  assert.equal(snapshot.find((item) => item.block_hash === "0xddd")?.canonical, true);
  await sql.close();
});

test("an inclusion replaced before the first poll never becomes final", async (t) => {
  const sql = await openPglite();
  t.after(() => sql.close());
  const chain = new FakeChain();
  const indexer = new ChainIndexer(sql, chain, "31337", 2);
  chain.push("0xaaa");
  await indexer.include("op-1", 1);
  chain.reorg(1, ["0xbbb", "0xccc", "0xddd"]);
  await indexer.poll();
  assert.equal(await indexer.state("op-1"), "REORGED");
});

test("polls read new blocks only and ask the node about older inclusions", async (t) => {
  const sql = await openPglite();
  t.after(() => sql.close());
  const chain = new FakeChain();
  let calls = 0;
  const indexer = new ChainIndexer(sql, {
    latest: () => (calls += 1, chain.latest()),
    block: (height) => (calls += 1, chain.block(height)),
  }, "31337", 2);
  for (let height = 1; height <= 1_000; height += 1) chain.push(`0x${height}`);
  await indexer.include("kept", 10);
  await indexer.include("replaced", 20);
  chain.reorg(20, Array.from({ length: 981 }, (_, index) => `0xf${index}`));
  calls = 0;
  await indexer.poll();
  assert.ok(calls <= 130, `${calls} calls for the first poll`);
  assert.equal(await indexer.state("kept"), "FINAL");
  assert.equal(await indexer.state("replaced"), "REORGED");
  assert.equal((await indexer.blockSnapshot(1_000)).length, 1);

  calls = 0;
  await indexer.poll();
  chain.push("0xnext");
  await indexer.poll();
  assert.ok(calls <= 3, `${calls} calls for two polls`);
});

test("a lagging head changes nothing and a shorter fork retracts the blocks above it", async (t) => {
  const sql = await openPglite();
  t.after(() => sql.close());
  const chain = new FakeChain();
  let head: number | undefined;
  const indexer = new ChainIndexer(sql, {
    latest: () => head === undefined ? chain.latest() : chain.block(head),
    block: (height) => chain.block(height),
  }, "31337", 2);
  for (const hash of ["0xa1", "0xa2", "0xa3", "0xa4", "0xa5"]) chain.push(hash);
  await indexer.include("early", 2);
  await indexer.include("late", 4);
  await indexer.poll();
  head = 3;
  await indexer.poll();
  assert.deepEqual([await indexer.state("early"), await indexer.state("late")], ["FINAL", "FINAL"]);
  assert.deepEqual(await indexer.blockSnapshot(5), [{ block_hash: "0xa5", canonical: true }]);
  head = undefined;
  chain.reorg(3, ["0xb3"]);
  await indexer.poll();
  assert.deepEqual([await indexer.state("early"), await indexer.state("late")], ["FINAL", "REORGED"]);
  assert.deepEqual(await indexer.blockSnapshot(5), [{ block_hash: "0xa5", canonical: false }]);
});

test("blocks from two forks are not stored as one chain", async (t) => {
  const sql = await openPglite();
  t.after(() => sql.close());
  const chain = new FakeChain();
  const answers: Array<{ number: number; hash: string; parentHash: string }> = [];
  const indexer = new ChainIndexer(sql, {
    latest: () => chain.latest(),
    block: async (height) => answers.find((block) => block.number === height) ?? chain.block(height),
  }, "31337", 3);
  for (const hash of ["0xa1", "0xa2", "0xa3"]) chain.push(hash);
  answers.push({ number: 2, hash: "0xb2", parentHash: "0xa1" });
  await indexer.include("op-1", 2);
  await assert.rejects(indexer.poll(), /changed while it was being read/);
  answers.length = 0;
  await indexer.poll();
  assert.equal(await indexer.state("op-1"), "REORGED");
  assert.deepEqual(await indexer.blockSnapshot(2), [{ block_hash: "0xa2", canonical: true }, { block_hash: "0xb2", canonical: false }]);
});

test("json-rpc chain reads a local block payload", async () => {
  const chain = new JsonRpcChain("http://127.0.0.1:9", async () => Response.json({
    result: { number: "0x2", hash: "0xbbb", parentHash: "0xaaa" },
  }));
  const latest = await chain.latest();
  assert.equal(latest?.number, 2);
  assert.equal(latest?.hash, "0xbbb");
});

test("RPC failures do not reflect response contents and requests have a deadline", async () => {
  for (const response of [new Response("invalid json"), Response.json({ error: { message: "upstream detail" } }),
    Response.json({ result: "0x7a69" }, { status: 503 })]) {
    let signal: AbortSignal | null | undefined;
    const chain = new JsonRpcChain("http://127.0.0.1:9", async (_, options) => {
      signal = options?.signal;
      return response;
    });
    await assert.rejects(chain.chainId(), { message: "RPC failed: eth_chainId" });
    assert.ok(signal);
  }
});
