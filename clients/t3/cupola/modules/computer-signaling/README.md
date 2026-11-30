# computer-signaling

WebRTC signaling for a computer view: poll (the helper's offer and candidates, and the shared
clipboard), answer, candidate, close. The host has no WebRTC of its own; it relays between the
phone and the helper that `computer-sessions` supervises. Ported from
`crates/wonderd/src/computer_sessions.rs` (`signal_poll`, `signal_answer`, `signal_candidate`,
`signal_close`); the signaling state and the helper commands are `@cupola/module-computer-sessions`'s
(`SignalingState`, `Supervisor`), and this module serves the four routes over that module's state.

## Verify

    bash clients/t3/check.sh
    clients/t3/cupola/oracle-replay/oracle-replay --target ts --only computer-signaling

The oracle (`tests/oracle/computer-signaling/offer-answer-close.jsonl`) replays with no accepted
differences. `test/` holds the signaling tests of the Rust `supervisor_tests`, each under its Rust name.

## Known Rust quirks (ported as they are)

- A poll for a view whose helper is gone, or whose session is `ended`, `failed` or `unavailable`, answers 404 with no body.
- A second identical answer is `{"accepted": true, "duplicate": true}`; the first is `{"accepted": true}` with no `duplicate`.
- A Tailscale candidate's local preference is lowered to zero in both directions (`tailscaleLast`).
