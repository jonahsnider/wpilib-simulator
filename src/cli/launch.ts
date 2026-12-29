import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

// Configure the selected project for this Gradle invocation only.
const init = `
allprojects { p ->
    if (p.path != System.getenv("WPILIB_SIM_PROJECT")) return
    afterEvaluate {
        def modern = p.plugins.hasPlugin("org.wpilib.GradleRIO")
        def simulation = p.tasks.named(modern ? "run" : "simulateJava")
        def sim = p.wpi.sim
        (sim.halExtensions.findByName("Sim Websockets Server") ?: sim.addWebsocketsServer()).defaultEnabled = true
        sim.halExtensions.findAll { it.artifactId.get() in ["halsim_gui", "halsim_ds_socket"] }.each {
            it.defaultEnabled = false
        }
        p.tasks.withType(JavaExec).matching { it.name == "run" || it.name.startsWith("simulateJava") }.configureEach { t ->
            t.doFirst {
                // Gradle may have spent minutes compiling since the owner picked these ports.
                ["HALSIMWS_PORT", "WPILIB_SIM_NT"].each { key ->
                    def port = Integer.parseInt(System.getenv(key))
                    new ServerSocket(port).close()
                }
                t.args = [t.mainClass.orNull ?: p.tasks.jar.manifest.attributes["Main-Class"]] + t.args
                t.mainClass.set(System.getenv("WPILIB_SIM_LAUNCHER"))
            }
        }
        p.tasks.register("wpilibSimulator") { dependsOn simulation }
    }
}
`;

// Java's source-file launcher uses the robot's own classpath. Start NT before RobotBase
// so its default startServer call has no effect. WPILib 2026 also needs an NT3 port.
const launcher = `
class Launch {
    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(System.getenv("WPILIB_SIM_NT"));
        String file = System.getenv("WPILIB_SIM_PERSIST");
        Class<?> nt;
        try {
            nt = Class.forName("org.wpilib.networktables.NetworkTableInstance");
        } catch (ClassNotFoundException oldVersion) {
            nt = Class.forName("edu.wpi.first.networktables.NetworkTableInstance");
        }
        Object instance = nt.getMethod("getDefault").invoke(null);
        if (nt.getName().startsWith("org.")) {
            nt.getMethod("startServer", String.class, String.class, String.class, int.class)
                .invoke(instance, file, "", "", port);
        } else {
            nt.getMethod("startServer", String.class, String.class, int.class, int.class)
                .invoke(instance, file, "", 0, port);
        }
        Class.forName(args[0]).getMethod("main", String[].class)
            .invoke(null, (Object) java.util.Arrays.copyOfRange(args, 1, args.length));
    }
}
`;

export async function launch(project: string, dir: string, ntPort: number, halSimPort: number) {
	const windows = process.platform === 'win32';
	let root = project;
	while (!existsSync(join(root, windows ? 'gradlew.bat' : 'gradlew'))) {
		if (dirname(root) === root) throw new Error('Run start in a Java robot project with a Gradle wrapper.');
		root = dirname(root);
	}
	const module = ':' + relative(root, project).split(sep).join(':');
	if (windows && /[&|<>^%!"()]/.test(module + dir))
		throw new Error('The project or temporary path contains characters that cmd.exe cannot pass to Gradle.');
	const script = join(dir, 'session.gradle');
	const source = join(dir, 'Launch.java');
	await writeFile(script, init);
	await writeFile(source, launcher);
	return spawn(
		windows ? 'cmd.exe' : 'sh',
		[
			...(windows ? ['/d', '/c', 'gradlew.bat'] : ['gradlew']),
			'--no-configuration-cache',
			'-I',
			script,
			module === ':' ? ':wpilibSimulator' : module + ':wpilibSimulator',
		],
		{
			cwd: root,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {
				...process.env,
				WPILIB_SIM_PROJECT: module,
				WPILIB_SIM_LAUNCHER: source,
				WPILIB_SIM_NT: String(ntPort),
				WPILIB_SIM_PERSIST: join(dir, 'networktables.json'),
				HALSIMWS_PORT: String(halSimPort),
			},
		},
	);
}
