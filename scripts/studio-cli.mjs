#!/usr/bin/env node
/**
 * AgyTavern Studio CLI — deterministic asset codec, structural inspector,
 * dry-run tester, and lossless exporter designed for `rp-studio-editor` and power users.
 *
 * Usage:
 *   node scripts/studio-cli.mjs list
 *   node scripts/studio-cli.mjs inspect-st <filePath> [--index N] [--section prompts|regex|extensions|lore]
 *   node scripts/studio-cli.mjs scaffold <filePath> [--kind auto|card|worldbook|preset|chat] [--out <outFile>]
 *   node scripts/studio-cli.mjs save <card|worldbook|preset|bundle|chat> <jsonFile> [--activate] [--no-commit] [--message "..."]
 *   node scripts/studio-cli.mjs test-preset <presetId> [--input "..."] [--sample-output "..."]
 *   node scripts/studio-cli.mjs test-lore <campaignId> --text "..."
 *   node scripts/studio-cli.mjs export <kind> <id> [--out <path>] [--include-user] [--chapter-size N]
 *   node scripts/studio-cli.mjs validate
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const distSharedCandidates = [
  path.join(repoRoot, 'dist', 'shared'),
  path.join(repoRoot, '.plugin-dist', 'agy-tavern', 'dist', 'shared'),
];
const distShared = distSharedCandidates.find((d) => fs.existsSync(path.join(d, 'storage.js')));

if (!distShared) {
  console.error('ERROR: AgyTavern runtime shared modules not found. Run `npm run build` or extract the official Release zip.');
  process.exit(1);
}

const importDist = (file) => import(pathToFileURL(path.join(distShared, file)).href);

const { TavernStore } = await importDist('storage.js');
const {
  extractCardJsonFromPng,
  parseCharacterCardFile,
  parseStPresetFile,
  parseWorldbookFile,
  scanStCatalog,
} = await importDist('st-importer.js');
const {
  embedCardJsonIntoPng,
  exportCampaignBundle,
  exportCampaignToMarkdown,
  exportCampaignToNovel,
  exportCampaignToStChatJsonl,
  exportPresetToNativeJson,
  exportPresetToStJson,
  exportWorldbookToStJson,
  importCampaignBundle,
  importParsedStChatIntoStore,
  normalizeNativePreset,
  parseStChatJsonl,
  parseUploadedBase64Asset,
  saveImportedPreset,
  toStV2CardPayload,
} = await importDist('export-import.js');
const {
  runPostCommitProcessor,
  runPreTurnProcessor,
  runSessionStartProcessor,
} = await importDist('processor.js');
const { collectAllLoreEntriesAnnotated, scanTriggeredLoreAdvanced } = await importDist('lore-engine.js');
const { getBranchAncestryTurns } = await importDist('branch-engine.js');
const { validateDataDirectory } = await importDist('data-guard.js');
const { listAvailableExtensions } = await importDist('extensions.js');
const { commitAssetRepo, ensureAssetGitRepo, runAssetGit } = await importDist('asset-git.js');

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[tok.slice(2)] = next;
          i += 1;
        } else {
          flags[tok.slice(2)] = true;
        }
      }
    } else if (tok === '-m' && argv[i + 1] !== undefined) {
      flags.m = argv[i + 1];
      i += 1;
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

const { positional, flags } = parseFlags(process.argv.slice(2));
const cmd = positional[0] || 'help';
const store = new TavernStore(typeof flags.workspace === 'string' ? flags.workspace : undefined);

switch (cmd) {
  case 'list': {
    const st = scanStCatalog();
    printJson({
      studioCliPath: path.resolve(fileURLToPath(import.meta.url)),
      workspaceRoot: store.rootDir,
      dataDir: store.dataDir,
      config: {
        activeCampaignId: store.getConfig().activeCampaignId,
        activePresetId: store.getConfig().activePresetId,
      },
      cards: store.listCards().map((c) => ({
        id: c.id,
        name: c.name,
        dir: path.relative(store.rootDir, store.cardDir(c.id)).split(path.sep).join('/'),
        absDir: store.cardDir(c.id),
        embeddedLoreCount: c.embeddedLorebook?.length || 0,
        greetingsCount: 1 + (c.alternateGreetings?.length || 0),
        hasCustomCss: Boolean(c.customCss),
        postRegexCount: c.postRegex?.length || 0,
      })),
      worldbooks: store.listWorldbooks().map((w) => ({
        id: w.id,
        name: w.name,
        dir: path.relative(store.rootDir, store.worldbookDir(w.id)).split(path.sep).join('/'),
        absDir: store.worldbookDir(w.id),
        entryCount: w.entries.length,
      })),
      presets: store.listPresets().map((p) => ({
        id: p.id,
        name: p.name,
        dir: path.relative(store.rootDir, store.presetDir(p.id)).split(path.sep).join('/'),
        absDir: store.presetDir(p.id),
        moduleCount: p.modules.length,
        enabledCount: p.modules.filter((m) => m.enabled).length,
        processorFile: p.processorFile || null,
        hasCustomCss: Boolean(p.customCss),
      })),
      campaigns: store.listCampaigns().map((c) => ({
        id: c.id,
        name: c.name,
        cardId: c.cardId,
        presetId: c.presetId,
        arcNumber: c.arcNumber,
        activeExtensionIds: c.activeExtensionIds || [],
        branchCount: store.listBranches(c.id).length,
      })),
      extensions: listAvailableExtensions(store).map((e) => ({
        id: e.id,
        name: e.name,
        builtin: Boolean(e.builtin),
        dir: e.dir || null,
        slashCommands: (e.slashCommands || []).map((s) => `/${s.name}`),
        actions: (e.actions || []).map((a) => a.name),
      })),
      stCatalog: {
        stRoot: st.stRoot,
        cards: st.cards.length,
        worldbooks: st.worldbooks.length,
        presets: st.presets.length,
        chats: st.chats.length,
      },
    });
    break;
  }

  case 'inspect-st': {
    const filePath = positional[1];
    if (!filePath || !fs.existsSync(filePath)) {
      console.error('Usage: inspect-st <filePath> [--index N] [--section prompts|regex|extensions|lore]');
      process.exit(1);
    }
    const ext = path.extname(filePath).toLowerCase();
    const buf = fs.readFileSync(filePath);
    if (ext === '.jsonl') {
      const parsed = parseStChatJsonl(buf.toString('utf8'), path.basename(filePath, ext));
      printJson({
        kind: 'st_chat_jsonl',
        file: path.basename(filePath),
        userName: parsed.userName,
        characterName: parsed.characterName,
        hasGreeting: Boolean(parsed.greeting),
        turnCount: parsed.turns.length,
        rawMessageCount: parsed.rawMessageCount,
        previewFirstTurn: parsed.turns[0]
          ? {
              user: parsed.turns[0].userMessage.slice(0, 120),
              game: parsed.turns[0].game.slice(0, 200),
            }
          : null,
        previewLastTurn: parsed.turns[parsed.turns.length - 1]
          ? {
              floor: parsed.turns[parsed.turns.length - 1].floor,
              user: parsed.turns[parsed.turns.length - 1].userMessage.slice(0, 120),
              game: parsed.turns[parsed.turns.length - 1].game.slice(0, 200),
            }
          : null,
      });
      break;
    }

    const raw =
      ext === '.png'
        ? extractCardJsonFromPng(buf)
        : JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));

    // ST OpenAI Preset TOC / Slice
    if (Array.isArray(raw.prompts) && Array.isArray(raw.prompt_order)) {
      const orderEntry =
        raw.prompt_order.find((o) => Number(o.character_id) === 100001) ||
        raw.prompt_order.find((o) => Number(o.character_id) === 100000) ||
        raw.prompt_order[raw.prompt_order.length - 1];
      const chatHistoryOrdIdx = (orderEntry?.order || []).findIndex(
        (o) => o.identifier === 'chatHistory',
      );
      const orderMap = new Map(
        (orderEntry?.order || []).map((o, idx) => [
          o.identifier,
          {
            idx,
            enabled: Boolean(o.enabled),
            afterChatHistory: chatHistoryOrdIdx >= 0 && idx > chatHistoryOrdIdx,
          },
        ]),
      );
      const regexScripts = Array.isArray(raw.extensions?.regex_scripts)
        ? raw.extensions.regex_scripts
        : [];

      if (flags.section === 'regex') {
        printJson({ count: regexScripts.length, regex_scripts: regexScripts });
        break;
      }
      if (flags.section === 'extensions') {
        const summary = {};
        for (const [k, v] of Object.entries(raw.extensions || {})) {
          summary[k] = Array.isArray(v)
            ? `array(${v.length})`
            : v && typeof v === 'object'
              ? `object(keys=${Object.keys(v).slice(0, 12).join(',')})`
              : typeof v;
        }
        printJson({ extensionSummary: summary });
        break;
      }
      if (flags.index !== undefined) {
        const idx = Number(flags.index);
        const prompt = raw.prompts[idx];
        if (!prompt) {
          console.error(`Prompt index ${idx} out of range (0..${raw.prompts.length - 1})`);
          process.exit(1);
        }
        printJson({ index: idx, orderInfo: orderMap.get(prompt.identifier) || null, prompt });
        break;
      }

      const toc = raw.prompts.map((p, index) => {
        const content = String(p.content || '');
        const ord = orderMap.get(p.identifier);
        return {
          index,
          identifier: p.identifier,
          name: p.name,
          role: p.role,
          marker: Boolean(p.marker),
          inOrder: Boolean(ord),
          orderIdx: ord ? ord.idx : null,
          afterChatHistory: ord ? ord.afterChatHistory : false,
          enabled: ord ? ord.enabled : false,
          chars: content.length,
          hasEjs: /<%[\s\S]*?%>/.test(content),
          hasStMacros: /\{\{(?!user\}\}|char\}\})[^}]+\}\}/i.test(content),
          hasSetGetVar: /\{\{(?:setvar|getvar|addvar)::/i.test(content),
          hasCatgodml: /<<<\|catgodml\|/i.test(content),
        };
      });
      printJson({
        kind: 'st_preset',
        name: raw.name || path.basename(filePath, ext),
        promptCount: raw.prompts.length,
        regexScriptCount: regexScripts.length,
        extensionKeys: Object.keys(raw.extensions || {}),
        promptsToc: toc,
      });
      break;
    }

    // Standalone Worldbook JSON inspection
    const cardData = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.data && typeof raw.data === 'object' ? raw.data : raw;
    if (
      ext !== '.png' &&
      (Array.isArray(raw) ||
        (raw &&
          typeof raw === 'object' &&
          'entries' in raw &&
          !('first_mes' in cardData) &&
          !('firstMessage' in cardData) &&
          !(typeof cardData.description === 'string' && typeof cardData.personality === 'string')))
    ) {
      const wb = parseWorldbookFile(filePath);
      printJson({
        kind: 'st_worldbook_json',
        name: wb.name,
        entryCount: wb.entries.length,
        constantCount: wb.entries.filter((e) => e.constant).length,
        enabledCount: wb.entries.filter((e) => e.enabled).length,
        entries: wb.entries.map((e, index) => ({
          index,
          uid: e.uid,
          comment: e.comment,
          constant: e.constant,
          enabled: e.enabled,
          keys: e.keys,
          position: e.position,
          depth: e.depth,
          chars: e.content.length,
        })),
      });
      break;
    }

    // Character card inspection
    const extObj = cardData.extensions && typeof cardData.extensions === 'object' ? cardData.extensions : {};
    const cardRegexScripts = Array.isArray(extObj.regex_scripts)
      ? extObj.regex_scripts
      : Array.isArray(cardData.regex_scripts)
        ? cardData.regex_scripts
        : [];
    const bookEntries = Array.isArray(cardData.character_book?.entries)
      ? cardData.character_book.entries
      : cardData.character_book?.entries && typeof cardData.character_book.entries === 'object'
        ? Object.values(cardData.character_book.entries)
        : [];
    if (flags.section === 'regex') {
      printJson({ regex_scripts: cardRegexScripts });
      break;
    }
    if (flags.section === 'extensions') {
      printJson({ extensions: extObj });
      break;
    }
    if (flags.section === 'lore') {
      printJson({
        entryCount: bookEntries.length,
        entries: bookEntries.map((e, i) => ({
          index: i,
          uid: e.uid ?? e.id ?? i,
          comment: e.comment ?? e.name,
          constant: Boolean(e.constant),
          enabled: e.disable !== undefined ? !e.disable : e.enabled !== false,
          keys: e.keys || e.key || [],
          chars: String(e.content || '').length,
        })),
      });
      break;
    }
    const allGreetingsText = [
      String(cardData.first_mes || ''),
      ...(Array.isArray(cardData.alternate_greetings) ? cardData.alternate_greetings.map(String) : []),
    ].join('\n');
    const fullCardText = [String(cardData.description || ''), allGreetingsText].join('\n');
    printJson({
      kind: ext === '.png' ? 'st_card_png' : 'st_card_json',
      spec: raw.spec || 'v1/loose',
      name: cardData.name,
      creator: cardData.creator || '',
      descriptionChars: String(cardData.description || '').length,
      firstMesChars: String(cardData.first_mes || '').length,
      altGreetingsCount: Array.isArray(cardData.alternate_greetings) ? cardData.alternate_greetings.length : 0,
      embeddedLoreCount: bookEntries.length,
      extensionKeys: Object.keys(extObj),
      regexScriptCount: cardRegexScripts.length,
      hasTavernHelper: Boolean(
        extObj.tavern_helper || extObj.TavernHelper || extObj.TavernHelper_scripts,
      ),
      hasDepthPrompt: Boolean(extObj.depth_prompt?.prompt || (typeof extObj.depth_prompt === 'string' && extObj.depth_prompt)),
      depthPromptPreview:
        typeof extObj.depth_prompt?.prompt === 'string' && extObj.depth_prompt.prompt.trim()
          ? extObj.depth_prompt.prompt.trim().slice(0, 200)
          : null,
      hasHtmlInGreeting: /<(?:div|style|table|details|section)\b/i.test(allGreetingsText),
      hasUpdateVariable: /<UpdateVariable>|<StatusPlaceHolderImpl\s*\/?>|<CardStatus\s*\/?>/i.test(allGreetingsText),
      hasLegacyAngleMacros: /<(?:user|char)>(?![\s\S]*<\/(?:user|char)>)/i.test(fullCardText),
    });
    break;
  }

  case 'scaffold': {
    const filePath = positional[1];
    if (!filePath || !fs.existsSync(filePath)) {
      console.error('Usage: scaffold <filePath> [--kind auto|card|worldbook|preset|chat|bundle] [--out <path>]');
      process.exit(1);
    }
    const buf = fs.readFileSync(filePath);
    const parsed = parseUploadedBase64Asset({
      filename: path.basename(filePath),
      base64Content: buf.toString('base64'),
      hintKind: typeof flags.kind === 'string' ? flags.kind : 'auto',
    });

    const warnings = [];
    if (parsed.kind === 'preset') {
      if (Array.isArray(parsed.warnings) && parsed.warnings.length > 0) {
        warnings.push({ type: 'preset_import_warnings', messages: parsed.warnings });
      }
      const ejsMods = parsed.preset.modules.filter((m) => /<%[\s\S]*?%>/.test(m.content)).map((m) => m.name);
      const macroMods = parsed.preset.modules
        .filter((m) => /\{\{(?!user\}\}|char\}\})[^}]+\}\}/i.test(m.content))
        .map((m) => m.name);
      if (ejsMods.length) warnings.push({ type: 'ejs_untranslated', modules: ejsMods });
      if (macroMods.length) warnings.push({ type: 'st_macros_remaining', modules: macroMods });
    } else if (parsed.kind === 'card') {
      parsed.card.sourcePath = path.resolve(filePath);
      const extKeys = Object.keys(parsed.card.stMeta?.extensions || {});
      if (extKeys.some((k) => /tavern_helper|mvu|regex_scripts|depth_prompt/i.test(k))) {
        warnings.push({ type: 'card_extensions_present', keys: extKeys });
      }
      const greetingsBlob = [parsed.card.firstMessage, ...(parsed.card.alternateGreetings || [])].join('\n');
      if (/<(?:div|style|table|details|section)\b/i.test(greetingsBlob)) {
        warnings.push({
          type: 'html_in_greetings',
          hint: 'Main prose and #0 greeting render pure Markdown only; rewrite HTML cover/status blocks in greetings into clean Markdown.',
        });
      }
      if (/<UpdateVariable>|<StatusPlaceHolderImpl\s*\/?>|<CardStatus\s*\/?>/i.test(greetingsBlob)) {
        warnings.push({
          type: 'mvu_tags_in_greetings',
          hint: 'Strip <UpdateVariable>/<StatusPlaceHolderImpl/> from greetings and migrate state boards to persist:true panels ({{hud.*}} + rp_commit_turn.hud / panelPatches edits).',
        });
      }
      const htmlGameRegexes = (parsed.card.postRegex || [])
        .filter((r) => r.target === 'game' && /<(?:div|style|table|details|section|iframe|svg)\b/i.test(r.replacement))
        .map((r) => r.name || r.pattern.slice(0, 40));
      if (htmlGameRegexes.length > 0) {
        warnings.push({
          type: 'html_post_regex_targets_game',
          rules: htmlGameRegexes,
          hint: 'Game prose does not render raw HTML; remove HTML-injecting postRegex from game and move status HUDs into rp_commit_turn.panels.',
        });
      }
    }

    const outputPayload =
      parsed.kind === 'card'
        ? parsed.card
        : parsed.kind === 'worldbook'
          ? parsed.worldbook
          : parsed.kind === 'preset'
            ? {
                ...parsed.preset,
                ...(parsed.processorCode ? { processorCode: parsed.processorCode } : {}),
              }
            : parsed.kind === 'chat'
              ? parsed.chat
              : parsed.bundle;

    if (typeof flags.out === 'string') {
      fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
      fs.writeFileSync(path.resolve(flags.out), JSON.stringify(outputPayload, null, 2) + '\n', 'utf8');
      printJson({ ok: true, kind: parsed.kind, outPath: path.resolve(flags.out), warnings });
    } else {
      printJson({ kind: parsed.kind, warnings, asset: outputPayload });
    }
    break;
  }

  case 'save': {
    const kind = positional[1];
    const jsonFile = positional[2];
    if (!kind || !jsonFile || !fs.existsSync(jsonFile)) {
      console.error('Usage: save <card|worldbook|preset|bundle|chat> <jsonFile> [--activate] [--no-commit] [--message "..."]');
      process.exit(1);
    }
    const raw = JSON.parse(fs.readFileSync(jsonFile, 'utf8').replace(/^\uFEFF/, ''));
    const saveOpts = {
      autoCommit: !flags['no-commit'],
      ...(typeof flags.message === 'string' ? { commitMessage: flags.message } : {}),
    };
    if (kind === 'card') {
      const saved = store.saveCard(raw, saveOpts);
      const explicitAvatar = typeof flags.avatar === 'string' ? path.resolve(flags.avatar) : '';
      const inferredPng =
        !explicitAvatar &&
        typeof raw.sourcePath === 'string' &&
        raw.sourcePath.toLowerCase().endsWith('.png')
          ? path.resolve(raw.sourcePath)
          : '';
      const avatarSrc = explicitAvatar || (!store.resolveCardAvatarFilePath(saved) ? inferredPng : '');
      let avatarSaved = false;
      if (avatarSrc && fs.existsSync(avatarSrc) && fs.statSync(avatarSrc).isFile()) {
        store.saveCardAvatar(saved.id, fs.readFileSync(avatarSrc), saveOpts);
        avatarSaved = true;
      }
      printJson({
        ok: true,
        kind,
        id: saved.id,
        name: saved.name,
        avatarSaved,
        dir: path.relative(store.rootDir, store.cardDir(saved.id)).split(path.sep).join('/'),
        absDir: store.cardDir(saved.id),
      });
    } else if (kind === 'worldbook') {
      const saved = store.saveWorldbook(raw, saveOpts);
      printJson({
        ok: true,
        kind,
        id: saved.id,
        name: saved.name,
        entryCount: saved.entries.length,
        dir: path.relative(store.rootDir, store.worldbookDir(saved.id)).split(path.sep).join('/'),
        absDir: store.worldbookDir(saved.id),
      });
    } else if (kind === 'preset') {
      const fallbackName = path.basename(jsonFile, path.extname(jsonFile));
      const normalized = normalizeNativePreset(raw, fallbackName);
      const savedRes = saveImportedPreset(store, normalized.preset, {
        processorCode: normalized.processorCode,
        saveOpts,
      });
      const saved = savedRes.preset;
      if (flags.activate) {
        store.saveConfig({ activePresetId: saved.id });
        const activeCampId = store.getConfig().activeCampaignId;
        const camp = activeCampId ? store.getCampaign(activeCampId) : null;
        if (camp) store.saveCampaign({ ...camp, presetId: saved.id });
      }
      printJson({
        ok: true,
        kind,
        id: saved.id,
        name: saved.name,
        activated: Boolean(flags.activate),
        ...(savedRes.restoredProcessorFile
          ? { restoredProcessorFile: savedRes.restoredProcessorFile }
          : {}),
        ...(savedRes.droppedProcessorFile
          ? { droppedProcessorFile: savedRes.droppedProcessorFile }
          : {}),
        warnings: [...normalized.warnings, ...savedRes.warnings],
        dir: path.relative(store.rootDir, store.presetDir(saved.id)).split(path.sep).join('/'),
        absDir: store.presetDir(saved.id),
      });
    } else if (kind === 'bundle') {
      const res = importCampaignBundle(store, raw);
      printJson({
        ok: true,
        kind,
        campaignId: res.campaign.id,
        turnCount: res.turnCount,
        warnings: res.warnings,
      });
    } else if (kind === 'chat') {
      const res = importParsedStChatIntoStore(store, raw, {
        ...(typeof flags.card === 'string' ? { cardId: flags.card } : {}),
        ...(typeof flags.name === 'string' ? { campaignName: flags.name } : {}),
      });
      printJson({
        ok: true,
        kind,
        campaignId: res.campaign.id,
        cardId: res.card.id,
        turnCount: res.turnCount,
        tailCount: res.tailCount,
      });
    } else {
      console.error(`Unsupported kind: ${kind}`);
      process.exit(1);
    }
    break;
  }

  case 'test-preset': {
    const presetId = positional[1] || store.getConfig().activePresetId;
    const preset = presetId ? store.getPreset(presetId) : null;
    if (!preset) {
      console.error(`Preset not found: ${presetId}`);
      process.exit(1);
    }
    const sampleCampaign =
      (store.getConfig().activeCampaignId && store.getCampaign(store.getConfig().activeCampaignId)) || {
        id: '__dryrun__',
        name: 'DryRun',
        cardId: '',
        presetId: preset.id,
        activeWorldbookIds: [],
        greetingIndex: 0,
        userName: 'User',
        userPersona: '',
        mode: 'theater',
        arcNumber: 1,
        keepTailTurns: 5,
        warnTokenK: 300,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        compactionCount: 0,
      };
    const card = sampleCampaign.cardId ? store.getCard(sampleCampaign.cardId) : null;
    const ss = await runSessionStartProcessor({
      store,
      campaign: sampleCampaign,
      card,
      preset,
      sections: ['[DryRun Section]'],
    });
    const pre = await runPreTurnProcessor({
      store,
      campaign: sampleCampaign,
      card,
      preset,
      lastUserInput: typeof flags.input === 'string' ? flags.input : '推开门观察房间',
      turnCount: Number(flags.turn) || 1,
    });
    const post = await runPostCommitProcessor({
      store,
      campaign: sampleCampaign,
      card,
      preset,
      draft: {
        mode: 'theater',
        userMessage: typeof flags.input === 'string' ? flags.input : '推开门观察房间',
        game:
          typeof flags['sample-output'] === 'string'
            ? flags['sample-output']
            : '<think>内部思考</think>门缓缓打开。<details><summary>状态</summary>体力：100</details>',
        options: ['继续前进'],
        comment: '',
        tags: {},
        panels: [],
      },
    });
    printJson({
      ok: true,
      presetId: preset.id,
      processorFile: preset.processorFile || null,
      sessionStartSectionCount: ss.sections.length,
      preExtraBlocks: pre.extraBlocks,
      postDraft: post.draft,
    });
    break;
  }

  case 'test-lore': {
    const campId = positional[1] || store.getConfig().activeCampaignId;
    const camp = campId ? store.getCampaign(campId) : null;
    if (!camp) {
      console.error(`Campaign not found: ${campId}`);
      process.exit(1);
    }
    const card = camp.cardId ? store.getCard(camp.cardId) : null;
    const wbs = camp.activeWorldbookIds.map((id) => store.getWorldbook(id)).filter(Boolean);
    const all = collectAllLoreEntriesAnnotated(card, wbs);
    const text = typeof flags.text === 'string' ? flags.text : '';
    const hits = scanTriggeredLoreAdvanced({
      allEntries: all,
      lastUserInput: text,
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      defaultScanDepth: camp.loreScanDepth ?? 3,
      maxRecursion: camp.loreMaxRecursion ?? 2,
    });
    printJson({
      campaignId: camp.id,
      totalEntries: all.length,
      constantCount: all.filter((x) => x.entry.constant).length,
      triggeredCount: hits.length,
      triggered: hits.map((h) => ({
        comment: h.entry.comment,
        source: h.source,
        matchedKeys: h.matchedKeys,
        recursionDepth: h.recursionDepth,
      })),
    });
    break;
  }

  case 'export': {
    const kind = positional[1];
    const id = positional[2] || store.getConfig().activeCampaignId;
    if (!kind || !id) {
      console.error(
        'Usage: export <card-png|card-json|worldbook|preset-native|preset-st|st-chat|novel-txt|novel-md|novel-html|campaign-md|bundle> <id> [--out <path>]',
      );
      process.exit(1);
    }
    const exportDir = path.join(store.rootDir, 'exports');
    const writeExport = (defaultFilename, content) => {
      const target = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(exportDir, defaultFilename);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (Buffer.isBuffer(content)) fs.writeFileSync(target, content);
      else fs.writeFileSync(target, content, 'utf8');
      printJson({ ok: true, kind, outPath: target, bytes: Buffer.byteLength(content) });
    };

    if (kind === 'card-png' || kind === 'card-json') {
      const card = store.getCard(id);
      if (!card) throw new Error(`Card not found: ${id}`);
      if (kind === 'card-png') {
        const png = embedCardJsonIntoPng(store.getCardAvatarBuffer(card), card);
        writeExport(`${card.id}.png`, png);
      } else {
        writeExport(`${card.id}.card.json`, JSON.stringify(toStV2CardPayload(card), null, 2) + '\n');
      }
    } else if (kind === 'worldbook') {
      const wb = store.getWorldbook(id);
      if (!wb) throw new Error(`Worldbook not found: ${id}`);
      writeExport(`${wb.id}.worldbook.json`, JSON.stringify(exportWorldbookToStJson(wb), null, 2) + '\n');
    } else if (kind === 'preset-native' || kind === 'preset-st') {
      const preset = store.getPreset(id);
      if (!preset) throw new Error(`Preset not found: ${id}`);
      const obj =
        kind === 'preset-st'
          ? exportPresetToStJson(preset)
          : exportPresetToNativeJson(preset, { store });
      writeExport(`${preset.id}.${kind}.json`, JSON.stringify(obj, null, 2) + '\n');
    } else if (kind === 'bundle') {
      const bundle = exportCampaignBundle(store, id);
      writeExport(`${id}.agytavern-bundle.json`, JSON.stringify(bundle, null, 2) + '\n');
    } else {
      const camp = store.getCampaign(id);
      if (!camp) throw new Error(`Campaign not found: ${id}`);
      const branch = store.getActiveBranch(camp.id);
      const turns = branch
        ? getBranchAncestryTurns({ store, campaign: camp, branch }).allAncestryTurns
        : store.readAllTurns(camp.id);
      const card = camp.cardId ? store.getCard(camp.cardId) : null;
      if (kind === 'st-chat') {
        const jsonl = exportCampaignToStChatJsonl({ campaign: camp, card, turns });
        writeExport(`${camp.id}.jsonl`, jsonl);
      } else if (kind === 'campaign-md') {
        const res = exportCampaignToMarkdown({
          campaign: camp,
          card,
          turns,
          archive: store.getArchive(camp.id, branch?.id),
          branchLabel: branch?.label,
        });
        writeExport(res.filename, res.markdown);
      } else if (kind === 'novel-txt' || kind === 'novel-md' || kind === 'novel-html') {
        const fmt = kind.replace('novel-', '');
        const novel = exportCampaignToNovel({
          campaign: camp,
          card,
          turns,
          format: fmt,
          includeUserActions: Boolean(flags['include-user']),
          chapterSize: flags['chapter-size'] ? Number(flags['chapter-size']) : 8,
        });
        writeExport(novel.filename, novel.content);
      } else {
        throw new Error(`Unsupported export kind: ${kind}`);
      }
    }
    break;
  }

  case 'validate': {
    const issues = validateDataDirectory(store.dataDir);
    printJson({ ok: issues.filter((i) => i.severity === 'error').length === 0, issueCount: issues.length, issues });
    break;
  }

  case 'git-status':
  case 'git-diff':
  case 'git-commit':
  case 'git-rollback': {
    const kind = positional[1];
    const id = positional[2];
    if (!kind || !id || !['card', 'worldbook', 'preset'].includes(kind)) {
      console.error(`Usage: ${cmd} <card|worldbook|preset> <id> [-m "commit message"]`);
      process.exit(1);
    }
    const dir =
      kind === 'card'
        ? store.cardDir(id)
        : kind === 'worldbook'
          ? store.worldbookDir(id)
          : store.presetDir(id);
    if (!fs.existsSync(dir)) {
      console.error(`Asset directory not found: ${dir}`);
      process.exit(1);
    }
    ensureAssetGitRepo(dir, `init: ${kind} "${id}"`);
    if (cmd === 'git-status') {
      process.stdout.write(runAssetGit(dir, ['status', '--short']));
    } else if (cmd === 'git-diff') {
      process.stdout.write(runAssetGit(dir, ['diff']));
    } else if (cmd === 'git-commit') {
      const msg =
        (typeof flags.m === 'string' && flags.m.trim()) ||
        (typeof flags.message === 'string' && flags.message.trim()) ||
        `update: ${kind} "${id}"`;
      printJson(commitAssetRepo(dir, msg));
    } else if (cmd === 'git-rollback') {
      runAssetGit(dir, ['checkout', '--', '.']);
      runAssetGit(dir, ['clean', '-fd']);
      printJson({ ok: true, kind, id, absDir: dir, rolledBack: true });
    }
    break;
  }

  default:
    console.log(
      [
        'AgyTavern Studio CLI',
        'Commands: list | inspect-st | scaffold | save | test-preset | test-lore | export | validate | git-status | git-diff | git-commit | git-rollback',
      ].join('\n'),
    );
}
