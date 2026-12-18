import os
import zipfile
import hashlib

TARGET_FILES = [
    "server/paymentFulfillment.js",
    "server/paymentRoutes.js",
    "server/paymentWebhook.js",
    "server/mailerService.js",
    "tests/payment_routes_and_webhook_regression_test.ts",
    "server.ts",
    "tests/p0_server_pipeline_integration_test.ts"
]

ZIP_NAME = "DigitalMuid_V43_GitHub_Fix_Bundle_FINAL.zip"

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
    print("=== BUILDING DIGITALMUID V4.3 FINAL GITHUB FIX BUNDLE ===")
    
    file_stats = {}
    for rel_path in TARGET_FILES:
        if not os.path.exists(rel_path):
            raise FileNotFoundError(f"Required file not found in workspace: {rel_path}")
        
        size = os.path.getsize(rel_path)
        sha = compute_sha256(rel_path)
        with open(rel_path, "rb") as f:
            content = f.read()
            
        file_stats[rel_path] = {
            "size": size,
            "sha256": sha,
            "content": content
        }
        print(f" [OK] {rel_path} ({size} bytes, sha256: {sha})")

    # Create ZIP archive
    print(f"\nCreating ZIP archive: {ZIP_NAME}...")
    with zipfile.ZipFile(ZIP_NAME, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel_path in TARGET_FILES:
            zf.write(rel_path, arcname=rel_path)
            
    print(f"ZIP archive created successfully: {os.path.abspath(ZIP_NAME)}")
    
    # Verify ZIP contents and byte-for-byte parity
    print("\nVerifying ZIP archive entries and byte-for-byte integrity...")
    with zipfile.ZipFile(ZIP_NAME, "r") as zf:
        namelist = zf.namelist()
        print(f"Archive entry count: {len(namelist)}")
        
        assert len(namelist) == len(TARGET_FILES), f"Expected {len(TARGET_FILES)} entries, found {len(namelist)}"
        
        for rel_path in TARGET_FILES:
            assert rel_path in namelist, f"Missing entry in zip: {rel_path}"
            
            with zf.open(rel_path, "r") as zef:
                zip_bytes = zef.read()
                
            orig_bytes = file_stats[rel_path]["content"]
            assert zip_bytes == orig_bytes, f"Byte mismatch in {rel_path}"
            zip_sha = hashlib.sha256(zip_bytes).hexdigest()
            assert zip_sha == file_stats[rel_path]["sha256"], f"SHA256 mismatch in {rel_path}"
            print(f" [VERIFIED] {rel_path} -> exact match ({len(zip_bytes)} bytes, hash verified)")

    print(f"\n============================================================")
    print(f"SUCCESS: {ZIP_NAME} created and verified with exactly {len(TARGET_FILES)} files.")
    print(f"============================================================")

if __name__ == "__main__":
    main()
