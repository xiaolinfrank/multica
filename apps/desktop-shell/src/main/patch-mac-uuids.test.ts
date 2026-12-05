// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const requireFromHere = createRequire(
  path.join(__dirname, "patch-mac-uuids.test.ts"),
);

type UuidPatch = {
  cputype: number;
  cpusubtype: number;
  oldUuid: string;
  newUuid: string;
};

type Executable = { filePath: string; relPosixPath: string };

type PatchedFile = {
  filePath: string;
  relPosixPath: string;
  uuids: UuidPatch[];
};

const patchMacUuids = requireFromHere("../../scripts/patch-mac-uuids.cjs") as {
  (context: {
    electronPlatformName: string;
    appOutDir: string;
    packager?: { appInfo?: { id?: string; productFilename?: string } };
  }): Promise<{ patchedFiles: PatchedFile[] }>;
  default: unknown;
  UUID_NAMESPACE_DNS: string;
  deriveUuidV5: (seed: string) => Buffer;
  formatUuid: (uuidBuffer: Buffer) => string;
  buildSliceUuidSeed: (input: {
    appId: string;
    relPosixPath: string;
    cputype: number;
    cpusubtype: number;
  }) => string;
  patchMachOBuffer: (
    inputBuffer: Buffer,
    uuidForSlice: (slice: { cputype: number; cpusubtype: number }) => Buffer,
  ) => { buffer: Buffer; patched: UuidPatch[] };
  findMacAppExecutables: (
    appBundlePath: string,
    productFilename: string,
  ) => Executable[];
  patchMachOFile: (
    filePath: string,
    options: { appId: string; relPosixPath: string },
  ) => UuidPatch[];
};

const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_SUBTYPE_ALL = 0;

const LC_UUID = 0x1b;
const LC_SEGMENT_64 = 0x19;

const ORIGINAL_UUID = Buffer.from("4c4c4444feedcafebabe000000000000", "hex");

type Endian = "le" | "be";

function writeU32(buffer: Buffer, offset: number, value: number, endian: Endian) {
  if (endian === "le") {
    buffer.writeUInt32LE(value >>> 0, offset);
  } else {
    buffer.writeUInt32BE(value >>> 0, offset);
  }
}

function writeI32(buffer: Buffer, offset: number, value: number, endian: Endian) {
  if (endian === "le") {
    buffer.writeInt32LE(value, offset);
  } else {
    buffer.writeInt32BE(value, offset);
  }
}

function uuidCommand(uuid: Buffer, endian: Endian): Buffer {
  const command = Buffer.alloc(24);
  writeU32(command, 0, LC_UUID, endian);
  writeU32(command, 4, 24, endian);
  uuid.copy(command, 8);
  return command;
}

/** Builds a load command with non-zero, position-dependent payload bytes. */
function payloadCommand(payloadLength: number, endian: Endian): Buffer {
  const size = 8 + payloadLength;
  const command = Buffer.alloc(size);
  writeU32(command, 0, LC_SEGMENT_64, endian);
  writeU32(command, 4, size, endian);
  for (let i = 8; i < size; i += 1) {
    command[i] = (i * 13 + 7) & 0xff;
  }
  return command;
}

function buildThin(options: {
  bits: 32 | 64;
  endian: Endian;
  cputype: number;
  cpusubtype: number;
  commands: Buffer[];
}): Buffer {
  const headerSize = options.bits === 64 ? 32 : 28;
  const sizeofcmds = options.commands.reduce(
    (total, command) => total + command.length,
    0,
  );
  const buffer = Buffer.alloc(headerSize + sizeofcmds);

  const magic = options.bits === 64 ? 0xfeedfacf : 0xfeedface;
  writeU32(buffer, 0, magic, options.endian);
  writeI32(buffer, 4, options.cputype, options.endian);
  writeI32(buffer, 8, options.cpusubtype, options.endian);
  writeU32(buffer, 12, 2, options.endian); // MH_EXECUTE
  writeU32(buffer, 16, options.commands.length, options.endian);
  writeU32(buffer, 20, sizeofcmds, options.endian);
  writeU32(buffer, 24, 0, options.endian); // flags
  if (options.bits === 64) {
    writeU32(buffer, 28, 0, options.endian); // reserved
  }

  let offset = headerSize;
  for (const command of options.commands) {
    command.copy(buffer, offset);
    offset += command.length;
  }
  return buffer;
}

function buildFat(options: {
  fat64: boolean;
  archs: Array<{ cputype: number; cpusubtype: number; slice: Buffer }>;
}): Buffer {
  const entrySize = options.fat64 ? 32 : 20;
  const headerEnd = 8 + options.archs.length * entrySize;
  const slices = options.archs.map((arch) => ({ ...arch, offset: 0 }));
  let total = headerEnd;
  for (const slice of slices) {
    slice.offset = total;
    total += slice.slice.length;
  }

  const buffer = Buffer.alloc(total);
  buffer.writeUInt32BE(options.fat64 ? 0xcafebabf : 0xcafebabe, 0);
  buffer.writeUInt32BE(slices.length, 4);

  slices.forEach((slice, index) => {
    const entry = 8 + index * entrySize;
    buffer.writeUInt32BE(slice.cputype >>> 0, entry);
    buffer.writeUInt32BE(slice.cpusubtype >>> 0, entry + 4);
    if (options.fat64) {
      buffer.writeBigUInt64BE(BigInt(slice.offset), entry + 8);
      buffer.writeBigUInt64BE(BigInt(slice.slice.length), entry + 16);
      buffer.writeUInt32BE(12, entry + 24);
      buffer.writeUInt32BE(0, entry + 28);
    } else {
      buffer.writeUInt32BE(slice.offset, entry + 8);
      buffer.writeUInt32BE(slice.slice.length, entry + 12);
      buffer.writeUInt32BE(12, entry + 16);
    }
    slice.slice.copy(buffer, slice.offset);
  });

  return buffer;
}

function changedOffsets(before: Buffer, after: Buffer): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] !== after[i]) {
      offsets.push(i);
    }
  }
  return offsets;
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bayclaw-mac-uuid-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("deriveUuidV5", () => {
  it("matches the RFC 4122 DNS-namespace vector and is deterministic", () => {
    const first = patchMacUuids.deriveUuidV5("python.org");
    const second = patchMacUuids.deriveUuidV5("python.org");

    expect(patchMacUuids.formatUuid(first)).toBe(
      "886313E1-3B8A-5372-9B90-0C9AEE199E5D",
    );
    expect(first.equals(second)).toBe(true);
  });

  it("sets the RFC 4122 version-5 nibble and variant bits", () => {
    const uuid = patchMacUuids.deriveUuidV5("com.bayclaw.desktop-shell");
    expect(uuid.length).toBe(16);
    expect(uuid[6] >> 4).toBe(5);
    expect(uuid[8] & 0xc0).toBe(0x80);
  });

  it("rejects a missing or empty seed", () => {
    expect(() => patchMacUuids.deriveUuidV5("")).toThrow(/non-empty string/);
    expect(() => patchMacUuids.deriveUuidV5(undefined as unknown as string)).toThrow(
      /non-empty string/,
    );
  });

  it("differs across appId, executable role, and CPU architecture", () => {
    const base = {
      appId: "com.bayclaw.desktop-shell",
      relPosixPath: "Contents/MacOS/BayClaw",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
    };

    const seeds = new Set([
      patchMacUuids.buildSliceUuidSeed(base),
      patchMacUuids.buildSliceUuidSeed({ ...base, appId: "com.bayclaw.other" }),
      patchMacUuids.buildSliceUuidSeed({
        ...base,
        relPosixPath: "Contents/Frameworks/BayClaw Helper.app/Contents/MacOS/BayClaw Helper",
      }),
      patchMacUuids.buildSliceUuidSeed({ ...base, cputype: CPU_TYPE_X86_64 }),
      patchMacUuids.buildSliceUuidSeed({ ...base, cpusubtype: 2 }),
    ]);
    expect(seeds.size).toBe(5);

    const uuids = new Set(
      [...seeds].map((seed) => patchMacUuids.formatUuid(patchMacUuids.deriveUuidV5(seed))),
    );
    expect(uuids.size).toBe(5);
  });

  it("keeps the seed invariant across app versions", () => {
    const args = {
      appId: "com.bayclaw.desktop-shell",
      relPosixPath: "Contents/MacOS/BayClaw",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
    };
    const withVersion = patchMacUuids.buildSliceUuidSeed({
      ...args,
      version: "9.9.9",
    } as unknown as typeof args);

    expect(withVersion).toBe(patchMacUuids.buildSliceUuidSeed(args));
    expect(withVersion).not.toContain("9.9.9");
    expect(withVersion).toContain("bayclaw-desktop-shell:lc-uuid:v1:");
    expect(withVersion).toContain("0100000c");
  });

  it("validates appId and relPosixPath", () => {
    const base = {
      appId: "com.bayclaw.desktop-shell",
      relPosixPath: "Contents/MacOS/BayClaw",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
    };
    expect(() => patchMacUuids.buildSliceUuidSeed({ ...base, appId: "  " })).toThrow(
      /appId/,
    );
    expect(() =>
      patchMacUuids.buildSliceUuidSeed({ ...base, relPosixPath: "" }),
    ).toThrow(/relPosixPath/);
  });
});

describe("formatUuid", () => {
  it("renders uppercase dashed hex and rejects non-16-byte buffers", () => {
    expect(patchMacUuids.formatUuid(ORIGINAL_UUID)).toBe(
      "4C4C4444-FEED-CAFE-BABE-000000000000",
    );
    expect(() => patchMacUuids.formatUuid(Buffer.alloc(15))).toThrow(/16-byte Buffer/);
    expect(() =>
      patchMacUuids.formatUuid("not a buffer" as unknown as Buffer),
    ).toThrow(/16-byte Buffer/);
  });
});

describe("patchMachOBuffer", () => {
  it("patches only the 16 UUID bytes of a 64-bit little-endian Mach-O", () => {
    const first = payloadCommand(40, "le");
    const original = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [first, uuidCommand(ORIGINAL_UUID, "le"), payloadCommand(16, "le")],
    });
    const untouched = Buffer.from(original);
    const newUuid = patchMacUuids.deriveUuidV5("test:thin:64le");

    const result = patchMacUuids.patchMachOBuffer(original, () => newUuid);

    const uuidOffset = 32 + first.length + 8;
    const expected = Buffer.from(untouched);
    newUuid.copy(expected, uuidOffset);
    expect(result.buffer.equals(expected)).toBe(true);
    for (const offset of changedOffsets(untouched, result.buffer)) {
      expect(offset).toBeGreaterThanOrEqual(uuidOffset);
      expect(offset).toBeLessThan(uuidOffset + 16);
    }
    expect(result.patched).toEqual([
      {
        cputype: CPU_TYPE_ARM64,
        cpusubtype: CPU_SUBTYPE_ALL,
        oldUuid: "4C4C4444-FEED-CAFE-BABE-000000000000",
        newUuid: patchMacUuids.formatUuid(newUuid),
      },
    ]);
    expect(original.equals(untouched)).toBe(true);
  });

  it("patches 32-bit little-endian and 64-bit big-endian Mach-O slices", () => {
    const cases: Array<{
      bits: 32 | 64;
      endian: Endian;
      cputype: number;
    }> = [
      { bits: 32, endian: "le", cputype: CPU_TYPE_X86_64 },
      { bits: 64, endian: "be", cputype: CPU_TYPE_ARM64 },
      { bits: 32, endian: "be", cputype: 7 },
    ];

    for (const testCase of cases) {
      const headerSize = testCase.bits === 64 ? 32 : 28;
      const before = payloadCommand(8, testCase.endian);
      const original = buildThin({
        ...testCase,
        cpusubtype: CPU_SUBTYPE_ALL,
        commands: [before, uuidCommand(ORIGINAL_UUID, testCase.endian)],
      });
      const untouched = Buffer.from(original);
      const newUuid = patchMacUuids.deriveUuidV5(
        `test:${testCase.bits}:${testCase.endian}`,
      );

      const result = patchMacUuids.patchMachOBuffer(original, () => newUuid);
      const uuidOffset = headerSize + before.length + 8;

      const expected = Buffer.from(untouched);
      newUuid.copy(expected, uuidOffset);
      expect(result.buffer.equals(expected)).toBe(true);
      for (const offset of changedOffsets(untouched, result.buffer)) {
        expect(offset).toBeGreaterThanOrEqual(uuidOffset);
        expect(offset).toBeLessThan(uuidOffset + 16);
      }
      expect(result.patched).toHaveLength(1);
      expect(result.patched[0].newUuid).toBe(patchMacUuids.formatUuid(newUuid));
    }
  });

  it("gives each slice of a 32-bit FAT universal binary its own UUID", () => {
    const armSlice = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [uuidCommand(ORIGINAL_UUID, "le")],
    });
    const x64Slice = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_X86_64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [uuidCommand(ORIGINAL_UUID, "le")],
    });
    const original = buildFat({
      fat64: false,
      archs: [
        { cputype: CPU_TYPE_ARM64, cpusubtype: CPU_SUBTYPE_ALL, slice: armSlice },
        { cputype: CPU_TYPE_X86_64, cpusubtype: CPU_SUBTYPE_ALL, slice: x64Slice },
      ],
    });

    const newUuids = new Map<number, Buffer>();
    const result = patchMacUuids.patchMachOBuffer(original, ({ cputype }) => {
      const uuid = patchMacUuids.deriveUuidV5(`test:fat32:${cputype}`);
      newUuids.set(cputype, uuid);
      return uuid;
    });

    expect(result.patched).toHaveLength(2);
    expect(result.patched.map((entry) => entry.cputype)).toEqual([
      CPU_TYPE_ARM64,
      CPU_TYPE_X86_64,
    ]);
    expect(result.patched[0].newUuid).not.toBe(result.patched[1].newUuid);

    // Every changed byte belongs to one of the two 16-byte UUID fields.
    const armStart = 8 + 2 * 20 + 32 + 8;
    const x64Start = 8 + 2 * 20 + armSlice.length + 32 + 8;
    const expected = Buffer.from(original);
    newUuids.get(CPU_TYPE_ARM64)!.copy(expected, armStart);
    newUuids.get(CPU_TYPE_X86_64)!.copy(expected, x64Start);
    expect(result.buffer.equals(expected)).toBe(true);
    const allowed = new Set<number>([
      ...Array.from({ length: 16 }, (_, i) => armStart + i),
      ...Array.from({ length: 16 }, (_, i) => x64Start + i),
    ]);
    for (const offset of changedOffsets(original, result.buffer)) {
      expect(allowed.has(offset)).toBe(true);
    }
    for (const [cputype, uuid] of newUuids) {
      expect(result.patched.find((entry) => entry.cputype === cputype)?.newUuid).toBe(
        patchMacUuids.formatUuid(uuid),
      );
    }
  });

  it("patches a 64-bit FAT universal binary", () => {
    const armSlice = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [payloadCommand(8, "le"), uuidCommand(ORIGINAL_UUID, "le")],
    });
    const original = buildFat({
      fat64: true,
      archs: [
        { cputype: CPU_TYPE_ARM64, cpusubtype: CPU_SUBTYPE_ALL, slice: armSlice },
      ],
    });

    const result = patchMacUuids.patchMachOBuffer(original, () =>
      patchMacUuids.deriveUuidV5("test:fat64"),
    );

    expect(result.patched).toHaveLength(1);
    const newUuid = patchMacUuids.deriveUuidV5("test:fat64");
    const uuidOffset = 8 + 32 + 32 + 16 + 8;
    const expected = Buffer.from(original);
    newUuid.copy(expected, uuidOffset);
    expect(result.buffer.equals(expected)).toBe(true);
    for (const offset of changedOffsets(original, result.buffer)) {
      expect(offset).toBeGreaterThanOrEqual(uuidOffset);
      expect(offset).toBeLessThan(uuidOffset + 16);
    }
  });

  it("rejects truncated buffers and unknown magic", () => {
    expect(() => patchMacUuids.patchMachOBuffer(Buffer.alloc(20), () => ORIGINAL_UUID)).toThrow(
      /too small/,
    );

    const unknown = Buffer.alloc(40);
    unknown.writeUInt32BE(0x12345678, 0);
    expect(() => patchMacUuids.patchMachOBuffer(unknown, () => ORIGINAL_UUID)).toThrow(
      /Unsupported or invalid Mach-O magic: 0x12345678/,
    );
  });

  it("rejects slices without LC_UUID, malformed LC_UUID, and duplicate LC_UUID", () => {
    const noUuid = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [payloadCommand(8, "le")],
    });
    expect(() => patchMacUuids.patchMachOBuffer(noUuid, () => ORIGINAL_UUID)).toThrow(
      /No LC_UUID load command/,
    );

    const malformed = Buffer.alloc(32 + 16);
    writeU32(malformed, 0, 0xfeedfacf, "le");
    writeI32(malformed, 4, CPU_TYPE_ARM64, "le");
    writeI32(malformed, 8, CPU_SUBTYPE_ALL, "le");
    writeU32(malformed, 16, 1, "le");
    writeU32(malformed, 20, 16, "le");
    writeU32(malformed, 32, LC_UUID, "le");
    writeU32(malformed, 36, 16, "le");
    expect(() => patchMacUuids.patchMachOBuffer(malformed, () => ORIGINAL_UUID)).toThrow(
      /must be 24 bytes/,
    );

    const duplicate = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [
        uuidCommand(ORIGINAL_UUID, "le"),
        uuidCommand(Buffer.alloc(16, 0xab), "le"),
      ],
    });
    expect(() => patchMacUuids.patchMachOBuffer(duplicate, () => ORIGINAL_UUID)).toThrow(
      /Duplicate LC_UUID/,
    );
  });

  it("rejects an out-of-bounds sizeofcmds and an out-of-bounds FAT slice", () => {
    const thin = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [uuidCommand(ORIGINAL_UUID, "le")],
    });
    thin.writeUInt32LE(0xffff, 20);
    expect(() => patchMacUuids.patchMachOBuffer(thin, () => ORIGINAL_UUID)).toThrow(
      /exceed slice bounds/,
    );

    const slice = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [uuidCommand(ORIGINAL_UUID, "le")],
    });
    const fat = buildFat({
      fat64: false,
      archs: [
        { cputype: CPU_TYPE_ARM64, cpusubtype: CPU_SUBTYPE_ALL, slice },
      ],
    });
    fat.writeUInt32BE(fat.length + 64, 8 + 8);
    expect(() => patchMacUuids.patchMachOBuffer(fat, () => ORIGINAL_UUID)).toThrow(
      /Fat slice 0 is out of bounds/,
    );

    const fat64 = buildFat({
      fat64: true,
      archs: [
        { cputype: CPU_TYPE_ARM64, cpusubtype: CPU_SUBTYPE_ALL, slice },
      ],
    });
    fat64.writeBigUInt64BE(BigInt(fat64.length + 64), 8 + 8);
    expect(() => patchMacUuids.patchMachOBuffer(fat64, () => ORIGINAL_UUID)).toThrow(
      /Fat slice 0 is out of bounds/,
    );
  });
});

describe("findMacAppExecutables", () => {
  function writeExecutable(filePath: string, mode = 0o755): Buffer {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const buffer = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [uuidCommand(ORIGINAL_UUID, "le")],
    });
    fs.writeFileSync(filePath, buffer, { mode });
    return buffer;
  }

  it("returns the main executable first, then helper executables only", () => {
    const appOutDir = makeTempDir();
    const appBundlePath = path.join(appOutDir, "BayClaw.app");

    writeExecutable(path.join(appBundlePath, "Contents", "MacOS", "BayClaw"));
    writeExecutable(
      path.join(
        appBundlePath,
        "Contents",
        "Frameworks",
        "BayClaw Helper.app",
        "Contents",
        "MacOS",
        "BayClaw Helper",
      ),
    );
    writeExecutable(
      path.join(
        appBundlePath,
        "Contents",
        "Frameworks",
        "BayClaw Helper (Renderer).app",
        "Contents",
        "MacOS",
        "BayClaw Helper (Renderer)",
      ),
    );
    writeExecutable(
      path.join(
        appBundlePath,
        "Contents",
        "Frameworks",
        "Electron Framework.framework",
        "Versions",
        "A",
        "Electron Framework",
      ),
      0o644,
    );
    fs.symlinkSync(
      "BayClaw Helper.app",
      path.join(appBundlePath, "Contents", "Frameworks", "Linked Helper.app"),
    );

    const executables = patchMacUuids.findMacAppExecutables(appBundlePath, "BayClaw");

    expect(executables[0]).toEqual({
      filePath: path.join(appBundlePath, "Contents", "MacOS", "BayClaw"),
      relPosixPath: "Contents/MacOS/BayClaw",
    });
    expect(executables.map((entry) => entry.relPosixPath).sort()).toEqual([
      "Contents/Frameworks/BayClaw Helper (Renderer).app/Contents/MacOS/BayClaw Helper (Renderer)",
      "Contents/Frameworks/BayClaw Helper.app/Contents/MacOS/BayClaw Helper",
      "Contents/MacOS/BayClaw",
    ]);
    expect(executables).toHaveLength(3);
  });

  it("bootstraps from an app without a Frameworks directory, and throws when the main binary is missing", () => {
    const appOutDir = makeTempDir();
    const appBundlePath = path.join(appOutDir, "BayClaw.app");
    writeExecutable(path.join(appBundlePath, "Contents", "MacOS", "BayClaw"));

    expect(patchMacUuids.findMacAppExecutables(appBundlePath, "BayClaw")).toHaveLength(1);

    const emptyBundle = path.join(makeTempDir(), "BayClaw.app");
    fs.mkdirSync(path.join(emptyBundle, "Contents", "MacOS"), { recursive: true });
    expect(() =>
      patchMacUuids.findMacAppExecutables(emptyBundle, "BayClaw"),
    ).toThrow(/Main executable not found/);
  });
});

describe("patchMacUuids afterPack hook", () => {
  function writeExecutable(filePath: string): Buffer {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const buffer = buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [
        payloadCommand(24, "le"),
        uuidCommand(ORIGINAL_UUID, "le"),
        payloadCommand(8, "le"),
      ],
    });
    fs.writeFileSync(filePath, buffer, { mode: 0o755 });
    return buffer;
  }

  function buildMacFixture(): {
    appOutDir: string;
    appBundlePath: string;
    originals: Map<string, Buffer>;
  } {
    const appOutDir = makeTempDir();
    const appBundlePath = path.join(appOutDir, "BayClaw.app");
    const originals = new Map<string, Buffer>();

    const files = [
      path.join(appBundlePath, "Contents", "MacOS", "BayClaw"),
      path.join(
        appBundlePath,
        "Contents",
        "Frameworks",
        "BayClaw Helper.app",
        "Contents",
        "MacOS",
        "BayClaw Helper",
      ),
      path.join(
        appBundlePath,
        "Contents",
        "Frameworks",
        "BayClaw Helper (Renderer).app",
        "Contents",
        "MacOS",
        "BayClaw Helper (Renderer)",
      ),
    ];
    for (const filePath of files) {
      originals.set(filePath, writeExecutable(filePath));
    }

    const frameworkFile = path.join(
      appBundlePath,
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
      "Versions",
      "A",
      "Electron Framework",
    );
    fs.mkdirSync(path.dirname(frameworkFile), { recursive: true });
    fs.writeFileSync(frameworkFile, buildThin({
      bits: 64,
      endian: "le",
      cputype: CPU_TYPE_ARM64,
      cpusubtype: CPU_SUBTYPE_ALL,
      commands: [uuidCommand(ORIGINAL_UUID, "le")],
    }));
    originals.set(frameworkFile, fs.readFileSync(frameworkFile));

    fs.symlinkSync(
      path.join(appBundlePath, "Contents", "Frameworks", "BayClaw Helper.app"),
      path.join(appBundlePath, "Contents", "Frameworks", "Linked Helper.app"),
    );

    return { appOutDir, appBundlePath, originals };
  }

  it("patches the main and helper executables while leaving frameworks untouched", async () => {
    const { appOutDir, appBundlePath, originals } = buildMacFixture();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await patchMacUuids({
      electronPlatformName: "darwin",
      appOutDir,
      packager: {
        appInfo: { id: "com.bayclaw.desktop-shell", productFilename: "BayClaw" },
      },
    });

    expect(result.patchedFiles).toHaveLength(3);
    expect(result.patchedFiles.map((entry) => entry.relPosixPath).sort()).toEqual([
      "Contents/Frameworks/BayClaw Helper (Renderer).app/Contents/MacOS/BayClaw Helper (Renderer)",
      "Contents/Frameworks/BayClaw Helper.app/Contents/MacOS/BayClaw Helper",
      "Contents/MacOS/BayClaw",
    ]);

    const appId = "com.bayclaw.desktop-shell";
    for (const entry of result.patchedFiles) {
      const original = originals.get(entry.filePath);
      expect(original).toBeDefined();
      const patched = fs.readFileSync(entry.filePath);
      expect(patched.length).toBe(original!.length);

      const expectedUuid = patchMacUuids.deriveUuidV5(
        patchMacUuids.buildSliceUuidSeed({
          appId,
          relPosixPath: entry.relPosixPath,
          cputype: CPU_TYPE_ARM64,
          cpusubtype: CPU_SUBTYPE_ALL,
        }),
      );
      expect(entry.uuids).toHaveLength(1);
      expect(entry.uuids[0].newUuid).toBe(patchMacUuids.formatUuid(expectedUuid));
      expect(entry.uuids[0].oldUuid).toBe("4C4C4444-FEED-CAFE-BABE-000000000000");

      const changed = changedOffsets(original!, patched);
      expect(changed.length).toBeGreaterThan(0);
      const expectedBuffer = Buffer.from(original!);
      expectedUuid.copy(expectedBuffer, changed[0]);
      expect(patched.equals(expectedBuffer)).toBe(true);
      expect(patched.subarray(changed[0], changed[0] + 16).equals(expectedUuid)).toBe(true);

      expect(fs.statSync(entry.filePath).mode & 0o777).toBe(0o755);
    }

    const frameworkFile = path.join(
      appBundlePath,
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
      "Versions",
      "A",
      "Electron Framework",
    );
    expect(fs.readFileSync(frameworkFile).equals(originals.get(frameworkFile)!)).toBe(true);

    const linkedHelper = path.join(
      appBundlePath,
      "Contents",
      "Frameworks",
      "Linked Helper.app",
    );
    expect(fs.lstatSync(linkedHelper).isSymbolicLink()).toBe(true);

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\[desktop-shell\].*3 Mach-O executable\(s\).*com\.bayclaw\.desktop-shell/),
    );
  });

  it("does not touch helper symlinks or non-regular entries inside Contents/MacOS", async () => {
    const appOutDir = makeTempDir();
    const appBundlePath = path.join(appOutDir, "BayClaw.app");
    const mainPath = path.join(appBundlePath, "Contents", "MacOS", "BayClaw");
    writeExecutable(mainPath);

    const helperMacOs = path.join(
      appBundlePath,
      "Contents",
      "Frameworks",
      "BayClaw Helper.app",
      "Contents",
      "MacOS",
    );
    fs.mkdirSync(helperMacOs, { recursive: true });
    fs.symlinkSync(mainPath, path.join(helperMacOs, "BayClaw Helper"));
    fs.mkdirSync(path.join(helperMacOs, "nested-dir"));

    vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await patchMacUuids({
      electronPlatformName: "darwin",
      appOutDir,
      packager: {
        appInfo: { id: "com.bayclaw.desktop-shell", productFilename: "BayClaw" },
      },
    });

    expect(result.patchedFiles).toHaveLength(1);
    expect(result.patchedFiles[0].relPosixPath).toBe("Contents/MacOS/BayClaw");
    expect(fs.lstatSync(path.join(helperMacOs, "BayClaw Helper")).isSymbolicLink()).toBe(true);
  });

  it("is a clean no-op on non-darwin platforms", async () => {
    const result = await patchMacUuids({
      electronPlatformName: "win32",
      appOutDir: path.join(makeTempDir(), "does-not-exist"),
      packager: {
        appInfo: { id: "com.bayclaw.desktop-shell", productFilename: "BayClaw" },
      },
    });

    expect(result).toEqual({ patchedFiles: [] });
  });

  it("throws when the macOS main executable is missing", async () => {
    const appOutDir = makeTempDir();
    fs.mkdirSync(path.join(appOutDir, "BayClaw.app", "Contents", "MacOS"), {
      recursive: true,
    });

    await expect(
      patchMacUuids({
        electronPlatformName: "darwin",
        appOutDir,
        packager: {
          appInfo: { id: "com.bayclaw.desktop-shell", productFilename: "BayClaw" },
        },
      }),
    ).rejects.toThrow(/Main executable not found/);
  });
});

describe("module shape", () => {
  it("exports the hook as both callable default and named helpers", () => {
    expect(typeof patchMacUuids).toBe("function");
    expect(patchMacUuids.default).toBe(patchMacUuids);
    expect(patchMacUuids.UUID_NAMESPACE_DNS).toBe(
      "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
    );
  });
});
