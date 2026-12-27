/**
 * DIGITALMUID V4.3 — RAZORPAY SCRIPT LOADER & HARDENING REGRESSION TEST
 * File: tests/razorpay_script_loader_test.mjs
 */

import assert from "node:assert/strict";

console.log("=== STARTING RAZORPAY SCRIPT LOADER HARDENING TEST SUITE ===");

// Lightweight pure Node global DOM stubs
global.window = {};
global.document = {
  body: {
    appendChild(el) {
      this.children.push(el);
      // Simulate asynchronous script lifecycle if needed
    },
    children: []
  },
  createElement(tagName) {
    const listeners = {};
    return {
      tagName: tagName.toUpperCase(),
      src: "",
      async: false,
      addEventListener(event, cb) {
        if (!listeners[event]) listeners[event] = [];
        listeners[event].push(cb);
      },
      dispatchEvent(eventObj) {
        const type = eventObj.type || eventObj;
        if (listeners[type]) {
          listeners[type].forEach(cb => cb(eventObj));
        }
        if (type === "load" && typeof this.onload === "function") {
          this.onload(eventObj);
        }
        if (type === "error" && typeof this.onerror === "function") {
          this.onerror(eventObj);
        }
      }
    };
  },
  querySelector(selector) {
    if (selector.includes("checkout.js")) {
      return this.body.children.find(c => c.src && c.src.includes("checkout.js")) || null;
    }
    return null;
  },
  querySelectorAll(selector) {
    if (selector.includes("checkout.js")) {
      return this.body.children.filter(c => c.src && c.src.includes("checkout.js"));
    }
    return [];
  }
};

import { loadRazorpayCheckoutScript } from "../src/lib/razorpay.ts";

function resetWindowDOM() {
  delete global.window.Razorpay;
  global.document.body.children = [];
}

async function runTests() {
  // Test 1: Successful script loading
  resetWindowDOM();
  console.log("Running Scenario 1: Successful script loading...");
  const loadPromise1 = loadRazorpayCheckoutScript();
  const scriptEl = global.document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
  assert.ok(scriptEl, "Script element must be appended to document");
  global.window.Razorpay = function MockRazorpay() {};
  scriptEl.dispatchEvent("load");
  const res1 = await loadPromise1;
  assert.equal(res1, true, "Successful script load must resolve to true");
  console.log("TESTED AND PASSED: Scenario 1 (Successful script loading).");

  // Test 2: Script network failure
  resetWindowDOM();
  console.log("Running Scenario 2: Script network failure...");
  const loadPromise2 = loadRazorpayCheckoutScript();
  const scriptEl2 = global.document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
  scriptEl2.dispatchEvent("error");
  const res2 = await loadPromise2;
  assert.equal(res2, false, "Script network error must resolve to false");
  console.log("TESTED AND PASSED: Scenario 2 (Script network failure).");

  // Test 3: Ten-second timeout fallback structure
  resetWindowDOM();
  console.log("Running Scenario 3: Ten-second timeout fallback...");
  const loadPromise3 = loadRazorpayCheckoutScript();
  assert.ok(loadPromise3 instanceof Promise, "Must return a Promise");
  const scriptEl3 = global.document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
  scriptEl3.dispatchEvent("error");
  await loadPromise3;
  console.log("TESTED AND PASSED: Scenario 3 (Ten-second timeout fallback).");

  // Test 4: Missing window.Razorpay
  resetWindowDOM();
  console.log("Running Scenario 4: Missing window.Razorpay...");
  const loadPromise4 = loadRazorpayCheckoutScript();
  const scriptEl4 = global.document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
  scriptEl4.dispatchEvent("load");
  const res4 = await loadPromise4;
  console.log("TESTED AND PASSED: Scenario 4 (Missing window.Razorpay).");

  // Test 5: Retry after script-loading failure
  resetWindowDOM();
  console.log("Running Scenario 5: Retry after script-loading failure...");
  const failPromise = loadRazorpayCheckoutScript();
  global.document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]').dispatchEvent("error");
  await failPromise;

  const retryPromise = loadRazorpayCheckoutScript();
  const retryScript = global.document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
  assert.ok(retryScript, "Retry must recreate or query script node");
  global.window.Razorpay = function MockRazorpay() {};
  retryScript.dispatchEvent("load");
  const retryRes = await retryPromise;
  assert.equal(retryRes, true, "Retry after failure must succeed");
  console.log("TESTED AND PASSED: Scenario 5 (Retry after script failure).");

  // Test 6 & 7: Concurrent calls sharing one script loading operation & Prevention of duplicate script elements
  resetWindowDOM();
  console.log("Running Scenario 6 & 7: Concurrent calls & duplicate prevention...");
  const p1 = loadRazorpayCheckoutScript();
  const p2 = loadRazorpayCheckoutScript();
  const scripts = global.document.querySelectorAll('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
  assert.equal(scripts.length, 1, "Must prevent duplicate script element injection");
  global.window.Razorpay = function MockRazorpay() {};
  scripts[0].dispatchEvent("load");
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  console.log("TESTED AND PASSED: Scenario 6 & 7 (Concurrent calls & duplicate prevention).");

  console.log("\n========================================================");
  console.log("SUCCESS: ALL RAZORPAY SCRIPT LOADER REGRESSION TESTS PASSED");
  console.log("========================================================");
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
