// @effect-diagnostics nodeBuiltinImport:off -- reads the host log file from its end.
/**
 * `cupola logs`: the host log's newest lines, and `--follow` (crates/wonderd/src/headless/main.rs
 * `logs`, `log_tail`, `follow_log`, `last_lines`, `Utf8Carry`).
 */
import * as NodeFS from "node:fs";

/** The most `logs` reads to find its last lines: the host log is never rotated (LOG_TAIL_BYTES). */
export const LOG_TAIL_BYTES = 4 << 20;

/** Rust `str::lines`: split on `\n`, one `\r` before it dropped, no line after a final newline. */
function rustLines(text: string): Array<string> {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** crates/wonderd/src/headless/main.rs last_lines: the last `count` lines, oldest first. */
export function lastLines(text: string, count: number): Array<string> {
  const lines = rustLines(text);
  return lines.slice(Math.max(0, lines.length - count));
}

/**
 * crates/wonderd/src/headless/main.rs log_tail: the last `count` lines, read from the end (at
 * most `LOG_TAIL_BYTES`), and the byte offset that reading stopped at. Throws the file's error
 * (ENOENT when there is no log yet).
 */
export function logTail(path: string, count: number, limit: number = LOG_TAIL_BYTES): { lines: Array<string>; offset: number } {
  const file = NodeFS.openSync(path, "r");
  try {
    const end = NodeFS.fstatSync(file).size;
    let start = end;
    let tail = Buffer.alloc(0);
    const newlines = (bytes: Buffer): number => {
      let found = 0;
      for (const byte of bytes) if (byte === 0x0a) found += 1;
      return found;
    };
    while (start > 0 && end - start < limit && newlines(tail) <= count) {
      const step = Math.min(64 * 1024, start, limit - (end - start));
      start -= step;
      const chunk = Buffer.alloc(step);
      NodeFS.readSync(file, chunk, 0, step, start);
      tail = Buffer.concat([chunk, tail]);
    }
    // A read that starts mid-file drops the line it cut.
    let whole = tail;
    if (start > 0) {
      const at = tail.indexOf(0x0a);
      whole = at < 0 ? Buffer.alloc(0) : tail.subarray(at + 1);
    }
    return { lines: lastLines(new TextDecoder("utf-8").decode(whole), count), offset: end };
  } finally {
    NodeFS.closeSync(file);
  }
}

/**
 * crates/wonderd/src/headless/main.rs Utf8Carry: decodes UTF-8 across reads; a character split
 * between two reads waits for its last byte, a byte that can never be text prints as U+FFFD.
 */
export class Utf8Carry {
  readonly #decoder = new TextDecoder("utf-8");

  decode(chunk: Uint8Array): string {
    return this.#decoder.decode(chunk, { stream: true });
  }
}

/**
 * crates/wonderd/src/headless/main.rs follow_log: what was appended since `state.offset`,
 * starting again from the top only when the file got shorter. A missing file prints nothing.
 */
export function followLog(path: string, state: { offset: number; carry: Utf8Carry }, write: (text: string) => void): void {
  let file: number;
  try {
    file = NodeFS.openSync(path, "r");
  } catch {
    return;
  }
  try {
    const length = NodeFS.fstatSync(file).size;
    if (length < state.offset) {
      state.offset = 0;
      state.carry = new Utf8Carry();
    }
    if (length === state.offset) return;
    // Bounded per poll; the rest arrives on the next one.
    const size = Math.min(length - state.offset, LOG_TAIL_BYTES);
    const chunk = Buffer.alloc(size);
    const read = NodeFS.readSync(file, chunk, 0, size, state.offset);
    state.offset += read;
    write(state.carry.decode(chunk.subarray(0, read)));
  } finally {
    NodeFS.closeSync(file);
  }
}
