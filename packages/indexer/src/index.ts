import type { Sql } from "@rwaix/persistence";

export type ChainState = "COMMITTED" | "INCLUDED" | "FINAL" | "REORGED";

export interface ChainBlock {
  number: number;
  hash: string;
  parentHash: string;
}

export interface ChainRpc {
  latest(): Promise<ChainBlock | null>;
  block(number: number): Promise<ChainBlock | null>;
}

export class FakeChain implements ChainRpc {
  private blocks: ChainBlock[] = [];

  push(hash: string, parentHash?: string): ChainBlock {
    const parent = this.blocks[this.blocks.length - 1];
    const block = { number: this.blocks.length + 1, hash, parentHash: parentHash ?? parent?.hash ?? "genesis" };
    this.blocks.push(block);
    return block;
  }

  /** Replace the suffix starting at `height` (1-based) with a new canonical fork. */
  reorg(height: number, hashes: string[]): void {
    const parent = height <= 1 ? "genesis" : this.blocks[height - 2]?.hash ?? "genesis";
    this.blocks = this.blocks.slice(0, height - 1);
    let previous = parent;
    for (const hash of hashes) {
      this.blocks.push({ number: this.blocks.length + 1, hash, parentHash: previous });
      previous = hash;
    }
  }

  async latest(): Promise<ChainBlock | null> {
    return this.blocks[this.blocks.length - 1] ?? null;
  }

  async block(number: number): Promise<ChainBlock | null> {
    return this.blocks.find((item) => item.number === number) ?? null;
  }
}

/** Blocks read when there is nothing stored to continue from: twice the default mainnet finality depth. */
const MAX_BLOCKS_PER_POLL = 128;

/**
 * Follows one chain. An operation is COMMITTED before inclusion, INCLUDED when
 * a block hash is known, FINAL after `finalityDepth` confirmations, and
 * REORGED when that block hash leaves the canonical chain. The block hash is
 * the snapshot. A reorg does not delete the old hash row.
 */
export class ChainIndexer {
  constructor(
    private readonly sql: Sql,
    private readonly rpc: ChainRpc,
    private readonly chainId: string,
    private readonly finalityDepth: number,
  ) {}

  async submit(opId: string): Promise<void> {
    await this.sql.query(
      `INSERT INTO chain_ops (chain_id, op_id, state) VALUES ($1, $2, 'COMMITTED')
       ON CONFLICT (chain_id, op_id) DO NOTHING`,
      [this.chainId, opId],
    );
  }

  async include(opId: string, height: number): Promise<void> {
    const block = await this.rpc.block(height);
    if (!block) throw new Error(`no block at ${height}`);
    await this.sql.query(
      `INSERT INTO chain_ops (chain_id, op_id, state, height, block_hash) VALUES ($1, $2, 'INCLUDED', $3, $4)
       ON CONFLICT (chain_id, op_id) DO UPDATE SET state = 'INCLUDED', height = EXCLUDED.height, block_hash = EXCLUDED.block_hash`,
      [this.chainId, opId, height, block.hash],
    );
  }

  /**
   * Adds the blocks since the last poll, then moves the operations. Stored canonical blocks always form
   * chains that were read from the node, so a poll that stops part-way is completed by the next one.
   */
  async poll(): Promise<void> {
    const latest = await this.rpc.latest();
    if (!latest) return;
    const fork = await this.forkPoint(latest);
    if (fork.replaced) {
      // Operations first: until the blocks are updated, the next poll still finds the fork.
      await this.sql.query("UPDATE chain_ops SET state = 'INCLUDED' WHERE chain_id = $1 AND height > $2 AND state = 'FINAL'", [this.chainId, fork.height]);
      await this.sql.query("UPDATE chain_blocks SET canonical = false WHERE chain_id = $1 AND height > $2 AND canonical", [this.chainId, fork.height]);
    }
    const first = Math.max(fork.height + 1, latest.number - MAX_BLOCKS_PER_POLL + 1);
    let parentHash = first === fork.height + 1 ? fork.hash : undefined;
    for (let height = first; height <= latest.number; height += 1) {
      const block = await this.blockAt(height, latest);
      if (parentHash !== undefined && block.parentHash !== parentHash) throw new Error("the chain changed while it was being read");
      await this.sql.query(
        `INSERT INTO chain_blocks (chain_id, height, block_hash, parent_hash, canonical) VALUES ($1, $2, $3, $4, true)
         ON CONFLICT (chain_id, height, block_hash) DO UPDATE SET canonical = true`,
        [this.chainId, height, block.hash, block.parentHash],
      );
      parentHash = block.hash;
    }
    await this.sql.query(
      `UPDATE chain_ops AS op SET state = 'REORGED' FROM chain_blocks AS block
       WHERE op.chain_id = $1 AND op.state = 'INCLUDED' AND block.chain_id = op.chain_id AND block.height = op.height
         AND ((block.block_hash = op.block_hash AND NOT block.canonical) OR (block.block_hash <> op.block_hash AND block.canonical))`,
      [this.chainId],
    );
    const deep = await this.sql.query<{ op_id: string; height: string; block_hash: string; canonical_hash: string | null }>(
      `SELECT op.op_id, op.height::text AS height, op.block_hash, block.block_hash AS canonical_hash
       FROM chain_ops AS op LEFT JOIN chain_blocks AS block ON block.chain_id = op.chain_id AND block.height = op.height AND block.canonical
       WHERE op.chain_id = $1 AND op.state = 'INCLUDED' AND op.height <= $2`,
      [this.chainId, latest.number - this.finalityDepth + 1],
    );
    for (const op of deep) {
      // Only blocks older than the stored ones have to be looked up.
      const hash = op.canonical_hash ?? (await this.rpc.block(Number(op.height)))?.hash;
      if (!hash) continue;
      await this.sql.query(
        "UPDATE chain_ops SET state = $4 WHERE chain_id = $1 AND op_id = $2 AND block_hash = $3 AND state = 'INCLUDED'",
        [this.chainId, op.op_id, op.block_hash, hash === op.block_hash ? "FINAL" : "REORGED"],
      );
    }
  }

  /**
   * The newest stored canonical block that is still on the chain, and whether newer ones were replaced.
   * A head below the stored blocks is not a reorg by itself: another node behind the same URL may lag.
   */
  private async forkPoint(latest: ChainBlock): Promise<{ height: number; hash?: string; replaced: boolean }> {
    let fork: { height: number; hash?: string } = { height: 0 };
    let replaced = false;
    let low = 0;
    let high = latest.number;
    let probe = high;
    // Usually the first probe matches. Otherwise bisect, because the ancestors of a block on the chain are on it too.
    while (low < high) {
      const rows = await this.sql.query<{ stored: string; block_hash: string }>(
        `SELECT height::text AS stored, block_hash FROM chain_blocks
         WHERE chain_id = $1 AND canonical AND height > $2 AND height <= $3 ORDER BY height DESC LIMIT 1`,
        [this.chainId, low, probe],
      );
      const height = Number(rows[0]?.stored);
      const hash = rows[0]?.block_hash;
      if (hash !== undefined && (await this.blockAt(height, latest)).hash !== hash) {
        replaced = true;
        high = height - 1;
      } else {
        if (hash !== undefined) fork = { height, hash };
        low = probe;
      }
      probe = Math.ceil((low + high) / 2);
    }
    return { ...fork, replaced };
  }

  private async blockAt(height: number, latest: ChainBlock): Promise<ChainBlock> {
    const block = height === latest.number ? latest : await this.rpc.block(height);
    if (!block) throw new Error(`no block at ${height}`);
    return block;
  }

  async state(opId: string): Promise<ChainState | undefined> {
    const rows = await this.sql.query<{ state: ChainState }>("SELECT state FROM chain_ops WHERE chain_id = $1 AND op_id = $2", [this.chainId, opId]);
    return rows[0]?.state;
  }

  async blockSnapshot(height: number): Promise<Array<{ block_hash: string; canonical: boolean }>> {
    return this.sql.query("SELECT block_hash, canonical FROM chain_blocks WHERE chain_id = $1 AND height = $2 ORDER BY block_hash", [this.chainId, height]);
  }
}

function asBlock(value: unknown): ChainBlock | null {
  if (!value || typeof value !== "object") return null;
  const block = value as { number?: string; hash?: string; parentHash?: string };
  if (!block.number || !block.hash || !block.parentHash) return null;
  return { number: Number.parseInt(block.number, 16), hash: block.hash, parentHash: block.parentHash };
}

/** JSON-RPC chain follower. The URL comes from the operator's environment. */
export class JsonRpcChain implements ChainRpc {
  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async rpc(method: string, params: unknown[]): Promise<unknown> {
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("HTTP error");
      }
      const body = (await response.json()) as { result?: unknown; error?: unknown };
      if (body.error) throw new Error("RPC error");
      return body.result ?? null;
    } catch {
      // RPC text and parse errors can contain operator URLs or response fragments.
      throw new Error(`RPC failed: ${method}`);
    }
  }

  async latest(): Promise<ChainBlock | null> {
    return asBlock(await this.rpc("eth_getBlockByNumber", ["latest", false]));
  }

  async block(number: number): Promise<ChainBlock | null> {
    return asBlock(await this.rpc("eth_getBlockByNumber", [`0x${number.toString(16)}`, false]));
  }

  async chainId(): Promise<number> {
    const value = await this.rpc("eth_chainId", []);
    if (typeof value !== "string") throw new Error("eth_chainId");
    return Number.parseInt(value, 16);
  }

  async getCode(address: string): Promise<string> {
    const value = await this.rpc("eth_getCode", [address, "latest"]);
    return typeof value === "string" ? value : "0x";
  }

  async call(to: string, data: string): Promise<string> {
    const value = await this.rpc("eth_call", [{ to, data }, "latest"]);
    if (typeof value !== "string") throw new Error("eth_call");
    return value;
  }
}
