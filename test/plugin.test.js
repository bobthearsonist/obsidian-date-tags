const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

class TFile {
  constructor(path, { size = 0, ctime = Date.now(), mtime = ctime } = {}) {
    this.path = path;
    this.extension = path.split('.').pop();
    this.stat = { size, ctime, mtime };
  }
}

const obsidian = {
  Plugin: class {
    addSettingTab() {}
    addCommand() {}
    registerEvent() {}
    register() {}
    async loadData() {
      return { enableIdleUpdate: false };
    }
  },
  PluginSettingTab: class {},
  Setting: class {},
  Notice: class {},
  TFile,
};
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'obsidian' ? obsidian : load.call(this, request, ...rest);
};
const DateTagsPlugin = require('../main.source');
Module._load = load;

async function setup(t, { runCli = async () => 'ok' } = {}) {
  const handlers = {};
  const files = new Map();
  const frontmatter = {};
  const writes = [];
  const state = { active: null };
  const on = (name, handler) => {
    handlers[name] = handler;
  };

  const plugin = new DateTagsPlugin();
  plugin.app = {
    workspace: {
      on,
      onLayoutReady: (ready) => ready(),
      getActiveFile: () => state.active,
    },
    vault: { on, getAbstractFileByPath: (path) => files.get(path) },
    plugins: { plugins: {} },
    fileManager: {
      async processFrontMatter(file, update) {
        const before = JSON.stringify(frontmatter[file.path]);
        update((frontmatter[file.path] ||= {}));
        if (JSON.stringify(frontmatter[file.path]) !== before) {
          writes.push(file.path);
        }
      },
    },
  };

  const previousWindow = global.window;
  global.window = { handleCli: runCli };
  t.after(() => {
    global.window = previousWindow;
  });
  await plugin.onload();

  return {
    plugin,
    handlers,
    state,
    writes,
    frontmatter,
    addFile(path, stat) {
      const file = new TFile(path, stat);
      files.set(path, file);
      return file;
    },
  };
}

test('stamps an empty note on creation', async (t) => {
  const ctx = await setup(t);
  await ctx.handlers.create(ctx.addFile('notes/new.md'));

  const result = ctx.frontmatter['notes/new.md'];
  assert.ok(result.created);
  assert.ok(result.modified);
  assert.equal(result.type, 'note');
  assert.equal(result.tags.length, 1);
});

test('stamps an empty note again when content written later replaced the stamp', async (t) => {
  const ctx = await setup(t);
  const created = ctx.handlers.create(ctx.addFile('notes/captured.md'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(ctx.writes, ['notes/captured.md']);
  ctx.frontmatter['notes/captured.md'] = {};
  await created;

  assert.ok(ctx.frontmatter['notes/captured.md'].created);
});

test('leaves a note that another program writes unchanged', async (t) => {
  const ctx = await setup(t);
  await ctx.handlers.create(ctx.addFile('notes/written.md', { size: 120 }));
  assert.deepEqual(ctx.writes, []);
});

test('leaves a note written on another device unchanged, even if empty or opened', async (t) => {
  const ctx = await setup(t);
  const now = Date.now();
  await ctx.handlers.create(ctx.addFile('notes/empty.md', { ctime: now - 3000 }));
  await ctx.handlers.create(ctx.addFile('notes/clock-ahead.md', { ctime: now + 60000 }));

  const opened = ctx.addFile('notes/opened.md', { size: 120, ctime: now - 3000 });
  await ctx.handlers.create(opened);
  await ctx.handlers['file-open'](opened);

  assert.deepEqual(ctx.writes, []);
});

test('counts typing as an edit, but not the reload of an open note', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const ctx = await setup(t);
  const file = ctx.addFile('notes/open.md', { size: 120, ctime: Date.now() - 60000 });

  await ctx.handlers.modify(file);
  ctx.handlers['editor-change']({}, { file });
  t.mock.timers.tick(6000);
  await ctx.handlers.modify(file);
  assert.deepEqual(ctx.writes, []);

  t.mock.timers.tick(1000);
  ctx.handlers['editor-change']({}, { file });
  t.mock.timers.tick(6000);
  await ctx.handlers.modify(file);
  assert.deepEqual(ctx.writes, ['notes/open.md']);
});

test('stamps a note with content when it is open or opens right after creation', async (t) => {
  const ctx = await setup(t);
  const open = ctx.addFile('notes/open.md', { size: 40 });
  ctx.state.active = open;
  await ctx.handlers.create(open);

  const templated = ctx.addFile('notes/daily.md', { size: 40 });
  await ctx.handlers.create(templated);
  assert.deepEqual(ctx.writes, ['notes/open.md']);
  await ctx.handlers['file-open'](templated);
  await ctx.handlers['file-open'](templated);

  assert.deepEqual(ctx.writes, ['notes/open.md', 'notes/daily.md']);
});

test('does not stamp a note from another program that is opened later', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const ctx = await setup(t);
  const file = ctx.addFile('notes/synced.md', { size: 120 });
  await ctx.handlers.create(file);
  t.mock.timers.tick(2001);
  await ctx.handlers['file-open'](file);
  await ctx.handlers['file-open'](null);
  assert.deepEqual(ctx.writes, []);
});

test('fills in creation fields at the first edit, from the file creation time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 5, 13, 0, 0) });
  const ctx = await setup(t);
  const file = ctx.addFile('notes/synced.md', {
    size: 120,
    ctime: new Date(2026, 10, 3, 9, 30, 0).getTime(),
  });
  await ctx.handlers.create(file);

  ctx.handlers['editor-change']({}, { file });
  t.mock.timers.tick(6000);
  await ctx.handlers.modify(file);

  assert.deepEqual(ctx.frontmatter['notes/synced.md'], {
    created: '2026-11-03 09:30:00',
    type: 'note',
    modified: '2026-11-05 13:00:06',
    tags: ['date/2026/11/03', 'date/2026/11/05'],
  });
});

test('separates CLI edits from sync writes that arrive during a command', async (t) => {
  let ctx;
  const runCli = async () => {
    const now = Date.now();
    const old = { size: 120, ctime: now - 60000, mtime: now - 5000 };
    await ctx.handlers.create(ctx.addFile('notes/synced-new.md', old));
    await ctx.handlers.modify(ctx.addFile('notes/synced-edit.md', old));
    await ctx.handlers.create(ctx.addFile('notes/cli-new.md', { size: 20 }));
    await ctx.handlers.modify(
      ctx.addFile('notes/cli-edit.md', { size: 20, ctime: now - 60000, mtime: now })
    );
    return 'ok';
  };
  ctx = await setup(t, { runCli });

  await global.window.handleCli(['eval']);

  assert.deepEqual(ctx.writes, ['notes/cli-new.md', 'notes/cli-edit.md']);
  assert.ok(ctx.frontmatter['notes/cli-new.md'].created);
});

test('tags edits that another plugin reports, and only those', async (t) => {
  const ctx = await setup(t);
  const old = { size: 20, ctime: Date.now() - 60000, mtime: Date.now() };
  for (const path of ['notes/a.md', 'notes/b.md', 'notes/other.md', 'Templates/t.md']) {
    ctx.addFile(path, old);
  }

  // Reported together, without waiting for each other.
  const tagged = await Promise.all([
    ctx.plugin.api.tagEdits(['notes/a.md', 'Templates/t.md', 'notes/missing.md']),
    ctx.plugin.api.tagEdits('notes/b.md'),
  ]);

  assert.deepEqual(tagged, [['notes/a.md'], ['notes/b.md']]);
  assert.deepEqual(ctx.writes, ['notes/a.md', 'notes/b.md']);
  assert.equal(ctx.frontmatter['notes/a.md'].tags.length, 1);
});

test('leaves a reported note the user is typing in to the idle checks', async (t) => {
  const ctx = await setup(t);
  const file = ctx.addFile('notes/open.md', { size: 20, ctime: Date.now() - 60000 });
  ctx.state.active = file;
  ctx.handlers['editor-change']({}, { file });

  assert.deepEqual(await ctx.plugin.api.tagEdits([file.path]), []);
  assert.deepEqual(ctx.writes, []);
});

test('waits for a stamp in progress before tagging a reported note', async (t) => {
  const ctx = await setup(t);
  ctx.addFile('notes/a.md', { size: 20, ctime: Date.now() - 60000 });
  ctx.plugin.processor.isModifying = true;
  setTimeout(() => (ctx.plugin.processor.isModifying = false), 80);
  assert.deepEqual(await ctx.plugin.api.tagEdits(['notes/a.md']), ['notes/a.md']);
});

test('does not keep retrying a reported note that cannot be stamped', async (t) => {
  const ctx = await setup(t);
  ctx.addFile('notes/broken.md', { size: 20, ctime: Date.now() - 60000 });
  ctx.plugin.app.fileManager.processFrontMatter = async () => {
    throw new Error('bad YAML');
  };
  assert.deepEqual(await ctx.plugin.api.tagEdits(['notes/broken.md']), []);
  assert.equal(ctx.plugin.editedFiles.size, 0);
});
