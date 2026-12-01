const modelImage = document.getElementById('modelImage');
const placeholder = '/assets/plate.png';
const cloudCacheMs = 30_000;
let currentJob = null;
let request = null;
let retryAt = 0;
let imageReady = false;
let lastCover = null;

function normalizedModelName(name) {
  return (name || '').split(/[/\\]/).pop().trim().replace(/\.(gcode\.3mf|3mf|gcode)$/i, '').toLowerCase();
}

function showImage(url) {
  modelImage.hidden = !url;
  if (url) modelImage.setAttribute('src', url);
  else modelImage.removeAttribute('src');
}

function resetJob(job) {
  request?.abort();
  request = null;
  currentJob = job;
  retryAt = 0;
  imageReady = false;
  showImage('');
}

async function fetchModelImage(job) {
  const controller = new AbortController();
  const requestedAt = Date.now();
  request = controller;
  retryAt = requestedAt + 5000;
  try {
    const response = await fetch('/login-and-fetch-image', {
      cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) return;
    const data = await response.json();
    if (currentJob !== job) return;
    if (data.imageUrl === placeholder) {
      showImage(placeholder);
      return;
    }
    // Cloud task history may lag the printer or show another printer's job.
    // A title match alone cannot confirm a new print with the same name.
    if (typeof data.imageUrl === 'string' && data.imageUrl && data.imageUrl !== 'NOTENROLLED' &&
        job.title && typeof data.modelTitle === 'string' && normalizedModelName(data.modelTitle) === job.title) {
      const priorCover = data.imageUrl === job.priorCover;
      if (priorCover) {
        const jobAge = requestedAt - job.observedAt;
        const cacheAge = Number.isFinite(data.imageAgeMs) ? data.imageAgeMs : cloudCacheMs;
        if (cacheAge >= jobAge) return;
      }
      showImage(data.imageUrl);
      // A fresh response can legitimately reuse the same image. Keep polling
      // while it is ambiguous so delayed cloud updates cannot freeze it in place.
      if (!priorCover) {
        lastCover = { key: job.key, title: job.title, url: data.imageUrl };
        imageReady = true;
      }
    }
  } catch (_) {
    // A new job can cancel the request. Temporary failures retry in place.
  } finally {
    if (request === controller) request = null;
  }
}

BBTelemetry.poll(print => {
  const job = BBGcodeJob.describe(print);
  if (print._bb_job_pending || !job.available) {
    if (currentJob) resetJob(null);
    else showImage('');
    return;
  }
  if (job.key !== currentJob?.key) {
    const title = normalizedModelName(job.name || job.file || job.url);
    const priorCover = lastCover?.key !== job.key && lastCover?.title === title ? lastCover.url : null;
    resetJob({ key: job.key, title, priorCover, observedAt: Date.now() });
  }
  if (!imageReady && !request && Date.now() >= retryAt) void fetchModelImage(currentJob);
}, {
  showStatus() {},
  onUnavailable() { resetJob(null); },
});
