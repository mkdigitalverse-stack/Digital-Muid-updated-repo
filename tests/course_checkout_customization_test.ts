import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

console.log('Course checkout customization tests passed.');
