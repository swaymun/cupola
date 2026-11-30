/**
 * A `vp pack` plugin: every chunk of the release is written in ASCII.
 *
 * Why. V8 keeps the source text of every loaded module for as long as the process runs (functions
 * compile lazily from it). Text that fits Latin-1 costs one byte a character; one character above
 * U+00FF anywhere in a file makes V8 hold the whole file at two bytes a character. The bundler writes
 * such characters as they are (an em dash in a message, an arrow in a table), so a handful of them
 * doubled the memory of 20 MB of source: 39.5 MB of the idle host's 99 MB heap (PERF-HOST-MEM).
 *
 * How. Each character outside ASCII becomes its `\uXXXX` escape, one per UTF-16 unit, which means the
 * same in a string, a template, a regular expression and an identifier. Where it would not, that is
 * checked, not assumed: the chunk is parsed before and after and the two programs must be the same
 * (`sameProgram`). A chunk that fails the check is left as it was and named in a build warning;
 * pack/build.ts then refuses a release with a chunk that is not ASCII (`NON_ASCII_CHUNKS` there).
 *
 * One thing a program could tell apart: a regular expression literal's `source` (and `toString()`) is
 * spelled with the escapes. It matches exactly the same strings, alone or put into another pattern.
 * The 22 such literals in this release (PERF-HOST-MEM) are all used to match, none for their text.
 */
import { parseAst } from "vite-plus";

const NON_ASCII = /[^\x00-\x7f]/g;

export const isAscii = (text: string): boolean => text.search(NON_ASCII) === -1;

/** `text` with every UTF-16 unit above U+007F as `\uXXXX`. */
export const escapeNonAscii = (text: string): string =>
  text.replace(NON_ASCII, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Where a node sits in the source: never part of what a program means. */
const POSITION = new Set(["start", "end", "loc", "range"]);

type Tree = { readonly [key: string]: unknown };
const isTree = (value: unknown): value is Tree => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether the program `after` means what `before` does, given that `after` is `escapeNonAscii` of
 * `before`'s text: undefined when it does, else where the first difference is. Both are ESTree
 * programs (`parseAst`).
 *
 * Spelling is ignored only where the language ignores it: a literal's `raw` text and an untagged
 * template's raw text. It is not ignored where a program can read it: a tagged template receives its
 * raw text (`String.raw`), so that must be unchanged. A regular expression and a directive are
 * compared as text, which the escape rewrites: the escaped pattern matches the same strings (with and
 * without the `u` and `v` flags; only its `source` is spelled differently), and only `"use strict"`,
 * which is ASCII, means anything as a directive.
 */
export function sameProgram(before: unknown, after: unknown, path = "program", tagged = false): string | undefined {
  if (Array.isArray(before) || Array.isArray(after)) {
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return `${path}: a different list`;
    for (let index = 0; index < before.length; index += 1) {
      const found = sameProgram(before[index], after[index], `${path}[${index}]`, tagged);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isTree(before) || !isTree(after)) return Object.is(before, after) ? undefined : `${path}: ${String(before)} became ${String(after)}`;
  if (before["type"] !== after["type"]) return `${path}: ${String(before["type"])} became ${String(after["type"])}`;
  const type = before["type"];
  const at = typeof type === "string" && typeof before["start"] === "number" ? `${path} (${type} at ${before["start"]})` : path;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (POSITION.has(key)) continue;
    const was = before[key];
    const is = after[key];
    if (type === "Literal" && key === "raw") continue;
    if (type === "Literal" && key === "regex" && isTree(was) && isTree(is)) {
      if (was["flags"] !== is["flags"] || is["pattern"] !== escapeNonAscii(String(was["pattern"]))) return `${at}: a different regular expression`;
      continue;
    }
    if (key === "directive" && typeof was === "string") {
      if (is !== escapeNonAscii(was)) return `${at}: a different directive`;
      continue;
    }
    if (type === "TemplateElement" && key === "value" && isTree(was) && isTree(is)) {
      if (was["cooked"] !== is["cooked"]) return `${at}: a template's text changed`;
      if (tagged && was["raw"] !== is["raw"]) return `${at}: a tagged template holds text outside ASCII, and its tag can read the raw text`;
      continue;
    }
    const found = sameProgram(was, is, `${path}.${key}`, type === "TaggedTemplateExpression" ? key === "quasi" : tagged && type === "TemplateLiteral" && key === "quasis");
    if (found !== undefined) return found;
  }
  return undefined;
}

export interface AsciiResult {
  /** The chunk in ASCII, or undefined when it already was or could not be made so. */
  readonly code: string | undefined;
  /** Why a chunk with characters outside ASCII was left as it was. */
  readonly refused?: string;
}

/** One chunk's text in ASCII, checked to be the same program. */
export function asciiChunk(code: string): AsciiResult {
  if (isAscii(code)) return { code: undefined };
  const escaped = escapeNonAscii(code);
  let after: unknown;
  try {
    after = parseAst(escaped);
  } catch (error) {
    return { code: undefined, refused: `the escaped text does not parse: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  }
  const difference = sameProgram(parseAst(code), after);
  return difference === undefined ? { code: escaped } : { code: undefined, refused: difference };
}

interface OutputFile {
  readonly type: string;
  readonly fileName: string;
  code?: string;
}

/**
 * The plugin. It works on the finished chunks (`generateBundle`), after every other step: the bundler
 * prints a chunk again after `renderChunk`, which turns the escapes back into characters.
 */
export function asciiChunks() {
  return {
    name: "cupola:ascii-chunks",
    generateBundle(this: { warn(message: string): void }, _options: unknown, bundle: Record<string, OutputFile>) {
      for (const file of Object.values(bundle)) {
        if (file.type !== "chunk" || file.code === undefined) continue;
        const result = asciiChunk(file.code);
        if (result.refused !== undefined) {
          this.warn(`${file.fileName} keeps characters outside ASCII (V8 will hold its source at two bytes a character): ${result.refused}`);
        }
        if (result.code !== undefined) file.code = result.code;
      }
    },
  };
}
