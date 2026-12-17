// A tenant's view of the database: every store of a tenant gets a
// Db that looks like any other, but whose collections read and write only the
// tenant's documents. That is the one place where tenants are kept apart in the
// database; the stores themselves stay as they were, and so does a new query or
// a new collection someone adds: it goes through here and is the tenant's too.
//
// What the view does:
// - every document carries the field `tenant`: written in, filtered on, and
//   taken out of every document it gives back (answers look as before);
// - every index begins with `tenant` (a unique key is unique per tenant), apart
//   from TTL indexes, which take a single field and remove documents of every
//   tenant alike;
// - a string `_id` of another tenant than "default" is stored as
//   `<tenant>\u001f<id>`: names that are ids (agents, sources, vaults, …) can be
//   the same in two tenants. It is mapped in filters, in new documents and back
//   in everything read. Natural ids never begin with that character, so they
//   meet no other tenant's. The default tenant's ids stay as they are, so its
//   existing documents need no change but the field `tenant`.
// - GridFS buckets made on the view keep their files and chunks the tenant's.
//
// What it refuses: dropping a collection or the database, renaming, and the
// legacy bulk builders, none of which a tenant's store has any business with.
// It lets through only what it knows: a method of a collection or
// of the database it does not name throws, a cursor's builders that would
// replace its filter or reach other collections throw, filters, documents
// and updates that are not plain objects throw, and no update names the field
// `tenant` (a pipeline update ends by setting it to the tenant again).
//
// A view can be closed (TenantGate): its tenant is being deleted. From then on
// every read finds nothing and every write fails, so a request still under
// way when the tenant goes writes nothing behind its removal.

import { MongoServerError, type AggregateOptions, type AnyBulkWriteOperation, type ChangeStreamOptions, type ClientSession, type Collection, type CountDocumentsOptions, type Db, type Document, type Filter, type FindOptions, type IndexDescription, type IndexSpecification } from "mongodb";
import { DEFAULT_TENANT } from "./tenant.js";

/** Between a tenant and a string id of its document (stored ids only, never shown) */
export const ID_SEPARATOR = "\u001f";

/** The field every document of a tenant carries */
export const TENANT_FIELD = "tenant";

type AnyDoc = Record<string, unknown>;

function isPlainObject(v: unknown): v is AnyDoc {
  return v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Stages that read or write other collections: through a tenant's view they would reach every tenant's documents */
const OUTSIDE_STAGES = new Set(["$lookup", "$unionWith", "$graphLookup", "$out", "$merge", "$documents", "$changeStream", "$collStats", "$indexStats", "$currentOp", "$listSessions"]);

/** Refuses a pipeline with such a stage, also inside $facet */
function reachesOut(pipeline: readonly Document[]): void {
  for (const stage of pipeline) {
    if (!isPlainObject(stage)) continue;
    for (const [name, body] of Object.entries(stage)) {
      if (OUTSIDE_STAGES.has(name)) throw new Error(`Die Stufe ${name} ist in der Sicht eines Mandanten nicht erlaubt`);
      if (name === "$facet" && isPlainObject(body)) for (const sub of Object.values(body)) if (Array.isArray(sub)) reachesOut(sub as Document[]);
    }
  }
}

/** Whether a field of an update is the tenant's field or one inside it */
function namesTenant(field: string): boolean {
  return field === TENANT_FIELD || field.startsWith(`${TENANT_FIELD}.`);
}

function tenantInUpdate(op: string): Error {
  return new Error(`Eine Änderung nennt das Feld ${TENANT_FIELD} (${op}); es gehört der Sicht des Mandanten`);
}

/** What a tenant does to ids, filters, documents and pipelines */
export class TenantScope {
  readonly prefix: string;

  constructor(readonly tenant: string) {
    this.prefix = tenant === DEFAULT_TENANT ? "" : `${tenant}${ID_SEPARATOR}`;
  }

  /** A stored id from one the store names */
  id(value: unknown): unknown {
    return this.prefix && typeof value === "string" ? `${this.prefix}${value}` : value;
  }

  /** The id a store knows from a stored one */
  unid(value: unknown): unknown {
    return this.prefix && typeof value === "string" && value.startsWith(this.prefix) ? value.slice(this.prefix.length) : value;
  }

  /** An `_id` condition with its values mapped: a value, or an object of operators */
  private idCondition(cond: unknown): unknown {
    if (!this.prefix) return cond;
    if (typeof cond === "string") return this.id(cond);
    if (cond instanceof RegExp) return this.regex(cond);
    if (!isPlainObject(cond)) return cond;
    const out: AnyDoc = {};
    for (const [op, v] of Object.entries(cond)) {
      switch (op) {
        case "$eq":
        case "$ne":
        case "$gt":
        case "$gte":
        case "$lt":
        case "$lte":
          out[op] = this.id(v);
          break;
        case "$in":
        case "$nin":
          out[op] = Array.isArray(v) ? v.map((x) => (x instanceof RegExp ? this.regex(x) : this.id(x))) : v;
          break;
        case "$regex":
          out[op] = typeof v === "string" ? this.regexSource(v) : v instanceof RegExp ? this.regex(v) : v;
          break;
        case "$not":
          out[op] = this.idCondition(v);
          break;
        default:
          out[op] = v;
      }
    }
    return out;
  }

  /** A pattern anchored at the start begins after the tenant's prefix; one that is not stays (the tenant field bounds it) */
  private regexSource(source: string): string {
    return source.startsWith("^") ? `^${escapeRegex(this.prefix)}${source.slice(1)}` : source;
  }

  private regex(re: RegExp): RegExp {
    return new RegExp(this.regexSource(re.source), re.flags);
  }

  /** A filter with its `_id` conditions mapped, through $and, $or and $nor */
  private mapIds(filter: AnyDoc): AnyDoc {
    if (!this.prefix) return filter;
    const out: AnyDoc = {};
    for (const [key, value] of Object.entries(filter)) {
      if (key === "_id") out[key] = this.idCondition(value);
      else if ((key === "$and" || key === "$or" || key === "$nor") && Array.isArray(value)) out[key] = value.map((f) => (isPlainObject(f) ? this.mapIds(f) : f));
      else out[key] = value;
    }
    return out;
  }

  /** A filter of the tenant: its ids mapped, and only the tenant's documents; none given is every one of them */
  filter(filter: unknown): AnyDoc {
    if (filter !== undefined && filter !== null && !isPlainObject(filter)) throw new Error("Ein Filter in der Sicht eines Mandanten ist ein einfaches Objekt");
    const given = filter ?? {};
    if (Object.hasOwn(given, TENANT_FIELD)) throw new Error(`Ein Filter nennt das Feld ${TENANT_FIELD} selbst; das tut nur die Sicht des Mandanten`);
    return { ...this.mapIds(given), [TENANT_FIELD]: this.tenant };
  }

  /** A document to write: the tenant's field, its id mapped */
  doc<T>(doc: T): T {
    if (!isPlainObject(doc)) throw new Error("Ein Dokument in der Sicht eines Mandanten ist ein einfaches Objekt");
    const out: AnyDoc = { ...doc, [TENANT_FIELD]: this.tenant };
    if (Object.hasOwn(doc, "_id")) out["_id"] = this.id(doc["_id"]);
    return out as T;
  }

  /** A document read: its id as the store knows it, without the tenant's field */
  read<T>(doc: T): T {
    if (!isPlainObject(doc)) return doc;
    if (!Object.hasOwn(doc, TENANT_FIELD) && !(this.prefix && Object.hasOwn(doc, "_id"))) return doc;
    const { [TENANT_FIELD]: _tenant, ...rest } = doc as AnyDoc;
    if (Object.hasOwn(rest, "_id")) rest["_id"] = this.unid(rest["_id"]);
    return rest as T;
  }

  /**
   * An update: its operators never name the field `tenant` (a $set of it would move the document to another tenant,
   * an $unset take it from every one); only an upsert's `$setOnInsert` may name an id, which is mapped like any other.
   * A pipeline update names `tenant` in none of its stages and ends by setting it again: whatever a stage made of the
   * document (a $replaceWith, a $project), it stays the tenant's.
   */
  update<U>(update: U): U {
    if (Array.isArray(update)) return this.pipelineUpdate(update) as U;
    if (!isPlainObject(update)) throw new Error("Eine Änderung in der Sicht eines Mandanten ist ein Objekt mit Operatoren oder eine Pipeline");
    for (const [op, body] of Object.entries(update)) {
      if (!isPlainObject(body)) continue;
      for (const [field, value] of Object.entries(body)) {
        if (namesTenant(field) || (op === "$rename" && typeof value === "string" && namesTenant(value))) throw tenantInUpdate(op);
      }
    }
    if (!this.prefix) return update;
    const soi = update["$setOnInsert"];
    if (isPlainObject(soi) && Object.hasOwn(soi, "_id")) return { ...update, $setOnInsert: { ...soi, _id: this.id(soi["_id"]) } } as U;
    return update;
  }

  private pipelineUpdate(stages: readonly unknown[]): Document[] {
    for (const stage of stages) {
      if (!isPlainObject(stage)) throw new Error("Eine Stufe einer Änderung in der Sicht eines Mandanten ist ein einfaches Objekt");
      for (const [name, body] of Object.entries(stage)) {
        if ((name === "$set" || name === "$addFields" || name === "$project") && isPlainObject(body) && Object.keys(body).some(namesTenant)) throw tenantInUpdate(name);
        if (name === "$unset" && [body].flat().some((f) => typeof f === "string" && namesTenant(f))) throw tenantInUpdate(name);
      }
    }
    return [...(stages as Document[]), { $set: { [TENANT_FIELD]: this.tenant } }];
  }

  /**
   * A pipeline that begins with the tenant's documents; the `_id` conditions of its leading $match stages are
   * mapped (after another stage `_id` may be a group's key, which is no stored id)
   */
  pipeline(pipeline: readonly Document[]): Document[] {
    reachesOut(pipeline);
    const out: Document[] = [{ $match: { [TENANT_FIELD]: this.tenant } }];
    let leading = true;
    for (const stage of pipeline) {
      if (leading && isPlainObject(stage) && Object.keys(stage).length === 1 && isPlainObject(stage["$match"])) {
        if (Object.hasOwn(stage["$match"], TENANT_FIELD)) throw new Error(`Eine Pipeline nennt das Feld ${TENANT_FIELD} selbst`);
        out.push({ $match: this.mapIds(stage["$match"]) });
        continue;
      }
      leading = false;
      out.push(stage);
    }
    return out;
  }

  /** An index key that begins with the tenant; a TTL index keeps its one field */
  indexKey(key: IndexSpecification, ttl: boolean): IndexSpecification {
    if (ttl) return key;
    if (isPlainObject(key)) {
      if (Object.hasOwn(key, TENANT_FIELD)) return key;
      return { [TENANT_FIELD]: 1, ...(key as Record<string, 1 | -1 | string>) } as IndexSpecification;
    }
    if (typeof key === "string") return key === TENANT_FIELD ? key : ({ [TENANT_FIELD]: 1, [key]: 1 } as IndexSpecification);
    // A Map or an array form: stores here do not use them
    throw new Error("Die Sicht des Mandanten kennt nur Index-Schlüssel als Objekt oder Feldnamen");
  }

  /** One operation of a bulk write */
  bulkOp(op: AnyBulkWriteOperation<AnyDoc>): AnyBulkWriteOperation<AnyDoc> {
    if (!isPlainObject(op)) throw new Error("Unbekannte Operation in bulkWrite");
    const o = op as unknown as AnyDoc;
    if (isPlainObject(o["insertOne"])) return { insertOne: { ...(o["insertOne"] as AnyDoc), document: this.doc((o["insertOne"] as AnyDoc)["document"]) } } as AnyBulkWriteOperation<AnyDoc>;
    for (const kind of ["updateOne", "updateMany"] as const) {
      const u = o[kind];
      if (isPlainObject(u)) return { [kind]: { ...u, filter: this.filter(u["filter"]), update: this.update(u["update"]) } } as unknown as AnyBulkWriteOperation<AnyDoc>;
    }
    if (isPlainObject(o["replaceOne"])) {
      const r = o["replaceOne"] as AnyDoc;
      return { replaceOne: { ...r, filter: this.filter(r["filter"]), replacement: this.doc(r["replacement"]) } } as AnyBulkWriteOperation<AnyDoc>;
    }
    for (const kind of ["deleteOne", "deleteMany"] as const) {
      const d = o[kind];
      if (isPlainObject(d)) return { [kind]: { ...d, filter: this.filter(d["filter"]) } } as unknown as AnyBulkWriteOperation<AnyDoc>;
    }
    throw new Error("Unbekannte Operation in bulkWrite");
  }

  /** A change of the tenant's documents as a store reads it */
  change<T extends Document>(change: T): T {
    const c = change as AnyDoc;
    const out: AnyDoc = { ...c };
    if (isPlainObject(c["fullDocument"])) out["fullDocument"] = this.read(c["fullDocument"]);
    if (isPlainObject(c["documentKey"])) out["documentKey"] = this.read(c["documentKey"]);
    return out as T;
  }
}

/**
 * Whether a view still serves: closed once its tenant is being deleted, so that a request still under way
 * writes nothing behind the removal of its data. `closed` says why; null while it serves.
 */
export interface TenantGate {
  closed: string | null;
}

/** What a closed view answers to a write, and to a read that is not a cursor */
export class TenantClosed extends Error {
  constructor(
    readonly tenant: string,
    reason: string,
  ) {
    super(`Der Mandant ${tenant} nimmt nichts mehr an (${reason})`);
  }
}

/**
 * What a tenant's collection gives out as it is: its names and settings, and its indexes (which name fields, never a
 * document; GridFS looks at them). Every other property it does not wrap is refused: a method throws when called.
 */
const PASSED_PROPERTIES = new Set(["collectionName", "dbName", "namespace", "readConcern", "readPreference", "writeConcern", "hint", "timeoutMS", "bsonOptions"]);
const PASSED_METHODS = new Set(["indexes", "listIndexes", "indexExists", "indexInformation", "options", "isCapped"]);

/** Builders of a cursor that would replace its filter or reach other collections: refused on a tenant's cursor */
const CURSOR_REFUSED = new Set(["filter", "addQueryModifier", "addStage", "lookup", "out", "geoNear"]);

function refused(what: string): () => never {
  return () => {
    throw new Error(`${what} ist in der Sicht eines Mandanten nicht erlaubt`);
  };
}

/**
 * A cursor of a tenant's collection: its filter or pipeline stays the one the view made. Its builders that return
 * the cursor itself return this guard, so a chain never gets hold of the bare cursor; a clone is guarded and read
 * like the cursor it came from.
 */
function guardCursor<C extends object>(cursor: C, again: (bare: C) => C): C {
  const guard: C = new Proxy(cursor, {
    get(target, prop) {
      if (typeof prop === "string" && CURSOR_REFUSED.has(prop)) return refused(`${prop}() an einem Cursor`);
      if (prop === "clone") return () => again((target as unknown as { clone(): C }).clone());
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        const out = (v as (...a: unknown[]) => unknown).apply(target, args);
        return out === target ? guard : out;
      };
    },
  });
  return guard;
}

/**
 * An upsert as the server makes it without tenants: one that meets the document another writer inserted at the same
 * moment (a duplicate id) goes once more and now finds it. The server retries such an upsert by itself only when its
 * filter is the unique key alone, which a tenant's filter never is. Not within a transaction, which that error ends.
 */
async function upsertOnce<R>(options: Document | undefined, write: () => Promise<R>): Promise<R> {
  try {
    return await write();
  } catch (err) {
    const session = options?.["session"] as ClientSession | undefined;
    if (options?.["upsert"] === true && !session?.inTransaction() && err instanceof MongoServerError && err.code === 11000) return write();
    throw err;
  }
}

/** One collection, seen by one tenant; closed with its gate */
export function scopedCollection<T extends Document>(coll: Collection<T>, scope: TenantScope, gate?: TenantGate): Collection<T> {
  const c = coll as unknown as Collection<AnyDoc>;
  const read = <D>(d: D): D => scope.read(d);
  const readRow = (d: Document): Document => {
    if (!isPlainObject(d)) return d;
    const out = Object.hasOwn(d, TENANT_FIELD) ? (({ [TENANT_FIELD]: _t, ...rest }) => rest)(d) : { ...d };
    if (Object.hasOwn(out, "_id")) out["_id"] = scope.unid(out["_id"]);
    return out;
  };
  const findCursor = (bare: ReturnType<typeof c.find>): ReturnType<typeof c.find> => guardCursor(bare.map(read), findCursor);
  const aggregateCursor = (bare: ReturnType<typeof c.aggregate>): ReturnType<typeof c.aggregate> => guardCursor(bare.map(readRow), aggregateCursor);
  /** A cursor of a closed view finds nothing: no document has an id among none */
  const NOTHING = { _id: { $in: [] as unknown[] } };
  const methods: Record<string, (...args: never[]) => unknown> = {
    find: (filter?: Filter<AnyDoc>, options?: FindOptions) => findCursor(c.find(gate?.closed ? { ...NOTHING, [TENANT_FIELD]: scope.tenant } : scope.filter(filter), options)),
    findOne: async (filter?: Filter<AnyDoc>, options?: FindOptions) => read(await c.findOne(scope.filter(filter), options ?? {})),
    findOneAndUpdate: async (filter: Filter<AnyDoc>, update: Document, options?: Document) =>
      read(await upsertOnce(options, () => c.findOneAndUpdate(scope.filter(filter), scope.update(update), options ?? {}))),
    findOneAndReplace: async (filter: Filter<AnyDoc>, replacement: AnyDoc, options?: Document) =>
      read(await upsertOnce(options, () => c.findOneAndReplace(scope.filter(filter), scope.doc(replacement), options ?? {}))),
    findOneAndDelete: async (filter: Filter<AnyDoc>, options?: Document) => read(await c.findOneAndDelete(scope.filter(filter), options ?? {})),
    insertOne: async (doc: AnyDoc, options?: Document) => {
      const stored = scope.doc(doc);
      const res = await c.insertOne(stored, options);
      // The driver gives a document without an id the one it made: so does this
      if (!Object.hasOwn(doc, "_id")) doc["_id"] = res.insertedId;
      return { ...res, insertedId: scope.unid(res.insertedId) };
    },
    insertMany: async (docs: AnyDoc[], options?: Document) => {
      const stored = docs.map((d) => scope.doc(d));
      const res = await c.insertMany(stored, options);
      const ids: Record<number, unknown> = {};
      for (const [i, id] of Object.entries(res.insertedIds)) {
        ids[Number(i)] = scope.unid(id);
        const d = docs[Number(i)];
        if (d && !Object.hasOwn(d, "_id")) d["_id"] = id;
      }
      return { ...res, insertedIds: ids };
    },
    updateOne: async (filter: Filter<AnyDoc>, update: Document, options?: Document) => {
      const res = await upsertOnce(options, () => c.updateOne(scope.filter(filter), scope.update(update), options));
      return { ...res, upsertedId: scope.unid(res.upsertedId) };
    },
    updateMany: async (filter: Filter<AnyDoc>, update: Document, options?: Document) => {
      const res = await upsertOnce(options, () => c.updateMany(scope.filter(filter), scope.update(update), options));
      return { ...res, upsertedId: scope.unid(res.upsertedId) };
    },
    replaceOne: async (filter: Filter<AnyDoc>, replacement: AnyDoc, options?: Document) => {
      const res = await upsertOnce(options, () => c.replaceOne(scope.filter(filter), scope.doc(replacement), options));
      return { ...res, upsertedId: scope.unid(res.upsertedId) };
    },
    deleteOne: (filter?: Filter<AnyDoc>, options?: Document) => c.deleteOne(scope.filter(filter), options),
    deleteMany: (filter?: Filter<AnyDoc>, options?: Document) => c.deleteMany(scope.filter(filter), options),
    countDocuments: (filter?: Filter<AnyDoc>, options?: CountDocumentsOptions) => c.countDocuments(scope.filter(filter), options),
    estimatedDocumentCount: (options?: Document) => c.countDocuments(scope.filter({}), options as CountDocumentsOptions),
    distinct: async (key: string, filter?: Filter<AnyDoc>, options?: Document) => {
      const values = await c.distinct(key, scope.filter(filter), options ?? {});
      return key === "_id" ? values.map((v) => scope.unid(v)) : values;
    },
    aggregate: (pipeline: Document[] = [], options?: AggregateOptions) =>
      aggregateCursor(c.aggregate(gate?.closed ? [{ $match: { ...NOTHING, [TENANT_FIELD]: scope.tenant } }] : scope.pipeline(pipeline), options)),
    bulkWrite: async (ops: AnyBulkWriteOperation<AnyDoc>[], options?: Document) => {
      const res = await c.bulkWrite(ops.map((o) => scope.bulkOp(o)), options);
      return res;
    },
    // An index of every tenant: its name as the view made it (beginning with the tenant), else as given
    dropIndex: async (name: string, options?: Document) => {
      try {
        return await c.dropIndex(`${TENANT_FIELD}_1_${name}`, options);
      } catch (err) {
        if ((err as { code?: number }).code !== 27) throw err;
        return c.dropIndex(name, options);
      }
    },
    createIndex: (key: IndexSpecification, options?: Document) => c.createIndex(scope.indexKey(key, typeof options?.["expireAfterSeconds"] === "number"), options),
    createIndexes: (specs: IndexDescription[], options?: Document) =>
      c.createIndexes(
        specs.map((s) => ({ ...s, key: scope.indexKey(s.key, typeof s.expireAfterSeconds === "number") as IndexDescription["key"] })),
        options,
      ),
    watch: (pipeline: Document[] = [], options?: ChangeStreamOptions) => {
      if (gate?.closed) throw new TenantClosed(scope.tenant, gate.closed);
      const stream = c.watch([{ $match: { [`fullDocument.${TENANT_FIELD}`]: scope.tenant } }, ...pipeline], options);
      return new Proxy(stream, {
        get(target, prop) {
          if (prop === "next" || prop === "tryNext") {
            return async () => {
              const change = await (target[prop] as () => Promise<Document | null>).call(target);
              return change ? scope.change(change) : change;
            };
          }
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    },
  };
  /** A closed view's cursors find nothing; everything else it is asked fails, as a promise (callers await it) */
  const closedOk = new Set(["find", "aggregate", "watch"]);
  return new Proxy(coll, {
    get(target, prop, _receiver) {
      if (typeof prop !== "string") return Reflect.get(target, prop, target) as unknown;
      const own = methods[prop];
      if (own) {
        if (!gate || closedOk.has(prop)) return own;
        return (...args: never[]) => (gate.closed ? Promise.reject(new TenantClosed(scope.tenant, gate.closed)) : own(...args));
      }
      if (PASSED_PROPERTIES.has(prop)) return Reflect.get(target, prop, target) as unknown;
      if (PASSED_METHODS.has(prop)) return (Reflect.get(target, prop, target) as (...a: unknown[]) => unknown).bind(target);
      // So that awaiting a collection (an async function that returns one) finds no `then`
      if (prop === "then") return undefined;
      const v = Reflect.get(target, prop, target) as unknown;
      // Any other method reaches past the view (count, drop, rename, the bulk builders, search indexes): refused; any
      // other property (the driver's state among them) is none of a store's business
      return typeof v === "function" ? refused(prop) : undefined;
    },
  }) as Collection<T>;
}

/**
 * What a tenant's view of a database gives out besides its collections: its name and settings, the client (sessions
 * for transactions) and the command ping. Every other method throws when called.
 */
const PASSED_DB = new Set(["databaseName", "namespace", "options", "readConcern", "readPreference", "writeConcern", "bsonOptions", "secondaryOk", "timeoutMS", "client"]);

/**
 * A tenant's view of a database: its collections are the tenant's alone (scopedCollection), a command is only a
 * ping, and nothing else of the Db reaches through. `gate` closes it (the tenant is being deleted).
 */
export function scopedDb(db: Db, tenant: string, gate?: TenantGate): Db {
  const scope = new TenantScope(tenant);
  const cache = new Map<string, Collection<Document>>();
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "collection") {
        return (name: string, options?: Document) => {
          if (options === undefined) {
            const known = cache.get(name);
            if (known) return known;
          }
          const coll = scopedCollection(target.collection(name, options), scope, gate);
          if (options === undefined) cache.set(name, coll);
          return coll;
        };
      }
      if (prop === "tenantScope") return scope;
      // A command reaches the whole database: a tenant's view sends a ping (is the database there?) and nothing else
      if (prop === "command") {
        return (command: Document, options?: Document) => {
          if (Object.keys(command).length !== 1 || command["ping"] !== 1) throw new Error("In der Sicht eines Mandanten geht nur der Befehl ping");
          return target.command(command, options);
        };
      }
      if (typeof prop !== "string") return Reflect.get(target, prop, target) as unknown;
      if (PASSED_DB.has(prop)) return Reflect.get(target, prop, target) as unknown;
      if (prop === "then") return undefined;
      const v = Reflect.get(target, prop, target) as unknown;
      // Dropping, renaming, making collections, listing them, change streams and aggregations over the database, the
      // admin and any other command: none of them stays within the tenant
      return typeof v === "function" ? refused(prop) : undefined;
    },
  });
}

/** The tenant a view belongs to; null for a database seen whole */
export function tenantOfDb(db: Db): string | null {
  const scope = (db as unknown as { tenantScope?: TenantScope }).tenantScope;
  return scope instanceof TenantScope ? scope.tenant : null;
}
