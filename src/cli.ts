#!/usr/bin/env node

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option, Runtime, Schema, SchemaAST } from 'effect';
import { McpProtocol, McpServer, Tool, Toolkit } from 'effect/ai';
import { Argument, CliConfig, Command, Flag, GlobalFlag } from 'effect/cli';
import { Diagnostic, formatDiagnostic } from 'nostics';
import packageJson from '../package.json' with { type: 'json' };
import { DEFAULT_URL, operations, type Operation, type OperationContext } from './cli/operations.ts';
import { list, start, stop, supervise, target, type Session } from './cli/sessions.ts';
import { diagnostics } from './diagnostics.ts';

const urlFlag = Flag.String('url').pipe(
	Flag.optional,
	Flag.withDescription(`Connect directly to a simulator, for example ${DEFAULT_URL}`),
);

const root = Command.make('wpilib-simulator').pipe(
	Command.withSharedFlags({
		session: Flag.String('session').pipe(
			Flag.withAlias('s'),
			Flag.withDescription('Session name in this project. Defaults to WPILIB_SIMULATOR_SESSION, then "default".'),
			Flag.optional,
		),
	}),
);

function sessionEffect<A>(task: () => Promise<A>) {
	return Effect.tryPromise({
		try: task,
		catch: (error) => diagnostics.SIM_L0011({ message: error instanceof Error ? error.message : String(error) }),
	});
}

function sessionTask<A>(task: () => Promise<A>, json: boolean) {
	return sessionEffect(task).pipe(Effect.catch((error) => reportError(error, json)));
}

function endpoint(url: Option.Option<string>, json: boolean) {
	return Effect.gen(function* () {
		const { session } = yield* root;
		return yield* sessionTask(
			() => target(Option.getOrUndefined(session), Option.getOrUndefined(url), DEFAULT_URL),
			json,
		);
	});
}

// `Operation` erases its schemas' types, so restore that they need no services to decode or encode.
function struct(fields: Schema.Struct.Fields) {
	return Schema.Struct(fields as Record<string, Schema.Codec<unknown, unknown, never, never>>);
}

function runOperation(
	op: Operation,
	url: string,
	params: unknown,
	onMessage?: OperationContext['onMessage'],
): Effect.Effect<unknown, Diagnostic> {
	return Effect.tryPromise({
		try: (signal) => op.run(url, params as never, { signal, onMessage }),
		catch: (error) =>
			error instanceof Diagnostic
				? error
				: diagnostics.SIM_L0010({ message: error instanceof Error ? error.message : String(error), cause: error }),
	});
}

// Errors as the CLI's `--json` output and the MCP tools report them.
const ErrorJson = Schema.Struct({
	code: Schema.String,
	message: Schema.String,
	fix: Schema.optionalKey(Schema.String),
	data: Schema.optionalKey(Schema.Unknown),
	stack: Schema.optionalKey(Schema.String.annotate({ description: 'Stack trace of an unexpected error' })),
});

function toErrorJson(diagnostic: Diagnostic): typeof ErrorJson.Type {
	return {
		code: diagnostic.name,
		message: diagnostic.message,
		...(diagnostic.fix !== undefined && { fix: diagnostic.fix }),
		...(diagnostic.data !== undefined && { data: diagnostic.data }),
		...(diagnostic.name === 'SIM_L0010' && { stack: stackOf(diagnostic.cause) }),
	};
}

function stackOf(error: unknown): string {
	return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

// Prints the error itself, so Effect's runtime only sets the exit code.
function reportError(diagnostic: Diagnostic, json: boolean): Effect.Effect<never, Diagnostic> {
	return Effect.suspend(() => {
		if (json) {
			console.error(JSON.stringify({ error: toErrorJson(diagnostic) }));
		} else {
			console.error(formatDiagnostic(diagnostic));
			if (diagnostic.name === 'SIM_L0010') {
				console.error(stackOf(diagnostic.cause));
			}
		}
		Object.defineProperty(diagnostic, Runtime.errorReported, { value: false });
		return Effect.fail(diagnostic);
	});
}

// Builds a CLI command from an operation: positionals become arguments and other parameters become flags.
function toCommand(op: Operation) {
	const positionals = op.positionals ?? [];
	const names = [...positionals, ...Object.keys(op.parameters).filter((name) => !positionals.includes(name))];
	const config: Record<string, Flag.Flag<unknown> | Argument.Argument<unknown>> = {};
	for (const name of names) {
		config[name] = toCliParameter(name, op.parameters[name].ast, positionals.includes(name));
	}
	config['url'] = urlFlag;
	config['json'] = Flag.Boolean('json').pipe(
		Flag.withDefault(false),
		Flag.withDescription('Print JSON instead of text'),
	);

	return Command.make(op.name, config, ({ url, json, ...values }) =>
		Effect.gen(function* () {
			const address = yield* endpoint(url as Option.Option<string>, json as boolean);
			const input: Record<string, unknown> = {};
			for (const [name, value] of Object.entries(values)) {
				const unwrapped = Option.isOption(value) ? Option.getOrUndefined(value) : value;
				if (unwrapped !== undefined) {
					input[name] = fromCliValue(op.parameters[name].ast, unwrapped);
				}
			}
			const print = (value: unknown, format: (value: never) => string) =>
				console.log(json ? JSON.stringify(value) : format(value as never));
			const result = yield* Effect.suspend(() => validate(op, input)).pipe(
				Effect.flatMap((params) =>
					runOperation(op, address, params, op.formatMessage && ((message) => print(message, op.formatMessage!))),
				),
				Effect.catch((diagnostic) => reportError(diagnostic, json as boolean)),
			);
			if (!op.formatMessage) {
				print(result, op.format);
			}
		}),
	).pipe(Command.withDescription(op.description));
}

// Validates CLI input against the operation's parameters, naming invalid ones as the CLI shows them.
function validate(op: Operation, input: Record<string, unknown>): Effect.Effect<unknown, Diagnostic> {
	const result = Schema.toStandardSchemaV1(struct(op.parameters))['~standard'].validate(input);
	if (result instanceof Promise) {
		return Effect.die(new Error('Parameter schemas must be synchronous'));
	}
	const issue = result.issues?.[0];
	if (!issue) {
		return Effect.succeed((result as { value: unknown }).value);
	}
	const segment = issue.path?.[0];
	const name = String(typeof segment === 'object' ? segment.key : segment);
	return Effect.fail(
		diagnostics.SIM_L0009({
			parameter: cliName(op, name),
			problem: issue.message,
			description: SchemaAST.resolveDescription(op.parameters[name].ast) ?? '',
		}),
	);
}

function cliName(op: Operation, name: string): string {
	return op.positionals?.includes(name) ? `<${name}>` : `--${flagName(name)}`;
}

function flagName(name: string): string {
	return name.replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function toCliParameter(name: string, ast: SchemaAST.AST, positional: boolean) {
	const description = SchemaAST.resolveDescription(ast) ?? '';
	const choices =
		SchemaAST.isUnion(ast) && ast.types.every(SchemaAST.isLiteral)
			? ast.types.map((type) => String(type.literal))
			: undefined;
	if (positional) {
		const argument = choices ? Argument.Literals(name, choices) : Argument.String(name);
		return argument.pipe(Argument.withDescription(description), Argument.withMetavar(metavar(ast)));
	}
	const flag = SchemaAST.isBoolean(ast)
		? Flag.Boolean(flagName(name))
		: choices
			? Flag.Literals(flagName(name), choices)
			: Flag.String(flagName(name)).pipe(Flag.withMetavar(metavar(ast)));
	const described = (flag as Flag.Flag<unknown>).pipe(Flag.withDescription(description));
	return SchemaAST.isOptional(ast) ? Flag.optional(described) : described;
}

function metavar(ast: SchemaAST.AST): string {
	if (SchemaAST.isNumber(ast)) return 'number';
	if (SchemaAST.isArrays(ast)) return 'list';
	if (SchemaAST.isObjects(ast)) return 'json';
	if (SchemaAST.isUnknown(ast)) return 'value';
	return 'string';
}

// Converts a CLI string to the parameter's type. The parameter Schema validates the result.
function fromCliValue(ast: SchemaAST.AST, value: unknown): unknown {
	if (typeof value !== 'string') {
		return value;
	}
	if (SchemaAST.isNumber(ast)) {
		return value.trim() === '' ? Number.NaN : Number(value);
	}
	if (SchemaAST.isBoolean(ast)) {
		return { true: true, '1': true, false: false, '0': false }[value] ?? value;
	}
	if (SchemaAST.isArrays(ast)) {
		const element = ast.rest[0]!;
		return value === '' ? [] : value.split(',').map((item) => fromCliValue(element, item.trim()));
	}
	if (SchemaAST.isObjects(ast) || SchemaAST.isUnknown(ast)) {
		try {
			return JSON.parse(value);
		} catch {
			// Unknown values that aren't JSON are strings, ex. `--until teleoperated`.
			return SchemaAST.isUnknown(ast) ? value : Number.NaN;
		}
	}
	return value;
}

function mcpServer(name: string | undefined, url: string | undefined) {
	const tools = operations.map((op) => {
		const tool = Tool.make(op.name, {
			description: op.description,
			parameters: Object.keys(op.parameters).length ? struct(op.parameters) : Tool.EmptyParams,
			success: struct(op.success),
			failure: ErrorJson,
		});
		// The tools only change a local simulator's inputs.
		return tool
			.annotate(Tool.Readonly, op.readOnly ?? false)
			.annotate(Tool.Destructive, false)
			.annotate(Tool.OpenWorld, false);
	});
	const toolkit = Toolkit.make(...tools);
	const handlers = toolkit.toLayer(
		Object.fromEntries(
			operations.map((op) => [
				op.name,
				(params: unknown) =>
					sessionEffect(() => target(name, url, DEFAULT_URL)).pipe(
						Effect.flatMap((address) => runOperation(op, address, params)),
						Effect.mapError(toErrorJson),
					),
			]),
		) as never,
	);
	return McpServer.layerStdio({
		name: packageJson.name,
		version: packageJson.version,
		protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18],
		registrations: McpServer.toolkit(toolkit).pipe(Layer.provide(handlers)),
	});
}

const mcp = Command.make('mcp', { url: urlFlag }, ({ url }) =>
	Effect.gen(function* () {
		const { session } = yield* root;
		return yield* Layer.launch(mcpServer(Option.getOrUndefined(session), Option.getOrUndefined(url)));
	}),
).pipe(Command.withDescription('Start an MCP server on stdio with tools to inspect and drive the robot'));

const jsonFlag = Flag.Boolean('json').pipe(Flag.withDefault(false), Flag.withDescription('Print JSON instead of text'));
function describeSession(s: Session) {
	return `${s.name}  ${s.project}  NT ${s.ntPort}  HALSim ${s.halSimPort}`;
}
const lifecycle = (['start', 'stop'] as const).map((action) =>
	Command.make(action, { json: jsonFlag }, ({ json }) =>
		Effect.gen(function* () {
			const { session } = yield* root;
			const name = Option.getOrUndefined(session) ?? process.env.WPILIB_SIMULATOR_SESSION ?? 'default';
			if (action === 'start') {
				const result = yield* sessionTask(() => start(name), json);
				console.log(json ? JSON.stringify(result) : describeSession(result));
			} else {
				yield* sessionTask(() => stop(name), json);
				console.log(json ? JSON.stringify({ name }) : 'Stopped ' + name);
			}
		}),
	).pipe(
		Command.withDescription(
			action === 'start' ? 'Start a Java robot simulation in the background' : 'Stop a simulation started by this CLI',
		),
	),
);
const listCommand = Command.make(
	'list',
	{
		json: jsonFlag,
		all: Flag.Boolean('all').pipe(
			Flag.withDefault(false),
			Flag.withDescription('Include other projects and worktrees'),
		),
	},
	({ json, all }) =>
		Effect.gen(function* () {
			const sessions = yield* sessionTask(() => list(all), json);
			console.log(json ? JSON.stringify(sessions) : sessions.map(describeSession).join('\n') || 'No running sessions.');
		}),
).pipe(Command.withDescription('List simulator sessions in this project'));
const app = root.pipe(
	Command.withDescription("Drive a simulated WPILib robot over the simulator's WebSocket API"),
	Command.withSubcommands([...lifecycle, listCommand, ...operations.map(toCommand), mcp]),
);

// Exit quietly when the reader closes the pipe early, ex. `watch | head`.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
	if (error.code !== 'EPIPE') throw error;
	process.exit(0);
});

if (process.send && process.argv[2] === '__session') {
	void supervise(process.argv[3]!).catch((error) => {
		if (process.connected) process.send?.({ error: error instanceof Error ? error.message : String(error) });
	});
} else {
	Command.run(app, { version: packageJson.version }).pipe(
		Effect.provide(
			Layer.mergeAll(
				NodeServices.layer,
				CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version, GlobalFlag.Completions] }),
			),
		),
		NodeRuntime.runMain,
	);
}
