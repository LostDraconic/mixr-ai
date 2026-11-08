/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: { 950: '#07080b', 900: '#0b0d12', 850: '#0f1218', 800: '#131720', 700: '#1a1f2b', 600: '#242a38', 500: '#323a4c', 400: '#55607a', 300: '#8590a8', 200: '#b8c0d3', 100: '#e6eaf3' },
        deckA: '#2fb4ff', deckB: '#a66bff', hot: '#ff3d63', amber: '#ffb648', mint: '#3dffb0',
      },
      fontFamily: { sans: ['Inter', 'Segoe UI', 'system-ui', 'sans-serif'], mono: ['"JetBrains Mono"', 'Consolas', 'monospace'] },
      boxShadow: {
        glowA: '0 0 18px rgba(47,180,255,.35)', glowB: '0 0 18px rgba(166,107,255,.35)', glowHot: '0 0 18px rgba(255,61,99,.45)',
        panel: 'inset 0 1px 0 rgba(255,255,255,.04), 0 10px 30px rgba(0,0,0,.35)',
      },
    },
  },
  plugins: [],
};
