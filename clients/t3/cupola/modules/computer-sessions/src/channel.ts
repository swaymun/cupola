/**
 * The two channels the computer supervisor is built from, as thin names over Effect's own
 * primitives: `Channel` is an Effect `Queue` (bounded, senders wait for room) and `Oneshot` an
 * Effect `Deferred`. The waiting, wake-up and cancellation are Effect's; what stays here is the
 * vocabulary the supervisor and the signaling routes call (`trySend`, `tryRecv`, `recv`), which
 * came from the Rust host's `mpsc` and `oneshot`.
 */
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";

/** A bounded queue with one reader; both ends in one object. */
export class Channel<T> {
  readonly capacity: number;
  readonly #queue: Queue.Queue<T, Cause.Done>;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.#queue = Effect.runSync(Queue.make<T, Cause.Done>({ capacity }));
  }

  /** The reader is gone (`close` was called): nothing more is accepted. */
  get closed(): boolean {
    return this.#queue.state._tag === "Done";
  }

  get length(): number {
    return Queue.sizeUnsafe(this.#queue);
  }

  /** Adds without waiting: false when the queue is full or closed. */
  trySend(item: T): boolean {
    return Queue.offerUnsafe(this.#queue, item);
  }

  /**
   * Resolves once `tryRecv` has something to say: an item is waiting, or the channel is closed.
   * It takes nothing, so losing a race with another wait loses no item.
   */
  get ready(): Effect.Effect<void> {
    return Effect.asVoid(Effect.exit(Queue.peek(this.#queue)));
  }

  /** Waits for room; false when the channel is closed. */
  send(item: T): Effect.Effect<boolean> {
    return Queue.offer(this.#queue, item);
  }

  /** The next item, or undefined when none is waiting. */
  tryRecv(): T | undefined {
    const taken = Queue.takeUnsafe(this.#queue);
    return taken !== undefined && Exit.isSuccess(taken) ? taken.value : undefined;
  }

  /** Waits for the next item; undefined once the channel is closed. */
  get recv(): Effect.Effect<T | undefined> {
    return Queue.take(this.#queue).pipe(Effect.orElseSucceed(() => undefined));
  }

  /**
   * The reader going away. The items never read are returned so their owner can drop them (a
   * `Oneshot` inside reports its drop); that includes the item of a sender that was waiting for
   * room, so its requester hears the helper is gone instead of waiting out its deadline.
   */
  close(): ReadonlyArray<T> {
    const left: T[] = [];
    for (let item = this.tryRecv(); item !== undefined; item = this.tryRecv()) left.push(item);
    Queue.endUnsafe(this.#queue);
    return left;
  }
}

/** What the receiving end of a `Oneshot` sees. */
export type Received<T> = { readonly _tag: "Sent"; readonly value: T } | { readonly _tag: "Dropped" };

/** One value for one receiver, or the news that the sender went away without sending. */
export class Oneshot<T> {
  readonly #deferred = Deferred.makeUnsafe<Received<T>>();
  #outcome: Received<T> | undefined;
  #receiverGone = false;

  #settle(outcome: Received<T>): boolean {
    if (this.#receiverGone || !Deferred.doneUnsafe(this.#deferred, Exit.succeed(outcome))) return false;
    this.#outcome = outcome;
    return true;
  }

  /** False when the receiver is gone (whoever awaited it gave up), or a value was already sent. */
  send(value: T): boolean {
    return this.#settle({ _tag: "Sent", value });
  }

  /** The sender going out of scope without sending. */
  drop(): void {
    this.#settle({ _tag: "Dropped" });
  }

  get settled(): boolean {
    return this.#outcome !== undefined;
  }

  /** The receiver gave up before anything was sent. */
  get closed(): boolean {
    return this.#receiverGone;
  }

  /** What was sent, once something was (or the sender was dropped). */
  get outcome(): Received<T> | undefined {
    return this.#outcome;
  }

  /** Resolves once the channel is settled, taking nothing and keeping the receiver. */
  get ready(): Effect.Effect<void> {
    return Effect.asVoid(Deferred.await(this.#deferred));
  }

  /**
   * Awaiting the receiver. It is owned by whoever awaits it: when that wait is interrupted
   * before a value arrived, the receiver is gone and a later `send` reports it.
   */
  get recv(): Effect.Effect<Received<T>> {
    return Deferred.await(this.#deferred).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (this.#outcome === undefined) this.#receiverGone = true;
        }),
      ),
    );
  }
}
