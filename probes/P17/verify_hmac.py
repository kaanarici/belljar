#!/usr/bin/env python3
"""Independent Python 3 HMAC-SHA256 raw-body webhook verifier (R16).
Usage: python3 verify_hmac.py <rawBodyFile> <timestamp> <signatureHeader> <secret>
"""
import hashlib
import hmac
import json
import sys

if len(sys.argv) != 5:
    sys.stderr.write("usage: python3 verify_hmac.py <rawBodyFile> <timestamp> <signatureHeader> <secret>\n")
    sys.exit(2)

raw_body_file, timestamp, signature_header, secret = sys.argv[1:5]

with open(raw_body_file, "rb") as f:
    raw_body = f.read()

signed_bytes = (timestamp + ".").encode("utf-8") + raw_body
expected_hex = hmac.new(secret.encode("utf-8"), signed_bytes, hashlib.sha256).hexdigest()

sig = signature_header.strip()
if not sig.startswith("v1=") or len(sig) != 67:
    print(json.dumps({"verifier": "python", "ok": False, "reason": "bad_header_format", "rawBytes": len(raw_body)}))
    sys.exit(1)

ok = hmac.compare_digest(sig[3:], expected_hex)
print(json.dumps({"verifier": "python", "ok": ok, "rawBytes": len(raw_body)}))
sys.exit(0 if ok else 1)
