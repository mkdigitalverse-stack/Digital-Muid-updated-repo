import sys
import os

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../scripts")))
from canonicalizer import quote_aware_normalize

print("=== STARTING CANONICALIZER REGRESSION TEST SUITE ===")

# 1. Exact Phase B predicate expected vs actual forms matching (including ::text stripping on literals and whitespace normalization)
expected_pred = "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')"
actual_pg_expr = "((credit_note_number IS NOT NULL) AND (btrim(credit_note_number, ' \t\n\r\x0c\x0b'::text) <> ''::text))"

norm_expected = quote_aware_normalize(expected_pred)
norm_actual = quote_aware_normalize(actual_pg_expr)
print(f"Normalized Expected: {repr(norm_expected)}")
print(f"Normalized Actual:   {repr(norm_actual)}")
assert norm_expected == norm_actual, "Phase B expected and actual deparsed expressions with ::text must match!"
print("Phase B predicate match test with ::text PASSED.")

# 2. Same whitespace literal outside btrim remains unchanged
outside_ws_expr = "(credit_note_number IS NOT NULL) AND (credit_note_number = ' \t\n\r\x0c\x0b')"
norm_outside = quote_aware_normalize(outside_ws_expr)
assert "E'" not in norm_outside, "Whitespace literal outside btrim must not be normalized to E-string!"
print("Outside whitespace preservation test PASSED.")

# 3. Same literal inside btrim(other_column, ...) remains unchanged
other_col_expr = "(other_col IS NOT NULL) AND (btrim(other_col, ' \t\n\r\x0c\x0b') <> '')"
norm_other = quote_aware_normalize(other_col_expr)
assert "E'" not in norm_other, "Whitespace literal inside btrim(other_column, ...) must remain unchanged!"
print("Other column btrim preservation test PASSED.")

# 4. Targeted literal followed by an extra argument or operator is not normalized
extra_arg_expr = "(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, ' \t\n\r\x0c\x0b', 123) <> '')"
norm_extra = quote_aware_normalize(extra_arg_expr)
assert "E'" not in norm_extra, "Targeted literal with extra argument must not be normalized!"
print("Extra argument protection test PASSED.")

# 5. Identifier casts like credit_note_number::text remain preserved
id_cast_expr = "(credit_note_number::text IS NOT NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')"
norm_id_cast = quote_aware_normalize(id_cast_expr)
assert "::TEXT" in norm_id_cast.upper(), "Identifier cast ::text must remain preserved!"
print("Identifier cast preservation test PASSED.")

# 6. Different whitespace sequence does not match
ws_diff = quote_aware_normalize("(credit_note_number IS NOT NULL) AND (btrim(credit_note_number, E' \\t') <> '')")
assert ws_diff != norm_expected, "Different whitespace sequence must not equal expected canonical"
print("Different whitespace distinction test PASSED.")

# 7. IS NULL does not match
is_null_expr = "(credit_note_number IS NULL) AND (btrim(credit_note_number, E' \\t\\n\\r\\f\\v') <> '')"
assert quote_aware_normalize(is_null_expr) != norm_expected, "IS NULL predicate must not equal IS NOT NULL predicate"
print("IS NULL negative test PASSED.")

# 8. Existing string-preservation cases still pass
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
print("\n--- String Preservation Tests ---")
for orig in preservation_tests:
    expr = f"(col = {orig})"
    norm = quote_aware_normalize(expr)
    expected_norm = f"col = {orig}"
    is_preserved = (norm == expected_norm)
    print(f"Input:    {repr(orig)} -> Preserved: {is_preserved}")
    assert is_preserved, f"Failed preservation test for {orig}: got {repr(norm)}"

# 9. Operator Normalization Tests (<>, !=, <=, >=)
op_tests = [
    ("(a <> b)", "a <> b"),
    ("(a != b)", "a <> b"),
    ("(a <= b)", "a <= b"),
    ("(a >= b)", "a >= b"),
]
for expr, expected in op_tests:
    res = quote_aware_normalize(expr)
    assert res == expected, f"Operator test failed for {expr}: got {repr(res)}, expected {repr(expected)}"
    print(f"Operator test passed: {expr} -> {repr(res)}")

print("\n=== ALL CANONICALIZER REGRESSION TESTS PASSED SUCCESSFULLY ===")
