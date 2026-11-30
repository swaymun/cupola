-- A chat the owner settled: done for now, kept in Chats under Settled.
-- NULL = not settled. Cleared by an explicit unsettle, a pin, or a
-- compare-and-set clear when work is seen; activity after it (a later
-- last_activity_at) un-settles it on read without a write.
ALTER TABLE project_conversations ADD COLUMN settled_at TEXT;
CREATE INDEX project_conversation_settled
  ON project_conversations(project_id, settled_at DESC, conversation_id)
  WHERE settled_at IS NOT NULL;
