// Obsidian's CLI dispatches every command (append, property:set, eval, ...)
// through a single global `handleCli` function on the renderer window. Wrapping
// it lets the plugin attribute vault modifications to CLI commands without any
// cooperation from the caller.
function createCliEditTracker({ target, onCommandSettled, isEnabled }) {
  const collectors = new Set();
  let original = null;
  let wrapper = null;

  function install() {
    if (wrapper || typeof target?.handleCli !== 'function') return false;

    original = target.handleCli;
    const inner = original;
    wrapper = async function (args, ...rest) {
      if (!isActive()) return inner.apply(this, [args, ...rest]);

      const files = new Set();
      const collector = { files, startedAt: Date.now() };
      collectors.add(collector);
      let result;
      try {
        result = await inner.apply(this, [args, ...rest]);
      } finally {
        collectors.delete(collector);
        if (files.size > 0 && isActive()) {
          const command = Array.isArray(args) ? args[0] : undefined;
          try {
            await onCommandSettled([...files], command);
          } catch (error) {
            console.error('DateTagsPlugin: Failed to tag CLI edits:', error);
          }
        }
      }
      return result;
    };
    target.handleCli = wrapper;
    return true;
  }

  function isActive() {
    return original !== null && (typeof isEnabled !== 'function' || isEnabled());
  }

  function uninstall() {
    if (!wrapper) return;
    // Another wrapper installed after ours still calls ours; restoring the
    // original there would drop it, so leave ours in place as a passthrough.
    if (target.handleCli === wrapper) target.handleCli = original;
    original = null;
    wrapper = null;
    collectors.clear();
  }

  // Sync tools write files with the modification time from the device that made
  // the change. A time before the command started means the command did not
  // write the file, even though the event arrived while it was running.
  function noteModified(path, mtime = Infinity) {
    if (!path) return false;
    let attributed = false;
    for (const { files, startedAt } of collectors) {
      if (mtime < startedAt) continue;
      files.add(path);
      attributed = true;
    }
    return attributed;
  }

  return {
    install,
    uninstall,
    noteModified,
    get isCliCommandRunning() {
      return collectors.size > 0;
    },
  };
}

module.exports = { createCliEditTracker };
