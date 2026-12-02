DROP TRIGGER IF EXISTS wallet_balance_has_ledger_entry ON wallets;
DROP FUNCTION IF EXISTS check_wallet_balance_has_ledger_entry();
DROP TRIGGER IF EXISTS wallet_update_rules ON wallets;
DROP FUNCTION IF EXISTS check_wallet_update();
DROP TRIGGER IF EXISTS wallet_ledger_no_truncate ON wallet_ledger_entries;

ALTER TABLE wallet_ledger_entries
  DROP CONSTRAINT IF EXISTS ledger_currency_matches_wallet,
  DROP CONSTRAINT IF EXISTS ledger_transaction_belongs_to_wallet;

ALTER TABLE wallets DROP CONSTRAINT IF EXISTS wallets_id_currency_key;

DROP INDEX IF EXISTS transactions_waiting_for_reference;
DROP INDEX IF EXISTS one_reversal_per_reference;
CREATE UNIQUE INDEX one_reversal_per_kind
  ON wager_transactions(reference_transaction_id, kind)
  WHERE kind IN ('REFUND', 'ROLLBACK') AND reference_transaction_id IS NOT NULL;

ALTER TABLE wager_transactions
  DROP CONSTRAINT IF EXISTS pending_reference_has_next_attempt,
  DROP CONSTRAINT IF EXISTS decided_transactions_have_processed_at,
  DROP CONSTRAINT IF EXISTS opening_is_internal,
  DROP CONSTRAINT IF EXISTS reversal_requires_reference,
  DROP CONSTRAINT IF EXISTS reference_resolved_only_when_processed,
  DROP CONSTRAINT IF EXISTS failure_code_is_known,
  DROP CONSTRAINT IF EXISTS failure_code_only_when_rejected_or_failed,
  DROP CONSTRAINT IF EXISTS wager_transactions_id_wallet_key;
