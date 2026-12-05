#!/usr/bin/env node
/**
 * One-time Login with Amazon consent for the Ads API (spec §3, §13 step 3).
 *
 *   node scripts/amazon-ads/oauth.js [--port 8790] [--code <code>] [--no-server]
 *
 * Needs AMAZON_ADS_CLIENT_ID / AMAZON_ADS_CLIENT_SECRET in .env (the LWA security profile, with
 * http://localhost:8790/cb added as an allowed return URL). Prints the authorize URL, waits for
 * Amazon's redirect on http://localhost:8790/cb, exchanges the code and writes
 * AMAZON_ADS_REFRESH_TOKEN into run-orders/.env. It never prints the token.
 * UNCONFIRMED whether LWA accepts a localhost return URL: if the redirect can't reach us, copy the
 * `code` from the address bar and paste it at the prompt (or pass --code).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const readline = require('readline');
const { TOKEN_URL } = require('../../lib/amazon-ads-api');

const ENV_PATH = path.join(__dirname, '..', '..', '.env');
const AUTH_URL = 'https://www.amazon.com/ap/oa';
const SCOPE = 'advertising::campaign_management';

function authorizeUrl({ clientId, redirectUri, state }) {
  const q = new URLSearchParams({ client_id: clientId, scope: SCOPE, response_type: 'code', redirect_uri: redirectUri, state });
  return `${AUTH_URL}?${q.toString()}`;
}

async function exchangeCode({ code, clientId, clientSecret, redirectUri, fetch: fetchImpl = globalThis.fetch }) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri }).toString(),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`LWA code exchange failed: ${res.status} — ${text.slice(0, 300)}`);
  const j = JSON.parse(text);
  if (!j.refresh_token) throw new Error('LWA answered without a refresh_token');
  return j;
}

// Set NAME=value in a .env text: replaces an existing line (commented or not), else appends.
function upsertEnv(text, name, value) {
  const line = `${name}=${value}`;
  const re = new RegExp(`^#?\\s*${name}=.*$`, 'm');
  if (re.test(text)) return text.replace(re, line);
  return `${text.replace(/\n*$/, '\n')}${line}\n`;
}

function waitForCode({ port, state, timeoutMs = 10 * 60_000 }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://localhost:${port}`);
      if (u.pathname !== '/cb') { res.writeHead(404); res.end(); return; }
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(code ? 'Amazon Ads sign-in received. You can close this tab.' : `Sign-in failed: ${err || 'no code'}`);
      server.close();
      if (u.searchParams.get('state') !== state) reject(new Error('state mismatch: ignoring this redirect'));
      else if (code) resolve(code);
      else reject(new Error(err || 'no code in redirect'));
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1');
    setTimeout(() => { server.close(); reject(new Error('timed out waiting for the redirect')); }, timeoutMs).unref();
  });
}

function askCode() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question('Paste the `code` value from the redirected address bar: ', (a) => { rl.close(); resolve(a.trim()); }));
}

async function main() {
  require('dotenv').config({ path: ENV_PATH });
  const argv = process.argv;
  const get = (k) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : null; };
  const port = Number(get('--port') || 8790);
  const clientId = process.env.AMAZON_ADS_CLIENT_ID;
  const clientSecret = process.env.AMAZON_ADS_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('set AMAZON_ADS_CLIENT_ID and AMAZON_ADS_CLIENT_SECRET in run-orders/.env first');
  const redirectUri = `http://localhost:${port}/cb`;
  const state = require('crypto').randomBytes(12).toString('hex');
  console.log(`Open this in the browser signed in as the Ads account owner:\n\n${authorizeUrl({ clientId, redirectUri, state })}\n`);
  let code = get('--code');
  if (!code && !argv.includes('--no-server')) {
    try { code = await waitForCode({ port, state }); } catch (e) { console.log(`Redirect not received (${e.message}).`); }
  }
  if (!code) code = await askCode();
  const tok = await exchangeCode({ code, clientId, clientSecret, redirectUri });
  const text = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
  fs.writeFileSync(ENV_PATH, upsertEnv(text, 'AMAZON_ADS_REFRESH_TOKEN', tok.refresh_token), { mode: 0o600 });
  console.log('Saved AMAZON_ADS_REFRESH_TOKEN to run-orders/.env (value not shown). Next: node scripts/amazon-ads/fields-probe.js');
}

if (require.main === module) main().catch((e) => { console.error('[oauth] ERROR:', e.message); process.exit(1); });

module.exports = { authorizeUrl, exchangeCode, upsertEnv, waitForCode, AUTH_URL, SCOPE };
