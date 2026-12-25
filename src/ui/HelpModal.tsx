import React, { useEffect } from 'react';

interface SlashItem {
  cmd: string;
  copyValue: string;
  desc: React.ReactNode;
}

const DIRECTOR_COMMANDS: SlashItem[] = [
  {
    cmd: '/rp',
    copyValue: '/rp',
    desc: '打开并对齐右侧面板；空白新对话发完即可在右侧选卡开局或先筹备。',
  },
  {
    cmd: '/ooc <内容>',
    copyValue: '/ooc ',
    desc: (
      <>
        单轮场外讨论（照常查世界书，不进右侧阅读器）；持续讨论可发 <code>/ooc on</code>，切回正文发{' '}
        <code>/ooc off</code>。
      </>
    ),
  },
  {
    cmd: '/compact',
    copyValue: '/compact',
    desc: (
      <>
        <strong>需输入 <code>/</code> 后从弹出菜单点选</strong>（纯手打回车不会触发宿主压缩）。压缩前自动保留标星批注与有效约定，下一轮自动补回卡与常驻设定。
      </>
    ),
  },
  {
    cmd: '/continue',
    copyValue: '/continue',
    desc: '额度耗尽、网络断流或漏出状态栏时，切模型或恢复后接着写完同一楼。',
  },
  {
    cmd: '/r <骰式> [行动]',
    copyValue: '/r 1d100',
    desc: (
      <>
        需先在「设置 → 扩展与变量」勾选骰子。例：<code>/r 1d100&lt;=65 撬锁</code>、
        <code>/r anko 选项A | 选项B</code>。
      </>
    ),
  },
  {
    cmd: '/sessions',
    copyValue: '/sessions',
    desc: '列出本局所有分支对应的历史对话跳转链接。',
  },
];

const EDITOR_COMMANDS: SlashItem[] = [
  {
    cmd: '/port-preset',
    copyValue: '/port-preset ',
    desc: '移植带脚本、变量或复杂正则的酒馆预设并测试落盘。',
  },
  {
    cmd: '/port-card',
    copyValue: '/port-card ',
    desc: '深度导入带前端状态栏、变量机制或内嵌脚本的复杂角色卡。',
  },
  {
    cmd: '/extract-taste',
    copyValue: '/extract-taste ',
    desc: '参考你打过 ★ 标星的楼层与历史讨论，提炼个人偏好写入口味锚点。',
  },
  {
    cmd: '/export-novel',
    copyValue: '/export-novel ',
    desc: '把玩完的剧目润色衔接、重新分章整理成书（纯导出可直接在「设置 → 导入与导出」一键完成）。',
  },
  {
    cmd: '/migrate-chat',
    copyValue: '/migrate-chat ',
    desc: '迁移较长的酒馆 .jsonl 老聊天记录并提炼前情摘要以便续玩。',
  },
  {
    cmd: '/rp-preset',
    copyValue: '/rp-preset',
    desc: '在改卡对话中查看、切换或停用当前参考的写作预设。',
  },
];

export const HelpModal: React.FC<{
  onClose: () => void;
  onCopy: (text: string, toastMsg: string) => void;
}> = ({ onClose, onCopy }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ width: 'min(580px, 100%)' }}
        role="dialog"
        aria-modal="true"
        aria-label="隐藏玩法与命令速查"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>✦ 隐藏玩法与命令速查</div>
            <div className="hint-text" style={{ marginTop: 2 }}>
              界面上能直接点到的按钮这里不重复，只列容易漏掉的命令与交互
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭 (Esc)">
            ×
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 12.5, lineHeight: 1.6 }}>
          <div>
            <div style={{ fontWeight: 600, marginBottom: 6, color: 'var(--accent)' }}>
              1. 游玩对话斜杠命令（Agent 选 <code>rp-director</code>，点命令可复制）
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {DIRECTOR_COMMANDS.map((item) => (
                <div
                  key={item.cmd}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    padding: '6px 8px',
                    borderRadius: 8,
                    background: 'var(--bg-soft)',
                  }}
                >
                  <button
                    type="button"
                    className="btn sm"
                    style={{ flexShrink: 0, fontFamily: 'monospace', fontSize: 11.5 }}
                    title="点击复制命令"
                    onClick={() => onCopy(item.copyValue, `已复制 ${item.copyValue.trim()}`)}
                  >
                    {item.cmd}
                  </button>
                  <span style={{ color: 'var(--text-main)' }}>{item.desc}</span>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div style={{ fontWeight: 600, marginBottom: 6, color: 'var(--accent)' }}>
              2. 阅读器里的隐藏操作与快捷键
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 5 }}>
              <li>
                <strong>划选文字画场景 CG</strong>：在阅读器里用鼠标划选任意一段正文，会自动浮出「🎨 画这一段」，丢给独立美术室副对话生图并挂回该楼，不打扰主线。
              </li>
              <li>
                <strong>重写 vs 删楼回退</strong>：刚生成的最新一楼可点底部的「↻ 重写本楼 / ✂️ 局部改写」（保留 <code>v1/v2</code> 旧稿对比）；想删掉或退回更早的楼层，直接在左侧聊天气泡点宿主原生的 <strong>Fork / Revert</strong>，右侧分支树与状态变量会自动同步回滚。
              </li>
              <li>
                <strong>标星留存偏好</strong>：写得对味的楼层点「☆ 标星」写半句批注，<code>/compact</code> 压缩时会重点保留，也能让改卡助手参考提炼。
              </li>
              <li>
                <strong>常用快捷键</strong>：<code>Ctrl+F</code> 搜索正文行 · <code>Alt+1~4</code> 选行动项 · <code>Alt+S</code> 跳下一处标星 · <code>Esc</code> 退出沉浸模式 · <code>Ctrl+Shift+Alt+0</code> 自定义 CSS 异常时紧急开启安全模式。
              </li>
            </ul>
          </div>

          <div>
            <div style={{ fontWeight: 600, marginBottom: 6, color: 'var(--accent)' }}>
              3. 改卡与移植工坊（新建空白对话，Agent 切为 <code>rp-studio-editor</code>）
            </div>
            <div className="hint-text" style={{ marginBottom: 6 }}>
              不知道怎么开口时直接发一句「你好」即可查看菜单。每张卡、世界书、预设在本地都是独立的 Git 仓库，它改完后可直接在编辑器里看 diff 或回滚：
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {EDITOR_COMMANDS.map((item) => (
                <div
                  key={item.cmd}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    padding: '5px 8px',
                    borderRadius: 8,
                    background: 'var(--bg-soft)',
                  }}
                >
                  <button
                    type="button"
                    className="btn sm"
                    style={{ flexShrink: 0, fontFamily: 'monospace', fontSize: 11.5 }}
                    title="点击复制命令"
                    onClick={() => onCopy(item.copyValue, `已复制 ${item.copyValue.trim()}`)}
                  >
                    {item.cmd}
                  </button>
                  <span style={{ color: 'var(--text-main)' }}>{item.desc}</span>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div style={{ fontWeight: 600, marginBottom: 4, color: 'var(--accent)' }}>
              4. 玩到一半修改了设定，什么时候生效？
            </div>
            <div style={{ color: 'var(--text-main)' }}>
              • <strong>下一轮立刻生效</strong>：导演注释（Author&apos;s Note）、角色卡尾注、新触发的世界书词条、自定义 CSS、伴生脚本。
              <br />• <strong>下次 <code>/compact</code> 或新开局生效</strong>：角色核心人设、常驻世界书、常驻预设模块（为保缓存命中不会每轮改写前缀；想在当前局马上生效，跑一次 <code>/compact</code> 或在 <code>/ooc</code> 里提一句即可）。
            </div>
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn sm primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </div>
  );
};
