import os
import hashlib

TARGET_FILES = [
    "server/paymentFulfillment.js",
    "server/paymentRoutes.js",
    "server/paymentWebhook.js",
    "server/mailerService.js",
    "server.ts",
    "tests/payment_routes_and_webhook_regression_test.ts",
    "tests/p0_server_pipeline_integration_test.ts"
]

REFERENCE_DATA = {
    "server/paymentFulfillment.js": {
        "size": 70332,
        "sha256": "53bfbbb23e80b0bdec51cf6647c8c2ed195972edf43d78ed7dd0230446bbf1c4"
    },
    "server/paymentRoutes.js": {
        "size": 206084,
        "sha256": "258f4ab218e3759dfbf60b87eea00fae94da36d5481d5a691803b6a052c5159a"
    },
    "server/paymentWebhook.js": {
        "size": 44858,
        "sha256": "f4886ce825d500e4284793dde3a6b2fcc734167da5e617e491e53f1a1f48fc14"
    },
    "server/mailerService.js": {
        "size": 71855,
        "sha256": "eb869a3e7e967edb06984c2cc282a2d859721c7e3c13fe8aecea0cd2fd92d41c"
    },
    "server.ts": {
        "size": 19841,
        "sha256": "df132880e4642eed5034abf73a581d83b8b2b42b32bfe6450a550e6b337aab71"
    },
    "tests/payment_routes_and_webhook_regression_test.ts": {
        "size": 187552,
        "sha256": "168770ea5b7b4cd2058238a8865dada3bf0f9ec97fb853613da999808d3fbc93"
    },
    "tests/p0_server_pipeline_integration_test.ts": {
        "size": 22837,
        "sha256": "f2e00dfcc87f5f8edd2c65301cabd7565cf7c867bc98cf467d1a1c901c10b385"
    }
}

def compute_sha256(filepath):
    sha = hashlib.sha256()
    with open(filepath, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            sha.update(chunk)
    return sha.hexdigest()

def main():
    print("=== DIGITALMUID V4.3 WORKSPACE FILE VERIFICATION REPORT ===")
    all_match = True
    
    for f in TARGET_FILES:
        accessible = os.path.exists(f)
        if not accessible:
            print(f"\nFile: {f}")
            print("  Accessible: FALSE")
            print("  Match: NO (File missing)")
            all_match = False
            continue

        size = os.path.getsize(f)
        sha = compute_sha256(f)
        ref = REFERENCE_DATA[f]

        size_match = (size == ref["size"])
        sha_match = (sha == ref["sha256"])
        matched = size_match and sha_match

        if not matched:
            all_match = False

        print(f"\nFile: {f}")
        print(f"  Accessible: TRUE")
        print(f"  Actual Byte Size: {size} (Reference: {ref['size']}) -> {'MATCH' if size_match else 'MISMATCH'}")
        print(f"  Actual SHA-256:   {sha}")
        print(f"  Reference SHA-256: {ref['sha256']}")
        print(f"  Match Result:     {'MATCH (EXACT_BYTE_MATCH)' if matched else 'MISMATCH'}")

    print(f"\n============================================================")
    print(f"OVERALL VERIFICATION RESULT: {'ALL 7 FILES MATCH EXACTLY' if all_match else 'DISCREPANCIES FOUND'}")
    print(f"============================================================")

if __name__ == "__main__":
    main()
