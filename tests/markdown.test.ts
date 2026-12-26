import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RpMarkdown } from '../src/ui/markdown.js';

describe('RpMarkdown CommonMark §5.2 ordered-list handling', () => {
  it('does not allow non-1. numerals inside a paragraph to interrupt it into a reset <ol>', () => {
    const md = [
      '**【检方代表是？】**',
      '1–2. 首席检察官',
      '3–4. 毒舌贵族',
      '5–6. 铁面风纪副官',
      '7–8. 慵懒系王牌',
      '9. 热血精英',
      '10. 大成功 / 大失败',
    ].join('\n');

    const html = renderToStaticMarkup(React.createElement(RpMarkdown, { text: md }));
    expect(html).not.toContain('<ol');
    expect(html).toContain('1–2. 首席检察官');
    expect(html).toContain('9. 热血精英');
    expect(html).toContain('10. 大成功 / 大失败');

    const yearMd = ['那件事发生在', '1986. 人们后来很少再提起。'].join('\n');
    const yearHtml = renderToStaticMarkup(React.createElement(RpMarkdown, { text: yearMd }));
    expect(yearHtml).not.toContain('<ol');
    expect(yearHtml).toContain('1986. 人们后来很少再提起。');
  });

  it('allows a 1. ordered list to interrupt a paragraph normally', () => {
    const md = ['准备工作如下：', '1. 打开卷宗', '2. 核对证物'].join('\n');
    const html = renderToStaticMarkup(React.createElement(RpMarkdown, { text: md }));
    expect(html).toContain('<p class="rp-p">准备工作如下：</p>');
    expect(html).toContain('<ol class="rp-list"><li value="1">打开卷宗</li><li value="2">核对证物</li></ol>');
  });

  it('preserves original start & item values for standalone ordered lists starting above 1', () => {
    const md = ['前文段落。', '', '9. 披着白披风的热血精英', '10. 大成功 / 大失败'].join('\n');

    const html = renderToStaticMarkup(React.createElement(RpMarkdown, { text: md }));
    expect(html).toContain('<ol class="rp-list" start="9">');
    expect(html).toContain('<li value="9">披着白披风的热血精英</li>');
    expect(html).toContain('<li value="10">大成功 / 大失败</li>');
  });
});
