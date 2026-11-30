/**
 * Computer view sessions and the leases that let one device control the host
 * (`cupola_computer_sessions`, `cupola_computer_control_leases`).
 *
 * Ported from crates/wonder-store/src/computer_sessions.rs, one Rust function to one member, same
 * order, plus `has_unsafe_update_work` from update_handoff.rs (its computer part).
 *
 * Not ported: `computer_conversation_allowed`. Beyond the host view it only asks whether the
 * conversation belongs to an included Project, and Projects and chats are T3's. A caller compares
 * with `HOST_VIEW_CONVERSATION_ID` and asks T3 for the rest.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type StoreError, StoreProtocolError, StoreRowNotFoundError } from "./Errors.ts";
import * as Sql from "./Sql.ts";

/**
 * A computer session's `conversationId` when the owner views the Mac before any conversation
 * exists. It is only a binding label: no conversation, Project or notification is ever looked up
 * by this ID.
 */
export const HOST_VIEW_CONVERSATION_ID = "wonder-host-view";

/** crates/wonder-store/src/computer_sessions.rs ComputerSessionState (`as_str` values) */
export const ComputerSessionState = Schema.Literals([
  "preparing",
  "awaitingSource",
  "live",
  "paused",
  "stale",
  "ended",
  "failed",
  "unavailable",
]);
export type ComputerSessionState = typeof ComputerSessionState.Type;

/** A `u64` counter kept in an INTEGER column (generation, geometry revision, input sequence). */
const StoredU64 = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const StoredU32 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff }));
const StoredU16 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }));

/** crates/wonder-store/src/computer_sessions.rs ComputerSessionCreate */
export interface ComputerSessionCreate {
  readonly id: string;
  readonly clientRequestId: string;
  readonly ownerDeviceId: string;
  readonly hostInstallationId: string;
  readonly conversationId: string;
  readonly generation: number;
  readonly state: ComputerSessionState;
  readonly videoQuality: string;
  readonly videoMaxFps: number;
  readonly sourceId: Option.Option<string>;
  readonly sourceName: Option.Option<string>;
  readonly sourceKind: Option.Option<string>;
  readonly sourceWidth: Option.Option<number>;
  readonly sourceHeight: Option.Option<number>;
  readonly sourceScale: Option.Option<number>;
  readonly cropJson: Option.Option<string>;
  readonly geometryRevision: number;
  readonly failureReason: Option.Option<string>;
  readonly now: string;
}

/**
 * crates/wonder-store/src/computer_sessions.rs StoredComputerSession. `state` is the stored text,
 * unchecked, as in Rust; `videoQuality` is `COALESCE(video_quality_v2, video_quality)`.
 */
export const StoredComputerSession = Schema.Struct({
  id: Schema.String,
  clientRequestId: Schema.String,
  ownerDeviceId: Schema.String,
  hostInstallationId: Schema.String,
  conversationId: Schema.String,
  generation: StoredU64,
  state: Schema.String,
  videoQuality: Schema.String,
  videoMaxFps: StoredU16,
  sourceId: Schema.OptionFromNullOr(Schema.String),
  sourceName: Schema.OptionFromNullOr(Schema.String),
  sourceKind: Schema.OptionFromNullOr(Schema.String),
  sourceWidth: Schema.OptionFromNullOr(StoredU32),
  sourceHeight: Schema.OptionFromNullOr(StoredU32),
  sourceScale: Schema.OptionFromNullOr(Schema.Number),
  cropJson: Schema.OptionFromNullOr(Schema.String),
  geometryRevision: StoredU64,
  failureReason: Schema.OptionFromNullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  lastStateAt: Schema.String,
  endedAt: Schema.OptionFromNullOr(Schema.String),
});
export type StoredComputerSession = typeof StoredComputerSession.Type;

/** crates/wonder-store/src/computer_sessions.rs ComputerControlLeaseCreate */
export interface ComputerControlLeaseCreate {
  readonly id: string;
  readonly clientRequestId: string;
  readonly sessionId: string;
  readonly ownerDeviceId: string;
  readonly hostInstallationId: string;
  readonly conversationId: string;
  readonly sessionGeneration: number;
  readonly sourceId: Option.Option<string>;
  readonly geometryRevision: number;
  readonly now: string;
  readonly expiresAt: string;
}

/** crates/wonder-store/src/computer_sessions.rs StoredComputerControlLease */
export const StoredComputerControlLease = Schema.Struct({
  id: Schema.String,
  clientRequestId: Schema.String,
  sessionId: Schema.String,
  ownerDeviceId: Schema.String,
  hostInstallationId: Schema.String,
  conversationId: Schema.String,
  sessionGeneration: StoredU64,
  sourceId: Schema.OptionFromNullOr(Schema.String),
  geometryRevision: StoredU64,
  status: Schema.String,
  lastSequence: StoredU64,
  acquiredAt: Schema.String,
  updatedAt: Schema.String,
  expiresAt: Schema.String,
  releasedAt: Schema.OptionFromNullOr(Schema.String),
});
export type StoredComputerControlLease = typeof StoredComputerControlLease.Type;

/** crates/wonder-store/src/computer_sessions.rs ComputerLeaseAcquireResult */
export type ComputerLeaseAcquireResult =
  | { readonly _tag: "Granted"; readonly lease: StoredComputerControlLease }
  | { readonly _tag: "Existing"; readonly lease: StoredComputerControlLease }
  | { readonly _tag: "Busy"; readonly lease: StoredComputerControlLease }
  | { readonly _tag: "Conflict" };

/** The `&'static str` the Rust input-batch functions return as their error, verbatim. */
export const ComputerInputRefusal = Schema.Literals([
  "lease unavailable",
  "lease not found",
  "lease binding is stale",
  "session unavailable",
  "session not found",
  "computer session is stale",
  "input sequence must increase by one",
  "input sequence was not accepted",
  "lease ended",
]);
export type ComputerInputRefusal = typeof ComputerInputRefusal.Type;

/**
 * Why an input batch was refused. Rust returns `Result<_, &'static str>` here, not `sqlx::Error`:
 * a database failure is folded into "lease unavailable" or "session unavailable".
 */
export class ComputerInputError extends Schema.TaggedError<ComputerInputError>()(
  "ComputerInputError",
  { reason: ComputerInputRefusal },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Leaves the rebind transaction without committing, where Rust returns `Ok(None)` after a write. */
class RebindRefused extends Schema.TaggedError<RebindRefused>()("ComputerSessionRebindRefused", {}) {}

type Rebound = readonly [StoredComputerSession, Option.Option<StoredComputerControlLease>];

/** The lease and session a request claims to act on, in the Rust argument order. */
type LeaseBinding = readonly [
  leaseId: string,
  ownerDeviceId: string,
  hostInstallationId: string,
  sessionId: string,
  conversationId: string,
  sessionGeneration: number,
  sourceId: Option.Option<string>,
  geometryRevision: number,
];

export class ComputerSessionStore extends Context.Service<
  ComputerSessionStore,
  {
    readonly computerControlLease: (
      id: string,
    ) => Effect.Effect<Option.Option<StoredComputerControlLease>, StoreError>;
    readonly computerControlLeaseByRequest: (
      ownerDeviceId: string,
      clientRequestId: string,
    ) => Effect.Effect<Option.Option<StoredComputerControlLease>, StoreError>;
    /**
     * The source-change preflight must compare the caller's lease before moving native capture.
     * The rebind transaction repeats this check at commit.
     */
    readonly activeComputerControlLeaseForSession: (
      sessionId: string,
      now: string,
    ) => Effect.Effect<Option.Option<StoredComputerControlLease>, StoreError>;
    /**
     * One active lease per host. Fails with `StoreProtocolError` "computer session is stale" when
     * the session is not live with the request's generation, source and geometry.
     */
    readonly acquireComputerControlLease: (
      request: ComputerControlLeaseCreate,
    ) => Effect.Effect<ComputerLeaseAcquireResult, StoreError>;
    readonly heartbeatComputerControlLease: (
      ...args: readonly [...binding: LeaseBinding, now: string, expiresAt: string]
    ) => Effect.Effect<Option.Option<StoredComputerControlLease>, StoreError>;
    readonly prepareComputerInputBatch: (
      ...args: readonly [...binding: LeaseBinding, sequence: number, now: string]
    ) => Effect.Effect<StoredComputerControlLease, ComputerInputError>;
    readonly advanceComputerInputBatch: (
      ...args: readonly [...binding: LeaseBinding, sequence: number, now: string]
    ) => Effect.Effect<StoredComputerControlLease, ComputerInputError>;
    /**
     * Validate + advance in one step, for focused store tests (`#[cfg(test)]` in Rust). The host
     * uses prepare + helper delivery + advance so durable state never moves ahead of native input
     * acknowledgement.
     */
    readonly acceptComputerInputBatch: (
      ...args: readonly [...binding: LeaseBinding, sequence: number, now: string]
    ) => Effect.Effect<StoredComputerControlLease, ComputerInputError>;
    readonly releaseComputerControlLease: (
      leaseId: string,
      ownerDeviceId: string,
      now: string,
    ) => Effect.Effect<Option.Option<StoredComputerControlLease>, StoreError>;
    readonly releaseComputerControlLeaseForSession: (
      sessionId: string,
      now: string,
    ) => Effect.Effect<void, StoreError>;
    readonly computerSessionByRequest: (
      ownerDeviceId: string,
      clientRequestId: string,
    ) => Effect.Effect<Option.Option<StoredComputerSession>, StoreError>;
    readonly computerSession: (
      id: string,
    ) => Effect.Effect<Option.Option<StoredComputerSession>, StoreError>;
    readonly activeComputerSessionForHost: (
      hostInstallationId: string,
    ) => Effect.Effect<Option.Option<StoredComputerSession>, StoreError>;
    readonly activeComputerSessionsForHost: (
      hostInstallationId: string,
    ) => Effect.Effect<ReadonlyArray<StoredComputerSession>, StoreError>;
    readonly insertComputerSession: (
      request: ComputerSessionCreate,
    ) => Effect.Effect<StoredComputerSession, StoreError>;
    readonly updateComputerSessionVideoQuality: (
      id: string,
      ownerDeviceId: string,
      generation: number,
      quality: string,
      maxFps: number,
      now: string,
    ) => Effect.Effect<Option.Option<StoredComputerSession>, StoreError>;
    /**
     * Move the view and its active lease together. The helper has already drained held input and
     * acknowledged this geometry; callers serialize native delivery through the commit. Never
     * recreate a lease or reset its sequence, consent request or replay history when changing views.
     */
    readonly rebindComputerSessionSource: (
      expected: StoredComputerSession,
      selected: StoredComputerSession,
      leaseId: Option.Option<string>,
      now: string,
      expiresAt: string,
    ) => Effect.Effect<Option.Option<Rebound>, StoreError>;
    /**
     * Applies helper state only to the expected session generation. A stale helper event returns
     * `None` and cannot resurrect an ended session. A failed session keeps its first failure
     * reason through later failures.
     */
    readonly transitionComputerSession: (
      id: string,
      expectedGeneration: number,
      state: ComputerSessionState,
      sourceId: Option.Option<string>,
      sourceName: Option.Option<string>,
      sourceKind: Option.Option<string>,
      sourceWidth: Option.Option<number>,
      sourceHeight: Option.Option<number>,
      sourceScale: Option.Option<number>,
      cropJson: Option.Option<string>,
      geometryRevision: number,
      failureReason: Option.Option<string>,
      now: string,
    ) => Effect.Effect<Option.Option<StoredComputerSession>, StoreError>;
    /** Fails with `StoreProtocolError` "computer session generation mismatch". */
    readonly endComputerSession: (
      id: string,
      ownerDeviceId: string,
      expectedGeneration: Option.Option<number>,
      now: string,
    ) => Effect.Effect<Option.Option<StoredComputerSession>, StoreError>;
    /**
     * True while the host has a computer session that is not over, or an active control lease.
     * The Rust check also refuses while a chat message is mid-submit; messages are T3's, so that
     * part is the caller's to ask T3.
     */
    readonly hasUnsafeUpdateWork: (host: string) => Effect.Effect<boolean, StoreError>;
  }
>()("@cupola/store/ComputerSessions/ComputerSessionStore") {}

const SESSION_COLUMNS =
  'id, client_request_id AS "clientRequestId", owner_device_id AS "ownerDeviceId", host_installation_id AS "hostInstallationId", conversation_id AS "conversationId", generation, state, COALESCE(video_quality_v2, video_quality) AS "videoQuality", video_max_fps AS "videoMaxFps", source_id AS "sourceId", source_name AS "sourceName", source_kind AS "sourceKind", source_width AS "sourceWidth", source_height AS "sourceHeight", source_scale AS "sourceScale", crop_json AS "cropJson", geometry_revision AS "geometryRevision", failure_reason AS "failureReason", created_at AS "createdAt", updated_at AS "updatedAt", last_state_at AS "lastStateAt", ended_at AS "endedAt"';

const LEASE_COLUMNS =
  'id, client_request_id AS "clientRequestId", session_id AS "sessionId", owner_device_id AS "ownerDeviceId", host_installation_id AS "hostInstallationId", conversation_id AS "conversationId", session_generation AS "sessionGeneration", source_id AS "sourceId", geometry_revision AS "geometryRevision", status, last_sequence AS "lastSequence", acquired_at AS "acquiredAt", updated_at AS "updatedAt", expires_at AS "expiresAt", released_at AS "releasedAt"';

/** Rust `Option<T> == Option<T>` for strings. */
const sameOption = (left: Option.Option<string>, right: Option.Option<string>): boolean =>
  Option.isSome(left) ? Option.isSome(right) && left.value === right.value : Option.isNone(right);

/**
 * Rust `a <= b` on `&str`: by UTF-8 bytes, which is by code point. JavaScript's `<=` is by UTF-16
 * unit and orders astral characters before U+E000..U+FFFF.
 */
const utf8LessOrEqual = (left: string, right: string): boolean => {
  const a = Array.from(left, (character) => character.codePointAt(0) ?? 0);
  const b = Array.from(right, (character) => character.codePointAt(0) ?? 0);
  for (let index = 0; index < a.length && index < b.length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return a.length <= b.length;
};

// crates/wonder-store/src/computer_sessions.rs lease_binding_matches
const leaseBindingMatches = (
  lease: StoredComputerControlLease,
  ownerDeviceId: string,
  hostInstallationId: string,
  sessionId: string,
  conversationId: string,
  sessionGeneration: number,
  sourceId: Option.Option<string>,
  geometryRevision: number,
): boolean =>
  lease.ownerDeviceId === ownerDeviceId &&
  lease.hostInstallationId === hostInstallationId &&
  lease.sessionId === sessionId &&
  lease.conversationId === conversationId &&
  lease.sessionGeneration === sessionGeneration &&
  sameOption(lease.sourceId, sourceId) &&
  lease.geometryRevision === geometryRevision;

// crates/wonder-store/src/computer_sessions.rs lease_matches_create
const leaseMatchesCreate = (
  lease: StoredComputerControlLease,
  request: ComputerControlLeaseCreate,
): boolean =>
  lease.clientRequestId === request.clientRequestId &&
  leaseBindingMatches(
    lease,
    request.ownerDeviceId,
    request.hostInstallationId,
    request.sessionId,
    request.conversationId,
    request.sessionGeneration,
    request.sourceId,
    request.geometryRevision,
  );

const refused = (reason: ComputerInputRefusal) => new ComputerInputError({ reason });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const transaction = <A>(operation: string, body: Effect.Effect<A, StoreError>) =>
    Sql.transaction(sql, operation, body);

  const sessionColumns = sql.literal(SESSION_COLUMNS);
  const leaseColumns = sql.literal(LEASE_COLUMNS);

  // crates/wonder-store/src/computer_sessions.rs computer_session, computer_session_by_id_with
  // (one function here: a statement inside `Sql.transaction` runs on the transaction).
  const computerSession = Effect.fn("ComputerSessionStore.computerSession")((id: string) =>
    Sql.optional(
      "computerSession",
      StoredComputerSession,
      sql`SELECT ${sessionColumns} FROM cupola_computer_sessions WHERE id=${id}`,
    ),
  );

  // crates/wonder-store/src/computer_sessions.rs computer_control_lease, lease_by_id_with
  const computerControlLease = Effect.fn("ComputerSessionStore.computerControlLease")(
    (id: string) =>
      Sql.optional(
        "computerControlLease",
        StoredComputerControlLease,
        sql`SELECT ${leaseColumns} FROM cupola_computer_control_leases WHERE id=${id}`,
      ),
  );

  // crates/wonder-store/src/computer_sessions.rs validate_computer_input_lease
  const validateComputerInputLease = Effect.fn("ComputerSessionStore.validateComputerInputLease")(
    function* (
      leaseId: string,
      ownerDeviceId: string,
      hostInstallationId: string,
      sessionId: string,
      conversationId: string,
      sessionGeneration: number,
      sourceId: Option.Option<string>,
      geometryRevision: number,
      now: string,
    ) {
      const found = yield* computerControlLease(leaseId).pipe(
        Effect.mapError(() => refused("lease unavailable")),
      );
      if (Option.isNone(found)) return yield* refused("lease not found");
      const lease = found.value;
      if (
        !leaseBindingMatches(
          lease,
          ownerDeviceId,
          hostInstallationId,
          sessionId,
          conversationId,
          sessionGeneration,
          sourceId,
          geometryRevision,
        ) ||
        lease.status !== "active" ||
        utf8LessOrEqual(lease.expiresAt, now)
      ) {
        return yield* refused("lease binding is stale");
      }
      const session = yield* computerSession(sessionId).pipe(
        Effect.mapError(() => refused("session unavailable")),
      );
      if (Option.isNone(session)) return yield* refused("session not found");
      if (
        session.value.state !== "live" ||
        session.value.generation !== sessionGeneration ||
        session.value.geometryRevision !== geometryRevision ||
        !sameOption(session.value.sourceId, sourceId)
      ) {
        return yield* refused("computer session is stale");
      }
      return lease;
    },
  );

  // crates/wonder-store/src/computer_sessions.rs advance_computer_input_batch
  const advanceComputerInputBatch = Effect.fn("ComputerSessionStore.advanceComputerInputBatch")(
    function* (
      leaseId: string,
      ownerDeviceId: string,
      hostInstallationId: string,
      sessionId: string,
      conversationId: string,
      sessionGeneration: number,
      sourceId: Option.Option<string>,
      geometryRevision: number,
      sequence: number,
      now: string,
    ) {
      const lease = yield* validateComputerInputLease(
        leaseId,
        ownerDeviceId,
        hostInstallationId,
        sessionId,
        conversationId,
        sessionGeneration,
        sourceId,
        geometryRevision,
        now,
      );
      if (sequence === lease.lastSequence) return lease;
      if (sequence !== lease.lastSequence + 1) {
        return yield* refused("input sequence must increase by one");
      }
      const rows = yield* Sql.affected(
        "advanceComputerInputBatch",
        sql`UPDATE cupola_computer_control_leases SET last_sequence=${sequence}, updated_at=${now} WHERE id=${leaseId} AND status='active' AND last_sequence=${lease.lastSequence} AND expires_at>${now} AND EXISTS(SELECT 1 FROM cupola_computer_sessions WHERE id=${sessionId} AND state='live' AND generation=${sessionGeneration} AND geometry_revision=${geometryRevision} AND source_id IS ${Option.getOrNull(sourceId)})`,
      ).pipe(Effect.mapError(() => refused("lease unavailable")));
      if (rows !== 1) return yield* refused("input sequence was not accepted");
      const advanced = yield* computerControlLease(leaseId).pipe(
        Effect.mapError(() => refused("lease unavailable")),
      );
      if (Option.isNone(advanced)) return yield* refused("lease ended");
      return advanced.value;
    },
  );

  return ComputerSessionStore.of({
    computerControlLease,

    // crates/wonder-store/src/computer_sessions.rs computer_control_lease_by_request
    computerControlLeaseByRequest: Effect.fn("ComputerSessionStore.computerControlLeaseByRequest")(
      (ownerDeviceId, clientRequestId) =>
        Sql.optional(
          "computerControlLeaseByRequest",
          StoredComputerControlLease,
          sql`SELECT ${leaseColumns} FROM cupola_computer_control_leases WHERE owner_device_id=${ownerDeviceId} AND client_request_id=${clientRequestId}`,
        ),
    ),

    // crates/wonder-store/src/computer_sessions.rs active_computer_control_lease_for_session
    activeComputerControlLeaseForSession: Effect.fn(
      "ComputerSessionStore.activeComputerControlLeaseForSession",
    )((sessionId, now) =>
      Sql.optional(
        "activeComputerControlLeaseForSession",
        StoredComputerControlLease,
        sql`SELECT ${leaseColumns} FROM cupola_computer_control_leases WHERE session_id=${sessionId} AND status='active' AND expires_at>${now}`,
      ),
    ),

    // crates/wonder-store/src/computer_sessions.rs acquire_computer_control_lease
    // The stale-session failure leaves without committing, as in Rust: the expiry it had just
    // written is rolled back with it.
    acquireComputerControlLease: Effect.fn("ComputerSessionStore.acquireComputerControlLease")(
      (request) =>
        transaction(
          "acquireComputerControlLease",
          Effect.gen(function* () {
            yield* Sql.execute(
              "acquireComputerControlLease",
              sql`UPDATE cupola_computer_control_leases SET status='expired', updated_at=${request.now}, released_at=${request.now} WHERE status='active' AND expires_at<=${request.now}`,
            );

            const existing = yield* Sql.optional(
              "acquireComputerControlLease",
              StoredComputerControlLease,
              sql`SELECT ${leaseColumns} FROM cupola_computer_control_leases WHERE owner_device_id=${request.ownerDeviceId} AND client_request_id=${request.clientRequestId}`,
            );
            if (Option.isSome(existing)) {
              const result: ComputerLeaseAcquireResult = leaseMatchesCreate(existing.value, request)
                ? { _tag: "Existing", lease: existing.value }
                : { _tag: "Conflict" };
              return result;
            }

            const sessionIsLive = yield* Sql.scalarOptional(
              "acquireComputerControlLease",
              Sql.SqliteBoolean,
              sql`SELECT EXISTS(SELECT 1 FROM cupola_computer_sessions WHERE id=${request.sessionId} AND owner_device_id=${request.ownerDeviceId} AND host_installation_id=${request.hostInstallationId} AND conversation_id=${request.conversationId} AND generation=${request.sessionGeneration} AND state='live' AND geometry_revision=${request.geometryRevision} AND source_id IS ${Option.getOrNull(request.sourceId)}) AS value`,
            );
            if (!Option.getOrElse(sessionIsLive, () => false)) {
              return yield* new StoreProtocolError({
                operation: "acquireComputerControlLease",
                reason: "computer session is stale",
              });
            }

            const busy = yield* Sql.optional(
              "acquireComputerControlLease",
              StoredComputerControlLease,
              sql`SELECT ${leaseColumns} FROM cupola_computer_control_leases WHERE host_installation_id=${request.hostInstallationId} AND status='active' LIMIT 1`,
            );
            if (Option.isSome(busy)) {
              const result: ComputerLeaseAcquireResult = { _tag: "Busy", lease: busy.value };
              return result;
            }

            yield* Sql.execute(
              "acquireComputerControlLease",
              sql`INSERT INTO cupola_computer_control_leases (id, client_request_id, session_id, owner_device_id, host_installation_id, conversation_id, session_generation, source_id, geometry_revision, status, last_sequence, acquired_at, updated_at, expires_at) VALUES (${request.id}, ${request.clientRequestId}, ${request.sessionId}, ${request.ownerDeviceId}, ${request.hostInstallationId}, ${request.conversationId}, ${request.sessionGeneration}, ${Option.getOrNull(request.sourceId)}, ${request.geometryRevision}, 'active', 0, ${request.now}, ${request.now}, ${request.expiresAt})`,
            );
            const lease = yield* computerControlLease(request.id);
            if (Option.isNone(lease)) {
              return yield* new StoreRowNotFoundError({ operation: "acquireComputerControlLease" });
            }
            const result: ComputerLeaseAcquireResult = { _tag: "Granted", lease: lease.value };
            return result;
          }),
        ),
    ),

    // crates/wonder-store/src/computer_sessions.rs heartbeat_computer_control_lease
    heartbeatComputerControlLease: Effect.fn("ComputerSessionStore.heartbeatComputerControlLease")(
      function* (
        leaseId,
        ownerDeviceId,
        hostInstallationId,
        sessionId,
        conversationId,
        sessionGeneration,
        sourceId,
        geometryRevision,
        now,
        expiresAt,
      ) {
        const found = yield* computerControlLease(leaseId);
        if (Option.isNone(found)) return Option.none();
        const lease = found.value;
        if (
          !leaseBindingMatches(
            lease,
            ownerDeviceId,
            hostInstallationId,
            sessionId,
            conversationId,
            sessionGeneration,
            sourceId,
            geometryRevision,
          ) ||
          lease.status !== "active" ||
          utf8LessOrEqual(lease.expiresAt, now)
        ) {
          return Option.none();
        }
        const rows = yield* Sql.affected(
          "heartbeatComputerControlLease",
          sql`UPDATE cupola_computer_control_leases SET updated_at=${now}, expires_at=${expiresAt} WHERE id=${leaseId} AND status='active' AND updated_at=${lease.updatedAt} AND EXISTS(SELECT 1 FROM cupola_computer_sessions WHERE id=${sessionId} AND state='live' AND generation=${sessionGeneration} AND geometry_revision=${geometryRevision} AND source_id IS ${Option.getOrNull(sourceId)})`,
        );
        if (rows !== 1) return Option.none();
        return yield* computerControlLease(leaseId);
      },
    ),

    // crates/wonder-store/src/computer_sessions.rs prepare_computer_input_batch
    prepareComputerInputBatch: Effect.fn("ComputerSessionStore.prepareComputerInputBatch")(
      function* (
        leaseId,
        ownerDeviceId,
        hostInstallationId,
        sessionId,
        conversationId,
        sessionGeneration,
        sourceId,
        geometryRevision,
        sequence,
        now,
      ) {
        const lease = yield* validateComputerInputLease(
          leaseId,
          ownerDeviceId,
          hostInstallationId,
          sessionId,
          conversationId,
          sessionGeneration,
          sourceId,
          geometryRevision,
          now,
        );
        if (sequence !== lease.lastSequence + 1 && sequence !== lease.lastSequence) {
          return yield* refused("input sequence must increase by one");
        }
        return lease;
      },
    ),

    advanceComputerInputBatch,

    // crates/wonder-store/src/computer_sessions.rs accept_computer_input_batch
    acceptComputerInputBatch: Effect.fn("ComputerSessionStore.acceptComputerInputBatch")(
      function* (
        leaseId,
        ownerDeviceId,
        hostInstallationId,
        sessionId,
        conversationId,
        sessionGeneration,
        sourceId,
        geometryRevision,
        sequence,
        now,
      ) {
        const lease = yield* validateComputerInputLease(
          leaseId,
          ownerDeviceId,
          hostInstallationId,
          sessionId,
          conversationId,
          sessionGeneration,
          sourceId,
          geometryRevision,
          now,
        );
        if (sequence !== lease.lastSequence + 1) {
          return yield* refused("input sequence must increase by one");
        }
        return yield* advanceComputerInputBatch(
          leaseId,
          ownerDeviceId,
          hostInstallationId,
          sessionId,
          conversationId,
          sessionGeneration,
          sourceId,
          geometryRevision,
          sequence,
          now,
        );
      },
    ),

    // crates/wonder-store/src/computer_sessions.rs release_computer_control_lease
    releaseComputerControlLease: Effect.fn("ComputerSessionStore.releaseComputerControlLease")(
      (leaseId, ownerDeviceId, now) =>
        transaction(
          "releaseComputerControlLease",
          Effect.gen(function* () {
            const current = yield* computerControlLease(leaseId);
            if (Option.isNone(current)) return Option.none();
            if (current.value.ownerDeviceId !== ownerDeviceId) return Option.none();
            if (current.value.status === "active") {
              yield* Sql.execute(
                "releaseComputerControlLease",
                sql`UPDATE cupola_computer_control_leases SET status='released', updated_at=${now}, released_at=${now} WHERE id=${leaseId} AND owner_device_id=${ownerDeviceId} AND status='active'`,
              );
            }
            return yield* computerControlLease(leaseId);
          }),
        ),
    ),

    // crates/wonder-store/src/computer_sessions.rs release_computer_control_lease_for_session
    releaseComputerControlLeaseForSession: Effect.fn(
      "ComputerSessionStore.releaseComputerControlLeaseForSession",
    )((sessionId, now) =>
      transaction(
        "releaseComputerControlLeaseForSession",
        Sql.execute(
          "releaseComputerControlLeaseForSession",
          sql`UPDATE cupola_computer_control_leases SET status='released', updated_at=${now}, released_at=${now} WHERE session_id=${sessionId} AND status='active'`,
        ),
      ),
    ),

    // crates/wonder-store/src/computer_sessions.rs computer_session_by_request
    computerSessionByRequest: Effect.fn("ComputerSessionStore.computerSessionByRequest")(
      (ownerDeviceId, clientRequestId) =>
        Sql.optional(
          "computerSessionByRequest",
          StoredComputerSession,
          sql`SELECT ${sessionColumns} FROM cupola_computer_sessions WHERE owner_device_id=${ownerDeviceId} AND client_request_id=${clientRequestId}`,
        ),
    ),

    computerSession,

    // crates/wonder-store/src/computer_sessions.rs active_computer_session_for_host
    activeComputerSessionForHost: Effect.fn("ComputerSessionStore.activeComputerSessionForHost")(
      (hostInstallationId) =>
        Sql.optional(
          "activeComputerSessionForHost",
          StoredComputerSession,
          sql`SELECT ${sessionColumns} FROM cupola_computer_sessions WHERE host_installation_id=${hostInstallationId} AND state IN ('preparing', 'awaitingSource', 'live', 'paused', 'stale') ORDER BY updated_at DESC LIMIT 1`,
        ),
    ),

    // crates/wonder-store/src/computer_sessions.rs active_computer_sessions_for_host
    activeComputerSessionsForHost: Effect.fn("ComputerSessionStore.activeComputerSessionsForHost")(
      (hostInstallationId) =>
        Sql.all(
          "activeComputerSessionsForHost",
          StoredComputerSession,
          sql`SELECT ${sessionColumns} FROM cupola_computer_sessions WHERE host_installation_id=${hostInstallationId} AND state IN ('preparing', 'awaitingSource', 'live', 'paused', 'stale') ORDER BY updated_at DESC`,
        ),
    ),

    // crates/wonder-store/src/computer_sessions.rs insert_computer_session
    insertComputerSession: Effect.fn("ComputerSessionStore.insertComputerSession")(
      function* (request) {
        yield* Sql.execute(
          "insertComputerSession",
          sql`INSERT INTO cupola_computer_sessions (id, client_request_id, owner_device_id, host_installation_id, conversation_id, generation, state, video_quality, source_id, source_name, source_kind, source_width, source_height, source_scale, crop_json, geometry_revision, failure_reason, created_at, updated_at, last_state_at, video_quality_v2, video_max_fps) VALUES (${request.id}, ${request.clientRequestId}, ${request.ownerDeviceId}, ${request.hostInstallationId}, ${request.conversationId}, ${request.generation}, ${request.state}, ${request.videoQuality === "medium" ? "standard" : request.videoQuality}, ${Option.getOrNull(request.sourceId)}, ${Option.getOrNull(request.sourceName)}, ${Option.getOrNull(request.sourceKind)}, ${Option.getOrNull(request.sourceWidth)}, ${Option.getOrNull(request.sourceHeight)}, ${Option.getOrNull(request.sourceScale)}, ${Option.getOrNull(request.cropJson)}, ${request.geometryRevision}, ${Option.getOrNull(request.failureReason)}, ${request.now}, ${request.now}, ${request.now}, ${request.videoQuality}, ${request.videoMaxFps})`,
        );
        const inserted = yield* computerSession(request.id);
        if (Option.isNone(inserted)) {
          return yield* new StoreRowNotFoundError({ operation: "insertComputerSession" });
        }
        return inserted.value;
      },
    ),

    // crates/wonder-store/src/computer_sessions.rs update_computer_session_video_quality
    updateComputerSessionVideoQuality: Effect.fn(
      "ComputerSessionStore.updateComputerSessionVideoQuality",
    )(function* (id, ownerDeviceId, generation, quality, maxFps, now) {
      const rows = yield* Sql.affected(
        "updateComputerSessionVideoQuality",
        sql`UPDATE cupola_computer_sessions SET video_quality=${quality === "medium" ? "standard" : quality}, video_quality_v2=${quality}, video_max_fps=${maxFps}, updated_at=${now} WHERE id=${id} AND owner_device_id=${ownerDeviceId} AND generation=${generation} AND state IN ('live', 'paused')`,
      );
      if (rows === 0) return Option.none();
      return yield* computerSession(id);
    }),

    // crates/wonder-store/src/computer_sessions.rs rebind_computer_session_source
    // Every `Ok(None)` in Rust returns without committing. Before the first write that is the
    // same as committing; after it, `RebindRefused` rolls the lease expiry back as Rust does.
    rebindComputerSessionSource: Effect.fn("ComputerSessionStore.rebindComputerSessionSource")(
      (expected, selected, leaseId, now, expiresAt) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const found = yield* computerSession(expected.id);
              if (Option.isNone(found)) return Option.none<Rebound>();
              const current = found.value;
              if (
                current.ownerDeviceId !== expected.ownerDeviceId ||
                current.hostInstallationId !== expected.hostInstallationId ||
                current.conversationId !== expected.conversationId ||
                current.generation !== expected.generation ||
                !sameOption(current.sourceId, expected.sourceId) ||
                current.geometryRevision !== expected.geometryRevision ||
                current.state !== "live" ||
                selected.geometryRevision <= current.geometryRevision ||
                Option.isNone(selected.sourceId)
              ) {
                return Option.none<Rebound>();
              }
              yield* Sql.execute(
                "rebindComputerSessionSource",
                sql`UPDATE cupola_computer_control_leases SET status='expired', updated_at=${now}, released_at=${now} WHERE session_id=${current.id} AND status='active' AND expires_at<=${now}`,
              );
              const active = yield* Sql.scalarOptional(
                "rebindComputerSessionSource",
                Schema.String,
                sql`SELECT id AS value FROM cupola_computer_control_leases WHERE session_id=${current.id} AND status='active'`,
              );
              if (!sameOption(active, leaseId)) return yield* new RebindRefused();
              if (Option.isSome(leaseId)) {
                const lease = yield* computerControlLease(leaseId.value);
                if (Option.isNone(lease)) {
                  return yield* new StoreRowNotFoundError({
                    operation: "rebindComputerSessionSource",
                  });
                }
                if (
                  !leaseBindingMatches(
                    lease.value,
                    current.ownerDeviceId,
                    current.hostInstallationId,
                    current.id,
                    current.conversationId,
                    current.generation,
                    current.sourceId,
                    current.geometryRevision,
                  ) ||
                  utf8LessOrEqual(lease.value.expiresAt, now)
                ) {
                  return yield* new RebindRefused();
                }
                yield* Sql.execute(
                  "rebindComputerSessionSource",
                  sql`UPDATE cupola_computer_control_leases SET source_id=${Option.getOrNull(selected.sourceId)}, geometry_revision=${selected.geometryRevision}, updated_at=${now}, expires_at=${expiresAt} WHERE id=${leaseId.value}`,
                );
              }
              yield* Sql.execute(
                "rebindComputerSessionSource",
                sql`UPDATE cupola_computer_sessions SET source_id=${Option.getOrNull(selected.sourceId)}, source_name=${Option.getOrNull(selected.sourceName)}, source_kind=${Option.getOrNull(selected.sourceKind)}, source_width=${Option.getOrNull(selected.sourceWidth)}, source_height=${Option.getOrNull(selected.sourceHeight)}, source_scale=${Option.getOrNull(selected.sourceScale)}, crop_json=${Option.getOrNull(selected.cropJson)}, geometry_revision=${selected.geometryRevision}, updated_at=${now} WHERE id=${current.id}`,
              );
              const updated = yield* computerSession(current.id);
              if (Option.isNone(updated)) {
                return yield* new StoreRowNotFoundError({
                  operation: "rebindComputerSessionSource",
                });
              }
              const lease = Option.isSome(leaseId)
                ? yield* computerControlLease(leaseId.value)
                : Option.none<StoredComputerControlLease>();
              const rebound: Rebound = [updated.value, lease];
              return Option.some(rebound);
            }),
          )
          .pipe(
            Effect.catchTag("ComputerSessionRebindRefused", () =>
              Effect.succeed(Option.none<Rebound>()),
            ),
            Effect.mapError(Sql.sqlError("rebindComputerSessionSource")),
          ),
    ),

    // crates/wonder-store/src/computer_sessions.rs transition_computer_session
    transitionComputerSession: Effect.fn("ComputerSessionStore.transitionComputerSession")(
      function* (
        id,
        expectedGeneration,
        state,
        sourceId,
        sourceName,
        sourceKind,
        sourceWidth,
        sourceHeight,
        sourceScale,
        cropJson,
        geometryRevision,
        failureReason,
        now,
      ) {
        const rows = yield* Sql.affected(
          "transitionComputerSession",
          sql`UPDATE cupola_computer_sessions SET state=${state}, source_id=COALESCE(${Option.getOrNull(sourceId)}, source_id), source_name=COALESCE(${Option.getOrNull(sourceName)}, source_name), source_kind=COALESCE(${Option.getOrNull(sourceKind)}, source_kind), source_width=COALESCE(${Option.getOrNull(sourceWidth)}, source_width), source_height=COALESCE(${Option.getOrNull(sourceHeight)}, source_height), source_scale=COALESCE(${Option.getOrNull(sourceScale)}, source_scale), crop_json=COALESCE(${Option.getOrNull(cropJson)}, crop_json), geometry_revision=MAX(geometry_revision, ${geometryRevision}), failure_reason=CASE WHEN state='failed' AND ${state}='failed' AND failure_reason IS NOT NULL THEN failure_reason ELSE ${Option.getOrNull(failureReason)} END, updated_at=${now}, last_state_at=CASE WHEN state != ${state} THEN ${now} ELSE last_state_at END WHERE id=${id} AND generation=${expectedGeneration} AND state != 'ended' AND (geometry_revision<=${geometryRevision} OR source_id IS NULL)`,
        );
        if (rows === 0) return Option.none();
        return yield* computerSession(id);
      },
    ),

    // crates/wonder-store/src/computer_sessions.rs end_computer_session
    endComputerSession: Effect.fn("ComputerSessionStore.endComputerSession")(
      (id, ownerDeviceId, expectedGeneration, now) =>
        transaction(
          "endComputerSession",
          Effect.gen(function* () {
            const current = yield* computerSession(id);
            if (Option.isNone(current)) return Option.none();
            if (current.value.ownerDeviceId !== ownerDeviceId) return Option.none();
            if (current.value.state === "ended") return current;
            if (
              Option.isSome(expectedGeneration) &&
              expectedGeneration.value !== current.value.generation
            ) {
              return yield* new StoreProtocolError({
                operation: "endComputerSession",
                reason: "computer session generation mismatch",
              });
            }
            yield* Sql.execute(
              "endComputerSession",
              sql`UPDATE cupola_computer_sessions SET state='ended', generation=generation+1, updated_at=${now}, last_state_at=${now}, ended_at=${now} WHERE id=${id} AND owner_device_id=${ownerDeviceId}`,
            );
            return yield* computerSession(id);
          }),
        ),
    ),

    // crates/wonder-store/src/update_handoff.rs has_unsafe_update_work
    hasUnsafeUpdateWork: Effect.fn("ComputerSessionStore.hasUnsafeUpdateWork")((host) =>
      Sql.scalarOptional(
        "hasUnsafeUpdateWork",
        Schema.Number,
        sql`SELECT (EXISTS(SELECT 1 FROM cupola_computer_sessions WHERE host_installation_id=${host} AND state IN ('preparing','awaitingSource','live','paused','stale')) OR EXISTS(SELECT 1 FROM cupola_computer_control_leases WHERE host_installation_id=${host} AND status='active')) AS value`,
      ).pipe(Effect.map((unsafeWork) => Option.getOrElse(unsafeWork, () => 0) !== 0)),
    ),
  });
});

export const layer = Layer.effect(ComputerSessionStore, make);
