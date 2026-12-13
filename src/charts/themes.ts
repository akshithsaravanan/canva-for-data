/*
 * The chart colour sets (Default, Warm, Cool) picked from the filter bar. Colours are handed to lines and bars in a
 * fixed order, never cycled or generated.
 */
import type { ThemeName } from '../shared/spec';

const HUE = {
  blue: '#2a78d6',
  orange: '#eb6834',
  aqua: '#1baf7a',
  yellow: '#eda100',
  magenta: '#e87ba4',
  green: '#008300',
  violet: '#6250d6',
  red: '#e34948',
};

const { blue, orange, aqua, yellow, magenta, green, violet, red } = HUE;

export const THEMES: Record<ThemeName, string[]> = {
  default: [blue, orange, aqua, yellow, magenta, green, violet, red],
  warm: [red, yellow, magenta, green, blue, orange, violet, aqua],
  cool: [aqua, blue, green, magenta, yellow, red, violet, orange],
};

export const THEME_LABELS: Record<ThemeName, string> = { default: 'Default', warm: 'Warm', cool: 'Cool' };
