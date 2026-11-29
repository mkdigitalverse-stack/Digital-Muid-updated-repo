import sys
import re

PHASE_B_INDEXED_COLUMNS = {
    'credit_note_number',
    'refund_id',
    'student_id',
    'enrollment_id',
    'invoice_number',
}

def _is_phase_b_ws(inner):
    if inner in (" \t\n\r\x0c\x0b", r" \t\n\r\f\v"):
        return True
    try:
        unescaped = inner.encode('latin1').decode('unicode-escape')
        if unescaped == " \t\n\r\x0c\x0b":
            return True
    except Exception:
        pass
    return False

def quote_aware_normalize(expr, diag=False):
    if not expr:
        return ""
    
    # Split by SQL string literals and double-quoted identifiers
    pattern = r"([Ee]'(?:\\.|''|[^'])*'|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\")"
    tokens = re.split(pattern, expr)

    if diag:
        print(f"canonicalizer input repr: {repr(expr)}", file=sys.stderr)

    # 1. Normalize Phase B btrim call and restrict redundant ::text removal
    # strictly to the specific SQL string-literal positions of the canonical Phase B partial predicate:
    #   (a) The whitespace literal argument of btrim(<indexed_column>, <ws_literal>::text)
    #   (b) The empty string literal in btrim(<indexed_column>, ...) <> ''::text (or != ''::text)
    # All arbitrary string literal casts (e.g. col = 'arbitrary'::text), identifier casts,
    # quoted-identifier casts, and function-return casts remain completely preserved.
    for i in range(0, len(tokens) - 2, 2):
        code_frag = tokens[i]
        col_name = None
        match = re.search(r'\bbtrim\s*\(\s*([a-zA-Z0-9_]+)\s*,\s*$', code_frag, re.IGNORECASE)
        if match:
            col_name = match.group(1).lower()
        elif i >= 2 and re.match(r'^\s*,\s*$', code_frag):
            prev_ident = tokens[i-1]
            if prev_ident.startswith('"') and prev_ident.endswith('"'):
                if re.search(r'\bbtrim\s*\(\s*$', tokens[i-2], re.IGNORECASE):
                    col_name = prev_ident[1:-1].lower()

        if col_name and col_name in PHASE_B_INDEXED_COLUMNS:
            ws_token_idx = i + 1
            ws_token = tokens[ws_token_idx]
            if ws_token.startswith(("E'", "e'")) and ws_token.endswith("'"):
                inner = ws_token[2:-1]
            elif ws_token.startswith("'") and ws_token.endswith("'"):
                inner = ws_token[1:-1]
            else:
                inner = None

            if inner is not None and _is_phase_b_ws(inner):
                post_ws_code = tokens[ws_token_idx + 1]
                # Check if followed by closing paren of btrim, optionally with ::text before ')'
                if re.match(r'^(\s*::\s*text\b)*\s*\)', post_ws_code, re.IGNORECASE):
                    # Position A: Remove redundant ::text immediately following the Phase B whitespace literal
                    tokens[ws_token_idx + 1] = re.sub(r'^(\s*::\s*text\b)+', '', tokens[ws_token_idx + 1], flags=re.IGNORECASE)
                    tokens[ws_token_idx] = r"E' \t\n\r\f\v'"

                    # Position B: Check if followed by inequality comparison (<> or !=) to an empty string literal
                    post_btrim_code = tokens[ws_token_idx + 1]
                    if re.search(r'^\s*\)+\s*(<>|!=)\s*$', post_btrim_code):
                        if ws_token_idx + 2 < len(tokens):
                            empty_token = tokens[ws_token_idx + 2]
                            if empty_token in ("''", "E''", "e''"):
                                tokens[ws_token_idx + 2] = "''"
                                if ws_token_idx + 3 < len(tokens):
                                    tokens[ws_token_idx + 3] = re.sub(r'^(\s*::\s*text\b)+', '', tokens[ws_token_idx + 3], flags=re.IGNORECASE)

    # 3. Canonicalize SQL code tokens (outside literals)
    canonical_tokens = []
    for i, token in enumerate(tokens):
        if not token:
            continue
        if i % 2 == 1:
            canonical_tokens.append(token)
        else:
            code = token
            code = code.replace('!=', '<>')
            keywords = {'and', 'or', 'is', 'not', 'btrim', 'null'}
            code = re.sub(r'\b[a-zA-Z_][a-zA-Z0-9_]*\b', lambda m: m.group(0).upper() if m.group(0).lower() in keywords else m.group(0), code)
            code = re.sub(r'\s+', ' ', code)
            code = re.sub(r'\s*(<>|<=|>=|!=|[(),=<>]|\bAND\b|\bOR\b|\bIS\b|\bNOT\b)\s*', lambda m: f" {m.group(1).upper()} ", code, flags=re.IGNORECASE)
            code = re.sub(r'\s+', ' ', code)
            canonical_tokens.append(code)

    reconstructed = "".join(canonical_tokens).strip()

    # 4. Strip redundant outer balanced parentheses
    # Ensures the leading '(' pairs strictly with the trailing ')' and does not close early (e.g. preserves '(a) AND (b)')
    s = reconstructed
    while s.startswith('(') and s.endswith(')'):
        sub_tokens = re.split(pattern, s)
        total_code_chars = sum(len(tok) for idx, tok in enumerate(sub_tokens) if idx % 2 == 0)
        seen_code_chars = 0
        depth = 0
        closed_early = False
        
        for idx, tok in enumerate(sub_tokens):
            if idx % 2 == 1:
                continue
            for char in tok:
                seen_code_chars += 1
                if char == '(':
                    depth += 1
                elif char == ')':
                    depth -= 1
                    if depth < 0:
                        closed_early = True
                        break
                    if depth == 0 and seen_code_chars < total_code_chars:
                        closed_early = True
                        break
            if closed_early:
                break
                
        if not closed_early and depth == 0:
            s = s[1:-1].strip()
        else:
            break
            
    result = s.strip()
    if diag:
        print(f"normalized result repr: {repr(result)}", file=sys.stderr)
    return result

if __name__ == '__main__':
    diag_mode = False
    args = sys.argv[1:]
    if '--diag' in args:
        diag_mode = True
        args.remove('--diag')
    if args:
        print(quote_aware_normalize(args[0], diag=diag_mode))
