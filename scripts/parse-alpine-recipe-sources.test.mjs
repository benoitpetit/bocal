import assert from "node:assert/strict";
import test from "node:test";
import { parseAlpineRecipeSources } from "./parse-alpine-recipe-sources.mjs";

const HASH = "a".repeat(128);

test("resolves only reviewed recipe variables and verifies each remote source pin", () => {
  const recipe = `pkgname=busybox
pkgver=1.37.0
pkgrel=31
source="https://busybox.net/downloads/busybox-$pkgver.tar.bz2
  patch.patch
  protocols-$_nbver::https://example.test/v$_nbver/protocols
  "
_nbver=6.4
sha512sums="
${HASH}  busybox-1.37.0.tar.bz2
${HASH}  patch.patch
${HASH}  protocols-6.4
"
`;

  assert.deepEqual(parseAlpineRecipeSources(recipe), {
    package_name: "busybox",
    package_version: "1.37.0-r31",
    sources: [
      {
        file: "busybox-1.37.0.tar.bz2",
        url: "https://busybox.net/downloads/busybox-1.37.0.tar.bz2",
        sha512: HASH,
      },
      {
        file: "protocols-6.4",
        url: "https://example.test/v6.4/protocols",
        sha512: HASH,
      },
    ],
  });
});

test("rejects unsupported expansion and unhashed remote source", () => {
  const unsupported = `pkgname=x\npkgver=1\npkgrel=0\nsource="https://example.test/$HOME/file"\n`;
  const unhashed = `pkgname=x\npkgver=1\npkgrel=0\nsource="https://example.test/file"\nsha512sums=""\n`;

  assert.throws(() => parseAlpineRecipeSources(unsupported), /unsupported .*variable/i);
  assert.throws(() => parseAlpineRecipeSources(unhashed), /no SHA-512 pin/i);
});

test("does not treat local Alpine recipe inputs as network URLs", () => {
  const recipe = `pkgname=alpine-baselayout\npkgver=3.7.2\npkgrel=1\nsource="crontab\\ncolor_prompt.sh"\nsha512sums=""\n`;

  assert.deepEqual(parseAlpineRecipeSources(recipe), {
    package_name: "alpine-baselayout",
    package_version: "3.7.2-r1",
    sources: [],
  });
});

test("records Bash's versioned GNU patch loop as source archives", () => {
  const patchNames = Array.from({ length: 9 }, (_, index) => `bash53-00${index + 1}`);
  const checksums = [
    `${HASH} bash-5.3-1.tar.gz`,
    ...patchNames.map((name) => `${HASH} ${name}`),
  ].join("\n");
  const recipe = [
    "pkgname=bash",
    "pkgver=5.3.9",
    "pkgrel=1",
    "_patchlevel=${pkgver##*.}",
    "_myver=${pkgver%.*}",
    "_patchbase=${_myver/./}",
    'source="$pkgname-$_myver-1.tar.gz::https://ftp.gnu.org/gnu/bash/bash-$_myver.tar.gz',
    '  "',
    "_i=1",
    "_pad=00",
    "while [ $_i -le $_patchlevel ]; do",
    '  [ $_i -ge 10 ] && _pad="0"',
    "  [ $_i -ge 100 ] && _pad=",
    '  source="$source https://ftp.gnu.org/gnu/bash/bash-$_myver-patches/bash$_patchbase-$_pad$_i"',
    "  _i=$(( _i + 1))",
    "done",
    'sha512sums="',
    checksums,
    '"',
  ].join("\n");

  const result = parseAlpineRecipeSources(recipe);
  assert.equal(result.package_name, "bash");
  assert.equal(result.package_version, "5.3.9-r1");
  assert.equal(result.sources.length, 10);
  assert.equal(result.sources[0]?.file, "bash-5.3-1.tar.gz");
  assert.equal(result.sources[0]?.url, "https://ftp.gnu.org/gnu/bash/bash-5.3.tar.gz");
  assert.deepEqual(
    result.sources.slice(1).map(({ file, url }) => ({ file, url })),
    patchNames.map((file) => ({
      file,
      url: `https://ftp.gnu.org/gnu/bash/bash-5.3-patches/${file}`,
    })),
  );
  assert.ok(result.sources.every(({ sha512 }) => sha512 === HASH));
});

test("records Readline patch-loop sources and ncurses' reviewed version expansion", () => {
  const readlinePatchNames = [
    "readline83-001.patch",
    "readline83-002.patch",
    "readline83-003.patch",
  ];
  const readlineChecksums = [
    `${HASH} readline-8.3.tar.gz`,
    ...readlinePatchNames.map((name) => `${HASH} ${name}`),
  ].join("\n");
  const readlineRecipe = [
    "pkgname=readline",
    "pkgver=8.3.3",
    "pkgrel=1",
    "_myver=${pkgver%.*}",
    'source="https://ftp.gnu.org/gnu/readline/readline-$_myver.tar.gz',
    '  "',
    "_i=1",
    "while [ $_i -le ${pkgver##*.} ]; do",
    '  _patch=$(printf "%03d" $_i)',
    "  _name=$pkgname${_myver//./}-$_patch",
    '  source="$source',
    '    $_name.patch::https://ftp.gnu.org/gnu/readline/readline-$_myver-patches/$_name"',
    "  _i=$((_i+1))",
    "done",
    'sha512sums="',
    readlineChecksums,
    '"',
  ].join("\n");
  const readline = parseAlpineRecipeSources(readlineRecipe);
  assert.equal(readline.sources.length, 4);
  assert.deepEqual(
    readline.sources.slice(1).map(({ file, url }) => ({ file, url })),
    readlinePatchNames.map((file) => ({
      file,
      url: `https://ftp.gnu.org/gnu/readline/readline-8.3-patches/${file.slice(0, -6)}`,
    })),
  );

  const ncursesRecipe = [
    "pkgname=ncurses",
    "pkgver=6.6_p20260516",
    "_pkgver=${pkgver/_p/-}",
    "pkgrel=0",
    'source="https://invisible-mirror.net/archives/ncurses/current/ncurses-$_pkgver.tgz"',
    'sha512sums="',
    `${HASH}  ncurses-6.6-20260516.tgz`,
    '"',
  ].join("\n");
  const ncurses = parseAlpineRecipeSources(ncursesRecipe);
  assert.deepEqual(ncurses.sources, [
    {
      file: "ncurses-6.6-20260516.tgz",
      url: "https://invisible-mirror.net/archives/ncurses/current/ncurses-6.6-20260516.tgz",
      sha512: HASH,
    },
  ]);
});
