import { CONTACT_EMAIL } from '@graph-execution-cloud/shared';

export { CONTACT_EMAIL };

/** `mailto:` link that asks for more hours. */
export function moreHoursMailto(email: string = CONTACT_EMAIL): string {
  return `mailto:${email}?subject=More%20gx%20Cloud%20hours`;
}
