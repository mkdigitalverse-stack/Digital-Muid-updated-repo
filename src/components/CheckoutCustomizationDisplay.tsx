import React from 'react';
import { CheckCircle2, HelpCircle, Quote, ListChecks } from 'lucide-react';
import type { CheckoutConfig, CheckoutFaqItem, CheckoutTestimonialItem, Course, Resource } from '../types';
import { MarkdownRenderer } from './MarkdownRenderer';

/**
 * Approved DigitalMuid light brand-tinted Markdown surface with explicit
 * dark-text contrast overrides so content stays readable across light & dark containers.
 */
export const CheckoutMarkdownCard: React.FC<{ content: string; className?: string }> = ({
  content,
  className = ''
}) => {
  if (!content || !content.trim()) return null;

  return (
    <div
      className={`rounded-2xl bg-gradient-to-br from-[#F8FAFC] via-blue-50/80 to-[#F8FAFC] border border-[#1877F2]/25 p-5 sm:p-6 shadow-sm max-w-none text-sm leading-relaxed font-interface [&_.space-y-2>*:first-child]:pt-0! [&_h1]:text-[#07111F]! [&_h2]:text-[#07111F]! [&_h2]:border-[#1877F2]/20! [&_h3]:text-[#1E3A8A]! [&_h3]:border-[#1877F2]/15! [&_h4]:text-[#0F172A]! [&_p]:text-slate-700! [&_ul]:text-slate-700! [&_ol]:text-slate-700! [&_li]:text-slate-700! [&_li::marker]:text-[#1877F2]! [&_strong]:text-[#07111F]! [&_em]:text-slate-800! [&_blockquote]:text-slate-800! [&_blockquote]:bg-blue-100/70! [&_:not(pre)>code]:bg-blue-100/70! [&_:not(pre)>code]:text-[#07111F]! [&_:not(pre)>code]:border-[#1877F2]/20! [&_hr]:border-[#1877F2]/20! ${className}`}
    >
      <MarkdownRenderer content={content} />
    </div>
  );
};

export const CheckoutHighlightsCard: React.FC<{
  highlights: string[];
  title?: string;
}> = ({ highlights, title = 'What You Will Master' }) => {
  if (!highlights || highlights.length === 0) return null;

  return (
    <div className="p-5 rounded-2xl bg-gradient-to-br from-[#F8FAFC] via-blue-50/70 to-[#F8FAFC] border border-[#1877F2]/25 shadow-sm space-y-3">
      <div className="text-xs font-bold text-[#1E3A8A] uppercase tracking-wider font-mono">
        {title}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs sm:text-sm text-slate-800">
        {highlights.map((h: any, i: number) => (
          <div key={i} className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#1877F2] shrink-0 mt-0.5" />
            <span className="leading-snug">{typeof h === 'string' ? h : (h?.title || h?.text || String(h))}</span>
          </div>
        ))}
      </div>
    </div>
  );
};

export const CheckoutWhatsIncludedCard: React.FC<{
  items: string[];
  title?: string;
}> = ({ items, title = "What's Included" }) => {
  if (!items || items.length === 0) return null;

  return (
    <div className="p-4 sm:p-5 rounded-2xl bg-slate-50 border border-slate-200 space-y-2.5">
      <div className="text-xs font-bold text-slate-800 uppercase tracking-wider font-mono flex items-center gap-1.5">
        <ListChecks className="w-4 h-4 text-[#FF6B00]" />
        <span>{title}</span>
      </div>
      <ul className="space-y-2">
        {items.map((item, idx) => (
          <li key={idx} className="flex items-start gap-2.5 text-xs text-slate-700">
            <span className="w-1.5 h-1.5 rounded-full bg-[#FF6B00] mt-1.5 shrink-0" />
            <span className="leading-relaxed">{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
};

export const CheckoutTestimonialsSection: React.FC<{
  testimonials: CheckoutTestimonialItem[];
  compact?: boolean;
}> = ({ testimonials, compact = false }) => {
  if (!testimonials || testimonials.length === 0) return null;

  return (
    <div className={compact ? 'space-y-2.5' : 'space-y-4'}>
      {!compact && (
        <div className="space-y-1">
          <div className="text-xs font-bold uppercase tracking-widest text-[#1877F2] font-mono">
            Verified Outcomes
          </div>
          <h2 className="text-2xl font-display font-bold text-slate-900">Student & Client Feedback</h2>
        </div>
      )}
      <div className={compact ? 'space-y-2.5' : 'grid grid-cols-1 md:grid-cols-2 gap-4'}>
        {testimonials.map((t, i) => (
          <div
            key={i}
            className="p-4 sm:p-5 rounded-2xl bg-gradient-to-br from-[#F8FAFC] via-blue-50/70 to-[#F8FAFC] border border-[#1877F2]/25 space-y-2.5 shadow-xs"
          >
            <Quote className="w-5 h-5 text-[#1877F2]" />
            <p className="text-xs sm:text-sm italic text-slate-800 leading-relaxed">"{t.quote}"</p>
            <div className="text-xs font-bold text-[#07111F]">
              — {t.author}
              {t.role ? <span className="text-slate-600 font-normal"> ({t.role})</span> : null}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

export const CheckoutFaqsSection: React.FC<{
  faqs: CheckoutFaqItem[];
  compact?: boolean;
}> = ({ faqs, compact = false }) => {
  if (!faqs || faqs.length === 0) return null;

  return (
    <div className={compact ? 'space-y-2.5' : 'space-y-5'}>
      <h3 className={`${compact ? 'text-xs uppercase tracking-wider font-mono text-slate-700' : 'text-2xl font-display text-slate-900'} font-bold flex items-center gap-2`}>
        <HelpCircle className="w-4 h-4 text-[#FF6B00] shrink-0" />
        <span>Frequently Asked Questions</span>
      </h3>
      <div className="space-y-2.5">
        {faqs.map((faq, i) => (
          <div
            key={i}
            className="p-4 rounded-xl bg-white border border-slate-200 shadow-xs space-y-1.5"
          >
            <h4 className="text-xs sm:text-sm font-bold text-slate-900">{faq.q}</h4>
            <p className="text-xs text-slate-600 leading-relaxed">{faq.a}</p>
          </div>
        ))}
      </div>
    </div>
  );
};

export const CourseCheckoutCustomizationDetails: React.FC<{
  course: Pick<Course, 'description' | 'thumbnail' | 'coverImage' | 'highlights'>;
  title: string;
  config: CheckoutConfig | null;
}> = ({ course, title, config }) => {
  const coverImage = config?.coverImage || course.thumbnail || course.coverImage;
  const description = config?.richDescription || course.description;
  const highlights =
    config?.highlights && config.highlights.length > 0
      ? config.highlights
      : course.highlights || [];

  return (
    <div className="space-y-4">
      {coverImage && (
        <div className="aspect-[16/9] w-full overflow-hidden rounded-2xl border border-slate-700 bg-slate-950">
          <img
            src={coverImage}
            alt={title}
            className="h-full w-full object-cover"
            referrerPolicy="no-referrer"
          />
        </div>
      )}
      {description && <CheckoutMarkdownCard content={description} />}
      <CheckoutHighlightsCard highlights={highlights} title="What You Will Master" />
      <CheckoutWhatsIncludedCard items={config?.whatsIncluded || []} />
      <CheckoutTestimonialsSection testimonials={config?.testimonials || []} compact />
      <CheckoutFaqsSection faqs={config?.faqs || []} compact />
    </div>
  );
};

export const ResourceCheckoutCustomizationDetails: React.FC<{
  resource: Pick<Resource, 'title' | 'name' | 'description' | 'thumbnailUrl' | 'coverImage' | 'previewPoints' | 'whatIsIncluded'>;
  title: string;
  config: CheckoutConfig | null;
}> = ({ resource, title, config }) => {
  const coverImage = config?.coverImage || resource.thumbnailUrl || resource.coverImage;
  const description = config?.richDescription || resource.description;
  const highlights =
    config?.highlights && config.highlights.length > 0
      ? config.highlights
      : resource.previewPoints || [];
  const whatsIncluded =
    config?.whatsIncluded && config.whatsIncluded.length > 0
      ? config.whatsIncluded
      : resource.whatIsIncluded || [];

  return (
    <div className="space-y-4">
      {coverImage && (
        <div className="aspect-[16/9] w-full overflow-hidden rounded-2xl border border-slate-200 bg-slate-100">
          <img
            src={coverImage}
            alt={title}
            className="h-full w-full object-cover"
            referrerPolicy="no-referrer"
          />
        </div>
      )}
      {description && <CheckoutMarkdownCard content={description} />}
      <CheckoutHighlightsCard highlights={highlights} title="What You Will Master" />
      <CheckoutWhatsIncludedCard items={whatsIncluded} />
      <CheckoutTestimonialsSection testimonials={config?.testimonials || []} compact />
      <CheckoutFaqsSection faqs={config?.faqs || []} compact />
    </div>
  );
};
