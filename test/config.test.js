const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

function load(env, cfg) {
  const saved = process.env.TELEGRAM_TOKEN;
  if (env === undefined) delete process.env.TELEGRAM_TOKEN; else process.env.TELEGRAM_TOKEN = env;
  const cfgPath = require.resolve('../config');
  const setPath = require.resolve('../settings');
  delete require.cache[cfgPath]; delete require.cache[setPath];
  require.cache[cfgPath] = { id: cfgPath, filename: cfgPath, loaded: true, exports: { telegramToken: cfg } };
  const s = require('../settings');
  delete require.cache[cfgPath]; delete require.cache[setPath];
  if (saved === undefined) delete process.env.TELEGRAM_TOKEN; else process.env.TELEGRAM_TOKEN = saved;
  return s.telegramToken;
}

test('token config.js-dən oxunur', () => assert.equal(load(undefined, '  123:ABC  '), '123:ABC'));
test('env varsa config.js-dən üstündür', () => assert.equal(load('9:ENV', '1:FILE'), '9:ENV'));
test('heç biri yoxdursa boşdur', () => assert.equal(load(undefined, ''), ''));
