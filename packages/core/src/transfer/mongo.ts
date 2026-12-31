// Copying, dumping and importing MongoDB databases with the driver.
//
// A dump is Pichy DB's own format: a gzipped stream of BSON documents, a
// header first, then per collection a record with its indexes and settings followed by
// one record per document. slimdb wrote the same format, so its dumps import too.

import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import type { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { BSON, type Collection, type Db, type Document, MongoBulkWriteError } from 'mongodb'
import { docEntries, isDoc, mongoClient, typedRead, urlDatabase, withId } from '../drivers/mongo.ts'
import { sameServer } from '../localtarget.ts'
import { errorMessage } from '../types.ts'
import type { CopyOptions, CopyReport, Log } from './types.ts'

const dumpMagic = 'altivola-db-mongo-dump'
const oldDumpMagic = 'slimdb-mongo-dump'
const batchSize = 1000

const deserialize = (b: Uint8Array) => ordered(b, 0, BSON.deserialize(b, typedRead)) as Document

const integer = /^\d+$/

/**
 * Turns a document with integer keys into a Map with the keys as they are stored: JavaScript moves "2" and "10" to the
 * front of an object. value is what the bytes at that place were read as.
 */
function ordered(b: Uint8Array, at: number, value: unknown): unknown {
  if (!hasIntegerKeys(value)) return value
  const entries = [...BSON.onDemand.parseToElements(b, at)].map(([type, nameAt, nameSize, offset]) => {
    const key = Buffer.from(b.buffer, b.byteOffset + nameAt, nameSize).toString()
    const v = (value as Document)[key]
    return [key, type === 3 || type === 4 ? ordered(b, offset, v) : v] as const
  })
  if (Array.isArray(value)) return entries.map(([, v]) => v)
  return entries.some(([k]) => integer.test(k)) ? new Map(entries) : Object.fromEntries(entries)
}

/** Whether value or something in it has them. They come first in an object, so its first key tells. */
function hasIntegerKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasIntegerKeys)
  if (!isDoc(value)) return false
  const doc = value as Document
  for (const key in doc) {
    if (integer.test(key)) return true
    break
  }
  return Object.values(doc).some(hasIntegerKeys)
}

/**
 * Whether both clients reach the same database, under whatever host name or user: a document written into a
 * collection of its own through the target shows up on the source. Nothing is written through the source.
 */
async function sameDatabase(srcDB: Db, dstDB: Db, src: string, dst: string): Promise<boolean> {
  if (srcDB.databaseName !== dstDB.databaseName) return false
  const name = `pichy_db_copy_check_${randomBytes(6).toString('hex')}`
  const marker = dstDB.collection(name)
  try {
    await marker.insertOne({})
    return (await srcDB.collection(name).findOne({}, { readPreference: 'primaryPreferred' })) !== null
  } catch {
    // This user may not create collections: all that is left is to compare the addresses.
    return sameServer({ kind: 'mongo', url: src }, { kind: 'mongo', url: dst })
  } finally {
    await marker.drop().catch(() => {})
  }
}

export async function copyMongo(
  src: string,
  dst: string,
  opt: CopyOptions,
  log: Log,
  signal?: AbortSignal,
): Promise<CopyReport> {
  const report: CopyReport = { warnings: [] }
  const srcName = urlDatabase(src)
  if (!srcName) throw new Error('put the source database in its URL, e.g. mongodb://host:27017/shop')
  const dstName = urlDatabase(dst) || srcName
  const srcClient = mongoClient(src)
  const dstClient = mongoClient(dst)
  try {
    const srcDB = srcClient.db(srcName)
    const dstDB = dstClient.db(dstName)
    let specs: Document[]
    try {
      specs = await srcDB.listCollections({}, { nameOnly: false, ...typedRead }).toArray()
    } catch (e) {
      throw new Error(`list source collections: ${errorMessage(e)}`)
    }
    if (await sameDatabase(srcDB, dstDB, src, dst)) {
      throw new Error('source and target are the same database, nothing was changed')
    }
    log(`copying ${specs.length} collections from ${srcName} into ${dstName}`)
    for (const spec of specs) {
      const name = String(spec.name)
      if (name.startsWith('system.')) continue
      if (spec.type === 'view') {
        warn(report, log, `skipped view ${name}: views are not copied`)
        continue
      }
      signal?.throwIfAborted()
      try {
        await copyCollection(srcDB, dstDB, name, spec.options, opt, report, log, signal)
      } catch (e) {
        if (signal?.aborted) throw e
        throw new Error(`${name}: ${errorMessage(e)}`)
      }
    }
    return report
  } finally {
    await Promise.allSettled([srcClient.close(), dstClient.close()])
  }
}

async function copyCollection(
  srcDB: Db,
  dstDB: Db,
  name: string,
  options: unknown,
  opt: CopyOptions,
  report: CopyReport,
  log: Log,
  signal?: AbortSignal,
) {
  const src = srcDB.collection(name)
  const dst = await prepare(dstDB, name, options, opt, report, log)
  const batch = new Batch(dst, name, report, log)
  if (opt.mode !== 'schema') {
    const cur = src.find({}, { raw: true, ...(signal ? { signal } : {}) })
    try {
      for await (const doc of cur) {
        await batch.add(deserialize(doc as unknown as Uint8Array), signal)
      }
    } finally {
      await cur.close()
    }
    await batch.flush()
  }
  let indexes = 0
  if (opt.mode !== 'data') {
    indexes = await createIndexes(dstDB, name, await listIndexes(src), report, log)
  }
  log(`${name}: ${batch.count} documents, ${indexes} indexes`)
}

/** The indexes of a collection, with the fields of each key in their order. */
async function listIndexes(coll: Collection): Promise<Document[]> {
  const raw = await coll.listIndexes({ raw: true }).toArray()
  return raw.map((b) => deserialize(b as unknown as Uint8Array))
}

/** Replaces the target collection in all and schema mode, and empties it in data mode. */
async function prepare(
  db: Db,
  name: string,
  options: unknown,
  opt: CopyOptions,
  report: CopyReport,
  log: Log,
): Promise<Collection> {
  const coll = db.collection(name)
  if (opt.mode !== 'data') {
    await coll.drop()
    const settings = isDoc(options) ? docEntries(options) : []
    try {
      // The command takes the settings as listCollections gives them: validator, collation, capped and so on.
      await db.command(Object.fromEntries([['create', name], ...settings]))
    } catch (e) {
      if (!settings.length) throw e
      const names = settings.map(([k]) => k).join(', ')
      warn(report, log, `${name}: created without its settings (${names}): ${errorMessage(e)}`)
      await db.createCollection(name)
    }
  } else {
    await coll.deleteMany({})
  }
  return coll
}

function warn(report: CopyReport, log: Log, line: string) {
  report.warnings.push(line)
  log(line)
}

/** Inserts documents in unordered batches; documents the target refuses become warnings. */
class Batch {
  private docs: Document[] = []
  count = 0

  constructor(
    readonly coll: Collection,
    private name: string,
    private report: CopyReport,
    private log: Log,
  ) {}

  async add(doc: Document, signal?: AbortSignal) {
    this.docs.push(withId(doc))
    if (this.docs.length >= batchSize) {
      await this.flush()
      signal?.throwIfAborted()
    }
  }

  async flush() {
    if (!this.docs.length) return
    const n = this.docs.length
    const errorsOf = (e: unknown) => {
      if (!(e instanceof MongoBulkWriteError)) throw e
      return Array.isArray(e.writeErrors) ? e.writeErrors : [e.writeErrors]
    }
    try {
      await this.coll.insertMany(this.docs, { ordered: false })
    } catch (e) {
      // E.g. a document the target's own unique index refuses.
      let errors = errorsOf(e)
      // Documents older than the collection's validator are fine in the source, so they go in here too.
      const invalid = errors.filter((x) => x.code === 121)
      if (invalid.length) {
        const docs = invalid.flatMap((x) => this.docs[x.index] ?? [])
        const others = errors.filter((x) => x.code !== 121)
        errors = await this.coll.insertMany(docs, { ordered: false, bypassDocumentValidation: true }).then(
          () => others,
          () => errors,
        )
        if (!errors.length) {
          this.count += n
          this.docs = []
          return
        }
      }
      const first = errors[0]?.errmsg ?? errorMessage(e)
      warn(this.report, this.log, `${this.name}: ${errors.length} documents skipped (${first})`)
    }
    this.count += n
    this.docs = []
  }
}

async function createIndexes(db: Db, name: string, specs: Document[], report: CopyReport, log: Log) {
  let made = 0
  for (const spec of specs) {
    const index = indexSpec(spec)
    if (!index) continue
    try {
      await db.command({ createIndexes: name, indexes: [index] })
      made++
    } catch (e) {
      warn(report, log, `${name}: index not created: ${errorMessage(e)}`)
    }
  }
  return made
}

/** What listIndexes adds that belongs to the server it came from. */
const serverOnly = ['v', 'ns', 'background', 'textIndexVersion']

/** Turns a listIndexes entry back into a create request, options as written. The _id index exists already. */
export function indexSpec(spec: Document): Document | undefined {
  if (spec.name === '_id_' || spec.clustered) return undefined
  return Object.fromEntries(docEntries(spec).filter(([k]) => !serverOnly.includes(k)))
}

// ---------- dump and import ----------

/** Wraps a raw BSON document as a {doc: ...} record without decoding it. */
function docRecord(raw: Uint8Array): Buffer {
  const size = 4 + 1 + 4 + raw.length + 1 // size, type byte, "doc\0", the document, the closing 0
  const b = Buffer.alloc(size)
  b.writeInt32LE(size, 0)
  b[4] = 0x03
  b.write('doc\0', 5, 'latin1')
  b.set(raw, 9)
  return b
}

export async function dumpMongo(
  url: string,
  opt: CopyOptions,
  out: Writable,
  log: Log,
  signal?: AbortSignal,
): Promise<void> {
  const name = urlDatabase(url)
  if (!name) throw new Error('put the database in the connection URL, e.g. mongodb://host:27017/shop')
  const client = mongoClient(url)
  const gz = createGzip()
  // The caller owns out and ends it; this only waits until everything is written into it.
  const piped = pipeline(gz, out, { end: false })
  piped.catch(() => {}) // checked below; this only stops an unhandled rejection
  const write = async (b: Uint8Array) => {
    // Once out has failed, for example on a full disk, there is no drain to wait for.
    if (!gz.write(b)) await Promise.race([once(gz, 'drain', signal ? { signal } : {}), piped])
  }
  try {
    const db = client.db(name)
    const specs = await db.listCollections({}, { nameOnly: false, ...typedRead }).toArray()
    await write(BSON.serialize({ magic: dumpMagic, version: new BSON.Int32(1), database: name, mode: opt.mode }))
    for (const spec of specs) {
      const collName = String(spec.name)
      if (collName.startsWith('system.') || spec.type === 'view') {
        if (spec.type === 'view') log(`skipped view ${collName}: views are not dumped`)
        continue
      }
      signal?.throwIfAborted()
      const coll = db.collection(collName)
      const rec: Document = { collection: collName }
      let indexes: Document[] = []
      if (opt.mode !== 'data') {
        indexes = await listIndexes(coll)
        if (indexes.length) rec.indexes = indexes
        if (isDoc(spec.options) && docEntries(spec.options).length) rec.options = spec.options
      }
      await write(BSON.serialize(rec))
      let n = 0
      if (opt.mode !== 'schema') {
        // raw keeps every document byte for byte, key order and types included.
        const cur = coll.find({}, { raw: true, batchSize, ...(signal ? { signal } : {}) })
        try {
          for await (const raw of cur) {
            await write(docRecord(raw as unknown as Uint8Array))
            if (++n % batchSize === 0) signal?.throwIfAborted()
          }
        } finally {
          await cur.close()
        }
      }
      log(`${collName}: ${n} documents, ${indexes.length} indexes`)
    }
    gz.end()
    await piped
  } catch (e) {
    gz.destroy()
    throw e
  } finally {
    await client.close().catch(() => {})
  }
}

/** Splits a stream of concatenated BSON documents into single documents. */
async function* bsonDocuments(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let buf: Buffer = Buffer.alloc(0)
  for await (const chunk of chunks) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    let off = 0
    while (buf.length - off >= 4) {
      const n = buf.readUInt32LE(off)
      if (n < 5 || n > 64 << 20) throw new Error('the dump file is damaged')
      if (buf.length - off < n) break
      yield buf.subarray(off, off + n)
      off += n
    }
    buf = buf.subarray(off)
  }
  if (buf.length) throw new Error('unexpected EOF')
}

export async function restoreMongo(
  url: string,
  opt: CopyOptions,
  path: string,
  log: Log,
  signal?: AbortSignal,
): Promise<CopyReport> {
  const report: CopyReport = { warnings: [] }
  const notDump = 'not a Pichy DB MongoDB dump (expected a .mongo.gz file made by Pichy DB or slimdb)'

  const head = Buffer.alloc(2)
  const fh = await open(path)
  try {
    const { bytesRead } = await fh.read(head, 0, 2, 0)
    if (bytesRead < 2 || head[0] !== 0x1f || head[1] !== 0x8b) throw new Error(notDump)
  } finally {
    await fh.close()
  }

  const file = createReadStream(path, { highWaterMark: 1 << 20 })
  const gunzip = createGunzip()
  file.on('error', (e) => gunzip.destroy(e))
  const docs = bsonDocuments(file.pipe(gunzip))
  const next = async () => {
    try {
      const r = await docs.next()
      return r.done ? undefined : r.value
    } catch (e) {
      throw new Error(`read the dump: ${errorMessage(e)}`)
    }
  }

  let client: ReturnType<typeof mongoClient> | undefined
  try {
    let header: Document
    try {
      const raw = await next()
      if (!raw) throw new Error(notDump)
      header = deserialize(raw)
    } catch {
      throw new Error(notDump)
    }
    if (header.magic !== dumpMagic && header.magic !== oldDumpMagic) throw new Error(notDump)
    const headDB = String(header.database ?? '')
    const name = urlDatabase(url) || headDB
    client = mongoClient(url)
    const db = client.db(name)
    const dumped = String(header.mode ?? '')
    log(`importing a dump of ${headDB} (${dumped}) into ${name}`)
    if (opt.mode === 'data' && dumped === 'schema') throw new Error('this dump holds no documents, nothing was changed')
    if (opt.mode === 'schema' && dumped === 'data')
      throw new Error('this dump holds only documents, nothing was changed')
    if (opt.mode === 'all' && dumped === 'data') {
      // Dropping the collections would lose indexes and settings that the dump cannot bring back.
      log('the dump holds only documents: the indexes and settings of the target stay')
      opt = { ...opt, mode: 'data' }
    }

    let current: { name: string; batch: Batch; indexes: Document[] } | undefined
    const finish = async () => {
      if (!current) return
      await current.batch.flush()
      let made = 0
      if (opt.mode !== 'data') {
        made = await createIndexes(db, current.name, current.indexes, report, log)
      }
      log(`${current.name}: ${current.batch.count} documents, ${made} indexes`)
    }

    for (;;) {
      const raw = await next()
      if (!raw) break
      signal?.throwIfAborted()
      let rec: Document
      try {
        rec = deserialize(raw)
      } catch {
        throw new Error('the dump file is damaged')
      }
      if (isDoc(rec.doc)) {
        if (!current || opt.mode === 'schema') continue
        await current.batch.add(rec.doc as Document, signal)
        continue
      }
      if (typeof rec.collection !== 'string' || !rec.collection) throw new Error('the dump file is damaged')
      await finish()
      const coll = await prepare(db, rec.collection, rec.options, opt, report, log)
      const indexes = Array.isArray(rec.indexes) ? (rec.indexes as Document[]) : []
      current = { name: rec.collection, batch: new Batch(coll, rec.collection, report, log), indexes }
    }
    await finish()
    return report
  } finally {
    file.destroy()
    await client?.close().catch(() => {})
  }
}
