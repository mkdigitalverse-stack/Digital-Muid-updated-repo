import re
expr = "(credit_note_number IS NOT NULL) AND (credit_note_number = ' \t\n\r\x0c\x0b')"
pattern = r"(E'(?:\\.|''|[^'])*'|e'(?:\\.|''|[^'])*'|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\")"
tokens = re.split(pattern, expr)
print("tokens:", tokens)
for i in range(0, len(tokens) - 2, 2):
    code_frag = tokens[i]
    match = re.search(r'\bbtrim\s*\(\s*([a-zA-Z0-9_]+)\s*,\s*$', code_frag, re.IGNORECASE)
    print(i, repr(code_frag), match)
