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
