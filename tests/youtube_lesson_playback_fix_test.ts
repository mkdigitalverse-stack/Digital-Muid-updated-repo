import assert from 'node:assert/strict';
import {
  COURSE_SAVED_LESSON_MEDIA_FAILED_MESSAGE,
  LESSON_MEDIA_NOT_CONFIGURED_ERROR,
  extractYouTubeVideoId,
  getCanonicalLessonId,
  getYouTubeEmbedUrl,
  isAuthorizedYouTubePlayback,
  isYouTubeUrl,
  normalizeLessonMediaProvider,
  persistLessonMediaActions,
  prepareLessonMediaActions,
  resolveAuthorizedYouTubeEmbedUrl,
  resolveEnrolledYouTubePlaybackFallback
} from '../src/utils/lessonMedia';
import type { CourseModule, PlaybackAuthorization } from '../src/types';

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`FAIL: ${name}`);
    console.error(`  ${err?.stack || err?.message || String(err)}`);
  }
}

async function main() {
  const sampleCurriculum: CourseModule[] = [
    {
      id: 'mod-1',
      module: 'Module 1',
      title: 'Module 1',
      lessons: [
        { title: 'Intro YouTube Lesson', duration: '10:00', isPreview: false },
        { id: 'custom-lsn-2', title: 'Preview Lesson', duration: '05:00', isPreview: true }
      ]
    }
  ];

  // 1. YouTube watch URL
  await runTest('1. YouTube watch URL extraction (desktop, mobile, extra query params, bare ID)', () => {
    assert.equal(isYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
    assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeVideoId('https://m.youtube.com/watch?v=AbC123_-xyz&t=45s&list=PL123'), 'AbC123_-xyz');
    assert.equal(extractYouTubeVideoId('youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  });

  // 2. youtu.be URL
  await runTest('2. youtu.be URL extraction', () => {
    assert.equal(isYouTubeUrl('https://youtu.be/dQw4w9WgXcQ?si=tracking123'), true);
    assert.equal(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?si=tracking123'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeVideoId('https://youtu.be/9bZkp7q19f0'), '9bZkp7q19f0');
    assert.equal(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ/extra/path'), null);
  });

  // 3. embed URL
  await runTest('3. embed URL extraction (youtube.com and youtube-nocookie.com)', () => {
    assert.equal(extractYouTubeVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeVideoId('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0'), 'dQw4w9WgXcQ');
  });

  // 4. shorts and live URLs
  await runTest('4. shorts and live URL extraction', () => {
    assert.equal(extractYouTubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ?feature=share'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeVideoId('https://www.youtube.com/live/AbCdEfGhI_9?si=abc'), 'AbCdEfGhI_9');
  });

  // 5. Invalid URL rejection (and unsupported providers)
  await runTest('5. invalid YouTube URLs and unsupported providers rejected', () => {
    const invalidInputs = [
      '',
      'abc',
      'https://www.youtube.com/playlist?list=PL1234567890',
      'https://www.youtube.com/@digitalmuid',
      'https://evil.com/watch?v=dQw4w9WgXcQ',
      'https://vimeo.com/123456789',
      'javascript:alert(1)',
      'https://youtu.be/short',
      'https://www.youtube.com/watch?v=way_too_long_video_id'
    ];

    for (const bad of invalidInputs) {
      assert.equal(extractYouTubeVideoId(bad), null, `Expected null for ${bad}`);
    }

    assert.equal(normalizeLessonMediaProvider('youtube'), 'youtube_unlisted');
    assert.equal(normalizeLessonMediaProvider('youtube_unlisted'), 'youtube_unlisted');
    assert.equal(normalizeLessonMediaProvider('vimeo'), null);
    assert.equal(normalizeLessonMediaProvider('custom_hls'), null);

    const invalidUrlResult = prepareLessonMediaActions(
      { 'lsn-1-1': { mediaProvider: 'youtube_unlisted', assetId: 'https://www.youtube.com/playlist?list=PL123' } },
      sampleCurriculum
    );
    assert.equal(invalidUrlResult.valid, false);
    if (!invalidUrlResult.valid) {
      assert.equal(invalidUrlResult.lessonId, 'lsn-1-1');
      assert.match(invalidUrlResult.error, /Invalid YouTube URL/i);
    }

    const vimeoResult = prepareLessonMediaActions(
      { 'lsn-1-1': { mediaProvider: 'vimeo', assetId: '123456789' } },
      sampleCurriculum
    );
    assert.equal(vimeoResult.valid, false);
    if (!vimeoResult.valid) {
      assert.match(vimeoResult.error, /Unsupported media provider/i);
    }

    const hlsResult = prepareLessonMediaActions(
      { 'lsn-1-1': { mediaProvider: 'custom_hls', assetId: 'https://cdn.example.com/master.m3u8' } },
      sampleCurriculum
    );
    assert.equal(hlsResult.valid, false);
  });

  // 6. Enrolled student YouTube playback fallback
  await runTest('6. enrolled student YouTube playback allowed only on exact missing-media RPC error', () => {
    const rpcMissing: PlaybackAuthorization = {
      authorized: false,
      error: LESSON_MEDIA_NOT_CONFIGURED_ERROR
    };

    const resolved = resolveEnrolledYouTubePlaybackFallback({
      isEnrolled: true,
      rpcResult: rpcMissing,
      lessonVideoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    });

    assert.deepEqual(resolved, {
      authorized: true,
      provider: 'youtube_unlisted',
      assetId: 'dQw4w9WgXcQ',
      playbackType: 'enrolled_student',
      isEnrolled: true
    });
  });

  // 7. Unenrolled student access denial (and other RPC errors)
  await runTest('7. unenrolled student denied and non-matching RPC errors denied', () => {
    const rpcMissing: PlaybackAuthorization = {
      authorized: false,
      error: LESSON_MEDIA_NOT_CONFIGURED_ERROR
    };
    assert.equal(
      resolveEnrolledYouTubePlaybackFallback({
        isEnrolled: false,
        rpcResult: rpcMissing,
        lessonVideoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
      }),
      null
    );

    assert.equal(
      resolveEnrolledYouTubePlaybackFallback({
        isEnrolled: true,
        rpcResult: {
          authorized: false,
          error: 'Active enrollment required to access this lesson'
        },
        lessonVideoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
      }),
      null
    );

    assert.equal(
      resolveEnrolledYouTubePlaybackFallback({
        isEnrolled: true,
        rpcResult: {
          authorized: false,
          error: `${LESSON_MEDIA_NOT_CONFIGURED_ERROR}.` // non-exact string must fail closed
        },
        lessonVideoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
      }),
      null
    );
  });

  // 8. Private Supabase video playback unchanged
  await runTest('8. private Supabase, Mux, Cloudflare Stream, and direct MP4 media never use fallback', () => {
    const rpcAuthorizedPrivate: PlaybackAuthorization = {
      authorized: true,
      provider: 'supabase_storage',
      assetId: 'course-videos/a.mp4',
      playbackType: 'enrolled_student',
      isEnrolled: true
    };
    assert.equal(
      resolveEnrolledYouTubePlaybackFallback({
        isEnrolled: true,
        rpcResult: rpcAuthorizedPrivate,
        lessonVideoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
      }),
      null
    );

    const rpcMissing: PlaybackAuthorization = {
      authorized: false,
      error: LESSON_MEDIA_NOT_CONFIGURED_ERROR
    };
    const privateUrls = [
      'https://project.supabase.co/storage/v1/object/authenticated/course-videos/lesson-1.mp4',
      'https://stream.mux.com/abc123.m3u8',
      'https://customer-xyz.cloudflarestream.com/abc/manifest/video.m3u8',
      'https://cdn.example.com/private-lesson.mp4',
      'https://vimeo.com/123456789'
    ];
    for (const url of privateUrls) {
      assert.equal(
        resolveEnrolledYouTubePlaybackFallback({
          isEnrolled: true,
          rpcResult: rpcMissing,
          lessonVideoUrl: url
        }),
        null,
        `Expected fallback denied for private/non-YouTube URL: ${url}`
      );
    }
  });

  // 9. Existing full YouTube URLs normalized during playback
  await runTest('9. existing full YouTube URLs normalized to youtube-nocookie embed URL', () => {
    assert.equal(
      getYouTubeEmbedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 12.9),
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&modestbranding=1&start=12'
    );
    assert.equal(
      getYouTubeEmbedUrl('https://youtu.be/dQw4w9WgXcQ', 3),
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&modestbranding=1'
    );
    assert.equal(getYouTubeEmbedUrl('https://evil.com/watch?v=dQw4w9WgXcQ'), null);
  });

  // 10. New course lesson-media persistence (with legacy provider normalization + canonical ID)
  await runTest('10. new course lesson-media persistence uses newly created course ID and canonical lsn-1-1 ID', async () => {
    const canonicalFirst = getCanonicalLessonId(sampleCurriculum[0].lessons[0], 0, 0);
    const canonicalSecond = getCanonicalLessonId(sampleCurriculum[0].lessons[1], 0, 1);
    assert.equal(canonicalFirst, 'lsn-1-1');
    assert.equal(canonicalSecond, 'custom-lsn-2');

    const prepared = prepareLessonMediaActions(
      {
        [canonicalFirst]: {
          mediaProvider: 'youtube',
          assetId: 'https://youtu.be/dQw4w9WgXcQ?si=newcourse'
        },
        [canonicalSecond]: {
          mediaProvider: 'youtube_unlisted',
          assetId: '   '
        }
      },
      sampleCurriculum
    );
    assert.equal(prepared.valid, true);
    if (!prepared.valid) return;

    assert.deepEqual(prepared.actions, [
      {
        action: 'upsert',
        lessonId: 'lsn-1-1',
        provider: 'youtube_unlisted',
        assetId: 'dQw4w9WgXcQ',
        isPreview: false
      },
      {
        action: 'delete',
        lessonId: 'custom-lsn-2'
      }
    ]);

    const upserted: any[] = [];
    const deleted: Array<{ courseId: string; lessonId: string }> = [];

    // Simulate onSave returning newly created course ID
    const createdCourseId = 'course-new-42';
    const persistRes = await persistLessonMediaActions({
      courseId: createdCourseId,
      actions: prepared.actions,
      upsert: async (media) => {
        upserted.push(media);
        return { data: media, error: null };
      },
      remove: async (courseId, lessonId) => {
        deleted.push({ courseId, lessonId });
        return { success: true, error: null };
      }
    });

    assert.deepEqual(persistRes, { success: true, failedLessonIds: [] });
    assert.equal(upserted.length, 1);
    assert.deepEqual(upserted[0], {
      courseId: 'course-new-42',
      lessonId: 'lsn-1-1',
      provider: 'youtube_unlisted',
      assetId: 'dQw4w9WgXcQ',
      isPreview: false
    });
    assert.deepEqual(deleted, [{ courseId: 'course-new-42', lessonId: 'custom-lsn-2' }]);
  });

  // 11. CRM save-error handling
  await runTest('11. CRM save-error handling surfaces upsert error, delete error, and thrown exception', async () => {
    const upsertErrRes = await persistLessonMediaActions({
      courseId: 'c-1',
      actions: [
        { action: 'upsert', lessonId: 'lsn-1-1', provider: 'youtube_unlisted', assetId: 'dQw4w9WgXcQ', isPreview: false }
      ],
      upsert: async () => ({ data: null, error: { message: 'DB constraint violation' } }),
      remove: async () => ({ success: true, error: null })
    });
    assert.equal(upsertErrRes.success, false);
    assert.deepEqual(upsertErrRes.failedLessonIds, ['lsn-1-1']);
    assert.match(upsertErrRes.error || '', /DB constraint violation/);

    const deleteErrRes = await persistLessonMediaActions({
      courseId: 'c-1',
      actions: [{ action: 'delete', lessonId: 'lsn-1-2' }],
      upsert: async () => ({ data: null, error: null }),
      remove: async () => ({ success: false, error: { message: 'RLS denied delete' } })
    });
    assert.equal(deleteErrRes.success, false);
    assert.deepEqual(deleteErrRes.failedLessonIds, ['lsn-1-2']);
    assert.match(deleteErrRes.error || '', /RLS denied delete/);

    const thrownErrRes = await persistLessonMediaActions({
      courseId: 'c-1',
      actions: [
        { action: 'upsert', lessonId: 'lsn-1-3', provider: 'youtube_unlisted', assetId: 'dQw4w9WgXcQ', isPreview: false }
      ],
      upsert: async () => {
        throw new Error('Network failure');
      },
      remove: async () => ({ success: true, error: null })
    });
    assert.equal(thrownErrRes.success, false);
    assert.deepEqual(thrownErrRes.failedLessonIds, ['lsn-1-3']);
    assert.match(thrownErrRes.error || '', /Network failure/);
  });

  // 12. Partial-save message clearly distinguishes course save from lesson-media failure
  await runTest('12. partial-save message explicitly distinguishes saved course from failed lesson videos', () => {
    assert.equal(
      COURSE_SAVED_LESSON_MEDIA_FAILED_MESSAGE,
      'Course saved successfully, but lesson videos could not be saved. Please retry.'
    );
  });

  // 13. Legacy provider='external' with valid YouTube URL renders via YouTube embed player when authorized
  await runTest('13. authorized external provider with valid YouTube URL normalizes to youtube-nocookie embed', () => {
    const urls = [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=15s',
      'https://youtu.be/dQw4w9WgXcQ?si=legacy',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/live/dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ'
    ];
    for (const url of urls) {
      const auth: PlaybackAuthorization = {
        authorized: true,
        provider: 'external',
        assetId: url,
        playbackType: 'enrolled_student',
        isEnrolled: true
      };
      assert.equal(isAuthorizedYouTubePlayback(auth), true, `Expected YouTube playback for ${url}`);
      assert.equal(
        resolveAuthorizedYouTubeEmbedUrl(auth, 20),
        'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&modestbranding=1&start=20'
      );
    }
  });

  // 14. Arbitrary external URLs and unauthorized responses cannot bypass authorization
  await runTest('14. arbitrary external URLs, bare strings, and unauthorized external YouTube URLs are rejected', () => {
    const unauthorizedYt: PlaybackAuthorization = {
      authorized: false,
      provider: 'external',
      assetId: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      error: 'Active enrollment required to access this lesson'
    };
    assert.equal(isAuthorizedYouTubePlayback(unauthorizedYt), false);
    assert.equal(resolveAuthorizedYouTubeEmbedUrl(unauthorizedYt), null);

    const nonYouTubeExternalUrls = [
      'https://cdn.example.com/private-video.mp4',
      'https://evil.com/watch?v=dQw4w9WgXcQ',
      'https://vimeo.com/123456789',
      'dQw4w9WgXcQ', // bare string with provider='external' must NOT be treated as YouTube URL
      'javascript:alert(1)'
    ];
    for (const assetId of nonYouTubeExternalUrls) {
      const auth: PlaybackAuthorization = {
        authorized: true,
        provider: 'external',
        assetId,
        playbackType: 'enrolled_student',
        isEnrolled: true
      };
      assert.equal(isAuthorizedYouTubePlayback(auth), false, `Expected false for external asset: ${assetId}`);
      assert.equal(resolveAuthorizedYouTubeEmbedUrl(auth), null, `Expected null embed for external asset: ${assetId}`);
    }
  });

  await runTest('15. removed lessons are deleted and cannot retain or receive media', () => {
    const result = prepareLessonMediaActions(
      {
        'lsn-1-1': { mediaProvider: 'youtube_unlisted', assetId: 'dQw4w9WgXcQ' },
        'removed-lesson': { mediaProvider: 'unsupported-provider', assetId: 'https://youtu.be/AbC123_-xyz' }
      },
      sampleCurriculum
    );

    assert.deepEqual(result, {
      valid: true,
      actions: [
        {
          action: 'upsert',
          lessonId: 'lsn-1-1',
          provider: 'youtube_unlisted',
          assetId: 'dQw4w9WgXcQ',
          isPreview: false
        },
        { action: 'delete', lessonId: 'removed-lesson' }
      ]
    });
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main();
