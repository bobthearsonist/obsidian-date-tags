const {
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  Notice,
} = require('obsidian');
const DateHelper = require('./date-helper');
const FrontmatterManager = require('./frontmatter-manager');
const {
  matchesTemplaterCreationRule,
  resolveTemplaterEventFile,
} = require('./templater-compat');
const { createCliEditTracker } = require('./cli-edit-tracker');

const DEFAULT_SETTINGS = {
  baseTag: 'date',
  scopeFolders: [],
  excludeFolders: [
    'Templates',
    'copilot-custom-prompts',
    'copilot-conversations',
  ],
  updateFrontmatterModified: true,
  delegateModifiedToLinter: false,
  addTypeIfMissing: true,
  typeValue: 'note',
  debounceMs: 3000,
  idleTimeMs: 5000,
  enableIdleUpdate: true,
  updateOnFileSwitch: true,
  updateOnEditorBlur: true,
  preserveCreationTag: true,
  tagCliEdits: true,
  templaterDetectionDelay: 300,
  enableDebugLogging: false,
};

// How long after its creation a note that is opened counts as created by the user.
const NEW_NOTE_OPEN_WINDOW_MS = 2000;

// A file written on this device reaches the vault events within milliseconds.
// Sync tools keep the modification time from the other device, so a larger gap
// in either direction (clocks differ) means the file was written elsewhere.
const LOCAL_WRITE_WINDOW_MS = 500;

// Obsidian reloads an open note when its file changes, which fires
// editor-change just after the modify event.
const EDITOR_RELOAD_WINDOW_MS = 500;

// Some commands create an empty note and write its content a moment later.
const NEW_NOTE_SETTLE_MS = 500;

class RecentPaths {
  constructor(windowMs) {
    this.windowMs = windowMs;
    this.times = new Map();
  }

  add(path) {
    const now = Date.now();
    for (const [oldPath, time] of this.times) {
      if (now - time <= this.windowMs) break;
      this.times.delete(oldPath);
    }
    this.times.delete(path);
    this.times.set(path, now);
  }

  has(path) {
    return Date.now() - this.times.get(path) <= this.windowMs;
  }

  delete(path) {
    this.times.delete(path);
  }
}

// Class for handling file operations with safety checks
class FileProcessor {
  constructor(app, settings) {
    this.app = app;
    this.settings = settings;
    this.frontmatterMgr = new FrontmatterManager(settings, app);
    this.isModifying = false;
  }

  showError(message, filePath) {
    const fullMessage = filePath
      ? `DateTagsPlugin: ${message} (File: ${filePath})`
      : `DateTagsPlugin: ${message}`;
    new Notice(fullMessage, 8000); // Show for 8 seconds
    console.error(fullMessage);
  }

  async safeUpdate(file, updateFrontmatter) {
    this.isModifying = true;
    try {
      await this.frontmatterMgr.process(file, updateFrontmatter);
      return true;
    } finally {
      this.isModifying = false;
    }
  }

  isInScope(file) {
    if (!file || !(file instanceof TFile) || file.extension !== 'md') {
      return false;
    }

    // Check if file is in an excluded folder
    if (this.settings.excludeFolders.length > 0) {
      const isExcluded = this.settings.excludeFolders.some((folder) =>
        file.path.startsWith(folder.trim())
      );
      if (isExcluded) {
        return false;
      }
    }

    // Check if file is in scope folders (if specified)
    if (this.settings.scopeFolders.length === 0) return true;
    return this.settings.scopeFolders.some((folder) =>
      file.path.startsWith(folder.trim())
    );
  }

  hasTemplaterConfig(file) {
    const templater = this.app.plugins.plugins['templater-obsidian'];
    return matchesTemplaterCreationRule(templater, file);
  }

  async processNewFile(file) {
    const timestamp = DateHelper.formatTimestamp();
    const todayTag = DateHelper.buildDateTag(this.settings.baseTag);

    try {
      await this.safeUpdate(file, (frontmatter) => {
        this.frontmatterMgr.ensureFrontmatter(frontmatter, timestamp);
        this.frontmatterMgr.addTag(frontmatter, todayTag);
      });
      return true;
    } catch (error) {
      this.showError(`Failed to process new file: ${error.message}`, file.path);
      return false;
    }
  }

  async processUserEdit(file) {
    const timestamp = DateHelper.formatTimestamp();
    const todayTag = DateHelper.buildDateTag(this.settings.baseTag);

    try {
      await this.safeUpdate(file, (frontmatter) => {
        // Notes that arrived through sync are not stamped on creation, so the
        // first edit fills in what is missing.
        const createdAt = file.stat?.ctime ? new Date(file.stat.ctime) : new Date();
        this.frontmatterMgr.ensureCreationFields(
          frontmatter,
          DateHelper.formatTimestamp(createdAt)
        );

        // Update modified timestamp if not delegated
        if (
          this.settings.updateFrontmatterModified &&
          !this.settings.delegateModifiedToLinter
        ) {
          this.frontmatterMgr.updateModified(frontmatter, timestamp);
        }

        // Preserve creation tag
        if (this.settings.preserveCreationTag) {
          const createdDate = DateHelper.parseCreatedDate(frontmatter);
          if (createdDate) {
            const creationTag = DateHelper.buildDateTag(
              this.settings.baseTag,
              createdDate
            );
            this.frontmatterMgr.ensureTagAtStart(frontmatter, creationTag);
          }
        }

        // Add today's tag
        this.frontmatterMgr.addTag(frontmatter, todayTag);
      });
      return true;
    } catch (error) {
      this.showError(
        `Failed to process file edit: ${error.message}`,
        file.path
      );
      return false;
    }
  }

  async processTemplaterComplete(file) {
    await new Promise((resolve) =>
      setTimeout(resolve, this.settings.templaterDetectionDelay)
    );

    const todayTag = DateHelper.buildDateTag(this.settings.baseTag);

    try {
      await this.safeUpdate(file, (frontmatter) => {
        this.frontmatterMgr.addTag(frontmatter, todayTag);
        if (this.settings.preserveCreationTag) {
          const createdDate = DateHelper.parseCreatedDate(frontmatter);
          if (createdDate) {
            const creationTag = DateHelper.buildDateTag(
              this.settings.baseTag,
              createdDate
            );
            this.frontmatterMgr.ensureTagAtStart(frontmatter, creationTag);
          }
        }
      });
      return true;
    } catch (error) {
      this.showError(
        `Failed to process Templater completion: ${error.message}`,
        file.path
      );
      return false;
    }
  }
}

class DateTagsPlugin extends Plugin {
  constructor() {
    super(...arguments);
    this.lastProcessed = new Map();
    this.lastUserEdit = 0;
    this.editedFiles = new Set();
    this.currentActiveFile = null;
    this.idleTimer = null;
    this.layoutReady = false;
    this.layoutReadyTime = 0;
    this._processor = null;
    this.processingFiles = new Set();
    this.unopenedNewNotes = new RecentPaths(NEW_NOTE_OPEN_WINDOW_MS);
    this.recentWrites = new RecentPaths(EDITOR_RELOAD_WINDOW_MS);
    this.api = {
      version: 2,
      buildDateTag: (dateInput = new Date()) =>
        DateHelper.buildDateTag(
          this.settings?.baseTag || DEFAULT_SETTINGS.baseTag,
          DateHelper.parseDateInput(dateInput)
        ),
      getBaseTag: () => this.settings?.baseTag || DEFAULT_SETTINGS.baseTag,
      tagEdits: (paths) => this.tagReportedEdits(paths),
    };
  }

  // Lazy initialization of FileProcessor - only create after layout is ready
  get processor() {
    if (!this._processor && this.layoutReady) {
      this.debugLog('Creating FileProcessor (lazy init)');
      this._processor = new FileProcessor(this.app, this.settings);
    }
    return this._processor;
  }

  debugLog(message, data = null) {
    if (this.settings?.enableDebugLogging) {
      const timestamp = new Date().toISOString();
      const layoutStatus = this.layoutReady ? 'READY' : 'NOT_READY';
      const timeSinceReady = this.layoutReady
        ? `+${Date.now() - this.layoutReadyTime}ms`
        : 'N/A';

      console.log(
        `[DateTags ${timestamp}] [${layoutStatus}${
          timeSinceReady !== 'N/A' ? ` ${timeSinceReady}` : ''
        }] ${message}`,
        data || ''
      );
    }
  }

  async onload() {
    this.debugLog('onload() started');
    await this.loadSettings();

    this.addSettingTab(new DateTagsSettingTab(this.app, this));

    // Wait for workspace to be fully initialized before processing modifications
    // This prevents mass-tagging of files during vault initialization on mobile
    this.app.workspace.onLayoutReady(() => {
      this.layoutReady = true;
      this.layoutReadyTime = Date.now();

      // Clear any spurious entries in editedFiles that occurred during vault initialization
      // On mobile, editor-change events can fire during sync/load even though user didn't edit
      const clearedCount = this.editedFiles.size;
      this.editedFiles.clear();

      this.debugLog('onLayoutReady fired', {
        clearedEditedFiles: clearedCount,
        filesCleared: clearedCount > 0 ? Array.from(this.editedFiles) : [],
      });

      // The CLI bridge exists only on desktop and is installed at app startup.
      this.cliTracker = createCliEditTracker({
        target: window,
        isEnabled: () => this.settings.tagCliEdits,
        onCommandSettled: (paths, command) =>
          this.processReportedEdits(paths, `cli:${command}`),
      });
      if (this.cliTracker.install()) {
        this.register(() => this.cliTracker?.uninstall());
      }
    });

    // Track user edits and which files were edited
    this.registerEvent(
      this.app.workspace.on('editor-change', (editor, view) => {
        if (this.recentWrites.has(view.file?.path)) {
          this.debugLog('editor-change: SKIPPED (file reloaded)', {
            file: view.file.path,
          });
          return;
        }
        this.lastUserEdit = Date.now();
        if (view.file?.path) {
          this.editedFiles.add(view.file.path);
          this.debugLog('editor-change event', {
            file: view.file.path,
            editedFilesCount: this.editedFiles.size,
          });
        }
      })
    );

    // Track active file changes (for file switching)
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', async (leaf) => {
        if (this.settings.updateOnFileSwitch) {
          const newActiveFile = this.app.workspace.getActiveFile();
          const previousFile = this.currentActiveFile;

          // Update previous file if it was edited
          if (previousFile && this.editedFiles.has(previousFile.path)) {
            if (this.isFileSafeToModify(previousFile)) {
              await this.processTrackedUserEdit(previousFile, 'active-leaf-change');
            }
          }

          // Update current active file reference
          this.currentActiveFile = newActiveFile;
        }
      })
    );

    // Update when editor loses focus
    this.registerEvent(
      this.app.workspace.on('window-blur', () => {
        if (this.settings.updateOnEditorBlur) {
          this.handleEditorBlur();
        }
      })
    );

    // File events
    this.registerEvent(
      this.app.vault.on('create', (file) => this.handleCreate(file))
    );
    this.registerEvent(
      this.app.vault.on('modify', (file) => this.handleModify(file))
    );
    this.registerEvent(
      this.app.workspace.on('file-open', (file) => this.handleFileOpen(file))
    );

    // Templater events
    const templaterEvents = [
      'templater:new-note-from-template',
      'templater:template-appended',
      'templater:overwrite-file',
      'templater:all-templates-executed',
    ];

    templaterEvents.forEach((eventName) => {
      this.registerEvent(
        this.app.workspace.on(eventName, (payload) =>
          this.handleTemplaterComplete(resolveTemplaterEventFile(payload))
        )
      );
    });

    // Optional idle timer
    if (this.settings.enableIdleUpdate) {
      this.startIdleTimer();
    }

    this.addCommand({
      id: 'add-today-date-tag',
      name: "Add today's date tag",
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (!this.layoutReady || !this.processor?.isInScope(activeFile)) {
          return false;
        }
        if (!checking) {
          this.addTodayTagToActiveFile();
        }
        return true;
      },
    });
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    if (this.processor) {
      this.processor.settings = this.settings;
      this.processor.frontmatterMgr.settings = this.settings;
    }

    // Restart idle timer if setting changed
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.settings.enableIdleUpdate) {
      this.startIdleTimer();
    }
  }

  shouldSkipFile(file) {
    if (!this.layoutReady) return true; // Bail out if not loaded yet

    if (!this.processor.isInScope(file)) {
      return true;
    }
    if (this.processor.hasTemplaterConfig(file)) {
      return true;
    }
    return false;
  }

  isFileSafeToModify(file) {
    if (!this.layoutReady) return false; // Bail out if not loaded yet

    // 1. File must be in scope
    if (!this.processor.isInScope(file)) return false;

    // 2. Don't modify if it's currently the active editor file
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile && activeFile.path === file.path) return false;

    // 3. Don't modify if user is actively typing (within idle threshold)
    const timeSinceEdit = Date.now() - this.lastUserEdit;
    if (timeSinceEdit < this.settings.idleTimeMs) return false;

    // 4. Don't modify if we're already modifying
    if (this.processor.isModifying) return false;

    return true;
  }

  startIdleTimer() {
    // Check every 2 seconds if there are files to update
    this.idleTimer = setInterval(async () => {
      const timeSinceEdit = Date.now() - this.lastUserEdit;

      // Only process if user has been idle long enough
      if (timeSinceEdit >= this.settings.idleTimeMs) {
        // Process all edited files that are safe to modify
        for (const filePath of this.editedFiles) {
          const file = this.app.vault.getAbstractFileByPath(filePath);
          if (file instanceof TFile && this.isFileSafeToModify(file)) {
            await this.processTrackedUserEdit(file, 'idle-timer');
          }
        }
      }
    }, 2000);

    // Clean up on unload
    this.register(() => {
      if (this.idleTimer) {
        clearInterval(this.idleTimer);
      }
    });
  }

  async handleEditorBlur() {
    // Process all edited files when editor loses focus
    for (const filePath of this.editedFiles) {
      const file = this.app.vault.getAbstractFileByPath(filePath);
      if (file instanceof TFile && this.isFileSafeToModify(file)) {
        await this.processTrackedUserEdit(file, 'window-blur');
      }
    }
  }

  isWrittenElsewhere(file) {
    return Math.abs(Date.now() - file.stat.mtime) > LOCAL_WRITE_WINDOW_MS;
  }

  // The vault fires the same create event for a note the user makes and for one
  // that sync or another program writes. A note the user makes is new, and is
  // either empty or opens right away with its template content.
  async handleCreate(file) {
    if (this.shouldSkipFile(file)) {
      return;
    }

    if (this.isWrittenElsewhere(file)) {
      this.debugLog('handleCreate: SKIPPED (written elsewhere)', {
        file: file.path,
      });
      return;
    }

    const isOpen = this.app.workspace.getActiveFile()?.path === file.path;
    if (file.stat.size > 0 && !isOpen) {
      if (this.cliTracker?.noteModified(file.path)) {
        this.debugLog('handleCreate: DEFERRED (CLI command)', { file: file.path });
        return;
      }
      this.debugLog('handleCreate: SKIPPED (not created by the user)', {
        file: file.path,
      });
      this.unopenedNewNotes.add(file.path);
      return;
    }

    const wasEmpty = file.stat.size === 0;
    await this.stampNewNote(file);
    if (!wasEmpty) return;

    // Content written after the first stamp replaces it, so stamp again. This
    // changes nothing when the first stamp is still there.
    await new Promise((resolve) => setTimeout(resolve, NEW_NOTE_SETTLE_MS));
    if (this.app.vault.getAbstractFileByPath(file.path) === file) {
      await this.stampNewNote(file);
    }
  }

  async handleFileOpen(file) {
    if (!this.unopenedNewNotes.has(file?.path)) return;

    this.unopenedNewNotes.delete(file.path);
    if (this.shouldSkipFile(file)) return;
    await this.stampNewNote(file);
  }

  async stampNewNote(file) {
    if (this.processingFiles.has(file.path)) {
      this.debugLog('handleCreate: SKIPPED (already processing)', {
        file: file.path,
      });
      return;
    }

    this.processingFiles.add(file.path);
    try {
      await this.processor.processNewFile(file);
    } catch (error) {
      console.error(`DateTagsPlugin: Error creating file ${file.path}:`, error);
    } finally {
      this.processingFiles.delete(file.path);
    }
  }

  async handleModify(file) {
    this.recentWrites.add(file.path);

    // CLI edits are tagged once the command finishes; see processReportedEdits.
    if (
      this.layoutReady &&
      !this.processor?.isModifying &&
      !this.isWrittenElsewhere(file) &&
      this.cliTracker?.noteModified(file.path)
    ) {
      this.debugLog('handleModify: DEFERRED (CLI command)', { file: file.path });
      return;
    }

    const debugData = {
      file: file.path,
      shouldSkip: this.shouldSkipFile(file),
      isModifying: this.processor?.isModifying || false,
      layoutReady: this.layoutReady,
      inEditedFiles: this.editedFiles.has(file.path),
      isProcessingFile: this.processingFiles.has(file.path),
      timeSinceEdit: Date.now() - this.lastUserEdit,
      idleThreshold: this.settings.idleTimeMs,
    };

    if (this.shouldSkipFile(file) || this.processor?.isModifying) {
      this.debugLog(
        'handleModify: SKIPPED (shouldSkip or isModifying)',
        debugData
      );
      return;
    }

    // CRITICAL FIX FOR MOBILE: Don't process modifications until layout is ready
    // This prevents mass-tagging during vault initialization
    if (!this.layoutReady) {
      this.debugLog('handleModify: SKIPPED (layoutNotReady)', debugData);
      return;
    }

    // CRITICAL FIX: Only process files that were actually edited by the user
    // This prevents synced files, files modified by other plugins, or external
    // changes from getting today's date tag added to them
    if (!this.editedFiles.has(file.path)) {
      this.debugLog('handleModify: SKIPPED (notInEditedFiles)', debugData);
      return;
    }

    const nowTs = Date.now();
    // FIX: Changed logic - only process if user has been idle
    if (nowTs - this.lastUserEdit < this.settings.idleTimeMs) {
      this.debugLog('handleModify: SKIPPED (userNotIdle)', debugData);
      return;
    }

    const last = this.lastProcessed.get(file.path) || 0;
    if (nowTs - last < this.settings.debounceMs) {
      this.debugLog('handleModify: SKIPPED (debounce)', debugData);
      return;
    }

    this.debugLog('handleModify: PROCESSING', debugData);

    await this.processTrackedUserEdit(file, 'modify');
  }

  async processTrackedUserEdit(file, source) {
    if (!this.layoutReady || !this.processor) return false;

    if (this.isBusyWith(file)) {
      this.debugLog('processTrackedUserEdit: SKIPPED (already processing)', {
        file: file.path,
        source,
      });
      return false;
    }

    this.processingFiles.add(file.path);
    try {
      const success = await this.processor.processUserEdit(file);
      if (success) {
        this.editedFiles.delete(file.path);
        this.lastProcessed.set(file.path, Date.now());
        this.debugLog('processTrackedUserEdit: SUCCESS', {
          file: file.path,
          source,
        });
      }
      return success;
    } catch (error) {
      this.debugLog('processTrackedUserEdit: ERROR', {
        file: file.path,
        source,
        error: error.message,
      });
      console.error(
        `DateTagsPlugin: Error modifying file ${file.path}:`,
        error
      );
      return false;
    } finally {
      this.processingFiles.delete(file.path);
    }
  }

  isBusyWith(file) {
    return this.processingFiles.has(file.path) || this.processor.isModifying;
  }

  // One report at a time: an edit is skipped while another note is being written.
  tagReportedEdits(paths) {
    const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    const run = () => this.processReportedEdits(list, 'api');
    const result = (this.reportedEdits ?? Promise.resolve()).then(run);
    this.reportedEdits = result.catch(() => {});
    return result;
  }

  // Edits that did not come through the editor: a CLI command, or another plugin
  // that reports its own. Returns the paths that were tagged.
  async processReportedEdits(paths, source) {
    const tagged = [];
    if (!this.layoutReady || !this.processor) return tagged;

    for (const path of paths) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || !this.processor.isInScope(file)) continue;

      // Leave a note the user is typing in to the normal idle-based path.
      const activeFile = this.app.workspace.getActiveFile();
      const userTyping =
        activeFile?.path === file.path &&
        Date.now() - this.lastUserEdit < this.settings.idleTimeMs;
      // A stamp from elsewhere, such as a finished template, takes a moment.
      for (let i = 0; i < 40 && this.isBusyWith(file); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const later = userTyping || this.isBusyWith(file);
      if (later) this.editedFiles.add(file.path);
      else if (await this.processTrackedUserEdit(file, source)) {
        tagged.push(file.path);
      }
      // A note that cannot be stamped, for example because its properties are
      // damaged, is not tried again: the caller sees that it is missing.
    }
    return tagged;
  }

  async handleTemplaterComplete(file) {
    if (!this.layoutReady || !this.processor) return;
    if (!this.processor.isInScope(file)) return;

    try {
      await this.processor.processTemplaterComplete(file);
    } catch (error) {
      console.error(
        'DateTagsPlugin: Error handling Templater completion:',
        error
      );
    }
  }

  async addTodayTagToActiveFile() {
    const activeFile = this.app.workspace.getActiveFile();
    if (!this.layoutReady || !this.processor) return;
    if (!activeFile || !this.processor.isInScope(activeFile)) return;

    try {
      const todayTag = DateHelper.buildDateTag(this.settings.baseTag);
      await this.processor.safeUpdate(activeFile, (frontmatter) => {
        this.processor.frontmatterMgr.addTag(frontmatter, todayTag);
      });
    } catch (error) {
      this.processor.showError(
        `Failed to add today's tag manually: ${error.message}`,
        activeFile.path
      );
    }
  }
}

class DateTagsSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    const settings = [
      {
        name: 'Base tag',
        desc: 'The prefix for date tags (e.g., "date" creates #date/YYYY/MM/DD)',
        type: 'text',
        placeholder: 'date',
        get: () => this.plugin.settings.baseTag,
        set: (value) => {
          this.plugin.settings.baseTag = value || 'date';
        },
      },
      {
        name: 'Scope folders',
        desc: 'Comma-separated list of folder paths to monitor (leave empty for entire vault)',
        type: 'textarea',
        placeholder: 'Test/0 Daily ADHD Brain Logs, Other/Folder',
        get: () => this.plugin.settings.scopeFolders.join(', '),
        set: (value) => {
          this.plugin.settings.scopeFolders = value
            .split(',')
            .map((f) => f.trim())
            .filter((f) => f.length > 0);
        },
      },
      {
        name: 'Exclude folders',
        desc: 'Comma-separated list of folder paths to exclude from processing (useful for templates, copilot files, etc.)',
        type: 'textarea',
        placeholder: 'Templates, copilot-custom-prompts, copilot-conversations',
        get: () => this.plugin.settings.excludeFolders.join(', '),
        set: (value) => {
          this.plugin.settings.excludeFolders = value
            .split(',')
            .map((f) => f.trim())
            .filter((f) => f.length > 0);
        },
      },
      {
        name: 'Update frontmatter modified',
        desc: 'Automatically update the modified field in frontmatter on each save',
        type: 'toggle',
        get: () => this.plugin.settings.updateFrontmatterModified,
        set: (value) => {
          this.plugin.settings.updateFrontmatterModified = value;
        },
      },
      {
        name: 'Delegate modified to Linter',
        desc: 'Let Linter plugin handle modified timestamp updates instead',
        type: 'toggle',
        get: () => this.plugin.settings.delegateModifiedToLinter,
        set: (value) => {
          this.plugin.settings.delegateModifiedToLinter = value;
        },
      },
      {
        name: 'Add type if missing',
        desc: 'Automatically add a type field to frontmatter if not present',
        type: 'toggle',
        get: () => this.plugin.settings.addTypeIfMissing,
        set: (value) => {
          this.plugin.settings.addTypeIfMissing = value;
        },
      },
      {
        name: 'Default type value',
        desc: 'The default value for the type field',
        type: 'text',
        placeholder: 'note',
        get: () => this.plugin.settings.typeValue,
        set: (value) => {
          this.plugin.settings.typeValue = value || 'note';
        },
      },
      {
        name: 'Debounce delay (ms)',
        desc: 'Minimum time between processing file modifications (prevents rapid-fire updates)',
        type: 'number',
        placeholder: '3000',
        get: () => this.plugin.settings.debounceMs.toString(),
        set: (value) => {
          const num = parseInt(value);
          if (!isNaN(num) && num >= 100) {
            this.plugin.settings.debounceMs = num;
          }
        },
      },
      {
        name: 'Idle time before update (ms)',
        desc: 'How long user must stop typing before updates are applied',
        type: 'number',
        placeholder: '5000',
        get: () => this.plugin.settings.idleTimeMs.toString(),
        set: (value) => {
          const num = parseInt(value);
          if (!isNaN(num) && num >= 1000) {
            this.plugin.settings.idleTimeMs = num;
          }
        },
      },
      {
        name: 'Enable idle updates',
        desc: 'Automatically update files after idle time expires',
        type: 'toggle',
        get: () => this.plugin.settings.enableIdleUpdate,
        set: (value) => {
          this.plugin.settings.enableIdleUpdate = value;
        },
      },
      {
        name: 'Update on file switch',
        desc: 'Update file when switching to a different note',
        type: 'toggle',
        get: () => this.plugin.settings.updateOnFileSwitch,
        set: (value) => {
          this.plugin.settings.updateOnFileSwitch = value;
        },
      },
      {
        name: 'Update on editor blur',
        desc: 'Update file when editor loses focus (clicking outside Obsidian)',
        type: 'toggle',
        get: () => this.plugin.settings.updateOnEditorBlur,
        set: (value) => {
          this.plugin.settings.updateOnEditorBlur = value;
        },
      },
      {
        name: 'Tag notes edited by the CLI',
        desc: 'Update notes changed by Obsidian CLI commands (append, property:set, eval, ...) as soon as the command finishes. Desktop only.',
        type: 'toggle',
        get: () => this.plugin.settings.tagCliEdits,
        set: (value) => {
          this.plugin.settings.tagCliEdits = value;
        },
      },
      {
        name: 'Preserve creation tag',
        desc: 'Ensure the creation date tag is always present in the tag list',
        type: 'toggle',
        get: () => this.plugin.settings.preserveCreationTag,
        set: (value) => {
          this.plugin.settings.preserveCreationTag = value;
        },
      },
      {
        name: 'Templater detection delay (ms)',
        desc: 'How long to wait after file creation to allow Templater to expand templates',
        type: 'number',
        placeholder: '100',
        get: () => this.plugin.settings.templaterDetectionDelay.toString(),
        set: (value) => {
          const num = parseInt(value);
          if (!isNaN(num) && num >= 0) {
            this.plugin.settings.templaterDetectionDelay = num;
          }
        },
      },
    ];

    settings.forEach((config) => {
      const setting = new Setting(containerEl)
        .setName(config.name)
        .setDesc(config.desc);

      if (config.type === 'text') {
        setting.addText((text) =>
          text
            .setPlaceholder(config.placeholder)
            .setValue(config.get())
            .onChange(async (value) => {
              config.set(value);
              await this.plugin.saveSettings();
            })
        );
      } else if (config.type === 'textarea') {
        setting.addTextArea((text) =>
          text
            .setPlaceholder(config.placeholder)
            .setValue(config.get())
            .onChange(async (value) => {
              config.set(value);
              await this.plugin.saveSettings();
            })
        );
      } else if (config.type === 'toggle') {
        setting.addToggle((toggle) =>
          toggle.setValue(config.get()).onChange(async (value) => {
            config.set(value);
            await this.plugin.saveSettings();
          })
        );
      } else if (config.type === 'number') {
        setting.addText((text) =>
          text
            .setPlaceholder(config.placeholder)
            .setValue(config.get())
            .onChange(async (value) => {
              config.set(value);
              await this.plugin.saveSettings();
            })
        );
      }
    });
  }
}

module.exports = DateTagsPlugin;
