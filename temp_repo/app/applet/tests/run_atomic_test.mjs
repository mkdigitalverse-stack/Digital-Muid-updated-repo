import pg from "pg";
import { validateSafetyGuards } from "./run_postgres_migrations.mjs";

const { Client } = pg;

async function runTest() {
  const safety = validateSafetyGuards(process.env);
  const client = new Client({ connectionString: safety.connectionString });
  await client.connect();

  const sql = `
DO $$
DECLARE
  v_user_id UUID := '20000000-0000-4000-8000-000000000001';
  v_resource_id UUID := '21000000-0000-4000-8000-000000000021';
  v_order_id TEXT := 'order_atomic_rollback_test_99';
  v_payment_id TEXT := 'pay_atomic_rollback_test_99';
  v_pay_count_before INT;
  v_pay_count_after INT;
  v_pur_count_before INT;
  v_pur_count_after INT;
  v_caught_error TEXT;
BEGIN
  INSERT INTO public.resources (id, slug, title, status, access_type, price, currency)
  VALUES (v_resource_id, 'test-atomic-res', 'Test Atomic Resource', 'published', 'paid', 500.00, 'INR')
  ON CONFLICT (id) DO UPDATE SET status = 'published', access_type = 'paid', price = 500.00, currency = 'INR';

  CREATE OR REPLACE FUNCTION public.trg_fn_force_purchase_fail() RETURNS TRIGGER AS $trigger$
  DECLARE
    v_payment_exists BOOLEAN := false;
  BEGIN
    SELECT EXISTS (
      SELECT 1 FROM public.payments 
      WHERE razorpay_payment_id = NEW.razorpay_payment_id 
         OR razorpay_order_id = NEW.razorpay_order_id
    ) INTO v_payment_exists;

    IF v_payment_exists THEN
      RAISE EXCEPTION 'TEST_FORCED_PURCHASE_FAILURE: Payment row confirmed present (id=%); forcing purchase rollback.', NEW.razorpay_payment_id;
    ELSE
      RAISE EXCEPTION 'TEST_FORCED_PURCHASE_FAILURE: Payment row NOT found.';
    END IF;
  END;
  $trigger$ LANGUAGE plpgsql;

  DROP TRIGGER IF EXISTS trg_test_force_purchase_fail ON public.resource_purchases;
  CREATE TRIGGER trg_test_force_purchase_fail
  BEFORE INSERT ON public.resource_purchases
  FOR EACH ROW EXECUTE FUNCTION public.trg_fn_force_purchase_fail();

  SELECT COUNT(*) INTO v_pay_count_before FROM public.payments WHERE razorpay_payment_id = v_payment_id;
  SELECT COUNT(*) INTO v_pur_count_before FROM public.resource_purchases WHERE razorpay_payment_id = v_payment_id;

  BEGIN
    PERFORM public.fulfill_resource_purchase(
      p_user_id := v_user_id,
      p_resource_id := v_resource_id,
      p_amount := 500.00,
      p_currency := 'INR',
      p_order_id := v_order_id,
      p_payment_id := v_payment_id,
      p_customer_name := 'Atomic Test User',
      p_customer_email := 'atomic.test@example.com'
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught_error := SQLERRM;
  END;

  SELECT COUNT(*) INTO v_pay_count_after FROM public.payments WHERE razorpay_payment_id = v_payment_id;
  SELECT COUNT(*) INTO v_pur_count_after FROM public.resource_purchases WHERE razorpay_payment_id = v_payment_id;

  RAISE NOTICE 'Caught Error: %', v_caught_error;
  RAISE NOTICE 'Payments count before=%, after=%', v_pay_count_before, v_pay_count_after;
  RAISE NOTICE 'Purchases count before=%, after=%', v_pur_count_before, v_pur_count_after;

  IF v_pay_count_after > 0 OR v_pur_count_after > 0 THEN
    RAISE EXCEPTION 'ATOMICITY FAILURE: Partial records remain!';
  ELSE
    RAISE NOTICE 'ATOMICITY SUCCESS: Both tables contain zero records (fully rolled back).';
  END IF;

  DROP TRIGGER IF EXISTS trg_test_force_purchase_fail ON public.resource_purchases;
  DROP FUNCTION IF EXISTS public.trg_fn_force_purchase_fail();
END $$;
  `;

  try {
    const res = await client.query(sql);
    console.log("SQL executed successfully.");
    for (const notice of res.notices || []) {
      console.log("NOTICE:", notice.message);
    }
  } catch (err) {
    console.error("Test execution failed:", err);
  } finally {
    await client.end();
  }
}

runTest();
