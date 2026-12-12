#!/usr/bin/env python3
"""
DIGITALMUID V4.3 — HOSTINGER STAGING ARTIFACT PACKAGER
Generates a clean, production-ready staging deployment ZIP archive for Hostinger Node.js.
Excludes dev tools, tests, secrets, and conflicting static configs.
Includes dist/, server/protected_downloads/, package.json, package-lock.json, .htaccess, .env.example, sitemap.xml, robots.txt.
"""

import os
import zipfile
import hashlib
import json

ARCHIVE_NAME = "digitalmuid-v4.3-hostinger-staging.zip"

def sha256_file(filepath):
    h = hashlib.sha256()
    with open(filepath, "rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()

def main():
    print("=== DIGITALMUID V4.3: CREATING HOSTINGER STAGING ARTIFACT ===")
    
    # 1. Preflight checks
    assert os.path.exists("dist/server.cjs"), "Missing dist/server.cjs! Run npm run build first."
    assert os.path.exists("dist/index.html"), "Missing dist/index.html!"
    assert os.path.exists(".htaccess"), "Missing root .htaccess!"
    assert os.path.exists("package.json"), "Missing package.json!"
    assert os.path.exists("package-lock.json"), "Missing package-lock.json!"
    
    # Check start command in package.json
    with open("package.json", "r") as f:
        pkg = json.load(f)
    start_cmd = pkg.get("scripts", {}).get("start", "")
    assert start_cmd == "node dist/server.cjs", f"package.json start command must be 'node dist/server.cjs', got '{start_cmd}'"
    print("✓ package.json start script verified: 'node dist/server.cjs'")
    
    # Check .htaccess exemptions
    with open(".htaccess", "r") as f:
        ht_content = f.read()
    assert "^/api/" in ht_content, "Missing /api/ exemption in .htaccess!"
    assert "^/health" in ht_content, "Missing /health exemption in .htaccess!"
    print("✓ .htaccess API and Health exemptions verified")
    
    # Check server/protected_downloads/
    protected_files = [
        "server/protected_downloads/10-high-converting-meta-ads-copy-frameworks.pdf",
        "server/protected_downloads/meta-ads-campaign-planner-workbook.pdf",
        "server/protected_downloads/pre-launch-tracking-audit-checklist.pdf",
        "server/protected_downloads/the-ad-budget-break-even-calculator.pdf",
        "server/protected_downloads/the-ad-budget-break-even-calculator.xlsx"
    ]
    for pf in protected_files:
        assert os.path.exists(pf), f"Missing protected file: {pf}"
        print(f"✓ Verified protected file: {pf} ({os.path.getsize(pf)} bytes)")
        
    # Collect files to package
    files_to_add = []
    
    # dist/ tree
    for root, dirs, files in os.walk("dist"):
        for file in files:
            if file in ["static.json", "vercel.json"]:
                continue
            full_path = os.path.join(root, file)
            arcname = os.path.relpath(full_path, ".")
            files_to_add.append((full_path, arcname))
            
    # server/protected_downloads/ tree
    for pf in protected_files:
        files_to_add.append((pf, pf))
        
    # Root configs required for Hostinger
    root_files = [
        "package.json",
        "package-lock.json",
        ".htaccess",
        ".env.example",
        "robots.txt",
        "sitemap.xml",
        "404.html",
        "410.html"
    ]
    for rf in root_files:
        if os.path.exists(rf):
            files_to_add.append((rf, rf))
            
    # Ensure no secrets or conflicting static files are included
    for full_path, arcname in files_to_add:
        assert not arcname.endswith(".env"), f"CRITICAL: .env file found in manifest: {arcname}"
        assert "node_modules" not in arcname, f"CRITICAL: node_modules found in manifest: {arcname}"
        assert arcname not in ["static.json", "vercel.json"], f"CRITICAL: Conflicting static config included: {arcname}"

    print(f"\nPackaging {len(files_to_add)} files into {ARCHIVE_NAME}...")
    
    # Create the zip archive with deterministic ordering
    files_to_add.sort(key=lambda x: x[1])
    
    if os.path.exists(ARCHIVE_NAME):
        os.remove(ARCHIVE_NAME)
        
    with zipfile.ZipFile(ARCHIVE_NAME, "w", zipfile.ZIP_DEFLATED) as zf:
        for full_path, arcname in files_to_add:
            zf.write(full_path, arcname=arcname)
            
    archive_size = os.path.getsize(ARCHIVE_NAME)
    archive_sha256 = sha256_file(ARCHIVE_NAME)
    
    print("\n========================================================")
    print(f"SUCCESS: Staging deployment archive created successfully")
    print(f"Archive File:    {ARCHIVE_NAME}")
    print(f"Total Files:     {len(files_to_add)}")
    print(f"Archive Size:    {archive_size:,} bytes ({archive_size / 1024 / 1024:.2f} MB)")
    print(f"SHA-256 Checksum: {archive_sha256}")
    print("========================================================")
    
    # Verify archive readability and entry hashes
    with zipfile.ZipFile(ARCHIVE_NAME, "r") as zf:
        entries = zf.namelist()
        assert len(entries) == len(files_to_add)
        for full_path, arcname in files_to_add:
            data = zf.read(arcname)
            orig_data = open(full_path, "rb").read()
            assert hashlib.sha256(data).hexdigest() == hashlib.sha256(orig_data).hexdigest()
    print("✓ Archive verified byte-for-byte and all entries intact.")

if __name__ == "__main__":
    main()
