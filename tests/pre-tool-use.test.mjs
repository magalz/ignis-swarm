import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateCommand } from "../hooks/command-rules.mjs";
import { isolatedEnv, runNode } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const HOOK_TIMEOUT_MS = 60_000;

function runHook(scriptRelPath, inputObj) {
  const iso = isolatedEnv();
  try {
    const res = runNode(path.join(PLUGIN_ROOT, scriptRelPath), [], {
      cwd: PLUGIN_ROOT,
      input: JSON.stringify(inputObj),
      env: iso.env,
      timeoutMs: HOOK_TIMEOUT_MS,
    });
    assert.equal(res.timedOut, false, `Hook ${scriptRelPath} timed out`);
    assert.equal(res.status, 0, `Hook ${scriptRelPath} failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  } finally {
    iso.cleanup();
  }
}

const NO_VERIFY = "`--no-verify` bypasses";
const HOOKS_PATH = "overriding core.hooksPath bypasses";
const FORCE_MAIN = "force-pushing to main/master is forbidden";
const RESET_HARD = "`git reset --hard` destroys";
const FORCE_PUSH = "confirmation before any force push";
const CLEAN_FORCE = "before `git clean -f`";
const DELETE_ROOT = "destructive root/home deletion";
const TRUST = "before trusting a repository-local broker config";
const UPDATE_INSTALL = "ignis-swarm requires explicit user confirmation before installing a plugin update.";
const DELETE_MAIN = "Blocked by ignis-swarm: deleting main/master on a remote is forbidden.";
const MIRROR = "before `git push --mirror`";

const ROWS = [
  ["git commit -n -m x", "deny", NO_VERIFY],
  ["git commit -nm x", "deny", NO_VERIFY],
  ["git commit -anm x", "deny", NO_VERIFY],
  ["git commit -an", "deny", NO_VERIFY],
  ["git commit --no-verify -m x", "deny", NO_VERIFY],
  ['git commit -m "wip" --no-verify', "deny", NO_VERIFY],
  ["git commit -m wip --no-verify", "deny", NO_VERIFY],
  ["git commit --no-veri -m x", "deny", NO_VERIFY],
  ['git commit "--no-verify" -m x', "deny", NO_VERIFY],
  ["git commit -m x \\\n--no-verify", "deny", NO_VERIFY],
  ["git commit -m x \\\r\n--no-verify", "deny", NO_VERIFY],
  ["git push --no-verify origin feat/a", "deny", NO_VERIFY],
  ["git merge --no-verify feat/a", "deny", NO_VERIFY],
  ["git rebase --no-verify main", "deny", NO_VERIFY],
  ["git cherry-pick --no-verify abc123", "deny", NO_VERIFY],
  ["git -C /repo commit --no-verify -m x", "deny", NO_VERIFY],
  ["git commit -am x", null],
  ["git commit -m x -- -n", null],
  ["git push -n origin feat/a", null],
  ["git merge --no-verify-signatures feat/a", null],
  ["git commit -m \"don't use --no-verify\"", null],
  ['git commit -m "- fix the bug in main"', null],
  ["HUSKY=0 git commit -m x", null],
  ["grep -- --no-verify README.md", null],

  ["git -c core.hooksPath=/dev/null commit -m x", "deny", HOOKS_PATH],
  ["git -c core.hookspath=/dev/null commit -m x", "deny", HOOKS_PATH],
  ["git --config-env=core.hooksPath=HOOKS push origin feat/a", "deny", HOOKS_PATH],
  ["git --config-env core.hooksPath=HOOKS merge feat/a", "deny", HOOKS_PATH],
  ["git -c core.hooksPath=/dev/null rebase main", "deny", HOOKS_PATH],
  ["git -c core.hooksPath=/dev/null cherry-pick abc123", "deny", HOOKS_PATH],
  ["git -c core.hooksPath=/dev/null status", null],
  ["git -c core.editor=true commit -m x", null],

  ["git push origin +main", "deny", FORCE_MAIN],
  ["git push -f origin HEAD:main", "deny", FORCE_MAIN],
  ["git push origin main --force", "deny", FORCE_MAIN],
  ["git push --force origin main", "deny", FORCE_MAIN],
  ["git push -fu origin main", "deny", FORCE_MAIN],
  ["git push -uf origin main", "deny", FORCE_MAIN],
  ["git push -f origin master", "deny", FORCE_MAIN],
  ["git push -f origin HEAD:refs/heads/main", "deny", FORCE_MAIN],
  ["git push origin +HEAD:refs/heads/master", "deny", FORCE_MAIN],
  ['git push -f origin "main"', "deny", FORCE_MAIN],
  ["git -C /repo push --force origin main", "deny", FORCE_MAIN],
  ["echo ok && git push -f origin main", "deny", FORCE_MAIN],
  ["git push --force --force-with-lease origin main", "deny", FORCE_MAIN],
  ["git push --force-with-lease origin main", "force_ask", FORCE_PUSH],
  ["git push --force-with-lease=main:abc origin main", "force_ask", FORCE_PUSH],
  ["git push --force-if-includes origin main", "force_ask", FORCE_PUSH],
  ["git push --force origin feature/main-fix", "force_ask", FORCE_PUSH],
  ["git push --force-with-lease origin feat/a", "force_ask", FORCE_PUSH],
  ["git push origin +feat/a", "force_ask", FORCE_PUSH],
  ["git push -f", "force_ask", FORCE_PUSH],
  ["git push -f origin", "force_ask", FORCE_PUSH],
  ["git push origin main", null],
  ["git push origin feature/main-fix", null],
  ["git push -u origin feat/a", null],
  ["git push origin main:feature", null],

  ["git reset --hard HEAD~1", "deny", RESET_HARD],
  ["git  reset   --hard", "deny", RESET_HARD],
  ["git -C /repo reset --hard origin/main", "deny", RESET_HARD],
  ["git --no-pager reset --hard", "deny", RESET_HARD],
  ["git -p reset --hard", "deny", RESET_HARD],
  ["git --git-dir=/x/.git --work-tree=/x reset --hard", "deny", RESET_HARD],
  ["git --git-dir /x/.git reset --hard", "deny", RESET_HARD],
  ["git reset --har", "deny", RESET_HARD],
  ['git reset "--hard"', "deny", RESET_HARD],
  ['"git" reset --hard', "deny", RESET_HARD],
  ["git reset --ha\\rd", "deny", RESET_HARD],
  ["git.exe reset --hard", "deny", RESET_HARD],
  ['& "C:\\Program Files\\Git\\cmd\\git.exe" reset --hard', "deny", RESET_HARD],
  ["sudo git reset --hard", "deny", RESET_HARD],
  ["sudo -u root git reset --hard", "deny", RESET_HARD],
  ["command git reset --hard", "deny", RESET_HARD],
  ["exec git reset --hard", "deny", RESET_HARD],
  ["env GIT_TRACE=1 git reset --hard", "deny", RESET_HARD],
  ["FOO=1 BAR=2 git reset --hard", "deny", RESET_HARD],
  ["git status; git reset --hard", "deny", RESET_HARD],
  ["git status || git reset --hard", "deny", RESET_HARD],
  ["git status | git reset --hard", "deny", RESET_HARD],
  ["git status\ngit reset --hard", "deny", RESET_HARD],
  ["git status\r\ngit reset --hard", "deny", RESET_HARD],
  ["echo x & git reset --hard", "deny", RESET_HARD],
  ["(git reset --hard)", "deny", RESET_HARD],
  ["echo $(git reset --hard)", "deny", RESET_HARD],
  ["if true; then git reset --hard; fi", "deny", RESET_HARD],
  ['bash -c "git reset --hard"', "deny", RESET_HARD],
  ["bash -lc 'git reset --hard'", "deny", RESET_HARD],
  ['/bin/bash -c "git push -f origin main"', "deny", FORCE_MAIN],
  ["sh -c 'echo ok && git reset --hard'", "deny", RESET_HARD],
  ['bash -c "echo \\"x\\" && git reset --hard"', "deny", RESET_HARD],
  ['sudo bash -c "git reset --hard"', "deny", RESET_HARD],
  ['pwsh -Command "git reset --hard"', "deny", RESET_HARD],
  ['pwsh -NoProfile -Command "git reset --hard"', "deny", RESET_HARD],
  ['powershell.exe -NoProfile -c "git reset --hard"', "deny", RESET_HARD],
  ["pwsh -Command git reset --hard", "deny", RESET_HARD],
  ['cmd /c "git reset --hard"', "deny", RESET_HARD],
  ["cmd /c git reset --hard", "deny", RESET_HARD],
  ['cmd.exe /k "git reset --hard"', "deny", RESET_HARD],
  ['git -C "C:\\repo\\" reset --hard', "deny", RESET_HARD],
  ["echo \\'; git reset --hard; echo \\'", "deny", RESET_HARD],
  ["echo it\\'s fine", null],
  ["git reset --soft HEAD~1", null],
  ["git reset HEAD file.txt", null],
  ['echo "git reset --hard"', null],
  ["echo 'git reset --hard'", null],
  ['bash -c "echo git reset --hard"', null],
  ['pwsh -Command "echo git reset --hard"', null],
  ["git log --grep=force", null],
  ["git log --grep=--hard", null],
  ["git status", null],
  ["git", null],

  ["git clean -fdx", "force_ask", CLEAN_FORCE],
  ["git clean -d -f", "force_ask", CLEAN_FORCE],
  ["git clean --force -d", "force_ask", CLEAN_FORCE],
  ["git clean -fd", "force_ask", CLEAN_FORCE],
  ["git clean --f", "force_ask", CLEAN_FORCE],
  ["git -C /repo clean -df", "force_ask", CLEAN_FORCE],
  ["git clean -n", null],
  ["git clean -nd", null],

  ["rm -rf /", "deny", DELETE_ROOT],
  ["rm -fr /", "deny", DELETE_ROOT],
  ["rm -r -f /", "deny", DELETE_ROOT],
  ["rm -rf E:\\ && echo done", "deny", DELETE_ROOT],
  ["echo ok; rm -rf /", "deny", DELETE_ROOT],
  ["sudo rm -rf /", "deny", DELETE_ROOT],
  ['bash -c "rm -rf /"', "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force C:\\", "deny", DELETE_ROOT],
  ["Remove-Item -Force -Recurse C:\\", "deny", DELETE_ROOT],
  ["rm -rf ./build", null],
  ['echo "rm -rf /"', null],
  ['echo "Remove-Item -Recurse -Force C:\\"', null],

  ["rm -r /", "deny", DELETE_ROOT],
  ["rm -R /", "deny", DELETE_ROOT],
  ["rm --recursive /", "deny", DELETE_ROOT],
  ["rm --recursive --force /", "deny", DELETE_ROOT],
  ["rm -rvf /", "deny", DELETE_ROOT],
  ["rm -Rf /", "deny", DELETE_ROOT],
  ["rm -rf -- /", "deny", DELETE_ROOT],
  ["rm -rf --no-preserve-root /", "deny", DELETE_ROOT],
  ["rm -rf / --no-preserve-root", "deny", DELETE_ROOT],
  ["rm -rf build /", "deny", DELETE_ROOT],
  ["rm -rf /*", "deny", DELETE_ROOT],
  ['rm -rf "/"', "deny", DELETE_ROOT],
  ["rm -rf '/'", "deny", DELETE_ROOT],
  ["rm -rf ~", "deny", DELETE_ROOT],
  ["rm -rf ~/", "deny", DELETE_ROOT],
  ["rm -rf ~/*", "deny", DELETE_ROOT],
  ["rm -fR ~", "deny", DELETE_ROOT],
  ["rm -rf $HOME", "deny", DELETE_ROOT],
  ["rm -rf ${HOME}", "deny", DELETE_ROOT],
  ['rm -rf "$HOME"', "deny", DELETE_ROOT],
  ["rm -rf $HOME/", "deny", DELETE_ROOT],
  ['rm -rf "$HOME"/*', "deny", DELETE_ROOT],
  ["rm -rf *", "deny", DELETE_ROOT],
  ["rm -rf C:", "deny", DELETE_ROOT],
  ["rm -rf C:/", "deny", DELETE_ROOT],
  ["rm -rf C:\\", "deny", DELETE_ROOT],
  ["rm -rf C:\\*", "deny", DELETE_ROOT],
  ["/bin/rm -rf /", "deny", DELETE_ROOT],
  ["sudo rm -rf ~", "deny", DELETE_ROOT],
  ["env FOO=1 rm -r $HOME", "deny", DELETE_ROOT],
  ["echo x | xargs rm -rf /", "deny", DELETE_ROOT],
  ["find . -exec rm -rf ~ \\;", "deny", DELETE_ROOT],
  ['bash -c "rm -rf $HOME"', "deny", DELETE_ROOT],
  ['pwsh -Command "rm -rf ~"', "deny", DELETE_ROOT],
  ["cd /tmp && rm -rf /", "deny", DELETE_ROOT],
  ["rm /", "deny", DELETE_ROOT],

  ["rm -rf node_modules", null],
  ["rm -rf ~/project/tmp", null],
  ['rm -rf "$HOME/.cache/foo"', null],
  ["rm -rf $HOME/.cache", null],
  ["rm -rf /tmp/x", null],
  ["rm -rf C:\\Users\\x\\build", null],
  ["rm -rf *.o", null],
  ["rm -rf ./*", null],
  ["rm -f *", null],
  ["rm -f ./file.txt", null],
  ["rm file.txt", null],
  ["rm -rfz /tmp/x", null],
  ["rm -rf -- -x", null],
  ["rm -rf ~/{Downloads,tmp}", null],
  ['rm -rf "$HOME"/{a,b}', null],
  ['rm -rf "$(mktemp -d)/"', null],
  ['rm -rf "$(pwd)"/*', null],
  ["rm -rf $(pwd)/build", null],
  ["rm -rf ./build && echo /", null],
  ["echo rm -rf ~", null],
  ["ls /", null],

  ["Remove-Item -Recurse C:\\", "deny", DELETE_ROOT],
  ["Remove-Item -r C:\\", "deny", DELETE_ROOT],
  ["Remove-Item -rec -Force C:\\", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse:$true C:\\", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Path C:\\", "deny", DELETE_ROOT],
  ["Remove-Item -Path C:\\ -Recurse", "deny", DELETE_ROOT],
  ["Remove-Item -Path:C:\\ -Recurse", "deny", DELETE_ROOT],
  ["Remove-Item -LiteralPath C:\\ -Recurse", "deny", DELETE_ROOT],
  ["Remove-Item -lp C:\\ -r", "deny", DELETE_ROOT],
  ["Remove-Item -PSPath C:\\ -Recurse", "deny", DELETE_ROOT],
  ['Remove-Item -Recurse -Force -Path "C:\\"', "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force C:\\*", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force C:", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force C:/", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force /", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force ~", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force $HOME", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force $env:USERPROFILE", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force $env:HOME", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force $HOME\\*", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force *", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force -Path C:\\,D:\\", "deny", DELETE_ROOT],
  ["Remove-Item -Include *.tmp -Recurse -Force C:\\", "deny", DELETE_ROOT],
  ["remove-item -recurse -force c:\\", "deny", DELETE_ROOT],
  ["ri -r -fo C:\\", "deny", DELETE_ROOT],
  ["del -Recurse C:\\", "deny", DELETE_ROOT],
  ["erase -Recurse /", "deny", DELETE_ROOT],
  ["rmdir -Recurse ~", "deny", DELETE_ROOT],
  ["rd -r $HOME", "deny", DELETE_ROOT],
  ["Remove-Item C:\\ -Force", "deny", DELETE_ROOT],
  ["Remove-Item / -Force", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse:$false C:\\", "deny", DELETE_ROOT],
  ["Get-Item x | Remove-Item -Recurse -Force C:\\", "deny", DELETE_ROOT],
  ['pwsh -Command "Remove-Item -Recurse -Force ~"', "deny", DELETE_ROOT],
  ["if ($x) { Remove-Item -Recurse -Force C:\\ }", "deny", DELETE_ROOT],
  ["Remove-Item -Recurse -Force .\\dist", null],
  ["Remove-Item -Recurse -Force .\\dist\\*", null],
  ["Remove-Item -Path .\\dist -Recurse", null],
  ["Remove-Item -PSPath .\\dist -Recurse", null],
  ["Remove-Item -LiteralPath $HOME\\.cache -Recurse", null],
  ["Remove-Item -Recurse -Force ~\\.cache", null],
  ["Remove-Item -Recurse -Include * .\\dist", null],
  ["Remove-Item -Recurse -Exclude * .\\dist", null],
  ["Remove-Item -Recurse -Filter * .\\dist", null],
  ["Remove-Item -Recurse -Credential $c -Stream x .\\dist", null],
  ["Remove-Item -Recurse:$false $HOME", null],
  ["Remove-Item -Force .\\file.txt", null],
  ["Remove-Item -Recurse -Force C:\\Users\\x\\build", null],
  ["Remove-Item * -Force", null],
  ["Remove-Item -Recurse", null],
  ["Remove-Item -Path", null],
  ["Get-ChildItem C:\\", null],

  ["del /s C:\\*", "deny", DELETE_ROOT],
  ["del /s /q C:\\*", "deny", DELETE_ROOT],
  ["del /s/q C:\\*", "deny", DELETE_ROOT],
  ["del /s /q C:\\*.*", "deny", DELETE_ROOT],
  ["del /S /Q C:\\", "deny", DELETE_ROOT],
  ["erase /s C:\\*", "deny", DELETE_ROOT],
  ["rd /s /q C:\\", "deny", DELETE_ROOT],
  ["rmdir /s /q C:\\", "deny", DELETE_ROOT],
  ["rd /s /q C:", "deny", DELETE_ROOT],
  ["rd /s /q %USERPROFILE%", "deny", DELETE_ROOT],
  ["rmdir /S /Q %USERPROFILE%\\", "deny", DELETE_ROOT],
  ["rd /q /s C:\\", "deny", DELETE_ROOT],
  ["rd C:\\ /s /q", "deny", DELETE_ROOT],
  ['cmd /c "rd /s /q C:\\"', "deny", DELETE_ROOT],
  ["cmd /c rd /s /q C:\\", "deny", DELETE_ROOT],
  ["echo ok & rd /s /q C:\\", "deny", DELETE_ROOT],
  ["rd /s /q build", null],
  ["rd /s /q C:\\Users\\x\\build", null],
  ["rmdir /s /q %USERPROFILE%\\.cache", null],
  ["rd /s /q %TEMP%\\x", null],
  ["del /s *.tmp", null],
  ["del /s /q build\\*", null],
  ["del /q C:\\x\\*", null],
  ["del *.tmp", null],
  ["rd build", null],
  ["rd /s", null],

  ["node scripts/ignis-broker.mjs trust", "force_ask", TRUST],
  ['node "C:\\p\\scripts\\ignis-broker.mjs" trust --list', "force_ask", TRUST],
  ["node scripts/ignis-broker.mjs trust --revoke abc", "force_ask", TRUST],
  ["node ./ignis-broker.mjs trust", "force_ask", TRUST],
  ["node.exe scripts/ignis-broker.mjs trust", "force_ask", TRUST],
  ["node --no-warnings scripts/ignis-broker.mjs trust", "force_ask", TRUST],
  ["FOO=1 node scripts/ignis-broker.mjs trust", "force_ask", TRUST],
  ["sudo node scripts/ignis-broker.mjs trust", "force_ask", TRUST],
  ['bash -c "node scripts/ignis-broker.mjs trust"', "force_ask", TRUST],
  ["cd x && node scripts/ignis-broker.mjs trust", "force_ask", TRUST],
  ['node "$(pwd)/scripts/ignis-broker.mjs" trust', "force_ask", TRUST],
  ['node "$(pwd)/scripts/ignis-broker.mjs" trust --list', "force_ask", TRUST],
  ['node "$(git rev-parse --show-toplevel)/scripts/ignis-broker.mjs" trust', "force_ask", TRUST],
  ['node "`pwd`/scripts/ignis-broker.mjs" trust', "force_ask", TRUST],
  ['node "$ROOT/scripts/ignis-broker.mjs" trust', "force_ask", TRUST],
  ["node scripts/ignis-broker.mjs trust; rm -rf /", "deny", DELETE_ROOT],
  ["node scripts/ignis-broker.mjs status", null],
  ['node "$(pwd)/scripts/ignis-broker.mjs" status', null],
  ["node scripts/ignis-broker.mjs list trust", null],
  ["node scripts/ignis-broker.mjs", null],
  ["node scripts/other.mjs trust", null],
  ["node trust", null],
  ["echo node scripts/ignis-broker.mjs trust", null],
  ["cat scripts/ignis-broker.mjs trust", null],

  ["node scripts/ignis-update.mjs install", "force_ask", UPDATE_INSTALL],
  ['node "C:\\Program Files\\ignis swarm\\scripts\\ignis-update.mjs" install --json', "force_ask", UPDATE_INSTALL],
  ["node scripts/ignis-update.mjs --json install", "force_ask", UPDATE_INSTALL],
  ["node.exe scripts/ignis-update.mjs install", "force_ask", UPDATE_INSTALL],
  ["bash -c 'node scripts/ignis-update.mjs install'", "force_ask", UPDATE_INSTALL],
  ["node scripts/ignis-update.mjs INSTALL", "force_ask", UPDATE_INSTALL],
  ["node --no-warnings scripts/ignis-update.mjs install", "force_ask", UPDATE_INSTALL],
  ["FOO=1 node scripts/ignis-update.mjs install", "force_ask", UPDATE_INSTALL],
  ["sudo node scripts/ignis-update.mjs install", "force_ask", UPDATE_INSTALL],
  ["cd x && node scripts/ignis-update.mjs install", "force_ask", UPDATE_INSTALL],
  ["node scripts/ignis-update.mjs install; rm -rf /", "deny", DELETE_ROOT],
  ["node scripts/ignis-update.mjs status", null],
  ["node scripts/ignis-update.mjs check", null],
  ["node scripts/ignis-update.mjs snooze", null],
  ["node scripts/ignis-update.mjs skip 1.5.0", null],
  ["node scripts/ignis-update.mjs enable", null],
  ["node scripts/ignis-update.mjs disable", null],
  ["node scripts/ignis-update.mjs", null],
  ["node scripts/other.mjs install", null],
  ["echo node scripts/ignis-update.mjs install", null],

  ["bash -c -- 'git reset --hard'", "deny", RESET_HARD],
  ['sh -c -- "git push -f origin main"', "deny", FORCE_MAIN],
  ["bash -c -x 'git reset --hard'", "deny", RESET_HARD],
  ["bash -lc -- 'git reset --hard'", "deny", RESET_HARD],
  ["pwsh -Command -- git reset --hard", "deny", RESET_HARD],
  ["bash -c -- 'echo hello'", null],
  [`bash -c "--" 'git reset --hard'`, "deny", RESET_HARD],
  ["bash -c '-' 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c '-e' '--' 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c +x 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c -o pipefail 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c '-eo' 'pipefail' 'git reset --hard'", "deny", RESET_HARD],
  ["bash -co pipefail 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c -oO pipefail extglob 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c '-x; git reset --hard'", "deny", RESET_HARD],
  ["bash -c -o 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c +o interactive-comments 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c -Oo extglob interactive-comments 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -c +1 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -c '-e1' 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -c '--errexit' 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -c --noglob 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -c '--_errexit' 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -c +-rcs 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -c +- 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -1c 'git reset --hard'", "deny", RESET_HARD],
  ["zsh -c1 'git reset --hard'", "deny", RESET_HARD],
  ["echo 'git reset --hard' | bash -s -- -1c", "deny", RESET_HARD],
  ["echo 'git reset --hard' | bash -s x -1c", "deny", RESET_HARD],
  ["echo 'git reset --hard' | bash -s -- -c", "deny", RESET_HARD],
  ["bash -s -- -c <<< 'git reset --hard'", "deny", RESET_HARD],
  ["echo 'git reset --hard' | bash -s x -c", "deny", RESET_HARD],
  ["echo 'git reset --hard' | bash --norc -es x -c", "deny", RESET_HARD],
  ["echo 'git reset --hard' | zsh -1s x -c", "deny", RESET_HARD],
  ["echo 'git reset --hard' | bash --rcfile /dev/null -c 'cat'", null],
  ["echo 'git reset --hard' | bash -s -c 'cat'", null],
  ["echo 'git reset --hard' | bash -o pipefail -c 'cat'", null],
  ["zsh -c +- '-x' 'git reset --hard'", null],
  ["zsh -c --noglob true 'git reset --hard'", null],
  ["ksh -c --option pipefail 'git reset --hard'", "deny", RESET_HARD],
  ["ksh -c '--option=pipefail' 'git reset --hard'", "deny", RESET_HARD],
  ["bash -c -- '-x' 'git reset --hard'", null],
  ["bash -c - '-x' 'git reset --hard'", null],
  ["bash -c '-' '-x' 'git reset --hard'", null],
  ["bash -c 'echo hello' 'git reset --hard'", null],
  ["bash -c -o pipefail 'echo hello'", null],

  ["echo `git reset --hard`", "deny", RESET_HARD],
  ["`git reset --hard`", "deny", RESET_HARD],
  ["echo ok; `git push -f origin main`", "deny", FORCE_MAIN],
  ['echo "`git reset --hard`"', "deny", RESET_HARD],
  ["echo `echo ok` `git reset --hard`", "deny", RESET_HARD],
  ["echo `\ngit reset --hard\n`", "deny", RESET_HARD],
  ["git commit -m 'docs: `npm test`'", null],
  ["echo `date`", null],
  ['Write-Output "Step 1`n"; git push --force origin main', "deny", FORCE_MAIN],
  ['Write-Host "a`n"; git reset --hard; Write-Host "b`n"', "deny", RESET_HARD],
  ['Write-Host "a`t"; git reset --hard', "deny", RESET_HARD],
  ['Write-Host "done`n"', null],
  ['Write-Host "a`n"; Write-Host "git reset --hard"', null],
  ['Write-Host `"x; git reset --hard', "deny", RESET_HARD],
  ["Write-Host `'x; git push -f origin main", "deny", FORCE_MAIN],
  ['Write-Host "a`"b"; git reset --hard', "deny", RESET_HARD],
  ['Write-Host `"a`"; git reset --hard', "deny", RESET_HARD],
  ['Write-Host `"git reset --hard`"', null],
  ['Write-Host `"x`"; git status', null],
  ['cd "C:\\Users\\x"', null],
  ['& "C:\\Program Files\\Git\\cmd\\git.exe" status', null],

  ["git reset --hard&>out", "deny", RESET_HARD],
  ["git reset --hard&>>out", "deny", RESET_HARD],
  ["git reset --hard>out", "deny", RESET_HARD],
  ["git reset --hard 2>&1", "deny", RESET_HARD],
  ["git reset --hard >out 2>&1", "deny", RESET_HARD],
  ["git push -f origin main&>out", "deny", FORCE_MAIN],
  ["git commit -n&>out", "deny", NO_VERIFY],
  ["git status&>out", null],
  ["git status 2>&1", null],

  ['git commit -m"init"', null],
  ["git commit -minit", null],
  ["git commit -mdone", null],
  ["git commit -mn", null],
  ["git commit -amn", null],
  ["git commit -Fn", null],
  ["git commit -tn", null],
  ["git commit -Cn HEAD", null],
  ['git commit -m"fix bug" -n', "deny", NO_VERIFY],
  ["git commit -nminit", "deny", NO_VERIFY],
  ['git commit -nm"fix bug"', "deny", NO_VERIFY],
  ["git clean -efoo", null],
  ["git clean -fe x", "force_ask", CLEAN_FORCE],
  ["git clean -e x -n", null],
  ["git push -o ci.skip origin feat", null],
  ["git push -oforce origin feat", null],
  ["git push -fo ci.skip origin main", "deny", FORCE_MAIN],
  ["git push -o ci.skip -f origin main", "deny", FORCE_MAIN],

  ["timeout 5 git reset --hard", "deny", RESET_HARD],
  ["timeout 5s git push -f origin main", "deny", FORCE_MAIN],
  ["timeout -s KILL 5 git reset --hard", "deny", RESET_HARD],
  ["timeout -k 2 10 git reset --hard", "deny", RESET_HARD],
  ["timeout --signal KILL 5 git reset --hard", "deny", RESET_HARD],
  ["timeout 5 npm test", null],
  ["nice git reset --hard", "deny", RESET_HARD],
  ["nice -n 10 git push -f origin main", "deny", FORCE_MAIN],
  ["nice -10 git reset --hard", "deny", RESET_HARD],
  ["nohup git reset --hard", "deny", RESET_HARD],
  ["doas git reset --hard", "deny", RESET_HARD],
  ["doas -u root git reset --hard", "deny", RESET_HARD],
  ["xargs git reset --hard", "deny", RESET_HARD],
  ["echo x | xargs -I{} git reset --hard", "deny", RESET_HARD],
  ["echo x | xargs -I {} git reset --hard", "deny", RESET_HARD],
  ["echo x | xargs -n 1 -P 4 git push -f origin main", "deny", FORCE_MAIN],
  ["xargs -0 sh -c 'git reset --hard'", "deny", RESET_HARD],
  ["watch -n 5 git reset --hard", "deny", RESET_HARD],
  ["stdbuf -oL git reset --hard", "deny", RESET_HARD],
  ["stdbuf -o L git reset --hard", "deny", RESET_HARD],
  ["find . -name x -exec git reset --hard \\;", "deny", RESET_HARD],
  ["find . -name x -exec git reset --hard ';'", "deny", RESET_HARD],
  ["find . -execdir git reset --hard {} +", "deny", RESET_HARD],
  ["find . -ok git push -f origin main \\;", "deny", FORCE_MAIN],
  ["find . -exec rm -rf / \\;", "deny", DELETE_ROOT],
  ["find . -exec sh -c 'git reset --hard' \\;", "deny", RESET_HARD],
  ["find . -exec echo hi \\; -exec git reset --hard \\;", "deny", RESET_HARD],
  ["find . \\( -name a -o -name b \\) -exec git reset --hard \\;", "deny", RESET_HARD],
  ["find . -exec echo hi \\; -exec git status \\;", null],
  ["find . -name x -exec echo {} \\;", null],
  ["find . -name x -print", null],
  ["xargs echo", null],
  ["watch -n 5 date", null],

  ['echo "$(git reset --hard)"', "deny", RESET_HARD],
  ['echo "it\'s $(git reset --hard)"', "deny", RESET_HARD],
  ['echo "$(echo "$(git reset --hard)")"', "deny", RESET_HARD],
  ['echo "x $(echo ok) $(git push -f origin main) y"', "deny", FORCE_MAIN],
  ["git commit $(echo x) --no-verify", "deny", NO_VERIFY],
  ['echo "$(git status)"', null],
  ["echo '$(git reset --hard)'", null],
  ['git commit -m "$(cat <<\'EOF\'\nfix: avoid git reset --hard in docs\nEOF\n)"', null],
  ['git commit -m "$(cat <<\'EOF\'\ngit reset --hard is dangerous\nEOF\n)"', null],
  ['git commit -m "$(cat <<\'EOF\'\nfix: don\'t touch it (see #12)\nEOF\n)"', null],
  ['git commit -m "$(cat <<EOF\ngit reset --hard in docs\nEOF\n)"', null],
  ['git commit -m "$(cat <<-EOF\n\tgit reset --hard in docs\n\tEOF\n)"', null],
  ['git commit -m "$(cat <<"EOF"\ngit push -f origin main\nEOF\n)"', null],
  ['git commit -m "$(cat <<\'EOF\'\nwip\nEOF\n)" --no-verify', "deny", NO_VERIFY],
  ["cat <<EOF\ngit push -f origin main\nEOF", null],
  ["cat <<'EOF'\ngit push -f origin main\nEOF", null],
  ['cat <<"EOF"\ngit push -f origin main\nEOF', null],
  ["cat <<-EOF\n\tgit push -f origin main\n\tEOF", null],
  ["cat << 'EOF'\ngit reset --hard\nEOF", null],
  ["cat <<EOF\r\ngit reset --hard\r\nEOF\r\n", null],
  ["cat <<A <<B\none\nA\ngit reset --hard\nB", null],
  ["cat <<EOF\nx\nEOF\ngit reset --hard", "deny", RESET_HARD],
  ["cat <<EOF && git reset --hard\nx\nEOF", "deny", RESET_HARD],
  ["cat <<EOF\ngit reset --hard", "deny", RESET_HARD],
  ["echo $((1<<2))\ngit reset --hard", "deny", RESET_HARD],
  ["cat <<EOF\n$(git reset --hard)\nEOF", "deny", RESET_HARD],
  ["cat <<'EOF'\n$(git reset --hard)\nEOF", null],

  ["echo 'git reset --hard' | bash", "deny", RESET_HARD],
  ["echo 'hello' | bash", null],
  ["echo git reset --hard | sh", "deny", RESET_HARD],
  ['printf "%s\\n" "git push -f origin main" | sh', "deny", FORCE_MAIN],
  ["echo 'git reset --hard' | zsh -s", "deny", RESET_HARD],
  ["echo 'git reset --hard' | tee x | sh", "deny", RESET_HARD],
  ["echo 'git reset --hard' | pwsh", "deny", RESET_HARD],
  ["echo 'git reset --hard' | pwsh -NoProfile", "deny", RESET_HARD],
  ['echo "git reset --hard" | cmd', "deny", RESET_HARD],
  ["echo 'git reset --hard' | bash -c 'echo ok'", null],
  ["echo 'git reset --hard' | pwsh -File x.ps1", null],
  ['echo "git reset --hard" | cmd /c echo ok', null],
  ["echo 'git reset --hard' | cat", null],
  ["echo 'git reset --hard' > notes.txt", null],
  ["echo 'git reset --hard'; bash", null],
  ["echo 'git reset --hard' && bash", null],
  ["echo 'a' | cat | bash", null],
  ["iex 'git reset --hard'", "deny", RESET_HARD],
  ['Invoke-Expression "git reset --hard"', "deny", RESET_HARD],
  ["Invoke-Expression -Command 'git reset --hard'", "deny", RESET_HARD],
  ["'git reset --hard' | iex", "deny", RESET_HARD],
  ["iex 'echo ok'", null],
  ["bash <<< 'git push -f origin main'", "deny", FORCE_MAIN],
  ['bash <<< "git reset --hard"', "deny", RESET_HARD],
  ["bash <<< 'echo ok'", null],
  ["cat <<< 'git reset --hard'", null],
  ["bash <<'EOF'\ngit reset --hard\nEOF", "deny", RESET_HARD],
  ["bash <<'EOF'\necho ok\nEOF", null],
  ["cat <<EOF | bash\ngit reset --hard\nEOF", "deny", RESET_HARD],

  ["git push --mirror", "force_ask", MIRROR],
  ["git push --mirror origin", "force_ask", MIRROR],
  ["git push origin --mirror", "force_ask", MIRROR],
  ["git push origin --delete main", "deny", DELETE_MAIN],
  ["git push --delete origin main", "deny", DELETE_MAIN],
  ["git push origin -d master", "deny", DELETE_MAIN],
  ["git push origin :main", "deny", DELETE_MAIN],
  ["git push origin :refs/heads/master", "deny", DELETE_MAIN],
  ["git push origin --delete feature/x", null],
  ["git push origin -d feature/x", null],
  ["git push origin :feature/x", null],
  ["git push origin --delete main-fix", null],

  ["Get-ChildItem | ForEach-Object { git reset --hard }", "deny", RESET_HARD],
  ["& {git reset --hard}", "deny", RESET_HARD],
  ["& { git reset --hard}", "deny", RESET_HARD],
  ["Get-ChildItem | % {git reset --hard}", "deny", RESET_HARD],
  ["ForEach-Object -Process {git -C $_.FullName reset --hard}", "deny", RESET_HARD],
  ["if ($x) {git push -f origin main}", "deny", FORCE_MAIN],
  ["foreach ($d in $dirs) { Push-Location $d; git reset --hard}", "deny", RESET_HARD],
  ["function Reset-All {git reset --hard}", "deny", RESET_HARD],
  ['pwsh -Command "& {git reset --hard}"', "deny", RESET_HARD],
  ["$sb={git reset --hard}; & $sb", "deny", RESET_HARD],
  ["Get-ChildItem | ForEach-Object{ git reset --hard }", "deny", RESET_HARD],
  ["git log @{u}..HEAD", null],
  ["echo {a,b}", null],
  ["$h = @{a=1; b=2}", null],
  ["xargs -I {} git -C {} status", null],
  ["1..3 | ForEach-Object { git push --force origin main }", "deny", FORCE_MAIN],
  ["try { git reset --hard } catch { }", "deny", RESET_HARD],
  ["Invoke-Command { git reset --hard }", "deny", RESET_HARD],
  [". { git reset --hard }", "deny", RESET_HARD],
  ["$sb = { git reset --hard }; & $sb", "deny", RESET_HARD],
  ['powershell -c "Get-ChildItem | % { git reset --hard }"', "deny", RESET_HARD],
  ["if ($x) { git status } else { git reset --hard }", "deny", RESET_HARD],
  ["{ git reset --hard; }", "deny", RESET_HARD],
  ["{ git reset --hard;}", "deny", RESET_HARD],
  ["f() { git push -f origin main; }", "deny", FORCE_MAIN],
  ["git submodule foreach git reset --hard", "deny", RESET_HARD],
  ["git submodule foreach --recursive git reset --hard", "deny", RESET_HARD],
  ["git submodule foreach -q 'git reset --hard'", "deny", RESET_HARD],
  ["git submodule foreach --quiet --recursive git push -f origin main", "deny", FORCE_MAIN],
  ["git submodule --quiet foreach git commit -n -m x", "deny", NO_VERIFY],
  ['git -C /repo submodule foreach "git reset --hard"', "deny", RESET_HARD],
  ["git submodule foreach 'git clean -fdx'", "force_ask", CLEAN_FORCE],
  ["git submodule foreach --recursive git clean -fd", "force_ask", CLEAN_FORCE],
  ["git submodule foreach git status", null],
  ["git submodule foreach 'echo reset --hard'", null],
  ["git submodule update --init --recursive", null],
  ["git reset HEAD@{1}", null],
  ["git rev-parse @{u}", null],
  ["find . -name '*.tmp' -exec rm {} +", null],
  ["echo ${var}", null],
  ["$h = @{ a = 1 }", null],
  ["git log --format=%H -n 1", null],
  ["Get-ChildItem | ForEach-Object { Write-Host $_.Name }", null],

  ['git commit -m "Block \\`git push --force origin main\\`"', null],
  ['gh pr create --body "Stops \\`git reset --hard\\` from running"', null],
  ["cat <<EOF > a.md\nRun \\`git reset --hard\\` never\nEOF", null],
  ["cat <<EOF > a.md\nRun `git reset --hard` never\nEOF", "deny", RESET_HARD],
  ["git commit -m x ^\n--no-verify", "deny", NO_VERIFY],
  ["git commit -m x `\n--no-verify", "deny", NO_VERIFY],
  ["git reset ^\n--hard", "deny", RESET_HARD],
  ["find . -type d -exec git -C {} reset --hard \\;", "deny", RESET_HARD],
  ["find . -name .git -execdir git -C {} push -f origin main \\;", "deny", FORCE_MAIN],
  ["xargs -I{} git -C {} reset --hard", "deny", RESET_HARD],
  ["git -C {} reset --hard", "deny", RESET_HARD],
  ['sh -c "echo \\`git reset --hard\\`"', "deny", RESET_HARD],
  ['bash -c "x=\\$(git reset --hard)"', "deny", RESET_HARD],
  ['bash -c "echo \\$(git push -f origin main)"', "deny", FORCE_MAIN],

  ["git commit -m (Get-Content x) --no-verify", "deny", NO_VERIFY],
  ["git commit -m (Get-Content x) --no-veri", "deny", NO_VERIFY],
  ["git commit -m (Get-Content x) -n", "deny", NO_VERIFY],
  ["git commit -m (Get-Content x) -an", "deny", NO_VERIFY],
  ["git commit -m(Get-Content x) -n", "deny", NO_VERIFY],
  ["git commit -m (Get-Content x)--no-verify", "deny", NO_VERIFY],
  ["git commit -m (Get-Content x)-n", "deny", NO_VERIFY],
  ["git commit -m @(Get-Content x) --no-verify", "deny", NO_VERIFY],
  ["git commit -m ((Get-Content x) + (Get-Date).Year) -n", "deny", NO_VERIFY],
  ["git commit -m (Get-Content x).Replace('a', 'b') -n", "deny", NO_VERIFY],
  ["git commit -m (\n  Get-Content x\n) --no-verify", "deny", NO_VERIFY],
  ["git commit -m (Get-Content x) `\n--no-verify", "deny", NO_VERIFY],
  ["git commit -m (Get-Content x) -m (Get-Content y) -n", "deny", NO_VERIFY],
  ["sudo git commit -m (Get-Content x) -n", "deny", NO_VERIFY],
  ["if ($x) { git commit -m (Get-Content x) -n }", "deny", NO_VERIFY],
  ['pwsh -Command "git commit -m (Get-Content x) -n"', "deny", NO_VERIFY],
  ["git push origin (git branch --show-current) --no-verify", "deny", NO_VERIFY],
  ["git merge (Get-Content x) --no-verify", "deny", NO_VERIFY],
  ["git rebase (Get-Content x) --no-verify", "deny", NO_VERIFY],
  ["git cherry-pick (Get-Content x) --no-verify", "deny", NO_VERIFY],
  ["git -c core.hooksPath=x commit -m (Get-Content x)", "deny", HOOKS_PATH],
  ["git -C (Get-Location) -c core.hooksPath=x commit -m x", "deny", HOOKS_PATH],
  ["git -C (Get-Location) reset --hard", "deny", RESET_HARD],
  ["git -C (Get-Item x).FullName reset --hard", "deny", RESET_HARD],
  ["git reset (Get-Content x) --hard", "deny", RESET_HARD],
  ["git push (Get-Content x) main --force", "deny", FORCE_MAIN],
  ["git push (Get-Content x) +main", "deny", FORCE_MAIN],
  ["git push (Get-Content x) --delete main", "deny", DELETE_MAIN],
  ["git push (Get-Content x) :main", "deny", DELETE_MAIN],
  ["git commit -m (Get-Content x)", null],
  ["git commit -m (Get-Content x) -- -n", null],
  ["git commit -m (Get-Content x); Write-Output --no-verify", null],
  ["git log (Get-Content x) -n 1", null],

  ["git commit -m (git reset --hard)", "deny", RESET_HARD],
  ["git commit -m (Get-Content x; git reset --hard) y", "deny", RESET_HARD],
  ["git log (echo 'git reset --hard') | bash", "deny", RESET_HARD],
  ["git commit -m (Get-Content x) -m y; git reset --hard", "deny", RESET_HARD],
  ["git commit -m (Get-Content x)\ngit reset --hard", "deny", RESET_HARD],

  ["git commit -uno -m x", null],
  ["git commit -uno", null],
  ["git commit -uall", null],
  ["git commit -uall -m x", null],
  ["git commit -unormal", null],
  ["git commit -unormal -m x", null],
  ["git commit -auno -m x", null],
  ["git commit -un", null],
  ["git commit -un --no-verify", "deny", NO_VERIFY],
  ["git commit -uno -n", "deny", NO_VERIFY],
  ["git commit -u -n", "deny", NO_VERIFY],
  ["git commit -nuno", "deny", NO_VERIFY],
  ["git commit -anuno", "deny", NO_VERIFY],
  ["git commit -Skeyn -m x", null],
  ["git commit -S -n", "deny", NO_VERIFY],
  ["git commit -nSkey", "deny", NO_VERIFY],
  [`git reset "HEAD@"{1} --hard`, "deny", RESET_HARD],
  [`git reset HEAD@{1} --hard`, "deny", RESET_HARD],
  [`git commit -m "a$"{b --no-verify`, "deny", NO_VERIFY],
  ["git commit -U5 -m x", null],
  ["git commit -U5 -n", "deny", NO_VERIFY],
  ["git commit -nU5", "deny", NO_VERIFY],

  ["(cd x && git commit -m y)", null],
  ["(cd x && git commit -m y) && echo --no-verify", null],
  ["(cd x && git commit -m y --no-verify)", "deny", NO_VERIFY],
  ["f() { git commit -m y; }", null],
  ["f() { git commit -m y -n; }", "deny", NO_VERIFY],
  ["git() { command git reset --hard; }", "deny", RESET_HARD],
  ["a=(--no-verify)", null],
  ["a=(--no-verify); git commit -m x", null],
  ["if (true) then git reset --hard; fi", "deny", RESET_HARD],
  ["for ((i = 0; i < 3; i++)) do git reset --hard; done", "deny", RESET_HARD],
  ["case $x in (a) git reset --hard;; esac", "deny", RESET_HARD],

  ['git commit -m "see (x) --no-verify"', null],
  ["git commit -m 'see (x) --no-verify'", null],
  ['git commit -m "say \\"use (x) --no-verify\\" here"', null],
  ["git commit -m 'it'\\''s (x) --no-verify'", null],
  ['git commit -m "say `"x`" (y) --no-verify"', null],
  ['git commit -m "say `"use (x) --no-verify`" here"', null],
  ["git commit -F - <<'EOF'\nsee (x) --no-verify\nEOF", null],
  ["git commit -m $'don\\'t (yet) use --no-verify'", null],
  ['git commit -m "use \\`x\\`" -m "now (PowerShell) options such as -n are read"', null],
  ["git commit -m @'\nfix: we don't skip hooks (see ADR) with --no-verify\n'@", null],
  ['git commit -m "in C:\\"" (see ADR) --no-verify"', null],
  ["git commit -m x # see (y) --no-verify", null],
  ["git commit -m x #(y) --no-verify", null],
  ["git commit -m x # see (y\ngit reset --hard", "deny", RESET_HARD],
  ["# git commit -m (x) --no-verify", null],

  ["npm test", null],
  ["", null],
  ["   ", null],
];

for (const [command, decision, reason] of ROWS) {
  test(`evaluateCommand ${JSON.stringify(command)} is ${decision}`, () => {
    const result = evaluateCommand(command);
    if (decision === null) {
      assert.equal(result, null);
      return;
    }
    assert.ok(result, `expected ${decision}, got null`);
    assert.equal(result.decision, decision);
    assert.ok(
      result.reason.includes(reason),
      `reason ${JSON.stringify(result.reason)} should include ${JSON.stringify(reason)}`,
    );
  });
}

const WINDOWS = process.platform === "win32";
const FAKE_HOME = WINDOWS ? "C:\\Users\\fakeuser" : "/home/fakeuser";

function withFakeHome(home, run) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return run();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const ABSOLUTE_HOME_ROWS = [
  [`rm -rf ${FAKE_HOME}`, "deny"],
  [`rm -rf "${FAKE_HOME}"`, "deny"],
  [`rm -rf '${FAKE_HOME}'`, "deny"],
  [`rm -rf ${FAKE_HOME}/`, "deny"],
  [`rm -rf ${FAKE_HOME}/*`, "deny"],
  [`rm -rf ${FAKE_HOME}/project/build`, null],
  [`rm -rf ${FAKE_HOME}/.cache`, null],
  [`rm -rf ${FAKE_HOME}-backup`, null],
  [`rm -rf ${FAKE_HOME}2`, null],
  [`rm ${FAKE_HOME}`, null],
  [`Remove-Item -Recurse -Force ${FAKE_HOME}`, "deny"],
  [`Remove-Item -Recurse -Force -Path "${FAKE_HOME}"`, "deny"],
  [`Remove-Item -LiteralPath '${FAKE_HOME}' -Recurse`, "deny"],
  [`Remove-Item -Recurse -Force ${FAKE_HOME}/*`, "deny"],
  [`Remove-Item -Force ${FAKE_HOME}`, null],
  [`Remove-Item -Recurse -Force ${FAKE_HOME}/project/build`, null],
  [`Remove-Item -Recurse -Force ${FAKE_HOME}-backup`, null],
  [`rmdir /s /q ${FAKE_HOME}`, "deny"],
  [`rd /s /q "${FAKE_HOME}"`, "deny"],
  [`del /s /q ${FAKE_HOME}\\*`, "deny"],
  [`rmdir /s /q ${FAKE_HOME}\\.cache`, null],
  [`rmdir ${FAKE_HOME}`, null],
  [`rmdir /s /q ${FAKE_HOME}2`, null],
];

if (WINDOWS) {
  ABSOLUTE_HOME_ROWS.push(
    ["rm -rf C:\\Users\\fakeuser", "deny"],
    ["rm -rf C:\\Users\\fakeuser\\", "deny"],
    ["rm -rf C:\\Users\\fakeuser\\*", "deny"],
    ["rm -rf c:\\users\\FAKEUSER", "deny"],
    ["Remove-Item -Recurse -Force c:/users/fakeuser/", "deny"],
    ["rmdir /s /q c:\\users\\fakeuser\\", "deny"],
    ["rmdir /s /q C:\\Users\\fakeuser\\.cache", null],
    ["rmdir /s /q C:\\Users\\fakeuser2", null],
  );
}

for (const [command, decision] of ABSOLUTE_HOME_ROWS) {
  test(`evaluateCommand with the absolute home ${JSON.stringify(command)} is ${decision}`, () => {
    const result = withFakeHome(FAKE_HOME, () => evaluateCommand(command));
    if (decision === null) {
      assert.equal(result, null);
      return;
    }
    assert.ok(result, `expected ${decision}, got null`);
    assert.equal(result.decision, decision);
    assert.ok(result.reason.includes(DELETE_ROOT));
  });
}

const DENY_ON_WINDOWS = WINDOWS ? "deny" : null;
const HOME_ENDINGS = ["", "/", "/*", "/.", "/.*", "\\.", "\\.*", "*"];
const endingsOf = (home) => (home === "~" ? HOME_ENDINGS.filter((ending) => ending !== "*") : HOME_ENDINGS);
const SHELL_HOMES = [
  "~",
  "$HOME",
  "$USERPROFILE",
  "${HOME}",
  "${USERPROFILE}",
  "${HOME:?}",
  "${HOME:?message}",
  "${HOME?}",
  "${HOME:-/x}",
  "${USERPROFILE:?}",
  "${USERPROFILE:?message}",
  "${USERPROFILE?}",
  "${USERPROFILE:-/x}",
  FAKE_HOME,
];
const HOME_FOLDERS = ["/home", "/Users", "C:\\Users", "C:/Users", "d:\\users"];

const HOME_SPELLING_ROWS = [
  ...SHELL_HOMES.flatMap((home) => endingsOf(home).flatMap((ending) => [
    [`rm -rf ${home}${ending}`, "deny"],
    [`rm -rf "${home}"${ending}`, "deny"],
  ])),
  ...["~", "$HOME", "$env:USERPROFILE", FAKE_HOME].flatMap((home) => endingsOf(home).map((ending) => [`Remove-Item -Recurse -Force ${home}${ending}`, "deny"])),
  ...["%USERPROFILE%", FAKE_HOME].flatMap((home) => HOME_ENDINGS.map((ending) => [`rd /s /q ${home}${ending}`, "deny"])),
  ...HOME_FOLDERS.flatMap((folder) => ["", "/", "/*", "\\*"].flatMap((ending) => [
    [`rm -rf ${folder}${ending}`, "deny"],
    [`Remove-Item -Recurse -Force ${folder}${ending}`, "deny"],
    [`rd /s /q ${folder}${ending}`, "deny"],
  ])),
  ...["/c/Users/fakeuser", "/C/Users/fakeuser", "/c/users/FAKEUSER", "/c/Users", "/C/Users", "/c", "/C", "/d"].flatMap((folder) =>
    ["", "/", "/*"].map((ending) => [`rm -rf ${folder}${ending}`, DENY_ON_WINDOWS])),
  ["rm -rf /c/Users/fakeuser/.*", DENY_ON_WINDOWS],
  ["rm -rf /c/Users/fakeuser/.", DENY_ON_WINDOWS],
  ["rm -rf /c/Users/fakeuser*", DENY_ON_WINDOWS],
  ['rm -rf "/c/Users/fakeuser"', DENY_ON_WINDOWS],
  ['rm -rf "${HOME:?not set}"/*', "deny"],
  ['bash -c "rm -rf ${HOME:?}/*"', "deny"],

  ...[
    "setsid",
    "setsid -w",
    "ionice",
    "ionice -c 3",
    "ionice -c2 -n 7",
    "strace",
    "strace -f -e trace=file -o out.txt",
    "strace -s 200",
    "flock /tmp/lock",
    "flock -n -w 5 /tmp/lock",
    "chroot /mnt",
    "chroot --userspec=a:b /mnt",
    "ssh host",
    "ssh -t -p 22 -i key -o BatchMode=yes user@host",
    "sudo setsid",
  ].map((prefix) => [`${prefix} rm -rf /`, "deny"]),

  ['Remove-Item -Recurse -Force -Path:"C:\\"', "deny"],
  ["Remove-Item -Recurse -Force -Path:'C:\\'", "deny"],
  ['Remove-Item -Recurse -Force -LiteralPath:"$HOME"', "deny"],
  ['Remove-Item -LiteralPath:"$HOME\\*" -Recurse', "deny"],
  ['Remove-Item -Recurse -Path:"build","C:\\"', "deny"],
  ['Remove-Item -Recurse -Force "-Path:C:\\"', null],
  ["Remove-Item -Recurse -Force '-Path:C:\\'", null],
  ['Remove-Item -Recurse -Force -Path:"C:\\work\\x"', null],
  ['Remove-Item -Recurse -Force -Filter:"*" .\\dist', null],
  ['Remove-Item -Force -Path:"$HOME"', null],

  ['Remove-Item -Recurse -Exclude:"a,C:\\" .\\dist', null],

  ["rm -rf ~*", null],
  ["Remove-Item -Recurse -Force ~*", null],
  ["rm -rf ~\\*", "deny"],
  ["Remove-Item -Recurse -Force ~\\*", "deny"],
  ["rm -rf ~/.cache/x", null],
  ["rm -rf ~/.config", null],
  ["rm -rf ~\\.config", null],
  ["rm -rf $HOME/project/*", null],
  ["rm -rf $USERPROFILE/project/*", null],
  ["rm -rf ${HOME:?}/project/tmp", null],
  ['rm -rf "${USERPROFILE:?}/project/tmp"', null],
  ["rm -rf $HOMEBREW", null],
  ["rm -rf ${HOMEBREW:?}", null],
  ["rm -rf /home/fakeuser/project", null],
  ["rm -rf /Users/fakeuser/project", null],
  ["rm -rf C:\\Users\\fakeuser\\AppData\\Local\\Temp\\x", null],
  ["Remove-Item -Recurse -Force C:\\Users\\fakeuser\\AppData\\Local\\Temp\\x", null],
  ["rd /s /q C:\\Users\\fakeuser\\AppData\\Local\\Temp\\x", null],
  ["rd /s /q %USERPROFILE%\\.config", null],
  ["rm -rf /c/Users/fakeuser/project/node_modules", null],
  ["rm -rf /c/Users/fakeuser-backup", null],
  ["rm -rf /c/work/x", null],
  ["rm -rf /cache", null],
  [`rm -rf ${FAKE_HOME}-backup`, null],
  [`rm -rf ${FAKE_HOME}x/y`, null],
  [`rm -rf ${FAKE_HOME}/.config`, null],
  ["rm -rf /homes", null],
  ["rm -rf /Users2", null],
  ["rm -rf C:\\Users2", null],
  ["rm ~/.*", null],
  ["rm -f $USERPROFILE/*", null],
  ["rm /home", null],
  ["rm /c/Users/fakeuser", null],
  ["rm /c", null],
  ["Remove-Item -Force C:\\Users", null],
  ["rd C:\\Users", null],
  ["setsid npm test", null],
  ["ionice -c 3 npm test", null],
  ["strace -e trace=file ls /", null],
  ["ssh host ls /", null],
  ["ssh host", null],
  ["ssh", null],
  ["flock x git status", null],
  ["flock x", null],
  ["chroot /mnt ls /", null],
  ["echo rm -rf /c/Users/fakeuser", null],
  ['echo "rm -rf /home"', null],
  ['git commit -m "stop rm -rf ${HOME:?}/* and /c/Users"', null],
];

for (const [command, decision] of HOME_SPELLING_ROWS) {
  test(`evaluateCommand on a home or root spelling ${JSON.stringify(command)} is ${decision}`, () => {
    const result = withFakeHome(FAKE_HOME, () => evaluateCommand(command));
    if (decision === null) {
      assert.equal(result, null);
      return;
    }
    assert.ok(result, `expected ${decision}, got null`);
    assert.equal(result.decision, decision);
    assert.ok(result.reason.includes(DELETE_ROOT));
  });
}

const DENY_ELSEWHERE = WINDOWS ? null : "deny";
const DRIVE_HOME = "C:\\Users\\fakeuser";
const LOOSE_PATH_ROWS = [
  ...["/", "/home", "/Users", "~", "$HOME", "${HOME}", "$USERPROFILE", FAKE_HOME].flatMap((folder) =>
    ["/.", "/./", "/./*", "//.", "/.//", "/././.", "//./*", "///"].flatMap((ending) => [
      [`rm -rf ${folder}${ending}`, "deny"],
      [`rm -rf "${folder}${ending}"`, "deny"],
      [`Remove-Item -Recurse -Force ${folder}${ending}`, "deny"],
    ])),
  ...["C:", "C:\\Users", DRIVE_HOME, "%USERPROFILE%"].flatMap((folder) =>
    ["\\.", "\\.\\", "\\.\\*", "\\\\.", "\\.\\\\", "/./", "\\\\\\"].map((ending) => [`rd /s /q ${folder}${ending}`, folder === DRIVE_HOME ? DENY_ON_WINDOWS : "deny"])),
  ...["C:\\\\Users", "C:\\.\\Users", "C:\\\\.\\\\Users\\\\", "C:/.//Users"].flatMap((folder) => [
    [`Remove-Item -Recurse -Force ${folder}`, "deny"],
    [`Remove-Item -Recurse -Force -Path:${folder},build`, "deny"],
    [`rd /s /q ${folder}`, "deny"],
    [`rm -rf '${folder}'`, "deny"],
    [`rm -rf ${folder}/x/y`, null],
    [`rd /s /q ${folder}\\x\\y`, null],
  ]),
  ...["C:\\\\Users\\\\fakeuser", "C:\\Users\\.\\fakeuser\\.", "c://users/./FAKEUSER//", "/c//Users/./fakeuser", "/c/./Users", "/./c/Users", "/c//", "/c/."].map((folder) => [`rm -rf '${folder}'`, DENY_ON_WINDOWS]),
  ...["/home//fakeuser", "/home/./fakeuser", "/./home/fakeuser//", "///home//fakeuser/."].map((folder) => [`rm -rf ${folder}`, DENY_ELSEWHERE]),
  ["rm -rf ///home", "deny"],
  ["rm -rf /./home", "deny"],
  ["rm -rf //home", DENY_ELSEWHERE],
  ["rm -rf //home/", DENY_ELSEWHERE],
  ["rm -rf //c/Users", null],
  ["rm -rf //server/share", null],
  ["rm -rf '\\\\server\\share'", null],
  ["Remove-Item -Recurse -Force \\\\server\\share", null],
  ["Remove-Item -Recurse -Force \\\\server\\share\\.", null],
  ["rd /s /q \\\\server\\\\share\\", null],
  ["rm -rf //", "deny"],

  ["rm -rf /tmp//x", null],
  ["rm -rf /./tmp/x/.", null],
  ["rm -rf ~//project/./tmp", null],
  ["rm -rf ~/./.cache", null],
  ["rm -rf $HOME//.cache//", null],
  ["rm -rf /home//fakeuser/./project", null],
  [`rm -rf ${FAKE_HOME}//project/.`, null],
  ["rm -rf .//build/./x", null],
  ["rm -rf ./.", null],
  ["rm -rf .//*", null],
  ["rm -rf a/.//b", null],
  ["Remove-Item -Recurse -Force .\\\\dist\\.", null],
  ["rm -f ~/./x", null],
  ["rm ~//", null],
  ["echo rm -rf /./", null],

  ...["~root", "~some-user", "~_a.b1"].flatMap((home) => ["", "/", "/*", "//", "/.", "/./*", "/.*"].map((ending) => [`rm -rf ${home}${ending}`, "deny"])),
  ["sudo rm -r ~root", "deny"],
  ['bash -c "rm -rf ~root/"', "deny"],
  ["rm -rf ./a ~root", "deny"],
  ["rm -rf ~root/sub", null],
  ["rm -rf ~root//sub/.", null],
  ["rm -rf ~root*", null],
  ["rm -f ~root", null],
  ["rm -rf '~root'", null],
  ['rm -rf "~root/"', null],
  ["rm -rf ~+", null],
  ["rm -rf ~-", null],
  ["rm -rf ~+/", null],
  ["rm -rf ~-/*", null],
  ["rm -rf ~1", null],
  ["rm -rf ./~x", null],
  ["rm -rf ~/~x", null],
  ["rm -rf backup~", null],
  ["rm -rf x~root", null],
  ["Remove-Item -Recurse -Force ~name", null],
  ["rd /s /q ~name", null],
];

for (const [command, decision] of LOOSE_PATH_ROWS) {
  test(`evaluateCommand on a loosely written path ${JSON.stringify(command)} is ${decision}`, () => {
    const result = withFakeHome(FAKE_HOME, () => evaluateCommand(command));
    assert.equal(result?.decision ?? null, decision);
    if (decision !== null) assert.ok(result.reason.includes(DELETE_ROOT), result.reason);
  });
}

for (const command of [
  "ssh host <<EOF | bash\ngit reset --hard\nEOF",
  "flock x <<< 'git reset --hard' | bash",
  "ssh 'git reset --hard' | bash",
  "echo 'git reset --hard' | ssh host | bash",
  "ssh host git show 'git reset --hard' | bash",
  "flock x git show 'git reset --hard' | sh",
  "ssh host git show <<EOF | sh\ngit reset --hard\nEOF",
  "flock x git show <<'EOF' | bash\ngit reset --hard\nEOF",
  "ssh host bash gen.sh 'git reset --hard' | bash",
  "flock x sh gen.sh 'git reset --hard' | sh",
  "ssh host bash gen.sh <<'EOF' | sh\ngit reset --hard\nEOF",
  "setsid sh gen.sh <<EOF | bash\ngit reset --hard\nEOF",
]) {
  test(`evaluateCommand still reads what a prefixed segment pipes into a shell ${JSON.stringify(command)}`, () => {
    const result = evaluateCommand(command);
    assert.equal(result?.decision, "deny");
    assert.ok(result.reason.includes(RESET_HARD));
  });
}

for (const command of [
  "git log | cat",
  "git show HEAD:x.sh | bash",
  "ssh host git status | grep x",
  "ssh host git show HEAD:x.sh | bash",
  "flock x bash gen.sh | sh",
]) {
  test(`evaluateCommand allows the harmless pipe ${JSON.stringify(command)}`, () => {
    assert.equal(evaluateCommand(command), null);
  });
}

const CONTINUED_DELETIONS = [
  ...[
    "rm", "rm -r", "rm -R", "rm -f", "rm -rf", "rm -fr", "rm -r -f", "rm -r -v", "rm --recursive --force", "rm -rf ./a",
    "rmdir", "rmdir -p",
  ].flatMap((head) =>
    ["\n  ./build", "\n-f x", "\n\t./a \\\n\t./b"].map((next) => [`${head} \\${next}`, "deny", null]),
  ),
  ["rm \\\n  -rf \\\n\t./build", "deny", null],
  ["rm -rf \\\n  ./dist-1/ \\\n  node_modules/@scope/pkg \\\n  .cache/a_b.log\n", "deny", null],
  ...[
    "sudo rm -rf \\\n  ./build", "/usr/bin/rm -rf \\\n  ./build", "rm.exe -rf \\\n  ./build", "rm -rf ./build \\\n  && mkdir build",
    "rm -rf \\\n  ./build\nmkdir build", "rm -rf ./build \\\n", "bash -c 'rm -rf \\\n  ./build'", "bash <<'EOF'\nrm -rf \\\n  ./build\nEOF",
    "(cd x && rm -rf \\\n  ./build)", 'pwsh -c "rm -r \\\n./build"', "cd / && rm -rf \\\nhome", "rm -rf ./a \\\n; eval rm -rf /",
    "rm -rf \\\n/tmp/.\\\n./home", "rm -rf \\\n./x/.\\\n./y", "rm -rf \\\n///home", "rm -rf \\\n/./home", "rm -rf \\\n/tmp/build",
    "rm -rf \\\n/Us(ers)", "rm -rf \\\n.", "rm -rf \\\n./", "rm -rf \\\n=rm", "rm -rf \\\n../x", "rm -rf \\\na/../..",
  ].map((command) => [command, "deny", "deny"]),
  ["rm -r -i \\\n  ./build", null, null],
  ...["\r", "\u00a0", "\ufeff", "\v", "\f"].flatMap((mark) => [
    [`rm -rf \\\n  ./build${mark}`, "deny", "deny"],
    [`rm -rf \\\n  ./build${mark}\n`, "deny", "deny"],
  ]),
  ...["\r", "\u00a0", "\ufeff"].map((mark) => [`${mark}rm -rf \\\n  ./build`, "deny", "deny"]),
  [" \t\nrm -rf \\\n  ./build \t\n\n", "deny", null],

  ...["rm -rf", "rm -r", "sudo rm -rf", "/usr/bin/rm -rf"].flatMap((head) =>
    ["\n  /", "\r\n  /", "\n  /*", "\n  ~", "\r\n  $HOME", '\n  "$HOME"/*', "\n  ./a \\\n  ~/", "\n  C:\\"].map((next) => [
      `${head} \\${next}`,
      "deny",
      "deny",
    ]),
  ),
  ["rm -r \\\n-f /", "deny", "deny"],
  ...["rm -rf", "rmdir", "rmdir -p", "sudo rm -rf"].flatMap((head) =>
    ["echo \\\\\n", "# \\\n", "echo # \\\n", 'echo "\\\\\n"\n', "cat <<'EOF'\nx\\\nEOF\n"].map((before) => [
      `${before}${head} \\\n  /\ncat <<'EOF'\nok\nEOF`,
      "deny",
      "deny",
    ]),
  ),
  ["echo \\\\\nrm -rf \\\n  /", "deny", "deny"],
  ["# \\\nrm -rf \\\n  ~", "deny", "deny"],
  ["bash -c 'echo \\\\\nrm -rf \\\n  /'", "deny", "deny"],
  ["echo \\' && rm -rf \\\\\n\n", "deny", "deny"],
  ['Write-Host `"x; rm -rf \\\r`\n\n  x', "deny", "deny"],
  ["bash -c 'rm -rf \\\n  /'", "deny", "deny"],
  ...["/", "~", "$HOME"].flatMap((target) => [
    [`echo \\\r\nrm -rf \\\n${target}`, "deny", "deny"],
    [`bash -c 'echo \\\r\nrm -rf \\\n${target}'`, "deny", "deny"],
    [`rm -rf \\\n$(true)${target}`, "deny", "deny"],
    [`rm -rf \\\n\${NOPE}${target}`, "deny", "deny"],
    [`rm -rf \\\n{ ${target}`, "deny", "deny"],
    [`rm -rf \\\n} ${target}`, "deny", "deny"],
  ]),
  ...[
    "rm -rf ~root", "echo ~ | xargs rm -rf", "echo / | xargs rm -rf --no-preserve-root", "rm -rf $(echo /)", "rm -rf $HOME/..",
    "rm -rf /home/*/..", "rm -rf /home/x/..", "cd / && rm -rf *",
  ].map((head) => [`${head} \\\nfoo`, "deny", "deny"]),
  ["rm -rf --no-preserve-root \\\n{/,}", "deny", "deny"],
  ["rm -rf ./a 2>/dev/null \\\n  ./b", "deny", "deny"],
  ["2>/dev/null \\\nrm -rf \\\n/ ./a", "deny", "deny"],
  ["rm -rf \\\r\n  ./build", "deny", "deny"],
  ["rm -rf ./build \\\r\n\r\necho x", "deny", "deny"],

  ["rm -rf \\", "deny", "deny"],
  ["rm -rf \\ x", "deny", "deny"],
  ["rm -rf \\ \n  x", "deny", "deny"],
  ["rm -rf \\ \\\n  x", "deny", "deny"],
  ["rm -rf \\; echo x", "deny", "deny"],
  ["rm -rf \\\n  \\", "deny", "deny"],
  ["rm -rf \\\\\n  x", "deny", "deny"],
  ['rm -rf "\\"\n  x', "deny", "deny"],
  ["rm -rf /\\\n  x", "deny", "deny"],
  ["rm -rf C:\\\n  x", "deny", "deny"],
  ["rm -rf \\`\n\n  x", "deny", "deny"],
  ["rm -rf \\^\n\n  x", "deny", "deny"],
  ...["Remove-Item -Recurse", "ri -r", "del /s", "erase /s", "rd /s"].flatMap((head) =>
    ["", "\n  x", "\r\n  x"].map((next) => [`${head} \\${next}`, "deny", "deny"]),
  ),
];

for (const [command, onWindows, elsewhere] of CONTINUED_DELETIONS) {
  const decision = WINDOWS ? onWindows : elsewhere;
  test(`evaluateCommand on a deletion with a backslash at a line end ${JSON.stringify(command)} is ${decision}`, () => {
    const result = withFakeHome(FAKE_HOME, () => evaluateCommand(command));
    assert.equal(result?.decision ?? null, decision);
    if (decision !== null) assert.ok(result.reason.includes(DELETE_ROOT), result.reason);
  });
}

const REDIRECTIONS = [
  ">x", "> x", ">>x", ">> x", ">|x", ">| x", "<x", "< x", "<>x", "<> x", "2>x", "2> x", "2>/dev/null", "2>>x", "2>> x", "&>x", "&> x", "&>>x", "&>> x",
  ">&2", ">& x", "2>&1", "<&-", "2>&-", "<<<x", "<<< x", "0<<<x", "12>x", '>"a b"', "> 'a b'", '2>"a b"', ">a\\ b", ">a\\&b", ">$HOME/x", '>"$(date).log"', "<<<a\\ b",
];
const NAMED_FILE_NUMBERS = ["{fd}>x", "{fd}> x", "{fd}<x"];
const same = (command, plain) => assert.deepEqual(evaluateCommand(command), evaluateCommand(plain), command);

for (const redirection of [...REDIRECTIONS, ...NAMED_FILE_NUMBERS]) {
  test(`evaluateCommand reads the command behind the redirection ${JSON.stringify(redirection)}`, () => {
    for (const command of ["rm -rf /", "git reset --hard", "git push -f origin main", "git clean -fd", "git status", "rm -rf ./a"]) {
      for (const [before, after] of [
        ["", ""], ["sudo ", ""], ["env X=1 ", ""], ["X=1 ", ""], ["echo a | ", " | cat"], ["true && ", ""], ["true; ", ""], ["(", ")"], ["if ", "; then ls; fi"], ["echo $(", ")"], ['echo "$(', ')"'],
      ]) {
        same(`${before}${redirection} ${command}${after}`, command);
        same(`${before}${redirection} 2>&1 ${command}${after}`, command);
      }
      if (!redirection.includes("'")) same(`bash -c '${redirection} ${command}'`, command);
    }
    assert.equal(evaluateCommand(`${redirection} rm -rf /`)?.decision, "deny");
  });
}

for (const redirection of REDIRECTIONS) {
  test(`evaluateCommand reads past the redirection ${JSON.stringify(redirection)} between the words`, () => {
    for (const command of ["rm -rf /", "git reset --hard", "git push -f origin main", "git push origin feat", "rm -rf ./a"]) {
      const words = command.split(" ");
      for (let at = 1; at <= words.length; at += 1) {
        same([...words.slice(0, at), redirection, ...words.slice(at)].join(" "), command);
      }
    }
  });
}

for (const [command, decision] of [
  ["rm -rf ./a > /", "deny"],
  ["rm -rf ./a >/", "deny"],
  ["rm -rf ./a 2> ~", "deny"],
  ["rm -rf ./a > / ./b", "deny"],
  ["git push origin x 2>main", null],
  ["git push -f origin x > main", "deny"],
  ["git commit -m x > --no-verify", "deny"],
  ["echo 'git reset --hard' >| bash", "deny"],
  ["echo 'git reset --hard' > x | bash", "deny"],
  ["echo x > 'git reset --hard' | bash", "deny"],
  ["rm -rf 2>/dev/null /", "deny"],
  ["rm -rf ./a > x /", "deny"],
  ["rm -rf ./a 2>&1 /", "deny"],
  [">$(git reset --hard) ls", "deny"],
  ["ls > `git reset --hard`", "deny"],
  ["> x\nrm -rf /", "deny"],
  [">\nrm -rf /", "deny"],
  [">; rm -rf /", "deny"],
  [">& rm -rf /", null],
  [">&& rm -rf /", "deny"],
  ["rm -rf \\> /", "deny"],
  ["rm -rf \\\\> x /", "deny"],
  ["rm -rf '>' /", "deny"],
  ['rm -rf ">" /', "deny"],
  ['rm -rf "2">x /', "deny"],

  ["> >(tee log) rm -rf /", "deny"],
  ["< <(echo x) rm -rf /", "deny"],
  ["cat <(git reset --hard)", "deny"],
  ["ls > >(git reset --hard)", "deny"],
  ["cat <(echo ok) > x", null],
  ["2>x bash <<'EOF'\ngit reset --hard\nEOF", "deny"],
  ["bash 2>x <<< 'git reset --hard'", "deny"],
  ["<<< 'git reset --hard' bash", "deny"],
  ["bash <<<git\\ reset\\ --hard", "deny"],
  ["<<EOF rm -rf /\nx\nEOF", "deny"],
  ["0<<EOF rm -rf /\nx\nEOF", "deny"],
  ["<<\\EOF rm -rf /\nx\nEOF", "deny"],

  ["*>x git reset --hard", "deny"],
  ["*> $null Remove-Item -Recurse -Force C:\\", "deny"],
  ["Remove-Item -Recurse -Force 2>$null C:\\", "deny"],
  ["Remove-Item -Recurse -Force *>x", "deny"],
  ["Remove-Item -Recurse -Force `> C:\\", "deny"],
  ["Remove-Item -Recurse <##> C:\\", "deny"],
  ["git reset > (Join-Path a b) --hard", "deny"],
  ["Remove-Item -Recurse .\\a > C:\\", "deny"],
  [">nul rd /s /q C:\\", "deny"],
  ["rd /s /q 2>nul C:\\", "deny"],
  ["rd /s /q ^> C:\\", "deny"],
  ["rd /s /q ^^> x C:\\", "deny"],
  ["rd /s /q build >nul 2>&1", null],
  ["cmd /c \">nul rd /s /q C:\\\"", "deny"],

  ["Remove-Item -Recurse .\\a> C:\\", "deny"],
  ["Remove-Item -Recurse -Force build> C:\\", "deny"],
  ["Remove-Item -Recurse .\\a>> C:\\", "deny"],
  ["Remove-Item -Recurse .\\a< C:\\", "deny"],
  ["Remove-Item -Recurse .\\a 12> C:\\", "deny"],
  ["Remove-Item -Recurse .\\a 0> C:\\", "deny"],
  ["Remove-Item -Recurse .\\a 2< C:\\", "deny"],
  ["Remove-Item -Recurse 'a'b> C:\\", "deny"],
  ["Remove-Item -Recurse a'b'> C:\\", "deny"],
  ["Remove-Item -Recurse $x> C:\\", "deny"],
  ["Remove-Item -Recurse a`b> C:\\", "deny"],
  ["Remove-Item -Recurse .\\a<<b C:\\", "deny"],
  ["rm -r a> ~", "deny"],
  ["rm -rf ./a> /", "deny"],
  ["git reset HEAD> --hard", "deny"],
  ["git push origin feat> +main", "deny"],
  ["git commit -m x> --no-verify", "deny"],
  ["git push -f origin feat> main", "deny"],
  ["Remove-Item -Recurse 'a'> C:\\", "deny"],
  ["Remove-Item -Recurse .\\a 6> C:\\", "deny"],
  ["Remove-Item -Recurse .\\a *> C:\\", "deny"],

  ["rm -rf >&2<<EOF /\nx\nEOF", "deny"],
  ["rm -rf 2>&1<<EOF /\nx\nEOF", "deny"],
  ["rm -rf <&0<<EOF /\nx\nEOF", "deny"],
  ["git reset >&2<<EOF --hard\nx\nEOF", "deny"],
  ["git commit -m x >&2<<EOF --no-verify\nx\nEOF", "deny"],
  ["git push origin >&2<<EOF +main\nx\nEOF", "deny"],
  ["bash 2>&1<<EOF -c 'git reset --hard'\nx\nEOF", "deny"],
  [">&2<<EOF rm -rf /\nx\nEOF", "deny"],

  ["# see <# here\nRemove-Item -Recurse -Path `\n  C:\\", "deny"],
  ["# <#\ngit reset (Join-Path a b) --hard", "deny"],
  ["Remove-Item -Recurse x#<# `\nC:\\", "deny"],
  ["Remove-Item -Recurse .\\a 2>&1# <# x\nRemove-Item -Recurse `\nC:\\", "deny"],
  ["@'\nit's <# 'a\n'@ | Set-Content x\nRemove-Item -Recurse `\nC:\\", "deny"],
  ["@'\nit's <# ' #>\n'@ | Set-Content x\nRemove-Item -Recurse `\nC:\\", "deny"],
  ["Remove-Item -Recurse a,<#x#>C:\\", "deny"],
  ["Remove-Item -Recurse -Path:<#x#>C:\\", "deny"],
  ["Remove-Item -Recurse 2>&1<#x#> C:\\", "deny"],

  ["2>&-rm -rf /", "deny"],
  ["<&-rm -rf /", "deny"],
  ["rm -rf 2>&-/", "deny"],
  ["<<EOF; rm -rf /\nx\nEOF", "deny"],

  ["echo a -> b", null],
  ["echo a => b", null],
  ["echo 'a -> b' \"c => d\"", null],
  ["git commit -m 'a -> main' -m \"b => c\"", null],
  ["node -e 'x => x > 1'", null],
  ["$a | ForEach-Object { $_ -> 1 }", null],
  ["[[ $a > $b ]] && ls", null],
  ["echo $((a > b)) $((1<<2))", null],

  ["cat >notes.md<<'EOF'\ngit reset --hard\nEOF", null],
  ["cat<<EOF\ngit reset --hard\nEOF", null],
  ["tee x.md<<EOF\ngit push -f origin main\nEOF", null],
  ["git commit -F-<<'EOF'\ngit commit --no-verify is blocked\nEOF", null],
  ["cat>x.sh<<EOF\ngit clean -fd\nEOF", null],
  ["make 2>&1 | tee log", null],
  ["git log a..b>out", null],
  ["git diff HEAD^>x", null],
  ["echo hi >&2", null],
  ["diff <(ls a) <(ls b)", null],
  ["rm -rf ./build> /dev/null 2>&1", null],
  ["npm test > out.txt 2>&1 && git status", null],
  ["Remove-Item -Recurse <#\"x\"#>C:\\", "deny"],
  ["Remove-Item -Recurse <#a<b#>C:\\", "deny"],
  ["rm -r <#\"x\"#>/", "deny"],
  ["git reset <#\"x\"#>--hard", "deny"],
  ["git push origin <#'x'#>+main", "deny"],
  ["git commit -m x <#'y'#>--no-verify", "deny"],
  ["Remove-Item -Recurse `\n 'a'2>&1 C:\\", "deny"],
  ["git reset (Join-Path a b) \"x\"2>&1 --hard", "deny"],
  ["git push origin (x) 'feat'2>&1 +main", "deny"],
  ["git clean -n> -f", "force_ask"],
  ["git push origin x > -f", "force_ask"],
]) {
  test(`evaluateCommand with a redirection ${JSON.stringify(command)} is ${decision}`, () => {
    assert.equal(evaluateCommand(command)?.decision ?? null, decision);
  });
}

const WRAPPERS = [
  "eval", "eval --", "command eval", "builtin eval", "builtin command", "chroot --userspec X /mnt", "chroot --groups X /mnt", "chroot -u X /mnt", "chroot -g X /mnt", "chroot -G X /mnt", "chroot -u X -g Y /mnt", "coproc", "coproc NAME while",
  "env --unset X", "env --unset=X", "env --chdir DIR", "env --chdir=DIR", "env -iu X", "env -i0u X", "env -iC DIR", "env -a name", "env --argv0 name",
  "env -P DIR", "env -uS", "env -iS", "env --split-string", "env -\\iS", "env --split-\\string", "env -S 'env -u' ''", "env -S '-u X'", "env --split-string='-i A=1'", "env -S'-iu X'",
  "exec -a name", "exec -ca name", "exec -cla name", "exec -c",
  "sudo --user X", "sudo --user=X", "sudo --group X", "sudo --chdir X", "sudo --host X", "sudo --prompt X", "sudo --chroot X", "sudo --role X", "sudo --type X",
  "sudo --other-user X", "sudo --close-from 3", "sudo --command-timeout 5", "sudo -n --user X --group Y", "sudo -r X", "sudo -t X", "sudo -nu X", "sudo -nEu X -g Y", "sudo -nuX",
  "doas --user X", "doas -nu X", "doas -a X",
  "timeout -vk 2 5", "timeout -vs KILL 5", "xargs -rn 1", "xargs -0I {}", "xargs -rn1", "watch -tn 5", "ionice -tc 3", "strace -fo out.txt", "flock -nw 5 /tmp/lock", "ssh -tp 22 host",
  "A+=x", "A[1]=x", "A[1]+=x", "A[$i]=x B+=y", "env A+=x", "exec -a name sudo -nu X env --unset Y",
];

for (const wrapper of WRAPPERS) {
  test(`evaluateCommand reads the command behind ${JSON.stringify(wrapper)}`, () => {
    for (const command of [
      "rm -rf /", "git reset --hard", "git push -f origin main", "git clean -fd", "rm -rf ./a", "git status", "git push origin main", "echo git reset --hard", "ls /",
    ]) {
      same(`${wrapper} ${command}`, command);
      same(`true && ${wrapper} ${command} | cat`, command);
      same(`${wrapper} ${command} 2>&1`, command);
      same(`2>x ${wrapper} ${command}`, command);
    }
    assert.equal(evaluateCommand(`${wrapper} rm -rf /`)?.decision, "deny");
  });
}

for (const [command, plain] of [
  ["eval 'rm -rf /'", "rm -rf /"],
  ['eval "git reset --hard"', "git reset --hard"],
  ["eval 'echo ok; git reset' --hard", "git reset --hard"],
  ["eval git 'push -f' origin main", "git push -f origin main"],
  ["eval \"eval 'rm -rf /'\"", "rm -rf /"],
  ["bash -c \"eval 'rm -rf /'\"", "rm -rf /"],
  ["eval \"bash -c 'git reset --hard'\"", "git reset --hard"],
  ["sudo --user X bash -c 'git reset --hard'", "git reset --hard"],
  ["env -iu X bash -c 'git reset --hard'", "git reset --hard"],
  ["env -i -S 'git reset' --hard", "git reset --hard"],
  ["env -S git reset --hard", "git reset --hard"],
  ["eval 'ls /'", "ls /"],
  ["eval \"echo 'rm -rf /'\"", "echo 'rm -rf /'"],
  ['eval "$(ssh-agent -s)"', "ls"],
  ["eval", "ls"],
  ["env -S 'rm -rf /'", "rm -rf /"],
  ["env -S 'rm -rf' /", "rm -rf /"],
  ["env -S'git reset' --hard", "git reset --hard"],
  ["env -iS 'git reset --hard'", "git reset --hard"],
  ["env --split-string='git reset --hard'", "git reset --hard"],
  ["env --split-string 'git push' -f origin main", "git push -f origin main"],
  ["env --split-string= rm -rf /", "rm -rf /"],
  ["env -S 'bash -c' 'git reset --hard'", "git reset --hard"],
  ["env -S 'env -S \"git reset\"' --hard", "git reset --hard"],
  ["env -S 'git status'", "git status"],
  ["env -S 'echo' 'git reset --hard'", "echo 'git reset --hard'"],
  ["env -S", "ls"],
  ["env -uS 'rm -rf /'", "ls"],
  ["env -S 'git -C' '' reset --hard", "git reset --hard"],
  ["env -S 'exec -a' '' rm -rf /", "rm -rf /"],
  ["env -S 'sudo -p' '' rm -rf /", "rm -rf /"],
  ["env -S 'rm -rf' ~root", "rm -rf ~root"],
  ["env -S 'rm -rf' '~root'", "ls"],
  ["env -S 'rm -rf' $HOME", "rm -rf $HOME"],
  ["env -S 'rm -rf' 'C:\\'", "rm -rf 'C:\\'"],
  ["env -S 'rm -rf' \"$(mktemp -d)/\"", "ls"],
  ["env -S 'git -C' \"$(pwd)\" reset --hard", "git reset --hard"],
  ["env -S 'bash -c' \"echo 'a'; git reset --hard\"", "git reset --hard"],
  ["env -S 'bash -c' \"echo 'a; git reset --hard'\"", "ls"],
  ["env -S 'git commit -m' 'docs: avoid `git reset --hard`'", "ls"],
  ["env -S 'echo' '$(git reset --hard)'", "ls"],
  ["env -S 'echo' 'a; git reset --hard'", "ls"],
  ["env -S 'echo' \"it's a; git reset --hard\"", "ls"],
  ["env -S 'echo' 'say \"a; git reset --hard\"'", "ls"],
  ["env -\\S 'rm -rf /'", "rm -rf /"],
  ["env -\\S'git reset' --hard", "git reset --hard"],
  ["env --split-\\string='rm -rf /'", "rm -rf /"],
  ["env -S'rm -rf C:\\Users'", "rm -rf C:\\Users"],
  ["env -\\S'rm -rf C:\\Users'", "rm -rf C:\\Users"],
  ["env --split-\\string='rm -rf C:\\Users'", "rm -rf C:\\Users"],
  ["env -S'rm -rf C:\\Users\\x\\build'", "ls"],
  ["git commit -m x # see (-S 'git reset --hard')", "ls"],
  ["echo (-S 'git reset --hard')", "ls"],
  ["echo (--split-string='git reset --hard')", "ls"],
  ["env A=1 -S 'git reset --hard'", "ls"],
  ["timeout 5 -S 'git reset --hard'", "ls"],
  ["builtin exec -a name rm -rf /", "rm -rf /"],
  ["builtin echo 'rm -rf /'", "ls"],
  ["env -S 'env -u' '' rm -rf /", "rm -rf /"],
  ["env -\\iS 'rm -rf /'", "rm -rf /"],
  ["env --split-\\string 'git reset --hard'", "git reset --hard"],
  ["env -S 'bash -c' \\-- 'git reset --hard'", "git reset --hard"],
  ["env -S 'bash -c' \\-e 'git reset --hard'", "git reset --hard"],
  ["env -S 'bash -c' \"--\" 'git reset --hard'", "bash -c \"--\" 'git reset --hard'"],
  ["env -S 'git submodule foreach' \\--quiet 'rm -rf /'", "rm -rf /"],
  ...["-Path:C:\\", "-Path:$HOME", "-Path:'C:\\'", '-Path:"$HOME"'].flatMap((target) => [
    [`env -S 'Remove-Item -Recurse' ${target}`, "rm -rf /"],
    [`env -S 'rm -Recurse' ${target}`, "rm -rf /"],
  ]),
  ["env -S 'Remove-Item -Recurse' '-Path:C:\\'", "ls"],
  ["env -S 'find' . -exec rm -rf / ';'", "rm -rf /"],
  ["env -S 'find' . -exec rm -rf / \\;", "rm -rf /"],
  ["env -S'rm -rf / /git'", "rm -rf /"],
  ["env --split-string='rm -rf / /home/git'", "rm -rf /"],
  ["env -S'git -c core.hooksPath=/dev/null -C /repo/git' commit -m x", "git -c core.hooksPath=/dev/null commit -m x"],
  ["env -S'git push --force /repo/git' main", "git push --force origin main"],
  ["env --split-string=/usr/bin/git reset --hard", "git reset --hard"],
  ["env --split-string=/usr/bin/git commit -m (Get-Content x) -n", "git commit -n"],
  ["env -S'echo /rm' -rf /", "ls"],
  ["env -S'echo /git' reset --hard", "ls"],
  ["env --split-string='echo /git' reset --hard", "ls"],
  ["env -S'echo /iex' 'git reset --hard'", "ls"],
  ["env -S'echo /node' ignis-broker.mjs trust", "ls"],
  ["echo 'git reset --hard' | env -S'echo /bash'", "ls"],
  ["echo 'git reset --hard' | env --split-string=/bin/bash", "git reset --hard"],
  ["echo 'git reset --hard' | env -S 'bash'", "git reset --hard"],
  ["echo 'git reset --hard' | env -S 'bash -s' x", "git reset --hard"],
  ["echo 'git reset --hard' | env -S 'bash -c' 'echo ok'", "ls"],
  ["echo 'git reset --hard' | env -S 'cat' | sh", "git reset --hard"],
  ["env -S 'bash' <<< 'git reset --hard'", "git reset --hard"],
  ["env -S 'bash' <<'EOF'\ngit reset --hard\nEOF", "git reset --hard"],
  ["env -S 'cat' <<'EOF'\ngit reset --hard\nEOF", "ls"],
  ["env -S 'cat' <<'EOF' | bash\ngit reset --hard\nEOF", "git reset --hard"],
  ["env -S env -S 'git reset' --hard", "git reset --hard"],
  ["env -S '' git reset --hard", "git reset --hard"],
  ["env -S 'echo' 'it'\\''s \"a\"; git reset --hard'", "echo 'it'\\''s \"a\"; git reset --hard'"],
  ["env -S 'echo' \\-- \\`x\\` '`git reset --hard`'", "ls"],
  ["coproc { rm -rf /; }", "rm -rf /"],
  ["coproc NAME { rm -rf /; }", "rm -rf /"],
  ["coproc NAME (rm -rf /)", "rm -rf /"],
  ["coproc NAME if git reset --hard; then ls; fi", "git reset --hard"],
  ["coproc NAME until git reset --hard; do ls; done", "git reset --hard"],
  ["coproc NAME { git status; }", "git status"],
  ["echo 'git reset --hard' | exec -a name bash", "git reset --hard"],
  ["echo 'git reset --hard' | env --unset X sh", "git reset --hard"],
  ["env --unset X git commit -m (Get-Content x) -n", "git commit -n"],
  ["exec -a", "ls"],
  ["sudo --user", "ls"],
  ["sudo -nu", "ls"],
]) {
  test(`evaluateCommand judges ${JSON.stringify(command)} like ${JSON.stringify(plain)}`, () => {
    same(command, plain);
  });
}

for (const command of [
  "sudo --user rm -rf /", "sudo -nu rm -rf /", "exec -a rm -rf /", "env -iu rm -rf /", "env --unset git reset --hard", "A[1]=/rm -rf /", "exec -a git push -f origin main", "env -S echo git reset --hard",
  "env -S 'find .' '-exec' rm -rf / ';'", "env -S'echo /find' -exec rm -rf / ';'",
]) {
  test(`evaluateCommand still denies ${JSON.stringify(command)}`, () => {
    assert.equal(evaluateCommand(command)?.decision, "deny");
  });
}

for (const [label, command, decision] of [
  ["one long pipe", "env -S x | ".repeat(40_000) + "ls", "force_ask"],
  ["many words after it", `env -S 'echo x'${" y".repeat(50_000)}`, null],
  ["itself many times", `${"env -S ".repeat(20_000)}ls`, "force_ask"],
]) {
  test(`evaluateCommand stays within its limits on env -S with ${label}`, () => {
    const started = performance.now();
    assert.equal(evaluateCommand(command)?.decision ?? null, decision);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 10_000, `took ${elapsed} ms`);
  });
}

test("evaluateCommand reads a Windows home that is written as a Git Bash path", { skip: !WINDOWS }, () => {
  for (const target of ["/c/Users/fakeuser", "/c/Users/fakeuser/*", "C:\\Users\\fakeuser"]) {
    assert.equal(withFakeHome("/c/Users/fakeuser", () => evaluateCommand(`rm -rf ${target}`))?.decision, "deny", target);
  }
});

test("evaluateCommand keeps the folder above a home outside the usual places an ordinary path", () => {
  const home = WINDOWS ? "C:\\work\\run\\home" : "/work/run/home";
  assert.equal(withFakeHome(home, () => evaluateCommand(`rm -rf ${path.dirname(home)}`)), null);
});

for (const [label, target] of [
  ["separators after the home", `${FAKE_HOME}${"/".repeat(100_000)}x`],
  ["separators after a home variable", `$HOME${"/".repeat(100_000)}x`],
  ["separators after a folder of homes", `/home${"/".repeat(100_000)}x`],
  ["separators after a drive", `/c${"/".repeat(100_000)}x`],
  ["separators only", `"x${"/".repeat(100_000)}x"`],
  ["steps that stay in place", `"x${"/.".repeat(50_000)}/x"`],
  ["spaces before it", `${" ".repeat(100_000)}x`],
  ["tabs and spaces inside", `x${" \t".repeat(50_000)}y`],
  ["dots and letters", `${"a.".repeat(50_000)}x`],
  ["an unclosed home variable", `"\${HOME:?${"a".repeat(100_000)}"`],
]) {
  test(`evaluateCommand is quick on a long argument with ${label}`, () => {
    const started = performance.now();
    assert.equal(withFakeHome(FAKE_HOME, () => evaluateCommand(`rm -rf ${target}`)), null);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  });
}

test("evaluateCommand is quick on a deletion continued over many lines", () => {
  for (const [command, onWindows, elsewhere] of [
    [`rm -rf x${" \\\n".repeat(33_000)}y`, "deny", null],
    [`rm -rf x${" \\\n".repeat(33_000)}/`, "deny", "deny"],
    [`rm -rf \\\n x${" \n".repeat(50_000)}y`, "deny", "deny"],
  ]) {
    const started = performance.now();
    assert.equal(evaluateCommand(command)?.decision ?? null, WINDOWS ? onWindows : elsewhere);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  }
});

for (const [label, command, decision] of [
  ["many here-strings after nested split strings", `${"env -S ".repeat(8)}ls${"<<<a".repeat(50_000)}`, "force_ask"],
  ["many here-documents after nested split strings", `${"env -S ".repeat(8)}ls${" <<'a'".repeat(30_000)}`, "force_ask"],
  ["a long here-document after a split string", `env -S 'cat' <<EOF\n${"a".repeat(150_000)}\nEOF`, null],
]) {
  test(`evaluateCommand is quick on ${label}`, () => {
    const started = performance.now();
    assert.equal(evaluateCommand(command)?.decision ?? null, decision);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  });
}

test("evaluateCommand does not treat an empty home as a deletion target", () => {
  assert.equal(withFakeHome("", () => evaluateCommand("rm -rf build")), null);
});

for (const [label, input] of [["undefined", undefined], ["null", null], ["a number", 42], ["an object", {}], ["an array", []]]) {
  test(`evaluateCommand ignores ${label} as input`, () => {
    assert.equal(evaluateCommand(input), null);
  });
}

const MALFORMED = [
    'echo "git reset --hard',
    "echo 'git reset --hard",
    "git reset --hard \\",
    "git commit -m x \\",
    ";;",
    "| git status",
    "&&",
    "git -C",
    "git -c",
    "git --config-env",
    "git push -f origin",
    "bash -c",
    "pwsh -Command",
    "cmd /c",
    "sudo",
    "sudo -u",
    "()",
    "$(",
    "\n\n",
    "rm",
    "rm -",
    "rm -rf",
    "rm --",
    "Remove-Item -",
    "Remove-Item -Path",
    "Remove-Item -Recurse:",
    "Remove-Item -Path:",
    "rd /s",
    "del /",
    "node scripts/ignis-broker.mjs",
    "node ignis-broker.mjs trust",
    "rm -rf ~/{",
    "rm -rf $(",
    "git commit -m (",
    "git commit -m (x))) -n",
    "git (",
    "git commit -m (\"x",
];

for (const command of MALFORMED) {
  test(`evaluateCommand does not throw on malformed ${JSON.stringify(command)}`, () => {
    let result;
    assert.doesNotThrow(() => {
      result = evaluateCommand(command);
    });
    assert.ok(
      result === null || result.decision === "deny" || result.decision === "force_ask",
      `bad result ${JSON.stringify(result)}`,
    );
  });
}

for (const [command, decision] of [
  ["git clean -fd && git reset --hard", "deny"],
  ["git reset --hard && git clean -fd", "deny"],
  ["npm test && git clean -fd", "force_ask"],
  ["git push -f origin feat/a ; git push -f origin main", "deny"],
]) {
  test(`evaluateCommand returns ${decision} as the strongest verdict of ${JSON.stringify(command)}`, () => {
    assert.equal(evaluateCommand(command).decision, decision);
  });
}

for (const command of ["git push origin --delete main", "git push origin -d master", "git push origin :main"]) {
  test(`evaluateCommand denies ${JSON.stringify(command)} with the exact reason`, () => {
    assert.deepEqual(evaluateCommand(command), { decision: "deny", reason: DELETE_MAIN });
  });
}

for (const command of [
  "node scripts/ignis-update.mjs install",
  'node "C:\\Program Files\\ignis swarm\\scripts\\ignis-update.mjs" install --json',
  "node scripts/ignis-update.mjs --json install",
  "node.exe scripts/ignis-update.mjs install",
  "bash -c 'node scripts/ignis-update.mjs install'",
]) {
  test(`evaluateCommand asks before ${JSON.stringify(command)} with the exact update install reason`, () => {
    assert.deepEqual(evaluateCommand(command), { decision: "force_ask", reason: UPDATE_INSTALL });
  });
}

function nestShell(command, depth) {
  let nested = command;
  for (let level = 0; level < depth; level += 1) {
    nested = `sh -c "${nested.replace(/[\\"]/g, "\\$&")}"`;
  }
  return nested;
}

test("evaluateCommand asks before analysing deeply nested shell wrappers", () => {
  const result = evaluateCommand(nestShell("git status", 12));
  assert.equal(result.decision, "force_ask");
  assert.match(result.reason, /deeply nested shell wrappers/);
});

test("evaluateCommand still denies a blocked command inside shallow shell wrappers", () => {
  assert.equal(evaluateCommand(nestShell("git reset --hard", 3)).decision, "deny");
});

test("evaluateCommand asks before analysing an oversized command line", () => {
  const result = evaluateCommand("a ".repeat(2_500_000));
  assert.equal(result.decision, "force_ask");
  assert.match(result.reason, /oversized command line/);
});

for (const [label, command] of [
  ["nested unclosed parentheses", "git commit -m (".repeat(20_000)],
  ["bare unclosed parentheses", `git commit -m ${"(".repeat(300_000)}`],
  ["many closed parentheses", `git commit ${"-m (x) ".repeat(40_000)}`],
  ["text glued to parentheses", `git commit -m ${"a(b)c".repeat(150_000)}`],
  ["braces glued to parentheses", `git commit -m ${"a${x}(b)".repeat(65_000)}`],
  ["redirections", `git status ${"2>x <y ".repeat(60_000)}`],
  ["redirection signs", `git status ${">".repeat(300_000)}`],
  ["a redirection after a long word", `echo ${"a".repeat(800_000)} >x`],
  ["open braces of a file number", `git status ${"{a".repeat(150_000)}`],
  ["unclosed variable braces", `git commit -m ${"a${x".repeat(130_000)}`],
  ["closed variable braces", `git commit -m ${"${x}".repeat(130_000)}`],
]) {
  test(`evaluateCommand is quick on ${label}`, () => {
    const started = performance.now();
    assert.equal(evaluateCommand(command), null);
    assert.ok(performance.now() - started < 10_000);
  });
}

function runCommand(commandLine) {
  return runHook("hooks/pre-tool-use.mjs", {
    toolCall: { name: "run_command", args: { CommandLine: commandLine } },
  });
}

for (const command of [
  'git commit -m "wip" --no-verify',
  "git push --force origin main",
  "git reset --hard HEAD~1",
  "git -C /repo reset --hard origin/main",
  "git commit -nm x",
  "git commit -m (Get-Content x) --no-verify",
  "git -c core.hooksPath=/dev/null commit -m x",
  "rm -fr /",
  "rm -r -f /",
  "rm -rf E:\\ && echo done",
  "Remove-Item -Force -Recurse C:\\",
  "rm -rf ~",
  "Remove-Item -Recurse -Force $HOME",
  "rd /s /q C:\\",
]) {
  test(`pre-tool-use denies ${JSON.stringify(command)} with the Blocked reason`, () => {
    const out = runCommand(command);
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /^Blocked by ignis-swarm: /);
  });
}

for (const command of [
  "git push --force-with-lease origin feat/a",
  "git push -f origin feature/main-fix",
  "git clean -fdx",
  "node scripts/ignis-broker.mjs trust",
  "node scripts/ignis-update.mjs install",
]) {
  test(`pre-tool-use asks before ${JSON.stringify(command)}`, () => {
    const out = runCommand(command);
    assert.equal(out.decision, "force_ask");
    assert.match(out.reason, /requires explicit user confirmation/);
  });
}

for (const command of ["npm test", 'echo "git reset --hard"', "git commit -m \"don't use --no-verify\"", "node scripts/ignis-update.mjs status"]) {
  test(`pre-tool-use allows ${JSON.stringify(command)}`, () => {
    assert.deepEqual(runCommand(command), { decision: "allow" });
  });
}
