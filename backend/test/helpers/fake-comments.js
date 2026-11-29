// Loaded only in a disposable server process, in place of yt-dlp reading comments, so that
// the routes can be tried with no network or binary. Everything else is left alone.
const youtubedl_api = require('../../youtube-dl');

const run = youtubedl_api.runYoutubeDL;
youtubedl_api.runYoutubeDL = async (url, args, ...rest) => {
    if (!args.includes('--write-comments')) return run(url, args, ...rest);
    const comments = [{id: 'first', parent: 'root', text: `About ${url}`, author: '@someone', like_count: 2},
        {id: 'first.reply', parent: 'first', text: 'Agreed', author: '@another'}];
    return {child_process: null, callback: Promise.resolve({parsed_output: [{id: 'video', comments}], err: ''})};
};
