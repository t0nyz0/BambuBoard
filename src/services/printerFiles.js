// Read-only implicit FTPS + bounded, validated 3MF extraction. No printer commands.
const ftp = require('basic-ftp');
const yauzl = require('yauzl');
const { Writable } = require('node:stream');
const { createHash } = require('node:crypto');
const { describe } = require('../../public/js/gcode-job');
const { archiveMiB, toolpathMiB } = require('../../public/js/gcode-limits');

const MiB = 1024 * 1024;
const FTPS_PORT = 990;
const LIMITS = { archive: archiveMiB * MiB, gcode: toolpathMiB * MiB, entries: 20000, listing: 1024 * 1024, timeout: 15000, deadline: 90000 };
class GcodeError extends Error {
  constructor(code, message, { retryable = false, status = 502, stage = 'download' } = {}) {
    super(message); Object.assign(this, { code, retryable, status, stage });
  }
}
function oversizedArchive(stage) {
  return new GcodeError('ARCHIVE_TOO_LARGE', `The sliced archive exceeds the ${archiveMiB} MiB limit.`, { stage, status: 413 });
}
function safePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\x00-\x1f\x7f\\]/.test(value)
      || value.split('/').some(s => s === '..' || s === '.')) return null;
  return value.startsWith('/') ? value : '/' + value;
}
function stem(name) { return name.replace(/(?:\.gcode\.3mf|\.3mf|\.gcode)$/i, ''); }
function normalized(name) { return stem(name).normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, ''); }
function fileDirectories(model) {
  return /H2|X2|\bH3C\b/i.test(model || '') ? ['/cache', '', '/model'] : ['', '/cache', '/model'];
}
function candidates(job, model) {
  const paths = [], names = new Set();
  const h3c = /\bH3C\b/i.test(model || '');
  const add = p => { const safe = safePath(p); if (safe && !paths.includes(safe)) paths.push(safe); };
  for (const p of [job.url, job.file]) {
    if (!/\.(?:3mf|gcode)$/i.test(p) || /(?:^|\/)Metadata\//i.test(p)) continue;
    // A bare H3C filename can be present in both /cache and the storage root.
    // Keep an explicit path first, but use the cache-first search for bare names.
    if (!h3c || p.includes('/')) {
      add(p);
      if (/^\/(?:sdcard|data)\//i.test(p)) add(p.replace(/^\/(?:sdcard|data)/i, ''));
    }
    names.add(p.split('/').pop());
  }
  if (job.name && !/[\x00-\x1f\x7f/\\]/.test(job.name)) {
    const base = stem(job.name);
    names.add(base + '.gcode.3mf'); names.add(base + '.3mf');
    // An extracted raw plate in /cache can have this specific filename.
    // Only use a plate number actually reported by the printer.
    if (job.plateKnown) names.add(base + `_plate_${job.plate}.gcode`);
    if (/\.gcode$/i.test(job.name)) names.add(job.name);
  }
  for (const name of [...names]) if (name.includes(' ')) names.add(name.replaceAll(' ', '_'));
  const dirs = fileDirectories(model);
  for (const dir of dirs) for (const name of names) add(`${dir}/${name}`);
  return { paths: paths.slice(0, 36), dirs, names };
}
function validateGcode(data) {
  let readable = false;
  for (let offset = 0; offset < data.length && !readable; offset += 65536) {
    readable = /^(?:N\d+\s+)?(?:G0?[0123]|G9[012]|M8[23])(?:\s|$)/im.test(data.subarray(Math.max(0, offset - 64), offset + 65536).toString('utf8'));
  }
  if (!data.length || data.includes(0) || !readable) {
    throw new GcodeError('GCODE_INVALID', 'The downloaded file does not contain readable G-code.', { stage: 'validate' });
  }
  return data;
}
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function cancelledTransfer() {
  return new GcodeError('JOB_CHANGED', 'This toolpath transfer was canceled or superseded.', { status: 409, retryable: true });
}

async function extractPlateGcode(buffer, { plate = 1, plateKnown = true, onEvent = () => {}, limits = LIMITS, signal } = {}) {
  const check = () => { if (signal?.aborted) throw cancelledTransfer(); };
  check();
  if (!Buffer.isBuffer(buffer)) {
    throw new GcodeError('GCODE_INVALID', 'The downloaded file does not contain readable G-code.', { stage: 'validate' });
  }
  const oversizedToolpath = (bytes, stage) => {
    const size = (bytes / MiB).toFixed(2);
    return new GcodeError('FILE_TOO_LARGE', `The unpacked G-code is ${size} MiB and exceeds the ${toolpathMiB} MiB preview limit. Open this plate in Bambu Studio.`, { stage, status: 413 });
  };
  if (buffer.subarray(0, 2).toString() !== 'PK') {
    if (buffer.length > limits.gcode) throw oversizedToolpath(buffer.length, 'validate');
    return validateGcode(buffer);
  }
  if (buffer.length > limits.archive) throw oversizedArchive('validate');
  const invalidArchive = () => new GcodeError('ARCHIVE_INVALID', 'The sliced archive is damaged or unsupported. Re-export the exact sliced plate.', { stage: 'extract' });
  const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false }, (err, value) => err ? reject(invalidArchive()) : resolve(value)));
  try {
    const entries = await new Promise((resolve, reject) => {
      const found = [];
      const onEntry = entry => {
        if (signal?.aborted) return fail(cancelledTransfer());
        found.push(entry);
        if (found.length > limits.entries) return fail(new GcodeError('ARCHIVE_LIMIT', 'This archive contains too many entries.', { stage: 'extract' }));
        zip.readEntry();
      };
      const done = () => { cleanup(); resolve(found); };
      const fail = err => { cleanup(); reject(err); };
      function cleanup() { zip.removeListener('entry', onEntry); zip.removeListener('end', done); zip.removeListener('error', fail); }
      zip.on('entry', onEntry); zip.once('end', done); zip.once('error', fail); zip.readEntry();
    });
    const toolpaths = entries.filter(e => /^Metadata\/plate_\d+\.gcode$/i.test(e.fileName));
    let chosen = toolpaths.find(e => e.fileName.toLowerCase() === `metadata/plate_${plate}.gcode`);
    if (!plateKnown && toolpaths.length === 1) chosen = toolpaths[0];
    if (!plateKnown && toolpaths.length > 1) throw new GcodeError('PLATE_AMBIGUOUS', 'The printer has not identified its plate and the archive has multiple plates.', { stage: 'extract', retryable: true });
    if (!chosen) {
      const available = toolpaths.map(e => Number(e.fileName.match(/plate_(\d+)/i)[1])).sort((a, b) => a - b);
      throw new GcodeError('PLATE_NOT_FOUND', available.length
        ? `Plate ${plate} is absent; available plates: ${available.join(', ')}. The viewer will not substitute another plate.`
        : 'The 3MF has no sliced plate G-code. Export a sliced plate from Bambu Studio.', { stage: 'extract' });
    }
    if (toolpaths.filter(entry => entry.fileName.toLowerCase() === chosen.fileName.toLowerCase()).length > 1) throw new GcodeError('PLATE_AMBIGUOUS', 'The sliced archive contains duplicate toolpaths for the selected plate.', { stage: 'extract' });
    const read = (entry, max, oversized) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(cancelledTransfer());
      if (entry.generalPurposeBitFlag & 1) return reject(new GcodeError('ARCHIVE_ENCRYPTED', 'The sliced plate archive contains an encrypted entry.', { stage: 'extract' }));
      if (entry.uncompressedSize > max) return reject(oversized(entry.uncompressedSize));
      zip.openReadStream(entry, (err, stream) => {
        if (err) return reject(err);
        if (signal?.aborted) { stream.destroy(); return reject(cancelledTransfer()); }
        // Hold only one uncompressed copy, even for the largest permitted plate.
        const data = Buffer.allocUnsafe(entry.uncompressedSize);
        const corruptEntry = () => new GcodeError('FILE_CORRUPT', 'The sliced archive failed its length/CRC integrity check.', { stage: 'validate', retryable: true });
        let count = 0, crc = -1;
        const abort = () => stream.destroy(cancelledTransfer());
        const cleanup = () => signal?.removeEventListener('abort', abort);
        signal?.addEventListener('abort', abort, { once: true });
        stream.on('data', chunk => {
          if (count + chunk.length > data.length) return stream.destroy(corruptEntry());
          chunk.copy(data, count);
          for (let index = 0; index < chunk.length; index++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ chunk[index]) & 255];
          count += chunk.length;
          if (entry === chosen) onEvent({ stage: 'extract', result: 'progress', bytes: count, expectedBytes: data.length });
        });
        stream.once('error', error => { cleanup(); reject(error); });
        stream.once('end', () => {
          cleanup();
          if (count !== data.length || ((crc ^ -1) >>> 0) !== entry.crc32) return reject(corruptEntry());
          resolve(data);
        });
      });
    });
    const data = await read(chosen, limits.gcode, bytes => oversizedToolpath(bytes, 'extract'));
    check();
    const checksum = entries.find(e => e.fileName.toLowerCase() === chosen.fileName.toLowerCase() + '.md5');
    if (checksum) {
      const expected = (await read(checksum, 128, () => new GcodeError('ARCHIVE_INVALID', 'The sliced archive has an oversized plate checksum. Re-export the exact sliced plate.', { stage: 'extract' }))).toString('ascii').trim();
      const hash = createHash('md5');
      for (let offset = 0; offset < data.length; offset += MiB) {
        check();
        hash.update(data.subarray(offset, offset + MiB));
        await new Promise(resolve => setImmediate(resolve));
      }
      check();
      if (!/^[a-f\d]{32}$/i.test(expected) || hash.digest('hex') !== expected.toLowerCase()) {
        throw new GcodeError('FILE_CORRUPT', 'The plate G-code does not match its slicer MD5 checksum.', { stage: 'validate', retryable: true });
      }
    }
    onEvent({ stage: 'extract', result: 'ok', entry: chosen.fileName, bytes: data.length, checksum: checksum ? 'CRC32 + MD5' : 'CRC32' });
    return validateGcode(data);
  } catch (err) {
    throw err instanceof GcodeError ? err : invalidArchive();
  } finally { zip.close(); }
}
function transportError(err, stage) {
  if (err instanceof GcodeError) return err;
  const code = String(err?.code || '');
  if (code === '530') return new GcodeError('FTPS_AUTH', 'Printer file login failed (530). Check the current LAN access code in Setup.', { stage });
  if (code === '550') return new GcodeError('FILE_NOT_FOUND', 'The printer did not expose that file (550).', { stage, retryable: true });
  if (code === 'ENOENT' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new GcodeError('FTPS_DNS', 'The printer hostname could not be resolved. Check its address in Setup.', { stage, retryable: true });
  if (code === 'ECONNREFUSED') return new GcodeError('FTPS_REFUSED', 'The printer refused FTPS on port 990. Check LAN file access, printer mode and firewall rules.', { stage, retryable: true });
  if (/TLS|SSL|CERT|EPROTO/i.test(code + ' ' + (err?.message || ''))) return new GcodeError('FTPS_TLS', 'The printer FTPS TLS handshake failed. TLS 1.2 and protected data transfer were used.', { stage, retryable: true });
  if (/timeout|timed out/i.test(err?.message || '') || code === 'ETIMEDOUT') return new GcodeError('FTPS_TIMEOUT', `Printer file transfer timed out during ${stage}. Check port 990 and passive data ports between BambuBoard and the printer.`, { stage, retryable: true });
  return new GcodeError('FTPS_TRANSFER', `Printer file transfer failed during ${stage}${code ? ` (${code.replace(/[^\w-]/g, '').slice(0, 30)})` : ''}. Check the diagnostic log.`, { stage, retryable: true });
}

function fileClient({ timeout, listing }) {
  const client = new ftp.Client(timeout, { maxListingBytes: listing });
  client.ftp.verbose = false;
  return client;
}

function openPrinterFiles(client, { host, port, accessCode }) {
  return client.access({ host, port, user: 'bblp', password: accessCode, secure: 'implicit', secureOptions: {
    rejectUnauthorized: false, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
  } });
}

function listUnavailable() {
  return new GcodeError('FTPS_LIST_UNAVAILABLE', 'Secure sign-in passed, but BambuBoard could not list files. Check printer storage, local file access, and passive FTP ports.', { stage: 'list' });
}

function probeTimeout(stage) {
  const message = stage === 'list' ? 'Secure sign-in passed, but the file listing timed out. Check access to the printer’s passive FTP ports.'
    : 'The printer did not respond in time. Check the saved address and local file access.';
  return new GcodeError('FTPS_TIMEOUT', message, { stage, status: 504 });
}

async function probePrinterFiles({ host, port = FTPS_PORT, accessCode, model, timeout = 5000, deadline = 10000 }) {
  const client = fileClient({ timeout, listing: LIMITS.listing });
  let stage = 'connect';
  let timer;
  async function check() {
    await openPrinterFiles(client, { host, port, accessCode });
    stage = 'list';
    for (const directory of fileDirectories(model)) {
      try {
        await client.list(directory || '/');
        return;
      } catch (err) {
        if (Number(err.code) !== 550) throw err;
      }
    }
    throw listUnavailable();
  }
  try {
    const deadlineHit = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(probeTimeout(stage)), deadline);
    });
    await Promise.race([check(), deadlineHit]);
  } catch (err) {
    if (err instanceof GcodeError) throw err;
    // A temporary FTP reply alone does not establish that the printer is busy.
    const code = String(err?.code || '');
    const reply = String(err?.message || '').replace(/^\d{3}[\s-]+/, '');
    const reportsBusy = /^(?:(?:the )?(?:printer(?: file access)?|file access|server|device) (?:is )?)?busy\b/i.test(reply)
      || /^(?:(?:another|a) )?(?:file )?(?:transfer|operation) (?:is )?in progress\b/i.test(reply);
    if (/^4\d\d$/.test(code) && reportsBusy) {
      throw new GcodeError('FTPS_BUSY', 'The printer reports that file access is busy. Try again when the current operation finishes.', { stage, status: 503 });
    }
    const error = transportError(err, stage);
    if (stage === 'list' && ['FTPS_REFUSED', 'FTPS_AUTH'].includes(error.code)) throw listUnavailable();
    if (error.code === 'FTPS_TIMEOUT') throw probeTimeout(stage);
    if (['FTPS_DNS', 'FTPS_REFUSED', 'FTPS_AUTH', 'FTPS_TLS'].includes(error.code)) throw error;
    if (['ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'ECONNRESET', 'ECONNABORTED'].includes(code)) {
      throw new GcodeError('FTPS_NETWORK', 'The printer file connection was unreachable or dropped. Check local network access to the saved printer.', { stage });
    }
    if (stage === 'list') throw listUnavailable();
    throw new GcodeError('FTPS_TRANSFER', 'The printer did not establish secure file access. Check that LAN file access is available on the printer.', { stage });
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

async function fetchPlateGcode(options) {
  const { host, port = FTPS_PORT, accessCode, model, signal, onEvent = () => {}, limits = LIMITS } = options;
  const job = options.job || describe({ subtask_name: options.subtaskName, plate_idx: options.plateIdx });
  if (job.calibration) throw new GcodeError('CALIBRATING', 'The printer’s built-in calibration has no toolpath preview.', { status: 409, stage: 'telemetry' });
  const plan = candidates(job, model);
  let client, stage = 'connect', expired = false;
  const abort = () => client?.close();
  let remaining = limits.deadline, lookupStarted, deadline;
  function startLookup() {
    lookupStarted = Date.now();
    deadline = setTimeout(() => { expired = true; abort(); }, remaining);
  }
  function pauseLookup() {
    clearTimeout(deadline);
    remaining = Math.max(0, remaining - (Date.now() - lookupStarted));
  }
  startLookup();
  signal?.addEventListener('abort', abort);
  const event = data => onEvent({ ...data, stage: data.stage || stage });
  const check = () => {
    if (signal?.aborted) throw cancelledTransfer();
    if (expired) throw new GcodeError('FTPS_TIMEOUT', 'Finding the file on the printer took too long. Check file access and retry.', { retryable: true, stage });
  };
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      check();
      client = fileClient(limits);
      try {
        stage = 'connect'; event({ result: 'start', attempt, port, tls: 'TLSv1.2', data: 'protected', passive: 'EPSV with PASV fallback' });
        await openPrinterFiles(client, { host, port, accessCode });
        // basic-ftp reuses the control TLS session on its protected data channel.
        event({ result: 'ok', protocol: client.ftp.socket.getProtocol?.() });
        const tried = new Set();
        const download = async remote => {
          check(); stage = 'size'; tried.add(remote);
          let size;
          try { size = await client.size(remote); }
          catch (err) { if (![500, 502, 504].includes(Number(err.code))) throw err; }
          const raw = /\.gcode$/i.test(remote);
          const maxBytes = raw ? limits.gcode : limits.archive;
          const tooLarge = () => raw
            ? new GcodeError('FILE_TOO_LARGE', `The G-code file exceeds the ${toolpathMiB} MiB download limit. Open this plate in Bambu Studio.`, { stage, status: 413 })
            : oversizedArchive(stage);
          if (size > maxBytes) throw tooLarge();
          stage = 'download'; event({ result: 'start', path: remote, expectedBytes: size });
          const expected = Number.isSafeInteger(size) && size > 0 ? Buffer.allocUnsafe(size) : null;
          const chunks = [];
          const incomplete = () => new GcodeError('FILE_TRUNCATED', 'The printer returned an empty or incomplete sliced file.', { retryable: true, stage });
          let count = 0;
          const sink = new Writable({ write(chunk, _enc, callback) {
            if (count + chunk.length > maxBytes) return callback(tooLarge());
            if (expected && count + chunk.length > expected.length) return callback(incomplete());
            if (expected) chunk.copy(expected, count);
            else chunks.push(chunk);
            count += chunk.length;
            event({ result: 'progress', bytes: count, expectedBytes: size });
            callback();
          } });
          // The socket has an idle timeout. An actively transferring file can
          // exceed the separate deadline for locating it without being stalled.
          pauseLookup();
          try {
            await client.downloadTo(sink, remote); check();
            if (!count || (size != null && count !== size)) throw incomplete();
            stage = 'extract';
            event({ result: 'start' });
            const data = await extractPlateGcode(expected || Buffer.concat(chunks, count), { plate: job.plate, plateKnown: job.plateKnown, onEvent: event, limits, signal });
            check();
            event({ stage: 'download', result: 'ok', path: remote, bytes: data.length });
            return data;
          } finally { startLookup(); }
        };
        let extractionFailure;
        const tryPath = async remote => {
          try { return await download(remote); }
          catch (err) {
            const failure = transportError(err, stage);
            event({ result: 'failed', path: remote, code: failure.code });
            if (failure.code === 'FILE_NOT_FOUND') return null;
            // An unsliced .3mf / wrong plate can coexist with the sliced copy.
            if (['PLATE_NOT_FOUND', 'PLATE_AMBIGUOUS', 'GCODE_INVALID'].includes(failure.code)) { extractionFailure = failure; return null; }
            throw failure;
          }
        };
        for (const remote of plan.paths) { const result = await tryPath(remote); if (result) return result; }
        // Only exact/normalized job-name matches. Never pick the newest/random
        // archive from a printer: it could show an entirely different print.
        for (const dir of plan.dirs) {
          check(); stage = 'list';
          let files;
          try { files = await client.list(dir || '/'); }
          catch (err) { const failure = transportError(err, stage); event({ result: 'failed', directory: dir || '/', code: failure.code }); if (failure.code === 'FILE_NOT_FOUND') continue; throw failure; }
          const targets = new Set([...plan.names].map(normalized));
          const matches = new Set(files.filter(f => f.isFile && /\.(?:3mf|gcode)$/i.test(f.name) && targets.has(normalized(f.name)) && safePath(f.name) && !f.name.includes('/'))
            .map(f => `${dir}/${f.name}`).filter(remote => !tried.has(remote)));
          event({ result: 'ok', directory: dir || '/', entries: files.length, matches: matches.size });
          if (matches.size > 1) throw new GcodeError('FILE_AMBIGUOUS', 'Several printer files match this job. Load the exact sliced file manually.', { stage });
          for (const remote of matches) {
            const result = await tryPath(remote); if (result) return result;
          }
        }
        if (extractionFailure) throw extractionFailure;
        throw new GcodeError('FILE_NOT_FOUND', 'The active print file is not available in the printer FTPS root, /cache or /model. Cloud/profile names may differ from filenames; some firmware keeps jobs in inaccessible internal storage. Load the exact sliced .3mf or .gcode, or send it to external printer storage from Bambu Studio.', { retryable: true, stage: 'discovery' });
      } catch (err) {
        check();
        const failure = transportError(err, stage);
        event({ result: 'failed', code: failure.code, attempt });
        // Retry a failed connection/transfer once using a fresh TLS session.
        // Missing files and login errors do not trigger another folder sweep.
        if (attempt === 2 || !['FTPS_TIMEOUT', 'FTPS_TRANSFER', 'FTPS_TLS', 'FILE_TRUNCATED', 'FILE_CORRUPT'].includes(failure.code)) throw failure;
      } finally { client.close(); }
    }
  } catch (err) {
    if (err instanceof GcodeError) throw err;
    throw new GcodeError('ARCHIVE_INVALID', 'The sliced archive is damaged or unsupported. Re-export the exact sliced plate.', { stage: 'extract' });
  } finally { clearTimeout(deadline); signal?.removeEventListener('abort', abort); client?.close(); }
}
module.exports = { fetchPlateGcode, probePrinterFiles, extractPlateGcode, GcodeError, LIMITS, describe, safePath };
