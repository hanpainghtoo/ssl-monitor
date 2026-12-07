'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) throw new Error(`Missing environment file: ${filePath}`);
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

function csv(value) {
  return (value || '').split(',').map(v => v.trim()).filter(Boolean);
}

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error(`Required environment variable ${name} is empty`);
  return value.trim();
}

function readConfig() {
  const threshold = Number(process.env.RENEW_THRESHOLD_DAYS || 14);
  if (!Number.isInteger(threshold) || threshold < 1) {
    throw new Error('RENEW_THRESHOLD_DAYS must be a positive integer');
  }

  const checkTimes = csv(required('CHECK_TIMES'));
  for (const time of checkTimes) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      throw new Error(`Invalid CHECK_TIMES entry: ${time}; expected HH:mm`);
    }
  }

  const priorities = csv(process.env.ALERT_PRIORITIES || '2,3,4').map(Number);
  if (priorities.some(p => !Number.isInteger(p) || p < 1 || p > 4)) {
    throw new Error('ALERT_PRIORITIES may contain routine priorities 1,2,3,4 only; priority 5 is always sent');
  }

  return {
    appName: process.env.APP_NAME || 'ssl-monitor',
    timezone: process.env.TIMEZONE || 'UTC',
    checkTimes,
    thresholdDays: threshold,
    certbot: process.env.CERTBOT_PATH || '/usr/bin/certbot',
    renewalDir: process.env.CERTBOT_RENEWAL_DIR || '/etc/letsencrypt/renewal',
    liveDir: process.env.CERTBOT_LIVE_DIR || '/etc/letsencrypt/live',
    from: required('MAIL_FROM'),
    to: csv(required('MAIL_TO')),
    cc: csv(process.env.MAIL_CC || ''),
    sendmail: process.env.MAIL_COMMAND || '/usr/sbin/sendmail',
    priorities: new Set(priorities),
    logDir: process.env.LOG_DIR || '/var/log/ssl-monitor',
    stateDir: process.env.STATE_DIR || '/var/lib/ssl-monitor',
    lockFile: process.env.LOCK_FILE || '/run/ssl-monitor/monitor.lock',
    logLevel: process.env.LOG_LEVEL || 'INFO'
  };
}

function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
}

function localStamp(date, timeZone) {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${String(date.getUTCSeconds()).padStart(2, '0')}`;
}

function localDate(date, timeZone) {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

function safeLog(message, cfg) {
  fs.mkdirSync(cfg.logDir, { recursive: true, mode: 0o750 });
  const file = path.join(cfg.logDir, `${localDate(new Date(), cfg.timezone)}.log`);
  const line = `[${localStamp(new Date(), cfg.timezone)}] ${message}\n`;
  fs.appendFileSync(file, line, { mode: 0o640 });
  process.stdout.write(line);
}

function runCommand(command, args, timeoutMs = 180000) {
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', error => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

function runOpenSsl(certPath, args) {
  const result = spawnSync('openssl', ['x509', '-in', certPath, ...args], {
    encoding: 'utf8', timeout: 15000
  });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.error?.message || 'OpenSSL certificate read failed').trim());
  }
  return result.stdout.trim();
}

function readCertificate(certPath) {
  if (!fs.existsSync(certPath)) throw new Error(`Certificate file not found: ${certPath}`);
  const endDateText = runOpenSsl(certPath, ['-noout', '-enddate']);
  const match = endDateText.match(/^notAfter=(.+)$/m);
  if (!match) throw new Error(`Unable to parse certificate expiration: ${certPath}`);
  const expiry = new Date(match[1]);
  if (Number.isNaN(expiry.getTime())) throw new Error(`Invalid certificate expiration: ${match[1]}`);

  const fingerprint = runOpenSsl(certPath, ['-noout', '-fingerprint', '-sha256']);
  let domains = '';
  try {
    const san = runOpenSsl(certPath, ['-noout', '-ext', 'subjectAltName']);
    domains = san.replace(/^X509v3 Subject Alternative Name:\s*/m, '')
      .split(',')
      .map(s => s.trim().replace(/^DNS:/, ''))
      .filter(Boolean).join(', ');
  } catch (_) {
    domains = runOpenSsl(certPath, ['-noout', '-subject']).replace(/^subject=/, '');
  }

  return { expiry, fingerprint, domains };
}

function classify(expiry, now, thresholdDays) {
  const remainingMs = expiry.getTime() - now.getTime();
  const remainingDays = remainingMs / 86400000;
  if (remainingMs <= 0) return { priority: 4, status: 'EXPIRED', remainingDays };
  if (remainingMs <= 3 * 86400000) return { priority: 3, status: 'HIGH', remainingDays };
  if (remainingMs <= thresholdDays * 86400000) return { priority: 2, status: 'WARNING', remainingDays };
  return { priority: 1, status: 'HEALTHY', remainingDays };
}

function discoverCertificates(cfg) {
  if (!fs.existsSync(cfg.renewalDir)) {
    throw new Error(`Certbot renewal directory not found: ${cfg.renewalDir}`);
  }
  const entries = fs.readdirSync(cfg.renewalDir)
    .filter(name => name.endsWith('.conf'))
    .sort();

  return entries.map(file => {
    const name = file.slice(0, -5);
    const confPath = path.join(cfg.renewalDir, file);
    const content = fs.readFileSync(confPath, 'utf8');
    const certLine = content.match(/^\s*cert\s*=\s*(.+?)\s*$/m);
    const certPath = certLine ? certLine[1] : path.join(cfg.liveDir, name, 'cert.pem');
    return { name, certPath, confPath };
  });
}

function sendEmail(cfg, subject, body) {
  return new Promise(resolve => {
    const args = ['-t', '-oi'];
    const child = spawn(cfg.sendmail, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', error => resolve({ ok: false, error: error.message }));
    child.on('close', code => resolve({
      ok: code === 0,
      error: code === 0 ? '' : (stderr.trim() || `sendmail exited with code ${code}`)
    }));

    const headers = [
      `From: ${cfg.from}`,
      `To: ${cfg.to.join(', ')}`,
      ...(cfg.cc.length ? [`Cc: ${cfg.cc.join(', ')}`] : []),
      `Subject: ${subject.replace(/[\r\n]/g, ' ')}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8'
    ];
    child.stdin.end(`${headers.join('\r\n')}\r\n\r\n${body}\r\n`);
  });
}

function shouldSend(cfg, priority) {
  return priority === 5 || cfg.priorities.has(priority);
}

async function notify(cfg, record, priority, subjectStatus, details) {
  if (!shouldSend(cfg, priority)) {
    safeLog(`INFO Email suppressed by ALERT_PRIORITIES: ${record.name || 'SYSTEM'} priority=${priority}`, cfg);
    return;
  }

  const subject = `[${cfg.appName.toUpperCase()}][P${priority}][${subjectStatus}] ${record.name || 'SYSTEM'}`;
  const body = [
    'SSL CERTIFICATE MONITORING NOTIFICATION',
    '',
    `Server: ${os.hostname()}`,
    `Time: ${localStamp(new Date(), cfg.timezone)} (${cfg.timezone})`,
    `Certificate: ${record.name || 'SYSTEM'}`,
    `Domains: ${record.domains || 'N/A'}`,
    `Priority: ${priority}`,
    `Status: ${subjectStatus}`,
    '',
    details,
    '',
    'This is an automated notification.'
  ].join('\n');

  const result = await sendEmail(cfg, subject, body);
  safeLog(result.ok
    ? `INFO Email accepted by local Postfix for ${record.name || 'SYSTEM'} priority=${priority}`
    : `ERROR Email submission failed for ${record.name || 'SYSTEM'}: ${result.error}`, cfg);
}

async function monitorCertificate(cfg, cert, now) {
  let before;
  try {
    before = readCertificate(cert.certPath);
  } catch (error) {
    safeLog(`ERROR Certificate read failed: ${cert.name}: ${error.message}`, cfg);
    await notify(cfg, cert, 5, 'MONITORING_ERROR', `Certificate could not be inspected.\nError: ${error.message}`);
    return;
  }

  const initial = classify(before.expiry, now, cfg.thresholdDays);
  const remaining = initial.remainingDays.toFixed(2);
  safeLog(`INFO ${cert.name} domains="${before.domains}" expires="${before.expiry.toISOString()}" remaining_days=${remaining} priority=${initial.priority} status=${initial.status}`, cfg);

  if (initial.priority === 1) return;

  safeLog(`INFO Renewal required for ${cert.name}; starting Certbot`, cfg);
  const renewal = await runCommand(cfg.certbot, [
    'renew', '--cert-name', cert.name, '--non-interactive'
  ]);

  if (renewal.stdout.trim()) safeLog(`INFO Certbot stdout (${cert.name}): ${renewal.stdout.trim().replace(/\s+/g, ' ')}`, cfg);
  if (renewal.stderr.trim()) safeLog(`INFO Certbot stderr (${cert.name}): ${renewal.stderr.trim().replace(/\s+/g, ' ')}`, cfg);

  let after;
  let verificationError = '';
  try {
    after = readCertificate(cert.certPath);
  } catch (error) {
    verificationError = error.message;
  }

  const renewed = renewal.code === 0 &&
    after &&
    after.fingerprint !== before.fingerprint &&
    after.expiry.getTime() > before.expiry.getTime() &&
    after.expiry.getTime() > Date.now() + 14 * 86400000;

  if (renewed) {
    safeLog(`INFO Renewal verified for ${cert.name}; new_expiry=${after.expiry.toISOString()}`, cfg);
    await notify(cfg, cert, initial.priority, 'RENEWAL_SUCCESS',
      `Renewal: SUCCESS\nPrevious expiration: ${before.expiry.toISOString()}\nNew expiration: ${after.expiry.toISOString()}\nVerification: PASSED\nCertbot exit code: ${renewal.code}`);
    return;
  }

  const errorText = verificationError ||
    (renewal.code !== 0 ? `Certbot exit code: ${renewal.code}\n${renewal.stderr || renewal.stdout}` :
      'Certbot returned success, but the deployed certificate fingerprint/expiration did not show a successful renewal.');

  safeLog(`ERROR Renewal failed or verification failed for ${cert.name}: ${errorText.replace(/\s+/g, ' ')}`, cfg);
  await notify(cfg, cert, 5, 'RENEWAL_FAILED',
    `Renewal: FAILED\nPrevious expiration: ${before.expiry.toISOString()}\nCurrent expiration: ${after ? after.expiry.toISOString() : 'Unable to read'}\nVerification: FAILED\nDetails: ${errorText}`);
}

async function run() {
  const envFile = process.env.ENV_FILE || path.join(__dirname, '..', '.env');
  loadEnv(envFile);
  const cfg = readConfig();

  fs.mkdirSync(cfg.logDir, { recursive: true, mode: 0o750 });
  fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o750 });
  fs.mkdirSync(path.dirname(cfg.lockFile), { recursive: true, mode: 0o755 });

  const forced = process.argv.includes('--now');
  const now = new Date();
  const parts = zonedParts(now, cfg.timezone);
  const currentTime = `${parts.hour}:${parts.minute}`;

  if (!forced && !cfg.checkTimes.includes(currentTime)) return;

  const runKey = `${localDate(now, cfg.timezone)}-${currentTime}`;
  const stateFile = path.join(cfg.stateDir, `${runKey.replace(':', '-')}.done`);

  if (fs.existsSync(stateFile)) {
    safeLog(`INFO Scheduled slot ${runKey} already completed; skipping duplicate invocation`, cfg);
    return;
  }

  let lockFd;
  try {
    lockFd = fs.openSync(cfg.lockFile, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') {
      safeLog('WARN Another monitoring execution is active; skipping this invocation', cfg);
      return;
    }
    throw error;
  }

  try {
    fs.writeFileSync(lockFd, `${process.pid}\n`);
    safeLog(`INFO ${cfg.appName} started; slot=${runKey}; timezone=${cfg.timezone}`, cfg);

    let certificates;
    try {
      certificates = discoverCertificates(cfg);
      safeLog(`INFO Discovered ${certificates.length} Certbot-managed certificate configuration(s)`, cfg);
    } catch (error) {
      safeLog(`ERROR Certificate discovery failed: ${error.message}`, cfg);
      await notify(cfg, { name: 'CERTIFICATE_DISCOVERY', domains: '' }, 5,
        'DISCOVERY_FAILED', error.message);
      fs.writeFileSync(stateFile, `completed_with_discovery_error ${new Date().toISOString()}\n`, { mode: 0o600 });
      return;
    }

    if (certificates.length === 0) {
      safeLog('WARN No Certbot-managed certificates found', cfg);
      await notify(cfg, { name: 'CERTIFICATE_DISCOVERY', domains: '' }, 5,
        'NO_CERTIFICATES_FOUND', `No renewal configuration files were found in ${cfg.renewalDir}`);
    } else {
      for (const cert of certificates) {
        try {
          await monitorCertificate(cfg, cert, new Date());
        } catch (error) {
          safeLog(`ERROR Unexpected certificate processing error for ${cert.name}: ${error.stack || error.message}`, cfg);
          await notify(cfg, cert, 5, 'MONITORING_ERROR', error.stack || error.message);
        }
      }
    }

    safeLog(`INFO ${cfg.appName} completed; certificates=${certificates.length}`, cfg);
    fs.writeFileSync(stateFile, `completed ${new Date().toISOString()}\n`, { mode: 0o600 });
  } finally {
    try { fs.closeSync(lockFd); } catch (_) {}
    try { fs.unlinkSync(cfg.lockFile); } catch (_) {}
  }
}

run().catch(error => {
  const message = `[FATAL] ${error.stack || error.message}\n`;
  try {
    const logDir = process.env.LOG_DIR || '/var/log/ssl-monitor';
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, `${new Date().toISOString().slice(0, 10)}.log`), message);
  } catch (_) {}
  process.stderr.write(message);
  process.exitCode = 1;
});
