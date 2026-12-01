CREATE TABLE wallets (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  balance numeric(30, 2) NOT NULL CHECK (balance >= 0),
  version integer NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (player_id, currency)
);

CREATE TABLE wager_transactions (
  id uuid PRIMARY KEY,
  provider_id text NOT NULL,
  external_transaction_id text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  payload_hash char(64) NOT NULL,
  wallet_id uuid NOT NULL REFERENCES wallets(id),
  player_id uuid NOT NULL,
  round_id text NOT NULL,
  game_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
  amount numeric(30, 2) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reference_external_transaction_id text,
  reference_transaction_id uuid REFERENCES wager_transactions(id),
  status text NOT NULL CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
  failure_code text,
  result_balance numeric(30, 2),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  created_at timestamptz NOT NULL,
  processed_at timestamptz,
  UNIQUE (provider_id, external_transaction_id)
);

CREATE UNIQUE INDEX one_reversal_per_kind
  ON wager_transactions(reference_transaction_id, kind)
  WHERE kind IN ('REFUND', 'ROLLBACK') AND reference_transaction_id IS NOT NULL;
CREATE INDEX pending_reference_due ON wager_transactions(next_attempt_at, created_at)
  WHERE status = 'PENDING_REFERENCE';

CREATE TABLE wallet_ledger_entries (
  id uuid PRIMARY KEY,
  wallet_id uuid NOT NULL REFERENCES wallets(id),
  transaction_id uuid NOT NULL UNIQUE REFERENCES wager_transactions(id),
  direction text NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount numeric(30, 2) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  balance_before numeric(30, 2) NOT NULL CHECK (balance_before >= 0),
  balance_after numeric(30, 2) NOT NULL CHECK (balance_after >= 0),
  created_at timestamptz NOT NULL,
  CHECK (
    (direction = 'CREDIT' AND balance_after = balance_before + amount) OR
    (direction = 'DEBIT' AND balance_after = balance_before - amount)
  )
);
CREATE INDEX wallet_ledger_cursor ON wallet_ledger_entries(wallet_id, created_at DESC, id DESC);

CREATE FUNCTION prevent_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'wallet ledger entries are immutable';
END;
$$;
CREATE TRIGGER wallet_ledger_immutable
  BEFORE UPDATE OR DELETE ON wallet_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

CREATE TABLE inbox_messages (
  message_id text NOT NULL,
  consumer_name text NOT NULL,
  payload_hash char(64) NOT NULL,
  received_at timestamptz NOT NULL,
  processed_at timestamptz,
  PRIMARY KEY (consumer_name, message_id)
);

CREATE TABLE outbox_messages (
  id uuid PRIMARY KEY,
  aggregate_id uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  locked_until timestamptz,
  published_at timestamptz
);
CREATE INDEX outbox_pending_due ON outbox_messages(next_attempt_at, occurred_at)
  WHERE published_at IS NULL;