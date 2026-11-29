const colorProperties = {
  canvas: '--canvas',
  surface: '--surface',
  line: '--line',
  lineStrong: '--line-strong',
  text: '--text',
  muted: '--text-muted',
  action: '--action-ink',
  proof: '--proof',
  warning: '--warning',
  danger: '--danger',
} as const;

type TokenStyles = Pick<CSSStyleDeclaration, 'fontFamily' | 'getPropertyValue'>;

export interface ShelfDesignTokens {
  readonly colors: Readonly<Record<keyof typeof colorProperties, string>>;
  readonly lightColors: Readonly<
    Record<'canvas' | 'surface' | 'text' | 'action' | 'lineStrong', string>
  >;
  readonly typography: {
    readonly fontFamily: string;
    readonly primaryFont: string;
    readonly bodySize: number;
    readonly metaSize: number;
    readonly titleSize: number;
    readonly titleLineHeight: number;
  };
}

function lengthInPixels(styles: TokenStyles, property: string): number {
  const value = Number(styles.getPropertyValue(property).trim().replace(/px$/u, ''));
  return Number.isFinite(value) ? value : 0;
}

export function readShelfDesignTokens(
  styles: TokenStyles = getComputedStyle(document.documentElement),
): ShelfDesignTokens {
  const colors = Object.fromEntries(
    Object.entries(colorProperties).map(([name, property]) => [
      name,
      styles.getPropertyValue(property).trim(),
    ]),
  ) as ShelfDesignTokens['colors'];

  return {
    colors,
    lightColors: {
      canvas: styles.getPropertyValue('--canvas-light').trim(),
      surface: styles.getPropertyValue('--surface-light').trim(),
      text: styles.getPropertyValue('--text-light').trim(),
      action: styles.getPropertyValue('--action-ink-light').trim(),
      lineStrong: styles.getPropertyValue('--line-strong-light').trim(),
    },
    typography: {
      fontFamily: styles.fontFamily,
      primaryFont:
        styles.fontFamily
          .split(',', 1)[0]
          ?.trim()
          .replace(/^['"]|['"]$/gu, '') ?? '',
      bodySize: lengthInPixels(styles, '--font-body'),
      metaSize: lengthInPixels(styles, '--font-meta'),
      titleSize: lengthInPixels(styles, '--font-title'),
      titleLineHeight: lengthInPixels(styles, '--font-title-line'),
    },
  };
}

export function vegaLiteConfig({ colors, typography }: ShelfDesignTokens) {
  return {
    background: colors.canvas,
    font: typography.primaryFont,
    mark: { color: colors.action },
    range: { category: [colors.action, colors.proof, colors.warning, colors.danger] },
    view: { stroke: colors.line },
    axis: {
      domainColor: colors.lineStrong,
      gridColor: colors.line,
      tickColor: colors.lineStrong,
      labelColor: colors.muted,
      labelFont: typography.primaryFont,
      labelFontSize: typography.metaSize,
      titleColor: colors.text,
      titleFont: typography.primaryFont,
      titleFontSize: typography.bodySize,
    },
    axisX: { labelAngle: 0, labelOverlap: 'greedy' as const },
    legend: {
      labelColor: colors.muted,
      labelFont: typography.primaryFont,
      labelFontSize: typography.metaSize,
      titleColor: colors.text,
      titleFont: typography.primaryFont,
      titleFontSize: typography.bodySize,
    },
    title: {
      color: colors.text,
      font: typography.primaryFont,
      fontSize: typography.titleSize,
      subtitleColor: colors.muted,
      subtitleFont: typography.primaryFont,
      subtitleFontSize: typography.metaSize,
    },
  };
}

function tldrawPalette(colors: ShelfDesignTokens['lightColors']) {
  return {
    background: colors.canvas,
    negativeSpace: colors.canvas,
    solid: colors.surface,
    text: colors.text,
    cursor: colors.action,
    noteBorder: colors.lineStrong,
    selectionStroke: colors.action,
  };
}

export function tldrawTheme({ colors, lightColors, typography }: ShelfDesignTokens) {
  return {
    cssVariables: { '--tl-color-background': colors.canvas },
    fontFamily: typography.fontFamily,
    fontSize: typography.bodySize,
    light: tldrawPalette(lightColors),
    dark: tldrawPalette(colors),
  };
}

export function editorTypography({ typography }: ShelfDesignTokens) {
  return {
    fontFamily: typography.fontFamily,
    body: { fontSize: typography.bodySize },
    title: { fontSize: typography.titleSize, lineHeight: typography.titleLineHeight },
  };
}
