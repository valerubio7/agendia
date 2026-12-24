-- A duplicate "link WhatsApp" request must not create a second command: its admission would
-- clear the auth state of a session the first command just linked.
-- Older duplicates are marked published (superseded) so the index can be built; the newest stays.
UPDATE outbox_events o SET published_at=now(),claim_token=NULL,claimed_at=NULL
WHERE o.topic='whatsapp.link_requested' AND o.published_at IS NULL
  AND EXISTS (SELECT 1 FROM outbox_events n WHERE n.business_id=o.business_id
    AND n.topic='whatsapp.link_requested' AND n.published_at IS NULL
    AND (n.created_at,n.id)>(o.created_at,o.id));
CREATE UNIQUE INDEX outbox_events_one_pending_link_idx ON outbox_events(business_id)
  WHERE topic='whatsapp.link_requested' AND published_at IS NULL;
