const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// A merge once removed the global parser and every JSON POST without its own
// parser, admin login included, received an empty body.
test('app.js mounts a JSON body parser before the API routes', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
  const parser = source.indexOf('return jsonParser(req, res');
  assert.ok(parser > -1, 'global JSON parser is mounted');
  assert.ok(parser < source.indexOf("app.use('/api/admin'"), 'and runs before the routes');
});
