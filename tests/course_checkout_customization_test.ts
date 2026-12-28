import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as ts from 'typescript';
import { CourseCheckoutCustomizationDetails } from '../src/components/CheckoutCustomizationDisplay';
import { normalizeCheckoutConfig } from '../src/utils/checkoutConfig';
import { selectCourseForSlug } from '../src/utils/courseCheckout';
import type { Course } from '../src/types';

const makeCourse = (overrides: Partial<Course> = {}): Course => ({
  id: 'course-1',
  slug: 'course-one',
  title: 'Standard course title',
  shortOutcome: 'Standard outcome',
  description: 'Standard course description',
  curriculum: [],
  duration: '10 hours',
  level: 'All Levels',
  price: 500,
  thumbnail: 'https://example.com/standard-cover.jpg',
  instructor: 'Digital Muid',
  aiIntegrated: false,
  featured: false,
  status: 'published',
  enrolledCount: 0,
  tags: [],
  highlights: ['Standard highlight'],
  ...overrides
});

const renderDetails = (course: Course, config: ReturnType<typeof normalizeCheckoutConfig>) =>
  renderToStaticMarkup(
    React.createElement(CourseCheckoutCustomizationDetails, {
      course,
      title: config?.checkoutTitle || course.title,
      config
    })
  );

const coursePageSource = fs.readFileSync(
  path.resolve('src/pages/CourseDetailPage.tsx'),
  'utf8'
);

const configuredCourse = makeCourse({
  checkoutConfig: {
    checkoutTitle: 'Configured SEO course',
    coverImage: 'https://example.com/custom-cover.jpg',
    richDescription: '## Configured description',
    ctaButtonText: 'Enroll with confidence',
    highlights: ['Configured highlight'],
    whatsIncluded: ['Bonus templates'],
    faqs: [{ q: 'When?', a: 'Immediately.' }],
    testimonials: [{ quote: 'Excellent.', author: 'A Student', role: 'Learner' }]
  }
});
const normalizedConfig = normalizeCheckoutConfig(
  configuredCourse.checkoutConfig ?? configuredCourse.checkout_config
);
const customMarkup = renderDetails(configuredCourse, normalizedConfig);

assert.match(customMarkup, /custom-cover\.jpg/);
assert.match(customMarkup, /alt="Configured SEO course"/);
assert.match(customMarkup, /Configured description/);
assert.match(customMarkup, /Configured highlight/);
assert.match(customMarkup, /What You Will Master/);
assert.match(customMarkup, /What&#x27;s Included/);
assert.match(customMarkup, /Bonus templates/);
assert.match(customMarkup, /Frequently Asked Questions/);
assert.match(customMarkup, /When\?/);
assert.match(customMarkup, /Immediately\./);
assert.match(customMarkup, /Excellent\./);
assert.match(customMarkup, /A Student/);

const snakeCaseCourse = makeCourse({
  checkout_config: {
    checkoutTitle: 'Snake-case title',
    coverImage: 'https://example.com/snake-cover.jpg',
    richDescription: 'Snake-case description',
    ctaButtonText: 'Join now',
    highlights: ['Snake highlight'],
    whatsIncluded: ['Snake inclusion']
  }
});
const snakeCaseConfig = normalizeCheckoutConfig(
  snakeCaseCourse.checkoutConfig ?? snakeCaseCourse.checkout_config
);
assert.equal(snakeCaseConfig?.checkoutTitle, 'Snake-case title');
assert.match(renderDetails(snakeCaseCourse, snakeCaseConfig), /Snake inclusion/);
assert.equal(
  normalizeCheckoutConfig({ checkout_title: 'Legacy JSON key' })?.checkoutTitle,
  'Legacy JSON key'
);

const fallbackCourse = makeCourse({ checkoutConfig: null, checkout_config: null });
const fallbackMarkup = renderDetails(
  fallbackCourse,
  normalizeCheckoutConfig(fallbackCourse.checkoutConfig ?? fallbackCourse.checkout_config)
);
assert.match(fallbackMarkup, /standard-cover\.jpg/);
assert.match(fallbackMarkup, /Standard course description/);
assert.match(fallbackMarkup, /Standard highlight/);
assert.doesNotMatch(fallbackMarkup, /What&#x27;s Included/);
assert.doesNotMatch(fallbackMarkup, /Frequently Asked Questions/);
const absentConfigCourse = makeCourse();
assert.match(
  renderDetails(
    absentConfigCourse,
    normalizeCheckoutConfig(absentConfigCourse.checkoutConfig ?? absentConfigCourse.checkout_config)
  ),
  /Standard course description/
);

const previousCourse = makeCourse({
  slug: 'course-one',
  checkoutConfig: { checkoutTitle: 'Previous course config' }
});
const nextCourse = makeCourse({
  id: 'course-2',
  slug: 'course-two',
  title: 'Next course',
  checkout_config: { checkoutTitle: 'Next course config' }
});
assert.equal(
  selectCourseForSlug('course-two', previousCourse, nextCourse),
  nextCourse,
  'A previous slug’s fetched course must not win over the current course.'
);
assert.equal(
  selectCourseForSlug('course-two', previousCourse, null),
  null,
  'A previous slug’s fetched course must not be used when the current course is unavailable.'
);
const selectedNextCourse = selectCourseForSlug('course-two', previousCourse, nextCourse);
const selectedNextConfig = normalizeCheckoutConfig(
  selectedNextCourse?.checkoutConfig ?? selectedNextCourse?.checkout_config
);
assert.match(renderDetails(selectedNextCourse!, selectedNextConfig), /Next course config/);
assert.doesNotMatch(renderDetails(selectedNextCourse!, selectedNextConfig), /Previous course config/);

const unauthenticatedBranchStart = coursePageSource.indexOf('/* Unauthenticated Visitor State */');
const authenticatedBranchStart = coursePageSource.indexOf('/* Authenticated Student Checkout State */');
const enquiryBranchStart = coursePageSource.indexOf('/* TAB 2: CORPORATE / CUSTOM ENQUIRY FLOW');
assert.ok(unauthenticatedBranchStart >= 0 && authenticatedBranchStart > unauthenticatedBranchStart);
assert.ok(enquiryBranchStart > authenticatedBranchStart);
const unauthenticatedBranch = coursePageSource.slice(
  unauthenticatedBranchStart,
  authenticatedBranchStart
);
const authenticatedBranch = coursePageSource.slice(
  authenticatedBranchStart,
  enquiryBranchStart
);
assert.match(unauthenticatedBranch, /<CourseCheckoutCustomizationDetails/);
assert.match(authenticatedBranch, /<CourseCheckoutCustomizationDetails/);
assert.match(unauthenticatedBranch, /Enroll in \{checkoutTitle\}/);
assert.match(authenticatedBranch, /\{checkoutTitle\}/);
assert.match(unauthenticatedBranch, /<span>\{signInCtaLabel\}<\/span>/);
assert.match(authenticatedBranch, /: paymentCtaLabel/);
assert.match(unauthenticatedBranch, /navigate\('\/login'\)/);
assert.match(authenticatedBranch, /onClick=\{handleInitiateRazorpayCheckout\}/);
assert.match(unauthenticatedBranch, /setEnrollTab\('enquiry'\)/);
assert.equal(
  (coursePageSource.match(/id="course-enrollment-modal-backdrop"/g) || []).length,
  1,
  'The course checkout must have a single modal backdrop.'
);
assert.equal(
  (authenticatedBranch.match(/onClick=\{handleInitiateRazorpayCheckout\}/g) || []).length,
  1,
  'The authenticated checkout must have a single payment launch handler.'
);
const checkoutHandlerStart = coursePageSource.indexOf('const handleInitiateRazorpayCheckout = async () => {');
const checkoutHandlerEnd = coursePageSource.indexOf('\n  const handleOpenEnrollModal', checkoutHandlerStart);
assert.ok(checkoutHandlerStart >= 0 && checkoutHandlerEnd > checkoutHandlerStart);
const checkoutHandler = coursePageSource.slice(checkoutHandlerStart, checkoutHandlerEnd);
assert.match(
  coursePageSource,
  /const checkoutAttemptRef = useRef\(false\);/,
  'The checkout attempt lock must start released.'
);
const checkoutGuardIndex = checkoutHandler.indexOf('checkoutAttemptRef.current) return;');
const checkoutLockIndex = checkoutHandler.indexOf('checkoutAttemptRef.current = true;');
const createOrderIndex = checkoutHandler.indexOf('paymentService.createCourseOrder(course.id)');
assert.match(
  checkoutHandler,
  /if \(!course\?\.id \|\| checkoutAttemptRef\.current\) return;/,
  'Re-entrant payment launch calls must be blocked synchronously.'
);
assert.ok(
  checkoutGuardIndex >= 0 && checkoutLockIndex > checkoutGuardIndex,
  'The active-attempt guard must run before acquiring the lock.'
);
assert.ok(
  checkoutLockIndex >= 0 && createOrderIndex > checkoutLockIndex,
  'The lock must be acquired before the first asynchronous order request.'
);

const checkoutPreparationEnd = checkoutHandler.indexOf('      const options = {', checkoutLockIndex);
assert.ok(checkoutPreparationEnd > checkoutLockIndex);
const lockedPreparation = checkoutHandler.slice(checkoutLockIndex, checkoutPreparationEnd);
const earlyReturns = [...lockedPreparation.matchAll(/\breturn;/g)];
assert.equal(earlyReturns.length, 5, 'All five post-lock early exits must be covered.');
let earlyReturnSegmentStart = 0;
for (const earlyReturn of earlyReturns) {
  const earlyReturnSegment = lockedPreparation.slice(earlyReturnSegmentStart, earlyReturn.index);
  assert.match(
    earlyReturnSegment,
    /checkoutAttemptRef\.current = false;/,
    'Every post-lock early return must release the checkout lock.'
  );
  earlyReturnSegmentStart = earlyReturn.index! + earlyReturn[0].length;
}

assert.match(
  checkoutHandler,
  /finally\s*\{\s*checkoutAttemptRef\.current = false;\s*setIsProcessingCheckout\(false\);/,
  'Payment verification success or failure must release the lock.'
);
assert.match(
  checkoutHandler,
  /ondismiss:\s*function\s*\(\)\s*\{[\s\S]*?checkoutAttemptRef\.current = false;/,
  'Razorpay dismissal must release the lock.'
);
assert.match(
  checkoutHandler,
  /rzp\.on\('payment\.failed'[\s\S]*?checkoutAttemptRef\.current = false;/,
  'Razorpay payment failure must release the lock.'
);
const launchCatchIndex = checkoutHandler.lastIndexOf('} catch (err: any) {');
assert.ok(launchCatchIndex >= 0);
assert.match(
  checkoutHandler.slice(launchCatchIndex),
  /checkoutAttemptRef\.current = false;/,
  'Unexpected launch errors must release the lock.'
);
assert.equal(
  (checkoutHandler.match(/rzp\.open\(\)/g) || []).length,
  1,
  'A course checkout attempt must have exactly one Razorpay open call.'
);
assert.match(coursePageSource, /normalizeCheckoutConfig\(course\.checkoutConfig \?\? course\.checkout_config\)/);
assert.match(coursePageSource, /selectCourseForSlug\(slug, fetchedCourse, localCourse\)/);
assert.match(coursePageSource, /const paymentCtaLabel = configuredCtaText/);
assert.match(coursePageSource, /const signInCtaLabel = configuredCtaText \|\| 'Sign In \/ Register to Enroll'/);
assert.match(coursePageSource, /max-h-\[calc\(100dvh-2rem\)\] overflow-y-auto overscroll-contain/);

assert.match(coursePageSource, /paymentService\.createCourseOrder\(course\.id\)/);
assert.match(coursePageSource, /amount: orderResult\.amount/);
assert.match(coursePageSource, /currency: orderResult\.currency \|\| 'INR'/);
assert.match(coursePageSource, /paymentService\.verifyCoursePayment\(/);
assert.match(coursePageSource, /courseId: course\.id/);

const coursePageAst = ts.createSourceFile(
  'CourseDetailPage.tsx',
  coursePageSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let actualCheckoutHandler: ts.Expression | undefined;
const findCheckoutHandler = (node: ts.Node) => {
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === 'handleInitiateRazorpayCheckout'
  ) {
    actualCheckoutHandler = node.initializer;
  }
  ts.forEachChild(node, findCheckoutHandler);
};
findCheckoutHandler(coursePageAst);
assert.ok(actualCheckoutHandler, 'The actual course checkout launch handler must be found.');

const checkoutHandlerJs = ts
  .transpile(actualCheckoutHandler.getText(coursePageAst), { target: ts.ScriptTarget.ES2020 })
  .trim()
  .replace(/;$/, '');
const createCheckoutHandler = new Function(
  'course',
  'checkoutAttemptRef',
  'isProcessingCheckout',
  'checkoutStatus',
  'pricing',
  'setCheckoutStatus',
  'setCheckoutError',
  'currentUser',
  'sessionStorage',
  'navigate',
  'paymentService',
  'isSupabaseConfigured',
  'courseService',
  'slug',
  'setFetchedCourse',
  'setCreatedOrder',
  'loadRazorpayCheckoutScript',
  'window',
  'getClientRazorpayKeyId',
  'userProfile',
  'setCheckoutSuccessData',
  'setIsProcessingCheckout',
  'setFulfillmentData',
  'notify',
  'refreshStudentEnrollments',
  'fetchStudentNotifications',
  'fetchStudentPayments',
  'refreshCourseWishlist',
  'console',
  `return (${checkoutHandlerJs});`
);

const successfulOrder = {
  success: true,
  orderId: 'order-test',
  amount: 50000,
  currency: 'INR',
  keyId: 'test-public-key',
  courseTitle: 'Test course'
};

const createCheckoutHarness = (createCourseOrder: () => Promise<typeof successfulOrder>) => {
  const checkoutAttemptRef = { current: false };
  let razorpayInstances = 0;
  let razorpayOpenCalls = 0;
  let openedOptions: any;
  const Razorpay = function (options: any) {
    razorpayInstances += 1;
    openedOptions = options;
    return {
      on: () => undefined,
      open: () => {
        razorpayOpenCalls += 1;
      }
    };
  };
  const launch = createCheckoutHandler(
    makeCourse(),
    checkoutAttemptRef,
    false,
    'idle',
    { pricingError: null, isFree: false, amountInPaise: 50000 },
    () => undefined,
    () => undefined,
    { email: 'student@example.test', user_metadata: {} },
    { setItem: () => undefined },
    () => undefined,
    { createCourseOrder },
    () => false,
    { fetchCourseBySlug: async () => ({ data: null }) },
    'course-one',
    () => undefined,
    () => undefined,
    async () => true,
    { Razorpay },
    () => 'test-public-key',
    undefined,
    () => undefined,
    () => undefined,
    () => undefined,
    () => undefined,
    async () => undefined,
    async () => undefined,
    async () => undefined,
    async () => undefined,
    console
  );
  return {
    launch,
    checkoutAttemptRef,
    get razorpayInstances() {
      return razorpayInstances;
    },
    get razorpayOpenCalls() {
      return razorpayOpenCalls;
    },
    get openedOptions() {
      return openedOptions;
    }
  };
};

const runDuplicateCheckoutBehaviorTest = async () => {
  let resolveFirstOrder!: (order: typeof successfulOrder) => void;
  const firstOrderPending = new Promise<typeof successfulOrder>((resolve) => {
    resolveFirstOrder = resolve;
  });
  let orderRequests = 0;
  const duplicateLaunchHarness = createCheckoutHarness(() => {
    orderRequests += 1;
    return firstOrderPending;
  });

  const firstLaunch = duplicateLaunchHarness.launch();
  assert.equal(orderRequests, 1, 'The first launch must start course order creation.');
  await duplicateLaunchHarness.launch();
  assert.equal(orderRequests, 1, 'A rapid second launch must be blocked while the first order is pending.');

  resolveFirstOrder(successfulOrder);
  await firstLaunch;
  assert.equal(duplicateLaunchHarness.razorpayInstances, 1);
  assert.equal(duplicateLaunchHarness.razorpayOpenCalls, 1);
  assert.equal(duplicateLaunchHarness.checkoutAttemptRef.current, true);

  duplicateLaunchHarness.openedOptions.modal.ondismiss();
  assert.equal(
    duplicateLaunchHarness.checkoutAttemptRef.current,
    false,
    'Dismissing the completed launch attempt must release the lock.'
  );

  let retryOrderRequests = 0;
  const failedOrderHarness = createCheckoutHarness(() => {
    retryOrderRequests += 1;
    return retryOrderRequests === 1
      ? Promise.reject(new Error('order creation failed'))
      : Promise.resolve(successfulOrder);
  });
  await failedOrderHarness.launch();
  assert.equal(failedOrderHarness.checkoutAttemptRef.current, false);

  await failedOrderHarness.launch();
  assert.equal(retryOrderRequests, 2, 'A failed order attempt must release the lock for a retry.');
  assert.equal(failedOrderHarness.razorpayInstances, 1);
  assert.equal(failedOrderHarness.razorpayOpenCalls, 1);
};

runDuplicateCheckoutBehaviorTest()
  .then(() => console.log('Course checkout customization and duplicate-launch behavior tests passed.'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
