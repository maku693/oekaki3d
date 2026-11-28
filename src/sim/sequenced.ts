// Sync mode B under the same kind of network as the M0 relay test: random
// independent latencies, duplicate deliveries, undo and a late joiner. The
// relay's order is the truth; clients apply their own strokes at once and
// roll back when someone else's action is sequenced in between.

import { SUB } from "../core/constants.ts";
import { Field } from "../core/field.ts";
import { parseOp } from "../core/op.ts";
import { parseAction, SequencedReplica, SpeculativeClient, type Action, type ClientOptions, type ClientStats, type Entry } from "../core/sequenced.ts";
import { fieldOptionsFor } from "../sculpt/display.ts";
import { DEFAULT_MIX, randomStroke, type ToolMix } from "./gen.ts";
import { Net, Scheduler } from "./network.ts";
import { mulberry32, randInt, type Rng } from "./rng.ts";

export interface SequencedOptions {
  clients: number;
  actionsPerClient: number;
  /** Fraction of a client's actions that undo some of its own strokes. */
  undoRate: number;
  maxLatency: number;
  duplicateRate: number;
  lateJoinAt: number;
  /** Client-to-relay links keep order (one TCP connection each). False lets the relay see a client's actions reordered. */
  fifo: boolean;
  mix: ToolMix;
  /** Negative controls: weakened client behaviour. */
  client?: Pick<ClientOptions, "rollback" | "smoothMargin">;
}

export const DEFAULT_SEQUENCED: SequencedOptions = {
  clients: 4,
  actionsPerClient: 30,
  undoRate: 0.15,
  maxLatency: 300,
  duplicateRate: 0.1,
  lateJoinAt: 500,
  fifo: true,
  mix: DEFAULT_MIX,
};

const ACTION_WINDOW = 1000;
const fieldB = (): Field => new Field(fieldOptionsFor("B"));

class Relay {
  readonly log: Entry[] = [];
  readonly replica = new SequencedReplica(fieldB());
  readonly clients: Client[] = [];
  private readonly seen = new Set<string>();
  private readonly net: Net;

  constructor(net: Net) {
    this.net = net;
  }

  receive(raw: Action): void {
    const action = parseAction(raw); // the relay never trusts a client's object
    if (this.seen.has(action.id)) return;
    this.seen.add(action.id);
    const entry: Entry = { seq: this.log.length + 1, action };
    this.log.push(entry);
    this.replica.apply(entry);
    for (const c of this.clients) this.net.send(() => c.receive(entry));
  }

  snapshot(): { seq: number; bytes: Uint8Array } {
    return { seq: this.replica.seq, bytes: this.replica.field.serialize() };
  }
}

class Client {
  readonly name: string;
  readonly core: SpeculativeClient;
  private readonly strokes: string[] = [];
  private counter = 0;
  private readonly mix: ToolMix;

  constructor(name: string, net: Net, relay: Relay, opts: SequencedOptions, field: Field, seq: number) {
    this.name = name;
    this.mix = opts.mix;
    this.core = new SpeculativeClient({
      ...opts.client,
      author: name,
      field,
      seq,
      send: (a) => net.send(() => relay.receive(a), opts.fifo ? name : undefined),
    });
  }

  act(rng: Rng, undoRate: number): void {
    const candidates = this.strokes.filter((id) => this.core.canUndo(id));
    if (candidates.length > 0 && rng() < undoRate) {
      // Like the app, an undo can take back a stroke sent as several ops.
      const i = randInt(rng, 0, candidates.length - 1);
      const n = Math.min(candidates.length - i, randInt(rng, 1, 3));
      this.core.undo(candidates.slice(i, i + n));
      return;
    }
    const op = randomStroke(rng, `${this.name}:${this.counter++}`, this.name, this.mix);
    this.strokes.push(op.id);
    this.core.submit(op);
  }

  receive(entry: Entry): void {
    this.core.deliver(entry);
    this.core.sync();
  }
}

export interface SequencedResult {
  hashes: Array<{ name: string; hash: string }>;
  converged: boolean;
  relayedOps: number;
  undos: number;
  smooths: number;
  lateJoinSnapshotSeq: number;
  /** Actions still unconfirmed at the end (should be 0). */
  pendingLeft: number;
  stats: ClientStats;
}

/** A seed sphere so carving and smoothing have material to work on. */
const SEED = parseOp({ tool: "draw", id: "seed", author: "server", sign: 1, strength: 1024, radius: 20 * SUB, stamps: [0, 0, 0] });

export function runSequenced(seed: number, opts: SequencedOptions = DEFAULT_SEQUENCED): SequencedResult {
  const rng = mulberry32(seed);
  const sched = new Scheduler();
  const net = new Net(sched, rng, opts);
  const relay = new Relay(net);
  const all: Client[] = [];

  const startActions = (c: Client): void => {
    for (let i = 0; i < opts.actionsPerClient; i++) {
      sched.after(randInt(rng, 0, ACTION_WINDOW), () => c.act(rng, opts.undoRate));
    }
  };

  for (let i = 0; i < opts.clients; i++) {
    const c = new Client(`c${i}`, net, relay, opts, fieldB(), 0);
    relay.clients.push(c);
    all.push(c);
  }
  relay.receive(SEED);
  for (const c of all) startActions(c);

  let lateJoinSnapshotSeq = -1;
  sched.after(opts.lateJoinAt, () => {
    // Snapshot and subscription happen atomically at the relay.
    const snap = relay.snapshot();
    lateJoinSnapshotSeq = snap.seq;
    const c = new Client("late", net, relay, opts, Field.deserialize(snap.bytes, fieldOptionsFor("B")), snap.seq);
    relay.clients.push(c);
    all.push(c);
    startActions(c);
  });

  sched.runAll();

  const stats: ClientStats = { echoes: 0, commuted: 0, rollbacks: 0, replayed: 0, rollbackMs: 0, maxRollbackMs: 0 };
  for (const c of all) {
    const s = c.core.stats;
    stats.echoes += s.echoes;
    stats.commuted += s.commuted;
    stats.rollbacks += s.rollbacks;
    stats.replayed += s.replayed;
    stats.rollbackMs += s.rollbackMs;
    stats.maxRollbackMs = Math.max(stats.maxRollbackMs, s.maxRollbackMs);
  }
  const hashes = [
    ...all.map((c) => ({ name: c.name, hash: c.core.field.hash() })),
    { name: "relay", hash: relay.replica.field.hash() },
  ];
  return {
    hashes,
    converged: hashes.every((h) => h.hash === hashes[0].hash),
    relayedOps: relay.log.length,
    undos: relay.log.filter((e) => e.action.tool === "undo").length,
    smooths: relay.log.filter((e) => e.action.tool === "smooth").length,
    lateJoinSnapshotSeq,
    pendingLeft: all.reduce((n, c) => n + c.core.pendingCount, 0),
    stats,
  };
}
