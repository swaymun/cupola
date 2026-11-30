/** crates/wonderd/src/test_support.rs Fuzz: a small deterministic generator (xorshift64*). */
const MASK = (1n << 64n) - 1n;

const SPECIAL: ReadonlyArray<string> = [
  "/",
  "?",
  "#",
  "%",
  "%2F",
  "..",
  ".",
  ":",
  "@",
  "[",
  "]",
  "\\",
  "\u{0}",
  " ",
  '"',
  "{",
  "}",
  ",",
  "\u{e9}",
  "\u{1F600}",
  "\r\n",
  "A",
  "z",
  "0",
  "-",
  "_",
  "~",
];

export class Fuzz {
  private state: bigint;

  constructor(seed: bigint) {
    this.state = seed > 1n ? seed : 1n;
  }

  /** A `u64`: every shift and the multiply wrap at 64 bits, as in Rust. */
  next(): bigint {
    this.state ^= this.state >> 12n;
    this.state = (this.state ^ (this.state << 25n)) & MASK;
    this.state ^= this.state >> 27n;
    return BigInt.asUintN(64, this.state * 0x2545_f491_4f6c_dd1dn);
  }

  below(n: number): number {
    return Number(this.next() % BigInt(Math.max(n, 1)));
  }

  /** Text biased toward the characters parsers and routers treat specially. */
  text(max: number): string {
    const count = this.below(max + 1);
    let out = "";
    for (let at = 0; at < count; at += 1) out += SPECIAL[this.below(SPECIAL.length)]!;
    return out;
  }
}
