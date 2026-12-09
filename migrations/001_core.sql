-- RunnerMKT core: accounts, email tokens, audit log and system settings.
CREATE TABLE IF NOT EXISTS auth_accounts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email               text NOT NULL,
  password_hash       text NOT NULL,
  display_name        text NOT NULL,
  account_type        text NOT NULL CHECK (account_type IN ('customer', 'vendor', 'admin', 'owner')),
  account_status      text NOT NULL DEFAULT 'active' CHECK (account_status IN ('active', 'disabled')),
  email_verified_at   timestamptz,
  password_set        boolean NOT NULL DEFAULT true,
  password_changed_at timestamptz,
  last_login_at       timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_accounts_email_key ON auth_accounts (lower(email));
CREATE INDEX IF NOT EXISTS auth_accounts_type_idx ON auth_accounts (account_type, account_status);

-- One-time links for "confirm your email" and "choose a password". Only a hash is stored.
CREATE TABLE IF NOT EXISTS auth_email_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_email_tokens_account_idx ON auth_email_tokens (account_id, purpose);

-- Who did what. No foreign key to accounts so history survives an account being removed.
CREATE TABLE IF NOT EXISTS audit_log (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid,
  actor_name   text,
  actor_email  text,
  actor_role   text,
  action       text NOT NULL,
  method       text,
  path         text,
  status       integer,
  entity_type  text,
  entity_id    text,
  summary      text,
  meta         jsonb,
  ip           text
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor_idx ON audit_log (actor_id, at DESC);

CREATE TABLE IF NOT EXISTS system_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
