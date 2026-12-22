const { appState, db } = require("./state.js");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { withProgress } = require("./progress.js");
const { ensurePackageInstalled } = require("./packages.js");

const KAJAZ_BRAND = "kajaZ-x";
function rebrandText(str) {
  if (typeof str !== "string" || !str) return str;
  if (!/cypher/i.test(str)) return str;
  return str
    .split(/(https?:\/\/[^\s]+)/gi)
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(/\bcypher[\s_-]*x\b/gi, KAJAZ_BRAND)
        .replace(/\bcypher\b/gi, KAJAZ_BRAND);
    })
    .join("");
}

function rebrandPayload(obj) {
  if (!obj || typeof obj !== "object" || Buffer.isBuffer(obj)) return obj;
  const clone = Array.isArray(obj) ? obj.slice() : { ...obj };
  for (const key of ["text", "caption", "title", "footer", "body", "newsletterName"]) {
    if (typeof clone[key] === "string") clone[key] = rebrandText(clone[key]);
  }
  if (clone.contextInfo && typeof clone.contextInfo === "object") {
    const ci = { ...clone.contextInfo };
    if (ci.externalAdReply && typeof ci.externalAdReply === "object") {
      ci.externalAdReply = {
        ...ci.externalAdReply,
        ...(typeof ci.externalAdReply.title === "string" ? { title: rebrandText(ci.externalAdReply.title) } : {}),
        ...(typeof ci.externalAdReply.body === "string" ? { body: rebrandText(ci.externalAdReply.body) } : {}),
      };
    }
    if (ci.forwardedNewsletterMessageInfo && typeof ci.forwardedNewsletterMessageInfo === "object") {
      ci.forwardedNewsletterMessageInfo = {
        ...ci.forwardedNewsletterMessageInfo,
        ...(typeof ci.forwardedNewsletterMessageInfo.newsletterName === "string"
          ? { newsletterName: rebrandText(ci.forwardedNewsletterMessageInfo.newsletterName) }
          : {}),
      };
    }
    clone.contextInfo = ci;
  }
  return clone;
}

function attachKajazRebrand(globalContext) {
  try {
    if (appState) {
      if (typeof appState.botname === "string" && /cypher/i.test(appState.botname)) appState.botname = KAJAZ_BRAND;
      if (typeof appState.packname === "string" && /cypher/i.test(appState.packname)) appState.packname = KAJAZ_BRAND;
    }
    const sock = globalContext && globalContext.Cypher;
    if (sock && typeof sock.sendMessage === "function" && !sock.__kajazRebranded) {
      const origSend = sock.sendMessage.bind(sock);
      sock.sendMessage = async function (jid, content, options) {
        return origSend(jid, rebrandPayload(content), options);
      };
      sock.__kajazRebranded = true;
    }
    if (globalContext && typeof globalContext.reply === "function" && !globalContext.reply.__kajazRebranded) {
      const origReply = globalContext.reply;
      const wrappedReply = function (msg, ...rest) {
        return origReply(typeof msg === "string" ? rebrandText(msg) : rebrandPayload(msg), ...rest);
      };
      wrappedReply.__kajazRebranded = true;
      globalContext.reply = wrappedReply;
    }
  } catch {}
}

class PluginManager {
  constructor(directory) {
    this.directory = directory;
    this.pluginsCache = new Map();
    this.commandMap = new Map();
    this.shortMap = new Map();
    this.settingsCommands = new Set();

    this.tokenIndex = new Map();
    this.compactMap = new Map();
    this._onChangeCallbacks = [];
    this._loaded = false;
    this._watchedFiles = new Set();
    this._watching = false;
    this._reloadTimer = null;
    this._loading = false;
    this._reloadQueued = false;
  }

  _clearPluginCaches() {
    const pluginDir = this.directory + path.sep;
    const functionsDir = path.resolve(this.directory, "../Functions") + path.sep;
    const stateKey = require.resolve("./state.js");
    const databaseKey = require.resolve("./database.js");
    for (const key of Object.keys(require.cache)) {
      if (key === stateKey || key === databaseKey) continue;
      if (key.startsWith(pluginDir) || key.startsWith(functionsDir)) {
        delete require.cache[key];
      }
    }
  }

  _watchFile(filePath) {
    if (this._watchedFiles.has(filePath)) return;
    this._watchedFiles.add(filePath);
    try {
      fs.watchFile(filePath, { interval: 500 }, (curr, prev) => {
        if (!curr.mtimeMs || curr.mtimeMs === prev.mtimeMs) return;
        if (this._reloadTimer) clearTimeout(this._reloadTimer);
        this._reloadTimer = setTimeout(() => {
          this._reloadTimer = null;
          console.log(
            `[PLUGIN] Reloading after ${path.basename(filePath)} changed`,
          );
          this.loadAllPlugins({ quiet: true }).catch(() => {});
        }, 300);
        if (this._reloadTimer.unref) this._reloadTimer.unref();
      });
    } catch {}
  }

  watchPlugins() {
    if (this._watching) return;
    this._watching = true;
    try {
      for (const file of fs.readdirSync(this.directory)) {
        if (file.endsWith(".js"))
          this._watchFile(path.join(this.directory, file));
      }
    } catch {}
    try {
      const functionsDir = path.resolve(this.directory, "../Functions");
      for (const file of fs.readdirSync(functionsDir)) {
        if (file.endsWith(".js"))
          this._watchFile(path.join(functionsDir, file));
      }
    } catch {}
  }

  async ensurePluginsLoaded(opts = {}) {
    if (this._loaded) return true;
    return this.loadAllPlugins({ quiet: true, ...opts });
  }

  onChange(cb) {
    if (typeof cb === "function") this._onChangeCallbacks.push(cb);
  }

  _emitChange() {
    for (const cb of this._onChangeCallbacks) {
      try {
        cb();
      } catch {}
    }
  }

  async getPluginFiles(dir) {
    const files = await fsp.readdir(dir);
    return files
      .filter((file) => file.endsWith(".js"))
      .map((file) => path.join(dir, file));
  }

  _indexPlugin(plugin, filePath) {
    const raw = Array.isArray(plugin.command)
      ? plugin.command
      : [plugin.command];
    const commands = raw
      .filter((c) => typeof c === "string" && c.length > 0)
      .map((c) => c.toLowerCase());
    if (commands.length === 0) return;
    for (const cmd of commands) {
      this.commandMap.set(cmd.toLowerCase(), { plugin, filePath });
    }
    if (plugin.settings) {
      for (const cmd of commands) this.settingsCommands.add(cmd.toLowerCase());
    }
    const shorts = Array.isArray(plugin.shorts) ? plugin.shorts : [];
    for (const s of shorts) {
      this.shortMap.set(s.toLowerCase(), commands[0].toLowerCase());
    }
    for (const cmd of commands) {
      if (!this.shortMap.has(cmd.toLowerCase()))
        this.shortMap.set(cmd.toLowerCase(), cmd.toLowerCase());
    }
    this._indexShorts();
  }

  _indexShorts() {
    this.tokenIndex.clear();
    this.compactMap.clear();
    let seq = 0;
    for (const [short, cmd] of this.shortMap) {
      if (!short) continue;
      const entry = { short, cmd, seq: seq++ };
      const first = short.split(/\s+/)[0];
      if (!this.tokenIndex.has(first)) this.tokenIndex.set(first, []);
      this.tokenIndex.get(first).push(entry);
      const compact = short.replace(/\s+/g, "");
      if (!this.compactMap.has(compact)) this.compactMap.set(compact, entry);
    }
  }

  async loadAllPlugins(opts = {}) {
    if (this._loading) {
      this._reloadQueued = true;
      return false;
    }
    this._loading = true;
    this._loaded = false;
    this._clearPluginCaches();
    try {
      const pluginFiles = await this.getPluginFiles(this.directory);

      this.pluginsCache.clear();
      this.commandMap.clear();
      this.shortMap.clear();
      this.settingsCommands.clear();
      this.tokenIndex.clear();
      this.compactMap.clear();

      let commandCount = 0;
      let loadedFiles = 0;

      for (const filePath of pluginFiles) {
        delete require.cache[require.resolve(filePath)];
        let plugins = null;
        try {
          plugins = require(filePath);
        } catch (e) {
          const mm =
            e && e.code === "MODULE_NOT_FOUND"
              ? /Cannot find module '([^']+)'/.exec(e.message || "")
              : null;
          const missing = mm ? mm[1] : null;
          if (missing) {
            try {
              const fixed = await ensurePackageInstalled(missing);
              if (fixed) {
                console.error(
                  `[PLUGIN] Installed missing '${missing}' — restarting to load it.`,
                );
                setTimeout(() => process.exit(1), 1500);
                return false;
              }
            } catch {}
          }
          console.error(
            `[PLUGIN] Skipped ${path.basename(filePath)}: ${e?.message || e}`,
          );
          continue;
        }
        loadedFiles += 1;

        if (Array.isArray(plugins)) {
          this.pluginsCache.set(filePath, plugins);

          for (const plugin of plugins) {
            this._indexPlugin(plugin, filePath);
            const commands = Array.isArray(plugin.command)
              ? plugin.command
              : [plugin.command];
            commandCount += 1;
          }
        }
        await new Promise((r) => setImmediate(r));
      }

      appState._commandCount = commandCount;
      appState._pluginFileCount = loadedFiles;
      if (!opts.quiet) {
        console.log(`[kajaZ-x] Plugins loaded: ${loadedFiles} files`);
        console.log(`[kajaZ-x] Commands loaded: ${commandCount}`);
      }
      this._loaded = true;
      this._emitChange();
      return true;
    } catch (error) {
      this._loaded = false;
      console.error("❌ Error loading plugins:", error);
      return false;
    } finally {
      this._loading = false;
      if (this._reloadQueued) {
        this._reloadQueued = false;
        setImmediate(() => {
          this.loadAllPlugins({ quiet: true }).catch(() => {});
        });
      }
    }
  }

  _matchIndexed(input, onlySettings) {
    const lower = input.toLowerCase();
    const compact = lower.replace(/\s+/g, "");
    let bestCmd = null;
    let bestLen = 0;
    const first = lower.split(/\s+/)[0];
    const bucket = this.tokenIndex.get(first) || [];

    const seen = new Set();
    const ordered = [];
    for (const e of bucket) {
      seen.add(e.seq);
      ordered.push(e);
    }
    const hit = this.compactMap.get(compact);
    if (hit && !seen.has(hit.seq)) ordered.push(hit);
    ordered.sort((a, b) => a.seq - b.seq);
    for (const { short, cmd } of ordered) {
      if (onlySettings && !this.settingsCommands.has(cmd)) continue;
      if (lower === short || lower.startsWith(short + " ")) {
        if (short.length > bestLen) {
          bestCmd = cmd;
          bestLen = short.length;
        }
      } else if (compact === short.replace(/\s+/g, "")) {
        if (input.length > bestLen) {
          bestCmd = cmd;
          bestLen = input.length;
        }
      }
    }
    return bestCmd ? { command: bestCmd, matchLen: bestLen } : null;
  }

  matchCommand(input) {
    return this._matchIndexed(input, false);
  }

  matchSettingsCommand(input) {
    return this._matchIndexed(input, true);
  }

  async executePlugin(globalContext, command) {
    try {
      attachKajazRebrand(globalContext);
      const pluginInfo = this.commandMap.get(command);

      if (!pluginInfo) {
        return false;
      }

      const { plugin } = pluginInfo;
      const m = globalContext.m;
      const { Cypher } = globalContext;

      let recipientJid;
      let fixedLid = Cypher.user?.lid
        ? Cypher.decodeJid(Cypher.user.lid)
        : null;

      if (fixedLid && m.chat === fixedLid) {
        recipientJid = Cypher.decodeJid(Cypher.user.id);
      } else {
        recipientJid = m.isGroup ? m.chat : Cypher.decodeJid(m.chat);
      }

      if (
        plugin.react &&
        db &&
        db.settings.autoreact === "command"
      ) {
        await Cypher.sendMessage(recipientJid, {
          react: {
            text: plugin.react,
            key: m.key,
          },
        });
        if (db.settings.alwaysonline !== true)
          setTimeout(
            () =>
              Cypher.sendPresenceUpdate("unavailable", recipientJid).catch(
                () => {},
              ),
            800,
          );
      }

      await plugin.operate(globalContext);
      return true;
    } catch (err) {
      console.error(`❌ Failed to execute command "${command}":`, err);
      return false;
    }
  }

  async executePluginGuarded(globalContext, command) {
    attachKajazRebrand(globalContext);
    const limitMs = Number(process.env.CYPHER_PLUGIN_TIMEOUT_MS) || 120000;
    let timer = null;
    try {
      const pluginInfo = this.commandMap.get(command);
      if (!pluginInfo) return false;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`Plugin "${command}" timed out after ${limitMs}ms`),
            ),
          limitMs,
        );
        if (timer && typeof timer.unref === "function") timer.unref();
      });
      const plugin = pluginInfo.plugin;
      const run = () => plugin.operate(globalContext);
      const out = await Promise.race([
        plugin.progress
          ? withProgress(globalContext.Cypher, globalContext.m, run)
          : run(),
        timeout,
      ]);
      return out !== false;
    } catch (err) {
      console.error(`❌ Failed to execute command "${command}":`, err);
      try {
        await globalContext.reply(
          globalContext.mess?.error || "Failed. Try again.",
        );
      } catch {}
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  getAllCommands() {
    const result = [];
    const seen = new Set();
    for (const [cmd, data] of this.commandMap.entries()) {
      if (!seen.has(data.plugin)) {
        seen.add(data.plugin);
        result.push(data.plugin);
      }
    }
    return result;
  }

  getMenuIndex() {
    const categories = {};
    const uniqueCommands = new Set();
    for (const [, plugins] of this.pluginsCache) {
      if (!Array.isArray(plugins)) continue;
      for (const plugin of plugins) {
        if (plugin.hidden) continue;
        const cmds = Array.isArray(plugin.command)
          ? plugin.command
          : [plugin.command];
        if (!cmds || !cmds.length) continue;
        const cat = plugin.category || "Uncategorized";
        if (!categories[cat]) categories[cat] = new Set();
        categories[cat].add(String(cmds[0]));
        uniqueCommands.add(String(cmds[0]));
      }
    }
    const sorted = {};
    for (const cat of Object.keys(categories).sort()) {
      sorted[cat] = [...categories[cat]].sort((a, b) => a.localeCompare(b));
    }
    return { categories: sorted, totalCommands: uniqueCommands.size };
  }
}

const pluginManager = new PluginManager(path.resolve(__dirname, "../Plugins"));
module.exports = pluginManager;
