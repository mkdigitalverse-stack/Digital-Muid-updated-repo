import os
import zipfile
import hashlib

source_dir = "/app/applet"
zip_path = "/tmp/digitalmuid-v43-isolated-test-source.zip"

excluded_dirs = {"node_modules", "dist", ".aistudio", ".git", "supabase/.temp"}
excluded_files = {".env", ".firebaserc", "digitalmuid-v43-isolated-test-source.zip", "create_isolated_archive.py"}

included_files = []
excluded_count = 0

print("Scanning source directory...")
for root, dirs, files in os.walk(source_dir):
    # Prune excluded directories in-place
    dirs[:] = [d for d in dirs if os.path.relpath(os.path.join(root, d), source_dir) not in excluded_dirs and not d.startswith(".git")]
    
    for file in files:
        rel_path = os.path.relpath(os.path.join(root, file), source_dir)
        if rel_path in excluded_files or rel_path.startswith("node_modules/") or rel_path.startswith("dist/") or rel_path.startswith(".aistudio/") or rel_path.startswith("supabase/.temp/"):
            excluded_count += 1
            continue

        included_files.append((os.path.join(root, file), rel_path))

print(f"Total included files: {len(included_files)}")
print(f"Total excluded files: {excluded_count}")

# Calculate SHA256 manifest
manifest = {}
print("Calculating SHA-256 hashes...")
for full_p, rel_path in included_files:
    sha256 = hashlib.sha256()
    with open(full_p, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            sha256.update(chunk)
    manifest[rel_path] = sha256.hexdigest()

# Create ZIP
print(f"Creating ZIP archive at {zip_path}...")
with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
    for full_p, rel_path in included_files:
        zf.write(full_p, rel_path)

archive_size = os.path.getsize(zip_path)
print(f"Archive size: {archive_size} bytes ({archive_size / (1024*1024):.2f} MB)")

# Verify archive
print("Verifying archive integrity...")
verification_passed = True
with zipfile.ZipFile(zip_path, "r") as zf:
    bad_file = zf.testzip()
    if bad_file:
        print(f"Bad file in zip: {bad_file}")
        verification_passed = False
    else:
        print("zipfile.testzip() passed with no corruption.")
        
    for full_p, rel_path in included_files:
        try:
            archived_data = zf.read(rel_path)
            h = hashlib.sha256(archived_data).hexdigest()
            if h != manifest[rel_path]:
                print(f"Hash mismatch for {rel_path}")
                verification_passed = False
        except Exception as e:
            print(f"Error reading {rel_path} from zip: {e}")
            verification_passed = False

print(f"Verification result: {'PASS' if verification_passed else 'FAIL'}")
