const path = require('path');

const BACKEND = path.join(__dirname, '..', '..');

/*************************************************
 * A module loaded again, as a server starting now
 * would load it, for what it does as it loads and
 * for what it keeps from then on, such as a
 * function taken out of another module.
 *
 * The copy is the caller's alone. The one every
 * other test shares is put back straight after.
 ************************************************/
function requireFresh(name) {
    const id = require.resolve(path.join(BACKEND, name));
    const shared = require.cache[id];
    delete require.cache[id];
    try {
        return require(id);
    } finally {
        if (shared) require.cache[id] = shared;
        else delete require.cache[id];
    }
}

module.exports = { requireFresh };
