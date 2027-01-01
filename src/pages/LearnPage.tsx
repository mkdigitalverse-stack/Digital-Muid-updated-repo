import React from 'react';
import aboutPortrait from '../assets/images/regenerated_image_1788770763227.jpg';
import { useApp } from '../context/AppContext';
import { isEnrollmentActive } from '../services/enrollmentService';
import { evaluateCoursePricing, formatCoursePriceDisplay } from '../utils/coursePricing';
import {
  ArrowRight,
  Award,
  BarChart3,
  Brain,
  BriefcaseBusiness,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Clock,
  GraduationCap,
  Heart,
  Layers3,
  LineChart,
  Palette,
  Sparkles,
  Target,
  Users,
  Wrench
} from 'lucide-react';

interface LearnPageProps {
  navigate: (path: string) => void;
}

const SectionHeading: React.FC<{ eyebrow: string; title: string; text?: string; tone?: 'light' | 'dark' }> = ({ eyebrow, title, text, tone = 'light' }) => (
  <div className="space-y-2">
    <div className="text-xs font-bold uppercase tracking-[0.18em] text-[#1877F2]">{eyebrow}</div>
    <h2 className={`text-3xl sm:text-4xl font-display font-bold tracking-tight ${tone === 'dark' ? 'text-white' : 'text-slate-900'}`}>{title}</h2>
    {text && <p className={`max-w-3xl leading-relaxed ${tone === 'dark' ? 'text-slate-300' : 'text-slate-600'}`}>{text}</p>}
  </div>
);

const Metric: React.FC<{ value: string; label: string }> = ({ value, label }) => (
  <div className="p-5 rounded-2xl bg-slate-50 border border-slate-200">
    <div className="text-2xl sm:text-3xl font-display font-bold text-[#1877F2]">{value}</div>
    <div className="mt-1 text-xs text-slate-600 leading-relaxed">{label}</div>
  </div>
);

export const LearnPage: React.FC<LearnPageProps> = ({ navigate }) => {
  const { courses, resources, isCourseWishlisted, toggleCourseWishlist, studentEnrollments } = useApp();
  const publishedCourses = (courses || []).filter((c) => c.status === 'published' || !c.status);
  const featuredCourses = publishedCourses
    .filter((c) => Boolean(c.isFeatured ?? c.featured))
    .slice(0, 3);
  const displayedCourses = (featuredCourses.length === 3
    ? featuredCourses
    : publishedCourses.slice(0, 3)
  ).slice(0, 3);

  const publishedResources = (resources || []).filter((r) => r.status === 'published' || !r.status);
  const featuredResources = publishedResources
    .filter((r) => Boolean(r.isFeatured ?? r.featured))
    .slice(0, 3);
  const displayedResources = (featuredResources.length === 3
    ? featuredResources
    : publishedResources.slice(0, 3)
  ).slice(0, 3);

  const programs = [
    {
      title: 'Six-Month Flagship Live Program',
      duration: 'Approximately six months',
      modules: '14 modules',
      description: 'Live interactive learning, practical implementation, live projects, a complimentary freelancing class and an internship pathway.',
      route: '/learn/digital-marketing-masterclass'
    },
    {
      title: 'Six-Month Recorded + Live Program',
      duration: 'Approximately six months',
      modules: '14 recorded modules',
      description: 'Access to all 14 recorded modules with one weekly live doubt-clearing session and structured learning over approximately six months.',
      route: '/learn/digital-marketing-masterclass'
    },
    {
      title: 'Social Media Mastery',
      duration: 'Approximately six weeks',
      modules: 'Six modules',
      description: 'Social media strategy, content, design, video, advertising and community growth.',
      route: '/learn/social-media-mastery'
    },
    {
      title: 'SEO Mastery',
      duration: 'Approximately six weeks',
      modules: 'Six modules',
      description: 'Search optimization, technical SEO, local SEO, authority and AI search.',
      route: '/learn/seo-search-engine-optimisation-with-ai-integration'
    },
    {
      title: 'Performance Marketing',
      duration: 'Approximately eight weeks',
      modules: 'Seven modules',
      description: 'Google Ads, Meta Ads, campaign strategy, tracking and performance optimization.',
      route: '/learn/meta-ads-mastery'
    },
    {
      title: 'E-Commerce Mastery',
      duration: 'Approximately six to eight weeks',
      modules: 'Seven modules',
      description: 'E-commerce models, marketplaces, online stores, product optimization, advertising and analytics.',
      route: '/courses'
    },
    {
      title: 'YouTube Mastery',
      duration: 'Approximately five weeks',
      modules: 'Five modules',
      description: 'Channel strategy, SEO, scripting, video editing, analytics and growth.',
      route: '/courses'
    }
  ];

  const specializedCurricula = [
    {
      title: 'Social Media Mastery',
      items: ['Foundations and algorithms', 'Content pillars, copywriting and calendars', 'Canva and AI-assisted design', 'VN video editing', 'Meta Ads', 'Community, influencers and analytics']
    },
    {
      title: 'SEO Mastery',
      items: ['Search and keyword research', 'On-page SEO and content', 'Technical SEO and Google Search Console', 'Off-page SEO and authority', 'Local SEO and Google Business Profile', 'AI search, AEO, GEO and reporting']
    },
    {
      title: 'Performance Marketing',
      items: ['Funnels and unit economics', 'Google Search and Display', 'Shopping, Video and Performance Max', 'Meta Ads', 'Creatives and landing pages', 'Pixel, CAPI, GTM and GA4', 'Scaling and reporting']
    },
    {
      title: 'E-Commerce Mastery',
      items: ['Business models and niche selection', 'Marketplaces and business listings', 'Amazon, Flipkart, Meesho, IndiaMART, Justdial, Google Business Profile and Merchant Center', 'Shopify and WooCommerce', 'Product optimization, CRO and AOV', 'Paid advertising', 'Retention and analytics']
    },
    {
      title: 'YouTube Mastery',
      items: ['Channel strategy, niche and branding', 'SEO, titles and thumbnails', 'Scripting and hooks', 'VN and AI-assisted editing', 'Analytics, growth and monetization']
    }
  ];

  const learningJourney = [
    ['Understand', 'Learn the concepts and foundations.', '01'],
    ['Explore', 'Study tools, platforms and real-world examples.', '02'],
    ['Implement', 'Apply learning through practical assignments.', '03'],
    ['Analyze', 'Review performance, data and outcomes.', '04'],
    ['Build', 'Create portfolio-ready projects.', '05']
  ];

  const faqItems = [
    ['What is Digital Muid Academy?', 'Digital Muid Academy is an education initiative powered by MK Digitalverse, an active digital marketing agency, focused on practical, agency-led digital learning.'],
    ['Who can join the programs?', 'The programs are designed for beginners, students, professionals, founders and marketers who want to build practical digital marketing capabilities.'],
    ['Are classes live or recorded?', 'Availability depends on the program. The flagship is live and interactive, while the recorded + live format provides 14 recorded modules and one weekly live doubt-clearing session. Specialized programs have their own format and schedule.'],
    ['What is the difference between flagship and specialized programs?', 'The flagship is a structured, approximately six-month program with 14 modules. Specialized programs focus on one discipline over approximately five to eight weeks.'],
    ['Will students work on practical projects?', 'Yes. Learners work through practical assignments and portfolio-oriented projects, including campaign, content, SEO, automation, website and reporting assets.'],
    ['Which tools are covered?', 'The learning ecosystem includes Canva, VN Editor, Meta Ads, Google Ads, GA4, GTM, WordPress, AI tools, search and analytics platforms, and marketing automation workflows. Tool coverage varies by program.'],
    ['Are learning materials provided?', 'Programs include digital learning materials and e-books where applicable, along with learning support and structured practical assignments.'],
    ['Is internship guaranteed?', 'No. Suitable internship opportunities may receive priority consideration, subject to eligibility, availability and selection.'],
    ['Is employment guaranteed?', 'No. Relevant hiring opportunities may receive priority consideration, but completion does not guarantee a job.'],
    ['What certification is available?', 'Students may receive a course completion certificate. Internship certificates are available only where applicable and subject to actual internship completion.'],
    ['How can someone explore courses?', 'Use the Explore Courses links or open an individual course to review its curriculum and existing enrollment details.'],
    ['Where can someone access learning resources?', 'Open any resource card to visit its existing resource page, or use Explore More Resources to browse the full Resources listing.']
  ];

  return (
    <div id="learn-page-root" className="pt-28 sm:pt-32 pb-24">
      {/* 1. Hero */}
      <section className="relative left-1/2 w-screen max-w-none -translate-x-1/2 overflow-hidden bg-[#07111F] border-y border-slate-800 text-white shadow-2xl">
        <div className="absolute inset-0 opacity-30" style={{ backgroundImage: 'radial-gradient(circle at 85% 20%, #1877F2 0, transparent 24%), radial-gradient(circle at 15% 80%, #FF6B00 0, transparent 20%)' }} />
        <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12 lg:py-16">
          <div className="relative grid lg:grid-cols-12 gap-10 items-center">
            <div className="lg:col-span-8 space-y-6">
              <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/10 border border-white/15 text-white text-xs font-bold uppercase tracking-[0.18em]">
                <GraduationCap className="w-4 h-4 text-[#FF8A32]" />
                Digital Muid Academy · Powered by MK Digitalverse
              </div>
              <h1 className="text-4xl sm:text-6xl font-display font-bold leading-[1.05] tracking-tight">
                Turn Digital Skills into{' '}
                <span className="text-[#FF6B00]">Real-World Capabilities.</span>
              </h1>
              <p className="text-slate-300 text-base sm:text-lg max-w-3xl leading-relaxed">
                Learn digital marketing, AI, performance marketing and business growth through practical, agency-led education. Build real projects, develop industry-ready skills and learn how modern businesses create, market and analyze their growth.
              </p>
              <div className="flex flex-wrap gap-3">
                {['Create', 'Market', 'Analyze'].map((method, index) => (
                  <div key={method} className="flex items-center gap-3">
                    <span className="px-4 py-2 rounded-lg bg-white/8 border border-white/12 text-sm font-bold">{method}</span>
                    {index < 2 && <span className="text-slate-500">+</span>}
                  </div>
                ))}
              </div>
              <div className="flex flex-col sm:flex-row gap-3 pt-2">
                <button onClick={() => document.getElementById('academy-programs')?.scrollIntoView({ behavior: 'smooth' })} className="px-6 py-3.5 rounded-xl bg-[#FF6B00] hover:bg-[#e66000] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-lg">
                  Explore Academy Programs <ArrowRight className="w-4 h-4" />
                </button>
                <button onClick={() => navigate('/resources')} className="px-6 py-3.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/20 text-white font-bold text-sm flex items-center justify-center gap-2">
                  Explore Learning Resources <BookOpen className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="lg:col-span-4">
              <div className="grid grid-cols-2 gap-3">
                {[['CREATE', Palette], ['MARKET', Target], ['ANALYZE', BarChart3], ['BUILD', Layers3]].map(([label, Icon]) => (
                  <div key={String(label)} className="aspect-square rounded-2xl bg-white/[0.07] border border-white/10 p-5 flex flex-col justify-between">
                    <Icon className="w-7 h-7 text-[#1877F2]" />
                    <span className="text-xs font-bold tracking-[0.18em] text-slate-300">{String(label)}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="max-w-7xl mx-auto mt-20 px-4 sm:px-6 lg:px-8 space-y-20">
        {/* 2. About */}
        <section className="grid lg:grid-cols-12 gap-10 items-center">
          <div className="lg:col-span-8 space-y-5">
            <SectionHeading eyebrow="About the Academy" title="Education built around real implementation" />
            <p className="text-slate-600 leading-relaxed">
              Digital Muid Academy is an education initiative powered by MK Digitalverse, an active digital marketing agency. Learning is grounded in real-world implementation rather than theory alone, combining modern digital tools, AI-enabled workflows and structured agency processes.
            </p>
          </div>
          <div className="lg:col-span-4 grid grid-cols-3 gap-3">
            {[
              ['Create', 'Design content, websites, videos, campaigns and digital assets.'],
              ['Market', 'Reach audiences through SEO, social media, paid advertising and growth strategies.'],
              ['Analyze', 'Measure results, understand data and improve performance.']
            ].map(([title, text]) => (
              <div key={title} className="p-4 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-xs font-bold uppercase text-[#1877F2] mb-2">{title}</div>
                <p className="text-[11px] text-slate-600 leading-relaxed">{text}</p>
              </div>
            ))}
          </div>
        </section>

        {/* 3. Why */}
        <section className="space-y-7">
          <SectionHeading eyebrow="Why Digital Muid Academy" title="Agency-backed learning, designed for application" />
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {[
              'Agency-backed practical learning',
              'Real-world digital marketing workflows',
              'AI-integrated digital marketing education',
              'Portfolio-first learning approach',
              'Practical tools and implementation',
              'Live interactive online learning',
              'Recorded learning backups',
              'Digital learning materials and e-books',
              'Structured mentorship and learning support',
              'Priority consideration for suitable internships',
              'Priority consideration for relevant hiring',
              'Course completion and internship certification, where applicable'
            ].map((item) => (
              <div key={item} className="p-5 rounded-xl bg-white border border-slate-200 flex gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                <p className="text-sm font-semibold text-slate-700">{item}</p>
              </div>
            ))}
          </div>
        </section>

        {/* 4. Mentor */}
        <section className="grid lg:grid-cols-12 gap-8 items-stretch">
          <div className="lg:col-span-5 rounded-3xl overflow-hidden bg-slate-900 min-h-[440px] relative">
            <img src={aboutPortrait} alt="Digital Muid" className="absolute inset-0 w-full h-full object-cover object-top" />
            <div className="absolute inset-0 bg-gradient-to-t from-[#07111F] via-transparent to-transparent" />
            <div className="absolute bottom-5 left-5 right-5 p-4 rounded-xl bg-slate-950/85 border border-white/10">
              <p className="text-[#FF6B00] text-xs font-bold uppercase tracking-widest">Pragmatic Implementation Over Empty Theory.</p>
            </div>
          </div>
          <div className="lg:col-span-7 p-8 sm:p-10 rounded-3xl bg-white border border-slate-200 space-y-6">
            <SectionHeading eyebrow="Meet Your Mentor" title="Digital Muid" />
            <div className="flex flex-wrap gap-2">
              {['Founder', 'Performance Growth Strategist', 'Systems Architect', 'Educator'].map((role) => (
                <span key={role} className="px-3 py-1.5 rounded-lg bg-slate-100 border border-slate-200 text-xs font-bold text-slate-700">{role}</span>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-4">
              <Metric value="15+" label="Years of experience since 2011" />
              <Metric value="3,000+" label="Professionals and students trained during 2020–2023" />
            </div>
            <p className="text-slate-600 text-sm leading-relaxed">Digital Muid focuses on AI transformation and autonomous workflows, helping learners connect strategy, implementation and measurable performance.</p>
            <div className="grid sm:grid-cols-3 gap-3">
              {['The Digital Growth Stack', 'AI Transformation Framework', 'Personal Authority Framework'].map((framework) => (
                <button key={framework} onClick={() => navigate('/frameworks')} className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-left text-sm font-bold text-slate-800 hover:border-[#1877F2] transition-colors">
                  {framework}
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* 5. Learning journey */}
        <section className="space-y-7">
          <SectionHeading eyebrow="How learning works" title="From understanding to practical build" />
          <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-5 gap-4">
            {learningJourney.map(([title, text, number]) => (
              <div key={number} className="relative p-6 rounded-2xl bg-white border border-slate-200">
                <span className="text-xs font-mono font-bold text-[#1877F2]">{number}</span>
                <h3 className="mt-5 text-lg font-display font-bold text-slate-900">{title}</h3>
                <p className="mt-2 text-sm text-slate-600 leading-relaxed">{text}</p>
              </div>
            ))}
          </div>
        </section>

        {/* 6. Existing featured courses */}
        <section id="featured-courses" className="space-y-7">
          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
            <SectionHeading eyebrow="Featured courses" title="Build a stronger digital growth skillset" />
            <button onClick={() => navigate('/courses')} className="text-sm font-bold text-[#1877F2] hover:text-[#FF6B00] flex items-center gap-2 shrink-0">
              Explore More Courses <ArrowRight className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {displayedCourses.map((course) => {
              const thumbnail = course.thumbnail || course.thumbnailUrl || course.coverImage;
              const highlights = course.highlights || [];
              const isEnrolled = studentEnrollments.some(
                (enrollment) => (enrollment.courseId === course.id || enrollment.course?.slug === course.slug) && isEnrollmentActive(enrollment)
              );
              return (
                <article
                  key={course.id}
                  className="relative p-6 rounded-3xl bg-white border border-slate-200 hover:border-[#1877F2] transition-all group cursor-pointer flex flex-col justify-between shadow-sm hover:shadow-lg"
                >
                  <a
                    href={`/learn/${course.slug}`}
                    onClick={(event) => {
                      event.preventDefault();
                      navigate(`/learn/${course.slug}`);
                    }}
                    className="absolute inset-0 z-[1] rounded-3xl"
                    aria-label={`Explore ${course.title}`}
                  />
                  <div className="space-y-4">
                    <div className="aspect-[16/9] rounded-2xl overflow-hidden bg-slate-100 relative">
                      {thumbnail ? (
                        <img src={thumbnail} alt={course.title} referrerPolicy="no-referrer" className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center"><GraduationCap className="w-12 h-12 text-slate-400" /></div>
                      )}
                      <div className="absolute top-3 left-3 px-2.5 py-1 rounded-md bg-white/95 text-[10px] font-bold uppercase tracking-wider text-slate-700 border border-slate-200">
                        {course.level}
                      </div>
                      <div className="absolute top-3 right-3">
                        {isEnrolled ? (
                          <span className="px-2.5 py-1 rounded-md bg-emerald-100 text-emerald-800 text-[10px] font-bold uppercase">Enrolled</span>
                        ) : (
                          <button
                            type="button"
                            className={`relative z-10 p-2 rounded-lg backdrop-blur-md border transition-colors ${isCourseWishlisted(course.id) ? 'bg-rose-50 border-rose-200 text-rose-600' : 'bg-white/90 border-slate-200 text-slate-500'}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              toggleCourseWishlist(course.id);
                            }}
                            aria-label={isCourseWishlisted(course.id) ? 'Remove from wishlist' : 'Save to wishlist'}
                          >
                            <Heart className={`w-4 h-4 ${isCourseWishlisted(course.id) ? 'fill-current' : ''}`} />
                          </button>
                        )}
                      </div>
                    </div>
                    <h3 className="text-xl font-display font-bold text-slate-900 group-hover:text-[#1877F2] transition-colors leading-snug">{course.title}</h3>
                    <p className="text-sm text-slate-600 leading-relaxed">{course.shortOutcome || course.tagline || course.description}</p>
                    {highlights.length > 0 && (
                      <div className="space-y-2">
                        {highlights.slice(0, 3).map((highlight: any, index: number) => (
                          <div key={index} className="flex items-start gap-2 text-xs text-slate-700">
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                            <span>{typeof highlight === 'string' ? highlight : highlight?.title || highlight?.text || String(highlight)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="flex items-center gap-3 text-xs text-slate-500 border-t border-slate-100 pt-4">
                      <span className="flex items-center gap-1"><Clock className="w-3.5 h-3.5" /> {course.duration}</span>
                      <span>·</span>
                      <span className="flex items-center gap-1"><Users className="w-3.5 h-3.5" /> {course.enrolledCount || 0}+ enrolled</span>
                    </div>
                  </div>
                  <div className="mt-5 pt-4 border-t border-slate-100 flex items-end justify-between gap-3">
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">Tuition</div>
                      {(() => {
                        const pricing = evaluateCoursePricing(course);
                        return (
                          <div className="flex items-baseline gap-2">
                            <span className="text-lg font-bold text-slate-900 font-mono">{course.priceFormatted || formatCoursePriceDisplay(pricing.effectivePrice)}</span>
                            {pricing.hasActiveDiscount && <span className="text-xs text-slate-400 line-through font-mono">{formatCoursePriceDisplay(pricing.basePrice)}</span>}
                          </div>
                        );
                      })()}
                    </div>
                    <a
                      href={`/learn/${course.slug}`}
                      onClick={(event) => {
                        event.preventDefault();
                        navigate(`/learn/${course.slug}`);
                      }}
                      className="relative z-10 px-4 py-2.5 rounded-xl bg-slate-900 group-hover:bg-[#1877F2] text-white text-xs font-bold flex items-center gap-2"
                    >
                      View Curriculum <ArrowRight className="w-3.5 h-3.5" />
                    </a>
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        {/* 7. Existing featured resources */}
        <section id="featured-resources" className="space-y-7">
          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
            <SectionHeading
              eyebrow="Learning resources"
              title="Explore Digital Learning Resources"
              text="Discover practical resources, downloadable materials and learning tools designed to support your digital marketing journey."
            />
            <button onClick={() => navigate('/resources')} className="text-sm font-bold text-[#1877F2] hover:text-[#FF6B00] flex items-center gap-2 shrink-0">
              Explore More Resources <ArrowRight className="w-4 h-4" />
            </button>
          </div>
          {displayedResources.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {displayedResources.map((resource) => {
                const thumbnail = resource.thumbnailUrl || resource.coverImage;
                const title = resource.title || resource.name || 'Learning Resource';
                return (
                  <article
                    key={resource.id}
                    className="relative p-6 rounded-3xl bg-white border border-slate-200 hover:border-amber-400 transition-all group cursor-pointer flex flex-col justify-between shadow-sm hover:shadow-lg"
                  >
                    <a
                      href={`/resources/${resource.slug || resource.id}`}
                      onClick={(event) => {
                        event.preventDefault();
                        navigate(`/resources/${resource.slug || resource.id}`);
                      }}
                      className="absolute inset-0 z-[1] rounded-3xl"
                      aria-label={`Explore ${title}`}
                    />
                    <div className="space-y-4">
                      {thumbnail && (
                        <div className="aspect-[16/9] rounded-2xl overflow-hidden bg-slate-100">
                          <img src={thumbnail} alt={title} referrerPolicy="no-referrer" className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500" />
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-3">
                        <span className="px-2.5 py-1 rounded-md bg-amber-50 border border-amber-200 text-[10px] font-bold uppercase tracking-wider text-amber-800">
                          {resource.resourceType || resource.type || 'Resource'}
                        </span>
                        <span className="text-[11px] text-slate-500">{resource.downloadCount || 0}+ downloads</span>
                      </div>
                      <h3 className="text-xl font-display font-bold text-slate-900 group-hover:text-amber-700 transition-colors">{title}</h3>
                      <p className="text-sm text-slate-600 leading-relaxed line-clamp-3">{resource.description}</p>
                    </div>
                    <a
                      href={`/resources/${resource.slug || resource.id}`}
                      onClick={(event) => {
                        event.preventDefault();
                        navigate(`/resources/${resource.slug || resource.id}`);
                      }}
                      className="relative z-10 mt-5 w-full px-4 py-3 rounded-xl bg-slate-900 group-hover:bg-amber-500 group-hover:text-slate-950 text-white text-xs font-bold flex items-center justify-center gap-2"
                    >
                      Explore Resource <ArrowRight className="w-3.5 h-3.5" />
                    </a>
                  </article>
                );
              })}
            </div>
          ) : (
            <p className="p-6 rounded-2xl border border-slate-200 bg-slate-50 text-sm text-slate-600">No valid published resources are currently available to feature.</p>
          )}
        </section>

        {/* 8. Academy programs */}
        <section id="academy-programs" className="space-y-7 scroll-mt-28">
          <SectionHeading eyebrow="Academy programs" title="Choose a learning pathway" text="Explore focused formats or a complete flagship learning journey. No new fee structure is published here; course and resource fees remain in their existing listing and detail experiences." />
          <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-5">
            {programs.map((program) => (
              <article key={program.title} className="p-6 rounded-2xl bg-white border border-slate-200 flex flex-col justify-between gap-5 hover:border-[#1877F2] transition-colors">
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-wider text-[#1877F2]">
                    <Clock className="w-3.5 h-3.5" /> {program.duration}
                  </div>
                  <h3 className="text-xl font-display font-bold text-slate-900">{program.title}</h3>
                  <div className="text-xs font-bold text-slate-500">{program.modules}</div>
                  <p className="text-sm text-slate-600 leading-relaxed">{program.description}</p>
                </div>
                <button onClick={() => navigate(program.route)} className="text-sm font-bold text-slate-900 flex items-center gap-2 hover:text-[#1877F2]">
                  Explore Program <ArrowRight className="w-4 h-4" />
                </button>
              </article>
            ))}
          </div>
        </section>

        {/* 9. Specialized curricula */}
        <section className="space-y-7">
          <SectionHeading eyebrow="Specialized programs" title="Focused curriculum by discipline" />
          <div className="grid md:grid-cols-2 gap-5">
            {specializedCurricula.map((program) => (
              <details key={program.title} className="group rounded-2xl bg-white border border-slate-200 overflow-hidden open:border-[#1877F2]">
                <summary className="list-none cursor-pointer px-6 py-5 flex items-center justify-between gap-4">
                  <h3 className="font-display font-bold text-slate-900">{program.title}</h3>
                  <ChevronDown className="w-4 h-4 text-slate-400 group-open:rotate-180 transition-transform" />
                </summary>
                <ul className="px-6 pb-6 grid sm:grid-cols-2 gap-2">
                  {program.items.map((item) => (
                    <li key={item} className="flex items-start gap-2 text-sm text-slate-600">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                      {item}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </div>
        </section>

        {/* 10. Portfolio */}
        <section className="space-y-7">
          <SectionHeading eyebrow="Portfolio-first learning" title="Build a real-world body of work" text="These are intended learning outcomes and portfolio examples—not claimed completed student projects." />
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {[
              'Brand identity kit',
              'Social media creative variations',
              'Edited Reels and short-form videos',
              'SEO audit',
              'AI-assisted WordPress landing page',
              'Advertising campaign assets',
              'Looker Studio reporting dashboard',
              'Practical marketing and growth projects'
            ].map((item, index) => (
              <div key={item} className="p-5 rounded-2xl bg-slate-50 border border-slate-200">
                <div className="w-9 h-9 rounded-lg bg-white border border-slate-200 text-[#1877F2] flex items-center justify-center text-xs font-mono font-bold mb-4">{String(index + 1).padStart(2, '0')}</div>
                <h3 className="text-sm font-bold text-slate-800">{item}</h3>
                <p className="mt-2 text-xs text-slate-500">Example portfolio outcome</p>
              </div>
            ))}
          </div>
        </section>

        {/* 11. Tools */}
        <section className="space-y-7">
          <SectionHeading eyebrow="Tools and technologies" title="Learn within a modern marketing ecosystem" text="Tools vary by program. Tool coverage does not imply that paid subscriptions or premium access are included." />
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
            {[
              ['Canva', Palette],
              ['VN Editor', Wrench],
              ['Meta Ads', Target],
              ['Google Ads', Target],
              ['Google Analytics 4', BarChart3],
              ['Google Tag Manager', Layers3],
              ['WordPress', Wrench],
              ['AI tools', Brain],
              ['Search and analytics', LineChart],
              ['Marketing automation', Sparkles]
            ].map(([tool, Icon]) => (
              <div key={String(tool)} className="p-5 rounded-2xl bg-white border border-slate-200 text-center space-y-3">
                <Icon className="w-6 h-6 mx-auto text-[#1877F2]" />
                <div className="text-sm font-bold text-slate-800">{String(tool)}</div>
              </div>
            ))}
          </div>
        </section>

        {/* 12. Agency ecosystem */}
        <section className="p-8 sm:p-12 rounded-3xl bg-[#07111F] text-white space-y-8">
          <SectionHeading eyebrow="The agency ecosystem" title="Learn how strategy becomes measurable growth" tone="dark" />
          <p className="text-slate-300 max-w-3xl leading-relaxed">
            MK Digitalverse is the active digital marketing agency ecosystem supporting practical learning. The Academy helps learners understand how strategy, creative development, campaign execution, tracking, analytics, optimization and business growth connect as one operating system.
          </p>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {['Strategy', 'Creative development', 'Campaign execution', 'Tracking', 'Analytics', 'Optimization', 'Business growth', 'Agency-led implementation'].map((item) => (
              <div key={item} className="px-4 py-3 rounded-xl bg-white/[0.07] border border-white/10 text-sm font-bold text-slate-200">{item}</div>
            ))}
          </div>
        </section>

        {/* 13. Internship and careers */}
        <section className="grid lg:grid-cols-12 gap-6 items-stretch">
          <div className="lg:col-span-8 p-8 rounded-3xl bg-white border border-slate-200 space-y-5">
            <SectionHeading eyebrow="Internship and career pathways" title="Build capability before pursuing opportunity" />
            <div className="grid sm:grid-cols-2 gap-3">
              {[
                'Priority consideration for suitable internship opportunities',
                'Priority consideration for relevant hiring opportunities',
                'Practical portfolio development',
                'Freelancing readiness',
                'Career-oriented skill development'
              ].map((item) => (
                <div key={item} className="flex items-start gap-3 p-4 rounded-xl bg-slate-50 border border-slate-200">
                  <BriefcaseBusiness className="w-4 h-4 text-[#1877F2] shrink-0 mt-0.5" />
                  <span className="text-sm text-slate-700 font-semibold">{item}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="lg:col-span-4 p-8 rounded-3xl bg-amber-50 border border-amber-200 flex flex-col justify-center">
            <Award className="w-7 h-7 text-amber-700 mb-4" />
            <p className="text-sm font-bold text-amber-950 leading-relaxed">
              Internship and employment opportunities are subject to eligibility, availability and selection. Completion of a course does not guarantee an internship or job.
            </p>
          </div>
        </section>

        {/* 14. Support and certification */}
        <section className="space-y-7">
          <SectionHeading eyebrow="Learning support and certification" title="Structured guidance, resources and recognition" />
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {[
              'Live interactive online sessions',
              'Recorded session backups',
              'E-books and digital learning materials',
              'Learning support and mentorship',
              'Course completion certificate',
              'Internship certificate, where applicable and subject to actual internship completion',
              'Lifetime handhold support, subject to the defined program terms'
            ].map((item) => (
              <div key={item} className="p-5 rounded-2xl bg-white border border-slate-200 flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                <p className="text-sm font-semibold text-slate-700">{item}</p>
              </div>
            ))}
          </div>
          <p className="text-xs text-slate-500">Offline classes are a future plan and are not currently available.</p>
        </section>

        {/* 15. Student work / portfolio */}
        <section className="p-8 sm:p-12 rounded-3xl bg-slate-50 border border-slate-200 space-y-5">
          <SectionHeading eyebrow="Student work and testimonials" title="A transparent portfolio approach" />
          <p className="text-slate-600 max-w-3xl leading-relaxed">
            Genuine student testimonials and project evidence should appear only when approved and available. Until then, this Academy page uses clearly labelled portfolio examples instead of fabricated names, ratings or placement claims.
          </p>
          <button onClick={() => navigate('/frameworks')} className="px-5 py-3 rounded-xl bg-white border border-slate-300 text-slate-900 text-sm font-bold inline-flex items-center gap-2">
            Explore practical frameworks <ArrowRight className="w-4 h-4" />
          </button>
        </section>

        {/* 16. FAQ */}
        <section className="space-y-7">
          <SectionHeading eyebrow="Frequently asked questions" title="Before you choose a pathway" />
          <div className="grid md:grid-cols-2 gap-4">
            {faqItems.map(([question, answer]) => (
              <details key={question} className="group rounded-2xl bg-white border border-slate-200 overflow-hidden open:border-[#1877F2]">
                <summary className="list-none cursor-pointer px-5 py-5 flex items-center justify-between gap-4">
                  <span className="font-bold text-slate-900 text-sm">{question}</span>
                  <ChevronDown className="w-4 h-4 text-slate-400 shrink-0 group-open:rotate-180 transition-transform" />
                </summary>
                <p className="px-5 pb-5 text-sm text-slate-600 leading-relaxed">{answer}</p>
              </details>
            ))}
          </div>
        </section>

        {/* 17. Final CTA */}
        <section className="p-8 sm:p-12 rounded-3xl bg-gradient-to-r from-[#07111F] via-[#0B1E3B] to-[#07111F] border border-slate-800 text-center text-white space-y-6">
          <SectionHeading eyebrow="Start learning" title="Your Digital Growth Journey Starts Here." tone="dark" />
          <p className="text-slate-300 max-w-2xl mx-auto leading-relaxed">
            Build practical skills, work with modern digital tools and develop the confidence to create, market and analyze real-world digital growth.
          </p>
          <div className="flex flex-col sm:flex-row justify-center gap-3">
            <button onClick={() => navigate('/courses')} className="px-6 py-3.5 rounded-xl bg-[#FF6B00] hover:bg-[#e66000] text-white text-sm font-bold flex items-center justify-center gap-2">
              Explore Courses <ArrowRight className="w-4 h-4" />
            </button>
            <button onClick={() => navigate('/resources')} className="px-6 py-3.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/20 text-white text-sm font-bold flex items-center justify-center gap-2">
              Explore Resources <BookOpen className="w-4 h-4" />
            </button>
            <button onClick={() => navigate('/contact')} className="px-6 py-3.5 rounded-xl bg-white text-slate-900 hover:bg-slate-100 text-sm font-bold flex items-center justify-center gap-2">
              Contact / Get in Touch <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
