import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { TavernStore } from './storage.js';
import { isPathInside } from './storage.js';
import { getBranchAncestryTurns } from './branch-engine.js';
import type {
  CampaignBranch,
  CampaignMeta,
  CgMode,
  CgProviderKind,
  GlobalConfig,
  StoryTurn,
  TurnCgAsset,
} from './types.js';

export const DEFAULT_CG_COOLDOWN_FLOORS = 4;
export const DEFAULT_OPENAI_IMAGE_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-1';
export const DEFAULT_GEMINI_IMAGE_BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_GEMINI_IMAGE_MODEL = 'gemini-2.5-flash-image';

const MAX_CG_IMAGE_BYTES = 24 * 1024 * 1024; // 24 MB safety cap

export interface ResolvedCgPolicy {
  mode: CgMode;
  provider: CgProviderKind;
  cooldownFloors: number;
  styleNote: string;
  useCardAvatarRef: boolean;
  artModel: string;
  openaiBaseUrl: string;
  openaiModel: string;
  geminiBaseUrl: string;
  geminiModel: string;
}

export function resolveCampaignCgPolicy(
  config: GlobalConfig,
  campaign: CampaignMeta | null | undefined,
): ResolvedCgPolicy {
  const mode: CgMode = campaign?.cgMode || config.cgDefaultMode || 'off';
  const provider: CgProviderKind = campaign?.cgProvider || config.cgDefaultProvider || 'host-native';
  const rawCooldown = campaign?.cgCooldownFloors ?? config.cgCooldownFloors ?? DEFAULT_CG_COOLDOWN_FLOORS;
  const cooldownFloors = Math.max(1, Math.min(50, Math.floor(Number(rawCooldown) || DEFAULT_CG_COOLDOWN_FLOORS)));
  const styleNote = (campaign?.cgStyleNote ?? config.cgStyleNote ?? '').trim();
  const useCardAvatarRef = Boolean(campaign?.cgUseCardAvatarRef);
  const artModel = (config.cgArtModel || 'flash').trim() || 'flash';
  const openaiBaseUrl = (config.cgOpenAiBaseUrl || DEFAULT_OPENAI_IMAGE_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  const openaiModel = (config.cgOpenAiModel || DEFAULT_OPENAI_IMAGE_MODEL).trim();
  const geminiBaseUrl = (config.cgGeminiBaseUrl || DEFAULT_GEMINI_IMAGE_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  const geminiModel = (config.cgGeminiModel || DEFAULT_GEMINI_IMAGE_MODEL).trim();

  return {
    mode,
    provider,
    cooldownFloors,
    styleNote,
    useCardAvatarRef,
    artModel,
    openaiBaseUrl,
    openaiModel,
    geminiBaseUrl,
    geminiModel,
  };
}

export function expandEnvSecret(raw: string | undefined): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const m = trimmed.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (m) {
    return String(process.env[m[1]] || '').trim();
  }
  return trimmed;
}

export function detectImageFormat(buf: Buffer): { mimeType: string; ext: string } | null {
  if (!buf || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  // GIF87a / GIF89a
  const hdr6 = buf.subarray(0, 6).toString('ascii');
  if (hdr6 === 'GIF87a' || hdr6 === 'GIF89a') {
    return { mimeType: 'image/gif', ext: 'gif' };
  }
  return null;
}

export function normalizeAspectRatio(raw?: string): string {
  const clean = String(raw || '').trim();
  if (/^(16:9|4:3|3:4|1:1|9:16|3:2|2:3)$/.test(clean)) return clean;
  return '16:9';
}

export function resolveCgFilePath(store: TavernStore, campaignId: string, file: string): string {
  const safeName = path.basename(String(file || '').trim());
  if (!safeName || safeName !== String(file || '').trim() || !/^[A-Za-z0-9._-]+$/.test(safeName)) {
    throw new Error(`Invalid CG filename: ${file}`);
  }
  const cgDir = store.campaignCgDir(campaignId);
  const fullPath = store.assertInDataDir(path.join(cgDir, safeName));
  if (!isPathInside(cgDir, fullPath) || fullPath === cgDir) {
    throw new Error(`CG path escapes campaign cg directory: ${file}`);
  }
  return fullPath;
}

export function readCgMediaFile(
  store: TavernStore,
  campaignId: string,
  file: string,
): { buffer: Buffer; mimeType: string; fullPath: string } | null {
  try {
    const fullPath = resolveCgFilePath(store, campaignId, file);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
    const buffer = fs.readFileSync(fullPath);
    const fmt = detectImageFormat(buffer);
    return {
      buffer,
      mimeType: fmt?.mimeType || 'image/png',
      fullPath,
    };
  } catch {
    return null;
  }
}

export function findTargetTurnForFloor(
  store: TavernStore,
  campaignId: string,
  floor: number,
  branchId?: string,
): { turn: StoryTurn; branch: CampaignBranch | null } | null {
  const campaign = store.getCampaign(campaignId);
  const branch = store.getBranch(campaignId, branchId);
  if (campaign && branch) {
    const ancestry = getBranchAncestryTurns({ store, campaign, branch });
    const match = ancestry.allAncestryTurns.find((t) => t.floor === floor);
    if (match) return { turn: match, branch };
  }
  // Fallback: scan all arcs for latest turn matching floor
  const arcs = store.listArcNumbers(campaignId).reverse();
  for (const arc of arcs) {
    const turns = store.readArcTurns(campaignId, arc);
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].floor === floor) {
        return { turn: turns[i], branch };
      }
    }
  }
  return null;
}

export function shouldAutoTriggerCg(
  store: TavernStore,
  campaign: CampaignMeta,
  branch: CampaignBranch | null,
  currentFloor: number,
): boolean {
  const policy = resolveCampaignCgPolicy(store.getConfig(), campaign);
  if (policy.mode !== 'auto') return false;
  if (!branch) return true;
  const ancestry = getBranchAncestryTurns({ store, campaign, branch });
  let lastCgFloor = -9999;
  for (const t of ancestry.allAncestryTurns) {
    if (t.floor >= currentFloor) continue;
    const hasActiveCg = (t.cgAssets || []).some(
      (a) => a.status === 'ready' || a.status === 'pending' || a.status === 'queued',
    );
    if (hasActiveCg && t.floor > lastCgFloor) {
      lastCgFloor = t.floor;
    }
  }
  return currentFloor - lastCgFloor >= policy.cooldownFloors;
}

export function queueOrPendingCgOnFloor(
  store: TavernStore,
  params: {
    campaignId: string;
    branchId?: string;
    floor: number;
    status: 'queued' | 'pending';
    provider: CgProviderKind;
    prompt?: string;
    caption?: string;
    aspectRatio?: string;
    sourceSnippet?: string;
    useCardAvatarRef?: boolean;
    usePinnedRef?: boolean;
  },
): TurnCgAsset {
  const found = findTargetTurnForFloor(store, params.campaignId, params.floor, params.branchId);
  if (!found) {
    throw new Error(`未找到剧目 ${params.campaignId} 的第 #${params.floor} 楼`);
  }
  const now = new Date().toISOString();
  const asset: TurnCgAsset = {
    id: `cg_${crypto.randomBytes(4).toString('hex')}`,
    file: '',
    mimeType: 'image/png',
    provider: params.provider,
    status: params.status,
    branchId: params.branchId || found.branch?.id || found.turn.branchId,
    aspectRatio: normalizeAspectRatio(params.aspectRatio),
    ...(params.caption?.trim() ? { caption: params.caption.trim() } : {}),
    ...(params.prompt?.trim() ? { prompt: params.prompt.trim() } : {}),
    ...(params.sourceSnippet?.trim() ? { sourceSnippet: params.sourceSnippet.trim() } : {}),
    ...(params.useCardAvatarRef ? { useCardAvatarRef: true } : {}),
    ...(params.usePinnedRef ? { usePinnedRef: true } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const existing = (found.turn.cgAssets || []).filter(
    (a) => a.status !== 'failed',
  );
  store.updateTurnContent(params.campaignId, found.turn.id, {
    cgAssets: [...existing, asset],
  });
  return asset;
}

export function markCgJobStatus(
  store: TavernStore,
  params: {
    campaignId: string;
    branchId?: string;
    floor: number;
    assetId: string;
    status: 'pending' | 'failed';
    error?: string;
  },
): TurnCgAsset | null {
  const found = findTargetTurnForFloor(store, params.campaignId, params.floor, params.branchId);
  if (!found) return null;
  const list = [...(found.turn.cgAssets || [])];
  const idx = list.findIndex((a) => a.id === params.assetId);
  if (idx === -1) return null;
  list[idx] = {
    ...list[idx],
    status: params.status,
    ...(params.error ? { error: params.error } : { error: undefined }),
    updatedAt: new Date().toISOString(),
  };
  store.updateTurnContent(params.campaignId, found.turn.id, { cgAssets: list });
  return list[idx];
}

export function attachCgToFloor(
  store: TavernStore,
  params: {
    campaignId: string;
    branchId?: string;
    floor: number;
    imagePath?: string;
    imageBuffer?: Buffer;
    imageBase64?: string;
    caption?: string;
    prompt?: string;
    provider?: CgProviderKind | 'manual';
    aspectRatio?: string;
    replaceAssetId?: string;
    sourceSnippet?: string;
  },
): { asset: TurnCgAsset; fullPath: string; turnId: string } {
  const found = findTargetTurnForFloor(store, params.campaignId, params.floor, params.branchId);
  if (!found) {
    throw new Error(`未找到剧目 ${params.campaignId} 的第 #${params.floor} 楼`);
  }

  let buf: Buffer;
  if (params.imageBuffer && params.imageBuffer.length > 0) {
    buf = params.imageBuffer;
  } else if (params.imageBase64 && params.imageBase64.trim()) {
    const stripped = params.imageBase64.trim().replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
    buf = Buffer.from(stripped, 'base64');
  } else if (params.imagePath && params.imagePath.trim()) {
    const resolved = path.resolve(params.imagePath.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`未找到图片文件：${params.imagePath}`);
    }
    buf = fs.readFileSync(resolved);
  } else {
    throw new Error('必须提供 imagePath、imageBase64 或 imageBuffer 之一');
  }

  if (buf.length > MAX_CG_IMAGE_BYTES) {
    throw new Error(`图片文件超过 ${Math.round(MAX_CG_IMAGE_BYTES / 1024 / 1024)} MB 限制`);
  }

  const fmt = detectImageFormat(buf);
  if (!fmt) {
    throw new Error('无法识别图片格式（仅支持 PNG / JPEG / WebP / GIF）');
  }

  const cgDir = store.campaignCgDir(params.campaignId);
  fs.mkdirSync(cgDir, { recursive: true });
  const id = params.replaceAssetId?.trim() || `cg_${crypto.randomBytes(4).toString('hex')}`;
  const filename = `f${found.turn.floor}_${id}_${crypto.randomBytes(2).toString('hex')}.${fmt.ext}`;
  const fullPath = resolveCgFilePath(store, params.campaignId, filename);
  const tmpPath = `${fullPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, fullPath);

  const now = new Date().toISOString();
  const existing = [...(found.turn.cgAssets || [])];
  // Replace matching assetId, or settle the oldest queued/pending job on this floor
  let targetIdx = params.replaceAssetId
    ? existing.findIndex((a) => a.id === params.replaceAssetId)
    : -1;
  if (targetIdx === -1) {
    targetIdx = existing.findIndex((a) => a.status === 'pending' || a.status === 'queued');
  }

  const prev = targetIdx !== -1 ? existing[targetIdx] : undefined;
  const asset: TurnCgAsset = {
    id: prev?.id || id,
    file: filename,
    mimeType: fmt.mimeType,
    provider: params.provider || prev?.provider || 'host-native',
    status: 'ready',
    branchId: params.branchId || prev?.branchId || found.branch?.id || found.turn.branchId,
    aspectRatio: normalizeAspectRatio(params.aspectRatio || prev?.aspectRatio),
    ...(params.caption?.trim() || prev?.caption
      ? { caption: (params.caption || prev?.caption || '').trim() }
      : {}),
    ...(params.prompt?.trim() || prev?.prompt
      ? { prompt: (params.prompt || prev?.prompt || '').trim() }
      : {}),
    ...(params.sourceSnippet?.trim() || prev?.sourceSnippet
      ? { sourceSnippet: (params.sourceSnippet || prev?.sourceSnippet || '').trim() }
      : {}),
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  };

  if (targetIdx !== -1) {
    existing[targetIdx] = asset;
  } else {
    existing.push(asset);
  }
  store.updateTurnContent(params.campaignId, found.turn.id, { cgAssets: existing });
  return { asset, fullPath, turnId: found.turn.id };
}

export function deleteCgFromFloor(
  store: TavernStore,
  campaignId: string,
  floor: number,
  assetId: string,
  branchId?: string,
): boolean {
  const found = findTargetTurnForFloor(store, campaignId, floor, branchId);
  if (!found) return false;
  const existing = found.turn.cgAssets || [];
  const target = existing.find((a) => a.id === assetId);
  if (!target) return false;
  const remaining = existing.filter((a) => a.id !== assetId);
  store.updateTurnContent(campaignId, found.turn.id, {
    cgAssets: remaining.length > 0 ? remaining : undefined,
  });

  // Unpin if this file was pinned as campaign reference
  const camp = store.getCampaign(campaignId);
  if (camp?.cgPinnedRefAsset?.file && camp.cgPinnedRefAsset.file === target.file) {
    store.saveCampaign({ ...camp, cgPinnedRefAsset: undefined });
  }

  // Only remove underlying file if no other turn in this campaign still references it
  if (target.file) {
    let stillReferenced = false;
    for (const arc of store.listArcNumbers(campaignId)) {
      for (const t of store.readArcTurns(campaignId, arc)) {
        if ((t.cgAssets || []).some((a) => a.file === target.file)) {
          stillReferenced = true;
          break;
        }
      }
      if (stillReferenced) break;
    }
    if (!stillReferenced) {
      try {
        const fp = resolveCgFilePath(store, campaignId, target.file);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {
        // ignore cleanup error
      }
    }
  }
  return true;
}

export interface CgGalleryItem {
  id: string;
  floor: number;
  branchId: string;
  file: string;
  mimeType: string;
  caption?: string;
  prompt?: string;
  provider: CgProviderKind | 'manual';
  aspectRatio?: string;
  status: TurnCgAsset['status'];
  error?: string;
  createdAt: string;
  isPinnedRef?: boolean;
}

export function collectBranchCgGallery(
  turns: StoryTurn[],
  pinnedRefFile?: string,
): CgGalleryItem[] {
  const out: CgGalleryItem[] = [];
  for (const t of turns) {
    for (const a of t.cgAssets || []) {
      out.push({
        id: a.id,
        floor: t.floor,
        branchId: a.branchId || t.branchId || '',
        file: a.file,
        mimeType: a.mimeType,
        caption: a.caption,
        prompt: a.prompt,
        provider: a.provider,
        aspectRatio: a.aspectRatio,
        status: a.status,
        error: a.error,
        createdAt: a.createdAt,
        isPinnedRef: Boolean(pinnedRefFile && a.file && a.file === pinnedRefFile),
      });
    }
  }
  return out;
}

export interface QueuedHostCgJob {
  campaignId: string;
  branchId: string;
  turnId: string;
  floor: number;
  asset: TurnCgAsset;
}

/**
 * Atomically claim queued `host-native` CG jobs (created by `rp_commit_turn` auto-CG)
 * by flipping their status from `'queued'` to `'pending'` before the Sidecar dispatches
 * them to the campaign's Art Studio conversation.
 */
export function claimQueuedHostCgJobs(store: TavernStore): QueuedHostCgJob[] {
  const claimed: QueuedHostCgJob[] = [];
  for (const camp of store.listCampaigns()) {
    for (const arc of store.listArcNumbers(camp.id)) {
      const turns = store.readArcTurns(camp.id, arc);
      for (const turn of turns) {
        if (!turn.cgAssets || turn.cgAssets.length === 0) continue;
        let turnDirty = false;
        const nextAssets = turn.cgAssets.map((asset) => {
          if (asset.status === 'queued' && asset.provider === 'host-native') {
            const updated: TurnCgAsset = {
              ...asset,
              status: 'pending',
              updatedAt: new Date().toISOString(),
            };
            turnDirty = true;
            claimed.push({
              campaignId: camp.id,
              branchId: updated.branchId || turn.branchId || camp.activeBranchId || '',
              turnId: turn.id,
              floor: turn.floor,
              asset: updated,
            });
            return updated;
          }
          return asset;
        });
        if (turnDirty) {
          store.updateTurnContent(camp.id, turn.id, { cgAssets: nextAssets });
        }
      }
    }
  }
  return claimed;
}

export function resolveReferenceImagePaths(
  store: TavernStore,
  campaign: CampaignMeta,
  opts: { useCardAvatarRef?: boolean; usePinnedRef?: boolean },
): Array<{ label: string; path: string }> {
  const refs: Array<{ label: string; path: string }> = [];
  if (opts.usePinnedRef && campaign.cgPinnedRefAsset?.file) {
    try {
      const fp = resolveCgFilePath(store, campaign.id, campaign.cgPinnedRefAsset.file);
      if (fs.existsSync(fp)) {
        refs.push({
          label: campaign.cgPinnedRefAsset.caption || '本局已钉选参考 CG',
          path: fp,
        });
      }
    } catch {
      // ignore invalid pinned ref
    }
  }
  if (opts.useCardAvatarRef && campaign.cardId) {
    const avatarPath = store.cardAvatarFilePath(campaign.cardId);
    if (avatarPath) {
      refs.push({ label: '角色卡立绘 (avatar)', path: avatarPath });
    }
  }
  return refs;
}

export function buildArtStudioTaskPrompt(params: {
  campaign: CampaignMeta;
  branchId: string;
  floor: number;
  brief?: string;
  sourceSnippet?: string;
  caption?: string;
  aspectRatio?: string;
  styleNote?: string;
  visualNotes?: string;
  referenceImages?: Array<{ label: string; path: string }>;
  hostKind: 'agy' | 'codex';
  isFirstMessage?: boolean;
}): string {
  const aspect = normalizeAspectRatio(params.aspectRatio);
  const lines: string[] = [];

  if (params.isFirstMessage) {
    lines.push(
      `你是剧目《${params.campaign.name}》专属的 **AgyTavern 美术室画师**（独立美术副对话，不推进剧情、不调用 rp_commit_turn）。`,
      `你完全自由把控画面构图、光影、氛围与英文/中文生图提示词；如本局角色外貌或衣着是在之前楼层临时定下的，请主动用 \`rp_recall_floors\` / \`rp_search_lore\` 查证，绝不盲猜。`,
      `如果玩家在这里和你反复讨论人设、服装或画风并达成共识，请主动调用 \`rp_cg_studio({ action: "save_visual_notes", campaignId: ${JSON.stringify(params.campaign.id)}, content: "..." })\` 记下本局视觉备忘，方便后续画图保持一致。`,
      '',
    );
  }

  lines.push(
    `[AgyTavern 美术室绘图任务]`,
    `- 剧目：${params.campaign.name}（campaignId: \`${params.campaign.id}\`，branchId: \`${params.branchId}\`，目标楼层：#${params.floor}）`,
    `- 建议画幅：${aspect}`,
  );

  if (params.caption?.trim()) {
    lines.push(`- 画面标题：${params.caption.trim()}`);
  }
  if (params.styleNote?.trim()) {
    lines.push(`- 玩家画风偏好：${params.styleNote.trim()}`);
  }
  if (params.visualNotes?.trim()) {
    lines.push('', '【本局已约定的视觉备忘 (visual-notes.md)】', params.visualNotes.trim());
  }
  if (params.referenceImages && params.referenceImages.length > 0) {
    lines.push('', '【玩家本次勾选的参考图（请作为视觉一致参考）】');
    for (const ref of params.referenceImages) {
      lines.push(`- ${ref.label}：\`${ref.path}\``);
    }
  }
  if (params.sourceSnippet?.trim()) {
    lines.push('', '【玩家划选 / 指定的剧情片段】', params.sourceSnippet.trim());
  }
  if (params.brief?.trim()) {
    lines.push('', '【画面构想 / 导演提示】', params.brief.trim());
  }

  lines.push('', '执行步骤：');
  lines.push(
    `1. 若不确定本楼上下文或角色外貌/当前服饰，先调用 \`rp_recall_floors(campaignId: ${JSON.stringify(params.campaign.id)}, branchId: ${JSON.stringify(params.branchId)}, fromFloor: ${Math.max(1, params.floor - 3)}, toFloor: ${params.floor})\` 核对（必要时可再往前查人设初登场楼层）。`,
  );
  if (params.hostKind === 'agy') {
    lines.push(
      `2. 自由撰写高质量画面描述，调用内置 \`image-generator\` 子代理（Nano Banana）生成 ${aspect} 场景 CG（如上方提供了参考图路径，请在简报中附上该绝对路径以保持人物/画风一致）。`,
    );
  } else {
    lines.push(
      `2. 自由撰写高质量画面描述，调用 Codex 原生 \`image_generation\`（GPT Image 2）生成 ${aspect} 场景 CG（如上方提供了参考图路径，可先 \`view_image\` 观察再保持一致）。`,
    );
  }
  lines.push(
    `3. 拿到生成的本地图片路径后，**务必调用** \`rp_cg_studio({ action: "attach", campaignId: ${JSON.stringify(params.campaign.id)}, branchId: ${JSON.stringify(params.branchId)}, floor: ${params.floor}, imagePath: "<生成的图片绝对路径>", caption: "<简短中文图题>", prompt: "<本次使用的生图提示词>", aspectRatio: ${JSON.stringify(aspect)}, provider: "host-native" })\` 将 CG 挂载到阅读器对应楼层。`,
    `4. 若图片因敏感过滤被宿主引擎拒绝且用户配置了外部接口，可改用 \`rp_cg_studio({ action: "generate", campaignId: ${JSON.stringify(params.campaign.id)}, branchId: ${JSON.stringify(params.branchId)}, floor: ${params.floor}, prompt: "<完整英文/中文画面词>", aspectRatio: ${JSON.stringify(aspect)} })\`；完成后简短汇报即可，等待玩家决定是否精修或讨论人设。`,
  );

  return lines.join('\n');
}

export function buildArtStudioDiscussionPrompt(params: {
  campaign: CampaignMeta;
  branchId: string;
  visualNotes?: string;
}): string {
  const lines = [
    `你好！这里是剧目《${params.campaign.name}》的专属 **AgyTavern 美术室**（campaignId: \`${params.campaign.id}\`，当前分支: \`${params.branchId}\`）。`,
    `请先保持待命，简短向我打个招呼即可。接下来我会在这里和你讨论角色外貌、服装、画风，或让你为任意楼层绘制/精修场景 CG。`,
    `需要核对剧情与人设时可调用 \`rp_recall_floors\` / \`rp_search_lore\`；画完图后调用 \`rp_cg_studio({ action: "attach", ... })\` 挂载到阅读器；敲定的人设与画风共识可用 \`rp_cg_studio({ action: "save_visual_notes", ... })\` 保存为本局视觉备忘。`,
  ];
  if (params.visualNotes?.trim()) {
    lines.push('', '当前已保存的本局视觉备忘：', params.visualNotes.trim());
  }
  return lines.join('\n');
}

function mapAspectRatioToOpenAiSize(aspectRatio: string): string {
  switch (normalizeAspectRatio(aspectRatio)) {
    case '1:1':
      return '1024x1024';
    case '3:4':
    case '2:3':
    case '9:16':
      return '1024x1536';
    case '16:9':
    case '4:3':
    case '3:2':
    default:
      return '1536x1024';
  }
}

export async function generateWithExternalCgProvider(
  store: TavernStore,
  params: {
    provider: 'openai-compat' | 'gemini-api';
    prompt: string;
    aspectRatio?: string;
    referenceImages?: Array<{ label: string; path: string }>;
    fetchImpl?: typeof fetch;
  },
): Promise<{ buffer: Buffer; mimeType: string; revisedPrompt?: string }> {
  const fetchFn = params.fetchImpl || globalThis.fetch;
  const config = store.getConfig();
  const secrets = store.getCgSecrets();
  const aspect = normalizeAspectRatio(params.aspectRatio);
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error('生图提示词不能为空');

  if (params.provider === 'openai-compat') {
    const apiKey = expandEnvSecret(secrets.openaiApiKey);
    const baseUrl = (config.cgOpenAiBaseUrl || DEFAULT_OPENAI_IMAGE_BASE_URL)
      .trim()
      .replace(/\/+$/, '');
    const model = (config.cgOpenAiModel || DEFAULT_OPENAI_IMAGE_MODEL).trim();
    if (!apiKey) {
      throw new Error('未配置 OpenAI 兼容绘图 API Key，请先在「设置 → 🎨 CG 美术室」中填写');
    }

    const size = mapAspectRatioToOpenAiSize(aspect);
    const refPaths = (params.referenceImages || []).filter((r) => fs.existsSync(r.path));

    let res: Response | null = null;
    if (refPaths.length > 0) {
      // Try /images/edits multipart when user explicitly opted in to a reference image
      try {
        const form = new FormData();
        form.append('model', model);
        form.append('prompt', prompt);
        form.append('size', size);
        const firstBuf = fs.readFileSync(refPaths[0].path);
        const fmt = detectImageFormat(firstBuf);
        const blob = new Blob([new Uint8Array(firstBuf)], {
          type: fmt?.mimeType || 'image/png',
        });
        form.append('image', blob, path.basename(refPaths[0].path));
        const editRes = await fetchFn(`${baseUrl}/images/edits`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
        });
        if (editRes.ok) {
          res = editRes;
        }
      } catch {
        // Gracefully fall back to /images/generations for providers that only expose generations
      }
    }

    if (!res) {
      res = await fetchFn(`${baseUrl}/images/generations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          prompt,
          n: 1,
          size,
          response_format: 'b64_json',
        }),
      });
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`OpenAI 兼容绘图接口失败 (${res.status}): ${errText.slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
    };
    const item = json.data?.[0];
    if (!item) throw new Error('绘图接口未返回图片数据');
    let buffer: Buffer;
    if (item.b64_json) {
      buffer = Buffer.from(item.b64_json, 'base64');
    } else if (item.url) {
      const imgRes = await fetchFn(item.url);
      if (!imgRes.ok) throw new Error(`下载生成图片失败 (${imgRes.status})`);
      buffer = Buffer.from(await imgRes.arrayBuffer());
    } else {
      throw new Error('绘图接口返回中缺少 b64_json 或 url');
    }
    const fmt = detectImageFormat(buffer);
    if (!fmt) throw new Error('外部接口返回的数据不是有效图片');
    return {
      buffer,
      mimeType: fmt.mimeType,
      revisedPrompt: item.revised_prompt,
    };
  }

  // gemini-api (Nano Banana / Gemini Image Generation via official or custom proxy baseUrl)
  const apiKey = expandEnvSecret(secrets.geminiApiKey);
  const baseUrl = (config.cgGeminiBaseUrl || DEFAULT_GEMINI_IMAGE_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  const model = (config.cgGeminiModel || DEFAULT_GEMINI_IMAGE_MODEL).trim();
  if (!apiKey) {
    throw new Error('未配置 Gemini 绘图 API Key，请先在「设置 → 🎨 CG 美术室」中填写');
  }

  const parts: Array<Record<string, unknown>> = [];
  for (const ref of params.referenceImages || []) {
    if (!fs.existsSync(ref.path)) continue;
    const refBuf = fs.readFileSync(ref.path);
    const fmt = detectImageFormat(refBuf);
    if (!fmt) continue;
    parts.push({
      inlineData: {
        mimeType: fmt.mimeType,
        data: refBuf.toString('base64'),
      },
    });
  }
  parts.push({ text: prompt });

  const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE', 'TEXT'],
        imageConfig: { aspectRatio: aspect },
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini 绘图接口失败 (${res.status}): ${errText.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
          inlineData?: { mimeType?: string; data?: string };
          inline_data?: { mime_type?: string; data?: string };
        }>;
      };
      finishReason?: string;
    }>;
  };
  const outParts = json.candidates?.[0]?.content?.parts || [];
  for (const p of outParts) {
    const inline = p.inlineData || p.inline_data;
    if (inline?.data) {
      const buffer = Buffer.from(inline.data, 'base64');
      const fmt = detectImageFormat(buffer);
      if (fmt) {
        return { buffer, mimeType: fmt.mimeType };
      }
    }
  }
  const finishReason = json.candidates?.[0]?.finishReason || 'NO_IMAGE';
  const textHint = outParts
    .map((p) => p.text || '')
    .join(' ')
    .trim()
    .slice(0, 160);
  throw new Error(
    `Gemini 未返回图片（${finishReason}${textHint ? `: ${textHint}` : ''}）`,
  );
}
