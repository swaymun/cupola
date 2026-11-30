// @effect-diagnostics nodeBuiltinImport:off -- reads the contract's vectors from the repository.
/**
 * The contract's test vectors (tests/fixtures/t3-socket, described in
 * docs/protocol/RPC.md "T3 socket": "Test vectors"). The host's and the phone's tests read the
 * same files.
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import type { Table } from "../src/allowList.ts";

export const VECTORS_DIR = NodePath.resolve(
  import.meta.dirname,
  "../../../../../../tests/fixtures/t3-socket",
);

const load = <T>(name: string): T => JSON.parse(NodeFs.readFileSync(NodePath.join(VECTORS_DIR, name), "utf8")) as T;

export interface WireError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}
export type Expect = { readonly forward: string } | { readonly error: WireError };

export interface AllowListFile {
  readonly contractsCommit: string;
  readonly approvalHeader: string;
  readonly kinds: Readonly<
    Record<
      Table,
      {
        readonly groups: Readonly<Record<string, ReadonlyArray<string>>>;
        readonly commands: ReadonlyArray<string>;
        readonly signedCommands: ReadonlyArray<string>;
      }
    >
  >;
  readonly browserRefusedByDesign: {
    readonly tags: Readonly<Record<string, string>>;
    readonly commands: Readonly<Record<string, string>>;
  };
}

export interface RequestVector {
  readonly name: string;
  readonly deviceKind: Table;
  readonly frame: string;
  readonly expect: Expect;
}

export interface ApprovalVector {
  readonly name: string;
  readonly deviceKind: Table;
  readonly frame?: string;
  readonly sequence?: ReadonlyArray<string>;
  readonly steps?: {
    readonly canonicalBody: string;
    readonly bodySha256: string;
    readonly target: string;
    readonly transcriptHex: string;
  };
  readonly expect: Expect | ReadonlyArray<Expect>;
}

export interface ApprovalFile {
  readonly context: {
    readonly deviceId: string;
    readonly sessionBinding: string;
    readonly hostInstallationId: string;
    readonly nowMs: number;
    readonly publicKeyX963Hex: string;
  };
  readonly vectors: ReadonlyArray<ApprovalVector>;
}

export interface LimitVector {
  readonly name: string;
  readonly deviceKind?: Table;
  readonly build?: {
    readonly template: string;
    readonly fill: string;
    readonly frameBytes: number;
    readonly partBytes: number;
  };
  readonly t3FrameBytes?: number;
  readonly expect: {
    readonly forward?: string | null;
    readonly sendAnswers?: ReadonlyArray<WireError | Record<string, never>>;
    readonly socketStaysOpen?: boolean;
    readonly partBytes?: ReadonlyArray<number>;
    readonly more?: ReadonlyArray<boolean>;
    readonly notifications?: ReadonlyArray<unknown>;
  };
}

export interface LimitsFile {
  readonly maxInboundFrameBytes: number;
  readonly maxOutboundFrameBytes: number;
  readonly outboundPartBytes: number;
  readonly vectors: ReadonlyArray<LimitVector>;
}

interface JsonRpc {
  readonly jsonrpc: string;
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: WireError;
}

/** One step of a scripted connection: client to host, host to client, or the host's socket to T3. */
export type Step =
  | { readonly c: JsonRpc; readonly abridged?: boolean }
  | { readonly h: JsonRpc; readonly abridged?: boolean }
  | { readonly t3: "out"; readonly upgrade: string }
  | { readonly t3: "out"; readonly frame: string }
  | { readonly t3: "out"; readonly close: number }
  | { readonly t3: "out"; readonly http: string }
  | { readonly t3: "in"; readonly frame: string }
  | { readonly t3: "in"; readonly drop: true };

export interface ScriptFile {
  readonly deviceKind: Table;
  readonly steps: ReadonlyArray<Step>;
}

export const allowList = (): AllowListFile => load("allow-list.json");
export const requests = (): ReadonlyArray<RequestVector> =>
  load<{ readonly vectors: ReadonlyArray<RequestVector> }>("requests.json").vectors;
export const approval = (): ApprovalFile => load("approval.json");
export const limits = (): LimitsFile => load("limits.json");
export const stream = (): ScriptFile => load("stream.json");
export const interrupt = (): ScriptFile => load("interrupt.json");
