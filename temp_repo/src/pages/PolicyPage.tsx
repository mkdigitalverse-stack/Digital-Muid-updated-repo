/**
 * DIGITALMUID V4.3 — PROVISIONAL POLICY CONTENT (PRIVACY & TERMS)
 * File: src/pages/PolicyPage.tsx
 *
 * NOTE: This is a provisional AI-generated initial document. The owner will review and update
 * these terms and privacy guidelines prior to final production publishing.
 */

import React from 'react';
import { ShieldCheck, FileText, ArrowRight, Mail, AlertTriangle } from 'lucide-react';

interface PolicyPageProps {
  navigate: (path: string) => void;
  policyType?: 'privacy' | 'terms';
}

export const PolicyPage: React.FC<PolicyPageProps> = ({ navigate, policyType = 'terms' }) => {
  const isPrivacy = policyType === 'privacy';

  return (
    <div className="pt-28 sm:pt-32 pb-24 max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-12 font-interface">
      {/* Provisional Notice Banner */}
      <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-900 text-xs sm:text-sm flex items-start gap-3">
        <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <div>
          <span className="font-bold">Provisional Notice:</span> This document is an initial provisional draft generated for platform evaluation and testing. It is subject to review, final legal counsel approval, and future updates by the platform owner.
        </div>
      </div>

      <div className="space-y-4 border-b border-slate-200 pb-8">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-50 border border-blue-200 text-[#1877F2] text-xs font-bold uppercase tracking-wider font-interface">
          {isPrivacy ? <ShieldCheck className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
          {isPrivacy ? 'Privacy Policy & Data Standards' : 'Terms of Service & Usage'}
        </div>
        <h1 className="text-3xl sm:text-4xl font-display font-bold text-slate-900 tracking-tight">
          {isPrivacy ? 'Privacy Policy — DigitalMUID' : 'Terms & Conditions — DigitalMUID'}
        </h1>
        <p className="text-slate-600 text-sm sm:text-base leading-relaxed">
          {isPrivacy
            ? 'Detailed guidelines on how DigitalMUID collects, processes, and protects user data across user accounts, course enrollments, digital downloads, and consultation bookings.'
            : 'Comprehensive terms governing website use, masterclass and course access, digital resource purchases via Razorpay, consultation bookings, and intellectual property rights.'}
        </p>
      </div>

      <div className="prose prose-slate max-w-none space-y-8 text-sm sm:text-base text-slate-700 leading-relaxed font-light">
        {isPrivacy ? (
          <>
            <section className="space-y-3">
              <h2 className="text-xl font-display font-bold text-slate-900">1. Information We Collect</h2>
              <p>
                When you interact with DigitalMUID (digitalmuid.in), create a student account, enroll in professional masterclasses, download free or paid resources, book consultations, or contact our team, we collect necessary personal and transactional data. This includes:
              </p>
              <ul className="list-disc pl-5 space-y-1.5 text-slate-600">
                <li><strong>Identity & Account Data:</strong> Full name, email address, password hashes, and user profile metadata.</li>
                <li><strong>Transaction & Payment Details:</strong> Razorpay order identifiers, payment IDs, billing amounts, and purchase history (credit card and banking credentials are handled directly and securely by Razorpay and are never stored on DigitalMUID servers).</li>
                <li><strong>Usage & Access Logs:</strong> Course enrollment records, lesson progress, downloaded asset logs, and IP access timestamps.</li>
              </ul>
            </section>

            <section className="space-y-3">
              <h2 className="text-xl font-display font-bold text-slate-900">2. How We Use Your Information</h2>
              <p>
                We use collected information strictly to operate, secure, and improve our educational and consulting platform:
              </p>
              <ul className="list-disc pl-5 space-y-1.5 text-slate-600">
                <li>Fulfilling course masterclass enrollments and granting protected video streaming access.</li>
                <li>Generating secure download tokens and delivering purchased digital toolkits and tax invoices.</li>
                <li>Processing consultation reservations and dispatching meeting links or calendar invites.</li>
                <li>Sending transactional emails, security notifications, and student announcements.</li>
              </ul>
            </section>

            <section className="space-y-3">
              <h2 className="text-xl font-display font-bold text-slate-900">3. Data Security & Third-Party Processors</h2>
              <p>
                All student records are secured with encrypted database RLS (Row Level Security) policies and tokenized authentication sessions via Supabase. Payment transactions are processed securely through Razorpay ([Placeholder: Razorpay Merchant ID / Legal Entity]). We do not sell, rent, or trade your personal data.
              </p>
            </section>
          </>
        ) : (
          <>
            <section className="space-y-3">
              <h2 className="text-xl font-display font-bold text-slate-900">1. Acceptance of Terms</h2>
              <p>
                By accessing digitalmuid.in, creating a student account, purchasing paid courses or digital resources, booking strategy consultations, or downloading toolkits, you agree to be bound by these provisional Terms of Service and all applicable laws and regulations.
              </p>
            </section>

            <section className="space-y-3">
              <h2 className="text-xl font-display font-bold text-slate-900">2. User Accounts & Student Access</h2>
              <p>
                Access to student dashboards, course player streaming, and purchased resources requires a verified account. You are responsible for maintaining the confidentiality of your login credentials and for all activities conducted under your account. Account sharing or unauthorized redistribution of course access is strictly prohibited.
              </p>
            </section>

            <section className="space-y-3">
              <h2 className="text-xl font-display font-bold text-slate-900">3. Pricing, Payments & Refunds</h2>
              <p>
                All course fees, consultation rates, and digital resource prices are listed in Indian Rupees (INR) and processed securely via Razorpay. Prices are server-authoritative and subject to change without notice. Refunds, cancellations, and access revocations are handled in accordance with our verified payment and refund policies ([Placeholder: Refund Window / Terms of Cancellation]).
              </p>
            </section>

            <section className="space-y-3">
              <h2 className="text-xl font-display font-bold text-slate-900">4. Intellectual Property Rights</h2>
              <p>
                All proprietary frameworks, articles, videos, masterclass recordings, downloadable toolkits, templates, and software assets on digitalmuid.in remain the exclusive intellectual property of Digital Muid ([Placeholder: Legal Entity Name]). Purchasing a resource or enrolling in a course grants you a personal, non-exclusive, non-transferable license to use the materials for your professional growth.
              </p>
            </section>
          </>
        )}

        <section className="space-y-3 pt-6 border-t border-slate-200">
          <h2 className="text-xl font-display font-bold text-slate-900">Questions & Legal Inquiries</h2>
          <p>
            If you have questions regarding our privacy practices or terms of service, please contact our administrative team.
          </p>
          <div className="pt-2">
            <button
              onClick={() => navigate('/contact')}
              className="inline-flex items-center gap-2 px-6 py-3 bg-[#FF6B00] hover:bg-[#e66000] text-white text-xs font-bold uppercase tracking-widest transition-all cursor-pointer rounded-xl shadow-md"
            >
              <Mail className="w-4 h-4" />
              <span>Contact Administration</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
