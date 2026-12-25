import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { createAppEngineRuntime } from '../src/core/state-builder.js';
import { handleUiDispatch } from '../src/core/ui-dispatcher.js';
import { resolveAgySidecarConversation } from '../src/core/session-context.js';
import { createSidecarApiHandlers } from '../src/server/sidecar-reader.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runStop } from '../src/hooks/stop.js';
import { foldAmendedTurns } from '../src/shared/amend.js';
import {
  attachCgToFloor,
  buildArtStudioTaskPrompt,
  deleteCgFromFloor,
  generateWithExternalCgProvider,
  queueOrPendingCgOnFloor,
  readCgMediaFile,
  shouldAutoTriggerCg,
} from '../src/shared/cg-engine.js';

// Minimal valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-cg-test-'));
  const store = new TavernStore(root);
  const preset = store.ensureDefaultPreset();
  const card = store.saveCard({
    id: 'card_cg',
    name: '林雾',
    description: '银发少年侦探',
    personality: '冷静',
    scenario: '雨夜钟楼',
    firstMessage: '雨点敲在钟楼的彩色玻璃上。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    importedAt: new Date().toISOString(),
  });
  store.saveCardAvatar(card.id, TINY_PNG);

  const camp = store.createCampaign({
    name: '雨夜回响',
    cardId: card.id,
    presetId: preset.id,
  });
  const branch = store.getActiveBranch(camp.id)!;
  store.saveBranch(camp.id, { ...branch, conversationId: 'conv-story-1' });
  const t1 = store.appendTurn(
    camp.id,
    {
      mode: 'theater',
      userMessage: '推开钟楼的木门',
      game: '雨幕之外，钟楼的齿轮正发出低沉的回响。',
      options: ['走上螺旋梯'],
      comment: '',
      branchId: branch.id,
      conversationId: 'conv-story-1',
    },
    1,
    branch.arcNumber,
  );
  const t2 = store.appendTurn(
    camp.id,
    {
      mode: 'theater',
      userMessage: '走上螺旋梯',
      game: '她站在雨打湿的拱窗前，回眸望向你，眼底映着远处的灯火。',
      options: ['走近她'],
      comment: '',
      branchId: branch.id,
      conversationId: 'conv-story-1',
    },
    2,
    branch.arcNumber,
  );

  return { root, store, camp, branch, card, t1, t2 };
}

describe('Scene CG & Independent Art Studio', () => {
  it('attaches CG files safely, validates magic bytes & path jail, preserves across amends, and cleans up on delete', () => {
    const { root, store, camp, branch, t2 } = makeFixture();
    try {
      const srcPng = path.join(root, 'nano-banana-out.png');
      fs.writeFileSync(srcPng, TINY_PNG);

      const attached = attachCgToFloor(store, {
        campaignId: camp.id,
        branchId: branch.id,
        floor: 2,
        imagePath: srcPng,
        caption: '雨夜拱窗',
        prompt: 'rainy night arched window cinematic illustration',
        provider: 'host-native',
        aspectRatio: '16:9',
      });
      expect(attached.asset.status).toBe('ready');
      expect(attached.asset.file).toMatch(/^f2_.*\.png$/);
      expect(fs.existsSync(attached.fullPath)).toBe(true);

      // Media read succeeds for valid file and rejects traversal
      const media = readCgMediaFile(store, camp.id, attached.asset.file);
      expect(media?.mimeType).toBe('image/png');
      expect(media?.buffer.equals(TINY_PNG)).toBe(true);
      expect(readCgMediaFile(store, camp.id, '../meta.json')).toBeNull();

      // Rejects invalid image payloads
      const fakeTxt = path.join(root, 'not-an-image.png');
      fs.writeFileSync(fakeTxt, 'plain text not png', 'utf8');
      expect(() =>
        attachCgToFloor(store, {
          campaignId: camp.id,
          branchId: branch.id,
          floor: 2,
          imagePath: fakeTxt,
        }),
      ).toThrow(/无法识别图片格式/);

      // Preserves CG across non-destructive floor amend
      const updatedT2 = store.readArcTurns(camp.id, branch.arcNumber).find((t) => t.id === t2.id)!;
      expect(updatedT2.cgAssets?.length).toBe(1);
      const amended = foldAmendedTurns([
        updatedT2,
        {
          ...updatedT2,
          id: 'turn_amend_v2',
          amendsTurnId: updatedT2.id,
          game: '修订后的拱窗场景正文。',
          cgAssets: undefined,
        },
      ]);
      expect(amended).toHaveLength(1);
      expect(amended[0].cgAssets?.[0]?.file).toBe(attached.asset.file);

      // Pin & delete cleans up file + unpins reference
      store.saveCampaign({
        ...store.getCampaign(camp.id)!,
        cgPinnedRefAsset: { file: attached.asset.file, floor: 2, caption: '雨夜拱窗' },
      });
      expect(deleteCgFromFloor(store, camp.id, 2, attached.asset.id, branch.id)).toBe(true);
      expect(fs.existsSync(attached.fullPath)).toBe(false);
      expect(store.getCampaign(camp.id)?.cgPinnedRefAsset).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('isolates dedicated Art Studio conversations from RP hooks, exposes Art Studio state, and keeps API secrets out of get_state', async () => {
    const { root, store, camp, branch } = makeFixture();
    try {
      const artConvId = 'conv-art-studio-1';
      store.saveCampaign({
        ...store.getCampaign(camp.id)!,
        artConversationId: artConvId,
        cgMode: 'auto',
      });
      store.saveCampaignVisualNotes(camp.id, '主角黑发、深灰风衣，冷暖电影光影。');
      store.saveCgSecrets({
        openaiApiKey: 'sk-super-secret-do-not-leak',
        geminiApiKey: 'AIza-super-secret-do-not-leak',
      });

      // Hooks must remain completely silent on Art Studio conversations
      const preRes = await runPreInvocation(
        { conversationId: artConvId, invocationNum: 0, lastUserInput: '帮我把她头发改长一点' },
        root,
      );
      expect(preRes).toEqual({});
      const stopRes = await runStop(
        { conversationId: artConvId, terminationReason: 'NO_TOOL_CALL' },
        root,
      );
      expect(stopRes).toEqual({});

      // Sidecar conversation resolver recognizes Art Studio mode (never bindable as story chat)
      const resolved = resolveAgySidecarConversation(store, artConvId, store.getHookState());
      expect(resolved?.isArtStudio).toBe(true);
      expect(resolved?.bindable).toBe(false);
      expect(resolved?.campaign?.id).toBe(camp.id);

      const rt = createAppEngineRuntime(store, { brainRootDir: path.join(root, 'brain') });
      const handlers = createSidecarApiHandlers(rt);
      const stateRes = await handlers.handleStateGet({ conversationId: artConvId });
      const sc = stateRes.structuredContent as Record<string, unknown>;
      expect(sc.isArtStudioConversation).toBe(true);
      expect((sc.campaignCg as Record<string, unknown>).storyConversationId).toBe('conv-story-1');
      expect((sc.campaignCg as Record<string, unknown>).artConversationId).toBe(artConvId);
      expect((sc.campaignCg as Record<string, unknown>).visualNotes).toContain('深灰风衣');
      expect((sc.campaignCg as Record<string, unknown>).useCardAvatarRef).toBe(false);

      // Raw secrets must NEVER appear in serialized state
      const rawJson = JSON.stringify(sc);
      expect(rawJson).not.toContain('sk-super-secret');
      expect(rawJson).not.toContain('AIza-super-secret');
      expect((sc.cgStatus as Record<string, unknown>).hasOpenAiKey).toBe(true);
      expect((sc.cgStatus as Record<string, unknown>).hasGeminiKey).toBe(true);

      // Default prompt does NOT force card avatar.png unless opted in
      const promptNoRef = buildArtStudioTaskPrompt({
        campaign: store.getCampaign(camp.id)!,
        branchId: branch.id,
        floor: 2,
        brief: '雨夜拱窗特写',
        hostKind: 'agy',
        isFirstMessage: true,
      });
      expect(promptNoRef).not.toContain('avatar.png');
      expect(promptNoRef).toContain('rp_cg_studio');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces cooldown, drains queued host-native auto-CG exactly once via Sidecar, and supports Codex copy & lazy get_cg_media', async () => {
    const { root, store, camp, branch } = makeFixture();
    try {
      store.saveCampaign({
        ...store.getCampaign(camp.id)!,
        cgMode: 'auto',
        cgCooldownFloors: 3,
      });
      const updatedCamp = store.getCampaign(camp.id)!;
      expect(shouldAutoTriggerCg(store, updatedCamp, branch, 2)).toBe(true);

      // Queue host-native auto-CG on floor 2
      queueOrPendingCgOnFloor(store, {
        campaignId: camp.id,
        branchId: branch.id,
        floor: 2,
        status: 'queued',
        provider: 'host-native',
        prompt: '她站在雨打湿的拱窗前',
        caption: '雨窗回眸',
      });

      // Floor 3 and 4 are inside cooldown (gap < 3); floor 5 is eligible
      expect(shouldAutoTriggerCg(store, updatedCamp, branch, 3)).toBe(false);
      expect(shouldAutoTriggerCg(store, updatedCamp, branch, 4)).toBe(false);
      expect(shouldAutoTriggerCg(store, updatedCamp, branch, 5)).toBe(true);

      // Sidecar claims & dispatches queued job exactly once
      const dispatchedCalls: Array<{ prompt: string; storyConv?: string }> = [];
      const rt = createAppEngineRuntime(store, { brainRootDir: path.join(root, 'brain') });
      const handlers = createSidecarApiHandlers(rt, {
        dispatchArtStudioMessage: async ({ prompt, storyConversationId }) => {
          dispatchedCalls.push({ prompt, storyConv: storyConversationId });
          return { conversationId: 'conv-art-created-1', created: true };
        },
      });
      await handlers.drainQueuedAutoCg();
      await handlers.drainQueuedAutoCg(); // second call must be a no-op!
      expect(dispatchedCalls).toHaveLength(1);
      expect(dispatchedCalls[0].storyConv).toBe('conv-story-1');
      expect(store.getCampaign(camp.id)?.artConversationId).toBe('conv-art-created-1');

      // Attach final PNG and verify Sidecar /api/media + Codex get_cg_media
      const attached = attachCgToFloor(store, {
        campaignId: camp.id,
        branchId: branch.id,
        floor: 2,
        imageBuffer: TINY_PNG,
        caption: '雨窗回眸',
        provider: 'host-native',
      });
      const mediaRes = handlers.handleMediaGet({ campaignId: camp.id, file: attached.asset.file });
      expect(mediaRes?.mimeType).toBe('image/png');
      expect(mediaRes?.buffer.equals(TINY_PNG)).toBe(true);

      // Codex lazy media fetch & Codex Art Studio copy prompt
      const codexMedia = await handleUiDispatch(rt, {
        action: 'get_cg_media',
        payload: { campaignId: camp.id, file: attached.asset.file },
        sessionCtx: { host: 'codex', threadId: 'codex-thread-1' },
      });
      expect(String((codexMedia.structuredContent as Record<string, unknown>).dataUrl)).toMatch(
        /^data:image\/png;base64,/,
      );

      const codexGen = await handleUiDispatch(rt, {
        action: 'cg_action',
        payload: {
          action: 'generate',
          campaignId: camp.id,
          branchId: branch.id,
          floor: 2,
          sourceSnippet: '她站在雨打湿的拱窗前',
          provider: 'host-native',
        },
        sessionCtx: { host: 'codex', threadId: 'codex-thread-1' },
      });
      const copyPrompt = String((codexGen.structuredContent as Record<string, unknown>).copyPrompt || '');
      expect(copyPrompt).toContain('image_generation');
      expect(copyPrompt).toContain('rp_cg_studio');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('calls external openai-compat and gemini-api image providers cleanly', async () => {
    const { root, store } = makeFixture();
    try {
      store.saveConfig({
        cgOpenAiBaseUrl: 'https://mock-openai.local/v1',
        cgOpenAiModel: 'gpt-image-1',
        cgGeminiBaseUrl: 'https://mock-gemini.local',
        cgGeminiModel: 'gemini-2.5-flash-image',
      });
      store.saveCgSecrets({
        openaiApiKey: 'sk-test-openai',
        geminiApiKey: 'AIza-test-gemini',
      });

      const b64 = TINY_PNG.toString('base64');

      // 1. OpenAI-compatible mock
      const openaiFetch = (async (url: string | URL, init?: RequestInit) => {
        expect(String(url)).toBe('https://mock-openai.local/v1/images/generations');
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer sk-test-openai');
        return new Response(
          JSON.stringify({ data: [{ b64_json: b64, revised_prompt: 'refined prompt' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const resOpenAi = await generateWithExternalCgProvider(store, {
        provider: 'openai-compat',
        prompt: 'gothic cathedral rainstorm',
        aspectRatio: '16:9',
        fetchImpl: openaiFetch,
      });
      expect(resOpenAi.mimeType).toBe('image/png');
      expect(resOpenAi.buffer.equals(TINY_PNG)).toBe(true);
      expect(resOpenAi.revisedPrompt).toBe('refined prompt');

      // 2. Gemini API mock
      const geminiFetch = (async (url: string | URL, init?: RequestInit) => {
        expect(String(url)).toBe(
          'https://mock-gemini.local/v1beta/models/gemini-2.5-flash-image:generateContent',
        );
        const headers = init?.headers as Record<string, string>;
        expect(headers['x-goog-api-key']).toBe('AIza-test-gemini');
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'image/png', data: b64 } }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const resGemini = await generateWithExternalCgProvider(store, {
        provider: 'gemini-api',
        prompt: 'moonlit rooftop silhouette',
        aspectRatio: '16:9',
        fetchImpl: geminiFetch,
      });
      expect(resGemini.mimeType).toBe('image/png');
      expect(resGemini.buffer.equals(TINY_PNG)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
