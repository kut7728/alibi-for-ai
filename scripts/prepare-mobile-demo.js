const { execFileSync } = require("node:child_process");
const { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

async function main() {
  const folder = await mkdtemp(join(tmpdir(), "alibai-mobile-demo-"));
  const root = join(folder, "project");
  const base = join(folder, "base");
  const xcodeConfig = join(folder, "arm64.xcconfig");
  try {
    await mkdir(root);
    await writeFile(join(root, ".fvmrc"), JSON.stringify({ flutter: "3.50.1" }) + "\n");
    const run = (bin, ...args) => execFileSync(bin, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const git = (...args) => run("git", ...args);
    const commit = (message) => git("-c", "user.name=Alibai Demo", "-c", "user.email=demo@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", "commit", "-qm", message);
    run("fvm", "flutter", "create", "--project-name", "studio_times", "--org", "org.alibai", "--platforms", "ios,android", "--no-pub", ".");
    await appendFile(join(root, ".gitignore"), "\n/.fvm/\n/.dart_tool/\n/build/\n");
    const source = await readFile(join(__dirname, "../examples/studio-times-mobile/main.dart"), "utf8");
    const entry = join(root, "lib/main.dart");
    await writeFile(entry, source);
    run("fvm", "flutter", "pub", "get");
    git("init", "--initial-branch=main");
    git("add", ".");
    commit("feat: add synthetic booking screen");
    const baseSha = git("rev-parse", "HEAD");
    git("worktree", "add", "--detach", base, baseSha);
    await writeFile(entry, source.replace("const improved = false;", "const improved = true;"));
    git("add", "lib/main.dart");
    commit("feat: show remaining workshop seats");
    await writeFile(xcodeConfig, "ARCHS[sdk=iphonesimulator*] = arm64\n");
    console.log(JSON.stringify({ root, base, baseSha, xcodeConfig }));
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
