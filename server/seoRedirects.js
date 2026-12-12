import path from "path";

const REDIRECT_MAP = {
  "/meta-ads-campaign-planner-bundle": "/resources/bundle/meta-ads-campaign-planner-bundle",
  "/meta-ads-campaign-planner-bundle/": "/resources/bundle/meta-ads-campaign-planner-bundle",
  "/meta_ad_campaign_bundle": "/resources/bundle/meta-ads-campaign-planner-bundle",
  "/meta_ad_campaign_bundle/": "/resources/bundle/meta-ads-campaign-planner-bundle",
  "/services-3": "/services",
  "/services-3/": "/services",
  "/services-3/social-media-marketing": "/services/modern-marketing",
  "/services-3/social-media-marketing/": "/services/modern-marketing",
  "/smm-packages-in-lucknow": "/services/modern-marketing",
  "/smm-packages-in-lucknow/": "/services/modern-marketing",
  "/courses/complete-meta-ads-mastery-course-why-its-essential-to-start-early-in-your-career": "/learn/meta-ads-mastery",
  "/courses/complete-meta-ads-mastery-course-why-its-essential-to-start-early-in-your-career/": "/learn/meta-ads-mastery",
  "/terms-conditions": "/terms",
  "/terms-conditions/": "/terms",
  "/terms-of-service": "/terms",
  "/terms-of-service/": "/terms",
  "/privacy-policy": "/privacy",
  "/privacy-policy/": "/privacy",
  "/consultation": "/business-growth-consultation",
  "/consultation/": "/business-growth-consultation",
  "/courses": "/learn",
  "/courses/": "/learn",
  "/web-services": "/web",
  "/web-services/": "/web",
  "/web-development": "/web",
  "/web-development/": "/web",
  "/web-design": "/web",
  "/web-design/": "/web",
  "/sitemap_index.xml": "/sitemap.xml",
  "/sitemap_index.xml/": "/sitemap.xml",
  "/page-sitemap.xml": "/sitemap.xml",
  "/post-sitemap.xml": "/sitemap.xml",
  "/category-sitemap.xml": "/sitemap.xml",
};

export function seoRedirectMiddleware(req, res, next) {
  const reqPath = req.path || "/";

  // Check 410 retired routes
  if (reqPath === "/price" || reqPath === "/price/") {
    return res.status(410).sendFile(path.resolve(process.cwd(), "410.html"));
  }

  // Check 301 alias mappings
  if (REDIRECT_MAP[reqPath]) {
    return res.redirect(301, REDIRECT_MAP[reqPath]);
  }

  // Trailing slash normalization for SPA routes
  // Exclude /api, asset/download directories, and paths with file extensions (e.g. .pdf/)
  if (reqPath.length > 1 && reqPath.endsWith("/")) {
    const isDownloadOrProtected = /^\/(?:downloads|protected_downloads|server)\//i.test(reqPath) || /\.[a-z0-9]+\/$/i.test(reqPath);
    if (!isDownloadOrProtected && !reqPath.startsWith("/api/")) {
      const trimmed = reqPath.replace(/\/+$/, "");
      const queryString = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      return res.redirect(301, trimmed + queryString);
    }
  }

  next();
}
