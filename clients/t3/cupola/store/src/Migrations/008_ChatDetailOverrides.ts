/**
 * One chat's own detail choice (the phone's Show menu in a chat), overriding its provider's.
 *
 * The Rust store kept it on the chat row (`project_conversations.detail_override`, wonder-store
 * migration 0146). Chats are T3's threads here and T3's tables are not Cupola's to change, so the
 * choice is a Cupola table keyed by the thread id. A chat without a row follows its provider.
 */
import { statements } from "./statements.ts";

export default statements([
  `CREATE TABLE cupola_chat_detail_overrides (
    conversation_id TEXT PRIMARY KEY NOT NULL,
    chat_detail TEXT NOT NULL CHECK (chat_detail IN ('everything','conversation','thinking')),
    updated_at TEXT NOT NULL
  )`,
]);
