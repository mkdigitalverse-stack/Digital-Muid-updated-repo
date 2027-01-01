/**
 * Offline integrity checks for the static XLSX assets currently in the repository.
 *
 * The former spreadsheet builder and upload script were removed. This test checks
 * the checked-in calculator workbook against the historical calculator spec and
 * reports any .xlsx-named asset that is not actually a valid OOXML workbook.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();
const MAX_ZIP_OUTPUT = 4 * 1024 * 1024;
const SERIALIZED_COLUMN_WIDTH_OFFSET = 0.83203125;
const DISTRIBUTED_XLSX_ASSETS = [
  "downloads/the-ad-budget-break-even-calculator.xlsx",
  "server/protected_downloads/the-ad-budget-break-even-calculator.xlsx",
  "downloads/thought-leadership-os.xlsx",
  "public/downloads/thought-leadership-os.xlsx"
];
const CALCULATOR_ASSET = "server/protected_downloads/the-ad-budget-break-even-calculator.xlsx";

const formula = (value) => ({ type: "Formula", value });

// This is the historical calculator spec, retained only for validating the
// checked-in static calculator workbook.
const CALCULATOR_WORKBOOK_SPEC = [
  {
    name: "Unit Economics",
    widths: [45, 18, 55],
    rows: [
      ["DIGITAL MUID — META ADS UNIT ECONOMICS & BREAK-EVEN CALCULATOR", "", ""],
      ["Confidential & Proprietary Operating System", "", ""],
      ["", "", ""],
      ["1. PRODUCT & MARGIN INPUTS", "VALUE", "NOTES / FORMULA"],
      ["Selling Price per Unit (Gross Revenue)", 1999, "Selling price to customer in INR"],
      ["Cost of Goods Sold (COGS)", 450, "Direct manufacturing, licensing or fulfillment cost"],
      ["Packaging & Shipping Cost", 120, "Physical shipping, handling, or delivery fee"],
      ["Payment Gateway Fee % (Razorpay/Stripe)", 0.02, "Standard 2.0% gateway transaction fee"],
      ["GST on Payment Gateway Fee (18%)", 0.0036, "18% GST applicable on gateway fee"],
      ["Total Payment Gateway Cost per Unit", formula("B5*(B8+B9)"), "=Price * (Gateway Fee + GST)"],
      ["Net Margin per Unit (Before Ad Spend)", formula("B5-B6-B7-B10"), "Gross Profit available for ad acquisition"],
      ["Net Margin %", formula("B11/B5"), "Gross profit margin percentage"],
      ["", "", ""],
      ["2. BREAK-EVEN ADVERTISING THRESHOLDS", "VALUE", "STRATEGIC MEANING"],
      ["Break-Even ROAS", formula("1/B12"), "Minimum ROAS required to not lose money on ad spend"],
      ["Break-Even CPA (Max Allowable Ad Spend)", formula("B11"), "Maximum you can spend to acquire 1 customer before losing money"],
      ["Target Desired Net Profit Margin %", 0.25, "Target net profit margin after all ad spend (e.g. 25%)"],
      ["Target Max CPA for Desired Profit", formula("B11*(1-B17)"), "Target CPA needed to hit your desired profit margin"],
      ["Target ROAS for Desired Profit", formula("B5/B18"), "Target ROAS needed inside Meta Ads Manager"]
    ]
  },
  {
    name: "ROAS Forecaster",
    widths: [20, 18, 20, 22, 18, 20],
    rows: [
      ["DIGITAL MUID — TARGET ROAS & PROFIT FORECASTER", "", "", "", "", ""],
      ["", "", "", "", "", ""],
      ["Monthly Ad Spend", "Projected ROAS", "Gross Revenue", "Product & Ops Costs", "Total Ad Spend", "Net Profit (INR)"],
      [25000, 2.5, formula("A4*B4"), formula("C4*0.3"), formula("A4"), formula("C4-D4-E4")],
      [50000, 2.8, formula("A5*B5"), formula("C5*0.3"), formula("A5"), formula("C5-D5-E5")],
      [100000, 3.0, formula("A6*B6"), formula("C6*0.3"), formula("A6"), formula("C6-D6-E6")],
      [250000, 2.6, formula("A7*B7"), formula("C7*0.3"), formula("A7"), formula("C7-D7-E7")],
      [500000, 2.4, formula("A8*B8"), formula("C8*0.3"), formula("A8"), formula("C8-D8-E8")]
    ]
  },
  {
    name: "Volume Scenarios",
    widths: [16, 16, 18, 20, 20, 22, 22],
    rows: [
      ["DIGITAL MUID — VOLUME SCENARIO PLANNER", "", "", "", "", "", ""],
      ["Sales Orders", "Selling Price", "Gross Revenue", "Total Product COGS", "Estimated Ad Spend", "Net Margin Available", "Projected Net Profit"],
      [10, 1999, formula("A3*B3"), formula("A3*570"), formula("A3*700"), formula("C3-D3"), formula("F3-E3")],
      [25, 1999, formula("A4*B4"), formula("A4*570"), formula("A4*700"), formula("C4-D4"), formula("F4-E4")],
      [50, 1999, formula("A5*B5"), formula("A5*570"), formula("A5*680"), formula("C5-D5"), formula("F5-E5")],
      [100, 1999, formula("A6*B6"), formula("A6*570"), formula("A6*650"), formula("C6-D6"), formula("F6-E6")],
      [250, 1999, formula("A7*B7"), formula("A7*550"), formula("A7*650"), formula("C7-D7"), formula("F7-E7")],
      [500, 1999, formula("A8*B8"), formula("A8*530"), formula("A8*670"), formula("C8-D8"), formula("F8-E8")]
    ]
  },
  {
    name: "Daily Tracker",
    widths: [14, 32, 16, 14, 10, 12, 12, 20, 16, 12, 14, 14, 16, 12],
    rows: [
      ["DIGITAL MUID — DAILY CAMPAIGN PERFORMANCE TRACKER", "", "", "", "", "", "", "", "", "", "", "", "", ""],
      ["Date", "Campaign Name", "Ad Spend (INR)", "Impressions", "Clicks", "CTR %", "CPC (INR)", "Landing Page Views", "LP View Rate %", "Purchases", "Conv Rate %", "CPA (INR)", "Revenue (INR)", "ROAS"],
      ["2026-10-01", "TOF - Advantage+ Broad Test", 2500, 12000, 240, formula("E3/D3"), formula("C3/E3"), 185, formula("H3/E3"), 4, formula("J3/H3"), formula("C3/J3"), 7996, formula("M3/C3")],
      ["2026-10-02", "TOF - Advantage+ Broad Test", 3000, 15500, 310, formula("E4/D4"), formula("C4/E4"), 245, formula("H4/E4"), 6, formula("J4/H4"), formula("C4/J4"), 11994, formula("M4/C4")],
      ["2026-10-03", "MOF - 30D Engagers Retargeting", 1200, 4800, 120, formula("E5/D5"), formula("C5/E5"), 105, formula("H5/E5"), 3, formula("J5/H5"), formula("C5/J5"), 5997, formula("M5/C5")],
      ["2026-10-04", "BOF - 7D Cart Abandoners", 800, 1900, 65, formula("E6/D6"), formula("C6/E6"), 60, formula("H6/E6"), 2, formula("J6/H6"), formula("C6/J6"), 3998, formula("M6/C6")]
    ]
  }
];

let passed = 0;
let failed = 0;
const workbookCache = new Map();

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (error) {
    failed++;
    console.error(`  [FAIL] ${name}: ${error.message}`);
  }
}

function runUnzip(args, filePath) {
  const result = spawnSync("unzip", args, {
    encoding: "buffer",
    maxBuffer: MAX_ZIP_OUTPUT,
    timeout: 10000
  });
  if (result.error) {
    throw new Error(`Could not inspect ${filePath} with unzip: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = result.stderr?.toString("utf8").trim() || `exit status ${result.status}`;
    throw new Error(`${filePath}: ${detail}`);
  }
  return result.stdout;
}

function decodeXmlEntities(value) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(parseInt(code, 16)));
}

function parseAttributes(source) {
  const attributes = {};
  const regex = /([:\w-]+)="([^"]*)"/g;
  let match;
  while ((match = regex.exec(source)) !== null) {
    attributes[match[1]] = decodeXmlEntities(match[2]);
  }
  return attributes;
}

function parseSharedStrings(xml) {
  const strings = [];
  const items = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let item;
  while ((item = items.exec(xml)) !== null) {
    const textParts = [];
    const texts = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let text;
    while ((text = texts.exec(item[1])) !== null) {
      textParts.push(decodeXmlEntities(text[1]));
    }
    strings.push(textParts.join(""));
  }
  return strings;
}

function parseSheetCells(xml, sharedStrings) {
  const cells = new Map();
  const cellRegex = /<c\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let match;
  while ((match = cellRegex.exec(xml)) !== null) {
    const attributes = parseAttributes(match[1]);
    const ref = attributes.r;
    if (!ref) continue;

    const inner = match[2] || "";
    const formulaMatch = inner.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/);
    const valueMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
    const inlineMatch = inner.match(/<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>[\s\S]*?<\/is>/);

    if (formulaMatch) {
      cells.set(ref, { kind: "formula", formula: decodeXmlEntities(formulaMatch[1]) });
    } else if (attributes.t === "s" && valueMatch) {
      const index = Number.parseInt(valueMatch[1], 10);
      assert(Number.isInteger(index) && sharedStrings[index] !== undefined, `${ref} has an invalid shared string index`);
      cells.set(ref, { kind: "string", value: sharedStrings[index] });
    } else if (attributes.t === "inlineStr" && inlineMatch) {
      cells.set(ref, { kind: "string", value: decodeXmlEntities(inlineMatch[1]) });
    } else if (attributes.t === "str" && valueMatch) {
      cells.set(ref, { kind: "string", value: decodeXmlEntities(valueMatch[1]) });
    } else if (valueMatch) {
      const number = Number(valueMatch[1]);
      assert(Number.isFinite(number), `${ref} has a non-numeric value in a numeric cell`);
      cells.set(ref, { kind: "number", value: number });
    }
  }
  return cells;
}

function parseColumnWidths(xml) {
  const widths = [];
  const columns = /<col\b([^>]*?)\/>/g;
  let match;
  while ((match = columns.exec(xml)) !== null) {
    const attributes = parseAttributes(match[1]);
    const min = Number(attributes.min);
    const max = Number(attributes.max);
    const width = Number(attributes.width);
    assert(Number.isInteger(min) && Number.isInteger(max) && Number.isFinite(width), "Invalid worksheet column width");
    for (let column = min; column <= max; column++) {
      widths[column - 1] = width;
    }
  }
  return widths;
}

function inspectWorkbook(filePath) {
  const absolutePath = path.resolve(ROOT, filePath);
  assert(fs.existsSync(absolutePath), `${filePath} does not exist`);
  const buffer = fs.readFileSync(absolutePath);
  assert(
    buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      buffer[2] === 0x03 &&
      buffer[3] === 0x04,
    `${filePath} does not have a ZIP/XLSX signature`
  );

  runUnzip(["-tq", absolutePath], filePath);
  const entryNames = runUnzip(["-Z1", absolutePath], filePath)
    .toString("utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert(entryNames.length > 0, `${filePath} contains no ZIP entries`);
  for (const entryName of entryNames) {
    assert(!entryName.startsWith("/") && !entryName.includes("\\"), `${filePath} has an unsafe ZIP entry path: ${entryName}`);
    assert(!entryName.split("/").includes(".."), `${filePath} has an unsafe ZIP entry path: ${entryName}`);
  }

  const entrySet = new Set(entryNames);
  const readEntry = (entryName) => {
    assert(entrySet.has(entryName), `${filePath} is missing ${entryName}`);
    return runUnzip(["-p", absolutePath, entryName], filePath).toString("utf8");
  };
  for (const requiredEntry of [
    "[Content_Types].xml",
    "xl/workbook.xml",
    "xl/_rels/workbook.xml.rels"
  ]) {
    assert(entrySet.has(requiredEntry), `${filePath} is missing ${requiredEntry}`);
  }

  const workbookXml = readEntry("xl/workbook.xml");
  const relationshipXml = readEntry("xl/_rels/workbook.xml.rels");
  const relationships = new Map();
  const relationshipRegex = /<Relationship\b([^>]*?)\/>/g;
  let relationshipMatch;
  while ((relationshipMatch = relationshipRegex.exec(relationshipXml)) !== null) {
    const attributes = parseAttributes(relationshipMatch[1]);
    relationships.set(attributes.Id, attributes);
  }

  const sheets = [];
  const sheetRegex = /<sheet\b([^>]*?)\/>/g;
  let sheetMatch;
  while ((sheetMatch = sheetRegex.exec(workbookXml)) !== null) {
    const attributes = parseAttributes(sheetMatch[1]);
    const relationshipId = attributes["r:id"];
    const relationship = relationships.get(relationshipId);
    assert(relationship, `${filePath} has no relationship for sheet ${attributes.name}`);
    assert.notStrictEqual(relationship.TargetMode, "External", `${filePath} has an external worksheet relationship`);

    const target = relationship.Target.startsWith("/")
      ? relationship.Target.slice(1)
      : path.posix.join("xl", relationship.Target);
    const worksheetPath = path.posix.normalize(target);
    assert(!worksheetPath.startsWith("../"), `${filePath} has an unsafe worksheet target`);
    assert(entrySet.has(worksheetPath), `${filePath} is missing worksheet XML ${worksheetPath}`);
    sheets.push({ name: attributes.name, path: worksheetPath });
  }
  assert(sheets.length > 0, `${filePath} contains no worksheets`);

  const sharedStrings = entrySet.has("xl/sharedStrings.xml")
    ? parseSharedStrings(readEntry("xl/sharedStrings.xml"))
    : [];
  const worksheets = new Map(
    sheets.map(({ name, path: worksheetPath }) => [name, readEntry(worksheetPath)])
  );
  return { filePath, entrySet, sheets, sharedStrings, worksheets };
}

function colIndexToLetters(index) {
  let number = index + 1;
  let output = "";
  while (number > 0) {
    const remainder = (number - 1) % 26;
    output = String.fromCharCode(65 + remainder) + output;
    number = Math.floor((number - 1) / 26);
  }
  return output;
}

function walkCodeFiles(directory, output = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (["node_modules", "dist", ".git"].includes(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walkCodeFiles(fullPath, output);
    } else if (/\.(js|mjs|cjs|ts|tsx)$/.test(entry.name)) {
      output.push(fullPath);
    }
  }
  return output;
}

console.log("==============================================================================");
console.log("DIGITALMUID STATIC XLSX INTEGRITY REGRESSION TEST");
console.log("==============================================================================");

await test("1. Distributed .xlsx assets are valid ZIP/OOXML workbooks with required parts", async () => {
  const failures = [];
  for (const filePath of DISTRIBUTED_XLSX_ASSETS) {
    try {
      const workbook = inspectWorkbook(filePath);
      workbookCache.set(filePath, workbook);
      console.log(`    [XLSX] valid OOXML: ${filePath}`);
    } catch (error) {
      failures.push(`${filePath}: ${error.message}`);
      console.error(`    [XLSX] invalid: ${filePath}: ${error.message}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
});

await test("2. Calculator workbook has the historical worksheets in canonical order", async () => {
  const workbook = workbookCache.get(CALCULATOR_ASSET) || inspectWorkbook(CALCULATOR_ASSET);
  assert.deepStrictEqual(
    workbook.sheets.map((sheet) => sheet.name),
    ["Unit Economics", "ROAS Forecaster", "Volume Scenarios", "Daily Tracker"]
  );
  for (let index = 0; index < workbook.sheets.length; index++) {
    assert(
      workbook.entrySet.has(`xl/worksheets/sheet${index + 1}.xml`),
      `Missing worksheet XML for ${workbook.sheets[index].name}`
    );
  }
});

await test("3. Calculator worksheet column widths match the historical workbook specification", async () => {
  const workbook = workbookCache.get(CALCULATOR_ASSET) || inspectWorkbook(CALCULATOR_ASSET);
  CALCULATOR_WORKBOOK_SPEC.forEach((spec, sheetIndex) => {
    const sheet = workbook.sheets[sheetIndex];
    assert.strictEqual(sheet.name, spec.name);
    const actualWidths = parseColumnWidths(workbook.worksheets.get(sheet.name));
    assert.strictEqual(actualWidths.length, spec.widths.length, `${spec.name}: unexpected column count`);
    spec.widths.forEach((width, columnIndex) => {
      // The serialized artifact records the historical logical width plus 53/64.
      assert.strictEqual(
        actualWidths[columnIndex],
        width + SERIALIZED_COLUMN_WIDTH_OFFSET,
        `${spec.name} column ${columnIndex + 1}: unexpected serialized width`
      );
    });
  });
});

await test("4. Calculator cell values and all 81 historical OOXML formulas match", async () => {
  const workbook = workbookCache.get(CALCULATOR_ASSET) || inspectWorkbook(CALCULATOR_ASSET);
  const expectedFormulaCounts = [7, 20, 30, 24];
  let totalExpectedFormulas = 0;

  CALCULATOR_WORKBOOK_SPEC.forEach((spec, sheetIndex) => {
    const sheetName = workbook.sheets[sheetIndex].name;
    const cells = parseSheetCells(workbook.worksheets.get(sheetName), workbook.sharedStrings);
    let expectedFormulaCount = 0;

    spec.rows.forEach((row, rowIndex) => {
      row.forEach((cellSpec, columnIndex) => {
        if (cellSpec === "" || cellSpec === null || cellSpec === undefined) return;
        const reference = `${colIndexToLetters(columnIndex)}${rowIndex + 1}`;
        const actual = cells.get(reference);
        assert(actual, `${sheetName}!${reference} is missing from the workbook`);

        if (typeof cellSpec === "object" && cellSpec.type === "Formula") {
          expectedFormulaCount++;
          totalExpectedFormulas++;
          assert.strictEqual(actual.kind, "formula", `${sheetName}!${reference} must be a formula`);
          assert(!actual.formula.startsWith("="), `${sheetName}!${reference} formula must not start with '='`);
          assert.strictEqual(actual.formula, cellSpec.value, `${sheetName}!${reference} formula mismatch`);
        } else if (typeof cellSpec === "number") {
          assert.strictEqual(actual.kind, "number", `${sheetName}!${reference} must be numeric`);
          assert(
            Math.abs(actual.value - cellSpec) < 1e-12,
            `${sheetName}!${reference}: expected ${cellSpec}, got ${actual.value}`
          );
        } else {
          assert.strictEqual(actual.kind, "string", `${sheetName}!${reference} must be a string`);
          assert.strictEqual(actual.value, String(cellSpec), `${sheetName}!${reference} string mismatch`);
        }
      });
    });

    const actualFormulaCount = [...cells.values()].filter((cell) => cell.kind === "formula").length;
    assert.strictEqual(expectedFormulaCount, expectedFormulaCounts[sheetIndex], `${sheetName}: historical formula count changed`);
    assert.strictEqual(actualFormulaCount, expectedFormulaCount, `${sheetName}: unexpected formula count`);
  });

  assert.strictEqual(totalExpectedFormulas, 81);
});

await test("5. No executable xlsx parser dependency; current asset aliases are byte-identical", async () => {
  const packageJson = JSON.parse(fs.readFileSync(path.resolve(ROOT, "package.json"), "utf8"));
  const packageLock = JSON.parse(fs.readFileSync(path.resolve(ROOT, "package-lock.json"), "utf8"));
  assert(!packageJson.dependencies?.xlsx, "package.json must not depend on xlsx");
  assert(!packageJson.devDependencies?.xlsx, "package.json devDependencies must not depend on xlsx");
  assert(!packageLock.packages?.["node_modules/xlsx"], "package-lock.json must not contain node_modules/xlsx");

  const codeDirectories = ["src", "server", "scripts", "tests"];
  const codeFiles = codeDirectories.flatMap((directory) =>
    fs.existsSync(path.resolve(ROOT, directory))
      ? walkCodeFiles(path.resolve(ROOT, directory))
      : []
  );
  const importRegex = /(?:from\s+["']xlsx["']|import\s*\(\s*["']xlsx["']\s*\)|require\s*\(\s*["']xlsx["']\s*\))/;
  const offenders = codeFiles
    .filter((filePath) => path.relative(ROOT, filePath) !== "tests/xlsx_remediation_test.js")
    .filter((filePath) => importRegex.test(fs.readFileSync(filePath, "utf8")))
    .map((filePath) => path.relative(ROOT, filePath));
  assert.deepStrictEqual(offenders, [], `Unexpected executable xlsx imports: ${offenders.join(", ")}`);

  for (const [first, second] of [
    ["downloads/the-ad-budget-break-even-calculator.xlsx", "server/protected_downloads/the-ad-budget-break-even-calculator.xlsx"],
    ["downloads/thought-leadership-os.xlsx", "public/downloads/thought-leadership-os.xlsx"]
  ]) {
    assert.deepStrictEqual(
      fs.readFileSync(path.resolve(ROOT, first)),
      fs.readFileSync(path.resolve(ROOT, second)),
      `${first} and ${second} must contain identical bytes`
    );
  }
});

console.log("==============================================================================");
console.log(`STATIC XLSX INTEGRITY SUMMARY: ${passed} PASSED, ${failed} FAILED`);
console.log("==============================================================================");

if (failed > 0) {
  process.exitCode = 1;
}
