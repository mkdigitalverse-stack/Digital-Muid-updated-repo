import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

console.log('=== STARTING COURSE PLAYER MOBILE NAVIGATION TEST SUITE ===');

const playerFilePath = path.resolve('src/pages/CoursePlayerPage.tsx');
const playerContent = fs.readFileSync(playerFilePath, 'utf8');

// Test 1: Mobile navigation toggle button
console.log('Running Test 1: Mobile navigation toggle button attributes...');
assert.ok(
  playerContent.includes('id="player-mobile-nav-toggle-btn"'),
  'FAIL: player-mobile-nav-toggle-btn ID must be present on header toggle'
);
assert.ok(
  playerContent.includes('aria-controls="player-mobile-nav-drawer"'),
  'FAIL: aria-controls must link to player-mobile-nav-drawer'
);
assert.ok(
  playerContent.includes('aria-expanded={isMobileNavOpen}'),
  'FAIL: aria-expanded must reflect isMobileNavOpen state'
);
console.log('TESTED AND PASSED: Test 1 (Mobile navigation toggle button).');

// Test 2: Mobile syllabus toggle button
console.log('Running Test 2: Mobile syllabus toggle button attributes...');
assert.ok(
  playerContent.includes('id="player-mobile-syllabus-btn"'),
  'FAIL: player-mobile-syllabus-btn ID must be present'
);
assert.ok(
  playerContent.includes('aria-expanded={isMobileSyllabusOpen}'),
  'FAIL: aria-expanded must reflect isMobileSyllabusOpen'
);
assert.ok(
  playerContent.includes('BookOpen className="w-4 h-4 text-[#FF6B00]"'),
  'FAIL: Syllabus toggle button must use BookOpen icon rather than confusing hamburger icon'
);
console.log('TESTED AND PASSED: Test 2 (Mobile syllabus toggle button).');

// Test 3: Drawer role and accessibility
console.log('Running Test 3: Drawer accessibility and role attributes...');
assert.ok(
  playerContent.includes('id="player-mobile-nav-drawer"'),
  'FAIL: player-mobile-nav-drawer element must exist'
);
assert.ok(
  playerContent.includes('role="dialog"'),
  'FAIL: Drawer must have role="dialog"'
);
assert.ok(
  playerContent.includes('aria-modal="true"'),
  'FAIL: Drawer must have aria-modal="true"'
);
assert.ok(
  playerContent.includes('aria-label="Course Player Navigation Menu"'),
  'FAIL: Drawer must have accessible aria-label'
);
console.log('TESTED AND PASSED: Test 3 (Drawer role and accessibility).');

// Test 4: Essential navigation links
console.log('Running Test 4: Essential navigation destinations presence...');
const requiredNavRoutes = [
  'navigate(\'/\')',
  'navigate(\'/learn\')',
  'navigate(\'/resources\')',
  'navigate(\'/dashboard\')',
  'navigate(\'/my-courses\')',
  'navigate(\'/contact\')',
  'navigate(`/learn/${course.slug}`)'
];

for (const route of requiredNavRoutes) {
  assert.ok(
    playerContent.includes(route),
    `FAIL: Player drawer must contain navigation target: ${route}`
  );
}
console.log('TESTED AND PASSED: Test 4 (Essential navigation destinations presence).');

// Test 5: Menu selection closes drawer
console.log('Running Test 5: Selection closes navigation drawer...');
const navPatternMatches = playerContent.match(/setIsMobileNavOpen\(false\);[\s\S]{1,40}?navigate\(/g);
assert.ok(
  navPatternMatches && navPatternMatches.length >= 6,
  'FAIL: Navigation selections must call setIsMobileNavOpen(false) before navigate()'
);
console.log('TESTED AND PASSED: Test 5 (Selection closes navigation drawer).');

// Test 6: Escape key and body scroll lock handlers
console.log('Running Test 6: Escape key and body scroll lock handlers...');
assert.ok(
  playerContent.includes("if (e.key === 'Escape')"),
  'FAIL: Escape key handler must be implemented'
);
assert.ok(
  playerContent.includes("document.body.style.overflow = 'hidden'"),
  'FAIL: Body scroll lock must be applied when drawer is active'
);
assert.ok(
  playerContent.includes("document.body.style.overflow = ''"),
  'FAIL: Body scroll lock must be released on unmount or close'
);
assert.ok(
  playerContent.includes('window.innerWidth >= 1024'),
  'FAIL: Desktop resize listener must auto-close mobile drawer'
);
console.log('TESTED AND PASSED: Test 6 (Escape key and scroll lock handlers).');

// Test 7: Static viewport layout safety (320px, 375px, 390px, 430px)
console.log('Running Test 7: Static responsive layout inspection...');
assert.ok(
  playerContent.includes('max-w-[120px]'),
  'FAIL: Course title in header must have small-screen max-width truncation to prevent header overflow on 320px'
);
assert.ok(
  playerContent.includes('px-3 sm:px-6'),
  'FAIL: Header horizontal padding must scale down on mobile'
);
assert.ok(
  playerContent.includes('lg:hidden'),
  'FAIL: Mobile toggle and drawer must be strictly hidden on desktop (lg:)'
);
console.log('TESTED AND PASSED: Test 7 (Static responsive layout inspection).');

console.log('========================================================');
console.log('SUCCESS: ALL COURSE PLAYER MOBILE NAV TESTS PASSED');
console.log('========================================================');
