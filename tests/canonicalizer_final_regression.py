import sys
import os

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../scripts")))
from canonicalizer import quote_aware_normalize

print("=== STARTING CANONICALIZER REGRESSION TEST SUITE ===")

# -------------------------------------------------------------------------
# Test 1, 2, 3: Exact failing actual predicate from CI log vs expected predicate
# -------------------------------------------------------------------------
exact_actual_from_ci_log = r"""(credit_note_number IS NOT NULL)
AND (
  BTRIM(
    credit_note_number,
    E' \t\n\r\f\v'::text
  ) <> ''::text
)"""

exact_expected_from_ci_log = r"""(credit_note_number IS NOT NULL)
AND (
  BTRIM(
    credit_note_number,
    E' \t\n\r\f\v'
  ) <> ''
)"""

norm_actual_ci = quote_aware_normalize(exact_actual_from_ci_log)
norm_expected_ci = quote_aware_normalize(exact_expected_from_ci_log)

print(f"Normalized Expected: {repr(norm_expected_ci)}")
print(f"Normalized Actual:   {repr(norm_actual_ci)}")
assert norm_actual_ci == norm_expected_ci, (
    f"Mismatch between exact CI actual and expected!\nActual:   {repr(norm_actual_ci)}\nExpected: {repr(norm_expected_ci)}"
)

# Test exact single-line string from CI log
exact_single_line_ci = "( credit_note_number IS NOT NULL ) AND ( BTRIM ( credit_note_number , E' \\t\\n\\r\\f\\v'::text ) <> ''::text )"
norm_single_line_ci = quote_aware_normalize(exact_single_line_ci)
assert norm_single_line_ci == norm_expected_ci, (
    f"Single-line CI predicate failed match!\nActual:   {repr(norm_single_line_ci)}\nExpected: {repr(norm_expected_ci)}"
)
print("PASS 1: Exact CI log actual (both multiline and single-line) and expected predicates normalize to identical output.")

# -------------------------------------------------------------------------
# Test: Raw control characters vs escaped E-string representations
# -------------------------------------------------------------------------
# PostgreSQL 17 pg_get_expr() output with raw control characters and ::text casts
actual_pg_deparsed_raw = "((credit_note_number IS NOT NULL) AND (btrim(credit_note_number, ' \t\n\r\x0c\x0b'::text) <> ''::text))"
norm_actual_raw = quote_aware_normalize(actual_pg_deparsed_raw)
assert norm_actual_raw == norm_expected_ci, "Raw PostgreSQL deparsed expression with ::text must match canonical expected!"

# E-string containing raw control characters and ::text casts
actual_pg_e_raw = "((credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \t\n\r\x0c\x0b'::text) <> ''::text))"
norm_actual_e_raw = quote_aware_normalize(actual_pg_e_raw)
assert norm_actual_e_raw == norm_expected_ci, "E-string with raw control characters must match canonical expected!"

# Standard single quotes with escape characters (e.g. if deparsed with standard escapes)
actual_pg_std_escaped = "((credit_note_number IS NOT NULL) AND (btrim(credit_note_number, ' \\t\\n\\r\\f\\v'::text) <> ''::text))"
norm_actual_std_escaped = quote_aware_normalize(actual_pg_std_escaped)
assert norm_actual_std_escaped == norm_expected_ci, "Standard quotes with escape characters must match canonical expected!"
print("PASS 2: Raw control characters and escaped representations all normalize identically.")

# -------------------------------------------------------------------------
# Test 4: Meaningful identifier casts preserved
# -------------------------------------------------------------------------
id_cast_expr = "(credit_note_number::text IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')"
norm_id_cast = quote_aware_normalize(id_cast_expr)
assert "::TEXT" in norm_id_cast.upper(), f"Identifier cast credit_note_number::text must remain preserved! Got: {repr(norm_id_cast)}"
assert norm_id_cast != norm_expected_ci, "Identifier cast must not be stripped to equal uncast canonical!"

quoted_id_cast_expr = '("credit_note_number"::text IS NOT NULL) AND (btrim(credit_note_number, E\' \\t\\n\\r\\f\\v\') <> \'\')'
norm_quoted_id_cast = quote_aware_normalize(quoted_id_cast_expr)
assert "::TEXT" in norm_quoted_id_cast.upper(), f"Quoted identifier cast \"credit_note_number\"::text must remain preserved! Got: {repr(norm_quoted_id_cast)}"

# Function cast preservation (casts on expressions must NOT be stripped)
fn_cast_expr = "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v')::text <> '')"
norm_fn_cast = quote_aware_normalize(fn_cast_expr)
assert "::TEXT" in norm_fn_cast.upper(), f"Function cast btrim(...)::text must remain preserved! Got: {repr(norm_fn_cast)}"
assert norm_fn_cast != norm_expected_ci, "Function cast must not be stripped to equal uncast canonical!"
print("PASS 3: Meaningful identifier and expression casts (unquoted, quoted, and function return) remain preserved.")

# -------------------------------------------------------------------------
# Test 5: String literals outside intended btrim context are not rewritten
# -------------------------------------------------------------------------
outside_ws_expr = "(credit_note_number IS NOT NULL) AND (credit_note_number = ' \t\n\r\x0c\x0b')"
norm_outside = quote_aware_normalize(outside_ws_expr)
assert "E'" not in norm_outside, f"Whitespace literal outside btrim must not be normalized to E-string! Got: {repr(norm_outside)}"

other_col_expr = "(other_col IS NOT NULL) AND (btrim(other_col, ' \t\n\r\x0c\x0b') <> '')"
norm_other = quote_aware_normalize(other_col_expr)
assert "E'" not in norm_other, f"Whitespace literal inside btrim(other_col, ...) must remain unchanged! Got: {repr(norm_other)}"

extra_arg_expr = "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, ' \t\n\r\x0c\x0b', 123) <> '')"
norm_extra = quote_aware_normalize(extra_arg_expr)
assert "E'" not in norm_extra, f"Whitespace literal inside btrim with extra arguments must not be normalized! Got: {repr(norm_extra)}"
print("PASS 4: String literals outside btrim, in other columns, or with extra arguments are preserved untouched.")

# -------------------------------------------------------------------------
# Test 6: Incorrect predicates rejected
# -------------------------------------------------------------------------
diff_ws_expr = "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t') <> '')"
assert quote_aware_normalize(diff_ws_expr) != norm_expected_ci, "Different whitespace sequence must not equal canonical predicate!"

is_null_expr = "(credit_note_number IS NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')"
assert quote_aware_normalize(is_null_expr) != norm_expected_ci, "IS NULL predicate must not equal IS NOT NULL predicate!"

diff_val_expr = "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> 'def')"
assert quote_aware_normalize(diff_val_expr) != norm_expected_ci, "Comparison to 'def' must not equal comparison to ''!"

added_or_expr = "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '') OR 1=1"
assert quote_aware_normalize(added_or_expr) != norm_expected_ci, "Predicate with appended OR 1=1 must not equal canonical predicate!"
print("PASS 5: Genuinely different predicates correctly fail comparison.")

# -------------------------------------------------------------------------
# Test 7: Outer-parentheses stripping correctness
# -------------------------------------------------------------------------
# Prove (a) AND (b) is NOT stripped
case_two_conjuncts = "(a) AND (b)"
norm_two_conjuncts = quote_aware_normalize(case_two_conjuncts)
assert norm_two_conjuncts == "( a ) AND ( b )", f"Expected '( a ) AND ( b )', got {repr(norm_two_conjuncts)}"

# Prove (a) OR (b) is NOT stripped
case_two_disjuncts = "(a) OR (b)"
norm_two_disjuncts = quote_aware_normalize(case_two_disjuncts)
assert norm_two_disjuncts == "( a ) OR ( b )", f"Expected '( a ) OR ( b )', got {repr(norm_two_disjuncts)}"

# Prove nested redundant wrappers (((a) AND (b))) are cleanly stripped to (a) AND (b)
case_nested_parens = "(((a) AND (b)))"
norm_nested_parens = quote_aware_normalize(case_nested_parens)
assert norm_nested_parens == "( a ) AND ( b )", f"Expected '( a ) AND ( b )', got {repr(norm_nested_parens)}"

case_double_parens = "((a) AND (b))"
norm_double_parens = quote_aware_normalize(case_double_parens)
assert norm_double_parens == "( a ) AND ( b )", f"Expected '( a ) AND ( b )', got {repr(norm_double_parens)}"

# Prove (((a AND b))) is stripped to a AND b
case_single_wrapped = "(((a AND b)))"
norm_single_wrapped = quote_aware_normalize(case_single_wrapped)
assert norm_single_wrapped == "a AND b", f"Expected 'a AND b', got {repr(norm_single_wrapped)}"

case_simple_wrapped = "(a AND b)"
norm_simple_wrapped = quote_aware_normalize(case_simple_wrapped)
assert norm_simple_wrapped == "a AND b", f"Expected 'a AND b', got {repr(norm_simple_wrapped)}"

# Prove string literals containing parentheses do not break matching
case_parens_in_literal = "(credit_note_number = ')') AND (credit_note_number = '(')"
norm_parens_in_lit = quote_aware_normalize(case_parens_in_literal)
assert norm_parens_in_lit == "( credit_note_number = ')' ) AND ( credit_note_number = '(' )", f"Expected '( credit_note_number = \')\' ) AND ( credit_note_number = \'(\' )', got {repr(norm_parens_in_lit)}"

case_wrapped_lit_parens = "(((credit_note_number = ')') AND (credit_note_number = '(')))"
norm_wrapped_lit_parens = quote_aware_normalize(case_wrapped_lit_parens)
assert norm_wrapped_lit_parens == "( credit_note_number = ')' ) AND ( credit_note_number = '(' )", f"Expected '( credit_note_number = \')\' ) AND ( credit_note_number = \'(\' )', got {repr(norm_wrapped_lit_parens)}"
print("PASS 6: Outer-parentheses stripping correctly preserves '(a) AND (b)', '(a) OR (b)' and unwraps '(((a) AND (b)))', '(((a AND b)))'.")

# -------------------------------------------------------------------------
# Test 8: All Eight Actual Phase B Indexes Verification
# -------------------------------------------------------------------------
eight_phase_b_indexes = [
    # (idx_name, table, column, unique, is_partial, pg_deparsed_actual, canonical_expected)
    (
        "idx_credit_notes_number",
        "credit_notes",
        "credit_note_number",
        True,
        True,
        "((credit_note_number IS NOT NULL) AND (btrim(credit_note_number, ' \t\n\r\x0c\x0b'::text) <> ''::text))",
        "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')"
    ),
    (
        "idx_credit_notes_refund_id",
        "credit_notes",
        "refund_id",
        True,
        True,
        "((refund_id IS NOT NULL) AND (btrim(refund_id, ' \t\n\r\x0c\x0b'::text) <> ''::text))",
        "(refund_id IS NOT NULL) AND (btrim(refund_id, E' \\t\\n\\r\\f\\v') <> '')"
    ),
    (
        "idx_credit_notes_payment_id",
        "credit_notes",
        "payment_id",
        False,
        False,
        None,
        None
    ),
    (
        "idx_credit_notes_user_id",
        "credit_notes",
        "user_id",
        False,
        False,
        None,
        None
    ),
    (
        "idx_profiles_student_id",
        "profiles",
        "student_id",
        True,
        True,
        "((student_id IS NOT NULL) AND (btrim(student_id, ' \t\n\r\x0c\x0b'::text) <> ''::text))",
        "(student_id IS NOT NULL) AND (btrim(student_id, E' \\t\\n\\r\\f\\v') <> '')"
    ),
    (
        "idx_course_enrollments_enrollment_id",
        "course_enrollments",
        "enrollment_id",
        True,
        True,
        "((enrollment_id IS NOT NULL) AND (btrim(enrollment_id, ' \t\n\r\x0c\x0b'::text) <> ''::text))",
        "(enrollment_id IS NOT NULL) AND (btrim(enrollment_id, E' \\t\\n\\r\\f\\v') <> '')"
    ),
    (
        "idx_payments_invoice_number",
        "payments",
        "invoice_number",
        True,
        True,
        "((invoice_number IS NOT NULL) AND (btrim(invoice_number, ' \t\n\r\x0c\x0b'::text) <> ''::text))",
        "(invoice_number IS NOT NULL) AND (btrim(invoice_number, E' \\t\\n\\r\\f\\v') <> '')"
    ),
    (
        "idx_payments_credit_note_number",
        "payments",
        "credit_note_number",
        True,
        True,
        "((credit_note_number IS NOT NULL) AND (btrim(credit_note_number, ' \t\n\r\x0c\x0b'::text) <> ''::text))",
        "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')"
    ),
]

for idx_name, tbl, col, is_unique, is_partial, pg_actual, pg_expected in eight_phase_b_indexes:
    if is_partial:
        n_act = quote_aware_normalize(pg_actual)
        n_exp = quote_aware_normalize(pg_expected)
        assert n_act == n_exp, f"Index {idx_name} on {tbl}.{col} failed predicate normalization match!"

        # Also verify the exact PostgreSQL deparsed E-string variant with ::text casts
        e_variant = f"(({col} IS NOT NULL) AND (btrim({col}, E' \\t\\n\\r\\f\\v'::text) <> ''::text))"
        n_act_e = quote_aware_normalize(e_variant)
        assert n_act_e == n_exp, f"Index {idx_name} on {tbl}.{col} failed E-string ::text variant match!"

        print(f"PASS Index [{idx_name}]: Partial predicate matches canonical definition (both raw control and E-string ::text).")
    else:
        assert pg_actual is None and pg_expected is None
        n_act = quote_aware_normalize(pg_actual)
        n_exp = quote_aware_normalize(pg_expected)
        assert n_act == "" and n_exp == ""
        print(f"PASS Index [{idx_name}]: Non-partial index has empty predicate as expected.")

# -------------------------------------------------------------------------
# Test 9: Existing literal preservation & operator normalization cases
# -------------------------------------------------------------------------
preservation_tests = [
    r"E'it\'s valid'",
    r"'O''Reilly'",
    r"E'foo\\bar'",
    r"E'\t'",
    r"E'\\t'",
    r"'ordinary string'",
    r'"double_quoted_identifier"',
    r"E'\302\251'",
]
for orig in preservation_tests:
    expr = f"(col = {orig})"
    norm = quote_aware_normalize(expr)
    expected_norm = f"col = {orig}"
    assert norm == expected_norm, f"Failed preservation test for {orig}: got {repr(norm)}"

op_tests = [
    ("(a <> b)", "a <> b"),
    ("(a != b)", "a <> b"),
    ("(a <= b)", "a <= b"),
    ("(a >= b)", "a >= b"),
]
for expr, expected in op_tests:
    res = quote_aware_normalize(expr)
    assert res == expected, f"Operator test failed for {expr}: got {repr(res)}, expected {repr(expected)}"

print("PASS 7: All general literal preservation and operator normalization cases pass.")

print("\n=== ALL CANONICALIZER REGRESSION TESTS PASSED SUCCESSFULLY ===")
