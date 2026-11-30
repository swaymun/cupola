Owns the phone's Live Activity and Dynamic Island rows this computer reports to the push Worker.
Ported from `crates/wonderd/src/live_activity.rs` (and the signed-action check it calls in `lib.rs`);
see ../../../PORTING.md. Verify with `bash clients/t3/check.sh` against `tests/oracle/live-activity/`.

| File | Rust source | What |
| --- | --- | --- |
| `src/tracker.ts` | `Phase`, `Row`, `Desktop`, `Aggregate`, `Inputs`, `Tracker`, `ReportRow`, `shorten`, `ended_phase` | The aggregate and its rows. Pure. |
| `src/hub.ts` | `Hub`, `Reported` | The state the desktop watcher, the loop and the route share (`LiveActivityHub`), and `Notify` (tokio's). |
| `src/chatActivity.ts` | the store's chat queries | `ChatActivity`: what the module reads about chats. See "The seam". |
| `src/report.ts` | `read_inputs`, `evaluate`, `send`, `deliver`, `report`, `spawn` | The loop and the reports to the Worker. |
| `src/register.ts` | `Registration`, `register` (the signed action check is relay's `@cupola/module-relay/signedAction`) | `POST /api/v1/push/live-activity`. |

`layer` serves the route and runs the loop for the host's lifetime. `layerWith({ chats, hub, loop })`
takes another `ChatActivity` layer, a `Hub` to share, or no loop (tests).

## The seam: `ChatActivity`

In the Rust host the loop read chats from the store (`visible_conversations`, `owned_activity`,
`muted_notification_conversations`, `chat_notification_level`, `owning_project_conversation`,
`live_activity_thread_label`) and woke on every host event (`state.events.subscribe()`). In the fork
T3 owns chats, and the same facts come from T3's shell stream, the subscriber that also feeds push.
PORT-PUSH had not built that subscriber when this module was ported, so the interface lives here:

- `ChatActivity` has one member per Rust query (each names it), plus `changes`, the stream of host
  events that wakes the loop (the loop ends when it ends, as on a closed broadcast).
- `layerNone` is what the server runs until the T3-backed layer exists: no chats, no wakes;
  `newestOwnedOutcome` / `latestOwnedOutcome` read the ported store (`LiveActivityStore`,
  `message_state` events in `cupola_events`). With no chats the loop reports an empty row list to
  each registration once, as the Rust host does with no work.
- Whoever builds the subscriber provides `layerWith({ chats })` and calls `Hub.desktopReading`
  (`external_push`) and `Hub.notificationPolicyChanged` (the push settings route) on the hub.

## Differences from Rust

- **`fetch` instead of reqwest** (Effect's `FetchHttpClient`, `redirect: "manual"`, 15 s for the whole
  exchange). A redirect is retried, as reqwest's `Policy::none()` answer was.
- **The loop's `select!`** picks a stored wake first, then an event, then the tick (tokio picks among
  ready branches at random); a branch not taken stays ready for the next turn.
- **A `disabled` milestone** is recorded when notifications are off, so the loop test waits for the
  loop to have looked instead of sleeping 100 ms. Milestones are recorded only with
  `new Hub({ milestones: true })`; the Rust host has them only in its test build.

## Known Rust quirks (ported as is)

- The owner at the computer (no device) gets axum's 500 "Missing request extension" before the body
  is read (oracle record 30).
- `dismissed` / `foreground` with a token, and `ended` without one, are a bare 400 before the
  signature is checked; an unknown kind is too.
- A `Registration` with an unknown field is refused (422, `x: Unknown field`).
  `test/registration-serde.cases.jsonl` records what serde read and refused, with each status; the
  schema is held to the same, except `issuedAtMs` written as `1e3` or `-0`, which it reads.

## Rust tests

All 18 tests of `crates/wonderd/src/live_activity_tests.rs` are translated under their Rust names
(`live_activity.rs` has no inline tests; the one test of `crates/wonder-store/src/live_activity.rs`
is the store's, in `cupola/store/test/liveActivity.test.ts`). The chats of the Rust fixtures
(`ingestion::tests::fixture`, `projects::tests::handoff_fixture`) are a `FakeChats` behind the seam
that answers what the Rust store's queries answered; registrations, routes, nonces and outcomes are
the real store's.

| Rust test | Where |
| --- | --- |
| `stretch_start_is_first_observation_and_survives_updates` | `test/tracker.test.ts` |
| `counts_partition_work_and_deduplicate_attention_across_sources` | `test/tracker.test.ts` |
| `aggregate_follows_each_status_transition` | `test/tracker.test.ts` |
| `a_vanished_desktop_thread_is_held_for_one_reading` | `test/tracker.test.ts` |
| `rows_rank_cap_and_linger_for_the_report` | `test/tracker.test.ts` |
| `report_rows_cut_long_names` | `test/tracker.test.ts` |
| `the_final_state_keeps_the_rows_that_just_ended` | `test/tracker.test.ts` |
| `an_ended_thread_without_an_outcome_is_not_done` | `test/tracker.test.ts` |
| `saved_work_counts_all_owned_providers_once_each` | `test/report.test.ts` (the providers' message rows are the seam's `ownedActivity`) |
| `child_questions_follow_the_visible_parent_conversation` | `test/report.test.ts` |
| `host_reports_each_owned_transition_as_its_chat_row` | `test/report.test.ts` |
| `chat_notification_levels_gate_live_activity_without_losing_requests` | `test/report.test.ts` |
| `desktop_work_is_a_row_and_the_worker_can_ask_for_another_report` | `test/report.test.ts` |
| `failed_reports_back_off_and_a_phone_without_a_card_is_asked_again_later` | `test/report.test.ts` |
| `every_phone_registration_gets_its_own_routes` | `test/report.test.ts` |
| `the_loop_reports_the_end_within_seconds_of_the_turn` | `test/loop.test.ts` (waits for the Worker's report instead of polling) |
| `terminal_submission_is_not_starved_by_sustained_events` | `test/loop.test.ts` |
| `phones_forward_their_card_state_with_a_signed_action_over_their_pairing` | `test/register.test.ts` |

`test/register.test.ts` also checks the body against 28 answers of real serde_json
(`test/registration-serde.cases.jsonl`: printed by a scratch crate outside the repository with the
struct copied from `live_activity.rs` and the host's serde 1.0.229, serde_json 1.0.151 and
serde_path_to_error 0.1.20; never write a line by hand) and the hash of the signed body.

    pnpm --filter ./cupola/modules/live-activity run test    # from clients/t3, with the pinned toolchain
