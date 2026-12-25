import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
const helpers = script.slice(script.indexOf('function authErrorMessage('), script.indexOf('function doLogout('));
const startup = script.slice(script.indexOf('let authGeneration = 0;'), script.lastIndexOf('});') + 3);
function makeElement(value = '') {
  return { value, type: 'password', style: {}, disabled: false, textContent: '',
    checkValidity: () => true, focus() {}, setAttribute() {} };
}
function makeAuthHarness(overrides = {}) {
  const elements = Object.fromEntries(['loginUser','loginPass','loginError','loginSubmit','toggleLoginPass',
    'forgotEmail','forgotPanel','forgotMsg','resetSubmit','resetCancel'].map(id => [id, makeElement()]));
  const auth = {};
  const ctx = vm.createContext({
    document: { getElementById: id => elements[id] },
    auth,
    console: { warn() {} },
    signInWithEmailAndPassword: async () => {},
    sendPasswordResetEmail: async () => {},
    ...overrides
  });
  vm.runInContext(helpers, ctx);
  return { ctx, elements, auth };
}
const event = { preventDefault() {} };

test('reset request clears stale password and preserves account email', async () => {
  const calls = [];
  const { ctx, elements, auth } = makeAuthHarness({ sendPasswordResetEmail: async (...args) => calls.push(args) });
  elements.forgotEmail.value = ' member@example.test ';
  elements.loginPass.value = 'previous password';
  await ctx.sendResetEmail(event);
  assert.deepEqual(calls, [[auth, 'member@example.test']]);
  assert.equal(elements.loginUser.value, 'member@example.test');
  assert.equal(elements.loginPass.value, '');
  assert.match(elements.forgotMsg.textContent, /If an eligible account exists/);
  assert.equal(elements.resetSubmit.disabled, false);
});

test('reset request is protected from duplicate submissions', async () => {
  let resolveRequest;
  let count = 0;
  const { ctx, elements } = makeAuthHarness({ sendPasswordResetEmail: () => { count++; return new Promise(resolve => { resolveRequest = resolve; }); } });
  elements.forgotEmail.value = 'member@example.test';
  const first = ctx.sendResetEmail(event);
  await ctx.sendResetEmail(event);
  assert.equal(count, 1);
  resolveRequest();
  await first;
  assert.equal(elements.resetSubmit.disabled, false);
});

test('reset errors do not expose account existence', async () => {
  const { ctx, elements } = makeAuthHarness({ sendPasswordResetEmail: async () => { throw { code: 'auth/user-not-found' }; } });
  elements.forgotEmail.value = 'missing@example.test';
  await ctx.sendResetEmail(event);
  assert.match(elements.forgotMsg.textContent, /If an eligible account exists/);
});

test('login submits exactly the new password and trimmed email', async () => {
  const calls = [];
  const { ctx, elements, auth } = makeAuthHarness({ signInWithEmailAndPassword: async (...args) => calls.push(args) });
  elements.loginUser.value = ' member@example.test ';
  elements.loginPass.value = ' new password ';
  await ctx.handleLogin(event);
  assert.deepEqual(calls, [[auth, 'member@example.test', ' new password ']]);
  assert.equal(elements.loginError.style.display, 'none');
  assert.equal(elements.loginSubmit.disabled, false);
});

test('network failure is not misreported as incorrect credentials', async () => {
  const { ctx, elements } = makeAuthHarness({ signInWithEmailAndPassword: async () => { throw { code: 'auth/network-request-failed' }; } });
  elements.loginUser.value = 'member@example.test';
  elements.loginPass.value = 'password';
  await ctx.handleLogin(event);
  assert.match(elements.loginError.textContent, /network-request-failed/);
  assert.equal(elements.loginSubmit.disabled, false);
});

test('invalid credentials show next steps without exposing account existence', async () => {
  const { ctx, elements } = makeAuthHarness({ signInWithEmailAndPassword: async () => { throw { code: 'auth/invalid-credential' }; } });
  elements.loginUser.value = 'member@example.test';
  elements.loginPass.value = 'password';
  await ctx.handleLogin(event);
  assert.match(elements.loginError.textContent, /same email that received the reset link/);
  assert.match(elements.loginError.textContent, /auth\/invalid-credential/);
});

function makeStartupHarness(loaded = true) {
  const events = [];
  const err = makeElement();
  const auth = { currentUser: null };
  let observer;
  const ctx = vm.createContext({
    auth,
    onAuthStateChanged: (_, cb) => { observer = cb; },
    showLoader: () => {},
    fetchUserRole: async () => { events.push('role'); return { role: 'admin' }; },
    clearSession: () => {},
    watchAccess: () => () => {},
    hasAccess: scope => scope === 'admin',
    sessionReady: false, unsubscribeProfile: null,
    load: async () => { events.push('load'); return loaded; },
    initDefaults: async () => { events.push('defaults'); },
    setupDashboardListeners: () => { events.push('listeners'); },
    startIdleTimer: () => {},
    stopIdleTimer: () => {},
    showApp: () => { events.push('app'); },
    showLoginPage: () => { events.push('login'); },
    signOut: async () => { auth.currentUser = null; },
    toast() {},
    console: { warn() {} },
    document: { getElementById: () => err },
    _dashUnsubs: [],
    currentUser: null, currentUserRole: null, currentUserName: 'User'
  });
  vm.runInContext(startup, ctx);
  return { events, err, auth, observe: user => { auth.currentUser = user; return observer(user); } };
}

test('signed-out startup does not read or modify gym business data', async () => {
  const { events, observe } = makeStartupHarness();
  await observe(null);
  assert.deepEqual(events, ['login']);
});

test('signed-in startup fetches role before data and only then opens app', async () => {
  const { events, observe } = makeStartupHarness();
  await observe({ uid: 'test-user' });
  assert.deepEqual(events, ['role','load','defaults','listeners','app']);
});

test('failed data load never seeds plans or syncs dues and is distinguished from credentials', async () => {
  const { events, err, observe } = makeStartupHarness(false);
  await observe({ uid: 'test-user' });
  await observe(null);
  assert.deepEqual(events, ['role','load','login']);
  assert.match(err.textContent, /Sign-in succeeded, but gym data could not be loaded/);
});
