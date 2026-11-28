import re
expr = "(credit_note_number IS NOT NULL) AND (credit_note_number = ' \t\n\r\x0c\x0b')"
pattern = r"(E'(?:\\.|''|[^'])*'|e'(?:\\.|''|[^'])*'|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\")"
tokens = re.split(pattern, expr)
print("Tokens:", tokens)
for i in range(0, len(tokens) - 2, 2):
    code_frag = tokens[i]
    match = re.search(r'\bbtrim\s*\(\s*([a-zA-Z0-9_]+)\s*,\s*$', code_frag, re.IGNORECASE)
    print(f"i={i}, code_frag={repr(code_frag)}, match={match}")
    if match:
        print("group1:", match.group(1))
        next_code = tokens[i+2] if i + 2 < len(tokens) else ""
        print("next_code:", repr(next_code))
        print("next_code match )?", bool(re.match(r'^\s*\)', next_code)))
