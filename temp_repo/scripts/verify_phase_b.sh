#!/usr/bin/env bash
set -euo pipefail

echo "=== PHASE B LOCAL TEST HARNESS & RIGOROUS CATALOG VERIFICATION ==="

DB_URL="${1:-}"
if [ -z "$DB_URL" ]; then
  echo "ERROR: Database URL not provided."
  exit 1
fi

# Strict Loopback DB URL Validation & Port Matching against Supabase CLI status
if [[ ! "$DB_URL" =~ ^postgres(ql)?://([a-zA-Z0-9_.-]+):([^@]+)@(127\.0\.0\.1|localhost):([0-9]+)/([a-zA-Z0-9_.-]+)$ ]]; then
  echo "SAFETY ERROR: Database URL is null, malformed, or points to a non-loopback host. Aborting."
  exit 1
fi

DB_HOST="${BASH_REMATCH[4]}"
DB_PORT="${BASH_REMATCH[5]}"
DB_NAME="${BASH_REMATCH[6]}"

MASKED_URL="postgresql://***:***@$DB_HOST:$DB_PORT/$DB_NAME"
echo "Validated local loopback connection target: $MASKED_URL"

if ! command -v supabase &> /dev/null; then
  echo "FAIL-CLOSED ERROR: Supabase CLI is not available for full database target validation!"
  exit 1
fi

STATUS_JSON=$(supabase status --output json 2>/dev/null || echo "")
if [ -z "$STATUS_JSON" ] || [ "$STATUS_JSON" = "null" ]; then
  echo "FAIL-CLOSED ERROR: Could not obtain Supabase status JSON!"
  exit 1
fi

CLI_DB_URL=$(echo "$STATUS_JSON" | jq -r '.DB_URL // .LOCAL_DB_URL // empty')
if [ -z "$CLI_DB_URL" ] || [ "$CLI_DB_URL" = "null" ]; then
  echo "FAIL-CLOSED ERROR: Supabase status JSON does not contain DB_URL!"
  exit 1
fi

if [[ ! "$CLI_DB_URL" =~ ^postgres(ql)?://([a-zA-Z0-9_.-]+):([^@]+)@(127\.0\.0\.1|localhost):([0-9]+)/([a-zA-Z0-9_.-]+)$ ]]; then
  echo "FAIL-CLOSED ERROR: CLI status DB URL does not match loopback pattern!"
  exit 1
fi

CLI_HOST="${BASH_REMATCH[4]}"
CLI_PORT="${BASH_REMATCH[5]}"
CLI_NAME="${BASH_REMATCH[6]}"

if [ "$DB_HOST" != "$CLI_HOST" ] || [ "$DB_PORT" != "$CLI_PORT" ] || [ "$DB_NAME" != "$CLI_NAME" ]; then
  echo "FAIL-CLOSED ERROR: Supplied DB URL does not exactly match Supabase CLI status target!"
  exit 1
fi

echo "SUCCESS: Database target strictly validated against Supabase CLI status."

if [ ! -f "scripts/canonicalizer.py" ]; then
  echo "FAIL-CLOSED ERROR: Shared canonicalizer module scripts/canonicalizer.py not found!"
  exit 1
fi

# --- Offline Unit Test Suite using shared canonicalizer ---
python3 - << 'EOF'
import sys
import os
sys.path.insert(0, 'scripts')
from canonicalizer import quote_aware_normalize

print("=== LOCAL PREDICATE CANONICALIZER UNIT TESTS (Offline Python Test Suite) ===")

test_cases = [
    # 1. Correct predicate with explicit E-string and uppercase
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')", True),
    # 2. Actual PostgreSQL deparsed predicate with redundant string-literal ::text casts
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, ' \\t\\n\\r\\x0c\\x0b'::text) <> ''::text)", True),
    # 3. Exact failing CI log predicate with E-string and redundant ::text casts on both string literals
    ("( credit_note_number IS NOT NULL ) AND ( BTRIM ( credit_note_number , E' \\t\\n\\r\\f\\v'::text ) <> ''::text )", True),
    # 4. Positive test: E'...'::text cast removal alone
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v'::text) <> '')", True),
    # 5. Positive test: ''::text cast removal alone
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> ''::text)", True),
    # 6. Positive test: whitespace around ::text (single space: '...' :: text)
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v' :: text) <> '' :: text)", True),
    # 7. Positive test: whitespace around ::text (multiple spaces: '...'  ::  text)
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v'  ::  text) <> ''  ::  text)", True),
    # 8. Positive test: uppercase ::TEXT
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v'::TEXT) <> ''::TEXT)", True),
    # 9. Positive test: lowercase e'...'::text
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, e' \\t\\n\\r\\f\\v'::text) <> ''::text)", True),
    # 10. Predicate with lowercase 'and' and repeated spaces outside quotes
    ("  (credit_note_number   is   not   null)   and   (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')  ", True),
    # 11. Equivalent redundant parentheses (double outer parens)
    ("(((credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')))", True),
    # 12. != versus <> representation
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') != '')", True),
    # 13. Quoted-string preservation (interior whitespace in string preserved exact)
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')", True),
    # 14. Negative test: unquoted identifier cast with ::text preserved and distinguishable
    ("(credit_note_number::text IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')", False),
    # 15. Negative test: quoted identifier cast with ::text preserved and distinguishable
    ("(\"credit_note_number\"::text IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')", False),
    # 16. Negative test: function return cast btrim(...)::text preserved and distinguishable
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v')::text <> '')", False),
    # 17. Negative test: arbitrary string literal cast outside Phase B positions preserved
    ("(credit_note_number IS NOT NULL) AND (credit_note_number = 'arbitrary'::text)", False),
    # 18. Negative test: empty string literal cast on other column preserved
    ("(other_col IS NOT NULL) AND (other_col <> ''::text)", False),
    # 19. Negative test: btrim on other column with ::text casts preserved
    ("(other_col IS NOT NULL) AND (btrim(other_col, ' \\t\\n\\r\\x0c\\x0b'::text) <> ''::text)", False),
    # 20. Negative test: different whitespace literal E' \\t'
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t') <> '')", False),
    # 21. Negative test: different string literal content 'other_string'
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, 'other_string') <> '')", False),
    # 22. Negative test: comparison to nonempty string 'nonempty'
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> 'nonempty')", False),
    # 23. Negative test: parentheses inside string literal
    ("(credit_note_number = '(parentheses inside string)') AND (credit_note_number IS NOT NULL)", False),
    # 24. Negative test: doubled quotes in string literal
    ("(credit_note_number = 'O''Reilly') AND (credit_note_number IS NOT NULL)", False),
    # 25. Negative test: E-string escaped quotes in string literal
    ("(credit_note_number = E'foo\\'bar') AND (credit_note_number IS NOT NULL)", False),
    # 26. Negative test: added OR condition
    ("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '') OR 1=1", False),
]

canonical_target = quote_aware_normalize("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')")
failed = False

for idx, (pred, should_pass) in enumerate(test_cases, 1):
    norm = quote_aware_normalize(pred)
    passed = (norm == canonical_target)
    if passed != should_pass:
        print(f"LOCAL UNIT TEST FAILURE #{idx}: Predicate '{pred}' resulted in pass={passed}, expected={should_pass}")
        print(f"  Normalized: '{norm}'")
        print(f"  Expected:   '{canonical_target}'")
        failed = True
    else:
        print(f"LOCAL UNIT TEST PASS #{idx}: expected {should_pass}, got {passed}")

# Dedicated outer-parentheses stripping checks
paren_checks = [
    ("(a) AND (b)", "( a ) AND ( b )"),
    ("(((a) AND (b)))", "( a ) AND ( b )"),
    ("((a) AND (b))", "( a ) AND ( b )"),
]
for idx, (raw_p, exp_p) in enumerate(paren_checks, 1):
    norm_p = quote_aware_normalize(raw_p)
    if norm_p != exp_p:
        print(f"PARENTHESIS TEST FAILURE #{idx} for '{raw_p}': got '{norm_p}', expected '{exp_p}'")
        failed = True
    else:
        print(f"LOCAL UNIT TEST PASS (Paren #{idx}): '{raw_p}' -> '{norm_p}'")

if failed:
    print("ERROR: Local predicate canonicalizer unit test matrix failed!")
    sys.exit(1)

print(f"=== LOCAL PREDICATE CANONICALIZER UNIT TESTS PASSED SUCCESSFULLY ({len(test_cases)} predicate + {len(paren_checks)} paren = {len(test_cases) + len(paren_checks)} total) ===")
EOF

if [ ! -f "tests/canonicalizer_final_regression.py" ]; then
  echo "FAIL-CLOSED ERROR: Required test suite tests/canonicalizer_final_regression.py not found!"
  exit 1
fi

echo "=== RUNNING CANONICALIZER REGRESSION SUITE (tests/canonicalizer_final_regression.py) ==="
python3 tests/canonicalizer_final_regression.py
echo "SUCCESS: Canonicalizer regression suite passed."

MIGRATION_FILE="supabase/migrations/20261107000002_concurrent_indexes.sql"
if [ ! -f "$MIGRATION_FILE" ]; then
  echo "FAIL-CLOSED ERROR: Phase B migration file not found at $MIGRATION_FILE"
  exit 1
fi

echo "=== POSTGRESQL 17 RUNTIME CATALOG EVIDENCE & VERIFICATION (GitHub Actions / Supabase CLI Environment) ==="
echo "Executing Phase B concurrent indexes and preflight assertions via psql..."

psql "$DB_URL" -v ON_ERROR_STOP=1 -f "$MIGRATION_FILE"

echo "Phase B execution completed successfully."

echo "Verifying exact schema ('public'), index count (exactly 1 row per index), access method, uniqueness, exact partial predicates, indisvalid, and indisready for all 8 indexes..."

EXPECTED_INDEXES=(
  "idx_credit_notes_number|public|credit_notes|t|credit_note_number|t"
  "idx_credit_notes_refund_id|public|credit_notes|t|refund_id|t"
  "idx_credit_notes_payment_id|public|credit_notes|f|payment_id|f"
  "idx_credit_notes_user_id|public|credit_notes|f|user_id|f"
  "idx_profiles_student_id|public|profiles|t|student_id|t"
  "idx_course_enrollments_enrollment_id|public|course_enrollments|t|enrollment_id|t"
  "idx_payments_invoice_number|public|payments|t|invoice_number|t"
  "idx_payments_credit_note_number|public|payments|t|credit_note_number|t"
)

for entry in "${EXPECTED_INDEXES[@]}"; do
  IFS='|' read -r idx_name schema_name table_name expected_unique col_name has_partial <<< "$entry"
  
  echo "----------------------------------------"
  echo "Validating index: $schema_name.$idx_name on $schema_name.$table_name (column: $col_name, unique: $expected_unique, partial: $has_partial)"

  ROW_COUNT=$(psql "$DB_URL" -v ON_ERROR_STOP=1 -t -A -c "
    SELECT count(*) 
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_class t ON t.oid = i.indrelid
    WHERE c.relname = '$idx_name' AND n.nspname = '$schema_name' AND t.relname = '$table_name';
  ")

  if [ "$ROW_COUNT" != "1" ]; then
    echo "FAIL-CLOSED ERROR: Expected exactly 1 catalog entry for $schema_name.$idx_name, found $ROW_COUNT!"
    exit 1
  fi

  INDEX_META=$(psql "$DB_URL" -v ON_ERROR_STOP=1 -t -A -F'|' -c "
    SELECT 
      n.nspname AS index_schema,
      t_n.nspname AS table_schema,
      am.amname,
      i.indisunique,
      i.indisvalid,
      i.indisready,
      i.indnkeyatts,
      i.indnatts,
      CASE WHEN i.indexprs IS NULL THEN 't' ELSE 'f' END AS no_expressions,
      (
        SELECT string_agg(att.attname, ',' ORDER BY ord)
        FROM unnest(i.indkey::smallint[]) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute att ON att.attrelid = t.oid AND att.attnum = k.attnum
      ) AS indexed_cols,
      pg_catalog.pg_get_expr(i.indpred, i.indrelid) AS partial_pred
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace t_n ON t_n.oid = t.relnamespace
    JOIN pg_am am ON am.oid = c.relam
    WHERE c.relname = '$idx_name' AND n.nspname = '$schema_name' AND t.relname = '$table_name';
  ")

  IFS='|' read -r -d '' actual_idx_schema actual_tbl_schema actual_am actual_unique actual_valid actual_ready actual_nkeyatts actual_natts actual_no_expr actual_cols actual_pred <<< "$INDEX_META" || true
  actual_pred="${actual_pred%$'\n'}"

  if [ "$actual_idx_schema" != "public" ] || [ "$actual_tbl_schema" != "public" ]; then
    echo "ERROR: Index schema ($actual_idx_schema) or table schema ($actual_tbl_schema) is not 'public'."
    exit 1
  fi

  if [ "$actual_am" != "btree" ]; then
    echo "ERROR: Index $idx_name uses access method '$actual_am', expected 'btree'."
    exit 1
  fi

  if [ "$expected_unique" = "t" ] && [ "$actual_unique" != "t" ]; then
    echo "ERROR: Index $idx_name is expected to be unique but is non-unique."
    exit 1
  fi

  if [ "$expected_unique" = "f" ] && [ "$actual_unique" = "t" ]; then
    echo "ERROR: Index $idx_name is expected to be unique=false but is unique."
    exit 1
  fi

  if [ "$actual_valid" != "t" ] || [ "$actual_ready" != "t" ]; then
    echo "ERROR: Index $idx_name is invalid or not ready (indisvalid=$actual_valid, indisready=$actual_ready)."
    exit 1
  fi

  if [ "$actual_nkeyatts" != "1" ] || [ "$actual_natts" != "1" ] || [ "$actual_no_expr" != "t" ]; then
    echo "ERROR: Index $idx_name structural attribute/key count mismatch (nkeyatts=$actual_nkeyatts, natts=$actual_natts, no_expr=$actual_no_expr)."
    exit 1
  fi

  if [ "$actual_cols" != "$col_name" ]; then
    echo "ERROR: Index $idx_name indexes columns '$actual_cols', expected '$col_name'."
    exit 1
  fi

  if [ "$has_partial" = "t" ]; then
    if [ -z "$actual_pred" ]; then
      echo "ERROR: Index $idx_name is expected to be a partial index but has no predicate."
      exit 1
    fi
    
    EXPECTED_CANONICAL="(${col_name} IS NOT NULL) AND (btrim(${col_name}, E' \\t\\n\\r\\f\\v') <> '')"
    if [ "$idx_name" = "idx_credit_notes_number" ]; then
      python3 -c "import sys; print('captured predicate repr:', repr(sys.argv[1]))" "$actual_pred"
      NORM_ACTUAL=$(python3 scripts/canonicalizer.py --diag "$actual_pred")
    else
      NORM_ACTUAL=$(python3 scripts/canonicalizer.py "$actual_pred")
    fi
    NORM_EXPECTED=$(python3 scripts/canonicalizer.py "$EXPECTED_CANONICAL")
    if [ "$idx_name" = "idx_credit_notes_number" ]; then
      python3 -c "import sys; print('normalized actual repr:', repr(sys.argv[1])); print('normalized expected repr:', repr(sys.argv[2]))" "$NORM_ACTUAL" "$NORM_EXPECTED"
    fi

    if [ "$NORM_ACTUAL" != "$NORM_EXPECTED" ]; then
      echo "ERROR: Index $idx_name exact partial predicate does not match canonical Phase B definition."
      echo "Normalized actual:   $NORM_ACTUAL"
      echo "Normalized expected: $NORM_EXPECTED"
      exit 1
    fi
  else
    if [ -n "$actual_pred" ]; then
      echo "ERROR: Index $idx_name is expected to be non-partial (indpred IS NULL) but has predicate: $actual_pred"
      exit 1
    fi
  fi

  echo "SUCCESS: Index $schema_name.$idx_name verified structurally and semantically against catalog metadata."
done

# Migration History Validation
echo "========================================"
echo "Validating migration history in schema_migrations..."

RECORDED_VERSIONS=$(psql "$DB_URL" -v ON_ERROR_STOP=1 -t -A -c "SELECT version FROM supabase_migrations.schema_migrations ORDER BY version;")

RECORDED_PHASE_A=$(psql "$DB_URL" -v ON_ERROR_STOP=1 -t -A -c "SELECT version FROM supabase_migrations.schema_migrations WHERE version = '20261107000001';")
if [ "$RECORDED_PHASE_A" != "20261107000001" ]; then
  echo "FAIL-CLOSED ERROR: Phase A migration version 20261107000001 is missing or mismatched in schema_migrations!"
  exit 1
fi

RECORDED_PHASE_B=$(psql "$DB_URL" -v ON_ERROR_STOP=1 -t -A -c "SELECT version FROM supabase_migrations.schema_migrations WHERE version = '20261107000002';")
if [ -n "$RECORDED_PHASE_B" ]; then
  echo "FAIL-CLOSED ERROR: Phase B migration version 20261107000002 must remain unrecorded in schema_migrations during this test procedure!"
  exit 1
fi

echo "SUCCESS: Migration history validated (Phase A present, Phase B deliberately unrecorded)."
echo "=== PHASE B HARNESS VERIFICATION PASSED SUCCESSFULLY ==="
