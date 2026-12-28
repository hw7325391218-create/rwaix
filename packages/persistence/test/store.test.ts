import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ManualClock, digestPrefixed, keyFromSeed, signRequest } from "@rwaix/protocol";
import { ReferenceService } from "@rwaix/sdk";
import { journalLength, loadDocument, openPglite, openPostgres, saveDocument, trimJournal } from "../src/index.js";

test("a failed journal entry rolls back both document inserts and updates", async (t) => {
  const sql = await openPglite();
  t.after(() => sql.close());
  await sql.exec("ALTER TABLE journal ADD CONSTRAINT test_action CHECK (action <> 'reject')");
  const now = "2026-10-11T00:00:00Z";
  await saveDocument(sql, "service", "existing", { version: 1 }, now, "create");
  await saveDocument(sql, "service", "existing", { version: 2 }, now, "update");

  for (const id of ["existing", "new"]) {
    await assert.rejects(saveDocument(sql, "service", id, { version: 3 }, now, "reject"), { code: "23514" });
  }
  assert.deepEqual(await loadDocument(sql, "service", "existing"), { version: 2 });
  assert.equal(await loadDocument(sql, "service", "new"), undefined);
  assert.deepEqual(await sql.query("SELECT recorded_at, action, doc_id, body FROM journal ORDER BY seq"), [
    { recorded_at: now, action: "create", doc_id: "existing", body: { version: 1 } },
    { recorded_at: now, action: "update", doc_id: "existing", body: { version: 2 } },
  ]);
});

test("trimming the journal keeps the newest entries and every document", async (t) => {
  const sql = await openPglite();
  t.after(() => sql.close());
  assert.equal(await trimJournal(sql, 3), 0);
  for (let i = 1; i <= 5; i++) await saveDocument(sql, "service", `d${i}`, { i }, "2026-10-11T00:00:00Z", "create");
  assert.equal(await trimJournal(sql, 5), 5);
  assert.equal(await trimJournal(sql, 3), 3);
  assert.deepEqual((await sql.query("SELECT doc_id FROM journal ORDER BY seq")).map((row) => row.doc_id), ["d3", "d4", "d5"]);
  assert.deepEqual(await loadDocument(sql, "service", "d1"), { i: 1 });
});

test("a lost idle Postgres connection does not end the process", async (t) => {
  // The smallest server the driver accepts: it completes the login and answers every simple query.
  const message = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5);
    head.write(type);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const ready = message("Z", Buffer.from("I"));
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.once("data", () => {
      socket.write(Buffer.concat([message("R", Buffer.alloc(4)), ready]));
      socket.on("data", (data) => {
        if (data[0] === "Q".charCodeAt(0)) socket.write(Buffer.concat([message("C", Buffer.from("OK\0")), ready]));
      });
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const sql = await openPostgres(`postgres://test@127.0.0.1:${(server.address() as AddressInfo).port}/test`);
  assert.equal(sockets.length, 1);
  const logged = new Promise((resolve) => t.mock.method(console, "error", resolve));
  sockets[0].destroy();
  assert.equal(await logged, "Database connection lost");
  await sql.exec("SELECT 1");
  assert.equal(sockets.length, 2);
  await sql.close();
});

test("postgres snapshot survives a new process directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rwaix-pg-"));
  const clock = new ManualClock("2026-10-11T00:00:00Z");
  const verifier = keyFromSeed("persist-verifier");
  const owner = keyFromSeed("persist-owner");
  const first = new ReferenceService({ clock, verifier });
  const created = first.registerObject(signRequest(owner, "registerObject", {
    schemaId: "rwaix.request.registerObject.v1",
    protocolVersion: "rwaix-0.1.0",
    idempotencyKey: "persist-1",
    objectId: "obj-persist",
    objectType: "SUBJECT",
    controller: owner.publicRef,
    lifecyclePolicy: "NON_TRANSFERABLE",
    metadataDigest: digestPrefixed({ persist: true }),
  }, { nonce: "persist-nonce-01", deadline: "2027-01-01T00:00:00Z" }));
  assert.equal(created.ok, true);
  const published = first.publishVersion(signRequest(owner, "publishVersion", {
    schemaId: "rwaix.request.publishVersion.v1",
    protocolVersion: "rwaix-0.1.0",
    idempotencyKey: "persist-v1",
    objectId: "obj-persist",
    bindingVersion: "1",
    contentDigest: digestPrefixed({ persist: true }),
    metadataDigest: digestPrefixed({ persist: true }),
  }, { nonce: "persist-nonce-v1", deadline: "2027-01-01T00:00:00Z" }));
  assert.equal(published.ok, true);
  const sql = await openPglite(dir);
  await saveDocument(sql, "service", "kernel", first.toJSON(), clock.now(), "snapshot");
  assert.equal(await journalLength(sql), 1);
  await sql.close();
  const again = await openPglite(dir);
  const body = await loadDocument<ReturnType<ReferenceService["toJSON"]>>(again, "service", "kernel");
  const second = new ReferenceService({ clock, verifier });
  second.loadJSON(body as Parameters<ReferenceService["loadJSON"]>[0]);
  const resolved = second.resolveBinding(signRequest(owner, "resolveBinding", {
    schemaId: "rwaix.request.resolveBinding.v1",
    protocolVersion: "rwaix-0.1.0",
    idempotencyKey: "persist-2",
    objectId: "obj-persist",
    bindingVersion: "1",
  }, { nonce: "persist-nonce-02", deadline: "2027-01-01T00:00:00Z" }));
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.value.objectId, "obj-persist");
  await again.close();
  await rm(dir, { recursive: true, force: true });
});

test("the backup script keeps the database password out of the process list", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "rwaix-backup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Stands in for pg_dump: it writes what it was given into the dump.
  await writeFile(join(directory, "pg_dump"), `#!/bin/sh
for argument; do case "$argument" in --file=*) file="\${argument#--file=}";; esac; done
printf '%s\\n' "$@" "password=$PGPASSWORD" > "$file"
`, { mode: 0o755 });
  const dump = async (url: string) => {
    const { PGPASSWORD: _, ...inherited } = process.env;
    const env = { ...inherited, PATH: `${directory}:${process.env.PATH}`, DATABASE_URL: url };
    const run = spawnSync("bash", ["deploy/backup.sh", join(directory, "out")], { encoding: "utf8", env });
    assert.equal(run.status, 0, run.stderr);
    return (await readFile(run.stdout.trim(), "utf8")).split("\n");
  };
  const secret = await dump("postgres://user:p%40ss%25w%5Cn-1@127.0.0.1:5432/rwaix?sslmode=disable");
  assert.equal(secret[0], "--dbname=postgres://user@127.0.0.1:5432/rwaix?sslmode=disable");
  assert.equal(secret[3], "password=p@ss%w\\n-1");
  const none = await dump("postgresql://user@127.0.0.1/rwaix");
  assert.equal(none[0], "--dbname=postgresql://user@127.0.0.1/rwaix");
  assert.equal(none[3], "password=");
});
