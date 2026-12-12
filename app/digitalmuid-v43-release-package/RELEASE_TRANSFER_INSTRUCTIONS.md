# DigitalMuid V4.3 — Release Transfer Instructions

## Objective
Apply the 13 approved V4.3 release files to a fresh `v4.3-release` branch based on the latest `main` commit.

## Procedure
1. Clone the repository and checkout `main`:
   ```bash
   git clone https://github.com/mkdigitalverse-stack/Digital-Muid-updated-repo.git
   cd Digital-Muid-updated-repo
   git checkout main
   git pull origin main
   ```
2. Create and checkout the release branch:
   ```bash
   git checkout -b v4.3-release
   ```
3. Transfer the 13 approved files from the release package into the working repository tree.
4. Verify checksums against `RELEASE_CHECKSUMS.sha256`:
   ```bash
   sha256sum -c RELEASE_CHECKSUMS.sha256
   ```
5. Commit and push the release branch:
   ```bash
   git add .
   git commit -m "chore(release): apply DigitalMuid V4.3 release package"
   git push origin v4.3-release
   ```
