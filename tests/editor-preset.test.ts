import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { buildEditorPresetBundle } from '../src/shared/prompt-engine.js';
import { runEditorSessionStart } from '../src/hooks/editor-session-start.js';
import { runEditorPreInvocation } from '../src/hooks/editor-pre-invocation.js';
import { runSessionStart } from '../src/hooks/session-start.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';

function createTempStore() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-editor-preset-'));
  const store = new TavernStore(tmpRoot);
  return { tmpRoot, store };
}

describe('rp-studio-editor Preset Injection & /rp-preset Hook', () => {
  it('injects all enabled preset modules verbatim while stripping only auto-generated rp-director boilerplate', () => {
    const bundle = buildEditorPresetBundle({
      preset: {
        id: 'style_alpha',
        name: '测试叙事预设 Alpha',
        importedAt: new Date().toISOString(),
        personaRolePrompt: [
          '你是一名专注长篇互动叙事与角色扮演的叙事导演与写手。',
          '请严格以本会话提供的角色设定、世界观资料、压缩档案、近期剧情和下方激活的写作规则为准进行创作。',
          '严禁代入编程助手身份，严禁在故事正文中提及代码、工具名称、系统规则或打破第四面墙（除非处于聊天/OOC模式）。',
          '自定义导语：行文偏冷峻电影感，善用留白与器物意象。',
        ].join('\n'),
        outputContractTheater: '必须调用 rp_commit_turn 写入 game 字段',
        outputContractChat: 'OOC 自由讨论',
        modules: [
          {
            id: 'm1',
            name: '核心文风',
            category: '文风',
            placement: 'system',
            enabled: true,
            content: '描写 {{char}} 与 {{user}} 互动时注重五感与停顿。{{time}}',
          },
          {
            id: 'm2',
            name: '关闭的模块',
            category: '可选',
            placement: 'system',
            enabled: false,
            content: '这段不应出现在注入内容中。',
          },
          {
            id: 'm3',
            name: '尾注节奏模块',
            category: '节奏',
            placement: 'tail',
            enabled: true,
            content: '每段结尾保留呼吸感与动作停顿。',
          },
        ],
      },
      tasteAnchors: '- 避免机械排比句与强行升华结尾。',
    });

    const text = bundle.chunks.join('\n');
    expect(bundle.enabledModuleCount).toBe(2);
    expect(text).toContain('测试叙事预设 Alpha');
    expect(text).toContain('自定义导语：行文偏冷峻电影感');
    expect(text).not.toContain('严禁代入编程助手身份');
    expect(text).not.toContain('必须调用 rp_commit_turn 写入 game 字段');
    expect(text).toContain('描写 {{char}} 与 {{user}} 互动时注重五感与停顿。');
    expect(text).not.toContain('{{time}}');
    expect(text).not.toContain('这段不应出现在注入内容中');
    expect(text).toContain('每段结尾保留呼吸感与动作停顿。');
    expect(text).toContain('避免机械排比句与强行升华结尾');
    expect(text).toContain('工坊模式前置说明（rp-studio-editor）');
    expect(text).toContain('工坊执笔与互动准则');
    expect(text).toContain('严禁调用 `rp_commit_turn`');
  });

  it('auto-injects active preset + global Taste Anchors on editor SessionStart while global SessionStart stays silent', async () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const preset = store.savePreset({
        id: 'noir_style',
        name: '冷峻雨夜预设',
        importedAt: new Date().toISOString(),
        personaRolePrompt:
          '严禁代入编程助手身份，严禁在故事正文中提及代码、工具名称、系统规则或打破第四面墙（除非处于聊天/OOC模式）。',
        outputContractTheater: '剧场输出契约',
        outputContractChat: 'OOC 契约',
        modules: [
          {
            id: 'mod_voice',
            name: '冷峻镜头感',
            category: '文风',
            placement: 'system',
            enabled: true,
            content: '用湿冷霓虹与短句切分营造电影镜头感。',
          },
        ],
      });
      store.saveConfig({ activePresetId: preset.id });
      store.saveGlobalTasteAnchors('## 避坑\n- 禁止出现“命运的齿轮悄然转动”。');

      // Global plugin SessionStart remains 100% silent (protects normal coding chats)
      const globalStart = await runSessionStart({ conversationId: 'conv-editor-1' }, tmpRoot);
      expect(globalStart.injectSteps).toBeUndefined();

      // Editor-scoped SessionStart injects the preset + global Taste Anchors + user banner
      const editorStart = await runEditorSessionStart({ conversationId: 'conv-editor-1' }, tmpRoot);
      expect(editorStart.injectSteps?.length).toBeGreaterThanOrEqual(2);
      const sysText = editorStart.injectSteps!
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(sysText).toContain('冷峻雨夜预设');
      expect(sysText).toContain('用湿冷霓虹与短句切分营造电影镜头感');
      expect(sysText).toContain('命运的齿轮悄然转动');
      expect(sysText).not.toContain('严禁代入编程助手身份');

      const banner = editorStart.injectSteps!.find((s) => s.systemMessage.metadata?.user_markdown);
      expect(String(banner?.systemMessage.metadata?.user_markdown || '')).toContain('冷峻雨夜预设');
      expect(String(banner?.systemMessage.metadata?.user_markdown || '')).toContain('全局 Taste 锚点');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('handles /rp-preset list, switch, inline task, --campaign, reload, and off cleanly without colliding with global PreInvocation', async () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const p1 = store.savePreset({
        id: 'preset_calm',
        name: '克制日常',
        importedAt: new Date().toISOString(),
        personaRolePrompt: '',
        outputContractTheater: '',
        outputContractChat: '',
        modules: [
          {
            id: 'c1',
            name: '日常质感',
            category: '文风',
            placement: 'system',
            enabled: true,
            content: '重视生活气息与细节停顿。',
          },
        ],
      });
      const p2 = store.savePreset({
        id: 'preset_epic',
        name: '史诗 奇幻',
        importedAt: new Date().toISOString(),
        personaRolePrompt: '',
        outputContractTheater: '',
        outputContractChat: '',
        modules: [
          {
            id: 'e1',
            name: '史诗语感',
            category: '文风',
            placement: 'system',
            enabled: true,
            content: '句式雄浑古雅，善用自然意象。',
          },
        ],
      });
      store.saveConfig({ activePresetId: p1.id });
      store.saveGlobalTasteAnchors('- 全局：拒绝浮夸感叹号。');

      const camp = store.createCampaign({
        name: '北境长夜',
        cardId: 'card_north',
        presetId: p2.id,
        userName: '旅人',
      });
      store.saveCampaignTasteAnchors(camp.id, '- 北境专属：多写风雪声与火光温度。');

      // Normal prompt -> editor PreInvocation is 100% silent
      const noop = await runEditorPreInvocation(
        { conversationId: 'conv-ed-2', invocationNum: 0, lastUserInput: '帮我写一张新卡开场白' },
        tmpRoot,
      );
      expect(noop.injectSteps).toBeUndefined();

      // invocationNum > 0 -> debounced silent even for /rp-preset
      const debounced = await runEditorPreInvocation(
        { conversationId: 'conv-ed-2', invocationNum: 1, lastUserInput: '/rp-preset list' },
        tmpRoot,
      );
      expect(debounced.injectSteps).toBeUndefined();

      // Global PreInvocation stays silent on unbound editor conversation receiving /rp-preset
      const globalRes = await runPreInvocation(
        { conversationId: 'conv-ed-2', invocationNum: 0, lastUserInput: '/rp-preset list' },
        tmpRoot,
      );
      expect(globalRes.injectSteps).toBeUndefined();

      // 1. `/rp-preset` lists available presets locally
      const listRes = await runEditorPreInvocation(
        { conversationId: 'conv-ed-2', invocationNum: 0, lastUserInput: '/rp-preset' },
        tmpRoot,
      );
      expect(listRes.terminationBehavior).toBe('terminate');
      const listMd = String(listRes.injectSteps?.[0].systemMessage.metadata?.user_markdown || '');
      expect(listMd).toContain('克制日常');
      expect(listMd).toContain('史诗 奇幻');

      // 2. `/rp-preset <name with spaces>` switches locally with 0 model tokens
      const switchRes = await runEditorPreInvocation(
        { conversationId: 'conv-ed-2', invocationNum: 0, lastUserInput: '/rp-preset 史诗 奇幻' },
        tmpRoot,
      );
      expect(switchRes.terminationBehavior).toBe('terminate');
      const switchSys = switchRes.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(switchSys).toContain('预设已切换 / 重载');
      expect(switchSys).toContain('句式雄浑古雅');

      // 3. `/rp-preset <id> <trailing task>` injects preset and proceeds directly to model
      const inlineRes = await runEditorPreInvocation(
        {
          conversationId: 'conv-ed-2',
          invocationNum: 0,
          lastUserInput: '/rp-preset preset_calm 帮我润色这段角色卡开场白',
        },
        tmpRoot,
      );
      expect(inlineRes.terminationBehavior).toBe('');
      const inlineSys = inlineRes.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(inlineSys).toContain('重视生活气息与细节停顿');

      // 4. `/rp-preset --campaign <name>` loads campaign's preset + campaign-specific & global Taste Anchors
      const campRes = await runEditorPreInvocation(
        {
          conversationId: 'conv-ed-2',
          invocationNum: 0,
          lastUserInput: '/rp-preset --campaign 北境长夜',
        },
        tmpRoot,
      );
      expect(campRes.terminationBehavior).toBe('terminate');
      const campSys = campRes.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(campSys).toContain('史诗 奇幻');
      expect(campSys).toContain('全局：拒绝浮夸感叹号');
      expect(campSys).toContain('北境专属：多写风雪声与火光温度');

      // 5. `/rp-preset off` disables writing preset locally
      const offRes = await runEditorPreInvocation(
        { conversationId: 'conv-ed-2', invocationNum: 0, lastUserInput: '/rp-preset off' },
        tmpRoot,
      );
      expect(offRes.terminationBehavior).toBe('terminate');
      expect(offRes.injectSteps?.[0].systemMessage.systemMessage).toContain('工坊写作预设已停用');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('always injects [AgyTavern 工坊运行环境] with resolved studio-cli.mjs and dataDir even on an empty fresh store', async () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const startRes = await runEditorSessionStart({ conversationId: 'conv-fresh-empty' }, tmpRoot);
      expect(startRes.injectSteps?.length).toBe(1);
      const envMsg = startRes.injectSteps![0].systemMessage.systemMessage;
      expect(envMsg).toContain('[AgyTavern 工坊运行环境]');
      expect(envMsg).toContain('studio-cli.mjs');
      expect(envMsg).toContain(store.dataDir);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
