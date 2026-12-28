import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResourceCheckoutCustomizationDetails } from '../src/components/CheckoutCustomizationDisplay';
import { normalizeCheckoutConfig } from '../src/utils/checkoutConfig';
import type { Resource } from '../src/types';

const resource: Pick<
  Resource,
  'title' | 'name' | 'description' | 'thumbnailUrl' | 'coverImage' | 'previewPoints' | 'whatIsIncluded'
> = {
  title: 'Standard resource title',
  description: 'Standard resource description',
  thumbnailUrl: 'https://example.com/standard-cover.jpg',
  previewPoints: ['Standard highlight'],
  whatIsIncluded: ['Standard inclusion']
};

const renderDetails = (config: ReturnType<typeof normalizeCheckoutConfig>) =>
  renderToStaticMarkup(
    React.createElement(ResourceCheckoutCustomizationDetails, {
      resource,
      title: config?.checkoutTitle || resource.title,
      config
    })
  );

const configuredResource = normalizeCheckoutConfig({
  checkout_title: 'Configured resource checkout',
  cover_image: 'https://example.com/custom-cover.jpg',
  rich_description: '## Configured description',
  cta_button_text: 'Get the resource',
  highlights: ['Configured highlight'],
  whats_included: ['Configured inclusion'],
  faqs: [{ question: 'When is access available?', answer: 'Immediately.' }],
  testimonials: [{ text: 'Excellent resource.', name: 'A Student', title: 'Learner' }]
});
const configuredMarkup = renderDetails(configuredResource);

assert.match(configuredMarkup, /custom-cover\.jpg/);
assert.match(configuredMarkup, /alt="Configured resource checkout"/);
assert.match(configuredMarkup, /Configured description/);
assert.match(configuredMarkup, /Configured highlight/);
assert.match(configuredMarkup, /Configured inclusion/);
assert.match(configuredMarkup, /Frequently Asked Questions/);
assert.match(configuredMarkup, /When is access available\?/);
assert.match(configuredMarkup, /Immediately\./);
assert.match(configuredMarkup, /Excellent resource\./);
assert.match(configuredMarkup, /A Student/);

const fallbackMarkup = renderDetails(null);
assert.match(fallbackMarkup, /standard-cover\.jpg/);
assert.match(fallbackMarkup, /Standard resource description/);
assert.match(fallbackMarkup, /Standard highlight/);
assert.match(fallbackMarkup, /Standard inclusion/);
assert.doesNotMatch(fallbackMarkup, /Frequently Asked Questions/);
assert.doesNotMatch(fallbackMarkup, /Excellent resource\./);

const resourcePageSource = fs.readFileSync(
  path.resolve('src/pages/ResourcesPage.tsx'),
  'utf8'
);
const checkoutModalStart = resourcePageSource.indexOf('{activePaidCheckoutResource && (');
const checkoutModalEnd = resourcePageSource.indexOf('\n      )}', checkoutModalStart);
assert.ok(checkoutModalStart >= 0 && checkoutModalEnd > checkoutModalStart);
const checkoutModalSource = resourcePageSource.slice(checkoutModalStart, checkoutModalEnd);

assert.match(
  resourcePageSource,
  /normalizeCheckoutConfig\(\s*activePaidCheckoutResource\?\.checkoutConfig \?\? activePaidCheckoutResource\?\.checkout_config\s*\)/
);
assert.match(checkoutModalSource, /<ResourceCheckoutCustomizationDetails/);
assert.match(checkoutModalSource, /config=\{activePaidCheckoutConfig\}/);
assert.match(checkoutModalSource, /onSubmit=\{handleStartIndividualPaidResourcePayment\}/);
assert.match(checkoutModalSource, /activePaidCheckoutConfig\?\.ctaButtonText/);
assert.match(resourcePageSource, /paymentService\.createResourceOrder\(/);
assert.match(resourcePageSource, /paymentService\.verifyResourcePayment\(/);
assert.match(resourcePageSource, /saveStoredGuestResourceToken\(/);
assert.match(resourcePageSource, /navigate\(`\/resources\/thank-you\/paid\?/);

console.log('Resource checkout customization tests passed.');
