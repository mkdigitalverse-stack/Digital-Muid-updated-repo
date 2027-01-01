import React, { useState, useRef } from 'react';
import {
  Sparkles,
  Image as ImageIcon,
  Upload,
  Loader2,
  CheckCircle2,
  Plus,
  Trash2,
  HelpCircle,
  Quote,
  Eye,
  Edit3,
  RotateCcw,
  CreditCard,
  ListChecks
} from 'lucide-react';
import { CheckoutFaqItem, CheckoutTestimonialItem } from '../types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { resourceService } from '../services/resourceService';
import { sanitizeCheckoutCoverImageUrl } from '../utils/checkoutConfig';
import {
  CHECKOUT_IMAGE_ACCEPT_ATTR,
  validateCheckoutCoverImageFile
} from '../utils/imageUploadValidation';

export interface CheckoutConfigDraft {
  checkoutTitle: string;
  coverImage: string;
  richDescription: string;
  ctaButtonText: string;
  highlights: string[];
  whatsIncluded: string[];
  faqs: CheckoutFaqItem[];
  testimonials: CheckoutTestimonialItem[];
}

interface CheckoutConfigEditorProps {
  value: CheckoutConfigDraft;
  onChange: (next: CheckoutConfigDraft) => void;
  productType: 'course' | 'resource';
  defaultTitle?: string;
  defaultCoverImage?: string;
  isDemoMode?: boolean;
}

export const CheckoutConfigEditor: React.FC<CheckoutConfigEditorProps> = ({
  value,
  onChange,
  productType,
  defaultTitle,
  defaultCoverImage,
  isDemoMode
}) => {
  const demoModeActive = Boolean(isDemoMode);
  const [descTab, setDescTab] = useState<'edit' | 'preview'>('edit');
  const [newHighlight, setNewHighlight] = useState('');
  const [newIncluded, setNewIncluded] = useState('');
  const [newFaqQ, setNewFaqQ] = useState('');
  const [newFaqA, setNewFaqA] = useState('');
  const [newTestimonialQuote, setNewTestimonialQuote] = useState('');
  const [newTestimonialAuthor, setNewTestimonialAuthor] = useState('');
  const [newTestimonialRole, setNewTestimonialRole] = useState('');

  const [isUploadingCover, setIsUploadingCover] = useState(false);
  const [coverNotice, setCoverNotice] = useState<{ msg: string; type: 'success' | 'error' | 'info' } | null>(null);
  const coverFileInputRef = useRef<HTMLInputElement>(null);

  const hasAnyCustomValue = Boolean(
    value.checkoutTitle.trim() ||
    value.coverImage.trim() ||
    value.richDescription.trim() ||
    value.ctaButtonText.trim() ||
    value.highlights.length > 0 ||
    value.whatsIncluded.length > 0 ||
    value.faqs.length > 0 ||
    value.testimonials.length > 0
  );

  const handleCoverUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    const validation = await validateCheckoutCoverImageFile(file);
    if (!validation.valid) {
      setCoverNotice({
        msg: validation.error || 'Unsupported file. Please upload a valid PNG, JPEG, or WebP image (max 5MB).',
        type: 'error'
      });
      return;
    }

    setIsUploadingCover(true);
    setCoverNotice({ msg: 'Uploading checkout cover image...', type: 'info' });
    try {
      if (demoModeActive) {
        const localDataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () => reject(new Error('Failed to read local image file.'));
          reader.readAsDataURL(file);
        });
        const safeDemoUrl = sanitizeCheckoutCoverImageUrl(localDataUrl, { allowDemoDataUrl: true });
        if (!safeDemoUrl) {
          throw new Error('Could not generate valid local PNG, JPEG, or WebP preview image.');
        }
        onChange({ ...value, coverImage: safeDemoUrl });
        setCoverNotice({
          msg: 'DEMO — Simulated local image upload (not sent to Supabase Storage).',
          type: 'success'
        });
        return;
      }

      const folder = productType === 'course' ? 'course-checkout-covers' : 'covers';
      const { url, error } = await resourceService.uploadResourceFile(file, folder);
      if (url && !error) {
        onChange({ ...value, coverImage: url });
        setCoverNotice({
          msg: 'Checkout cover image uploaded successfully.',
          type: 'success'
        });
      } else {
        setCoverNotice({
          msg: error?.message || 'Storage upload unavailable; paste an image URL instead.',
          type: 'error'
        });
      }
    } catch (err: any) {
      setCoverNotice({ msg: err?.message || 'Failed to upload image.', type: 'error' });
    } finally {
      setIsUploadingCover(false);
    }
  };

  const addHighlight = () => {
    const clean = newHighlight.trim();
    if (!clean) return;
    onChange({ ...value, highlights: [...value.highlights, clean] });
    setNewHighlight('');
  };

  const removeHighlight = (idx: number) => {
    onChange({ ...value, highlights: value.highlights.filter((_, i) => i !== idx) });
  };

  const addIncluded = () => {
    const clean = newIncluded.trim();
    if (!clean) return;
    onChange({ ...value, whatsIncluded: [...value.whatsIncluded, clean] });
    setNewIncluded('');
  };

  const removeIncluded = (idx: number) => {
    onChange({ ...value, whatsIncluded: value.whatsIncluded.filter((_, i) => i !== idx) });
  };

  const addFaq = () => {
    const q = newFaqQ.trim();
    const a = newFaqA.trim();
    if (!q || !a) return;
    onChange({ ...value, faqs: [...value.faqs, { q, a }] });
    setNewFaqQ('');
    setNewFaqA('');
  };

  const removeFaq = (idx: number) => {
    onChange({ ...value, faqs: value.faqs.filter((_, i) => i !== idx) });
  };

  const addTestimonial = () => {
    const quote = newTestimonialQuote.trim();
    const author = newTestimonialAuthor.trim();
    const role = newTestimonialRole.trim();
    if (!quote || !author) return;
    onChange({
      ...value,
      testimonials: [...value.testimonials, { quote, author, role }]
    });
    setNewTestimonialQuote('');
    setNewTestimonialAuthor('');
    setNewTestimonialRole('');
  };

  const removeTestimonial = (idx: number) => {
    onChange({ ...value, testimonials: value.testimonials.filter((_, i) => i !== idx) });
  };

  const handleClearAll = () => {
    onChange({
      checkoutTitle: '',
      coverImage: '',
      richDescription: '',
      ctaButtonText: '',
      highlights: [],
      whatsIncluded: [],
      faqs: [],
      testimonials: []
    });
    setCoverNotice(null);
  };

  return (
    <div className="space-y-5">
      {/* Intro & Clear Bar */}
      <div className="p-3.5 rounded-2xl bg-blue-500/10 border border-blue-500/20 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="text-xs font-bold text-white flex flex-wrap items-center gap-2">
            <Sparkles className="w-3.5 h-3.5 text-amber-400" />
            <span>Custom Checkout Presentation (Phase 1)</span>
            {demoModeActive && (
              <span className="px-2 py-0.5 rounded-full bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-mono uppercase tracking-wider">
                DEMO — NOT SAVED TO DATABASE
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-300 leading-relaxed">
            Leave any field empty to fall back automatically to the default {productType} title, thumbnail, and copy.
            {demoModeActive
              ? ' Isolated preview active: changes are held in local mock state only.'
              : ' Pricing, discounts, and Razorpay verification remain server-authoritative.'}
          </p>
        </div>
        {hasAnyCustomValue && (
          <button
            type="button"
            onClick={handleClearAll}
            className="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700 text-[11px] font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset to Defaults</span>
          </button>
        )}
      </div>

      {/* 1. Checkout Title & 4. Purchase Button Text */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-slate-300 block">
            Custom Checkout Title
          </label>
          <input
            type="text"
            value={value.checkoutTitle}
            onChange={(e) => onChange({ ...value, checkoutTitle: e.target.value })}
            placeholder={defaultTitle ? `Default: ${defaultTitle}` : 'e.g., Unlock Full Masterclass Access'}
            className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 focus:border-[#1877F2] focus:outline-none text-white text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
            <CreditCard className="w-3.5 h-3.5 text-[#FF6B00]" />
            <span>Purchase Button Display Text</span>
          </label>
          <input
            type="text"
            value={value.ctaButtonText}
            onChange={(e) => onChange({ ...value, ctaButtonText: e.target.value })}
            placeholder={productType === 'course' ? 'Default: Apply / Enroll in Masterclass' : 'Default: Pay ₹... & Download Now'}
            className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 focus:border-[#1877F2] focus:outline-none text-white text-xs"
          />
          <p className="text-[10px] text-slate-500">Display label only; never alters payment amount or order creation.</p>
        </div>
      </div>

      {/* 2. Cover Image URL + Upload + Preview */}
      <div className="space-y-2 p-4 rounded-2xl bg-slate-950/70 border border-slate-800">
        <div className="flex items-center justify-between">
          <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
            <ImageIcon className="w-3.5 h-3.5 text-amber-400" />
            <span>Checkout Cover Image</span>
          </label>
          <div className="flex items-center gap-2">
            <input
              type="file"
              ref={coverFileInputRef}
              onChange={handleCoverUpload}
              className="hidden"
              accept={CHECKOUT_IMAGE_ACCEPT_ATTR}
            />
            <button
              type="button"
              disabled={isUploadingCover}
              onClick={() => coverFileInputRef.current?.click()}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 text-[11px] font-semibold flex items-center gap-1.5 border border-slate-700 cursor-pointer disabled:opacity-60"
            >
              {isUploadingCover ? <Loader2 className="w-3 h-3 animate-spin" /> : <Upload className="w-3 h-3" />}
              <span>{isUploadingCover ? 'Uploading...' : 'Upload Image'}</span>
            </button>
          </div>
        </div>

        <input
          type="text"
          value={value.coverImage}
          onChange={(e) => onChange({ ...value, coverImage: e.target.value })}
          placeholder={defaultCoverImage ? `Default: ${defaultCoverImage}` : 'https://... or /images/... (PNG, JPEG, WebP only)'}
          className="w-full px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-700 focus:border-[#1877F2] focus:outline-none text-white text-xs font-mono"
        />

        {(() => {
          const trimmedCoverInput = value.coverImage.trim();
          const safeCustomUrl = sanitizeCheckoutCoverImageUrl(value.coverImage, {
            allowDemoDataUrl: demoModeActive
          });
          const safeDefaultUrl = sanitizeCheckoutCoverImageUrl(defaultCoverImage);
          const hasInvalidCoverUrl = Boolean(trimmedCoverInput && !safeCustomUrl);
          const resolvedPreviewSrc = safeCustomUrl || (!hasInvalidCoverUrl ? safeDefaultUrl : undefined);

          return (
            <>
              {hasInvalidCoverUrl && (
                <p className="text-[11px] font-medium text-rose-400">
                  Unsafe or unsupported cover image URL rejected. Only https:// URLs or safe relative paths (/...) are permitted for persisted checkout configuration.
                </p>
              )}

              {coverNotice && (
                <p className={`text-[11px] font-medium ${
                  coverNotice.type === 'error' ? 'text-rose-400' : coverNotice.type === 'success' ? 'text-emerald-400' : 'text-blue-400'
                }`}>
                  {coverNotice.msg}
                </p>
              )}

              {resolvedPreviewSrc && (
                <div className="mt-2 rounded-xl overflow-hidden aspect-[16/9] max-h-44 w-full bg-slate-900 border border-slate-800 relative">
                  <img
                    src={resolvedPreviewSrc}
                    alt="Checkout Cover Preview"
                    className="w-full h-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                  {!safeCustomUrl && safeDefaultUrl && (
                    <span className="absolute bottom-2 left-2 px-2 py-0.5 rounded bg-black/75 text-slate-300 text-[10px] font-mono">
                      Using default cover image
                    </span>
                  )}
                </div>
              )}
            </>
          );
        })()}
      </div>

      {/* 3. Rich Formatted Description (Markdown) + High-Contrast Preview */}
      <div className="space-y-2 p-4 rounded-2xl bg-slate-950/70 border border-slate-800">
        <div className="flex items-center justify-between gap-2">
          <label className="text-xs font-semibold text-slate-300">
            Rich Formatted Description (Markdown)
          </label>
          <div className="flex items-center bg-slate-900 p-0.5 rounded-lg border border-slate-800 text-[11px]">
            <button
              type="button"
              onClick={() => setDescTab('edit')}
              className={`px-2.5 py-1 rounded-md font-semibold flex items-center gap-1 cursor-pointer ${
                descTab === 'edit' ? 'bg-[#1877F2] text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Edit3 className="w-3 h-3" />
              <span>Markdown</span>
            </button>
            <button
              type="button"
              onClick={() => setDescTab('preview')}
              className={`px-2.5 py-1 rounded-md font-semibold flex items-center gap-1 cursor-pointer ${
                descTab === 'preview' ? 'bg-[#1877F2] text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Eye className="w-3 h-3" />
              <span>Preview</span>
            </button>
          </div>
        </div>

        {descTab === 'edit' ? (
          <textarea
            rows={6}
            value={value.richDescription}
            onChange={(e) => onChange({ ...value, richDescription: e.target.value })}
            placeholder={`## Why This Matters\n\nWrite rich Markdown copy with headings, **bold points**, and bullet lists:\n- Actionable step 1\n- Actionable step 2`}
            className="w-full p-3.5 rounded-xl bg-slate-900 border border-slate-700 focus:border-[#1877F2] focus:outline-none text-white text-xs font-mono leading-relaxed"
          />
        ) : (
          <div className="rounded-2xl bg-gradient-to-br from-[#F8FAFC] via-blue-50/80 to-[#F8FAFC] border border-[#1877F2]/25 p-5 shadow-sm max-w-none text-sm leading-relaxed font-interface [&_.space-y-2>*:first-child]:pt-0! [&_h1]:text-[#07111F]! [&_h2]:text-[#07111F]! [&_h2]:border-[#1877F2]/20! [&_h3]:text-[#1E3A8A]! [&_h3]:border-[#1877F2]/15! [&_h4]:text-[#0F172A]! [&_p]:text-slate-700! [&_ul]:text-slate-700! [&_ol]:text-slate-700! [&_li]:text-slate-700! [&_li::marker]:text-[#1877F2]! [&_strong]:text-[#07111F]! [&_em]:text-slate-800! [&_blockquote]:text-slate-800! [&_blockquote]:bg-blue-100/70! [&_:not(pre)>code]:bg-blue-100/70! [&_:not(pre)>code]:text-[#07111F]! [&_:not(pre)>code]:border-[#1877F2]/20! [&_hr]:border-[#1877F2]/20!">
            {value.richDescription.trim() ? (
              <MarkdownRenderer content={value.richDescription} />
            ) : (
              <p className="text-xs italic text-slate-500!">No custom Markdown description configured yet.</p>
            )}
          </div>
        )}
      </div>

      {/* 5. Highlights & 6. What's Included */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Highlights */}
        <div className="space-y-2.5 p-4 rounded-2xl bg-slate-950/70 border border-slate-800">
          <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-[#1877F2]" />
            <span>Checkout Highlights ({value.highlights.length})</span>
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={newHighlight}
              onChange={(e) => setNewHighlight(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addHighlight();
                }
              }}
              placeholder="Add checkout highlight..."
              className="flex-1 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-[#1877F2]"
            />
            <button
              type="button"
              onClick={addHighlight}
              className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add</span>
            </button>
          </div>
          <div className="space-y-1.5 max-h-40 overflow-y-auto custom-scrollbar">
            {value.highlights.map((h, i) => (
              <div key={i} className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200">
                <span className="truncate">{h}</span>
                <button
                  type="button"
                  onClick={() => removeHighlight(i)}
                  className="text-rose-400 hover:text-rose-300 shrink-0 cursor-pointer"
                  aria-label="Remove highlight"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* What's Included */}
        <div className="space-y-2.5 p-4 rounded-2xl bg-slate-950/70 border border-slate-800">
          <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
            <ListChecks className="w-3.5 h-3.5 text-[#FF6B00]" />
            <span>What's Included ({value.whatsIncluded.length})</span>
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={newIncluded}
              onChange={(e) => setNewIncluded(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addIncluded();
                }
              }}
              placeholder="Add included deliverable..."
              className="flex-1 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-[#1877F2]"
            />
            <button
              type="button"
              onClick={addIncluded}
              className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add</span>
            </button>
          </div>
          <div className="space-y-1.5 max-h-40 overflow-y-auto custom-scrollbar">
            {value.whatsIncluded.map((item, i) => (
              <div key={i} className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200">
                <span className="truncate">{item}</span>
                <button
                  type="button"
                  onClick={() => removeIncluded(i)}
                  className="text-rose-400 hover:text-rose-300 shrink-0 cursor-pointer"
                  aria-label="Remove included item"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* 7. FAQs & 8. Genuine Testimonials */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* FAQs */}
        <div className="space-y-2.5 p-4 rounded-2xl bg-slate-950/70 border border-slate-800">
          <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
            <HelpCircle className="w-3.5 h-3.5 text-[#FF6B00]" />
            <span>Checkout FAQs ({value.faqs.length})</span>
          </label>
          <div className="space-y-2">
            <input
              type="text"
              value={newFaqQ}
              onChange={(e) => setNewFaqQ(e.target.value)}
              placeholder="FAQ Question..."
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-[#1877F2]"
            />
            <textarea
              rows={2}
              value={newFaqA}
              onChange={(e) => setNewFaqA(e.target.value)}
              placeholder="FAQ Answer..."
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-[#1877F2]"
            />
            <button
              type="button"
              onClick={addFaq}
              className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold cursor-pointer"
            >
              Add FAQ Pair
            </button>
          </div>
          <div className="space-y-2 max-h-48 overflow-y-auto custom-scrollbar">
            {value.faqs.map((faq, i) => (
              <div key={i} className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs space-y-1">
                <div className="flex items-start justify-between gap-2 font-bold text-white">
                  <span>{faq.q}</span>
                  <button
                    type="button"
                    onClick={() => removeFaq(i)}
                    className="text-rose-400 hover:text-rose-300 shrink-0 cursor-pointer"
                    aria-label="Remove FAQ"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">{faq.a}</p>
              </div>
            ))}
          </div>
        </div>

        {/* Genuine Testimonials */}
        <div className="space-y-2.5 p-4 rounded-2xl bg-slate-950/70 border border-slate-800">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
              <Quote className="w-3.5 h-3.5 text-[#1877F2]" />
              <span>Genuine Testimonials ({value.testimonials.length})</span>
            </label>
            <span className="text-[10px] text-slate-500">Verified feedback only</span>
          </div>
          <div className="space-y-2">
            <textarea
              rows={2}
              value={newTestimonialQuote}
              onChange={(e) => setNewTestimonialQuote(e.target.value)}
              placeholder="Verified student/customer quote..."
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-[#1877F2]"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={newTestimonialAuthor}
                onChange={(e) => setNewTestimonialAuthor(e.target.value)}
                placeholder="Author name *"
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-[#1877F2]"
              />
              <input
                type="text"
                value={newTestimonialRole}
                onChange={(e) => setNewTestimonialRole(e.target.value)}
                placeholder="Role / Company"
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-[#1877F2]"
              />
            </div>
            <button
              type="button"
              onClick={addTestimonial}
              className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold cursor-pointer"
            >
              Add Genuine Testimonial
            </button>
          </div>
          <div className="space-y-2 max-h-48 overflow-y-auto custom-scrollbar">
            {value.testimonials.map((t, i) => (
              <div key={i} className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs space-y-1">
                <div className="flex items-start justify-between gap-2 font-bold text-white">
                  <span>
                    {t.author}
                    {t.role ? <span className="text-slate-400 font-normal"> ({t.role})</span> : null}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeTestimonial(i)}
                    className="text-rose-400 hover:text-rose-300 shrink-0 cursor-pointer"
                    aria-label="Remove testimonial"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="text-[11px] text-slate-400 italic leading-relaxed">"{t.quote}"</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
