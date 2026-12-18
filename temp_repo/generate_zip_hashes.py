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

def main():
    print("=== DIGITALMUID V4.3 FINAL ZIP HASH & SIZE REFERENCE ===")
    if not os.path.exists(ZIP_NAME):
        print(f"Error: {ZIP_NAME} not found.")
        return

    with zipfile.ZipFile(ZIP_NAME, "r") as zf:
        for f in TARGET_FILES:
            content = zf.read(f)
            size = len(content)
            sha = hashlib.sha256(content).hexdigest()
            print(f"\nFile: {f}")
            print(f"Size: {size} bytes")
            print(f"SHA-256: {sha}")

if __name__ == "__main__":
    main()
