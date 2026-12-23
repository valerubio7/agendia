-- Per-source-IP admission checked BEFORE the global budgets, so one source cannot exhaust
-- the shared login/registration budget for everyone. Owner-only table, like the other throttles.
CREATE TABLE source_throttle (
  scope text NOT NULL CHECK (scope IN ('login','registration')),
  source_hash text NOT NULL CHECK (source_hash ~ '^[a-f0-9]{64}$'),
  attempts integer NOT NULL CHECK (attempts >= 1),
  resets_at timestamptz NOT NULL,
  PRIMARY KEY (scope, source_hash)
);
CREATE INDEX source_throttle_expiry ON source_throttle(resets_at);
REVOKE ALL ON source_throttle FROM PUBLIC;

DROP FUNCTION admit_login(text);
DROP FUNCTION admit_registration();

CREATE FUNCTION admit_source(_scope text, _source text, _limit integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE instant timestamptz := clock_timestamp(); used integer;
BEGIN
  IF _source IS NULL OR _source !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
  -- Bounded cleanup keeps arbitrary source churn from growing the table.
  DELETE FROM source_throttle WHERE (scope, source_hash) IN (
    SELECT scope, source_hash FROM source_throttle WHERE resets_at <= instant ORDER BY resets_at LIMIT 128);
  INSERT INTO source_throttle VALUES (_scope, _source, 1, instant + interval '1 minute')
  ON CONFLICT (scope, source_hash) DO UPDATE SET
    attempts=CASE WHEN source_throttle.resets_at <= instant THEN 1 ELSE source_throttle.attempts+1 END,
    resets_at=CASE WHEN source_throttle.resets_at <= instant THEN instant + interval '1 minute' ELSE source_throttle.resets_at END
  WHERE source_throttle.resets_at <= instant OR source_throttle.attempts < _limit
  RETURNING attempts INTO used;
  RETURN used IS NOT NULL;
END $$;

CREATE FUNCTION admit_login(account_key text, source_key text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  budget login_throttle_global%ROWTYPE;
  instant timestamptz;
  used integer;
BEGIN
  IF account_key IS NULL OR account_key !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
  -- Per-source bucket first: a denied source never charges the global budget or allocates account rows.
  IF NOT admit_source('login', source_key, 60) THEN RETURN false; END IF;
  SELECT * INTO STRICT budget FROM login_throttle_global WHERE singleton FOR UPDATE;
  instant := clock_timestamp();
  DELETE FROM login_throttle_accounts WHERE account_hash IN (
    SELECT account_hash FROM login_throttle_accounts WHERE resets_at <= instant
    ORDER BY resets_at LIMIT 128
  );
  IF budget.resets_at <= instant THEN
    budget.attempts := 0;
    budget.resets_at := instant + interval '1 minute';
  END IF;
  IF budget.attempts >= 120 THEN RETURN false; END IF;
  UPDATE login_throttle_global SET attempts=budget.attempts+1, resets_at=budget.resets_at WHERE singleton;
  INSERT INTO login_throttle_accounts VALUES (account_key, 1, instant + interval '15 minutes')
  ON CONFLICT (account_hash) DO UPDATE SET
    attempts=CASE WHEN login_throttle_accounts.resets_at <= instant THEN 1 ELSE login_throttle_accounts.attempts+1 END,
    resets_at=CASE WHEN login_throttle_accounts.resets_at <= instant THEN instant + interval '15 minutes' ELSE login_throttle_accounts.resets_at END
  WHERE login_throttle_accounts.resets_at <= instant OR login_throttle_accounts.attempts < 20
  RETURNING attempts INTO used;
  RETURN used IS NOT NULL;
END $$;

CREATE FUNCTION admit_registration(source_key text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE b registration_throttle%ROWTYPE; instant timestamptz;
BEGIN
  IF NOT admit_source('registration', source_key, 20) THEN RETURN false; END IF;
  SELECT * INTO STRICT b FROM registration_throttle WHERE singleton FOR UPDATE;
  instant := clock_timestamp();
  IF b.resets_at <= instant THEN b.attempts := 0; b.resets_at := instant + interval '1 minute'; END IF;
  IF b.attempts >= 30 THEN RETURN false; END IF;
  UPDATE registration_throttle SET attempts=b.attempts+1, resets_at=b.resets_at WHERE singleton;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION admit_source(text,text,integer),admit_login(text,text),admit_registration(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admit_login(text,text),admit_registration(text) TO agendia_runtime;

-- S30: one lock order on every path, the one tenant writes, status changes and delete_business already use:
-- businesses row first, audit advisory lock second. append_runtime_audit used to take the audit lock first
-- (then share-locked the row through the audit_events trigger), deadlocking against status/delete.
-- CREATE OR REPLACE keeps owner, SECURITY DEFINER, search_path and the grants from 0000/0004.
CREATE OR REPLACE FUNCTION append_runtime_audit(_business uuid,_event text,_outcome text,_source text,_actor text,_request text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE previous audit_events%ROWTYPE; next_sequence bigint; next_hash text;
  caller_role text:=current_setting('role',true); context_tenant uuid:=nullif(current_setting('app.tenant_id',true),'')::uuid;
BEGIN
  IF _event <> ALL(ARRAY['auth.login','auth.login_failed','auth.logout','auth.registration_submitted','auth.registration_approved','auth.registration_rejected','whatsapp.manager.started','whatsapp.link_qr_available','whatsapp.connected','whatsapp.disconnected','whatsapp.link_required','whatsapp.connection_failed','whatsapp.send_failed','whatsapp.delivery_unknown'])
    OR _outcome <> ALL(ARRAY['success','failure','denied'])
    OR (_source='api' AND caller_role<>'agendia_runtime' AND NOT (caller_role='agendia_admin_runtime' AND _event IN ('auth.registration_approved','auth.registration_rejected')))
    OR (_event IN ('auth.registration_approved','auth.registration_rejected') AND caller_role<>'agendia_admin_runtime')
    OR (_event LIKE 'auth.registration_%' AND _business IS NOT NULL)
    OR (_source='whatsapp-manager' AND caller_role<>'agendia_whatsapp_runtime')
    OR _source <> ALL(ARRAY['api','whatsapp-manager'])
    OR (_business IS NULL AND (_source<>'api' OR context_tenant IS NOT NULL OR _event NOT LIKE 'auth.%'))
    OR (_business IS NOT NULL AND context_tenant IS DISTINCT FROM _business) THEN
    RAISE EXCEPTION 'unsupported safe runtime event';
  END IF;
  -- Lock order everywhere: businesses row (share, as the audit_events trigger takes) BEFORE the audit advisory lock.
  IF _business IS NOT NULL THEN PERFORM 1 FROM businesses WHERE id=_business FOR SHARE; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('audit:'||coalesce(_business::text,'platform')));
  SELECT * INTO previous FROM audit_events WHERE business_id IS NOT DISTINCT FROM _business ORDER BY stream_sequence DESC LIMIT 1;
  next_sequence := coalesce(previous.stream_sequence,0)+1;
  next_hash := encode(sha256(convert_to(coalesce(previous.event_hash,'GENESIS')||_event||_outcome||_source||coalesce(_actor,'')||_request,'UTF8')),'hex');
  INSERT INTO audit_events(business_id,actor_id,event_type,outcome,request_id,metadata,stream_sequence,previous_hash,event_hash,hmac_key_version,source)
  VALUES(_business,_actor,_event,_outcome,_request,'{}',next_sequence,coalesce(previous.event_hash,'GENESIS'),next_hash,'runtime-v1',_source);
END $$;

-- Same order for appendAudit: the runtime roles cannot SELECT ... FOR SHARE on businesses, so a
-- narrow SECURITY DEFINER helper takes the row share lock and then the audit advisory lock.
CREATE FUNCTION lock_business_audit(_business uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF _business IS NULL OR _business IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid THEN
    RAISE EXCEPTION 'tenant context required';
  END IF;
  PERFORM 1 FROM businesses WHERE id=_business FOR SHARE;
  PERFORM pg_advisory_xact_lock(hashtext('audit:'||_business::text));
END $$;
REVOKE ALL ON FUNCTION lock_business_audit(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_business_audit(uuid) TO agendia_runtime,agendia_admin_runtime,agendia_worker_runtime;
