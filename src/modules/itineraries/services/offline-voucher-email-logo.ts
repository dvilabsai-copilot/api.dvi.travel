// DVI SCRUM-466 inline hotel voucher logo
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const cid = 'dvi-hotel-voucher-logo@dvi.co.in';
const roots = () => [...new Set([process.cwd(), resolve(__dirname, '../../../..'), resolve(__dirname, '../../../../..')])];
function imageType(content: Buffer): string | undefined {
  if (content.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (content[0] === 255 && content[1] === 216 && content[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(content.subarray(0,6).toString('ascii'))) return 'image/gif';
  return undefined;
}
function readLogo(relative: string) {
  for (const root of roots()) {
    try {
      const file = resolve(root, relative);
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      const content = readFileSync(file);
      const contentType = imageType(content);
      if (contentType) return { content, contentType };
    } catch { /* Try the next deployment root. */ }
  }
  return undefined;
}
export function embedOfflineVoucherEmailLogo(html: string, logoUrl?: string) {
  const fallback = 'public/voucher-assets/dvi-email-logo.png';
  let logo: ReturnType<typeof readLogo>;
  if (logoUrl) {
    try {
      const pathname = decodeURIComponent(new URL(logoUrl).pathname);
      if (/^\/uploads\/logo\/[\w-][\w. -]*\.(png|jpe?g|gif)$/i.test(pathname)) {
        logo = readLogo('public' + pathname);
      }
    } catch { /* No network request; use packaged DVI logo. */ }
  }
  logo = logo ?? readLogo(fallback);
  if (!logo) return undefined;
  const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' }[char] || char));
  const img = '<img src="cid:' + cid + '" alt="DVi Holidays logo" width="64" style="display:block;width:64px;max-width:100%;height:auto;border:0">';
  // Replace only the renderer's existing company-logo image, not any artwork.
  let replaced = false;
  let updated = html.replace(/<img\b[^>]*>/gi, tag => {
    if (replaced || !logoUrl) return tag;
    const src = /\bsrc="([^"]*)"/i.exec(tag)?.[1];
    if (src !== escape(logoUrl)) return tag;
    replaced = true;
    return tag.replace(/\bsrc="[^"]*"/i, 'src="cid:' + cid + '"');
  });
  if (!replaced) {
    // The legacy template uses a text fallback when the public origin is absent.
    const fallbackHeading = /<p style="margin:0;color:#5f129e;font-weight:bold">[^<]*<\/p>/;
    if (!fallbackHeading.test(updated)) return undefined;
    updated = updated.replace(fallbackHeading, img);
  }
  return { html: updated, attachment: { filename: 'dvi-holidays-logo.' + (logo.contentType === 'image/jpeg' ? 'jpg' : logo.contentType === 'image/gif' ? 'gif' : 'png'), content: logo.content, contentType: logo.contentType, cid, contentDisposition: 'inline' as const } };
}
