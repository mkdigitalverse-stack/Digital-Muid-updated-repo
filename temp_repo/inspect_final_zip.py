import os
import zipfile
import hashlib

ZIP_NAME = "DigitalMuid_V43_GitHub_Fix_Bundle_FINAL.zip"
TARGET_FILES = [
    "server/paymentFulfillment.js",
    "server/paymentRoutes.js",
    "server/paymentWebhook.js",
    "server/mailerService.js",
    "tests/payment_routes_and_webhook_regression_test.ts",
    "server.ts",
    "tests/p0_server_pipeline_integration_test.ts"
]

def compute_sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()

def main():
    print("=== TASK A: FINAL ZIP SOURCE VERIFICATION ===")
    if not os.path.exists(ZIP_NAME):
        print(f"Error: {ZIP_NAME} not found!")
        return

    with zipfile.ZipFile(ZIP_NAME, "r") as zf:
        namelist = zf.namelist()
        print(f"Total entries in ZIP: {len(namelist)}")
        print(f"Entries: {namelist}")
        
        assert sorted(namelist) == sorted(TARGET_FILES), "ZIP entry mismatch with required 7 files!"
        print("✅ ZIP contains exactly the seven required files.")

        print("\n--- FILE SIZES AND SHA-256 HASHES (ZIP EXTRACTED) ---")
        for f in TARGET_FILES:
            data = zf.read(f)
            size = len(data)
            sha = compute_sha256_bytes(data)
            print(f"{f}: {size} bytes | SHA-256: {sha}")

if __name__ == "__main__":
    main()
