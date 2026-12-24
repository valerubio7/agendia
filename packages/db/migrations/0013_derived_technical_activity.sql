-- The projection trigger UPDATEd the businesses row that guard_live_business_write had share-locked,
-- so concurrent technical events deadlocked (share -> exclusive upgrade). Derive the value on read instead.
DROP TRIGGER technical_events_project_activity ON technical_events;
DROP FUNCTION project_last_technical_activity();
CREATE INDEX technical_events_business_occurred_idx ON technical_events (business_id, occurred_at);

CREATE OR REPLACE VIEW admin_business_status AS
  SELECT b.id,b.name,b.status,b.created_at,
    (SELECT max(t.occurred_at) FROM technical_events t WHERE t.business_id=b.id) AS last_technical_activity_at,
    CASE WHEN a.active THEN 'active' ELSE 'inactive' END agent_status,
    coalesce(lower(w.state),'link_required') whatsapp_status
  FROM businesses b LEFT JOIN agent_configs a ON a.business_id=b.id
  LEFT JOIN whatsapp_connections w ON w.business_id=b.id WHERE b.deleted_at IS NULL;
