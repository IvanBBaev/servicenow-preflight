#!/usr/bin/env node
// CycloneDX 1.5 SBOM of one npm tarball, read from the tarball itself
// (RR-16, OPS-15, ADD-20). The release workflow runs it over the exact bytes
// it downloaded from the registry and attaches the result to the GitHub
// Release.
//
// Why not `npm sbom`: it describes a project from its lockfile or its
// node_modules, not a tarball. Here that is wrong both ways. The root package
// has no runtime dependencies, so its `npm sbom` is a single component, while
// the tarball also ships a staged runtime closure under
// `build/tessera/node_modules/` (scripts/stage-tessera.mjs) that no lockfile
// of this package lists. And `npm sbom` in tessera/ lists every workspace,
// including packages that are never staged (`@tessera/store`,
// `@tessera/fake-instance`). Reading the tarball lists what ships, nothing
// else.
//
// The document:
//   - metadata.component: the package (name, version, licence, purl, and the
//     SHA-512 of the tarball);
//   - components: every package.json at `…/node_modules/<name>/package.json`
//     inside the tarball, with its path in the `cdx:npm:package:path`
//     property (as `npm sbom` writes it);
//   - dependencies: each component's runtime `dependencies`, resolved the way
//     Node resolves them (the nearest enclosing node_modules); the package
//     depends on the components no other component depends on.
// Fails closed (exit 1) when the package itself declares runtime or optional
// dependencies (they are installed from the registry, so the tarball cannot
// describe them; extend this script first), or when a shipped package's
// dependency is not inside the tarball.
//
// Usage: node scripts/release-sbom.mjs <package.tgz>   (the SBOM on stdout)
// Exit:  0 written; 1 a refusal above or an unreadable tarball; 2 usage error.

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

/** A refusal; the CLI exits 1 on it. */
export class SbomError extends Error {}

const BLOCK = 512;

function field(header, start, length) {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
}

function octal(header, start, length) {
  const text = field(header, start, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new SbomError("not a tar archive");
  return text ? parseInt(text, 8) : 0;
}

/** The `path` record of a pax extended header, if any. */
function paxPath(data) {
  let at = 0;
  const text = data.toString("utf8");
  while (at < text.length) {
    const space = text.indexOf(" ", at);
    if (space === -1) break;
    const length = Number(text.slice(at, space));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = text.slice(space + 1, at + length - 1);
    if (record.startsWith("path=")) return record.slice(5);
    at += length;
  }
  return undefined;
}

/**
 * The regular files of an uncompressed tar archive, as `{ path, data }`.
 * Handles ustar prefixes, pax `path` records and GNU long names, which is
 * what `npm pack` writes.
 */
export function tarFiles(archive) {
  const files = [];
  let at = 0;
  let longName;
  while (at + BLOCK <= archive.length) {
    const header = archive.subarray(at, at + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const data = archive.subarray(at + BLOCK, at + BLOCK + size);
    if (data.length !== size) throw new SbomError("truncated tar archive");
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "x") {
      longName = paxPath(data) ?? longName;
      continue;
    }
    if (type === "L") {
      longName = field(data, 0, data.length);
      continue;
    }
    if (type === "g") continue;
    const prefix =
      field(header, 257, 6) === "ustar" ? field(header, 345, 155) : "";
    const name = field(header, 0, 100);
    const path = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = undefined;
    if (type === "0") files.push({ path, data });
  }
  return files;
}

/** `pkg:npm/<name>@<version>`, with a scope's `@` percent-encoded. */
export function purl(name, version) {
  const encoded = name.startsWith("@") ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${encoded}@${version}`;
}

function licenses(license) {
  if (typeof license !== "string" || license.trim() === "") return undefined;
  if (/\s(?:OR|AND|WITH)\s|[()]/.test(license))
    return [{ expression: license }];
  if (/^[A-Za-z0-9.+-]+$/.test(license) && license !== "UNLICENSED")
    return [{ license: { id: license } }];
  return [{ license: { name: license } }];
}

function component(manifest, extra = {}) {
  const { name, version } = manifest;
  if (typeof name !== "string" || typeof version !== "string")
    throw new SbomError("a shipped package.json has no name or version");
  const ref = purl(name, version);
  const out = { type: "library", "bom-ref": ref, name, version, purl: ref };
  const declared = licenses(manifest.license);
  if (declared) out.licenses = declared;
  return { ...out, ...extra };
}

/** The `node_modules/<name>` directory a package.json path belongs to. */
function packageDir(path) {
  const m =
    /^(.*\/)?node_modules\/((?:@[^/]+\/)?[^/@][^/]*)\/package\.json$/.exec(
      path,
    );
  return m ? `${m[1] ?? ""}node_modules/${m[2]}` : undefined;
}

/** Node's lookup: `<dir>/node_modules/<dep>`, then each enclosing directory. */
function resolveDep(dir, dep, byDir) {
  let base = dir;
  for (;;) {
    const candidate = posix.join(base, "node_modules", dep);
    if (byDir.has(candidate)) return byDir.get(candidate);
    if (base === "." || base === "") return undefined;
    base = posix.dirname(base);
  }
}

const RUNTIME = ["dependencies", "optionalDependencies"];

/**
 * The CycloneDX 1.5 document for `tarball` (gzip-compressed npm tarball
 * bytes). `now` and `serial` are injectable for tests.
 */
export function sbom(
  tarball,
  { now = new Date(), serial = randomUUID() } = {},
) {
  let archive;
  try {
    archive = gunzipSync(tarball);
  } catch {
    throw new SbomError("not a gzip-compressed tarball");
  }
  const manifests = new Map();
  for (const { path, data } of tarFiles(archive)) {
    if (!path.startsWith("package/") || !path.endsWith("package.json"))
      continue;
    const inner = path.slice("package/".length);
    if (inner !== "package.json" && !packageDir(inner)) continue;
    try {
      manifests.set(inner, JSON.parse(data.toString("utf8")));
    } catch {
      throw new SbomError(`package/${inner} is not valid JSON`);
    }
  }
  const root = manifests.get("package.json");
  if (!root) throw new SbomError("the tarball has no package/package.json");
  for (const key of RUNTIME) {
    const names = Object.keys(root[key] ?? {});
    if (names.length)
      throw new SbomError(
        `${root.name} declares ${key} (${names.join(", ")}); the tarball cannot describe them, so extend release-sbom.mjs first`,
      );
  }
  const hash = createHash("sha512").update(tarball).digest("hex");
  const main = component(root, { hashes: [{ alg: "SHA-512", content: hash }] });

  const byDir = new Map();
  for (const [path, manifest] of manifests) {
    const dir = packageDir(path);
    if (!dir) continue;
    byDir.set(
      dir,
      component(manifest, {
        properties: [{ name: "cdx:npm:package:path", value: dir }],
      }),
    );
  }
  const components = [...byDir.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const dependsOn = new Map();
  const needed = new Set();
  for (const [dir, comp] of components) {
    const manifest = manifests.get(`${dir}/package.json`);
    const refs = new Set();
    for (const key of RUNTIME)
      for (const dep of Object.keys(manifest[key] ?? {})) {
        const target = resolveDep(dir, dep, byDir);
        if (!target) {
          if (key === "optionalDependencies") continue;
          throw new SbomError(
            `${comp.name} (${dir}) depends on ${dep}, which is not in the tarball`,
          );
        }
        refs.add(target["bom-ref"]);
        needed.add(target["bom-ref"]);
      }
    dependsOn.set(comp["bom-ref"], [...refs].sort());
  }
  const entries = components
    .map(([, comp]) => comp["bom-ref"])
    .filter((ref) => !needed.has(ref));

  return {
    $schema: "http://cyclonedx.org/schema/bom-1.5.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: `urn:uuid:${serial}`,
    version: 1,
    metadata: {
      timestamp: now.toISOString(),
      tools: {
        components: [
          {
            type: "application",
            name: "release-sbom.mjs",
            description: `${root.name} scripts/release-sbom.mjs`,
          },
        ],
      },
      component: main,
    },
    components: components.map(([, comp]) => comp),
    dependencies: [
      { ref: main["bom-ref"], dependsOn: [...new Set(entries)].sort() },
      ...[...dependsOn.entries()].map(([ref, deps]) => ({
        ref,
        dependsOn: deps,
      })),
    ],
  };
}

function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write("usage: release-sbom.mjs <package.tgz>\n");
    return 2;
  }
  try {
    const doc = sbom(readFileSync(argv[0]));
    process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof SbomError || error?.code === "ENOENT") {
      process.stderr.write(`release-sbom: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exitCode = main(process.argv.slice(2));
