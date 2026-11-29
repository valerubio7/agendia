ALTER TABLE messages
  ADD COLUMN voice_status text CHECK (voice_status IN ('pending','unheard')),
  ADD COLUMN voice_ownership_token uuid,
  ADD CONSTRAINT voice_metadata_only CHECK (
    (voice_status IS NULL AND voice_ownership_token IS NULL)
    OR (voice_status IS NOT NULL AND direction='inbound' AND raw_text=''
      AND (voice_status='pending' OR voice_ownership_token IS NULL))
  );
CREATE INDEX messages_pending_voice ON messages(connection_id)
  WHERE voice_status='pending' AND processing_state='pending';
