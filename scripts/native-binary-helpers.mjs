import path from "node:path";

/** Whether a 64-bit Mach-O file carries a code signature (LC_CODE_SIGNATURE). */
export function machoSigned(content) {
  if (content.length < 32 || content.readUInt32LE(0) !== 0xfeedfacf)
    return false;
  const count = content.readUInt32LE(16);
  let offset = 32;
  for (let index = 0; index < count; index++) {
    if (offset + 8 > content.length) return false;
    if (content.readUInt32LE(offset) === 0x1d) return true;
    const size = content.readUInt32LE(offset + 4);
    if (size === 0) return false;
    offset += size;
  }
  return false;
}

/** The DLLs a 64-bit Windows program or DLL imports (its PE import directory). */
export function peImports(content) {
  if (content.length < 0x40 || content.subarray(0, 2).toString() !== "MZ")
    throw new Error("Not a PE file");
  const header = content.readUInt32LE(0x3c);
  if (content.readUInt32LE(header) !== 0x4550) throw new Error("Not a PE file");
  const sections = content.readUInt16LE(header + 6);
  const optional = header + 24;
  if (content.readUInt16LE(optional) !== 0x20b)
    throw new Error("Not a 64-bit PE file");
  const table = optional + content.readUInt16LE(header + 20);
  const offset = (rva) => {
    for (let index = 0; index < sections; index++) {
      const section = table + index * 40;
      const address = content.readUInt32LE(section + 12);
      const size = content.readUInt32LE(section + 16);
      if (rva >= address && rva < address + size)
        return content.readUInt32LE(section + 20) + rva - address;
    }
    throw new Error("PE address outside its sections");
  };
  const directory = content.readUInt32LE(optional + 112 + 8);
  const names = [];
  if (!directory) return names;
  for (let entry = offset(directory); ; entry += 20) {
    const name = content.readUInt32LE(entry + 12);
    if (!name) return names;
    const start = offset(name);
    names.push(content.toString("latin1", start, content.indexOf(0, start)));
  }
}

/** Relocates `otool -L` dependencies under `${prefix}/lib/` to `@loader_path/`. */
export function darwinLibraryRelocations(listing, prefix, directory) {
  const libPrefix = `${prefix}/lib/`;
  const relativeBase = directory === "bin" ? "../lib/" : "";
  return listing
    .split("\n")
    .filter((line) => /^\s/.test(line))
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((dependency) => dependency && dependency.startsWith(libPrefix))
    .map((dependency) => [
      dependency,
      `@loader_path/${relativeBase}${path.basename(dependency)}`,
    ]);
}
