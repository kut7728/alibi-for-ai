const { execFileSync } = require("node:child_process");
const { mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { captureBrowser } = require("../dist/browser-capture");

function bookingPage(variant) {
  const base = variant === "base";
  const design = variant === "design";
  const accent = base ? "#524e48" : "#134437";
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Studio Times</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 26px 22px; color: #212820; background: ${base ? "#f5f2ec" : "#edf1e8"}; font: 16px/1.4 system-ui, sans-serif; }
  main { max-width: 440px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; border-bottom: 1px solid #9aab9c; padding-bottom: 12px; }
  small { color: ${accent}; font-size: 11px; letter-spacing: .13em; text-transform: uppercase; font-weight: 700; }
  h1 { font: 42px/1.05 Georgia, serif; letter-spacing: -.03em; margin: 28px 0 8px; }
  h2 { font: 24px Georgia, serif; margin: 12px 0 6px; }
  p { margin: 0; }
  article { margin: 24px 0 12px; padding: 18px; border: 1px solid #b2b9a9; border-radius: ${base ? "2px" : "14px"}; background: #fffdf7; }
  button { width: 100%; margin-top: 14px; padding: 10px 14px; text-align: left; color: white; background: ${accent}; border: 0; border-radius: ${base ? "2px" : "8px"}; font: 600 15px system-ui; cursor: pointer; }
  aside { margin-top: 12px; padding: 12px; background: ${base ? "#eae5dc" : "#dce9d5"}; border-radius: ${base ? "2px" : "8px"}; }
  footer { color: #526355; font-size: 12px; padding-top: 12px; }
</style>
<main>
  <header><strong>Studio Times</strong><small>${design ? "Synthetic design" : "Weekend program"}</small></header>
  <h1>Make time<br>to make things.</h1>
  <p>Small workshops at Pine Studio.</p>
  <article>
    <small>Saturday · 10:00–12:00</small>
    <h2>Botanical sketchbook</h2>
    <p>Bring a pencil. Materials are provided.</p>
    <button id="booking" aria-expanded="${design}" aria-controls="details">${design ? "Hide booking details" : "Show booking details"}</button>
    <aside id="details" ${design ? "" : "hidden"}><strong>${base ? "Open for booking" : "2 seats left"}</strong><p>All levels welcome · $24 per seat</p></aside>
  </article>
  <footer>Pine Studio · Original sample data</footer>
</main>
<script>
  document.querySelector('#booking').addEventListener('click', (event) => {
    const details = document.querySelector('#details');
    details.hidden = !details.hidden;
    event.currentTarget.setAttribute('aria-expanded', String(!details.hidden));
    event.currentTarget.textContent = details.hidden ? 'Show booking details' : 'Hide booking details';
  });
</script></html>`;
}

async function main() {
  const chromium = process.argv[2];
  if (!chromium) throw new Error("Usage: node scripts/record-capture-demo.js <chromium-executable>");
  const scratch = await mkdtemp(join(tmpdir(), "alibai-capture-demo-"));
  const root = join(scratch, "project");
  try {
    await mkdir(root);
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: {
      ...process.env, GIT_AUTHOR_DATE: "2026-01-01T12:00:00+00:00", GIT_COMMITTER_DATE: "2026-01-01T12:00:00+00:00",
    } }).trim();
    const commit = (message) => git("-c", "user.name=Alibai Demo", "-c", "user.email=demo@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-m", message);
    const cli = join(__dirname, "../dist/cli.js");
    const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], { cwd: root, encoding: "utf8" }));
    git("init", "--initial-branch=main");
    const entry = "index.html";
    await writeFile(join(root, entry), bookingPage("base"));
    git("add", entry);
    commit("feat: add studio booking details");
    const baseSha = git("rev-parse", "HEAD");
    const worktree = join(scratch, "base");
    git("worktree", "add", "--detach", worktree, baseSha);
    const final = bookingPage("final");
    await writeFile(join(root, entry), final);
    git("add", entry);
    commit("feat: show remaining workshop seats");
    const replay = join(scratch, "open-booking.json");
    await writeFile(replay, '["#booking"]');
    const { id, path } = run("run", "start", "--title", "Review Studio Times booking", "--base", baseSha);
    for (const viewport of ["375x640", "1120x720"]) {
      for (const [side, source] of [["base", worktree], ["final", root]]) {
        run("capture", "--run", id, "--checkpoint", "open-booking", "--side", side, "--source", source,
          "--entry", entry, "--viewport", viewport, "--replay", replay, "--chromium", resolve(chromium));
      }
    }
    const frame = join(scratch, "design.png");
    const reference = join(scratch, "reference.png");
    await writeFile(frame, (await captureBrowser(resolve(chromium), Buffer.from(bookingPage("design")), [], 375, 640)).image);
    await writeFile(reference, (await captureBrowser(resolve(chromium), Buffer.from(final), [], 375, 640)).image);
    run("design", "--run", id, "--checkpoint", "open-booking", "--viewport", "375x640", "--frame", frame);
    run("reference", "--run", id, "--checkpoint", "open-booking", "--image", reference);
    run("capture", "--run", id, "--checkpoint", "booking-closed", "--side", "final", "--entry", entry,
      "--viewport", "1120x720", "--chromium", resolve(chromium));
    run("run", "end", "--run", id, "--verdict", "info", "--summary",
      "Synthetic booking review with a local design image, an initial-state reference, and one missing before capture.");
    git("worktree", "remove", worktree);
    console.log(JSON.stringify({ root, id, path }));
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
