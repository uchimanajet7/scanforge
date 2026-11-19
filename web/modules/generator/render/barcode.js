/**
 * 汎用バーコード描画処理。
 */

import { toBwipFormat } from '../../data/formats/catalog.js';
import { LOGO_DEFAULT_COLOR } from '../context.js';
import { logger } from '../feedback.js';

// bwip-js の余白はポイント単位で、Data Matrix の1セルは等倍で2ポイント。
const DATA_MATRIX_POINTS_PER_MODULE = 2;

export function ensureBwipReady() {
  if (window?.bwipjs) {
    return true;
  }
  logger.warn('generator:bwip-not-ready');
  return false;
}

export async function renderGenericBarcode({
  text,
  formatKey,
  output,
  includeText,
  transparent,
  quietModules,
  targetSizePx,
}) {
  const bwipFormat = toBwipFormat(formatKey);
  const isDataMatrix = bwipFormat === 'datamatrix';
  const paddingPoints = isDataMatrix ? quietModules * DATA_MATRIX_POINTS_PER_MODULE : quietModules;
  const baseOptions = {
    bcid: bwipFormat,
    text,
    includetext: includeText,
    textxalign: 'center',
    paddingwidth: paddingPoints,
    paddingheight: paddingPoints,
  };

  if (!transparent) {
    baseOptions.backgroundcolor = 'ffffff';
  }

  const baseCanvas = document.createElement('canvas');
  // bwip-js は設定に軸ごとの倍率を書き込むため、描画ごとに独立した設定を渡す。
  await window.bwipjs.toCanvas(baseCanvas, { ...baseOptions, scale: 1 });

  const baseWidth = Math.max(1, baseCanvas.width);
  const nearestScale = Math.max(1, Math.round(targetSizePx / baseWidth));
  const scale = isDataMatrix ? nearestScale : Math.min(10, nearestScale);

  const previewCanvas = document.createElement('canvas');
  await window.bwipjs.toCanvas(previewCanvas, { ...baseOptions, scale });

  const meta = {
    mode: '通常モード',
    logoColor: LOGO_DEFAULT_COLOR,
    logoStructuralColor: LOGO_DEFAULT_COLOR,
    logoColors: {
      data: LOGO_DEFAULT_COLOR,
      structural: LOGO_DEFAULT_COLOR,
    },
    format: formatKey,
    scale,
    quietModules,
  };

  const result = {
    format: formatKey,
    output,
    logoPriority: false,
    logoColor: LOGO_DEFAULT_COLOR,
    logoStructuralColor: LOGO_DEFAULT_COLOR,
    width: previewCanvas.width,
    height: previewCanvas.height,
    meta,
    svgText: null,
    pngBlob: null,
  };

  if (output === 'svg') {
    result.svgText = window.bwipjs.toSVG({ ...baseOptions, scale });
  } else {
    result.pngBlob = await new Promise(resolve => {
      previewCanvas.toBlob(blob => resolve(blob), 'image/png');
    });
  }

  return { canvas: previewCanvas, result };
}
