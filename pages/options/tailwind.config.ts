import baseConfig from '@extension/tailwindcss-config';
import { withUI } from '@extension/ui';

const STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const;

/** The theme's primary colour (tokens.css, --wg-p-*), so every accent class follows the chosen theme. */
const primary = Object.fromEntries(STEPS.map(s => [s, `rgb(var(--wg-p-${s}) / <alpha-value>)`]));

/** Warm neutrals: the components' slate/gray classes keep their light/dark choices but lose the blue cast. */
const neutral = {
  50: '#faf8f4', 100: '#f3f0ea', 200: '#e9e5dd', 300: '#d6d1c8', 400: '#a39d94', 500: '#8c867e',
  600: '#615c56', 700: '#3e3b38', 800: '#29282c', 900: '#1d1c1f', 950: '#111012',
};
const green = {
  50: '#f0f8f2', 100: '#dcefe2', 200: '#bfe2cb', 300: '#a3d6b5', 400: '#8bc9a0', 500: '#5fae7c',
  600: '#2f8a55', 700: '#276f46', 800: '#1f5838', 900: '#18452c', 950: '#0d2618',
};
const red = {
  50: '#fdf3f1', 100: '#fae3df', 200: '#f5c8c0', 300: '#efaa9f', 400: '#ee8e7f', 500: '#e27d6e',
  600: '#c4473a', 700: '#a03a2f', 800: '#7f2f26', 900: '#64261f', 950: '#3a1511',
};

export default withUI({
  ...baseConfig,
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Geist', 'Inter', 'system-ui', 'sans-serif'],
        outfit: ['Geist', 'Inter', 'system-ui', 'sans-serif'],
      },
      colors: {
        slate: neutral, gray: neutral, zinc: neutral, neutral, stone: neutral,
        indigo: primary, violet: primary, purple: primary, blue: primary, cyan: primary, sky: primary, fuchsia: primary,
        amber: primary, yellow: primary, orange: primary,
        emerald: green, green, teal: green,
        rose: red, red, pink: red,
      },
    },
  },
});
