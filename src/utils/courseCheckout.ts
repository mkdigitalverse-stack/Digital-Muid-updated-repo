import type { Course } from '../types';

export const selectCourseForSlug = (
  slug: string,
  fetchedCourse: Course | null,
  localCourse: Course | null
): Course | null => {
  if (fetchedCourse?.slug === slug) return fetchedCourse;
  if (localCourse?.slug === slug) return localCourse;
  return null;
};
