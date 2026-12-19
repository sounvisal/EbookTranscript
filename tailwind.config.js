/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: [
    './pages/**/*.{js,ts,jsx,tsx,mdx}',
    './components/**/*.{js,ts,jsx,tsx,mdx}',
    './app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      fontFamily: {
        body: ['var(--font-inter)', 'var(--font-khmer)', 'sans-serif'],
        khmer: ['var(--font-khmer)', 'var(--font-inter)', 'sans-serif'],
      },
    },
  },
  plugins: [],
}
