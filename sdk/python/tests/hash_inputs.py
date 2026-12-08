"""Hand-written expectations for hashing. `normalized` / `canonical` are written BY HAND, not computed, so the test checks the
implementation against the written rule; the digests in fixtures/hash_cases.json are computed from them with hashlib. The
TypeScript port (lib/hashing.ts, tested by tests/hashing.test.ts) and a future JS SDK (Phase 8) must reproduce this file exactly.
Do not write a surrogate PAIR as two escapes ("\\ud83d\\ude00") in a case: Python sees two lone surrogates, JavaScript sees one emoji."""
NBSP = " "

TEXT_CASES = [
    ("empty", "", ""),
    ("plain", "abc", "abc"),
    ("outer whitespace", "  hello world \n", "hello world"),
    ("inner runs", "a  b\t\tc\n\nd\r\ne\ff\vg", "a b c d e f g"),
    ("case is kept", "Hello HELLO hello", "Hello HELLO hello"),
    ("punctuation is kept", "a , b . c", "a , b . c"),
    ("nbsp is not collapsed", "a" + NBSP + "b", "a" + NBSP + "b"),
    ("nfd becomes nfc", "é", "é"),
    ("already nfc", "é", "é"),
    ("cjk and emoji", "日本語  \U0001F600", "日本語 \U0001F600"),
    ("lone surrogate becomes U+FFFD", "a\ud800b", "a�b"),
    ("only whitespace", " \t\n ", ""),
    # Added with the TypeScript port (P3.9b): characters that look like whitespace or text but must be left alone.
    ("surrogate pair is kept", "a\U0001F600b", "a\U0001F600b"),
    ("two lone surrogates, low then high", "\udc00\ud800", "��"),
    ("ideographic and no-break spaces are kept", "a　b c", "a　b c"),
    ("zero width space and line separator are kept", "a​b c\u0085d", "a​b c\u0085d"),
    ("control characters other than whitespace are kept", "a\x00b\x1fc", "a\x00b\x1fc"),
    ("nfc not nfkc: ligatures stay", "ﬁ", "ﬁ"),
    ("hangul jamo compose", "한", "한"),
    ("long runs collapse", " " * 500 + "x" + " " * 500 + "y" + " " * 500, "x y"),
]

# (name, value, canonical json written by hand)
JSON_CASES = [
    ("empty object", {}, "{}"),
    ("keys are sorted", {"b": 1, "a": 2}, '{"a":2,"b":1}'),
    ("nested and ordered", {"z": [3, {"y": None, "x": True}], "a": "s"}, '{"a":"s","z":[3,{"x":true,"y":null}]}'),
    ("unicode is not escaped", {"k": "é日"}, '{"k":"é日"}'),
    ("chat messages", [{"role": "user", "content": "hi"}], '[{"content":"hi","role":"user"}]'),
    ("integers", [1, -2, 0], "[1,-2,0]"),
    ("strings keep their whitespace", {"a": "x  y"}, '{"a":"x  y"}'),
    # Added with the TypeScript port (P3.9b).
    # Keys sort by code point: "a" < U+E000 < U+1F600. A UTF-16 sort would put the emoji (D83D) before U+E000.
    ("keys sort by code point, astral last", {"\U0001F600": 1, "": 2, "a": 3}, '{"a":3,"":2,"\U0001F600":1}'),
    ("control characters and quotes are escaped", {"k": 'a\x00\x01\x1f\b\f\n\r\t"\\/'}, '{"k":"a\\u0000\\u0001\\u001f\\b\\f\\n\\r\\t\\"\\\\/"}'),
    ("del and line separators are not escaped", {"k": "\x7f  "}, '{"k":"\x7f  "}'),
    ("largest safe integers", [9007199254740991, -9007199254740991], "[9007199254740991,-9007199254740991]"),
    ("empty key and nested empties", {"": [], "a": {}, "b": [[], {}]}, '{"":[],"a":{},"b":[[],{}]}'),
    ("booleans and null", [True, False, None], "[true,false,null]"),
    ("keys keep their whitespace and sort by code point", {"é": 2, " k ": 1}, '{" k ":1,"é":2}'),
    ("binary fractions format the same", [1.5, -0.25, 0.5], "[1.5,-0.25,0.5]"),
]

# Values with a lone surrogate. Python's canonical_json keeps the raw surrogate and only hash_value cleans it (to U+FFFD, one per
# surrogate), while the TypeScript canonicalJson already returns the cleaned text. So `canonical` here is the CLEANED text, and
# the tests compare clean(canonical_json(value)) in Python and canonicalJson(value) in TypeScript with it.
CLEANED_JSON_CASES = [
    ("lone surrogate in a value", {"k": "a\ud800b"}, '{"k":"a�b"}'),
    ("lone surrogate in a key", {"\udc00": 1}, '{"�":1}'),
]
