import { defineConfig } from 'vite-plus';

export default defineConfig({
	test: {
		// Each WPILib version's test suite starts a real simulator, which allows one client at a time.
		fileParallelism: false,
		testTimeout: 15_000,
		hookTimeout: 180_000,
	},
	pack: {
		entry: ['src/index.ts'],
		format: ['esm'],
		dts: { generator: 'tsgo' },
		exports: true,
	},
	staged: {
		'*': 'vp check --fix',
	},
	lint: {
		options: {
			typeAware: true,
			typeCheck: true,
		},
		categories: {
			correctness: 'error',
			perf: 'error',
		},
	},
	fmt: {
		singleQuote: true,
		useTabs: true,
		printWidth: 120,
		ignorePatterns: ['**/CHANGELOG.md', '**/etc/*.api.md', 'spec/**'],
	},
});
