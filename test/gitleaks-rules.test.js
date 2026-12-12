// Secret-scan proof (2026-12-12). The custom .gitleaks.toml rules must catch
// z.ai and Kimi/Moonshot keys, must not flag the repo's allowlisted fixtures,
// and the .githooks pre-commit / pre-merge-commit / pre-push hooks must refuse a
// key and fail closed without gitleaks. Every key here is synthetic, generated at run time: no
// key-shaped literal is committed (test/no-live-keys-in-repo.test.js).
//
// Needs the gitleaks binary. The "Secret scan" workflow installs the pinned one
// and sets GITLEAKS_REQUIRED=1, so there a missing binary fails instead of
// skipping. The plain test job has no gitleaks and skips these.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, copyFileSync, symlinkSync, existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONFIG = join(ROOT, '.gitleaks.toml');
const HOOKS = join(ROOT, '.githooks');
const GITLEAKS = process.env.GITLEAKS_BIN || 'gitleaks';
const HAVE_GITLEAKS = spawnSync(GITLEAKS, ['version'], { encoding: 'utf8' }).status === 0;
if (!HAVE_GITLEAKS && process.env.GITLEAKS_REQUIRED) {
  throw new Error('GITLEAKS_REQUIRED is set but gitleaks is not installed');
}
const skip = HAVE_GITLEAKS ? false : 'gitleaks not installed (the Secret scan workflow runs these)';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const alnum = (n) => [...randomBytes(n)].map(b => ALNUM[b % ALNUM.length]).join('');
const hex = (n) => randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
// Synthetic keys in each provider's shape. z.ai: 32 hex "." 16 letters/digits.
const zaiKey = () => `${hex(32)}.${alnum(16)}`;
const kimiCodeKey = () => `sk-kimi-${alnum(48)}`;
const moonshotKey = () => `sk-${alnum(48)}`;

const tmp = (tag) => mkdtempSync(join(tmpdir(), `maxpool-gitleaks-${tag}-`));

// Scan a directory; return [{rule, file}] with paths relative to it. --redact keeps
// even the synthetic values out of the report.
function scanDir(dir) {
  const out = tmp('report');
  const report = join(out, 'report.json');
  const r = spawnSync(GITLEAKS, ['dir', dir, '--config', CONFIG, '--no-banner', '--redact',
    '--exit-code', '0', '--report-format', 'json', '--report-path', report], { cwd: out, encoding: 'utf8' });
  assert.equal(r.status, 0, `gitleaks failed: ${r.stderr}`);
  const findings = JSON.parse(readFileSync(report, 'utf8'));
  rmSync(out, { recursive: true, force: true });
  return findings.map(f => ({ rule: f.RuleID, file: f.File.slice(dir.length).replace(/^[/\\]/, '') }));
}

function scanFiles(files) {
  const dir = tmp('fixtures');
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  try { return scanDir(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('each custom rule catches its synthetic key, bare and in config/code', { skip }, () => {
  const z = zaiKey(), k = kimiCodeKey(), m = moonshotKey();
  const cases = {
    'zai-bare.txt': ['zai-api-key', `pasted key ${z} here\n`],
    'zai-config.json': ['zai-api-key', JSON.stringify({ providers: [{ name: 'glm', credential: z }] }, null, 2)],
    'zai-header.sh': ['zai-api-key', `curl -H "Authorization: Bearer ${z}" https://api.z.ai/\n`],
    'kimi-code.js': ['kimi-code-api-key', `const k = '${k}';\n`],
    'kimi-code.md': ['kimi-code-api-key', `use ${k} for the coding plan\n`],
    'moonshot.js': ['moonshot-api-key', `fetch(url, { headers: { authorization: 'Bearer ${m}' } });\n`],
    'moonshot.txt': ['moonshot-api-key', `${m}\n`],
    // Glued to "_" or "." (a \b boundary would miss these), and over-long bodies.
    'zai-underscore-before.env': ['zai-api-key', `glm_${z}\n`],
    'zai-underscore-after.txt': ['zai-api-key', `${z}_old\n`],
    'zai-after-dot.txt': ['zai-api-key', `x.${z}\n`],
    'kimi-code-underscore.env': ['kimi-code-api-key', `x_${k}\n`],
    'kimi-code-long.txt': ['kimi-code-api-key', `sk-kimi-${alnum(150)}\n`],
    'moonshot-underscore.env': ['moonshot-api-key', `k_${m}\n`],
    'moonshot-long.txt': ['moonshot-api-key', `sk-${alnum(120)}\n`],
    // Two keys joined by one character: the separator is consumed, so only the
    // first is reported, which still refuses the commit.
    'zai-pair.txt': ['zai-api-key', `${z},${zaiKey()}\n`],
  };
  const found = scanFiles(Object.fromEntries(Object.entries(cases).map(([f, [, body]]) => [f, body])));
  for (const [file, [rule]] of Object.entries(cases)) {
    assert.ok(found.some(f => f.file === file && f.rule === rule),
      `${file}: expected ${rule}, got ${JSON.stringify(found.filter(f => f.file === file))}`);
  }
});

test('near-miss shapes do not trip the custom rules', { skip }, () => {
  const custom = new Set(['zai-api-key', 'kimi-code-api-key', 'moonshot-api-key']);
  const found = scanFiles({
    'md5-filename.txt': `${hex(32)}.js\n`,                       // hash-named file
    'git-sha.txt': `${hex(40)}.${alnum(16)}\n`,                   // 40 hex is not the 32-hex id
    'placeholder.txt': `sk-${'x'.repeat(48)}\nsk-kimi-${'x'.repeat(40)}\n`, // no entropy
    'short.txt': "credential: 'sk-kimi-x'\n",                     // test/kimi-usage.test.js
    'anthropic.txt': `sk-ant-api03-${alnum(93)}AA\n`,              // default rule's job
  });
  const hits = found.filter(f => custom.has(f.rule));
  assert.deepEqual(hits, [], `custom rule fired on a near-miss: ${JSON.stringify(hits)}`);
});

test('the tracked tree, allowlisted fixtures included, scans clean', { skip }, () => {
  const dir = tmp('tree');
  try {
    const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean)
      .filter(f => !/\.(png|jpg|jpeg|gif|ico|tgz)$/i.test(f));
    for (const f of files) {
      if (!existsSync(join(ROOT, f))) continue;
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      copyFileSync(join(ROOT, f), join(dir, f));
    }
    // The fake z.ai fixture must be among what was scanned, or this proves nothing.
    assert.match(readFileSync(join(dir, 'test/add-account-unified-flow.test.js'), 'utf8'),
      /0123456789abcdef0123456789abcdef\.FAKEtestKEY0000x/);
    assert.deepEqual(scanDir(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A scratch repo that uses this checkout's hooks and config.
function scratchRepo() {
  const dir = tmp('repo');
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', HOOKS);
  copyFileSync(CONFIG, join(dir, '.gitleaks.toml'));
  return { dir, git };
}
const run = (cwd, args, env = process.env) => spawnSync('git', args, { cwd, env, encoding: 'utf8' });

test('pre-commit refuses a staged key without printing it, and lets a clean change through', { skip }, () => {
  const { dir, git } = scratchRepo();
  try {
    for (const key of [zaiKey(), kimiCodeKey(), moonshotKey()]) {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ credential: key }));
      git('add', 'config.json');
      const r = run(dir, ['commit', '-q', '-m', 'add config']);
      assert.notEqual(r.status, 0, `commit with ${key.slice(0, 6)}… went through`);
      assert.match(r.stderr, /SECRET SCAN/);
      assert.ok(!(r.stdout + r.stderr).includes(key), 'the hook printed the key');
      git('rm', '-q', '--cached', 'config.json');
    }
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ credential: 'RESTRICTED_MAX_MAXPOOL_ZAI_GLM1' }));
    git('add', '.gitleaks.toml', 'config.json');
    const ok = run(dir, ['commit', '-q', '-m', 'add config by secret name']);
    assert.equal(ok.status, 0, ok.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pre-push refuses a commit that skipped pre-commit', { skip }, () => {
  const { dir, git } = scratchRepo();
  const remote = tmp('remote');
  try {
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git('remote', 'add', 'origin', remote);
    writeFileSync(join(dir, 'README'), 'clean\n');
    git('add', '.');
    git('commit', '-q', '-m', 'clean');
    assert.equal(run(dir, ['push', '-q', 'origin', 'main']).status, 0, 'clean first push refused');

    const key = zaiKey();
    writeFileSync(join(dir, 'notes.txt'), `${key}\n`);
    git('add', 'notes.txt');
    git('commit', '-q', '--no-verify', '-m', 'oops');
    const r = run(dir, ['push', '-q', 'origin', 'main']);
    assert.notEqual(r.status, 0, 'push of a key went through');
    assert.match(r.stderr, /SECRET SCAN/);
    assert.ok(!(r.stdout + r.stderr).includes(key), 'the hook printed the key');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  }
});

test('pre-merge-commit refuses a clean merge that brings in a key', { skip }, () => {
  const { dir, git } = scratchRepo();
  try {
    writeFileSync(join(dir, 'README'), 'clean\n');
    git('add', '.');
    git('commit', '-q', '-m', 'clean');
    git('checkout', '-q', '-b', 'side');
    const key = zaiKey();
    writeFileSync(join(dir, 'side.txt'), `${key}\n`);
    git('add', 'side.txt');
    git('commit', '-q', '--no-verify', '-m', 'side');
    git('checkout', '-q', 'main');
    writeFileSync(join(dir, 'main.txt'), 'main\n');
    git('add', 'main.txt');
    git('commit', '-q', '-m', 'main');
    const r = run(dir, ['merge', '--no-ff', '-m', 'merge side', 'side']);
    assert.notEqual(r.status, 0, 'merge bringing in a key went through');
    assert.match(r.stderr, /SECRET SCAN/);
    assert.ok(!(r.stdout + r.stderr).includes(key), 'the hook printed the key');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pre-push refuses a key in a merge resolution, a message, a tag or a file name', { skip }, () => {
  const cases = {
    'conflict resolution committed without hooks': (dir, git, key) => {
      git('checkout', '-q', '-b', 'side');
      writeFileSync(join(dir, 'README'), 'side\n');
      git('commit', '-q', '-am', 'side');
      git('checkout', '-q', 'main');
      writeFileSync(join(dir, 'README'), 'main\n');
      git('commit', '-q', '-am', 'main');
      run(dir, ['merge', 'side']); // conflicts
      writeFileSync(join(dir, 'README'), `resolved ${key}\n`);
      git('add', 'README');
      git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--no-edit');
      return ['main'];
    },
    'commit message': (dir, git, key) => {
      writeFileSync(join(dir, 'b.txt'), 'b\n');
      git('add', 'b.txt');
      git('commit', '-q', '-m', `fix: thing\n\nkey ${key}`);
      return ['main'];
    },
    'annotated tag message': (dir, git, key) => {
      git('tag', '-a', 'v9.9.9', '-m', `release ${key}`);
      return ['v9.9.9'];
    },
    'file name': (dir, git, key) => {
      writeFileSync(join(dir, `k_${key}`), 'x\n');
      git('add', '.');
      git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'add');
      return ['main'];
    },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const { dir, git } = scratchRepo();
    const remote = tmp('remote');
    try {
      execFileSync('git', ['init', '-q', '--bare', remote]);
      git('remote', 'add', 'origin', remote);
      writeFileSync(join(dir, 'README'), 'clean\n');
      git('add', '.');
      git('commit', '-q', '-m', 'clean');
      assert.equal(run(dir, ['push', '-q', 'origin', 'main']).status, 0, `${name}: clean first push refused`);
      const key = zaiKey();
      const refs = setup(dir, git, key);
      const r = run(dir, ['push', '-q', 'origin', ...refs]);
      assert.notEqual(r.status, 0, `${name}: push of a key went through`);
      assert.match(r.stderr, /SECRET SCAN/, name);
      assert.ok(!(r.stdout + r.stderr).includes(key), `${name}: the hook printed the key`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(remote, { recursive: true, force: true });
    }
  }
});

test('both hooks fail closed when gitleaks is missing', (t) => {
  const { dir, git } = scratchRepo();
  const bin = tmp('bin');
  try {
    // PATH with git and the system basics but no gitleaks.
    const gitPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    symlinkSync(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
    const path = [bin, '/usr/bin', '/bin'].join(delimiter);
    const env = { ...process.env, PATH: path, GIT_EXEC_PATH: gitPath };
    if (spawnSync('sh', ['-c', 'command -v gitleaks'], { env }).status === 0) {
      t.skip('gitleaks lives in /usr/bin or /bin here, so it cannot be hidden');
      return;
    }
    writeFileSync(join(dir, 'README'), 'clean\n');
    git('add', '.');
    const c = run(dir, ['commit', '-q', '-m', 'clean'], env);
    assert.notEqual(c.status, 0, 'commit went through with no gitleaks');
    assert.match(c.stderr, /gitleaks is not installed/);

    const p = spawnSync('bash', [join(HOOKS, 'pre-push'), 'origin', 'x'], { cwd: dir, env, input: '', encoding: 'utf8' });
    assert.notEqual(p.status, 0, 'push hook passed with no gitleaks');
    assert.match(p.stderr, /gitleaks is not installed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});
