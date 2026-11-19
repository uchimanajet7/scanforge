/**
 * PNG と SVG で共有する QR 可読テキストの配置と描画。
 */

import { LOGO_DEFAULT_COLOR } from '../context.js';

const FONT_FAMILY = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

export function createQrTextLayout(text, size) {
  const fontSize = Math.max(12, Math.round(size / 24));
  const font = `${fontSize}px ${FONT_FAMILY}`;
  const padding = Math.ceil(fontSize / 2);
  const lineHeight = Math.ceil(fontSize * 1.4);
  const maxWidth = size - padding * 2;
  const context = document.createElement('canvas').getContext('2d');
  if (!context) {
    throw new Error('canvas-context-unavailable');
  }
  context.font = font;

  // XML に含められない文字は表示用に置換する。QR に格納する text は変更しない。
  const displayText = text
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, '\uFFFD');
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const lines = [];
  for (const paragraph of displayText.split('\n')) {
    let line = '';
    for (const { segment } of segmenter.segment(paragraph)) {
      const candidate = line + segment;
      if (line && context.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = segment;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }

  return {
    font,
    fontFamily: FONT_FAMILY,
    fontSize,
    height: size + padding * 2 + lines.length * lineHeight,
    lines: lines.map((line, index) => ({
      text: line,
      x: size / 2,
      y: size + padding + fontSize + index * lineHeight,
    })),
  };
}

export function drawQrText(canvas, layout) {
  if (!layout) {
    return;
  }
  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('canvas-context-unavailable');
  }
  context.save();
  context.font = layout.font;
  context.fillStyle = LOGO_DEFAULT_COLOR;
  context.textAlign = 'center';
  context.textBaseline = 'alphabetic';
  context.direction = 'ltr';
  for (const line of layout.lines) {
    context.fillText(line.text, line.x, line.y);
  }
  context.restore();
}

export function buildQrTextSvg(layout) {
  if (!layout) {
    return '';
  }
  const group = document.createElementNS(SVG_NAMESPACE, 'g');
  group.setAttribute('font-family', layout.fontFamily);
  group.setAttribute('font-size', String(layout.fontSize));
  group.setAttribute('fill', LOGO_DEFAULT_COLOR);
  group.setAttribute('text-anchor', 'middle');
  group.setAttribute('direction', 'ltr');
  group.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
  for (const line of layout.lines) {
    const element = document.createElementNS(SVG_NAMESPACE, 'text');
    element.setAttribute('x', String(line.x));
    element.setAttribute('y', String(line.y));
    element.textContent = line.text;
    group.appendChild(element);
  }
  return new XMLSerializer().serializeToString(group);
}
