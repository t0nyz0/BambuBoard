const path = require('path');
const fs = require('fs');
const express = require('express');

const configMod = require('./config');
const { createPrinterClient } = require('./mqtt');
const { buildApiRouter } = require('./routes/api');
const { buildPagesRouter } = require('./routes/pages');
const { buildAuthRouter } = require('./routes/auth');
const { buildObsSceneRouter } = require('./routes/obsScene');
const { buildVideoRouter } = require('./routes/video');
const { buildStreamRouter } = require('./routes/stream');
const { buildGcodeRouter } = require('./routes/gcode');
const { sameOrigin } = require('./lib/requestOrigin');
const { samePrinterConnection } = require('./lib/printerConnection');
const { checkContainerData } = require('./lib/containerData');
const { publicTelemetry } = require('./lib/cameraTelemetry');
const { createNoteStore } = require('./lib/noteStore');
const { calibrationStatus } = require('../public/js/gcode-job');
const { reading } = require('../public/widgets/_telemetry');

const ROOT = path.resolve(__dirname, '..');
const paths = {
  root: ROOT,
  views: path.join(ROOT, 'views'),
  public: path.join(ROOT, 'public'),
  data: configMod.DATA_DIR,
};
const DATA_FILE = path.join(paths.data, 'data.json');
const noteStore = createNoteStore(paths.data);

if (process.env.BAMBUBOARD_CONTAINER === '1') {
  try { checkContainerData(paths.data); } catch (error) {
    console.error(`BambuBoard cannot read or write Docker data at ${paths.data} (UID ${process.getuid()}).`);
    console.error('For an existing volume, follow the Docker upgrade instructions in README.md before restarting.');
    throw error;
  }
}

let config = configMod.load();
function getConfig() { return config; }
let configWrites = Promise.resolve();
function saveConfig(update, options) {
  const operation = configWrites.then(async () => {
    const next = update(config);
    if (next !== config) {
      await configMod.save(next, config, options);
      config = next;
    }
  });
  configWrites = operation.catch(() => {});
  return operation;
}

function log(...args) { if (config.BambuBoard_logging) console.log('[bambuboard]', ...args); }

// When MQTT auto-detects a different printer model than what's in config,
// persist the new value so /api/status surfaces it correctly and so widget
// cap-gating (PRINTER_CAPS) reflects reality. We only update `printer.type`;
// the user's name/url/serialNumber/accessCode are left alone.
async function onPrinterDetected(source, configured, { type, model }) {
  let changed = false;
  await saveConfig(current => {
    if (!type || configMod.needsRecovery() || source !== printer ||
        !samePrinterConnection(current.printer, configured) || current.printer.accessCode !== configured.accessCode) return current;
    const previous = current.printer;
    if (previous.type === type && previous.model === model && previous.detectedFrom === 'mqtt') return current;
    changed = true;
    return { ...current, printer: { ...previous, type, model, detectedFrom: 'mqtt' } };
  });
  if (changed) console.log(`[bambuboard] saved auto-detected printer type: ${model} → ${type}`);
}

function configuredPrinter(settings) {
  const source = createPrinterClient({
    printer: settings,
    dataPath: DATA_FILE,
    log,
    onPrinterDetected: detected => onPrinterDetected(source, settings, detected),
    noteStore,
  });
  return source;
}

let printer = configuredPrinter(config.printer);

function reloadPrinter() {
  try { printer.stop(); } catch (_) {}
  printer = configuredPrinter(config.printer);
  printer.connect();
  console.log(`[bambuboard] reloaded printer client for ${config.printer.name} (${config.printer.type})`);
}

function getStatus() {
  return {
    connection: printer.status,
    telemetryConnection: printer.telemetryConnection,
    lastUpdate: printer.lastUpdate,
    lastTelemetryUpdate: printer.lastTelemetryUpdate,
    detectedType: printer.detectedType,
    detectedModel: printer.detectedModel,
  };
}

const app = express();
app.use((req, res, next) => {
  // WebSocket handlers close policy violations with a WebSocket status code.
  if (req.ws || sameOrigin(req)) return next();
  res.status(403).json({ error: { code: 'ORIGIN', message: 'Open BambuBoard from its configured address.' } });
});
app.use(express.json({ limit: '5mb' }));
process.env.UV_THREADPOOL_SIZE = 128;

// Static asset mounts (these come BEFORE the page router so /css/foo.css etc. resolve)
app.use('/css',     express.static(path.join(paths.public, 'css')));
app.use('/js',      express.static(path.join(paths.public, 'js')));
app.get('/assets/js/jquery-3.6.0.min.js', (req, res) => res.redirect(301, '/assets/js/jquery.min.js'));
app.use('/assets',  express.static(path.join(paths.public, 'assets')));
app.use('/widgets', express.static(path.join(paths.public, 'widgets')));
app.use('/vendor',  express.static(path.join(paths.public, 'vendor')));

// /data.json — backed by data/data.json (kept at root path for OBS widget compatibility)
app.get('/data.json', async (_req, res) => {
  // Keep the saved snapshot for legacy consumers. Current widgets also use
  // this response header to distinguish a disconnect from a quiet printer.
  res.set('X-BambuBoard-Printer-Connection', printer.telemetryConnection);
  res.set('Cache-Control', 'no-cache');
  let snapshot = {};
  try {
    // Older installations may still have raw camera endpoints on disk.
    snapshot = publicTelemetry(JSON.parse(await fs.promises.readFile(DATA_FILE, 'utf8')));
  } catch (_) { /* Keep an empty snapshot until telemetry is available. */ }
  res.json(snapshot);
});

const cloud = buildAuthRouter({ getConfig, saveConfig, paths });
app.use('/api', buildApiRouter({ getConfig, saveConfig, reloadPrinter, retryPrinter: () => printer.connect(), getStatus,
  getCloudStatus: cloud.status, noteStore, paths }));
app.use('/api/obs', buildObsSceneRouter({ paths, getConfig }));
const gcodeRoutes = buildGcodeRouter({ getConfig, paths, getTelemetryConnection: () => printer.telemetryConnection });
app.use('/api/gcode', gcodeRoutes.router);
app.use('/', cloud.router);

// Legacy /note endpoints — used by the notes widget (public/widgets/notes/*.html).
// The widget expects { content: string } shape; the new /api/note returns
// { text, manual, updatedAt }. Map between the two so existing widget HTML
// doesn't need editing (and keeps OBS scene URLs stable).
const fsp = fs.promises;
app.get('/note', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const note = await noteStore.read();
    if (!note.manual && printer.telemetryConnection === 'online') {
      // A built-in job has no model. Display its state without saving it as
      // a print note or altering a manually set footer.
      let currentPrint;
      try {
        const snapshot = JSON.parse(await fsp.readFile(DATA_FILE, 'utf-8'));
        currentPrint = reading(snapshot, { connection: printer.telemetryConnection }).print;
      } catch (_) {}
      const status = calibrationStatus(currentPrint);
      if (status) return res.json({ content: status });
    }
    res.json({ content: note.text });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.put('/note', async (req, res) => {
  try {
    const content = (req.body && typeof req.body.content === 'string') ? req.body.content
                  : (req.body && typeof req.body.text === 'string')    ? req.body.text
                  : '';
    await noteStore.write(content);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Legacy widget endpoints — multiple OBS browser-source widgets fetch these
// directly. Keep them here so we don't have to edit every widget HTML/JS.
app.get('/version', (req, res) => {
  res.json({ version: require('../package.json').version });
});

app.get('/settings', (req, res) => {
  // Several widgets read this and just check the temperature unit string.
  // Return a flat shape that's compatible: c.BambuBoard_tempSetting is what
  // the widgets look for.
  // Migration: older configs saved "C" / "F"; widgets check for the spelled-
  // out strings. Normalize on read so stale configs don't silently fall
  // through to "Both" behavior.
  res.json(configMod.publicSnapshot(getConfig()));
});

app.get('/preference-fan-icons', (req, res) => {
  res.json(getConfig().BambuBoard_displayFanIcons !== false);
});
app.get('/preference-fan-percentages', (req, res) => {
  res.json(!!getConfig().BambuBoard_displayFanPercentages);
});

app.get('/status', (req, res) => {
  // Some widgets (e.g. profile-info) check this. Mirror /api/status but at
  // the legacy path.
  const c = getConfig();
  res.json({
    connection: printer.status,
    lastUpdate: printer.lastUpdate,
    printer: { name: c.printer.name, type: c.printer.type },
  });
});

// /profile-info is handled by the auth router (mounted above) — it fetches
// real MakerWorld profile data when cloud auth is enabled and signed in.

// RTSP video relay — must be mounted before the page router catch-all.
// Uses express-ws under the hood, so this augments the app with ws() support.
const videoRoutes = buildVideoRouter({ app, getConfig, dataPath: DATA_FILE, getCameraTelemetry: () => printer.cameraTelemetry });

// YouTube/RTMP stream relay — registered after the video relay so express-ws
// is already applied to the app.
const streamRoutes = buildStreamRouter({ app, paths });

app.use('/', buildPagesRouter({ paths, getConfig }));

// Fallback for unknown routes → hub
app.use((req, res) => {
  if (req.method === 'GET' && req.accepts('html')) return res.redirect('/');
  res.status(404).json({ error: 'not found' });
});

const port = process.env.PORT || config.BambuBoard_httpPort || 8080;
app.listen(port, '0.0.0.0', () => {
  console.log(`╔════════════════════════════════════════════════════╗`);
  console.log(`║  BambuBoard v${require('../package.json').version}                              ║`);
  console.log(`║  Listening on http://0.0.0.0:${port}                  ║`);
  console.log(`║  Printer: ${(config.printer.name || '?').padEnd(40)} ║`);
  console.log(`║  Type: ${(config.printer.type || '?').padEnd(43)} ║`);
  console.log(`╚════════════════════════════════════════════════════╝`);
  if (configMod.isFirstRun(config)) {
    console.log('First-run: open the URL above and the setup wizard will appear.');
  }
  printer.connect();
});

// Graceful shutdown
let shuttingDown = false;
['SIGINT', 'SIGTERM'].forEach(sig => process.on(sig, async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[bambuboard] received ${sig}, shutting down`);
  try { printer.stop(); } catch (_) {}
  const deadline = setTimeout(() => { videoRoutes.forceStop(); streamRoutes.forceStop(); process.exit(0); }, 10000);
  deadline.unref();
  await Promise.allSettled([configWrites, cloud.stop(), noteStore.stop(), gcodeRoutes.stop(), streamRoutes.stop(), videoRoutes.stop()]);
  process.exit(0);
}));
