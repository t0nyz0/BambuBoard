const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function createNoteStore(dataDir) {
  const notePath = path.join(dataDir, 'note.json');
  let writes = Promise.resolve();

  async function read() {
    const raw = await fs.readFile(notePath, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
      return {};
    });
    const text = typeof raw?.text === 'string' ? raw.text : typeof raw?.content === 'string' ? raw.content : '';
    return { text, manual: !!raw?.manual, updatedAt: raw?.updatedAt || null };
  }

  function write(text, manual, automatic = false) {
    const operation = writes.then(async () => {
      if (automatic) {
        const current = await read().catch(error => {
          if (!(error instanceof SyntaxError)) throw error;
          // Older versions could leave a partial file after an interrupted write.
          return null;
        });
        if (current?.manual) return false;
        if (current?.text === text) return true;
      }
      const temporary = notePath + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, JSON.stringify({ text, manual, updatedAt: Date.now() }), { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, notePath);
        return true;
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    });
    writes = operation.catch(() => {});
    return operation;
  }

  return {
    read,
    write: (text, manual = true) => write(text, manual),
    autoUpdate: text => write(text, false, true),
    stop: () => writes,
  };
}

module.exports = { createNoteStore };
