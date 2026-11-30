/**
 * crates/wonderd/src/triage_redaction.rs (mod triage_redaction_tests) and the redaction tests of
 * crates/wonderd/src/logging.rs, each under its Rust name. The logging tests that write files
 * (`records_written_at_once_stay_one_per_line_through_rotation`,
 * `pairing_verification_cannot_be_recovered_from_logs`) test the Rust `JsonlLogger`, not ported here.
 */
import { Serde } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  type JsonValue,
  MAX_LINE,
  MAX_LOG_LINE_CHARS,
  mentionsDevice,
  redact,
  redactLogLine,
  Redactor,
  type Stage,
  withDisabledStage,
} from "../src/redaction.ts";

const redactor = (): Redactor =>
  new Redactor(
    // Not under /home or /Users, so only the known folder can catch it.
    "/data/maria",
    ["maria-mbp", "Marias-MacBook-Pro"],
    ["Maria's iPhone 15"],
  );

/** Realistic host log lines, each carrying one kind of private value; the second is what must not survive. */
const LEAKS: ReadonlyArray<readonly [string, string]> = [
  [
    "2026-11-01 09:14:02.118 -0700 Authorization: Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0 rejected for /api/v1/rpc",
    "9f8e7d6c5b4a39281706f5e4d3c2b1a0",
  ],
  [
    "2026-11-01 09:14:02.118 -0700 loopback capability=Zx83kQ_pL0aW1sD9fGh2JkLmNb4VcXz7 mismatch",
    "Zx83kQ_pL0aW1sD9fGh2JkLmNb4VcXz7",
  ],
  ['2026-11-01 09:14:02.118 -0700 config {"apiKey":"abc123def456","tunnel":"tailscale"}', "abc123def456"],
  [
    "2026-11-01 09:15:40.002 -0700 Offered https://maria-mbp.tail1a2b3.ts.net/pair#Qm9ndXNQYWlyaW5nU2VjcmV0MTIzNDU2Nzg5MA",
    "Qm9ndXNQYWlyaW5nU2VjcmV0",
  ],
  ["2026-11-01 09:15:40.002 -0700 Offered https://192.168.1.20:3778/pair#a1b2c3", "a1b2c3"],
  ["2026-11-01 09:15:41.500 -0700 Tailscale route ready at https://maria-mbp.tail1a2b3.ts.net", "tail1a2b3"],
  ["2026-11-01 09:16:00.001 -0700 Serving at http://100.101.102.103:3777", "100.101.102.103"],
  ["2026-11-01 09:16:00.002 -0700 Home network listening on 192.168.1.20:3778 and 10.0.0.7:3778", "192.168.1.20"],
  ["2026-11-01 09:16:00.003 -0700 Tailscale peer fd7a:115c:a1e0::1234:5678 unreachable", "fd7a:115c:a1e0"],
  ["2026-11-01 09:16:00.004 -0700 Public address 203.0.113.9 seen by STUN", "203.0.113.9"],
  ["2026-11-01 09:17:12.310 -0700 Cupola host 0.1.0 starting (pid 4121, data /home/maria/.cupola)", "/home/maria"],
  ["2026-11-01 09:17:12.310 -0700 Cupola host 0.1.0 starting (pid 4121, data /data/maria/.cupola)", "/data/maria"],
  ["2026-11-01 09:18:31.500 -0700 name conflict on Marias-MacBook-Pro, retrying", "Marias-MacBook-Pro"],
  ["2026-11-01 09:17:12.311 -0700 codex at /Users/maria/Library/Application Support/Codex/bin/codex failed", "/Users/maria"],
  [
    String.raw`2026-11-01 09:17:12.312 -0700 helper C:\Users\Maria\AppData\Local\Cupola\computer-helper.exe exited`,
    String.raw`Users\Maria`,
  ],
  ["2026-11-01 09:18:30.700 -0700 Device Maria's iPhone 15 connected over relay", "Maria's iPhone 15"],
  ["2026-11-01 09:18:31.000 -0700 mDNS announce Marias-MacBook-Pro.local", "Marias-MacBook-Pro"],
  ["2026-11-01 09:18:32.000 -0700 Signed in as maria@example.com", "maria@example.com"],
  ["2026-11-01 09:18:33.000 -0700 revoked device 0b6f2f1e-5f7c-4f0a-9d52-3c1d2f7a9e10", "0b6f2f1e-5f7c-4f0a-9d52-3c1d2f7a9e10"],
  [
    '2026-11-01 09:19:00.000 -0700 turn failed {"type":"agentMessage","text":"Here is the password for the staging db hunter2"}',
    "hunter2",
  ],
  ["2026-11-01 09:19:01.000 -0700 request https://api.example.com/v1/models?api_key=SECRETQUERY&x=1 failed", "SECRETQUERY"],
  ["2026-11-01 09:19:01.500 -0700 callback https://relay.example.com?code=PRIVATECODE&state=x failed", "PRIVATECODE"],
  ["2026-11-01 09:19:01.600 -0700 callback https://relay.example.com#frag=PRIVATEFRAG failed", "PRIVATEFRAG"],
  [
    '2026-11-01 09:19:04.000 -0700 tool call {"name":"shell","arguments":{"cmd":"cat ~/notes","env":{"NOTE":"NESTEDARG"}}}',
    "NESTEDARG",
  ],
  [
    '2026-11-01 09:19:05.000 -0700 turn {"content":[{"type":"text","value":"ARRAYBODY"},"second \\"quoted\\" ARRAYTAIL"],"state":"done"}',
    "ARRAYBODY",
  ],
  ['2026-11-01 09:19:05.500 -0700 turn {"input":{"a":["CUTOFFVALUE', "CUTOFFVALUE"],
  [
    "2026-11-01 09:19:02.000 -0700 sign-in used key sk-proj-AbCdEfGhIjKlMnOpQrStUv and ghp_AbCdEfGhIjKlMnOpQrStUvWx",
    "AbCdEfGhIjKlMnOp",
  ],
  [
    "2026-11-01 09:19:03.000 -0700 host key pin 3q2-7wEfT9zYpV1sR4uHn8LdKcM0bXaJgQiNoPtUyWk",
    "3q2-7wEfT9zYpV1sR4uHn8LdKcM0bXaJgQiNoPtUyWk",
  ],
];

const chars = (text: string): number => [...text].length;

describe("triage_redaction", () => {
  it("realistic_log_lines_lose_every_private_value", () => {
    const scrubber = redactor();
    for (const [line, leak] of LEAKS) {
      const scrubbed = scrubber.scrub(line);
      assert.isFalse(scrubbed.includes(leak), `\`${leak}\` survived in: ${scrubbed}\n(from: ${line})`);
    }
  });

  it("scrubbed_lines_keep_what_a_diagnosis_needs", () => {
    const scrubber = redactor();
    const scrub = (line: string): string => scrubber.scrub(line);
    assert.strictEqual(
      scrub("2026-11-01 09:17:12.310 -0700 Cupola host 0.1.0 starting (pid 4121, data /home/maria/.cupola)"),
      "2026-11-01 09:17:12.310 -0700 Cupola host 0.1.0 starting (pid 4121, data ~/.cupola)",
    );
    assert.strictEqual(scrub("Serving at http://100.101.102.103:3777"), "Serving at http://<tailscale-ip>:3777");
    assert.strictEqual(
      scrub("listening on 192.168.1.20:3778, 172.20.0.5 and 127.0.0.1:3777"),
      "listening on <lan-ip>:3778, <lan-ip> and 127.0.0.1:3777",
    );
    assert.strictEqual(scrub("peer 203.0.113.9"), "peer <ip>");
    assert.strictEqual(scrub("Offered https://maria-mbp.tail1a2b3.ts.net/pair#Qm9ndXNQYWly"), "Offered <pairing-link>");
    assert.strictEqual(scrub("Device Maria's iPhone 15 connected"), "Device <device-name> connected");
    assert.strictEqual(
      scrub("Tailscale route ready at https://maria-mbp.tail1a2b3.ts.net"),
      "Tailscale route ready at https://<hostname>",
    );
    assert.strictEqual(
      scrub("The host stopped unexpectedly (exit status: 101); restarting it in 1.0 s"),
      "The host stopped unexpectedly (exit status: 101); restarting it in 1.0 s",
    );
    assert.strictEqual(
      scrub("12:30:45 std::io::Error at [::1]:3777 and fe80::1%en0 down"),
      "12:30:45 std::io::Error at [::1]:3777 and <lan-ip> down",
    );
    assert.strictEqual(scrub("Authorization: Bearer abcdef0123456789"), "Authorization: Bearer <secret>");
    assert.strictEqual(scrub("sent Bearer abcdef0123456789 upstream"), "sent Bearer <secret> upstream");
    assert.strictEqual(scrub('{"token":"abcd1234","state":"ready"}'), '{"token":"<secret>","state":"ready"}');
  });

  it("structured_conversation_fields_go_whole_and_json_stays_valid", () => {
    const scrub = (line: string): string => redactor().scrub(line);
    assert.strictEqual(
      scrub('{"arguments":{"cmd":"ls","env":{"A":"b"}},"state":"done"}'),
      '{"arguments":"<omitted>","state":"done"}',
    );
    assert.strictEqual(scrub('{"content":[{"text":"hi"},"a \\"b\\" c"],"n":1}'), '{"content":"<omitted>","n":1}');
    // Numbers and booleans carry no conversation.
    assert.strictEqual(scrub('{"output":0,"input":null}'), '{"output":0,"input":null}');
  });

  it("urls_without_a_path_lose_their_query_and_fragment", () => {
    const scrub = (line: string): string => redactor().scrub(line);
    assert.strictEqual(
      scrub("callback https://relay.example.com?code=PRIVATECODE&state=x failed"),
      "callback https://relay.example.com?<redacted> failed",
    );
    assert.strictEqual(scrub("callback https://relay.example.com#frag=PRIVATEFRAG failed"), "callback <pairing-link> failed");
  });

  it("device_lines_are_recognised_without_a_name_list", () => {
    for (const line of [
      "Device Maria's iPhone 15 connected over relay",
      "paired Sam’s phone",
      "label=Kitchen iPad accepted",
      "Kitchen connected from 192.168.1.44",
      "Kitchen reached the host at fe80::1c2d:3e4f:5a6b:7c8d%en0",
      "Bedroom disconnected",
    ]) {
      assert.isTrue(mentionsDevice(line), line);
    }
    for (const line of ["The host stopped unexpectedly (signal: 11); restarting it in 1.0 s", "it's ready; that's fine"]) {
      assert.isFalse(mentionsDevice(line), line);
    }
  });

  it("whole_values_are_scrubbed_but_keys_stay", () => {
    const value = redactor().scrubValue({
      lines: ["listening on 192.168.1.20:3778"],
      nested: { detail: "opened /Users/maria/Code/app", count: 3 },
    }) as { lines: ReadonlyArray<JsonValue>; nested: { detail: JsonValue; count: JsonValue } };
    assert.strictEqual(value.lines[0], "listening on <lan-ip>:3778");
    assert.strictEqual(value.nested.detail, "opened ~/Code/app");
    assert.strictEqual(value.nested.count, 3);
    assert.deepStrictEqual(redactor().scrubValue({ arguments: { cmd: "ls" }, content: ["a"], n: 2 }), {
      arguments: "<omitted>",
      content: "<omitted>",
      n: 2,
    });
  });

  // Each stage earns its place: with it switched off, a line in the table above (or a long line) gets through.
  it("every_redaction_stage_is_needed", () => {
    const long = "x ".repeat(500);
    const stages: ReadonlyArray<Stage> = [
      "links",
      "secrets",
      "conversation",
      "home-folder",
      "user-folders",
      "addresses",
      "mesh-hostnames",
      "computer-names",
      "phone-names",
      "emails",
      "line-length",
    ];
    for (const stage of stages) {
      const leaked = withDisabledStage(stage, () => {
        const scrubber = redactor();
        return (
          LEAKS.some(([line, leak]) => scrubber.scrub(line).includes(leak)) || chars(scrubber.scrub(long)) > MAX_LINE + 20
        );
      });
      assert.isTrue(leaked, `switching off \`${stage}\` leaks nothing: the stage is dead weight`);
    }
  });

  it("long_lines_are_cut", () => {
    const scrubbed = redactor().scrub("x ".repeat(500));
    assert.isTrue(chars(scrubbed) < MAX_LINE + 20, String(scrubbed.length));
    assert.isTrue(scrubbed.endsWith("[truncated]"));
  });

  it("short_names_are_not_treated_as_secrets_or_devices", () => {
    // Two-letter names would erase ordinary words.
    const scrubber = new Redactor(undefined, ["ab"], ["me"]);
    assert.strictEqual(scrubber.scrub("able to name me"), "able to name me");
  });
});

describe("logging", () => {
  it("redacts_sensitive_nested_fields", () => {
    const parsed = Serde.parse('{"deviceId":"device-1","sessionToken":"secret","nested":[{"privateKeyJwk":"secret"}]}');
    assert.isTrue(Result.isSuccess(parsed));
    const value = redact(Result.isSuccess(parsed) ? parsed.success : null) as {
      deviceId: unknown;
      sessionToken: unknown;
      nested: ReadonlyArray<{ privateKeyJwk: unknown }>;
    };
    assert.strictEqual(value.deviceId, "device-1");
    assert.strictEqual(value.sessionToken, "[REDACTED]");
    assert.strictEqual(value.nested[0]?.privateKeyJwk, "[REDACTED]");
  });

  it("redacts_log_lines_for_a_phone", () => {
    const json = redactLogLine('{"event":"x","sessionToken":"hunter2","nested":{"password":"p"}}');
    assert.isTrue(!json.includes("hunter2") && !json.includes('"p"'), json);
    assert.isTrue(json.includes('"event":"x"'));
    assert.strictEqual(redactLogLine("retry token=abc123 id=7 password=x&ok=1"), "retry token=[REDACTED] id=7 password=[REDACTED]&ok=1");
    assert.strictEqual(redactLogLine("open https://h/#secret=zz"), "[REDACTED]");
    assert.strictEqual(redactLogLine("Authorization: Bearer abc"), "[REDACTED]");
    assert.strictEqual(redactLogLine("plain line\r\n"), "plain line");
    const long = redactLogLine("x".repeat(5000));
    assert.strictEqual(chars(long), MAX_LOG_LINE_CHARS + 1);
  });
});
