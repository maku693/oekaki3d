import { Field } from "../core/field.ts";
import { inverseOf, type Op } from "../core/op.ts";
import { Replica } from "../core/replica.ts";
import { randomOp } from "./gen.ts";
import { mulberry32, randInt, type Rng } from "./rng.ts";

/** A relayed op with the server-assigned sequence number. */
export interface Entry {
  readonly seq: number;
  readonly op: Op;
}

export interface Snapshot {
  /** Contains exactly the ops with seq <= this. */
  readonly seq: number;
  readonly bytes: Uint8Array;
}

/** Discrete-event scheduler; ties broken by insertion order. */
export class Scheduler {
  now = 0;
  private queue: Array<{ time: number; order: number; run: () => void }> = [];
  private counter = 0;

  after(delay: number, run: () => void): void {
    this.queue.push({ time: this.now + delay, order: this.counter++, run });
  }

  runAll(): void {
    while (this.queue.length > 0) {
      let best = 0;
      for (let i = 1; i < this.queue.length; i++) {
        const a = this.queue[i], b = this.queue[best];
        if (a.time < b.time || (a.time === b.time && a.order < b.order)) best = i;
      }
      const [ev] = this.queue.splice(best, 1);
      this.now = ev.time;
      ev.run();
    }
  }
}

export interface NetworkOptions {
  clients: number;
  actionsPerClient: number;
  /** Fraction of a client's actions that undo one of its own earlier strokes. */
  undoRate: number;
  /** Max one-way latency; each message gets an independent delay, so links reorder. */
  maxLatency: number;
  /** Probability that a message is delivered twice (retries, reconnects). */
  duplicateRate: number;
  /** Time at which one extra client joins from a snapshot, then starts editing. */
  lateJoinAt: number;
}

export const DEFAULT_NETWORK: NetworkOptions = {
  clients: 4,
  actionsPerClient: 30,
  undoRate: 0.15,
  maxLatency: 300,
  duplicateRate: 0.1,
  lateJoinAt: 500,
};

const ACTION_WINDOW = 1000;

class Relay {
  readonly log: Entry[] = [];
  /** Server-side copy, applied in seq order, used only to cut snapshots. */
  readonly replica = new Replica();
  readonly clients: Client[] = [];
  private readonly seen = new Set<string>();
  private readonly net: Net;

  constructor(net: Net) {
    this.net = net;
  }

  receive(op: Op): void {
    if (this.seen.has(op.id)) return; // resubmission of an already-sequenced op
    this.seen.add(op.id);
    const entry: Entry = { seq: this.log.length + 1, op };
    this.log.push(entry);
    this.replica.apply(op);
    for (const c of this.clients) this.net.send(() => c.receive(entry));
  }

  snapshot(): Snapshot {
    return { seq: this.log.length, bytes: this.replica.field.serialize() };
  }
}

class Client {
  readonly replica: Replica;
  private readonly own: Op[] = [];
  private readonly undone = new Set<string>();
  private counter = 0;
  readonly name: string;
  private readonly net: Net;
  private readonly relay: Relay;

  constructor(name: string, net: Net, relay: Relay, field: Field = new Field()) {
    this.name = name;
    this.net = net;
    this.relay = relay;
    this.replica = new Replica(field);
  }

  act(rng: Rng, undoRate: number): void {
    const candidates = this.own.filter((o) => !this.undone.has(o.id) && !o.id.includes("~undo"));
    let op: Op;
    if (candidates.length > 0 && rng() < undoRate) {
      const target = candidates[randInt(rng, 0, candidates.length - 1)];
      this.undone.add(target.id);
      op = inverseOf(target, `${target.id}~undo`);
    } else {
      op = randomOp(rng, `${this.name}:${this.counter++}`, this.name);
    }
    this.own.push(op);
    this.replica.apply(op); // optimistic local apply; never rolled back
    this.net.send(() => this.relay.receive(op));
  }

  receive(entry: Entry): void {
    this.replica.apply(entry.op); // own echoes and duplicates are skipped by id
  }
}

export class Net {
  private readonly sched: Scheduler;
  private readonly rng: Rng;
  private readonly opts: Pick<NetworkOptions, "maxLatency" | "duplicateRate">;
  /** Per link, the latest scheduled delivery time (for FIFO links). */
  private readonly lastOnLink = new Map<string, number>();

  constructor(sched: Scheduler, rng: Rng, opts: Pick<NetworkOptions, "maxLatency" | "duplicateRate">) {
    this.sched = sched;
    this.rng = rng;
    this.opts = opts;
  }

  /**
   * Delivers after an independent random delay. With `fifoLink`, the first
   * copy is never delivered before earlier messages on the same link (like
   * one TCP connection); a duplicate (a resend after reconnecting) still
   * arrives at any time.
   */
  send(deliver: () => void, fifoLink?: string): void {
    let delay = randInt(this.rng, 1, this.opts.maxLatency);
    if (fifoLink !== undefined) {
      const at = Math.max(this.sched.now + delay, this.lastOnLink.get(fifoLink) ?? 0);
      this.lastOnLink.set(fifoLink, at);
      delay = at - this.sched.now;
    }
    this.sched.after(delay, deliver);
    if (this.rng() < this.opts.duplicateRate) {
      this.sched.after(randInt(this.rng, 1, this.opts.maxLatency * 2), deliver);
    }
  }
}

export interface NetworkResult {
  /** Final hash per participant, including the relay's own copy. */
  hashes: Array<{ name: string; hash: string }>;
  converged: boolean;
  relayedOps: number;
  undos: number;
  lateJoinSnapshotSeq: number;
}

/**
 * Clients edit concurrently through a relay with random, independent
 * latencies (so delivery order differs per client) and duplicate deliveries.
 * Halfway through, a new client joins from a snapshot and starts editing.
 */
export function runNetwork(seed: number, opts: NetworkOptions = DEFAULT_NETWORK): NetworkResult {
  const rng = mulberry32(seed);
  const sched = new Scheduler();
  const net = new Net(sched, rng, opts);
  const relay = new Relay(net);
  const all: Client[] = [];

  const startActions = (c: Client, from: number): void => {
    for (let i = 0; i < opts.actionsPerClient; i++) {
      sched.after(randInt(rng, from, ACTION_WINDOW), () => c.act(rng, opts.undoRate));
    }
  };

  for (let i = 0; i < opts.clients; i++) {
    const c = new Client(`c${i}`, net, relay);
    relay.clients.push(c);
    all.push(c);
    startActions(c, 0);
  }

  let lateJoinSnapshotSeq = -1;
  sched.after(opts.lateJoinAt, () => {
    // The relay hands over a snapshot and subscribes the joiner atomically,
    // so every op with seq > snapshot.seq reaches it via broadcast.
    const snap = relay.snapshot();
    lateJoinSnapshotSeq = snap.seq;
    const c = new Client("late", net, relay, Field.deserialize(snap.bytes));
    relay.clients.push(c);
    all.push(c);
    startActions(c, 0);
  });

  sched.runAll();

  const hashes = [
    ...all.map((c) => ({ name: c.name, hash: c.replica.hash() })),
    { name: "relay", hash: relay.replica.hash() },
  ];
  return {
    hashes,
    converged: hashes.every((h) => h.hash === hashes[0].hash),
    relayedOps: relay.log.length,
    undos: relay.log.filter((e) => e.op.id.endsWith("~undo")).length,
    lateJoinSnapshotSeq,
  };
}
