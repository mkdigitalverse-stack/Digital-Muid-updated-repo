-- Staging baseline review snapshot
-- Demonstrating the narrower status check constraint prior to migration
ALTER TABLE payments ADD CONSTRAINT chk_payments_status CHECK (status IN ('captured', 'refunded', 'failed'));
