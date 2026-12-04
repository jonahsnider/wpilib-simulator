import { defineConfig } from 'vite-plus';

export default defineConfig({
	test: {
		// Each WPILib version's test suite starts a real simulator, which allows one client at a time.
		fileParallelism: false,
		testTimeout: 15_000,
		hookTimeout: 180_000,
	},
	pack: {
		entry: ['src/index.ts', 'src/cli.ts'],
		format: ['esm'],
		// The README promises Node.js 22+, which can't parse `await using`, so the build lowers it.
		target: 'node22',
		dts: { generator: 'tsgo' },
		// Effect's JSDoc is about half of the CLI bundle. Types and their docs ship in the .d.mts files.
		outputOptions: { comments: { jsdoc: false } },
		// The CLI bundles Effect, so the library depends only on Emittery.
		deps: { onlyBundle: ['effect', '@effect/platform-node', '@effect/platform-node-shared'] },
		exports: {
			bin: { 'wpilib-simulator': './src/cli.ts' },
			exclude: ['cli'],
		},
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
