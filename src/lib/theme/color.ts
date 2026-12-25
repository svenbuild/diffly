export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function scaleByContrast(contrastScale: number, low: number, high: number): number {
  return low + (high - low) * clamp(contrastScale, 0, 1)
}

export function mixHex(left: string, right: string, amount: number): string {
  const clamped = clamp(amount, 0, 1)
  const leftRgb = parseHexColor(left)
  const rightRgb = parseHexColor(right)

  return rgbToHex({
    r: Math.round(leftRgb.r + (rightRgb.r - leftRgb.r) * clamped),
    g: Math.round(leftRgb.g + (rightRgb.g - leftRgb.g) * clamped),
    b: Math.round(leftRgb.b + (rightRgb.b - leftRgb.b) * clamped),
  })
}

export function parseHexColor(value: string): { r: number; g: number; b: number } {
  const normalized = value.trim().replace(/^#/, '')
  if (normalized.length !== 6) {
    throw new Error(`Expected a 6-digit hex color, received "${value}"`)
  }

  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16),
  }
}

export function rgbToHex(value: { r: number; g: number; b: number }): string {
  return `#${toHex(value.r)}${toHex(value.g)}${toHex(value.b)}`
}

function toHex(value: number): string {
  return value.toString(16).padStart(2, '0')
}
