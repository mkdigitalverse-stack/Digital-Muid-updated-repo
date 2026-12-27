# DigitalMuid V4.3 — Release Rollback Instructions

## Objective
Revert release commits or abandon the `v4.3-release` branch without modifying or deleting `main`.

## Procedure
1. **Abandoning Release Branch (Pre-Merge):**
   Simply delete or ignore the `v4.3-release` branch in GitHub or locally (`git branch -D v4.3-release`). The `main` branch and live website remain completely untouched.
2. **Reverting Post-Merge (If necessary):**
   If `v4.3-release` was merged to `main` and an anomaly occurred:
   ```bash
   git checkout main
   git revert -m 1 <merge-commit-sha>
   git push origin main
   ```
   Alternatively, restore the previous stable deployment tag or commit hash in Hostinger.
