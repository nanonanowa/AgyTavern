import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const AGY_TAVERN_ROUTED_TOOLS = new Set([
  'rp_open_reader',
  'rp_commit_turn',
  'rp_recall_floors',
  'rp_search_lore',
  'rp_ext_call',
  'rp_list_sessions',
  'rp_inspect_campaign_index',
  'rp_read_reference',
  'rp_validate_data',
  'rp_cg_studio',
]);

export interface ToolRoutingTicket {
  toolCallId?: string;
  toolName: string;
  argsHash: string;
  conversationId: string;
  transcriptPath?: string;
  campaignId: string;
  branchId: string;
  arcNumber?: number;
  eligibleForBind?: boolean;
  captureFromStepIndex?: number;
  createdAtMs: number;
}

/**
 * Normalize raw hook/MCP tool names such as:
 * - `rp_commit_turn`
 * - `mcp_agy-tavern_agy-tavern_rp_commit_turn`
 * - `agy-tavern_agy-tavern_rp_commit_turn`
 * into the bare AgyTavern MCP tool name, or `null` if not an AgyTavern tool.
 */
export function normalizeAgyTavernToolName(rawName: unknown): string | null {
  if (typeof rawName !== 'string') return null;
  const s = rawName.trim();
  if (!s) return null;
  if (AGY_TAVERN_ROUTED_TOOLS.has(s)) return s;
  const match = /(?:^|[_:/-])(rp_[a-z0-9_]+)$/i.exec(s);
  if (match && AGY_TAVERN_ROUTED_TOOLS.has(match[1])) {
    return match[1];
  }
  return null;
}

function parseMaybeJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return {};
}

/**
 * Extract `{ toolName, toolArgs }` for AgyTavern MCP tools from Antigravity's
 * `PreToolUse` payload regardless of whether the host sends direct namespaced
 * tool names (`mcp_agy-tavern_agy-tavern_rp_commit_turn`) or wrapped `mcp_tool`
 * / `call_mcp_tool` calls (`{ ServerName, ToolName, Arguments }`).
 */
export function extractAgyTavernToolCall(toolCall?: {
  id?: string;
  name?: string;
  args?: unknown;
}): { toolName: string; toolArgs: Record<string, unknown> } | null {
  if (!toolCall || typeof toolCall.name !== 'string') return null;
  const rawName = toolCall.name.trim();
  const topArgs = parseMaybeJsonObject(toolCall.args);

  // Case 1: Direct namespaced or bare tool name
  const direct = normalizeAgyTavernToolName(rawName);
  if (direct) {
    return { toolName: direct, toolArgs: topArgs };
  }

  // Case 2: Wrapped `mcp_tool` / `call_mcp_tool` envelope
  if (/^(mcp_tool|call_mcp_tool)$/i.test(rawName)) {
    const serverName = String(topArgs.ServerName ?? topArgs.serverName ?? topArgs.server ?? '');
    const innerToolRaw = topArgs.ToolName ?? topArgs.toolName ?? topArgs.name;
    const innerTool = normalizeAgyTavernToolName(innerToolRaw);
    if (!innerTool) return null;
    if (serverName && !/agy-tavern/i.test(serverName)) return null;
    const innerArgs = parseMaybeJsonObject(
      topArgs.Arguments ?? topArgs.arguments ?? topArgs.args ?? {},
    );
    return { toolName: innerTool, toolArgs: innerArgs };
  }

  return null;
}

const ROUTING_META_KEYS = new Set(['conversationId', 'campaignId', 'branchId']);

function canonicalizeValue(val: unknown, isRoot = false): unknown {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => canonicalizeValue(item, false));
  const out: Record<string, unknown> = {};
  const keys = Object.keys(val as Record<string, unknown>).sort();
  for (const k of keys) {
    if (isRoot && ROUTING_META_KEYS.has(k)) continue;
    const v = (val as Record<string, unknown>)[k];
    if (v === undefined) continue;
    out[k] = canonicalizeValue(v, false);
  }
  return out;
}

/**
 * Deterministic 16-hex SHA-256 fingerprint of a tool call's arguments (excluding
 * optional top-level routing keys so hook vs server hashes always match).
 */
export function hashCanonicalToolArgs(args: Record<string, unknown>): string {
  const canonical = JSON.stringify(canonicalizeValue(args || {}, true));
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function ticketsDir(dataDir: string): string {
  return path.join(dataDir, 'runtime', 'tool-tickets');
}

export function writeToolRoutingTicket(dataDir: string, ticket: ToolRoutingTicket): string {
  const dir = ticketsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const safeTool = ticket.toolName.replace(/[^a-z0-9_]/gi, '_');
  const safeHash = ticket.argsHash.replace(/[^a-f0-9]/gi, '').slice(0, 16) || '0';
  const rand = crypto.randomBytes(3).toString('hex');
  const filename = `${safeTool}__${safeHash}__${String(ticket.createdAtMs).padStart(15, '0')}_${rand}.json`;
  const target = path.join(dir, filename);
  const tmp = `${target}.tmp.${process.pid}.${rand}`;
  fs.writeFileSync(tmp, JSON.stringify(ticket), 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

/**
 * Atomically claim the oldest fresh `PreToolUse` routing ticket matching `(toolName, args)`
 * and prune expired tickets. Safe under heavy concurrent multi-conversation tool calls.
 */
export function claimToolRoutingTicket(
  dataDir: string,
  toolName: string,
  args: Record<string, unknown>,
  maxAgeMs = 90_000,
): ToolRoutingTicket | null {
  const dir = ticketsDir(dataDir);
  if (!fs.existsSync(dir)) return null;

  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.includes('.tmp.'));
  } catch {
    return null;
  }
  if (entries.length === 0) return null;

  const nowMs = Date.now();
  const safeTool = toolName.replace(/[^a-z0-9_]/gi, '_');
  const argsHash = hashCanonicalToolArgs(args);
  const exactPrefix = `${safeTool}__${argsHash}__`;
  const toolPrefix = `${safeTool}__`;

  // Sort chronologically (timestamp is zero-padded right after second `__`)
  entries.sort();

  const exactCandidates: Array<{ fp: string; ticket: ToolRoutingTicket }> = [];
  const toolCandidates: Array<{ fp: string; ticket: ToolRoutingTicket }> = [];

  for (const name of entries) {
    const fp = path.join(dir, name);
    let ticket: ToolRoutingTicket | null = null;
    try {
      const raw = fs.readFileSync(fp, 'utf8');
      ticket = JSON.parse(raw) as ToolRoutingTicket;
    } catch {
      continue;
    }
    if (!ticket || typeof ticket.createdAtMs !== 'number') {
      try {
        fs.unlinkSync(fp);
      } catch {
        // ignore
      }
      continue;
    }
    const ageMs = nowMs - ticket.createdAtMs;
    if (ageMs > Math.max(maxAgeMs, 120_000)) {
      try {
        fs.unlinkSync(fp);
      } catch {
        // ignore
      }
      continue;
    }
    if (ageMs > maxAgeMs || ageMs < -30_000) continue;

    if (name.startsWith(exactPrefix)) {
      exactCandidates.push({ fp, ticket });
    } else if (name.startsWith(toolPrefix) && ageMs <= 3_000) {
      toolCandidates.push({ fp, ticket });
    }
  }

  // Prefer exact `(toolName, argsHash)` FIFO match
  exactCandidates.sort((a, b) => a.ticket.createdAtMs - b.ticket.createdAtMs);
  for (const cand of exactCandidates) {
    try {
      fs.unlinkSync(cand.fp);
      return cand.ticket;
    } catch {
      // already claimed by another concurrent call
    }
  }

  // Unambiguous single-ticket fallback if host coerced default args slightly (< 3s old),
  // strictly refusing any ticket contradicted by explicit routing args from another conversation.
  if (toolCandidates.length === 1) {
    const cand = toolCandidates[0];
    const reqConvId = typeof args?.conversationId === 'string' ? args.conversationId.trim() : '';
    const reqCampId = typeof args?.campaignId === 'string' ? args.campaignId.trim() : '';
    const reqBranchId = typeof args?.branchId === 'string' ? args.branchId.trim() : '';
    const conflictsConv = Boolean(
      reqConvId && cand.ticket.conversationId && reqConvId !== cand.ticket.conversationId,
    );
    const conflictsCamp = Boolean(
      reqCampId && cand.ticket.campaignId && reqCampId !== cand.ticket.campaignId,
    );
    const conflictsBranch = Boolean(
      reqBranchId && cand.ticket.branchId && reqBranchId !== cand.ticket.branchId,
    );
    if (!conflictsConv && !conflictsCamp && !conflictsBranch) {
      try {
        fs.unlinkSync(cand.fp);
        return cand.ticket;
      } catch {
        // already claimed
      }
    }
  }

  return null;
}
