import type { Config } from '../../config.js';

const base = (config: Pick<Config, 'PUBLIC_API_URL'>) =>
  config.PUBLIC_API_URL.replace(/\/+$/, '');

/**
 * The public URL of a run's demo GIF: served without login at
 * `GET /api/v1/media/demo/<token>.gif`, so GitHub can show it inline in the PR description.
 * (`/media/demo/<token>.gif` stays as an alias.)
 */
export function demoGifUrl(
  config: Pick<Config, 'PUBLIC_API_URL'>,
  token: string,
): string {
  return `${base(config)}/api/v1/media/demo/${encodeURIComponent(token)}.gif`;
}

/** The public GIF of the n-th (1-based) demo video. */
export function prDemoVideoGifUrl(
  config: Pick<Config, 'PUBLIC_API_URL'>,
  token: string,
  n: number,
): string {
  return `${base(config)}/api/v1/media/demo/${encodeURIComponent(token)}/${n}.gif`;
}

/** The public mp4 (a redirect to a signed URL) of the n-th (1-based) demo video. */
export function prDemoVideoMp4Url(
  config: Pick<Config, 'PUBLIC_API_URL'>,
  token: string,
  n: number,
): string {
  return `${base(config)}/api/v1/media/demo/${encodeURIComponent(token)}/${n}.mp4`;
}

/**
 * Whether GitHub can fetch a URL on this host: not on a loopback, private or link-local address
 * or a name only this machine or network knows. With a fake GitHub everything counts as reachable.
 */
export function isPublicHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  )
    return false;
  if (!host.includes('.') && !host.includes(':')) return false;
  if (
    host === '::1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80')
  )
    return false;
  const v4 = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The GIF URL to embed in a PR, or null when GitHub couldn't fetch it (a dev server on
 * localhost): the PR then links to the run page's Demo card instead of showing a broken image.
 */
export function prDemoGifUrl(
  config: Pick<Config, 'PUBLIC_API_URL' | 'GITHUB_MODE'>,
  token: string,
): string | null {
  if (config.GITHUB_MODE === 'real' && !isPublicHost(config.PUBLIC_API_URL))
    return null;
  return demoGifUrl(config, token);
}

/**
 * The per-video media of a demo for a PR: each video's title, its GIF URL (null when it has no GIF
 * or GitHub couldn't fetch it) and its public mp4 URL. Empty without a token or videos.
 */
export function prDemoVideos(
  config: Pick<Config, 'PUBLIC_API_URL' | 'GITHUB_MODE'>,
  token: string | null | undefined,
  videos: { title: string; gifKey: string | null }[],
): { title: string; gifUrl: string | null; mp4Url: string }[] {
  if (!token) return [];
  const gifsOk =
    config.GITHUB_MODE !== 'real' || isPublicHost(config.PUBLIC_API_URL);
  return videos.map((v, i) => ({
    title: v.title,
    gifUrl: gifsOk && v.gifKey ? prDemoVideoGifUrl(config, token, i + 1) : null,
    mp4Url: prDemoVideoMp4Url(config, token, i + 1),
  }));
}
