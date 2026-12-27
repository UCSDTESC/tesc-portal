/** Older events saved a generic placeholder image when no poster was uploaded. */
export function hasEventPoster(src?: string | null): src is string {
  const value = src?.trim();
  return Boolean(value && !/^https?:\/\/placehold\.co\/600x(?:400|600)\/?$/i.test(value));
}
