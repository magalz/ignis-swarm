import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { isPidAlive } from "../scripts/broker/lifecycle.mjs";
import { loadOnboardingState } from "../scripts/broker/onboarding.mjs";
import { collectChanges, gitEnv } from "../scripts/lib/git-changes.mjs";
import {
  BROKER_ENTRY,
  countGit,
  describeRun,
  initGitRepo,
  isOwnProcess,
  isolatedEnv,
  killIfOwn,
  mk,
  mkTemp,
  removeTree,
  runGit,
  runNode,
  waitUntil,
  writeMockStdioServer,
  writeOnboardingState,
} from "./helpers.mjs";

// Run fn with process.env patched (undefined deletes a key), then restore it.
function withProcessEnv(patch, fn) {
  const saved = {};
  for (const key of Object.keys(patch)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function rmTemp(...dirs) {
  for (const dir of dirs) removeTree(dir);
}

// A global git config that would break an unisolated commit: it signs every
// commit with a gpg program that does not exist, and carries a leaky identity.
function writeHostileGitConfig(dir) {
  const configPath = path.join(dir, "hostile.gitconfig");
  const missingGpg = path.join(dir, "no-such-gpg").replaceAll("\\", "/");
  fs.writeFileSync(
    configPath,
    [
      "[user]",
      "\tname = Real Developer",
      "\temail = leak@real.invalid",
      "[commit]",
      "\tgpgsign = true",
      "[gpg]",
      `\tprogram = ${missingGpg}`,
      "",
    ].join("\n")
  );
  return configPath;
}

function git(env, cwd, args) {
  return spawnSync("git", args, { cwd, env, encoding: "utf8", windowsHide: true });
}

const realPath = (p) => fs.realpathSync.native(p);

test("mkTemp creates a unique directory under os.tmpdir() with the given prefix", () => {
  const first = mkTemp();
  const second = mkTemp("ignis-custom-");
  try {
    assert.ok(fs.statSync(first).isDirectory());
    assert.ok(fs.statSync(second).isDirectory());
    assert.ok(path.basename(first).startsWith("ignis-test-"));
    assert.ok(path.basename(second).startsWith("ignis-custom-"));
    assert.equal(path.dirname(first), path.join(os.tmpdir()));
    assert.notEqual(first, second);
  } finally {
    rmTemp(first, second);
  }
});

test("mk creates a temp directory with the given prefix and removes it after the test finishes", async (t) => {
  let createdDir;
  await t.test("inner", (inner) => {
    createdDir = mk(inner, "ignis-mk-");
    assert.ok(fs.statSync(createdDir).isDirectory());
    assert.ok(path.basename(createdDir).startsWith("ignis-mk-"));
    assert.equal(path.dirname(createdDir), path.join(os.tmpdir()));
    fs.writeFileSync(path.join(createdDir, "nested.txt"), "data");
  });
  assert.equal(fs.existsSync(createdDir), false);
});

test("removeTree removes a tree that is the working folder of a process for a short time, without a warning", async (t) => {
  const root = mkTemp();
  const signal = path.join(mk(t), "leave");
  const held = path.join(root, "held");
  fs.mkdirSync(held);
  const code = `const wait = setInterval(() => {
    if (!require("node:fs").existsSync(process.argv[1])) return;
    clearInterval(wait);
    setTimeout(() => process.exit(0), 700);
  }, 20);
  console.log("ready");`;
  const holder = spawn(process.execPath, ["-e", code, signal], { cwd: held, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise((resolve) => holder.once("exit", resolve));
  t.after(async () => {
    holder.kill("SIGKILL");
    await exited;
    removeTree(root);
  });
  await new Promise((resolve, reject) => holder.stdout.once("data", resolve).once("end", () => reject(new Error("the holder did not start"))));
  if (process.platform === "win32") assert.throws(() => fs.rmdirSync(held), { code: "EBUSY" });
  const { mock } = t.mock.method(process, "emitWarning", () => {});

  fs.writeFileSync(signal, "");
  removeTree(root);

  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(mock.calls.map((call) => call.arguments[0]), []);
});

test("isolatedEnv strips IGNIS_* variables and isolates the git config and home", () => {
  const scratch = mkTemp();
  try {
    const hostileConfig = writeHostileGitConfig(scratch);
    const patch = {
      IGNIS_FOO: "leaked",
      IGNIS_BROKER_HOME: path.join(scratch, "real-broker-home"),
      CODEX_HOME: path.join(scratch, "real-codex"),
      GIT_CONFIG_GLOBAL: hostileConfig,
    };
    withProcessEnv(patch, () => {
      const iso = isolatedEnv();
      try {
        assert.equal(iso.env.IGNIS_FOO, undefined);
        assert.deepEqual(
          Object.keys(iso.env)
            .filter((key) => key.toUpperCase().startsWith("IGNIS_"))
            .sort(),
          ["IGNIS_BROKER_DATA", "IGNIS_BROKER_HOME"]
        );
        assert.equal(iso.env.IGNIS_BROKER_HOME, iso.dirs.brokerHome);
        assert.equal(iso.env.IGNIS_BROKER_DATA, iso.dirs.brokerData);
        assert.notEqual(iso.env.IGNIS_BROKER_HOME, patch.IGNIS_BROKER_HOME);
        assert.equal(iso.env.CODEX_HOME, iso.dirs.codexHome);
        assert.notEqual(iso.env.CODEX_HOME, patch.CODEX_HOME);
        assert.equal(iso.env.HOME, iso.dirs.home);
        assert.equal(iso.env.USERPROFILE, iso.dirs.home);
        assert.equal(iso.env.GIT_CONFIG_NOSYSTEM, "1");
        assert.notEqual(iso.env.GIT_CONFIG_GLOBAL, hostileConfig);

        // The parent environment is copied, not mutated.
        assert.equal(process.env.IGNIS_FOO, "leaked");
        assert.equal(process.env.GIT_CONFIG_GLOBAL, hostileConfig);

        // Git sees the temp config, not the hostile one.
        const read = (key) => git(iso.env, scratch, ["config", "--global", "--get", key]).stdout.trim();
        assert.equal(read("user.email"), "ignis-test@example.invalid");
        assert.equal(read("commit.gpgsign"), "false");
        assert.equal(read("init.defaultBranch"), "main");
        assert.equal(read("core.autocrlf"), "false");

        // Code under test resolves its home directory to the temp home.
        const home = spawnSync(process.execPath, ["-p", "require('node:os').homedir()"], {
          env: iso.env,
          encoding: "utf8",
          windowsHide: true,
        });
        assert.equal(home.stdout.trim(), iso.dirs.home);
      } finally {
        iso.cleanup();
      }
    });
  } finally {
    rmTemp(scratch);
  }
});

test("isolatedEnv strips git config injected through the environment, as a parent git -c or hook would", () => {
  const injected = {
    GIT_CONFIG_PARAMETERS: "'commit.gpgsign=true'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "true",
  };
  withProcessEnv(injected, () => {
    const iso = isolatedEnv();
    try {
      for (const key of Object.keys(injected)) assert.equal(iso.env[key], undefined, `${key} is stripped`);
      // Git itself, which reads these variables ahead of any file, sees the temp config.
      const res = git(iso.env, iso.dirs.root, ["config", "--get", "commit.gpgsign"]);
      assert.equal(res.stdout.trim(), "false");
    } finally {
      iso.cleanup();
    }
  });
});

test("isolatedEnv applies overrides last", () => {
  const iso = isolatedEnv({ CODEX_HOME: "/override/codex", EXTRA_VAR: "extra", IGNIS_BROKER_DATA: "/override/data" });
  try {
    assert.equal(iso.env.CODEX_HOME, "/override/codex");
    assert.equal(iso.env.EXTRA_VAR, "extra");
    assert.equal(iso.env.IGNIS_BROKER_DATA, "/override/data");
    assert.equal(iso.env.IGNIS_BROKER_HOME, iso.dirs.brokerHome);
  } finally {
    iso.cleanup();
  }
});

test("isolatedEnv cleanup removes every temp dir it created and is idempotent", () => {
  const iso = isolatedEnv();
  const dirs = Object.values(iso.dirs);
  assert.ok(dirs.length >= 5, "root, home, brokerHome, brokerData and codexHome are reported");
  for (const dir of dirs) assert.ok(fs.existsSync(dir), `${dir} exists before cleanup`);
  assert.ok(fs.existsSync(iso.env.GIT_CONFIG_GLOBAL));
  fs.writeFileSync(path.join(iso.dirs.brokerData, "state.json"), "{}");

  iso.cleanup();

  for (const dir of dirs) assert.ok(!fs.existsSync(dir), `${dir} is removed by cleanup`);
  assert.ok(!fs.existsSync(iso.env.GIT_CONFIG_GLOBAL));
  iso.cleanup();
});

test("isolatedEnv cleanup leaves alone a daemon recorded in its folder that runs another checkout's broker", async () => {
  const iso = isolatedEnv();
  const elsewhere = mkTemp("ignis-other-checkout-");
  const fakeEntry = path.join(elsewhere, "scripts", "ignis-broker.mjs");
  fs.mkdirSync(path.dirname(fakeEntry), { recursive: true });
  fs.writeFileSync(fakeEntry, "setInterval(() => {}, 1000);\n");
  const other = spawn(process.execPath, [fakeEntry, "daemon"], { cwd: os.tmpdir(), stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => other.once("exit", resolve));
  try {
    await waitUntil("the other daemon to start", () => isPidAlive(other.pid), 10_000);
    fs.writeFileSync(path.join(iso.dirs.brokerData, "daemon.json"), JSON.stringify({ pid: other.pid }));

    iso.cleanup();

    assert.equal(isPidAlive(other.pid), true, "a daemon from another checkout must survive cleanup");
    assert.equal(fs.existsSync(iso.dirs.root), false, "the iso folder is still removed");
  } finally {
    other.kill("SIGKILL");
    await exited;
    fs.rmSync(elsewhere, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/** A process that waits, with `args` on its command line. It ends with the test. */
async function startSleeper(t, ...args) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ...args], { cwd: os.tmpdir(), stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(() => {
    child.kill("SIGKILL");
    return exited;
  });
  await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  return child;
}

test("isolatedEnv cleanup leaves alone a daemon of this checkout that has another data folder", async (t) => {
  const iso = isolatedEnv();
  const other = await startSleeper(t, BROKER_ENTRY, "daemon", "--data-dir", mk(t));
  fs.writeFileSync(path.join(iso.dirs.brokerData, "daemon.json"), JSON.stringify({ pid: other.pid }));

  iso.cleanup();

  assert.equal(isPidAlive(other.pid), true, "the daemon of another test must survive cleanup");
});

test("killIfOwn ends a live process whose command line holds the marker, given as text or as a path in another form", async (t) => {
  const dir = mk(t);
  const link = path.join(mk(t), "link");
  fs.symlinkSync(realPath(dir), link, "junction");
  for (const [arg, marker] of [
    [path.join(dir, "own.mjs"), path.join(dir, "own.mjs")],
    [dir.replaceAll("\\", "/"), dir],
    [realPath(dir), link],
    ...(process.platform === "win32" ? [[path.join(dir, "jos\u00e9"), path.join(dir, "jos\u00e9")]] : []),
  ]) {
    const child = await startSleeper(t, arg);
    assert.equal(killIfOwn(child.pid, marker), true, `${marker} is on the command line as ${arg}`);
    await waitUntil("the process to end", () => !isPidAlive(child.pid), 10_000);
  }
});

test("killIfOwn leaves a live process without the marker alone and says so", async (t) => {
  const child = await startSleeper(t, "another-test");
  for (const marker of [mk(t), "", undefined]) {
    assert.equal(killIfOwn(child.pid, marker), false);
    assert.equal(isPidAlive(child.pid), true);
  }
});

/** Run `fn` where neither powershell nor ps can be found, and return its result and the warnings it gave. */
function withoutQuery(t, fn) {
  const { mock } = t.mock.method(process, "emitWarning", () => {});
  const result = withProcessEnv({ PATH: mk(t) }, fn);
  return { result, warnings: mock.calls.map((call) => call.arguments[0]) };
}

test("isOwnProcess is true for a live process with the marker, and false for the same number without it", async (t) => {
  const own = mk(t);
  const child = await startSleeper(t, path.join(own, "own.mjs"));
  assert.deepEqual([own, mk(t), "", undefined].map((marker) => isOwnProcess(child.pid, marker)), [true, false, false, false]);
  assert.equal(killIfOwn(child.pid, own), true);
  await waitUntil("the process to end", () => !isPidAlive(child.pid), 10_000);
  assert.equal(isOwnProcess(child.pid, own), false);
});

test("isOwnProcess is false and warns when the command line cannot be read", async (t) => {
  const child = await startSleeper(t, "own-marker");
  const { result, warnings } = withoutQuery(t, () => isOwnProcess(child.pid, "own-marker"));
  assert.equal(result, false);
  assert.equal(warnings.length, 1);
});

test("killIfOwn does nothing for a process that is gone, and asks nothing", (t) => {
  const { pid } = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.deepEqual(withoutQuery(t, () => [pid, undefined, NaN, 0, -1].map((gone) => killIfOwn(gone, "marker"))), {
    result: [false, false, false, false, false],
    warnings: [],
  });
});

test("killIfOwn kills nothing and warns when the command line cannot be read", async (t) => {
  const child = await startSleeper(t, "own-marker");
  const { result, warnings } = withoutQuery(t, () => killIfOwn(child.pid, "own-marker"));
  assert.equal(result, false);
  assert.equal(isPidAlive(child.pid), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`command line of pid ${child.pid}\\b`));
});

/** Start the real daemon of `iso` and return its pid. It ends with the test. */
function startDaemon(t, iso) {
  const res = runNode(BROKER_ENTRY, ["status"], { env: iso.env, timeoutMs: 30_000 });
  assert.equal(res.status, 0, describeRun(res));
  const { pid } = JSON.parse(fs.readFileSync(path.join(iso.dirs.brokerData, "daemon.json"), "utf8"));
  t.after(() => {
    iso.cleanup();
    killIfOwn(pid, iso.dirs.brokerData);
  });
  return pid;
}

test("isolatedEnv cleanup stops a daemon that stops normally without asking for its command line", (t) => {
  const iso = isolatedEnv();
  const pid = startDaemon(t, iso);
  for (const key of Object.keys(iso.env)) if (key.toUpperCase() === "PATH") iso.env[key] = "";
  const { warnings } = withoutQuery(t, () => iso.cleanup());
  assert.equal(isPidAlive(pid), false, "the daemon is stopped");
  assert.deepEqual(warnings, []);
});

test("isolatedEnv cleanup leaves alone the daemon of another data folder that its env points at", (t) => {
  const other = isolatedEnv();
  const pid = startDaemon(t, other);
  const iso = isolatedEnv({ IGNIS_BROKER_DATA: other.dirs.brokerData });
  fs.writeFileSync(path.join(iso.dirs.brokerData, "daemon.json"), JSON.stringify({ pid }));

  iso.cleanup();

  assert.equal(isPidAlive(pid), true, "the daemon of another test must survive cleanup");
});

test("describeRun shows the status, the signal, stdout and stderr of a failed child", (t) => {
  const script = path.join(mk(t), "fail.mjs");
  fs.writeFileSync(script, 'process.stdout.write("some output"); process.stderr.write("some error"); process.exitCode = 3;');
  assert.equal(describeRun(runNode(script)), "status 3, signal null\nstdout: some output\nstderr: some error");
  fs.writeFileSync(script, "setInterval(() => {}, 1000);");
  assert.equal(describeRun(runNode(script, [], { timeoutMs: 300 })), "status null, signal SIGTERM\nstdout: \nstderr: ");
});

const MAY_KILL_BY_PID = {
  "helpers.mjs": "killIfOwn and killTree, which ask first whose process it is",
};

const KILLS_BY_NUMBER = [
  /process\.kill\((?!\s*(?:[^,()]|\([^()]*\))+,\s*0\s*\))/,
  /killProcessTree\((?!(?:\w+\.)*child\.pid\))/,
  /taskkill[^;]{0,80}[/]PID/i,
];

test("the guard against kills by number finds each form, and lets a question and an own child pass", () => {
  const found = (source) => KILLS_BY_NUMBER.some((pattern) => pattern.test(source));
  const kill = "process" + ".kill(";
  const killTree = "killProcess" + "Tree(";
  for (const source of [`${kill}pid)`, `${kill}Number(text), "SIGKILL")`, `${killTree}pid)`, `spawnSync("task${"kill"}", ["/PID", pid])`]) {
    assert.equal(found(source), true, source);
  }
  for (const source of [`${kill}pid, 0)`, `${kill}pid,0)`, `${kill}Number(text), 0)`, `${kill}\n  pid,\n  0\n)`, `${killTree}child.pid)`]) {
    assert.equal(found(source), false, source);
  }
});

test("no test file kills by process number outside helpers.mjs", () => {
  const offenders = fs
    .readdirSync(import.meta.dirname)
    .filter((name) => name.endsWith(".mjs") && !Object.hasOwn(MAY_KILL_BY_PID, name))
    .filter((name) => {
      const source = fs.readFileSync(path.join(import.meta.dirname, name), "utf8");
      return KILLS_BY_NUMBER.some((pattern) => pattern.test(source));
    });
  assert.deepEqual(offenders, [], "use killIfOwn, or kill() of the ChildProcess");
});

test("initGitRepo commits even when the real global config signs commits with a broken gpg", () => {
  const scratch = mkTemp();
  try {
    const hostileConfig = writeHostileGitConfig(scratch);
    withProcessEnv({ GIT_CONFIG_GLOBAL: hostileConfig }, () => {
      // Control: the simulated global config really does break an unisolated commit.
      const control = path.join(scratch, "control");
      fs.mkdirSync(control);
      assert.equal(git(process.env, control, ["init"]).status, 0);
      const broken = git(process.env, control, ["commit", "--allow-empty", "-m", "control"]);
      assert.notEqual(broken.status, 0, "hostile config must break a plain commit");
      assert.match(broken.stderr, /gpg|sign/i, "the commit must fail because of the signing config, not for another reason");

      const iso = isolatedEnv();
      try {
        const repo = path.join(iso.dirs.root, "repo");
        initGitRepo(repo, { env: iso.env, files: { "a.txt": "hello\n" } });

        assert.equal(runGit(repo, ["rev-list", "--count", "HEAD"], { env: iso.env }), "1");
        assert.equal(runGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"], { env: iso.env }), "main");
        assert.equal(runGit(repo, ["ls-files"], { env: iso.env }), "a.txt");
        assert.equal(runGit(repo, ["log", "-1", "--format=%an <%ae> %s"], { env: iso.env }), "Ignis Test <ignis-test@example.invalid> initial commit");
        assert.equal(runGit(repo, ["config", "--local", "--get", "user.name"], { env: iso.env }), "Ignis Test");
        assert.equal(runGit(repo, ["config", "--local", "--get", "user.email"], { env: iso.env }), "ignis-test@example.invalid");
        assert.equal(runGit(repo, ["config", "--local", "--get", "commit.gpgsign"], { env: iso.env }), "false");
      } finally {
        iso.cleanup();
      }
    });
  } finally {
    rmTemp(scratch);
  }
});

test("initGitRepo does not write into the repository a leaked GIT_DIR points at", () => {
  const scratch = mkTemp();
  try {
    const outer = path.join(scratch, "outer");
    initGitRepo(outer, { commit: false });
    const outerGitDir = path.join(outer, ".git");
    const outerConfigBefore = fs.readFileSync(path.join(outerGitDir, "config"), "utf8");

    withProcessEnv({ GIT_DIR: outerGitDir }, () => {
      const inner = path.join(scratch, "inner");
      initGitRepo(inner, { files: { "c.txt": "x\n" } });
      assert.ok(fs.existsSync(path.join(inner, ".git")), "the repo is created in its own directory");
      assert.equal(runGit(inner, ["rev-list", "--count", "HEAD"]), "1");
    });

    assert.equal(fs.readFileSync(path.join(outerGitDir, "config"), "utf8"), outerConfigBefore, "outer repo config untouched");
    assert.equal(runGit(outer, ["rev-list", "--all", "--count"]), "0", "outer repo gained no commit");
  } finally {
    rmTemp(scratch);
  }
});

test("initGitRepo stays self-sufficient when the caller passes no isolated env", () => {
  const scratch = mkTemp();
  const hostileConfig = writeHostileGitConfig(scratch);
  try {
    withProcessEnv({ GIT_CONFIG_GLOBAL: hostileConfig }, () => {
      const repo = path.join(scratch, "repo");
      initGitRepo(repo, { files: { "b.txt": "x\n" } });
      assert.equal(runGit(repo, ["rev-list", "--count", "HEAD"]), "1");
      assert.equal(runGit(repo, ["log", "-1", "--format=%ae"]), "ignis-test@example.invalid");
    });
  } finally {
    rmTemp(scratch);
  }
});

test("initGitRepo writes nested files and leaves the repo unborn with commit: false", () => {
  const iso = isolatedEnv();
  try {
    const repo = path.join(iso.dirs.root, "unborn");
    initGitRepo(repo, { env: iso.env, commit: false, files: { "src/deep/a.txt": "nested\n" } });

    assert.equal(fs.readFileSync(path.join(repo, "src", "deep", "a.txt"), "utf8"), "nested\n");
    assert.equal(runGit(repo, ["rev-list", "--all", "--count"], { env: iso.env }), "0");
    assert.throws(() => runGit(repo, ["rev-parse", "--verify", "HEAD"], { env: iso.env }), /HEAD/);
  } finally {
    iso.cleanup();
  }
});

test("isolatedEnv writes a git config that turns automatic maintenance off", () => {
  const iso = isolatedEnv();
  try {
    const read = (key) => git(iso.env, iso.dirs.root, ["config", "--file", iso.env.GIT_CONFIG_GLOBAL, "--get", key]).stdout.trim();
    assert.equal(read("maintenance.auto"), "false");
    assert.equal(read("gc.auto"), "0");
  } finally {
    iso.cleanup();
  }
});

test("initGitRepo creates a repository with automatic maintenance off in an isolated env", () => {
  const iso = isolatedEnv();
  try {
    const repo = initGitRepo(path.join(iso.dirs.root, "repo"), { env: iso.env });
    const read = (key) => git(iso.env, repo, ["config", "--get", key]).stdout.trim();
    assert.equal(read("maintenance.auto"), "false");
    assert.equal(read("gc.auto"), "0");
  } finally {
    iso.cleanup();
  }
});

test("initGitRepo records automatic maintenance off in the repository itself when the caller passes no env", (t) => {
  const repo = initGitRepo(path.join(mk(t), "repo"));
  const settings = runGit(repo, ["config", "--local", "--list"]);
  assert.match(settings, /^maintenance\.auto=false$/m);
  assert.match(settings, /^gc\.auto=0$/m);
});

function countGitProcesses(fn) {
  return countGit({}, (traced) => withProcessEnv(traced, fn)).count;
}

test("a second initGitRepo without files starts no git process and gives everything the first one gives", (t) => {
  const root = mk(t);
  initGitRepo(path.join(root, "first"));
  const born = path.join(root, "jos\u00e9 born");
  const unborn = path.join(root, "unborn");

  assert.equal(countGitProcesses(() => initGitRepo(born)), 0);
  assert.equal(countGitProcesses(() => initGitRepo(unborn, { commit: false })), 0);

  assert.equal(runGit(born, ["log", "--format=%an <%ae> %s"]), "Ignis Test <ignis-test@example.invalid> initial commit");
  assert.equal(runGit(born, ["status", "--porcelain"]), "");
  assert.equal(runGit(unborn, ["rev-list", "--all", "--count"]), "0");
  for (const repo of [born, unborn]) {
    assert.equal(runGit(repo, ["symbolic-ref", "HEAD"]), "refs/heads/main");
    const settings = runGit(repo, ["config", "--local", "--list"]).split("\n");
    for (const line of ["user.name=Ignis Test", "user.email=ignis-test@example.invalid", "commit.gpgsign=false", "maintenance.auto=false", "gc.auto=0", "core.fsmonitor=false"]) {
      assert.ok(settings.includes(line), `${line} is in the repository's own config`);
    }
    runGit(repo, ["fsck", "--strict"]);
  }
});

test("the first initGitRepo of a process starts three git processes, with and without files", (t) => {
  const dir = mk(t);
  const script = path.join(dir, "first.mjs");
  fs.writeFileSync(
    script,
    `import { initGitRepo } from ${JSON.stringify(new URL("./helpers.mjs", import.meta.url).href)};
initGitRepo(process.argv[2], { files: JSON.parse(process.argv[3]) });
`
  );
  for (const [name, files] of [["with", { "a.txt": "one\n" }], ["without", {}]]) {
    const count = countGitProcesses(() => {
      const res = runNode(script, [path.join(dir, name), JSON.stringify(files)], { timeoutMs: 60_000 });
      assert.equal(res.status, 0, describeRun(res));
    });
    assert.equal(count, 3, `${name} files: init, add and commit`);
  }
});

const SAME_FILES = { "a.txt": "one\n", "src/b.txt": "two\n", "bin/run.sh": "#!/bin/sh\n", "jos\u00e9.txt": "three\n" };

/** What the git commands of the product and the tests say about `repo`. */
function viewOf(repo) {
  const read = (...args) => runGit(repo, ["-c", "core.quotePath=false", ...args]);
  return {
    head: read("rev-parse", "HEAD"),
    tree: read("ls-tree", "-r", "HEAD"),
    index: read("ls-files", "-s"),
    changes: collectChanges(repo, { env: gitEnv() }),
    modified: read("ls-files", "-m"),
    cached: read("diff", "--cached"),
    diffHead: read("diff", "--stat", "HEAD"),
    diff: read("diff"),
    status: read("status", "--porcelain"),
  };
}

test("a second initGitRepo with the same files starts no git process and equals the first", async (t) => {
  const root = mk(t);
  const first = initGitRepo(path.join(root, "first"), { files: SAME_FILES });
  // Git may compare whole seconds: only then do the files of the copy have other times than its index.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const sameBytes = Object.fromEntries(
    Object.entries(SAME_FILES)
      .reverse()
      .map(([name, text]) => [name, Buffer.from(text)])
  );
  const second = path.join(root, "second");
  assert.equal(countGitProcesses(() => initGitRepo(second, { files: sameBytes })), 0);

  const view = viewOf(second);
  assert.deepEqual(view, viewOf(first));
  assert.equal(view.tree.split("\n").length, 4);
  assert.deepEqual(view.changes, { diff: "", bytes: 0, nestedRepos: [], error: null });
  for (const key of ["modified", "cached", "diffHead", "diff", "status"]) assert.equal(view[key], "", key);
  for (const [name, text] of Object.entries(SAME_FILES)) assert.equal(fs.readFileSync(path.join(second, name), "utf8"), text);
  runGit(second, ["fsck", "--strict"]);
});

test("a copy made by initGitRepo shows an edit of the same size made at once, and stashes it", (t) => {
  const root = mk(t);
  initGitRepo(path.join(root, "first"), { files: SAME_FILES });
  const [forStatus, forChanges, forStash] = ["status", "changes", "stash"].map((name) => {
    const repo = initGitRepo(path.join(root, name), { files: SAME_FILES });
    fs.writeFileSync(path.join(repo, "a.txt"), "eno\n");
    return repo;
  });
  assert.equal(runGit(forStatus, ["status", "--porcelain"]), "M a.txt");
  assert.match(collectChanges(forChanges, { env: gitEnv() }).diff, /^-one\n\+eno$/m);
  runGit(forStash, ["stash"]);
  assert.equal(runGit(forStash, ["diff", "--name-only", "HEAD", "stash@{0}"]), "a.txt");
  assert.equal(runGit(forStash, ["status", "--porcelain"]), "");
});

test("initGitRepo does not reuse a repository for other files or another git config", (t) => {
  const root = mk(t);
  const config = path.join(root, "gitconfig");
  const iso = isolatedEnv({ GIT_CONFIG_GLOBAL: config });
  t.after(() => iso.cleanup());
  const { env } = iso;
  let made = 0;
  const committed = (files, autocrlf) => {
    fs.writeFileSync(config, `[core]\n\tautocrlf = ${autocrlf}\n`);
    const repo = initGitRepo(path.join(root, `repo-${++made}`), { env, files });
    const names = runGit(repo, ["ls-tree", "-r", "-z", "--name-only", "HEAD"]).split("\0").filter(Boolean);
    return Object.fromEntries(
      names.map((name) => [name, spawnSync("git", ["cat-file", "blob", `HEAD:${name}`], { cwd: repo, env, windowsHide: true }).stdout.toString("latin1")])
    );
  };
  const cases = [
    { "a.txt": "x\r\n" },
    { "a.txt": "y\r\n" },
    { "b.txt": "x\r\n" },
    { "a.sh": "x\r\n" },
    { "\u00e1.txt": "x\r\n" },
    { "a.txt": "x\r\n", "b.txt": "" },
    { "a.txt": Buffer.from([0xff, 0x00]) },
    { "a.txt": Buffer.from([0xfe, 0x00]) },
    { "a.txt": "\ufffd\0" },
  ];
  for (const files of cases) {
    const expected = Object.fromEntries(Object.entries(files).map(([name, content]) => [name, Buffer.from(content).toString("latin1")]));
    assert.deepEqual(committed(files, false), expected);
  }
  assert.deepEqual(committed(cases[0], true), { "a.txt": "x\n" });
});

test("initGitRepo gives the .git folder that git init gives, except for the settings it adds", (t) => {
  const root = mk(t);
  const iso = isolatedEnv();
  t.after(() => iso.cleanup());
  const fresh = path.join(root, "fresh");
  fs.mkdirSync(fresh);
  runGit(fresh, ["init", "--initial-branch=main"], { env: iso.env });
  const repo = initGitRepo(path.join(root, "repo"), { env: iso.env, commit: false });
  const contents = (dir) =>
    fs
      .readdirSync(path.join(dir, ".git"), { recursive: true })
      .sort()
      .map((name) => {
        const file = path.join(dir, ".git", name);
        const stat = fs.statSync(file);
        return { name, mode: stat.mode, text: stat.isFile() && name !== "config" ? fs.readFileSync(file, "utf8") : null };
      });
  assert.deepEqual(contents(repo), contents(fresh));
  const config = (dir) => fs.readFileSync(path.join(dir, ".git", "config"), "utf8");
  assert.ok(config(repo).startsWith(config(fresh)));
});

test("a commit, a hook and a setting in one repository of initGitRepo do not change another", (t) => {
  const root = mk(t);
  const [one, two] = ["one", "two"].map((name) => initGitRepo(path.join(root, name)));
  const before = runGit(two, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(one, "new.txt"), "new\n");
  runGit(one, ["add", "-A"]);
  runGit(one, ["commit", "-m", "second"]);
  runGit(one, ["config", "user.name", "Changed"]);
  fs.writeFileSync(path.join(one, ".git", "hooks", "pre-commit"), "exit 1\n");
  assert.equal(runGit(two, ["rev-parse", "HEAD"]), before);
  for (const repo of [two, initGitRepo(path.join(root, "three"))]) {
    assert.equal(runGit(repo, ["rev-list", "--all", "--count"]), "1");
    assert.equal(runGit(repo, ["config", "user.name"]), "Ignis Test");
    assert.equal(runGit(repo, ["status", "--porcelain"]), "");
    assert.equal(fs.existsSync(path.join(repo, ".git", "hooks", "pre-commit")), false);
  }
});

test("initGitRepo refuses a folder that is already a repository and leaves it as it was", (t) => {
  const repo = initGitRepo(path.join(mk(t), "repo"), { files: { "a.txt": "one\n" } });
  const before = runGit(repo, ["rev-parse", "HEAD"]);
  assert.throws(() => initGitRepo(repo), { code: "EEXIST" });
  assert.equal(runGit(repo, ["rev-parse", "HEAD"]), before);
  assert.equal(runGit(repo, ["status", "--porcelain"]), "");
});

test("initGitRepo commits the files that are already in the folder", (t) => {
  const repo = mk(t);
  fs.writeFileSync(path.join(repo, "present.txt"), "here\n");
  initGitRepo(repo);
  assert.equal(runGit(repo, ["ls-tree", "-r", "--name-only", "HEAD"]), "present.txt");
});

test("initGitRepo commits with the identity and the date that the given env sets", (t) => {
  const iso = isolatedEnv({ GIT_AUTHOR_NAME: "Env Author", GIT_AUTHOR_DATE: "2001-02-03T04:05:06Z" });
  t.after(() => iso.cleanup());
  const repo = initGitRepo(path.join(iso.dirs.root, "repo"), { env: iso.env });
  assert.equal(runGit(repo, ["log", "--format=%an %ad", "--date=short"]), "Env Author 2001-02-03");
});

test("initGitRepo leaves nothing in the temp folder when the test process ends, also after a failed test", (t) => {
  const dir = mk(t);
  const temp = path.join(dir, "temp");
  fs.mkdirSync(temp);
  const seen = path.join(dir, "seen.json");
  const script = path.join(dir, "fails.mjs");
  fs.writeFileSync(
    script,
    `import test from "node:test";
import fs from "node:fs";
import { initGitRepo } from ${JSON.stringify(new URL("./helpers.mjs", import.meta.url).href)};
test("fails", () => {
  initGitRepo(${JSON.stringify(path.join(dir, "repo"))});
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(fs.readdirSync(${JSON.stringify(temp)})));
  throw new Error("on purpose");
});
`
  );
  const res = runNode(script, [], { env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, NODE_TEST_CONTEXT: undefined }, timeoutMs: 60_000 });
  assert.equal(res.status, 1, describeRun(res));
  assert.equal(JSON.parse(fs.readFileSync(seen, "utf8")).length, 1, "one template folder while the test runs");
  assert.deepEqual(fs.readdirSync(temp), []);
});

test("runGit throws with the command and its stderr when git fails", () => {
  const dir = mkTemp();
  try {
    assert.throws(
      () => runGit(dir, ["not-a-subcommand"]),
      (err) => /git not-a-subcommand failed/.test(err.message) && /not-a-subcommand/.test(err.message)
    );
  } finally {
    rmTemp(dir);
  }
});

test("writeMockStdioServer answers initialize, tools/list and an echo call over stdio", () => {
  const dir = mkTemp();
  const cwd = mkTemp();
  try {
    const script = writeMockStdioServer(dir, { label: "demo" });
    assert.ok(path.isAbsolute(script) && script.endsWith(".mjs") && fs.existsSync(script));

    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { msg: "hi" } } },
      { jsonrpc: "2.0", id: 4, method: "no/such/method" },
    ];
    const res = runNode(script, [], { input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n", cwd });
    assert.equal(res.status, 0, res.stderr);

    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    assert.throws(() => JSON.parse(lines[0]), "banner line is not JSON");
    const msgs = lines.slice(1).map((line) => JSON.parse(line));
    assert.deepEqual(
      msgs.map((m) => m.id),
      [1, 2, 3, 4]
    );

    assert.equal(typeof msgs[0].result.protocolVersion, "string");
    assert.ok(msgs[0].result.capabilities.tools);

    assert.equal(msgs[1].result.tools.length, 1);
    assert.equal(msgs[1].result.tools[0].name, "echo");
    // Two sentences on purpose: the supervisor's compactSummary keeps only the first,
    // and the migrated supervisor test needs a description that proves it.
    assert.equal(msgs[1].result.tools[0].description, "Echo the label and cwd. Extra detail.");

    const [label, echoedCwd] = [
      msgs[2].result.content[0].text.slice(0, "demo:".length),
      msgs[2].result.content[0].text.slice("demo:".length),
    ];
    assert.equal(label, "demo:");
    assert.equal(realPath(echoedCwd), realPath(cwd));
    assert.deepEqual(JSON.parse(msgs[2].result.content[1].text), { msg: "hi" });
    assert.equal(msgs[2].result.isError, false);

    assert.equal(msgs[3].error.code, -32601);
  } finally {
    rmTemp(dir, cwd);
  }
});

test("writeMockStdioServer honours banner: false, crashOnFirstCallMarker and logPidFile", () => {
  const dir = mkTemp();
  try {
    const marker = path.join(dir, "flaky.crashed");
    const pidFile = path.join(dir, "pids.log");
    const script = writeMockStdioServer(dir, {
      label: "flaky",
      banner: false,
      crashOnFirstCallMarker: marker,
      logPidFile: pidFile,
    });
    const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } });

    const first = runNode(script, [], { input: `${call}\n` });
    assert.equal(first.status, 1, "first tools/call crashes the server");
    assert.equal(first.stdout, "", "no banner and no response before the crash");
    assert.ok(fs.existsSync(marker), "crash marker is written");

    const second = runNode(script, [], { input: `${call}\n` });
    assert.equal(second.status, 0, second.stderr);
    const lines = second.stdout.split(/\r?\n/).filter(Boolean);
    assert.equal(lines.length, 1);
    assert.ok(JSON.parse(lines[0]).result.content[0].text.startsWith("flaky:"));

    const pids = fs.readFileSync(pidFile, "utf8").trim().split(/\r?\n/);
    assert.equal(pids.length, 2, "one pid line per process start");
    assert.ok(pids.every((pid) => /^\d+$/.test(pid)));
    assert.notEqual(pids[0], pids[1]);
  } finally {
    rmTemp(dir);
  }
});

test("writeMockStdioServer gives two servers with the same label distinct scripts", () => {
  const dir = mkTemp();
  try {
    const a = writeMockStdioServer(dir, { label: "same" });
    const b = writeMockStdioServer(dir, { label: "same" });
    assert.notEqual(a, b);
  } finally {
    rmTemp(dir);
  }
});

test("writeMockStdioServer appends the mock server PID to callLogFile on every tools/call", (t) => {
  const dir = mk(t, "ignis-call-log-");
  const callLogFile = path.join(dir, "calls.log");
  const script = writeMockStdioServer(dir, { banner: false, callLogFile });
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { n: 1 } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "echo", arguments: { n: 2 } } },
  ];
  const res = runNode(script, [], { input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n" });
  assert.equal(res.status, 0, res.stderr);

  const responses = res.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    responses.map((m) => m.id),
    [1, 2, 3, 4]
  );

  const lines = fs.readFileSync(callLogFile, "utf8").split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line) => /^\d+$/.test(line)));
  assert.equal(lines[0], lines[1]);
});

test("runNode returns status, stdout and stderr and passes input, env and cwd to the child", () => {
  const dir = mkTemp();
  try {
    const script = path.join(dir, "probe.mjs");
    fs.writeFileSync(
      script,
      [
        'import fs from "node:fs";',
        'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8"), probe: process.env.RUNNODE_PROBE, cwd: process.cwd() }));',
        'process.stderr.write("probe-stderr");',
        "process.exit(3);",
      ].join("\n")
    );

    const res = runNode(script, ["--flag", "value"], {
      input: "payload",
      env: { ...process.env, RUNNODE_PROBE: "yes" },
      cwd: dir,
    });

    assert.equal(res.status, 3);
    assert.equal(res.stderr, "probe-stderr");
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.argv, ["--flag", "value"]);
    assert.equal(out.stdin, "payload");
    assert.equal(out.probe, "yes");
    assert.equal(realPath(out.cwd), realPath(dir));
    assert.equal(res.timedOut, false);
  } finally {
    rmTemp(dir);
  }
});

test("runNode times out a hung child instead of waiting for it", () => {
  const dir = mkTemp();
  try {
    const script = path.join(dir, "hang.mjs");
    fs.writeFileSync(script, "setInterval(() => {}, 1000);\n");

    const started = Date.now();
    const res = runNode(script, [], { timeoutMs: 300 });

    assert.equal(res.timedOut, true);
    assert.equal(res.status, null);
    assert.ok(Date.now() - started < 10_000, "returns well before the default timeout");
  } finally {
    rmTemp(dir);
  }
});

test("writeOnboardingState merges defaults, lets the state override them and round-trips through the loader", () => {
  const dir = mkTemp();
  try {
    const dataDir = path.join(dir, "nested", "data");
    const defaultsFile = writeOnboardingState(dataDir);
    assert.equal(defaultsFile, path.join(dataDir, "onboarding.json"));
    const defaults = JSON.parse(fs.readFileSync(defaultsFile, "utf8"));
    assert.equal(defaults.version, 1);
    assert.equal(defaults.completed, true);
    assert.equal(defaults.skipped, false);
    assert.equal(defaults.memtrace.enabled, false);
    assert.equal(loadOnboardingState(dataDir).completed, true);

    const routing = { strategy: "headless_always", fallbackChain: null, headlessBackend: "codex", headlessModel: null, effort: "low" };
    writeOnboardingState(dataDir, { completed: false, reviewRouting: routing });
    const merged = JSON.parse(fs.readFileSync(defaultsFile, "utf8"));
    assert.equal(merged.completed, false);
    assert.deepEqual(merged.reviewRouting, routing);
    assert.equal(merged.version, 1);
    assert.deepEqual(merged.compaction, { transcriptThresholdKb: 550 });
    assert.deepEqual(loadOnboardingState(dataDir).reviewRouting, routing);
  } finally {
    rmTemp(dir);
  }
});

test("isolatedEnv cleanup on POSIX kills the daemon and its detached MCP children, so none is orphaned", { skip: process.platform === "win32" }, async () => {
  const iso = isolatedEnv();
  const childPidFile = path.join(iso.dirs.root, "child.pid");
  const daemonScript = [
    'const { spawn } = require("node:child_process");',
    'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", process.argv[1]], { stdio: "ignore", detached: true, windowsHide: true });',
    'require("node:fs").writeFileSync(process.argv[1], String(child.pid));',
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const launcherScript = [
    'const { spawn } = require("node:child_process");',
    "const d = spawn(process.execPath, [\"-e\", process.argv[1], process.argv[2], process.argv[3], \"daemon\"], { detached: true, stdio: \"ignore\", windowsHide: true });",
    "d.unref();",
    "process.stdout.write(String(d.pid));",
  ].join("\n");
  const launched = spawnSync(process.execPath, ["-e", launcherScript, daemonScript, childPidFile, BROKER_ENTRY], { encoding: "utf8", windowsHide: true });
  assert.equal(launched.status, 0, launched.stderr);
  const daemonPid = Number(launched.stdout);
  let childPid = 0;
  let cleaned = false;
  try {
    await waitUntil("the fake daemon to start its child", () => fs.existsSync(childPidFile) && fs.readFileSync(childPidFile, "utf8") !== "", 10_000);
    childPid = Number(fs.readFileSync(childPidFile, "utf8"));
    assert.ok(isPidAlive(daemonPid) && isPidAlive(childPid));
    fs.writeFileSync(path.join(iso.dirs.brokerData, "daemon.json"), JSON.stringify({ pid: daemonPid }));

    iso.cleanup();
    cleaned = true;

    await waitUntil("the daemon and its child to be gone", () => !isPidAlive(daemonPid) && !isPidAlive(childPid), 10_000);
  } finally {
    for (const pid of [daemonPid, childPid]) killIfOwn(pid, childPidFile);
    if (!cleaned) iso.cleanup();
  }
});
