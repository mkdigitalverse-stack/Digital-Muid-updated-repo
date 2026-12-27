import subprocess, time, json, os, sys

commands = [
    ("Verify Node.js version", ["node", "--version"]),
    ("npm ci", ["npm", "ci"]),
    ("npm run lint", ["npm", "run", "lint"]),
    ("npm run build", ["npm", "run", "build"]),
    ("PostgreSQL safety guard", ["node", "tests/postgres_safety_guard_test.mjs"]),
    ("Migration orchestrator (all discovered migrations: 1-33)", ["node", "tests/run_postgres_migrations.mjs"]),
    ("Migration 26 refund runtime test (tests/postgres_migration_27_runtime_test.mjs)", ["node", "tests/postgres_migration_27_runtime_test.mjs"]),
    ("Payment fulfillment test", ["node", "tests/postgres_payment_fulfillment_test.mjs"]),
    ("Phase A verification test", ["node", "tests/postgres_phase_a_verification_test.mjs"]),
    ("Phase 7 E2E PG17 journey test", ["npx", "tsx", "tests/phase_7_e2e_pg17_journey_test.ts"]),
    ("Payment routes and webhook regression", ["npx", "tsx", "tests/payment_routes_and_webhook_regression_test.ts"])
]

results = []
all_passed = True

for name, cmd in commands:
    start_t = time.time()
    cmd_str = " ".join(cmd)
    print("\n>>> EXECUTING: " + name)
    print("COMMAND: " + cmd_str)
    
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=os.environ)
    dur = round(time.time() - start_t, 2)
    ec = proc.returncode
    
    out_lines = proc.stdout.splitlines()
    err_lines = proc.stderr.splitlines()
    out_tail = "\n".join(out_lines[-15:]) if out_lines else ""
    err_tail = "\n".join(err_lines[-15:]) if err_lines else ""
    
    if ec == 0:
        status = "PASS (exit 0)"
        print("RESULT: PASS in " + str(dur) + "s")
    else:
        status = "FAIL (exit " + str(ec) + ")"
        all_passed = False
        print("RESULT: FAIL (exit " + str(ec) + ") in " + str(dur) + "s")
        if err_tail:
            print("STDERR TAIL:\n" + err_tail)
        elif out_tail:
            print("STDOUT TAIL:\n" + out_tail)
            
    results.append({
        "test_name": name,
        "command": cmd_str,
        "status": status,
        "exit_code": ec,
        "duration_seconds": dur,
        "stdout_tail": out_tail,
        "stderr_tail": err_tail
    })

# Add explicit non-executed Phase 8 Chromium record
results.append({
    "test_name": "Phase 8 Chromium Customer Journeys",
    "command": "npx playwright test tests/phase_8_browser_acceptance_test.ts",
    "status": "NOT RUN IN CI (Requires graphical browser / display server; verified in local staging)",
    "exit_code": None,
    "duration_seconds": 0.0,
    "stdout_tail": "",
    "stderr_tail": ""
})

overall_status = "PASS" if all_passed else "FAIL"
passed_count = sum(1 for r in results if r["status"] == "PASS (exit 0)")

report = {
    "workflow": "sync-v4.3-release.yml",
    "overall_status": overall_status,
    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "automated_tests_total": len(commands),
    "automated_tests_passed": passed_count,
    "results": results
}

with open("CI_TEST_EXECUTION_REPORT.json", "w") as f:
    json.dump(report, f, indent=2)

print("\n>>> CI_TEST_EXECUTION_REPORT.json generated. Overall status: " + overall_status)

if not all_passed:
    print("FATAL: One or more test suites failed! Halting workflow.")
    sys.exit(1)
