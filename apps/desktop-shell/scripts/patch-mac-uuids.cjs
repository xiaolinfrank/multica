"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Buffer } = require("node:buffer");

/**
 * Deterministic Mach-O `LC_UUID` patching for the packaged macOS app.
 *
 * macOS Local Network Privacy keys authorization on the main executable's
 * `LC_UUID` plus bundle identity. Prebuilt Electron binaries ship upstream
 * UUIDs shared by every Electron app of that version, so two apps can block
 * each other. Rewriting the UUID during `afterPack` (before `codesign`) gives
 * this bundle its own identities while staying stable across upgrades.
 */

const UUID_NAMESPACE_DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
const UUID_SEED_PREFIX = "bayclaw-desktop-shell:lc-uuid:v1";
const MAX_FAT_ARCHITECTURES = 16;
const LC_UUID = 0x1b;

const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;

const MACHO_64_LE = 0xcffaedfe;
const MACHO_64_BE = 0xfeedfacf;
const MACHO_32_LE = 0xcefaedfe;
const MACHO_32_BE = 0xfeedface;

/** RFC 4122 UUIDv5 (SHA-1) over `[DNS namespace, seed]`, as a 16-byte Buffer. */
function deriveUuidV5(seed) {
  if (typeof seed !== "string" || seed.length === 0) {
    throw new Error("deriveUuidV5 requires a non-empty string seed");
  }

  const namespaceBytes = Buffer.from(UUID_NAMESPACE_DNS.replace(/-/g, ""), "hex");
  const digest = crypto
    .createHash("sha1")
    .update(namespaceBytes)
    .update(Buffer.from(seed, "utf8"))
    .digest();

  const uuid = Buffer.from(digest.subarray(0, 16));
  uuid[6] = (uuid[6] & 0x0f) | 0x50;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  return uuid;
}

/** Formats a 16-byte UUID buffer as uppercase `XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX`. */
function formatUuid(uuidBuffer) {
  if (!Buffer.isBuffer(uuidBuffer) || uuidBuffer.length !== 16) {
    throw new Error("formatUuid requires a 16-byte Buffer");
  }
  const hex = uuidBuffer.toString("hex").toUpperCase();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

/**
 * Builds the UUIDv5 seed for one Mach-O slice. The seed intentionally omits
 * the app version so an in-place upgrade keeps Local Network authorization.
 */
function buildSliceUuidSeed({ appId, relPosixPath, cputype, cpusubtype }) {
  const trimmedAppId = typeof appId === "string" ? appId.trim() : "";
  const trimmedRelPath = typeof relPosixPath === "string" ? relPosixPath.trim() : "";
  if (!trimmedAppId) {
    throw new Error("buildSliceUuidSeed requires a non-empty appId");
  }
  if (!trimmedRelPath) {
    throw new Error("buildSliceUuidSeed requires a non-empty relPosixPath");
  }
  if (!Number.isInteger(cputype) || !Number.isInteger(cpusubtype)) {
    throw new Error("buildSliceUuidSeed requires integer cputype and cpusubtype");
  }

  const cputypeHex = (cputype >>> 0).toString(16).padStart(8, "0");
  const cpusubtypeHex = (cpusubtype >>> 0).toString(16).padStart(8, "0");
  return `${UUID_SEED_PREFIX}:${trimmedAppId}:${trimmedRelPath}:${cputypeHex}:${cpusubtypeHex}`;
}

function readUInt32(buffer, offset, littleEndian) {
  return littleEndian
    ? buffer.readUInt32LE(offset)
    : buffer.readUInt32BE(offset);
}

function readInt32(buffer, offset, littleEndian) {
  return littleEndian ? buffer.readInt32LE(offset) : buffer.readInt32BE(offset);
}

function assertInBounds(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** Patches `LC_UUID` inside one thin Mach-O slice of `out`, returning records. */
function patchThinSlice(out, sliceStart, sliceEnd, uuidForSlice) {
  const magicBE = out.readUInt32BE(sliceStart);
  let headerSize;
  let littleEndian;

  switch (magicBE) {
    case MACHO_64_LE:
      headerSize = 32;
      littleEndian = true;
      break;
    case MACHO_64_BE:
      headerSize = 32;
      littleEndian = false;
      break;
    case MACHO_32_LE:
      headerSize = 28;
      littleEndian = true;
      break;
    case MACHO_32_BE:
      headerSize = 28;
      littleEndian = false;
      break;
    default:
      throw new Error(
        `Unsupported or invalid Mach-O magic: 0x${magicBE.toString(16).padStart(8, "0")} at offset ${sliceStart}`,
      );
  }

  assertInBounds(
    sliceStart + headerSize <= sliceEnd,
    `Mach-O header at ${sliceStart} exceeds slice bounds`,
  );

  const cputype = readInt32(out, sliceStart + 4, littleEndian);
  const cpusubtype = readInt32(out, sliceStart + 8, littleEndian);
  const ncmds = readUInt32(out, sliceStart + 16, littleEndian);
  const sizeofcmds = readUInt32(out, sliceStart + 20, littleEndian);

  assertInBounds(
    sliceStart + headerSize + sizeofcmds <= sliceEnd,
    `Mach-O load commands at ${sliceStart} exceed slice bounds`,
  );

  const commandsEnd = sliceStart + headerSize + sizeofcmds;
  const patched = [];
  let cmdOffset = sliceStart + headerSize;
  let seenUuid = false;

  for (let i = 0; i < ncmds; i += 1) {
    assertInBounds(
      cmdOffset + 8 <= commandsEnd,
      `Mach-O load command ${i} header exceeds command area`,
    );

    const cmd = readUInt32(out, cmdOffset, littleEndian);
    const cmdsize = readUInt32(out, cmdOffset + 4, littleEndian);
    assertInBounds(
      cmdsize >= 8 && cmdOffset + cmdsize <= commandsEnd,
      `Mach-O load command ${i} has invalid cmdsize ${cmdsize}`,
    );

    if (cmd === LC_UUID) {
      assertInBounds(cmdsize === 24, "LC_UUID load command must be 24 bytes");
      if (seenUuid) {
        throw new Error("Duplicate LC_UUID load command in Mach-O slice");
      }
      seenUuid = true;

      const oldUuid = formatUuid(out.subarray(cmdOffset + 8, cmdOffset + 24));
      const newUuidBuf = uuidForSlice({ cputype, cpusubtype });
      if (!Buffer.isBuffer(newUuidBuf) || newUuidBuf.length !== 16) {
        throw new Error("uuidForSlice must return a 16-byte Buffer");
      }
      newUuidBuf.copy(out, cmdOffset + 8);
      patched.push({
        cputype,
        cpusubtype,
        oldUuid,
        newUuid: formatUuid(newUuidBuf),
      });
    }

    cmdOffset += cmdsize;
  }

  if (!seenUuid) {
    throw new Error("No LC_UUID load command found in Mach-O slice");
  }

  return patched;
}

/**
 * Patches every `LC_UUID` in a Mach-O buffer (thin or universal).
 * Works on a copy; the input buffer is never mutated.
 */
function patchMachOBuffer(inputBuffer, uuidForSlice) {
  if (!Buffer.isBuffer(inputBuffer)) {
    throw new Error("patchMachOBuffer requires a Buffer");
  }
  if (inputBuffer.length < 28) {
    throw new Error("Buffer is too small to contain a Mach-O header");
  }
  if (typeof uuidForSlice !== "function") {
    throw new Error("patchMachOBuffer requires a uuidForSlice callback");
  }

  const out = Buffer.from(inputBuffer);
  const magicBE = out.readUInt32BE(0);
  const patched = [];

  if (magicBE === FAT_MAGIC || magicBE === FAT_MAGIC_64) {
    const is64 = magicBE === FAT_MAGIC_64;
    const entrySize = is64 ? 32 : 20;
    const nfatArch = out.readUInt32BE(4);
    assertInBounds(
      nfatArch >= 1 && nfatArch <= MAX_FAT_ARCHITECTURES,
      `Invalid fat architecture count: ${nfatArch}`,
    );

    const fatHeaderEnd = 8 + nfatArch * entrySize;
    assertInBounds(
      fatHeaderEnd <= out.length,
      "Fat header exceeds buffer bounds",
    );

    for (let i = 0; i < nfatArch; i += 1) {
      const entryOffset = 8 + i * entrySize;
      let sliceOffset;
      let sliceSize;

      if (is64) {
        const offsetBig = out.readBigUInt64BE(entryOffset + 8);
        const sizeBig = out.readBigUInt64BE(entryOffset + 16);
        for (const value of [offsetBig, sizeBig]) {
          assertInBounds(
            value <= BigInt(Number.MAX_SAFE_INTEGER),
            "Fat slice offset/size exceeds safe integer range",
          );
        }
        sliceOffset = Number(offsetBig);
        sliceSize = Number(sizeBig);
      } else {
        sliceOffset = out.readUInt32BE(entryOffset + 8);
        sliceSize = out.readUInt32BE(entryOffset + 12);
      }

      assertInBounds(
        sliceOffset >= fatHeaderEnd &&
          sliceSize >= 28 &&
          sliceOffset + sliceSize <= out.length,
        `Fat slice ${i} is out of bounds`,
      );

      patched.push(
        ...patchThinSlice(
          out,
          sliceOffset,
          sliceOffset + sliceSize,
          uuidForSlice,
        ),
      );
    }
  } else {
    patched.push(...patchThinSlice(out, 0, out.length, uuidForSlice));
  }

  return { buffer: out, patched };
}

function isRegularFile(stat) {
  return !stat.isSymbolicLink() && stat.isFile();
}

function isRealDirectory(stat) {
  return !stat.isSymbolicLink() && stat.isDirectory();
}

/** Lists the main executable and every embedded helper `.app` executable. */
function findMacAppExecutables(appBundlePath, productFilename) {
  const toRelPosixPath = (filePath) =>
    path.relative(appBundlePath, filePath).split(path.sep).join("/");

  const mainExecutable = path.join(
    appBundlePath,
    "Contents",
    "MacOS",
    productFilename,
  );
  let mainStat;
  try {
    mainStat = fs.lstatSync(mainExecutable);
  } catch {
    throw new Error(`Main executable not found: ${mainExecutable}`);
  }
  if (!isRegularFile(mainStat)) {
    throw new Error(`Main executable is not a regular file: ${mainExecutable}`);
  }

  const executables = [
    { filePath: mainExecutable, relPosixPath: toRelPosixPath(mainExecutable) },
  ];

  const frameworksDir = path.join(appBundlePath, "Contents", "Frameworks");
  let frameworksStat;
  try {
    frameworksStat = fs.lstatSync(frameworksDir);
  } catch {
    return executables;
  }
  if (!isRealDirectory(frameworksStat)) {
    return executables;
  }

  const helperEntries = fs
    .readdirSync(frameworksDir)
    .sort()
    .filter((entry) => entry.endsWith(".app"));

  for (const helperEntry of helperEntries) {
    const helperAppPath = path.join(frameworksDir, helperEntry);
    let helperStat;
    try {
      helperStat = fs.lstatSync(helperAppPath);
    } catch {
      continue;
    }
    if (!isRealDirectory(helperStat)) {
      continue;
    }

    const helperMacOsDir = path.join(helperAppPath, "Contents", "MacOS");
    let helperMacOsStat;
    try {
      helperMacOsStat = fs.lstatSync(helperMacOsDir);
    } catch {
      continue;
    }
    if (!isRealDirectory(helperMacOsStat)) {
      continue;
    }

    for (const entry of fs.readdirSync(helperMacOsDir).sort()) {
      const filePath = path.join(helperMacOsDir, entry);
      let stat;
      try {
        stat = fs.lstatSync(filePath);
      } catch {
        continue;
      }
      if (!isRegularFile(stat)) {
        continue;
      }
      executables.push({
        filePath,
        relPosixPath: toRelPosixPath(filePath),
      });
    }
  }

  return executables;
}

/** Rewrites `LC_UUID`s in one Mach-O file, preserving its permission bits. */
function patchMachOFile(filePath, { appId, relPosixPath }) {
  const mode = fs.statSync(filePath).mode & 0o777;
  const input = fs.readFileSync(filePath);
  const { buffer, patched } = patchMachOBuffer(input, ({ cputype, cpusubtype }) =>
    deriveUuidV5(
      buildSliceUuidSeed({ appId, relPosixPath, cputype, cpusubtype }),
    ),
  );
  fs.writeFileSync(filePath, buffer, { mode });
  fs.chmodSync(filePath, mode);
  return patched;
}

/**
 * electron-builder `afterPack` hook: give every macOS Mach-O executable in the
 * bundle a deterministic, app-specific `LC_UUID` before code signing.
 */
async function patchMacUuids(context) {
  if (context.electronPlatformName !== "darwin") {
    return { patchedFiles: [] };
  }

  const appId = context.packager && context.packager.appInfo
    ? context.packager.appInfo.id
    : undefined;
  const productFilename = context.packager && context.packager.appInfo
    ? context.packager.appInfo.productFilename
    : undefined;

  if (typeof appId !== "string" || appId.trim() === "") {
    throw new Error("afterPack: packager.appInfo.id is required on macOS");
  }
  if (typeof productFilename !== "string" || productFilename.trim() === "") {
    throw new Error("afterPack: packager.appInfo.productFilename is required on macOS");
  }

  const appBundlePath = path.join(
    context.appOutDir,
    `${productFilename}.app`,
  );

  const executables = findMacAppExecutables(appBundlePath, productFilename);
  const patchedFiles = executables.map(({ filePath, relPosixPath }) => ({
    filePath,
    relPosixPath,
    uuids: patchMachOFile(filePath, { appId, relPosixPath }),
  }));

  const mainUuids = patchedFiles[0].uuids;
  const mainTransition = mainUuids
    .map((entry) => `${entry.oldUuid} -> ${entry.newUuid}`)
    .join(", ");
  console.log(
    `[desktop-shell] Patched LC_UUID in ${patchedFiles.length} Mach-O executable(s) for ${appId} (main: ${mainTransition})`,
  );

  return { patchedFiles };
}

patchMacUuids.default = patchMacUuids;
patchMacUuids.UUID_NAMESPACE_DNS = UUID_NAMESPACE_DNS;
patchMacUuids.deriveUuidV5 = deriveUuidV5;
patchMacUuids.formatUuid = formatUuid;
patchMacUuids.buildSliceUuidSeed = buildSliceUuidSeed;
patchMacUuids.patchMachOBuffer = patchMachOBuffer;
patchMacUuids.findMacAppExecutables = findMacAppExecutables;
patchMacUuids.patchMachOFile = patchMachOFile;

module.exports = patchMacUuids;
