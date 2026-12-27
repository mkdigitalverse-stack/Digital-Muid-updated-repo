import React, { useState } from 'react';
import {
  ShieldAlert,
  Sparkles,
  BookOpen,
  FileText,
  Monitor,
  Smartphone,
  Save,
  RotateCcw,
  Lock,
  ShieldCheck,
  ArrowRight,
  DatabaseZap,
  CheckCircle2,
  X
} from 'lucide-react';
import { INITIAL_COURSES, INITIAL_RESOURCES } from '../data/initialData';
import { Course, Resource, CheckoutConfig } from '../types';
import { CheckoutConfigEditor, CheckoutConfigDraft } from '../components/CheckoutConfigEditor';
import {
  CheckoutMarkdownCard,
  CheckoutHighlightsCard,
  CheckoutWhatsIncludedCard,
  CheckoutTestimonialsSection,
  CheckoutFaqsSection
} from '../components/CheckoutCustomizationDisplay';
import {
  createEmptyCheckoutConfigDraft,
  normalizeCheckoutConfig,
  sanitizeCheckoutCoverImageUrl
} from '../utils/checkoutConfig';

interface CheckoutDemoPreviewPageProps {
  navigate: (path: string) => void;
}

function buildInitialDemoCourse(): Course {
  const base = INITIAL_COURSES[0];
  const seedConfig: CheckoutConfig = {
    checkoutTitle: 'Digital Marketing Masterclass: Complete Growth System (Demo)',
    coverImage: base.thumbnail,
    richDescription:
      '## Master Modern Performance & AI Growth\n\nScale predictable demand without burning ad budget. Built from **15+ years** of campaign execution across B2B and D2C brands.\n\n### What You Will Master\n- Algorithmic creative testing frameworks for Meta & Google Ads\n- High-velocity landing pages and CRO loops\n- Automated lead scoring and first-party attribution',
    ctaButtonText: 'Enroll Now — Instant Access',
    highlights: [...(base.highlights || [])],
    whatsIncluded: [
      '16 Hours of Step-by-Step Video Lessons',
      'Live Campaign Architecture Templates & SOPs',
      'Verified DigitalMuid Completion Certificate'
    ],
    faqs: [
      {
        q: 'How long do I get access to the course?',
        a: 'You receive lifetime access to all modules, templates, and quarterly curriculum updates.'
      },
      {
        q: 'Are Razorpay payments active in this demo?',
        a: 'No. All payment and database calls are completely disabled in isolated preview mode.'
      }
    ],
    testimonials: [
      {
        quote: 'Helped our team cut acquisition cost by 34% in the very first month of implementation.',
        author: 'Aarav Kulkarni',
        role: 'Head of Growth'
      }
    ]
  };
  return {
    ...base,
    highlights: [...(base.highlights || [])],
    tags: [...(base.tags || [])],
    checkoutConfig: seedConfig
  };
}

function buildInitialDemoResource(): Resource {
  const paidResource =
    INITIAL_RESOURCES.find((r) => r.accessType === 'paid') || INITIAL_RESOURCES[INITIAL_RESOURCES.length - 1];
  const seedConfig: CheckoutConfig = {
    checkoutTitle: 'Meta Ads Campaign Planner & Profit Matrix (Demo)',
    coverImage: paidResource.coverImage || paidResource.thumbnailUrl,
    richDescription:
      '## Stop Guessing Your Break-Even ROAS\n\nPlan budgets, track unit economics, and launch campaigns with confidence using the 4-part toolkit.\n\n### Inside This Toolkit\n- **Campaign Planner Workbook** (PDF)\n- **Break-Even Budget Calculator** (XLSX)\n- **10 High-Converting Ad Copy Frameworks** (PDF)',
    ctaButtonText: 'Unlock Toolkit Bundle',
    highlights: [...(paidResource.previewPoints || [])],
    whatsIncluded: [
      'Instant Digital Download (ZIP / PDF / XLSX)',
      'Lifetime Access via Verified Token Link',
      'Pre-Launch Pixel & Conversion Audit Checklist'
    ],
    faqs: [
      {
        q: 'What tools are needed to use the calculator?',
        a: 'Compatible with Microsoft Excel, Google Sheets, and any modern PDF reader.'
      }
    ],
    testimonials: [
      {
        quote: 'The break-even spreadsheet paid for itself on our very first campaign launch.',
        author: 'Priya Sharma',
        role: 'D2C Founder'
      }
    ]
  };
  return {
    ...paidResource,
    previewPoints: [...(paidResource.previewPoints || [])],
    checkoutConfig: seedConfig
  };
}

export const CheckoutDemoPreviewPage: React.FC<CheckoutDemoPreviewPageProps> = ({ navigate }) => {
  const [mode, setMode] = useState<'course' | 'resource'>('course');
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');

  // Strict local React state only — zero Supabase, zero Storage, zero localStorage, zero Razorpay.
  const [savedCourse, setSavedCourse] = useState<Course>(() => buildInitialDemoCourse());
  const [savedResource, setSavedResource] = useState<Resource>(() => buildInitialDemoResource());

  const [courseDraft, setCourseDraft] = useState<CheckoutConfigDraft>(() =>
    createEmptyCheckoutConfigDraft(buildInitialDemoCourse().checkoutConfig)
  );
  const [resourceDraft, setResourceDraft] = useState<CheckoutConfigDraft>(() =>
    createEmptyCheckoutConfigDraft(buildInitialDemoResource().checkoutConfig)
  );

  const [lastDemoSaveAt, setLastDemoSaveAt] = useState<string | null>(null);
  const [simulatedPaymentModalOpen, setSimulatedPaymentModalOpen] = useState(false);

  const activeDraft = mode === 'course' ? courseDraft : resourceDraft;
  const setActiveDraft = mode === 'course' ? setCourseDraft : setResourceDraft;
  const activeDefaultProduct = mode === 'course' ? savedCourse : savedResource;

  const normalizedLiveConfig = normalizeCheckoutConfig(activeDraft, { allowDemoDataUrl: true });

  const handleSaveDemoState = () => {
    const cleanConfig = normalizeCheckoutConfig(activeDraft, { allowDemoDataUrl: true });
    if (mode === 'course') {
      setSavedCourse((prev) => ({
        ...prev,
        checkoutConfig: cleanConfig,
        checkout_config: cleanConfig
      }));
    } else {
      setSavedResource((prev) => ({
        ...prev,
        checkoutConfig: cleanConfig,
        checkout_config: cleanConfig
      }));
    }
    setLastDemoSaveAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  };

  const handleResetDemo = () => {
    if (mode === 'course') {
      const freshCourse = buildInitialDemoCourse();
      setSavedCourse(freshCourse);
      setCourseDraft(createEmptyCheckoutConfigDraft(freshCourse.checkoutConfig, { allowDemoDataUrl: true }));
    } else {
      const freshResource = buildInitialDemoResource();
      setSavedResource(freshResource);
      setResourceDraft(createEmptyCheckoutConfigDraft(freshResource.checkoutConfig, { allowDemoDataUrl: true }));
    }
    setLastDemoSaveAt(null);
  };

  const displayTitle =
    normalizedLiveConfig?.checkoutTitle ||
    (mode === 'course' ? savedCourse.title : savedResource.title);

  const displayCoverImage =
    normalizedLiveConfig?.coverImage ||
    sanitizeCheckoutCoverImageUrl(
      mode === 'course' ? savedCourse.thumbnail : savedResource.coverImage || savedResource.thumbnailUrl,
      { allowDemoDataUrl: true }
    ) ||
    '';

  const displayHighlights =
    normalizedLiveConfig?.highlights && normalizedLiveConfig.highlights.length > 0
      ? normalizedLiveConfig.highlights
      : mode === 'course'
      ? savedCourse.highlights || []
      : savedResource.previewPoints || [];

  const displayWhatsIncluded =
    normalizedLiveConfig?.whatsIncluded && normalizedLiveConfig.whatsIncluded.length > 0
      ? normalizedLiveConfig.whatsIncluded
      : [];

  const displayFaqs = normalizedLiveConfig?.faqs || [];
  const displayTestimonials = normalizedLiveConfig?.testimonials || [];

  const effectivePrice =
    mode === 'course'
      ? savedCourse.offerPrice ?? savedCourse.price
      : savedResource.price ?? 299;

  const originalPrice =
    mode === 'course'
      ? savedCourse.offerPrice && savedCourse.offerPrice < savedCourse.price
        ? savedCourse.price
        : null
      : savedResource.originalPrice || null;

  const ctaLabel =
    normalizedLiveConfig?.ctaButtonText ||
    (mode === 'course'
      ? `Apply / Enroll in Masterclass (₹${effectivePrice})`
      : `Pay ₹${effectivePrice} & Download Now`);

  return (
    <div className="min-h-screen bg-slate-900 text-slate-100 pt-24 pb-16 px-4 sm:px-6 lg:px-8 font-interface">
      {/* Top Isolation Banner */}
      <div className="max-w-7xl mx-auto mb-8 bg-amber-500/10 border border-amber-500/40 rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 backdrop-blur-md">
        <div className="flex items-start sm:items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-300 shrink-0">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm sm:text-base font-display font-bold text-amber-300 tracking-wide uppercase">
                ISOLATED LOCAL PREVIEW — DEMO — NOT SAVED TO DATABASE
              </span>
              <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] font-mono font-bold uppercase">
                ZERO SUPABASE / ZERO RAZORPAY
              </span>
            </div>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
              Testing Phase 1 Checkout Customization with sample course and paid resource data in local React state only. Database access, Supabase Storage uploads, and Razorpay payments are blocked.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => navigate('/')}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold border border-slate-700 transition-colors cursor-pointer"
          >
            Back to Home
          </button>
        </div>
      </div>

      <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Left Pane: Isolated CRM Checkout Editor */}
        <div className="lg:col-span-6 bg-slate-950/90 border border-slate-800 rounded-3xl p-5 sm:p-7 space-y-5 shadow-2xl">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#FF6B00]" />
                <h1 className="text-base sm:text-lg font-display font-bold text-white">
                  Sample CRM Checkout Editor
                </h1>
              </div>
              <p className="text-[11px] text-amber-300 font-mono font-semibold">
                DEMO — NOT SAVED TO DATABASE
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleResetDemo}
                className="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset Sample</span>
              </button>
            </div>
          </div>

          {/* Sample Product Switcher */}
          <div className="space-y-2">
            <label className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
              Select Sample Product
            </label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setMode('course')}
                className={`py-2.5 px-3.5 rounded-xl font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer ${
                  mode === 'course'
                    ? 'bg-[#1877F2] text-white shadow-lg shadow-[#1877F2]/25 border border-blue-400/30'
                    : 'bg-slate-900 text-slate-400 hover:bg-slate-800 border border-slate-800'
                }`}
              >
                <BookOpen className="w-4 h-4" />
                <span>Sample Paid Course</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('resource')}
                className={`py-2.5 px-3.5 rounded-xl font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer ${
                  mode === 'resource'
                    ? 'bg-[#1877F2] text-white shadow-lg shadow-[#1877F2]/25 border border-blue-400/30'
                    : 'bg-slate-900 text-slate-400 hover:bg-slate-800 border border-slate-800'
                }`}
              >
                <FileText className="w-4 h-4" />
                <span>Sample Paid Resource</span>
              </button>
            </div>
          </div>

          {/* Reuse Real CheckoutConfigEditor with Demo Mode On */}
          <CheckoutConfigEditor
            value={activeDraft}
            onChange={setActiveDraft}
            productType={mode}
            defaultTitle={activeDefaultProduct.title}
            defaultCoverImage={
              mode === 'course'
                ? savedCourse.thumbnail
                : savedResource.coverImage || savedResource.thumbnailUrl
            }
            isDemoMode={true}
          />

          {/* Local Demo Save Bar */}
          <div className="pt-4 border-t border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex items-center gap-1.5 text-xs font-bold text-amber-300">
                <DatabaseZap className="w-3.5 h-3.5" />
                <span>DEMO — NOT SAVED TO DATABASE</span>
              </div>
              {lastDemoSaveAt ? (
                <p className="text-[11px] text-emerald-400 flex items-center gap-1">
                  <CheckCircle2 className="w-3 h-3" />
                  <span>Saved to temporary local React state at {lastDemoSaveAt}</span>
                </p>
              ) : (
                <p className="text-[11px] text-slate-400">
                  Live preview updates immediately; click Save Demo State to snapshot in memory.
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={handleSaveDemoState}
              className="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 shadow-lg shadow-amber-500/20 shrink-0 cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              <span>Save Demo State</span>
            </button>
          </div>
        </div>

        {/* Right Pane: Rendered Checkout Page Preview */}
        <div className="lg:col-span-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-950/90 border border-slate-800 px-5 py-3.5 rounded-2xl">
            <div className="flex items-center gap-2.5">
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Viewport:</span>
              <div className="flex bg-slate-900 p-1 rounded-xl border border-slate-800">
                <button
                  type="button"
                  onClick={() => setDevice('desktop')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                    device === 'desktop' ? 'bg-[#FF6B00] text-white' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Monitor className="w-3.5 h-3.5" />
                  <span>Desktop</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDevice('mobile')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
                    device === 'mobile' ? 'bg-[#FF6B00] text-white' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Smartphone className="w-3.5 h-3.5" />
                  <span>Mobile</span>
                </button>
              </div>
            </div>
            <span className="text-[11px] font-mono text-amber-300 font-bold">
              DEMO — NOT SAVED TO DATABASE
            </span>
          </div>

          <div className="flex justify-center">
            <div
              className={`transition-all duration-300 bg-white text-slate-900 border border-slate-200 rounded-3xl overflow-hidden shadow-2xl ${
                device === 'mobile' ? 'w-[375px] max-w-full' : 'w-full'
              }`}
            >
              {/* Browser Frame Header */}
              <div className="bg-slate-900 px-4 py-2.5 border-b border-slate-800 flex items-center justify-between text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="flex gap-1.5 shrink-0">
                    <div className="w-2.5 h-2.5 rounded-full bg-rose-500/80" />
                    <div className="w-2.5 h-2.5 rounded-full bg-amber-400/80" />
                    <div className="w-2.5 h-2.5 rounded-full bg-emerald-500/80" />
                  </div>
                  <span className="font-mono text-[11px] text-slate-400 truncate">
                    /checkout-demo/{mode}
                  </span>
                </div>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-bold shrink-0">
                  <Lock className="w-3 h-3" />
                  <span>ISOLATED DEMO</span>
                </span>
              </div>

              {/* Rendered Public Checkout Content */}
              <div className="p-5 sm:p-7 space-y-6">
                {displayCoverImage && (
                  <div className="w-full aspect-[16/9] rounded-2xl overflow-hidden border border-slate-200 bg-slate-100">
                    <img
                      src={displayCoverImage}
                      alt={displayTitle}
                      className="w-full h-full object-cover"
                      referrerPolicy="no-referrer"
                    />
                  </div>
                )}

                <div className="space-y-2">
                  <span className="inline-block px-2.5 py-0.5 rounded-md bg-blue-50 text-[#1877F2] border border-blue-200 text-[10px] font-mono font-bold uppercase tracking-wider">
                    {mode === 'course' ? 'Paid Masterclass' : 'Paid Resource Toolkit'}
                  </span>
                  <h2 className="text-xl sm:text-2xl font-display font-bold text-slate-900 leading-tight">
                    {displayTitle}
                  </h2>
                </div>

                {normalizedLiveConfig?.richDescription && (
                  <CheckoutMarkdownCard content={normalizedLiveConfig.richDescription} />
                )}

                {displayHighlights.length > 0 && (
                  <CheckoutHighlightsCard
                    highlights={displayHighlights}
                    title={mode === 'course' ? 'What You Will Master' : 'Key Highlights'}
                  />
                )}

                {displayWhatsIncluded.length > 0 && (
                  <CheckoutWhatsIncludedCard items={displayWhatsIncluded} />
                )}

                {displayTestimonials.length > 0 && (
                  <CheckoutTestimonialsSection testimonials={displayTestimonials} compact />
                )}

                {displayFaqs.length > 0 && (
                  <CheckoutFaqsSection faqs={displayFaqs} compact />
                )}

                {/* Checkout CTA Box */}
                <div className="p-5 rounded-2xl bg-slate-900 text-white border border-slate-800 space-y-3.5 shadow-lg">
                  <div className="flex items-baseline justify-between gap-3">
                    <div className="flex items-baseline gap-2.5">
                      <span className="text-2xl font-mono font-bold text-white">
                        ₹{effectivePrice.toLocaleString('en-IN')}
                      </span>
                      {originalPrice && (
                        <span className="text-sm font-mono text-slate-400 line-through">
                          ₹{originalPrice.toLocaleString('en-IN')}
                        </span>
                      )}
                    </div>
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-400">
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>Demo Preview Only</span>
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => setSimulatedPaymentModalOpen(true)}
                    className="w-full py-3.5 px-4 rounded-xl bg-[#FF6B00] hover:bg-[#FF7A1A] text-white font-bold text-sm shadow-lg shadow-[#FF6B00]/25 flex items-center justify-center gap-2 transition-all cursor-pointer"
                  >
                    <span>{ctaLabel}</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>

                  <p className="text-[11px] text-center text-amber-300 font-mono">
                    DEMO — NOT SAVED TO DATABASE • RAZORPAY DISABLED
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Simulated Payment Disabled Modal (Zero Razorpay Network Calls) */}
      {simulatedPaymentModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setSimulatedPaymentModalOpen(false)}
        >
          <div
            className="max-w-md w-full rounded-2xl bg-slate-950 border border-amber-500/40 p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5 text-amber-300">
                <ShieldAlert className="w-5 h-5 shrink-0" />
                <h3 className="text-sm font-display font-bold uppercase tracking-wide">
                  DEMO — Payment Disabled
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSimulatedPaymentModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
                aria-label="Close notice"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              Razorpay SDK loading, payment order creation, and Supabase database mutations are disabled in isolated preview mode. No live checkout session was created.
            </p>
            <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-[11px] font-mono text-slate-400 space-y-1">
              <div>Product: {displayTitle}</div>
              <div>CTA Text: {ctaLabel}</div>
              <div>Persistence: DEMO — NOT SAVED TO DATABASE</div>
            </div>
            <button
              type="button"
              onClick={() => setSimulatedPaymentModalOpen(false)}
              className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs cursor-pointer"
            >
              Close Demo Notice
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
