// 웹스토어 제출용 ZIP 생성 스크립트
// 실행: npm run package [-- <출력 디렉토리>] (기본값: 사용자 Downloads 디렉토리)
// 런타임 파일 누락을 막기 위해 커밋된 파일 중 개발용 파일만 제외하고 모두 포함함.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEV_FILES = [
  ".gitignore", "README*.md", "package.json", "screenshot*.png", "scripts", "store", "tests",
];

const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
const readVersion = (file) => JSON.parse(readFileSync(join(ROOT, file), "utf8")).version;

function fail(message) {
  console.error(`패키지 생성 실패: ${message}`);
  process.exit(1);
}

const version = readVersion("manifest.json");
if (version !== readVersion("package.json")) fail("manifest.json과 package.json의 버전이 다름");
if (git("status", "--porcelain")) fail("커밋되지 않은 변경 사항이 있음");

const output = join(resolve(process.argv[2] ?? join(homedir(), "Downloads")), `ai-translator-${version}.zip`);
if (existsSync(output)) fail(`같은 버전의 파일이 이미 있음: ${output}`);

const paths = [".", ...DEV_FILES.map((file) => `:(exclude)${file}`)];
git("archive", "--format=zip", "-o", output, "HEAD", "--", ...paths);

console.log(`생성 완료: ${output}`);
console.log(git("ls-files", "--", ...paths));
