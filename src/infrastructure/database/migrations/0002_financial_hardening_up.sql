ALTER TABLE wager_transactions
  ADD CONSTRAINT wager_transactions_id_wallet_key UNIQUE (id, wallet_id),
  ADD CONSTRAINT failure_code_only_when_rejected_or_failed
    CHECK ((status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)),
  ADD CONSTRAINT failure_code_is_known CHECK (failure_code IS NULL OR failure_code IN (
    'INSUFFICIENT_FUNDS', 'REVERSAL_WOULD_OVERDRAW', 'CURRENCY_MISMATCH', 'WALLET_PLAYER_MISMATCH',
    'REFERENCE_NOT_FOUND', 'REFERENCE_NOT_PROCESSED', 'INVALID_REFERENCE_KIND',
    'REFERENCE_CONTEXT_MISMATCH', 'REFERENCE_AMOUNT_MISMATCH', 'REFERENCE_ALREADY_REVERSED'
  )),
  ADD CONSTRAINT reference_resolved_only_when_processed
    CHECK (reference_transaction_id IS NULL OR status = 'PROCESSED'),
  ADD CONSTRAINT reversal_requires_reference
    CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
  ADD CONSTRAINT opening_is_internal
    CHECK (kind <> 'OPENING' OR provider_id = 'internal'),
  ADD CONSTRAINT decided_transactions_have_processed_at
    CHECK ((status IN ('PROCESSED', 'REJECTED', 'FAILED')) = (processed_at IS NOT NULL)),
  ADD CONSTRAINT pending_reference_has_next_attempt
    CHECK ((status = 'PENDING_REFERENCE') = (next_attempt_at IS NOT NULL));

DROP INDEX one_reversal_per_kind;
CREATE UNIQUE INDEX one_reversal_per_reference
  ON wager_transactions(reference_transaction_id)
  WHERE kind IN ('REFUND', 'ROLLBACK') AND reference_transaction_id IS NOT NULL;
CREATE INDEX transactions_waiting_for_reference
  ON wager_transactions(wallet_id, provider_id, reference_external_transaction_id)
  WHERE status = 'PENDING_REFERENCE';

ALTER TABLE wallets ADD CONSTRAINT wallets_id_currency_key UNIQUE (id, currency);

ALTER TABLE wallet_ledger_entries
  ADD CONSTRAINT ledger_transaction_belongs_to_wallet
    FOREIGN KEY (transaction_id, wallet_id) REFERENCES wager_transactions(id, wallet_id),
  ADD CONSTRAINT ledger_currency_matches_wallet
    FOREIGN KEY (wallet_id, currency) REFERENCES wallets(id, currency);

CREATE TRIGGER wallet_ledger_no_truncate
  BEFORE TRUNCATE ON wallet_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_ledger_mutation();

CREATE FUNCTION check_wallet_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.player_id <> OLD.player_id
     OR NEW.currency <> OLD.currency OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'wallet identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.balance <> OLD.balance AND NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'wallet version must grow by one when the balance changes' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.balance = OLD.balance AND NEW.version <> OLD.version THEN
    RAISE EXCEPTION 'wallet version only changes with the balance' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER wallet_update_rules
  BEFORE UPDATE ON wallets
  FOR EACH ROW EXECUTE FUNCTION check_wallet_update();

CREATE FUNCTION check_wallet_balance_has_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous_balance numeric(30, 2);
BEGIN
  IF TG_OP = 'INSERT' THEN
    previous_balance := 0;
  ELSE
    previous_balance := OLD.balance;
  END IF;

  IF NEW.balance = previous_balance THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM wallet_ledger_entries
    WHERE wallet_id = NEW.id
      AND balance_before = previous_balance
      AND balance_after = NEW.balance
      AND created_at = NEW.updated_at
  ) THEN
    RAISE EXCEPTION 'wallet % balance changed without a ledger entry', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER wallet_balance_has_ledger_entry
  AFTER INSERT OR UPDATE OF balance ON wallets
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_wallet_balance_has_ledger_entry();
