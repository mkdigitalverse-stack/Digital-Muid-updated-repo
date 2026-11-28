import sys
sys.path.insert(0, 'scripts')
from canonicalizer import quote_aware_normalize

outside_ws_expr = "(credit_note_number IS NOT NULL) AND (credit_note_number = ' \t\n\r\x0c\x0b')"
print("Input:", repr(outside_ws_expr))
res = quote_aware_normalize(outside_ws_expr, diag=True)
print("Output:", repr(res))
