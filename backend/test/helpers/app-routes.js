const assert = require('assert');
const { EventEmitter } = require('events');
const { createAppHarness } = require('./app-harness');

// Capture the handlers registered by the complete app. These tests control external
// failures at the handler boundary; app-process.js tests cover real middleware/auth.
function createRouteHarness(options = {}) {
    const routes = new Map();
    const app = { disable() {}, use() {}, set() {} };
    for (const method of ['get', 'post', 'put', 'delete', 'patch', 'options']) {
        app[method] = (route, ...handlers) => routes.set(`${method} ${route}`, handlers);
    }
    const express = Object.assign(() => app, { json() {}, urlencoded() {}, static() {} });
    const harness = createAppHarness({ ...options, dependencies: { ...options.dependencies, express } });
    return {
        ...harness,
        // Calls the route's own handler, or with `step` the one at that place in front of it.
        async request(method, route, { body = {}, query = {}, user = null, step = -1, ...fields } = {}, response = {}) {
            const handlers = routes.get(`${method} ${route}`);
            assert(handlers, `Missing route: ${method} ${route}`);
            const req = Object.assign(new EventEmitter(), {
                body, query, user, params: {}, headers: {}, isAuthenticated: () => !!user, ...fields
            });
            const res = Object.assign(new EventEmitter(), {
                statusCode: 200, headers: {},
                status(code) { this.statusCode = code; return this; },
                type(value) { this.headers['Content-Type'] = value; return this; },
                set(name, value) { this.headers[name] = value; return this; },
                setHeader(name, value) { this.headers[name] = value; },
                send(data) { this.body = data; return this; },
                sendStatus(code) { this.statusCode = code; return this; },
                redirect(url) { this.statusCode = 302; this.location = url; },
                ...response
            });
            const passed_on = { count: 0 };
            await handlers.at(step)(req, res, () => { passed_on.count++; });
            return { req, res, passed_on: passed_on.count };
        }
    };
}

module.exports = { createRouteHarness };
