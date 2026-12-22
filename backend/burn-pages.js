/*************************************************
 * The pages a burn link shows. See burn-links.js.
 *
 * They are open to anybody with a link, on a server
 * whose app may not be, so they are kept as small as
 * they can be: no script, nothing loaded but the
 * media, and a policy that has the browser hold them
 * to it. The player is the browser's own.
 ************************************************/
const crypto = require('node:crypto');

const STYLE = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 16px; padding: 16px; background: #111; color: #eee; font: 16px/1.5 system-ui, sans-serif; text-align: center; }
h1 { margin: 0; font-size: 18px; font-weight: 500; overflow-wrap: anywhere; }
p { margin: 0; max-width: 40ch; color: #aaa; }
video { display: block; max-width: 100%; width: 1280px; max-height: 80vh; max-height: 80dvh; background: #000; }
audio { width: 100%; max-width: 640px; }
nav { display: flex; align-items: center; gap: 16px; color: #aaa; }
a { color: inherit; }
button { padding: 12px 32px; border: 0; border-radius: 24px; background: #eee; color: #111; font: inherit; font-weight: 600; cursor: pointer; }
`;

exports.CONTENT_SECURITY_POLICY = [
    "default-src 'none'",
    "media-src 'self'",
    // The empty icon below, which keeps the browser from asking the app for /favicon.ico.
    'img-src data:',
    `style-src 'sha256-${crypto.createHash('sha256').update(STYLE).digest('base64')}'`,
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'"
].join('; ');

const HTML_ENTITIES = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};

function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => HTML_ENTITIES[char]);
}

// `body` is markup, put together below with everything that is not ours escaped.
function renderPage(title, body) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHTML(title)}</title>
<link rel="icon" href="data:,">
<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>
`;
}

exports.renderMessagePage = (title, text) => renderPage(title, `<h1>${escapeHTML(title)}</h1>\n<p>${escapeHTML(text)}</p>`);

exports.renderAskPage = () => renderPage('Shared with you', `<h1>Shared with you</h1>
<p>This link works once. After you press Play, nobody can open it again.</p>
<form method="post"><button type="submit">Play</button></form>`);

/*************************************************
 * One file at a time. `items` are the files with
 * their positions, and `index` the one to show.
 *
 * Which part to play goes on the end of the media's
 * address (#t=90,120), which browsers read as where
 * to start and stop.
 ************************************************/
exports.renderPlayerPage = ({slug, items, index, start = null, end = null}) => {
    const {file, position} = items[index];
    const address = item => `${encodeURIComponent(slug)}${item.position > 0 ? `?item=${item.position}` : ''}`;
    const part = start || end ? `#t=${Number(start) || 0}${end ? `,${Number(end)}` : ''}` : '';
    const src = escapeHTML(`media/${address({position})}${part}`);

    const lines = [file.isAudio
        ? `<audio controls autoplay controlslist="nodownload noplaybackrate noremoteplayback" disableremoteplayback src="${src}"></audio>`
        : `<video controls autoplay playsinline controlslist="nodownload noplaybackrate noremoteplayback" disablepictureinpicture disableremoteplayback src="${src}"></video>`,
    `<h1>${escapeHTML(file.title)}</h1>`];
    if (items.length > 1) {
        const link = (item, label) => item ? `<a href="${escapeHTML(address(item))}">${label}</a>` : '';
        lines.push(`<nav>${link(items[index - 1], 'Previous')}<span>${index + 1} of ${items.length}</span>${link(items[index + 1], 'Next')}</nav>`);
    }
    return renderPage(file.title || 'Shared with you', lines.join('\n'));
}
