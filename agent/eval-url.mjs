#!/usr/bin/env node
/**
 * eval-url.mjs — Evaluate a single job URL on demand (from Telegram or CLI),
 * and optionally generate + deliver the CV & motivation letter both in Telegram chat and by email.
 *
 * Usage:
 *   node eval-url.mjs --url <https://...> [--note "..."] [--pack] [--force]
 *
 * Emits one marker line at the end for callers:
 *   __EVAL_URL_RESULT__={"ok":true,"report":"234","file":"234-acme-2026-12-01.md","reused":false,"packed":true}
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { parseReport } from './notify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(HERE, '.env') });

const ROOT = path.resolve(HERE, process.env.CAREER_OPS_DIR || '../career-ops');
const REPORTS_DIR = path.join(ROOT, 'reports');
const STATE_FILE = path.join(ROOT, 'data', 'headhunter-notify-state.json');
const LOG_DIR = path.join(HERE, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

const argv = process.argv.slice(2);
const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const has = (k) => argv.includes(k);
const log = (...a) => console.log(`[eval-url ${new Date().toISOString()}]`, ...a);

function normUrl(u) {
  try {
    const x = new URL(String(u).trim());
    for (const k of [...x.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|gh_src|source|ref)/i.test(k)) x.searchParams.delete(k);
    }
    return (x.origin + x.pathname.replace(/\/+$/, '') + (x.search || '')).toLowerCase();
  } catch {
    return String(u || '').trim().replace(/\/+$/, '').toLowerCase();
  }
}

function findExistingReportByUrl(targetUrl) {
  if (!fs.existsSync(REPORTS_DIR)) return null;
  const want = normUrl(targetUrl);
  const files = fs.readdirSync(REPORTS_DIR)
    .filter((f) => /^\d+-.+\.md$/.test(f) && !/RESERVED/i.test(f))
    .sort()
    .reverse();
  for (const f of files) {
    try {
      const r = parseReport(path.join(REPORTS_DIR, f));
      if (r.url && normUrl(r.url) === want) {
        const num = (f.match(/^0*(\d+)-/) || [])[1] || '';
        return { file: f, num, meta: r };
      }
    } catch {}
  }
  return null;
}

function decodeHtml(s) {
  return String(s || '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripTags(html) {
  return decodeHtml(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|li|div|h[1-6]|tr|section|article)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

async function fetchJdSmart(url) {
  // 1) Try career-ops fetch-jd.mjs
  const r1 = spawnSync('node', ['fetch-jd.mjs', url], { cwd: ROOT, encoding: 'utf8', timeout: 45000 });
  const t1 = (r1.stdout || '').trim();
  if (t1.length >= 400) return { source: 'fetch-jd.mjs', text: t1 };

  // 2) Direct HTTP fetch + JSON-LD JobPosting + HTML body text
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    });
    if (res.ok) {
      const html = await res.text();
      const parts = [];
      for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        try {
          const parsed = JSON.parse(m[1].trim());
          const items = Array.isArray(parsed) ? parsed : (parsed['@graph'] || [parsed]);
          for (const it of items) {
            if (it && (it['@type'] === 'JobPosting' || (Array.isArray(it['@type']) && it['@type'].includes('JobPosting')))) {
              const locs = [].concat(it.jobLocation || []).map((l) => {
                const a = l?.address || {};
                return [a.addressLocality, a.addressRegion, a.postalCode, a.addressCountry].filter(Boolean).join(', ');
              }).filter(Boolean);
              parts.push([
                it.title && `Title: ${it.title}`,
                it.hiringOrganization?.name && `Company: ${it.hiringOrganization.name}`,
                it.identifier?.value && `Req ID: ${it.identifier.value}`,
                it.datePublished && `Date Published: ${it.datePublished}`,
                locs.length && `Locations: ${locs.join(' | ')}`,
                '',
                stripTags(it.description || ''),
              ].filter(Boolean).join('\n'));
            }
          }
        } catch {}
      }
      if (parts.join('\n').trim().length >= 300) {
        return { source: 'json-ld', text: parts.join('\n\n') };
      }
      const plain = stripTags(html);
      if (plain.length >= 400) {
        return { source: 'html-text', text: plain.slice(0, 20000) };
      }
    }
  } catch (e) {
    log('direct fetch fallback warning:', e.message);
  }

  // 3) Fallback to Playwright browser-extract.mjs if present
  if (fs.existsSync(path.join(ROOT, 'browser-extract.mjs'))) {
    const r3 = spawnSync('node', ['browser-extract.mjs', url], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    const t3 = (r3.stdout || '').trim();
    if (t3.length >= 300) return { source: 'browser-extract.mjs', text: t3 };
  }

  return { source: 'none', text: t1 };
}

function snapshotProtected() {
  const snapDir = path.join(LOG_DIR, `.eval-snap-${process.pid}`);
  fs.rmSync(snapDir, { recursive: true, force: true });
  fs.mkdirSync(snapDir, { recursive: true });
  const items = ['cv.md', 'portals.yml', 'config', 'modes/_profile.md', 'modes/_custom.md', 'modes/_brief.md'];
  for (const rel of items) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) {
      const dst = path.join(snapDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    }
  }
  return {
    restoreAndClean() {
      try {
        for (const rel of items) {
          const saved = path.join(snapDir, rel);
          const dst = path.join(ROOT, rel);
          if (fs.existsSync(saved)) {
            fs.rmSync(dst, { recursive: true, force: true });
            fs.cpSync(saved, dst, { recursive: true });
          }
        }
      } finally {
        fs.rmSync(snapDir, { recursive: true, force: true });
      }
    },
  };
}

function updateNotifyState(reportFile, { packed = false } = {}) {
  let st = { notified: [] };
  try { st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  st.notified = Array.from(new Set([...(st.notified || []), reportFile]));
  if (packed) {
    st.packs ||= {};
    st.packs[reportFile] = { status: 'sent', attempts: 1, at: new Date().toISOString(), via: 'telegram' };
  }
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

function runWithLock(cmd, args, opts) {
  const lockFile = path.join(LOG_DIR, '.cycle.lock');
  const hasFlock = spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).status === 0;
  if (hasFlock) {
    return spawnSync('flock', [lockFile, cmd, ...args], opts);
  }
  return spawnSync(cmd, args, opts);
}

async function main() {
  const url = arg('--url');
  const note = arg('--note') || '';
  const wantPack = has('--pack');
  const force = has('--force');
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('--url <https://...> required');
  }

  let found = !force ? findExistingReportByUrl(url) : null;
  let reused = false;

  if (found) {
    log(`reusing existing report #${found.num} (${found.file})`);
    reused = true;
  } else {
    log(`fetching JD for ${url}`);
    const jd = await fetchJdSmart(url);
    const tmpDir = path.join(ROOT, 'data', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const jdRel = path.join('data', 'tmp', `telegram-jd-${Date.now()}.txt`);
    fs.writeFileSync(path.join(ROOT, jdRel), [
      `URL: ${url}`,
      note ? `User Note: ${note}` : '',
      `Extracted via: ${jd.source}`,
      '',
      jd.text || '(No pre-extracted text; use URL/browser tools to read the posting.)',
    ].filter(Boolean).join('\n'), 'utf8');
    log(`saved pre-fetched JD (${jd.source}, ${(jd.text || '').length} chars) -> ${jdRel}`);

    // Ensure URL is recorded in pipeline.md under ## Pending before evaluation
    const pipePath = path.join(ROOT, 'data', 'pipeline.md');
    if (fs.existsSync(pipePath)) {
      let p = fs.readFileSync(pipePath, 'utf8');
      if (!p.includes(url)) {
        const line = `- [ ] ${url}${note ? ` | ${note}` : ''} (from Telegram)`;
        p = /^## Pending/m.test(p) ? p.replace(/^(## Pending[^\n]*\n+)/m, `$1${line}\n`) : `${line}\n${p}`;
        fs.writeFileSync(pipePath, p, 'utf8');
      }
    }

    const beforeFiles = new Set(fs.existsSync(REPORTS_DIR) ? fs.readdirSync(REPORTS_DIR) : []);
    const today = new Date().toISOString().slice(0, 10);
    const prompt = `Run a FULL career-ops evaluation (A–G report + tracker entry) for this single URL requested by Jorge via Telegram:
URL: ${url}
${note ? `User context/note: ${note}\n` : ''}Pre-fetched posting text (read it first!): ${jdRel}

CRITICAL RULES:
- This is an UNATTENDED headless run. Do NOT skip this offer at pre-screen/triage — Jorge explicitly asked to evaluate this specific URL, so ALWAYS produce a numbered full evaluation report with an honest score (even if low or if there are hard_stops).
- Never apply, submit, click Apply, or send emails/messages.
- Do NOT edit cv.md, config/, modes/, or portals.yml. Use your native file-writing tool (no shell redirection).
- Inputs to read: ${jdRel}, cv.md, config/profile.yml, modes/_profile.md, modes/_custom.md, modes/_shared.md.
- Steps:
  1. Reserve the next report number (\`node reserve-report-num.mjs\`).
  2. Write the full evaluation report \`reports/<NNN>-<company-slug>-${today}.md\` (include \`**URL:** ${url}\` and the \`## Machine Summary\` YAML block with company, role, score, final_decision, legitimacy_tier, archetype, hard_stops, soft_gaps, top_strengths).
  3. Add the tracker row and run \`node merge-tracker.mjs\`. Mark the URL as \`[x]\` in \`data/pipeline.md\` under \`## Processed\`.
- End with one line: evaluated_report=<NNN>.`;

    const agyBin = process.env.AGY_BIN || 'agy';
    const baseArgs = ['-p', prompt, '--output-format', 'stream-json'];
    const agyArgs = process.env.AGY_MODEL ? [...baseArgs, '--model', process.env.AGY_MODEL] : baseArgs;
    const runOpts = {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: Number(process.env.AGY_TIMEOUT_SECONDS || 3600) * 1000,
      maxBuffer: 64 * 1024 * 1024,
    };

    const snap = snapshotProtected();
    let r;
    try {
      log('running agy evaluation...');
      r = runWithLock(agyBin, agyArgs, runOpts);
      if (r.status !== 0 && process.env.AGY_MODEL && /invalid model selection/i.test((r.stdout || '') + (r.stderr || ''))) {
        log(`AGY_MODEL="${process.env.AGY_MODEL}" invalid — retrying with default agy model`);
        r = runWithLock(agyBin, baseArgs, runOpts);
      }
      fs.writeFileSync(path.join(LOG_DIR, `telegram-eval-${Date.now()}.log`), (r.stdout || '') + '\n' + (r.stderr || ''));
    } finally {
      snap.restoreAndClean();
      try { fs.rmSync(path.join(ROOT, jdRel), { force: true }); } catch {}
    }

    spawnSync('node', ['merge-tracker.mjs'], { cwd: ROOT, encoding: 'utf8' });

    // Locate newly created report
    found = findExistingReportByUrl(url);
    if (!found && fs.existsSync(REPORTS_DIR)) {
      const created = fs.readdirSync(REPORTS_DIR)
        .filter((f) => /^\d+-.+\.md$/.test(f) && !/RESERVED/i.test(f) && !beforeFiles.has(f))
        .sort()
        .pop();
      if (created) {
        const num = (created.match(/^0*(\d+)-/) || [])[1] || '';
        found = { file: created, num, meta: parseReport(path.join(REPORTS_DIR, created)) };
      }
    }
    if (!found) {
      throw new Error(`agy finished (exit ${r?.status}) without creating a report`);
    }
    updateNotifyState(found.file, { packed: false });
  }

  let packed = false;
  let packError = '';
  if (wantPack) {
    const appDir = path.join(ROOT, 'output', 'applications', String(found.num).padStart(3, '0'));
    let alreadyPrepared = false;
    try {
      const a = JSON.parse(fs.readFileSync(path.join(appDir, 'answers.json'), 'utf8'));
      const coverOk = fs.existsSync(path.join(appDir, 'cover.txt')) && fs.readFileSync(path.join(appDir, 'cover.txt'), 'utf8').trim().length > 0;
      alreadyPrepared = !!(a.cv_pdf && fs.existsSync(path.join(ROOT, a.cv_pdf)) && coverOk);
    } catch {}

    log(`preparing & sending Telegram chat pack for #${found.num} (alreadyPrepared=${alreadyPrepared})...`);
    const prepArgs = ['prepare.mjs', '--report', String(found.num)];
    if (alreadyPrepared) prepArgs.push('--resend');
    const prep = runWithLock('node', prepArgs, {
      cwd: HERE,
      encoding: 'utf8',
      timeout: Number(process.env.AGY_TIMEOUT_SECONDS || 3600) * 1000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (prep.status !== 0) {
      packError = `prepare failed: ${(prep.stderr || prep.stdout || '').trim().slice(-250)}`;
    } else {
      log(`sending [HH-APPLY] email pack for #${found.num}...`);
      const mail = spawnSync('node', ['notify.mjs', '--pack', String(found.num)], {
        cwd: HERE,
        encoding: 'utf8',
        timeout: 300000,
      });
      if (mail.status !== 0) {
        packError = `email pack failed: ${(mail.stderr || mail.stdout || '').trim().slice(-250)}`;
      } else {
        packed = true;
        updateNotifyState(found.file, { packed: true });
      }
    }
  }

  const out = {
    ok: !packError,
    report: String(found.num),
    file: found.file,
    reused,
    packed,
    ...(packError ? { error: packError } : {}),
  };
  console.log(`__EVAL_URL_RESULT__=${JSON.stringify(out)}`);
  if (packError) process.exit(1);
}

main().catch((e) => {
  console.error('[eval-url] ERROR', e.message);
  console.log(`__EVAL_URL_RESULT__=${JSON.stringify({ ok: false, error: e.message })}`);
  process.exit(1);
});
