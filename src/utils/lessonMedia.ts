import { CourseLesson, CourseModule, PlaybackAuthorization } from '../types';

export const SUPPORTED_LESSON_MEDIA_PROVIDERS = [
  'cloudflare_stream',
  'mux',
  'supabase_storage',
  'youtube_unlisted',
  'external'
] as const;

export type SupportedLessonMediaProvider = (typeof SUPPORTED_LESSON_MEDIA_PROVIDERS)[number];

export const LESSON_MEDIA_NOT_CONFIGURED_ERROR = 'Lesson media not found or not configured';

export const COURSE_SAVED_LESSON_MEDIA_FAILED_MESSAGE =
  'Course saved successfully, but lesson videos could not be saved. Please retry.';

const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

const YOUTUBE_HOSTNAMES = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
  'youtu.be'
]);

const YOUTUBE_HOST_PREFIX_REGEX = /^(?:www\.|m\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\//i;

function parsePossibleYouTubeUrl(input: string): URL | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (YOUTUBE_HOST_PREFIX_REGEX.test(trimmed)) {
    candidate = `https://${trimmed}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (!YOUTUBE_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Returns true if the input is a valid YouTube HTTP/HTTPS URL on an allowed YouTube hostname.
 */
export function isYouTubeUrl(input: string | null | undefined): boolean {
  if (!input || typeof input !== 'string') return false;
  return parsePossibleYouTubeUrl(input) !== null;
}

/**
 * Extracts and validates an 11-character YouTube video ID from:
 * - https://www.youtube.com/watch?v=VIDEO_ID (including m.youtube.com and extra query params)
 * - https://youtu.be/VIDEO_ID
 * - https://www.youtube.com/embed/VIDEO_ID (including youtube-nocookie.com)
 * - https://www.youtube.com/shorts/VIDEO_ID
 * - https://www.youtube.com/live/VIDEO_ID
 * - https://www.youtube.com/v/VIDEO_ID
 * - Bare 11-character video ID ([a-zA-Z0-9_-]{11})
 *
 * Returns null for invalid, malformed, or unsupported URLs.
 */
export function extractYouTubeVideoId(input: string | null | undefined): string | null {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (YOUTUBE_ID_REGEX.test(trimmed)) {
    return trimmed;
  }

  const parsed = parsePossibleYouTubeUrl(trimmed);
  if (!parsed) return null;

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);

  if (host === 'youtu.be') {
    if (segments.length === 1 && YOUTUBE_ID_REGEX.test(segments[0])) {
      return segments[0];
    }
    return null;
  }

  if (segments.length === 1 && segments[0] === 'watch') {
    const vParam = parsed.searchParams.get('v')?.trim() || '';
    return YOUTUBE_ID_REGEX.test(vParam) ? vParam : null;
  }

  if (segments.length >= 2) {
    const [prefix, candidateId] = segments;
    if (
      (prefix === 'embed' || prefix === 'shorts' || prefix === 'live' || prefix === 'v') &&
      YOUTUBE_ID_REGEX.test(candidateId)
    ) {
      return candidateId;
    }
  }

  return null;
}

/**
 * Builds a privacy-enhanced YouTube embed URL using a strictly validated 11-character video ID.
 * Returns null if the input cannot be resolved to a valid YouTube video ID.
 */
export function getYouTubeEmbedUrl(
  videoIdOrUrl: string | null | undefined,
  startSeconds?: number
): string | null {
  const videoId = extractYouTubeVideoId(videoIdOrUrl);
  if (!videoId) return null;

  const safeStart =
    typeof startSeconds === 'number' && Number.isFinite(startSeconds) && startSeconds > 5
      ? `&start=${Math.floor(startSeconds)}`
      : '';

  return `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0&modestbranding=1${safeStart}`;
}

/**
 * Normalizes lesson media provider values against the database CHECK constraint.
 * Converts legacy 'youtube' to 'youtube_unlisted'.
 * Returns null for unsupported values (e.g., 'vimeo', 'custom_hls').
 */
export function normalizeLessonMediaProvider(
  provider: string | null | undefined
): SupportedLessonMediaProvider | null {
  if (!provider || typeof provider !== 'string') return null;
  const cleaned = provider.trim().toLowerCase();
  if (cleaned === 'youtube' || cleaned === 'youtube_unlisted') {
    return 'youtube_unlisted';
  }
  if ((SUPPORTED_LESSON_MEDIA_PROVIDERS as readonly string[]).includes(cleaned)) {
    return cleaned as SupportedLessonMediaProvider;
  }
  return null;
}

/**
 * Canonical fallback lesson ID matching courseService.normalizeCourseCurriculum
 * and progressService.extractAllLessons (1-based `lsn-${modIdx + 1}-${lessonIdx + 1}`).
 */
export function getCanonicalLessonId(
  lesson: Partial<CourseLesson> | string | null | undefined,
  modIdx: number,
  lessonIdx: number
): string {
  if (typeof lesson === 'object' && lesson !== null && typeof lesson.id === 'string' && lesson.id.trim()) {
    return lesson.id.trim();
  }
  return `lsn-${modIdx + 1}-${lessonIdx + 1}`;
}

export interface RawLessonMediaMapEntry {
  mediaProvider: string;
  assetId: string;
}

export type PreparedLessonMediaAction =
  | {
      action: 'upsert';
      lessonId: string;
      provider: SupportedLessonMediaProvider;
      assetId: string;
      isPreview: boolean;
    }
  | {
      action: 'delete';
      lessonId: string;
    };

export type LessonMediaValidationResult =
  | { valid: true; actions: PreparedLessonMediaAction[] }
  | { valid: false; error: string; lessonId: string };

function buildLessonMetadataLookup(curriculum: CourseModule[]): Map<string, { title: string; isPreview: boolean }> {
  const lookup = new Map<string, { title: string; isPreview: boolean }>();
  curriculum.forEach((mod, modIdx) => {
    const lessons = Array.isArray(mod.lessons) ? mod.lessons : [];
    lessons.forEach((lesson, lessonIdx) => {
      const id = getCanonicalLessonId(lesson, modIdx, lessonIdx);
      const title =
        typeof lesson === 'string'
          ? lesson.trim() || `Lesson ${lessonIdx + 1}`
          : String(lesson.title || `Lesson ${lessonIdx + 1}`).trim();
      const isPreview = typeof lesson === 'object' && lesson !== null ? Boolean(lesson.isPreview) : false;
      lookup.set(id, { title, isPreview });
    });
  });
  return lookup;
}

/**
 * Validates and normalizes all lesson-media entries before saving to the database.
 * - Converts legacy 'youtube' -> 'youtube_unlisted'.
 * - Rejects unsupported providers (e.g., 'vimeo', 'custom_hls').
 * - Validates and normalizes YouTube URLs to their 11-character video ID.
 * - Marks blank entries for deletion.
 */
export function prepareLessonMediaActions(
  lessonMediaMap: Record<string, RawLessonMediaMapEntry>,
  curriculum: CourseModule[] = []
): LessonMediaValidationResult {
  const lessonMeta = buildLessonMetadataLookup(curriculum);
  const actions: PreparedLessonMediaAction[] = [];

  for (const [lessonId, mediaInfo] of Object.entries(lessonMediaMap)) {
    const meta = lessonMeta.get(lessonId);
    if (!meta) {
      actions.push({ action: 'delete', lessonId });
      continue;
    }

    const rawAssetId = typeof mediaInfo?.assetId === 'string' ? mediaInfo.assetId.trim() : '';
    if (!rawAssetId) {
      actions.push({ action: 'delete', lessonId });
      continue;
    }

    const label = `"${meta.title}"`;

    const normalizedProvider = normalizeLessonMediaProvider(mediaInfo.mediaProvider);
    if (!normalizedProvider) {
      return {
        valid: false,
        lessonId,
        error: `Unsupported media provider "${mediaInfo.mediaProvider || 'unknown'}" for ${label}. Select YouTube, Cloudflare Stream, Mux, Supabase Storage, or External.`
      };
    }

    let normalizedAssetId = rawAssetId;
    if (normalizedProvider === 'youtube_unlisted') {
      const videoId = extractYouTubeVideoId(rawAssetId);
      if (!videoId) {
        return {
          valid: false,
          lessonId,
          error: `Invalid YouTube URL or video ID for ${label}. Use a valid watch, youtu.be, embed, shorts, or live link, or an 11-character video ID.`
        };
      }
      normalizedAssetId = videoId;
    }

    actions.push({
      action: 'upsert',
      lessonId,
      provider: normalizedProvider,
      assetId: normalizedAssetId,
      isPreview: meta.isPreview
    });
  }

  return { valid: true, actions };
}

export interface PersistLessonMediaDependencies {
  courseId: string;
  actions: PreparedLessonMediaAction[];
  upsert: (media: {
    courseId: string;
    lessonId: string;
    provider: SupportedLessonMediaProvider;
    assetId: string;
    isPreview: boolean;
  }) => Promise<{ data: any; error: any }>;
  remove: (courseId: string, lessonId: string) => Promise<{ success: boolean; error: any }>;
}

/**
 * Persists prepared lesson-media actions while strictly inspecting returned error objects
 * and thrown exceptions so failures are never silently swallowed.
 */
export async function persistLessonMediaActions(
  deps: PersistLessonMediaDependencies
): Promise<{ success: boolean; error?: string; failedLessonIds: string[] }> {
  const errors: string[] = [];
  const failedLessonIds: string[] = [];

  for (const action of deps.actions) {
    try {
      if (action.action === 'upsert') {
        const res = await deps.upsert({
          courseId: deps.courseId,
          lessonId: action.lessonId,
          provider: action.provider,
          assetId: action.assetId,
          isPreview: action.isPreview
        });
        if (res?.error) {
          failedLessonIds.push(action.lessonId);
          errors.push(`${action.lessonId}: ${res.error?.message || String(res.error)}`);
        }
      } else {
        const res = await deps.remove(deps.courseId, action.lessonId);
        if (!res?.success || res?.error) {
          failedLessonIds.push(action.lessonId);
          errors.push(`${action.lessonId}: ${res?.error?.message || 'Failed to delete lesson media'}`);
        }
      }
    } catch (err: any) {
      failedLessonIds.push(action.lessonId);
      errors.push(`${action.lessonId}: ${err?.message || String(err)}`);
    }
  }

  if (errors.length > 0) {
    return {
      success: false,
      error: `Lesson media failed to save (${errors.join('; ')})`,
      failedLessonIds
    };
  }

  return { success: true, failedLessonIds: [] };
}

/**
 * SECURITY-CRITICAL PLAYBACK FALLBACK:
 * Grants direct playback ONLY when ALL of the following hold:
 * 1. The user has an active verified enrollment (`isEnrolled === true`).
 * 2. The backend RPC returned `authorized: false`.
 * 3. The RPC error is EXACTLY "Lesson media not found or not configured".
 * 4. The lesson's `videoUrl` is a valid YouTube URL resolving to an 11-character video ID.
 *
 * Strictly returns null for Supabase Storage, Mux, Cloudflare Stream, Vimeo, direct MP4s,
 * unenrolled visitors, or any other RPC error.
 */
export function resolveEnrolledYouTubePlaybackFallback(input: {
  isEnrolled: boolean;
  rpcResult: PlaybackAuthorization;
  lessonVideoUrl?: string | null;
}): PlaybackAuthorization | null {
  if (!input.isEnrolled) return null;
  if (input.rpcResult.authorized) return null;
  if (input.rpcResult.error !== LESSON_MEDIA_NOT_CONFIGURED_ERROR) return null;
  if (!input.lessonVideoUrl || !isYouTubeUrl(input.lessonVideoUrl)) return null;

  const videoId = extractYouTubeVideoId(input.lessonVideoUrl);
  if (!videoId) return null;

  return {
    authorized: true,
    provider: 'youtube_unlisted',
    assetId: videoId,
    playbackType: 'enrolled_student',
    isEnrolled: true
  };
}

/**
 * Returns true if an ALREADY-AUTHORIZED playback response should be rendered using
 * the normalized YouTube embed player. Supports:
 * - 'youtube' and 'youtube_unlisted'
 * - legacy 'external' ONLY when assetId is strictly a valid YouTube URL
 *
 * Always returns false when `auth.authorized` is not true or for arbitrary external URLs.
 */
export function isAuthorizedYouTubePlayback(auth: PlaybackAuthorization | null | undefined): boolean {
  if (!auth?.authorized || !auth.assetId) return false;
  if (auth.provider === 'youtube' || auth.provider === 'youtube_unlisted') {
    return true;
  }
  if (auth.provider === 'external') {
    return isYouTubeUrl(auth.assetId);
  }
  return false;
}

/**
 * Resolves a safe YouTube embed URL for an already-authorized playback response.
 * For legacy 'external' records, requires a strict YouTube URL (not a bare ID or arbitrary URL)
 * so non-YouTube external URLs are never treated as YouTube embeds or bypass authorization.
 */
export function resolveAuthorizedYouTubeEmbedUrl(
  auth: PlaybackAuthorization | null | undefined,
  startSeconds?: number
): string | null {
  if (!isAuthorizedYouTubePlayback(auth) || !auth?.assetId) return null;
  if (auth.provider === 'external' && !isYouTubeUrl(auth.assetId)) return null;
  return getYouTubeEmbedUrl(auth.assetId, startSeconds);
}
