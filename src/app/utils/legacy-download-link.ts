// Browser extensions built before 1.3.3 open a download as #/home;url=<link>;audioOnly=<bool>,
// from when the app used hash routes. Paths now route the app, so that hash is ignored and the
// home page opens without the link. This gives the same page in the current form,
// ?url=<link>&audioOnly=<bool>, or null for any other address.
export function legacyDownloadLink(href: string): string | null {
  const page = new URL(href);
  const legacy = /^#\/home;(.+)$/.exec(page.hash);
  if (!legacy) return null;
  const params = new URLSearchParams();
  try {
    for (const param of legacy[1].split(';')) {
      const at = param.indexOf('=');
      if (at > 0) params.set(decodeURIComponent(param.slice(0, at)), decodeURIComponent(param.slice(at + 1)));
    }
  } catch {
    return null;
  }
  if (!params.get('url')) return null;
  page.hash = '';
  page.search = params.toString();
  return page.href;
}
