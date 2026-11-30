ALTER TABLE messages
  ADD COLUMN voice_status text CHECK (voice_status IN ('pending','unheard')),
  ADD COLUMN ingress_ownership_token uuid,
  ADD CONSTRAINT voice_metadata_only CHECK (
    voice_status IS NULL
    OR (direction='inbound' AND raw_text='' AND ingress_ownership_token IS NOT NULL)
  );
CREATE INDEX messages_pending_voice ON messages(connection_id)
  WHERE voice_status='pending' AND processing_state='pending';
